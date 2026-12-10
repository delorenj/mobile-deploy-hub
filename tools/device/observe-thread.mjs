// The host observations off the request path (Story 8.2; AD-44): the slow reads a service's status and discovery need, gathered in one
// worker thread so the main thread never scans /proc or waits on the adb wire while a request waits. The worker runs `observeHost` with
// the real readers; the main side is `observeOffThread({env, signal})`. The Hub API's host snapshot (tools/hub-api/snapshot.mjs) calls
// it, and the Host Agent (Epic 9) reuses both.
//
// A gather is `{inventory, adb, adb_by_port, starts, live_starts}`, plain data (it crosses the worker boundary):
//   - `inventory`: the real `inventory()` (a full /proc scan: every process's cmdline and environ),
//   - `adb`: `queryAdb`'s answer for the hub server ({port, note, listed, serials}); `adb_by_port` also carries each declared target
//     server's answer. Queries run together, only for servers the inventory shows running, so a gather can never start one,
//   - `starts` / `live_starts`: Map(pid -> start) for every pid `listLocks`, `queueView` (stale tickets included, for every name the
//     lock dir holds a `.lock`, `.queue` or `.reservations` for) and `emulatorStatus` would read, through recording seams over the real
//     readers (`processStart`, the emulator's `liveStart`).
// No timer here: a worker lives until its one gather ends.
//
// A worker that crashes or ends without an answer rejects with `HUB_API_OBSERVE_FAILED`.
import { readdirSync } from 'node:fs';
import { Worker, isMainThread, parentPort, threadId, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { loadDevices } from '../ci/lib/devices.mjs';
import { listLocks, lockDir, processStart, queueView } from '../ci/lib/lock.mjs';
import { sleep as realSleep } from '../ci/lib/pause.mjs';
import { queryAdb } from '../registry/reachability.mjs';
import { createAdbWire } from './adb-wire.mjs';
import { emulatorStatus, liveStart } from './emulator.mjs';
import { inventory as realInventory } from './inventory.mjs';

const OP = 'observe';

const failed = (message, extra = {}) => Object.assign(new Error(message), { code: 'HUB_API_OBSERVE_FAILED', ...extra });
const oneLine = value => String(value?.message ?? value).replace(/\s+/g, ' ').trim();
const plain = env => Object.fromEntries(Object.entries(env ?? {}).filter(([, value]) => typeof value === 'string'));

// ---- the gather ----

// Every name the lock dir holds a `.lock`, `.queue` or `.reservations` for.
function lockNames(env) {
  let entries = [];
  try { entries = readdirSync(lockDir(env)); } catch { return []; }
  const names = new Set();
  for (const entry of entries) {
    const match = /^(.+)\.(?:lock|queue|reservations)$/.exec(entry);
    if (match !== null) names.add(match[1]);
  }
  return [...names].sort();
}

// One gather, in the calling thread. The seams (`inventory`, `adbWire`, `sleep`, `startOf`, `liveStartOf`) default to the real readers; a
// test passes fakes (the worker always uses the real ones: functions do not cross into it).
export async function observeHost({ env = process.env, devices: declared, inventory = realInventory, adbWire = createAdbWire, sleep = realSleep, startOf = processStart, liveStartOf = liveStart } = {}) {
  const hubPort = Number(env.HUB_ADB_SERVER_PORT) || 5037;
  const found = inventory({ lockRoot: lockDir(env), hubAdbPort: hubPort });
  const devices = declared ?? loadDevices(env);
  const ports = new Set([hubPort, ...Object.values(devices.android_targets ?? {}).map(target => target.adb_port)]);
  const adbByPort = new Map(await Promise.all([...ports].map(async port => [port, await queryAdb({ port, running: found.adb_servers.some(server => server.port === port), wire: adbWire, sleep })])));
  const adb = adbByPort.get(hubPort);
  const starts = new Map();
  const liveStarts = new Map();
  const record = pid => { const value = startOf(pid); starts.set(pid, value); return value; };
  const recordLive = pid => { const value = liveStartOf(pid); liveStarts.set(pid, value); return value; };
  try { listLocks({ env, processStart: record }); } catch { /* an unreadable lock dir records nothing */ }
  for (const name of lockNames(env)) {
    try { queueView(name, { env, includeStale: true, processStart: record }); } catch { /* the next name */ }
  }
  try { emulatorStatus(env, { liveStart: recordLive }); } catch { /* no emulator records */ }
  return { inventory: found, adb, adb_by_port: adbByPort, starts, live_starts: liveStarts };
}

// ---- the main side ----

// Runs one gather in a worker thread. Resolves with `observeHost`'s result; rejects with `HUB_API_OBSERVE_FAILED` (a crash, an end with
// no answer, or the worker's own error) or with `signal.reason` when the signal aborts. `log` gets one line naming the thread
// (`HUB_API_OBSERVE_THREAD thread=<n>`, n the worker's threadId, 1 or more). `script` is the worker's file (a test seam: a script that
// crashes or exits without answering proves the failure path); it defaults to this file.
// Workers given up on by an abort that have not exited yet. terminate() cannot stop a thread blocked in a system call (a wedged
// /proc read), so while one is still alive no new worker starts: a wedged host costs one stuck thread, never one per read.
// A worker that is merely slow to exit after terminate() gets EXIT_GRACE_MS before the next gather is refused.
const abandoned = new Map();   // threadId -> a promise that settles when that worker exits
const EXIT_GRACE_MS = 1000;

export async function observeOffThread({ env = process.env, devices, log = () => {}, signal, script = fileURLToPath(import.meta.url), exitGraceMs = EXIT_GRACE_MS } = {}) {
  if (signal?.aborted) throw signal.reason;
  if (abandoned.size > 0) {
    let timer;
    await Promise.race([Promise.all(abandoned.values()), new Promise(done => { timer = setTimeout(done, exitGraceMs); })]);
    clearTimeout(timer);
    if (abandoned.size > 0) throw failed(`an earlier observe worker has not exited since it was aborted (thread ${[...abandoned.keys()].join(', ')}); no new worker starts until it does`);
  }
  return startWorker({ env, devices, log, signal, script });
}

function startWorker({ env, devices, log, signal, script }) {
  const say = line => { try { log(line); } catch { /* a broken log seam never changes the outcome */ } };
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const clean = plain(env);
    const worker = new Worker(script, { workerData: { op: OP, env: clean, devices }, env: clean, execArgv: [] });
    say(`HUB_API_OBSERVE_THREAD thread=${worker.threadId}`);
    let settled = false;
    let exited = false;
    const onAbort = () => {
      if (!settled && !exited) { const id = worker.threadId; abandoned.set(id, new Promise(done => worker.once('exit', () => { abandoned.delete(id); done(); }))); }
      finish(reject, signal.reason);
    };
    const finish = (method, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      worker.terminate().catch(() => {});
      method(value);
    };
    worker.on('message', message => {
      if (message?.type === 'done') finish(resolve, message.result);
      else if (message?.type === 'error') finish(reject, failed(`the host could not be observed: ${message.message}`));
    });
    worker.on('error', error => finish(reject, failed(`the observe worker crashed: ${oneLine(error)}`)));
    worker.on('exit', code => { exited = true; finish(reject, failed(`the observe worker ended without an answer (exit ${code})`)); });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ---- the worker side ----

async function work() {
  try {
    parentPort.postMessage({ type: 'done', result: await observeHost({ env: workerData.env, devices: workerData.devices }) });
  } catch (error) {
    parentPort.postMessage({ type: 'error', message: oneLine(error) });
  } finally {
    parentPort.close();
  }
}

// Only a worker `observeOffThread` started runs the gather: importing this file on the main thread does nothing.
if (!isMainThread && workerData?.op === OP && threadId > 0) await work();
