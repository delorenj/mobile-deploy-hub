// Safety boundaries shared only by the physical-iPad save and WDA helpers.
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { liveLease, localHost, lockDir, processStart, sameHost } from '../ci/lib/lock.mjs';
import { sleep } from '../ci/lib/pause.mjs';

export const UDID = '00008112-000138390CFB401E';
export const BUNDLE = 'io.lasertoast.tolt';
export const FILES = Object.freeze(['progress.json', 'discovery-identity.json', 'native-launch-installation.json', 'native-launch-outbox.json', 'diag.log']);
export const fail = message => { throw new Error(message); };
export const json = path => JSON.parse(readFileSync(path, 'utf8'));
export const plainFile = path => { if (!lstatSync(path).isFile()) fail(`not a regular file: ${path}`); return readFileSync(path); };
export const lifetime = pid => Number.isSafeInteger(pid) && pid > 0 ? processStart(pid) : null;
// A zombie still has its original start time until reaped. Refuse unknown states
// as well as dead ones; a matching PID/start alone cannot authorize device input.
export function alive(record) {
  if (!Number.isSafeInteger(record?.pid) || record.pid <= 0 || typeof record.start !== 'string') return false;
  try {
    const stat = readFileSync(`/proc/${record.pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    return /^[RSDI]$/.test(fields[0]) && fields[19] === record.start;
  } catch { if (process.platform === 'linux') return false; }
  // One ps inquiry binds state and start to the same observation on macOS.
  // processStart alone reports the old start for an unreaped zombie.
  const result = spawnSync('ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(record.pid)], { encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
  const match = result.stdout?.trim().match(/^([^\s]+)\s+(.+)$/);
  return !result.error && result.status === 0 && !!match && /^[RSDIU]/.test(match[1]) && `ps:${match[2]}` === record.start;
}

export function leaseFence({ env = process.env, platform = process.platform, now = Date.now } = {}) {
  if (platform !== 'darwin') fail('iPad helpers must run on hub-mac, beside its mac-ios lock');
  if (!env.HUB_LEASE_ID || !env.HUB_IPAD_HOLDER || env.HUB_DEVICE !== 'ios-lane') fail('need HUB_LEASE_ID, HUB_DEVICE=ios-lane and HUB_IPAD_HOLDER matching the active iPad Lease');
  let take;
  const check = () => {
    const owner = liveLease('mac-ios', { env, now });
    const ino = String(statSync(join(lockDir(env), 'mac-ios.lock')).ino);
    if (!owner || !sameHost(owner, localHost()) || owner.lease_id !== env.HUB_LEASE_ID || owner.holder !== env.HUB_IPAD_HOLDER
      || !Number.isFinite(Date.parse(owner.started_at)) || !(Date.parse(owner.expires_at) > now())
      || (owner.lock_ino != null && String(owner.lock_ino) !== ino)) fail('active local owner iPad Lease required (missing, expired, replaced or foreign)');
    const key = { id: owner.lease_id, holder: owner.holder, started: owner.started_at, ino };
    if (take && JSON.stringify(take) !== JSON.stringify(key)) fail('iPad Lease changed during operation');
    take ??= key;
    return owner;
  };
  check();
  return { check, get take() { return take; } };
}

// A bounded invocation, not a scheduler. The same fence aborts HTTP and subprocess
// work while it is in flight, rather than checking exports only at startup.
export async function guarded(fence, fn, { intervalMs = 100 } = {}) {
  fence.check();
  const controller = new AbortController();
  const monitorStop = new AbortController();
  const monitor = (async () => {
    while (!monitorStop.signal.aborted) {
      await sleep(intervalMs, monitorStop.signal);
      if (monitorStop.signal.aborted) break;
      try { fence.check(); } catch (error) { controller.abort(error); break; }
    }
  })();
  const interrupt = () => controller.abort(new Error('iPad operation interrupted'));
  process.once('SIGTERM', interrupt);
  process.once('SIGINT', interrupt);
  try {
    const result = await fn(controller.signal);
    controller.signal.throwIfAborted();
    fence.check();
    return result;
  } finally {
    monitorStop.abort();
    await monitor;
    process.removeListener('SIGTERM', interrupt);
    process.removeListener('SIGINT', interrupt);
  }
}

export function command(program, args, { env = process.env, signal, timeout = 60_000, onOutput = () => {}, killSignal = 'SIGKILL', detached = true, group = null } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env, detached, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let cause;
    const kill = error => {
      cause ??= error;
      try { process.kill(-(group ?? child.pid), killSignal); } catch (error) { if (error.code !== 'ESRCH') cause ??= error; }
    };
    const abort = () => kill(signal.reason);
    const timer = setTimeout(() => kill(new Error(`${program} deadline exceeded`)), timeout);
    const read = bytes => {
      output = (output + bytes.toString()).slice(-64 * 1024);
      try { onOutput(bytes.toString(), child); } catch (error) { kill(error); }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('error', error => { cause ??= error; });
    // 'close' waits for inherited pipes. Retire the explicitly owned group on
    // launcher exit, including the watchdog's nested detached:false invocation.
    const retire = () => {
      if (detached || group !== null) { try { process.kill(-(group ?? child.pid), 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') cause ??= error; } }
    };
    child.once('exit', retire);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.once('close', code => {
      // A failed/ended launcher must not leave descendants holding the device or
      // inherited output pipes. The supervised runner shares this exact group.
      if (detached) { try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') cause ??= error; } }
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (cause || code !== 0) reject(cause ?? new Error(`${program} failed (${code}): ${output.slice(-3000)}`));
      else resolve(output);
    });
  });
}

export function context({ env = process.env, platform = process.platform, devicectl, request = fetch, run = command, now = Date.now } = {}) {
  const fence = leaseFence({ env, platform, now });
  const device = devicectl ?? (async (args, signal) => {
    const dir = mkdtempSync(join(tmpdir(), 'ipad-devicectl-'));
    try {
      const out = join(dir, 'result.json');
      await run('xcrun', ['devicectl', '--timeout', '30', ...args, '--json-output', out], { env, signal, timeout: 35_000 });
      const doc = json(out);
      if (doc?.info?.outcome !== 'success') fail('devicectl did not report success');
      return doc;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const call = async (args, signal) => {
    fence.check(); signal?.throwIfAborted();
    const doc = await device(args, signal);
    signal?.throwIfAborted(); fence.check();
    if (doc?.info?.outcome !== 'success') fail('devicectl did not report success');
    return doc;
  };
  return { env, fence, call, request, run };
}

// Device paths are remote identities, never host filesystem paths. Decode only
// canonical local file URLs; reject URL parser rewrites instead of hiding them.
const devicePath = value => {
  if (typeof value !== 'string') fail('unreadable native device path');
  let path = value;
  if (value.startsWith('file:///')) {
    try {
      const url = new URL(value);
      if (url.host || url.search || url.hash) fail('non-local or decorated device file URL');
      path = fileURLToPath(url);
      const canonicalEscapes = text => text.replace(/%[0-9a-f]{2}/gi, escape => escape.toUpperCase());
      if (canonicalEscapes(pathToFileURL(path).href) !== canonicalEscapes(value)) fail('non-canonical device file URL');
    } catch { fail('unreadable native device file URL'); }
  }
  if (!path.startsWith('/') || /[\x00-\x1f\x7f-\x9f\\]/.test(path) || path.includes('//')
    || path.split('/').some(part => part === '.' || part === '..')) fail('unrecognized native device path');
  return path;
};
const appPath = url => {
  const path = devicePath(url);
  if (!/^\/private\/var\/containers\/Bundle\/Application\/[A-Fa-f0-9-]+\/[^/]+\.app\/?$/.test(path)) fail('installed app has no unambiguous bundle container identity');
  return path.replace(/\/$/, '');
};
export async function identity(ctx, signal) {
  const doc = await ctx.call(['device', 'info', 'apps', '--device', UDID, '--bundle-id', BUNDLE], signal);
  if (!Array.isArray(doc?.result?.apps)) fail('unreadable installed app inquiry');
  const apps = doc.result.apps.filter(app => app.bundleIdentifier === BUNDLE);
  if (apps.length !== 1) fail('installed target app is missing or ambiguous');
  const app = apps[0];
  if (typeof app.version !== 'string' || !app.version || app.bundleVersion == null || !String(app.bundleVersion)) fail('installed target version/build unreadable');
  return { bundle: BUNDLE, udid: UDID, path: appPath(app.url), version: app.version, build: String(app.bundleVersion) };
}
export function sameIdentity(a, b) {
  if (JSON.stringify(a) !== JSON.stringify(b)) fail('installed target identity changed; do not restore into a different install');
}
export async function processes(ctx, app, signal) {
  const doc = await ctx.call(['device', 'info', 'processes', '--device', UDID], signal);
  const rows = doc?.result?.runningProcesses;
  if (!Array.isArray(rows) || rows.some(row => typeof row.executable !== 'string' || !Number.isSafeInteger(row.processIdentifier) || row.processIdentifier <= 0)) fail('unreadable process inquiry');
  const target = appPath(app.path);
  const normalized = rows.map(row => {
    const executable = devicePath(row.executable);
    if (executable.endsWith('/')) fail('native process executable is not a file path');
    return { ...row, executable };
  });
  return normalized.filter(row => row.executable.startsWith(`${target}/`));
}
export async function stopped(ctx, app, signal) {
  sameIdentity(app, await identity(ctx, signal));
  if ((await processes(ctx, app, signal)).length) fail('target app is still running; no save writes permitted');
}
export async function stop(ctx, app, signal) {
  sameIdentity(app, await identity(ctx, signal));
  for (const row of await processes(ctx, app, signal)) {
    await ctx.call(['device', 'process', 'terminate', '--device', UDID, '--pid', String(row.processIdentifier)], signal);
  }
  await stopped(ctx, app, signal);
}
export const copyArgs = (direction, name, path) => ['device', 'copy', direction, '--device', UDID, '--domain-type', 'appDataContainer', '--domain-identifier', BUNDLE, '--source', direction === 'from' ? `Documents/${name}` : path, '--destination', direction === 'from' ? path : `Documents/${name}`];
