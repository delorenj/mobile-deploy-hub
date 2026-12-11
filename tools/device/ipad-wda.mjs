#!/usr/bin/env node
// A foreground supervisor owns one runner and one session for one existing Lease.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { BUNDLE, UDID, alive, context, fail, guarded, identity, lifetime, plainFile, processes, sameIdentity, stop } from './ipad-safety.mjs';
import { loadBackup, verifyBackup } from './ipad-tower-save.mjs';
import { brokerRequest, newInstance, startBroker } from './ipad-wda-broker.mjs';

import { isEntry } from '../ci/lib/entry.mjs';
function readRunner(ctx, dir) {
  const record = JSON.parse(plainFile(join(dir, 'runner.json')));
  if (record.format !== 2 || JSON.stringify(record.lease) !== JSON.stringify(ctx.fence.take)
    || !(ctx.processAlive ?? alive)(record.supervisor) || !(ctx.processAlive ?? alive)(record.child) || record.socket !== join(dir, 'wda.sock')
    || !/^[0-9a-f]{64}$/.test(record.instance?.key ?? '') || !/^\d+$/.test(record.instance?.monotonic ?? '')) fail('runner is stale or belongs to a different Lease/process lifetime');
  const url = new URL(record.url);
  if (url.protocol !== 'http:' || url.port !== '8100' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) fail('invalid runner URL');
  return record;
}
export function runnerFence(ctx, dir) {
  let original;
  return { check: () => {
    ctx.fence.check();
    const current = readRunner(ctx, dir);
    original ??= JSON.stringify(current);
    if (original !== JSON.stringify(current)) fail('runner changed during operation');
    return current;
  } };
}
export async function wda(ctx, runner, path, body, signal) {
  signal.throwIfAborted(); ctx.fence.check();
  const response = await (ctx.brokerRequest ?? brokerRequest)(runner, path, body === undefined ? 'GET' : 'POST', body, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
  if (!response.ok) fail(`WDA HTTP ${response.status}: ${path}`);
  const doc = await response.json();
  if (!doc || !Object.hasOwn(doc, 'value') || (doc.status !== undefined && doc.status !== 0) || doc.value?.error) fail(`WDA failed ${path}: ${doc?.value?.error ?? 'invalid response'}`);
  // Successful session creation is journaled by the supervisor before reply.
  signal.throwIfAborted(); ctx.fence.check();
  return doc;
}
async function foreground(ctx, runner, session, signal) {
  sameIdentity(session.identity, await identity(ctx, signal));
  const rows = await processes(ctx, session.identity, signal);
  if (rows.length !== 1 || rows[0].processIdentifier !== session.pid) fail('session app process is missing or replaced');
  const state = await wda(ctx, runner, `/session/${session.id}/wda/apps/state`, { bundleId: BUNDLE }, signal);
  if (state.value !== 4) fail('target is not in foreground');
  const active = await wda(ctx, runner, `/session/${session.id}/wda/activeAppInfo`, undefined, signal);
  if (active.value?.bundleId !== BUNDLE || active.value?.pid !== session.pid) fail('foreground identity is not the installed target session');
}
async function screenshot(ctx, runner, session, out, signal) {
  await foreground(ctx, runner, session, signal);
  const result = await wda(ctx, runner, `/session/${session.id}/screenshot`, undefined, signal);
  const encoded = result.value;
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) fail('invalid screenshot encoding');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') fail('screenshot is not a PNG');
  await foreground(ctx, runner, session, signal);
  // Existing evidence is never overwritten; a failed command cannot leave a new success image.
  writeFileSync(out, bytes, { flag: 'wx', mode: 0o600 });
  console.log(`CAPTURE OK: ${out}`);
}
const point = value => { const n = Number(value); if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(n) || n > 4096) fail('coordinates must be integer window points 0..4096'); return n; };

export async function wdaMain(args, options = {}) {
  const [action, stateDir, ...rest] = args;
  if (!['runner', 'launch', 'shot', 'tap', 'drag', 'end'].includes(action) || !stateDir) fail('usage: ipad-wda.mjs runner|launch|shot|tap|drag|end PRIVATE_STATE_DIR ... (see docs/ipad-touch-wda.md)');
  let ctx = { ...context(options), ...(options.brokerRequest ? { brokerRequest: options.brokerRequest } : {}), ...(options.processAlive ? { processAlive: options.processAlive } : {}) };
  const dir = resolve(stateDir);
  if (action === 'runner') {
    const [backupPath, project, derived, ...extra] = rest;
    if (!backupPath || !project?.endsWith('/WebDriverAgent.xcodeproj') || !derived || extra.length) fail('runner STATE BACKUP /absolute/WebDriverAgent.xcodeproj /absolute/derived-data');
    const backup = loadBackup(resolve(backupPath));
    if (JSON.stringify(backup.journal.lease) !== JSON.stringify(ctx.fence.take)) fail('runner needs a pre-launch backup from this Lease');
    mkdirSync(dir, { mode: 0o700 });
    return guarded(ctx.fence, async signal => {
      // WDA has no authority to start until the original stopped save is verified.
      await verifyBackup(ctx, backup, signal);
      const supervisor = { pid: process.pid, start: lifetime(process.pid) };
      if (!supervisor.start) fail('cannot fence supervisor process lifetime');
      const log = join(dir, 'runner.log');
      const instance = newInstance();
      const socket = join(dir, 'wda.sock');
      let record;
      let creationStarted = false;
      const broker = await startBroker({ socketPath: socket, instance, signal, request: ctx.request,
        validateRequest: msg => {
          if (msg.path === '/session' && msg.method === 'POST') {
            if (creationStarted || Object.keys(JSON.parse(plainFile(join(dir, 'session.json')))).length) fail('session creation slot already used');
            creationStarted = true;
          }
        },
        fence: { check: () => { ctx.fence.check(); if (!record || JSON.stringify(readRunner(ctx, dir)) !== JSON.stringify(record)) fail('runner changed during operation'); } },
        getRunner: () => record,
        onCreated: (reply, runner) => {
          const id = reply.sessionId ?? reply.value?.sessionId;
          if (typeof id !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(id)) fail('WDA did not create a valid session');
          const sessionPath = join(dir, 'session.json');
          const prior = JSON.parse(plainFile(sessionPath));
          if (Object.keys(prior).length) fail('session slot is not reserved for creation');
          writeFileSync(sessionPath, `${JSON.stringify({ id, cleanup_only: true, lease: runner.lease, supervisor: runner.supervisor, child: runner.child, instance: runner.instance, created_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
        },
      });
      let logTail = '';
      let published = false;
      try {
        await ctx.run(process.execPath, [new URL('./ipad-runner-child.mjs', import.meta.url).pathname, 'test-without-building', '-project', resolve(project), '-scheme', 'WebDriverAgentRunner', '-destination', `id=${UDID}`, '-derivedDataPath', resolve(derived)], {
          env: { ...ctx.env, HUB_IPAD_SUPERVISOR: JSON.stringify(supervisor) }, signal, timeout: Math.max(1, Date.parse(ctx.fence.check().expires_at) - Date.now() - 5000),
          onOutput: (text, child) => {
            writeFileSync(log, text, { flag: 'a', mode: 0o600 });
            logTail = (logTail + text).slice(-16384);
            const match = logTail.match(/ServerURLHere->(http:\/\/[^\s<]+)<-ServerURLHere/);
            if (!published && match) {
              const start = lifetime(child.pid);
              if (!start) fail('cannot fence runner process lifetime');
              record = { format: 2, lease: ctx.fence.take, supervisor, child: { pid: child.pid, start }, instance, socket, url: match[1], backup: resolve(backupPath), digest: backup.digest };
              writeFileSync(join(dir, 'runner.json'), `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 });
              readRunner(ctx, dir);
              published = true;
              console.log(`RUNNER READY: ${dir} (keep this supervisor in foreground; Ctrl-C stops its exact process group)`);
            }
          },
        });
        fail('WDA runner exited; session no longer usable');
      } finally {
        broker.close();
        rmSync(socket, { force: true });
        // Keep the private identity receipt; without its live runner it grants no authority.
        rmSync(join(dir, 'runner.json'), { force: true });
      }
    });
  }
  const fence = runnerFence(ctx, dir);
  ctx = { ...ctx, fence };
  return guarded(fence, async signal => {
    const runner = fence.check();
    const sessionPath = join(dir, 'session.json');
    if (action === 'launch') {
      const [out, ...extra] = rest;
      if (!out || extra.length) fail('launch STATE NEW_SHOT.png');
      // wx reserves the session slot BEFORE any launch; no accidental second fresh launch.
      writeFileSync(sessionPath, '{}\n', { flag: 'wx', mode: 0o600 });
      const backup = loadBackup(runner.backup);
      if (backup.digest !== runner.digest) fail('original backup journal changed');
      sameIdentity(backup.journal.identity, await identity(ctx, signal));
      await stop(ctx, backup.journal.identity, signal);
      await verifyBackup(ctx, backup, signal);
      await wda(ctx, runner, '/session', { capabilities: { alwaysMatch: { bundleId: BUNDLE, shouldWaitForQuiescence: false } } }, signal);
      const cleanup = JSON.parse(plainFile(sessionPath));
      if (!cleanup.cleanup_only || !/^[A-Za-z0-9-]{1,128}$/.test(cleanup.id ?? '')) fail('missing cleanup receipt');
      const rows = await processes(ctx, backup.journal.identity, signal);
      if (rows.length !== 1) fail('fresh launch has no unique installed target process');
      const session = { ...cleanup, cleanup_only: false, identity: backup.journal.identity, pid: rows[0].processIdentifier };
      await foreground(ctx, runner, session, signal);
      await screenshot(ctx, runner, session, resolve(out), signal);
      writeFileSync(sessionPath, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
      const { instance: _privateInstance, ...displaySession } = session;
      console.log(`FRESH INSTALLED IDENTITY: ${JSON.stringify(displaySession)}`);
      return;
    }
    const session = JSON.parse(plainFile(sessionPath));
    if (session.ended === true || JSON.stringify(session.lease) !== JSON.stringify(runner.lease) || JSON.stringify(session.supervisor) !== JSON.stringify(runner.supervisor)
      || JSON.stringify(session.child) !== JSON.stringify(runner.child) || JSON.stringify(session.instance) !== JSON.stringify(runner.instance) || !/^[A-Za-z0-9-]{1,128}$/.test(session.id)) fail('session is stale or not owned by this runner');
    if (action === 'end') {
      if (rest.length) fail('end STATE');
      const response = await (ctx.brokerRequest ?? brokerRequest)(runner, `/session/${session.id}`, 'DELETE', undefined, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      const doc = await response.json();
      signal.throwIfAborted(); ctx.fence.check();
      if (!response.ok || !Object.hasOwn(doc, 'value') || doc.value?.error || (doc.status !== undefined && doc.status !== 0)) fail('WDA session deletion failed');
      writeFileSync(sessionPath, `${JSON.stringify({ ...session, ended: true })}\n`, { mode: 0o600 });
      return;
    }
    if (session.cleanup_only !== false || !session.identity || !Number.isSafeInteger(session.pid) || session.pid <= 0) fail('session is cleanup-only; end it before stopping the runner');
    const count = action === 'tap' ? 3 : action === 'drag' ? 5 : 1;
    if (rest.length !== count) fail(`${action} has wrong argument count`);
    const out = resolve(rest.at(-1));
    await foreground(ctx, runner, session, signal);
    if (action !== 'shot') {
      const [x, y, x2, y2] = rest.slice(0, -1).map(point);
      const actions = [{ type: 'pointerMove', duration: 0, x, y }, { type: 'pointerDown', button: 0 },
        ...(action === 'drag' ? [{ type: 'pointerMove', duration: 600, x: x2, y: y2 }] : []),
        { type: 'pause', duration: 80 }, { type: 'pointerUp', button: 0 }];
      const result = await wda(ctx, runner, `/session/${session.id}/actions`, { actions: [{ type: 'pointer', id: 'f1', parameters: { pointerType: 'touch' }, actions }] }, signal);
      if (result.value !== null) fail('WDA did not acknowledge completed touch actions');
    }
    await screenshot(ctx, runner, session, out, signal);
  });
}
if (isEntry(import.meta.url)) {
  wdaMain(process.argv.slice(2)).catch(error => { console.error(`REFUSED: ${error.message}`); process.exitCode = 1; });
}
