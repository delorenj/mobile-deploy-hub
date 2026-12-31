import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquireLease, liveLease, processStart, releaseLease, reserve, withLock } from '../ci/lib/lock.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { BUNDLE, UDID, FILES, alive, command, context, guarded, leaseFence } from './ipad-safety.mjs';
import { loadBackup, saveMain } from './ipad-tower-save.mjs';
import { wdaMain, runnerFence } from './ipad-wda.mjs';
import { runnerChild } from './ipad-runner-child.mjs';
import { brokerRequest, newInstance, startBroker } from './ipad-wda-broker.mjs';
import { macObservation } from './ipad-process-identity.mjs';
hermetic();

const bundlePath = '/private/var/containers/Bundle/Application/AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE/TowerOfLostThings.app';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=';
const ok = result => ({ info: { outcome: 'success' }, result });
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ip-'));
  const locks = join(root, 'locks');
  const env = { ...process.env, HUB_LOCK_DIR: locks, HUB_EVENT_DIR: join(root, 'events'), HUB_LEASE_ID: 'l-owner', HUB_DEVICE: 'ios-lane', HUB_IPAD_HOLDER: 'fixture' };
  await acquireLease('mac-ios', { env, id: 'l-owner', holder: 'fixture', why: 'hermetic', forMs: 60_000, log: () => {} });
  const ownerPath = join(locks, 'mac-ios.lock/owner.json');
  const device = new Map(FILES.map(name => [name, Buffer.from(`as-found:${name}\n`)]));
  const calls = [], http = [];
  const control = { running: true, pid: 1610 };
  const owner = more => writeFileSync(ownerPath, JSON.stringify({ ...JSON.parse(readFileSync(ownerPath)), ...more }));
  const devicectl = async (args, signal) => {
    signal.throwIfAborted();
    const kind = args.slice(0, 3).join(' ');
    calls.push(args);
    const val = key => args[args.indexOf(key) + 1];
    if (control.onCall) await control.onCall(args, signal);
    if (kind === control.fail) throw new Error(`fixture refusal: ${kind}`);
    if (control.outcome === kind) return { info: { outcome: 'failed' } };
    if (kind === 'device info apps') {
      if (control.badApps) return ok({ apps: [] });
      return ok({ apps: [{ bundleIdentifier: BUNDLE, version: '1.0.7', bundleVersion: '45', url: pathToFileURL(`${control.path ?? bundlePath}/`).href }] });
    }
    if (kind === 'device info processes') {
      if (control.badProcesses) return ok({});
      return ok({ runningProcesses: [...(control.running ? [{ processIdentifier: control.pid, executable: control.executable ?? pathToFileURL(`${control.path ?? bundlePath}/TowerOfLostThings`).href }] : []), ...(control.otherProcesses ?? [])] });
    }
    if (kind === 'device process terminate') { if (!control.wontStop) control.running = false; return ok({}); }
    if (kind === 'device copy from') {
      const name = val('--source').split('/').at(-1);
      if (!device.has(name)) throw new Error(`file absent: ${name}`);
      if (control.copyFail === name) throw new Error('copy failed');
      writeFileSync(val('--destination'), device.get(name));
      return ok({});
    }
    if (kind === 'device copy to') {
      device.set(val('--destination').split('/').at(-1), readFileSync(val('--source')));
      return ok({});
    }
    throw new Error(`unexpected devicectl: ${args}`);
  };
  const request = async (url, init) => {
    init.signal.throwIfAborted();
    const path = new URL(url).pathname;
    http.push([path, init.method, init.body]);
    if (control.onRequest) await control.onRequest(path, init.signal);
    if (control.transport === path) throw new Error('transport disconnected');
    let value;
    if (path === '/session') { control.running = true; control.pid++; value = { sessionId: 'fixture-session' }; }
    else if (path.endsWith('/wda/apps/state')) value = control.background ? 3 : 4;
    else if (path.endsWith('/wda/activeAppInfo')) value = { bundleId: control.foreign ? 'household.other' : BUNDLE, pid: control.pid };
    else if (path.endsWith('/screenshot')) value = control.badPng ? 'bm90LWltYWdl' : png;
    else if (path.endsWith('/actions') || init.method === 'DELETE') value = null;
    else throw new Error(`unexpected WDA: ${url}`);
    const doc = control.wdaError === path ? { value: { error: 'invalid session id' } } : { value };
    if (control.badSession && path === '/session') doc.value = {};
    if (control.legacyError === path) doc.status = 13;
    return { ok: control.httpError !== path, status: control.httpError === path ? 500 : 200, json: async () => {
      if (control.badJson === path) throw new Error('invalid JSON');
      return doc;
    } };
  };
  const options = { env, platform: 'darwin', devicectl, request, brokerRequest: async (runner, path, method, body, signal) => {
    const response = await request(`${runner.url}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), signal });
    const doc = await response.json();
    if (path === '/session' && response.ok && doc?.value?.sessionId && !doc.value.error && (doc.status === undefined || doc.status === 0)) {
      writeFileSync(join(state, 'session.json'), JSON.stringify({ id: doc.value.sessionId, cleanup_only: true, lease: runner.lease, supervisor: runner.supervisor, child: runner.child, instance: runner.instance, created_at: new Date().toISOString() }));
    }
    return { ...response, json: async () => doc };
  } };
  const backupDir = join(root, 'S0');
  const save = (...args) => saveMain(args, options);
  const backup = () => save('backup', backupDir);
  const state = join(root, 'touch');
  const writeRunner = () => {
    mkdirSync(state, { recursive: true });
    const me = { pid: process.pid, start: processStart(process.pid) };
    const record = { format: 2, lease: leaseFence(options).take, supervisor: me, child: me, instance: newInstance(), socket: join(state, 'wda.sock'), url: 'http://fixture.invalid:8100', backup: backupDir, digest: loadBackup(backupDir).digest };
    writeFileSync(join(state, 'runner.json'), JSON.stringify(record));
    return record;
  };
  const wda = (...args) => wdaMain([args[0], state, ...args.slice(1)], options);
  const shot = name => join(root, `${name}.png`);
  const writes = () => calls.filter(args => args.slice(0, 3).join(' ') === 'device copy to');
  t.after(() => {
    if (existsSync(backupDir)) { chmodSync(backupDir, 0o700); for (const f of FILES) if (existsSync(join(backupDir, f))) chmodSync(join(backupDir, f), 0o600); }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, options, env, ownerPath, owner, device, calls, http, control, save, backup, backupDir, state, writeRunner, wda, shot, writes };
}
// Gone, or a zombie nobody has reaped yet. Asked with one read: the process can vanish between two.
function ended(pid) {
  try { return /\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); }
  catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return true; throw error; }
}

test('actual wdaMain, Lease, fine identity fence and real IPC cover identity loss at dispatch', async t => {
  const f = await fixture(t); await f.backup(); const runner = f.writeRunner();
  runner.supervisor = { pid: 4242, start: 'mac:1700000000:123456' };
  runner.child = { pid: 4243, start: 'mac:1700000000:444444' };
  writeFileSync(join(f.state, 'runner.json'), JSON.stringify(runner));
  let supervisor = '2 1700000000 123456\n';
  const observe = pid => macObservation(pid, { helperPath: () => '/fake', run: () => ({ status: supervisor && pid === 4242 || pid === 4243 ? 0 : 1, stdout: pid === 4242 ? supervisor : '2 1700000000 444444\n' }) });
  const processAlive = r => alive(r, { platform: 'darwin', observe });
  f.options.processAlive = processAlive;
  const lease = leaseFence(f.options);
  const fence = runnerFence({ fence: lease, processAlive }, f.state);
  let gate = false, entered, resume, inFlight = false, flightEntered, flightAborted;
  const latch = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
  const controller = new AbortController();
  const broker = await startBroker({ socketPath: runner.socket, instance: runner.instance, signal: controller.signal, fence, getRunner: () => runner,
    beforeDispatch: async () => { if (gate) { gate = false; entered.resolve(); await resume.promise; } },
    request: async (url, init) => {
      if (!inFlight) return f.options.request(url, init);
      flightEntered.resolve();
      return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => { flightAborted.resolve(); reject(init.signal.reason); }, { once: true }));
    },
    onCreated: (doc, r) => writeFileSync(join(f.state, 'session.json'), JSON.stringify({ id: doc.value.sessionId, cleanup_only: true, lease: r.lease, supervisor: r.supervisor, child: r.child, instance: r.instance, created_at: new Date().toISOString() })) });
  t.after(() => broker.close()); f.options.brokerRequest = brokerRequest;
  await f.wda('launch', f.shot('identity-before'));
  const count = f.http.length;
  for (const value of ['2 1700000000 123457\n', '', '5 1700000000 123456\n']) {
    supervisor = value; await assert.rejects(f.wda('tap', '1', '2', f.shot('bad'))); assert.equal(f.http.length, count);
  }
  supervisor = '2 1700000000 123456\n'; entered = latch(); resume = latch(); gate = true;
  const pending = assert.rejects(f.wda('tap', '1', '2', f.shot('race')));
  await entered.promise; supervisor = '2 1700000000 123457\n'; resume.resolve(); await pending;
  assert.equal(f.http.length, count);
  supervisor = '2 1700000000 123456\n'; flightEntered = latch(); flightAborted = latch(); inFlight = true;
  const flying = assert.rejects(f.wda('tap', '1', '2', f.shot('inflight')));
  await flightEntered.promise; supervisor = '';
  await flightAborted.promise; await flying;
  await assert.rejects(f.wda('tap', '1', '2', f.shot('after-death')));
  assert.equal(f.http.length, count);
});

const bytes = f => [...f.device].map(([name, data]) => [name, data.toString()]);
const mutable = f => { chmodSync(f.backupDir, 0o700); for (const name of [...FILES, 'journal.json', 'SHA256SUMS']) if (existsSync(join(f.backupDir, name))) chmodSync(join(f.backupDir, name), 0o600); };

test('healthy stopped PRE-LAUNCH backup, installed identity, normal tap/drag, end and exact restoration', async t => {
  const f = await fixture(t);
  const original = bytes(f);
  await f.backup();
  assert.equal(f.control.running, false);
  assert(!f.http.length, 'backup cannot launch WDA/app');
  assert(f.calls.findIndex(a => a[2] === 'terminate') < f.calls.findIndex(a => a[1] === 'copy'));
  assert.equal(loadBackup(f.backupDir).journal.identity.path, bundlePath);
  f.writeRunner();
  await f.wda('launch', f.shot('before'));
  assert(existsSync(f.shot('before')));
  await f.wda('tap', '10', '20', f.shot('after'));
  await f.wda('drag', '10', '20', '30', '40', f.shot('drag'));
  await f.wda('end');
  await assert.rejects(f.wda('launch', f.shot('second')), /EEXIST/);
  await assert.rejects(f.wda('tap', '10', '20', f.shot('ended')), /stale/);
  f.device.set('progress.json', Buffer.from('consumer progress'));
  await f.save('restore', f.backupDir);
  await f.save('verify', f.backupDir);
  assert.equal(f.writes().length, 5);
  assert.deepEqual(bytes(f), original);
  assert.equal(f.control.running, false);
});

for (const appName of ['TowerOfLostThings', 'Tower of Lost Things #1 % café']) {
  test(`native file URL process identity fences stop/backup/verify/restore/foreground: ${appName}`, async t => {
    const f = await fixture(t); f.control.path = bundlePath.replace('TowerOfLostThings', appName);
    // Redacted Xcode 27.2 shapes include system binaries and the same app name
    // in another installation. Only the exact installed container is ours.
    f.control.otherProcesses = [
      { executable: 'file:///sbin/launchd', processIdentifier: 1 },
      { executable: pathToFileURL(`${f.control.path.replace('AAAAAAAA', 'BBBBBBBB')}/TowerOfLostThings`).href, processIdentifier: 1700 },
      { executable: pathToFileURL(`${f.control.path}.other/TowerOfLostThings`).href, processIdentifier: 1701 },
    ];
    await f.backup();
    assert.equal(f.control.running, false);
    assert.deepEqual(f.calls.filter(a => a[2] === 'terminate').map(a => a.at(-1)), ['1610']);
    assert.equal(loadBackup(f.backupDir).journal.identity.path, f.control.path);
    f.control.running = true; f.control.wontStop = true; f.calls.length = 0;
    await assert.rejects(f.save('verify', f.backupDir), /still running/);
    await assert.rejects(f.save('restore', f.backupDir), /still running/);
    assert.equal(f.writes().length, 0);
    f.control.wontStop = false; await f.save('restore', f.backupDir);
    assert.equal(f.control.running, false); f.writeRunner();
    await f.wda('launch', f.shot('native-before')); await f.wda('tap', '1', '2', f.shot('native-after')); await f.wda('end');
  });
}
for (const executable of ['relative/Target', 'https://example.invalid/Target', 'file://foreign/private/Target', 'file:///private/Target?query', 'file:///private/Target#fragment', 'file:///private/Target%2fchild', 'file:///private/Target%00', 'file:///private/%ZZ', 'file:///private/../Target', '/private//Target', '/private/./Target', '/private/../Target', 'file:/private/Target', 'file:///private/Target\\name']) {
  test(`unrecognized process path aborts before backup copy or restore mutation: ${executable}`, async t => {
    const f = await fixture(t); await f.backup();
    f.control.otherProcesses = [{ executable, processIdentifier: 1700 }]; f.calls.length = 0;
    await assert.rejects(f.save('restore', f.backupDir));
    await assert.rejects(f.save('backup', join(f.root, 'invalid-S0')));
    assert(!f.calls.some(a => a[2] === 'terminate' || a[1] === 'copy'));
  });
}

const launchFailurePhases = ['process-inquiry', 'no-process', 'ambiguous-process', 'identity', 'identity-changed', 'state', 'active-app', 'screenshot-http', 'screenshot', 'final-identity', 'capture-write'];
for (const phase of launchFailurePhases) {
  test(`post-create ${phase} failure retains owned cleanup-only session without input authority`, async t => {
    const f = await fixture(t); await f.backup(); f.writeRunner();
    f.control.onRequest = path => {
      if (path === '/session') {
        if (phase === 'process-inquiry') f.control.fail = 'device info processes';
        if (phase === 'identity') f.control.fail = 'device info apps';
        if (phase === 'no-process') f.control.onCall = args => { if (args[2] === 'processes') f.control.running = false; };
        if (phase === 'ambiguous-process') f.control.otherProcesses = [{ executable: pathToFileURL(`${bundlePath}/SecondProcess`).href, processIdentifier: 1700 }];
        if (phase === 'identity-changed') f.control.path = bundlePath.replace('AAAAAAAA', 'BBBBBBBB');
      }
      if (phase === 'screenshot-http' && path.endsWith('/screenshot')) f.control.httpError = path;
      if (phase === 'state' && path.endsWith('/wda/apps/state')) f.control.background = true;
      if (phase === 'active-app' && path.endsWith('/wda/activeAppInfo')) f.control.foreign = true;
      if (phase === 'screenshot' && path.endsWith('/screenshot')) f.control.badPng = true;
      if (phase === 'final-identity' && path.endsWith('/screenshot')) f.control.fail = 'device info apps';
    };
    if (phase === 'capture-write') writeFileSync(f.shot('failure'), 'prior evidence');
    await assert.rejects(f.wda('launch', f.shot('failure')));
    const receipt = JSON.parse(readFileSync(join(f.state, 'session.json')));
    assert.equal(receipt.id, 'fixture-session'); assert.equal(receipt.cleanup_only, true);
    const httpCount = f.http.length;
    for (const args of [['shot', f.shot('bad')], ['tap', '1', '2', f.shot('bad')], ['drag', '1', '2', '3', '4', f.shot('bad')]]) await assert.rejects(f.wda(...args), /cleanup/);
    assert.equal(f.http.length, httpCount, 'cleanup receipt grants no foreground/input/capture requests');
    // Cleanup deliberately does not require the failed identity inquiry.
    await f.wda('end'); assert.equal(f.http.at(-1)[1], 'DELETE');
    assert.equal(JSON.parse(readFileSync(join(f.state, 'session.json'))).ended, true);
    await assert.rejects(f.wda('end'), /stale/);
  });
}
for (const defect of ['lease-expired-on-reply', 'runner-reused-on-reply']) {
  test(`successful creation is journaled before post-response authority refusal: ${defect}`, async t => {
    const f = await fixture(t); await f.backup(); const runner = f.writeRunner();
    f.control.onRequest = path => {
      if (path !== '/session') return;
      if (defect === 'lease-expired-on-reply') f.owner({ expires_at: new Date(0).toISOString() });
      else { runner.child.start = 'reused'; writeFileSync(join(f.state, 'runner.json'), JSON.stringify(runner)); }
    };
    await assert.rejects(f.wda('launch', f.shot('failure')));
    const receipt = JSON.parse(readFileSync(join(f.state, 'session.json')));
    assert.equal(receipt.id, 'fixture-session'); assert.equal(receipt.cleanup_only, true);
    const before = f.http.length;
    await assert.rejects(f.wda('end')); assert.equal(f.http.length, before, 'journal is not a lifetime/Lease bypass');
  });
}
for (const defect of ['foreign-lease', 'reused-runner', 'foreign-receipt', 'delete-error']) {
  test(`cleanup-only session still requires live ownership and acknowledged deletion: ${defect}`, async t => {
    const f = await fixture(t); await f.backup(); const runner = f.writeRunner();
    f.control.onRequest = path => { if (path === '/session') f.control.fail = 'device info processes'; };
    await assert.rejects(f.wda('launch', f.shot('failure'))); const httpCount = f.http.length;
    if (defect === 'foreign-lease') f.owner({ lease_id: 'l-foreign' });
    if (defect === 'reused-runner') { runner.child.start = 'reused'; writeFileSync(join(f.state, 'runner.json'), JSON.stringify(runner)); }
    if (defect === 'foreign-receipt') { const p = join(f.state, 'session.json'); const s = JSON.parse(readFileSync(p)); s.lease.id = 'l-foreign'; writeFileSync(p, JSON.stringify(s)); }
    if (defect === 'delete-error') f.control.wdaError = '/session/fixture-session';
    await assert.rejects(f.wda('end'));
    assert.notEqual(JSON.parse(readFileSync(join(f.state, 'session.json'))).ended, true);
    if (defect !== 'delete-error') assert.equal(f.http.length, httpCount);
  });
}

test('backup retry refuses existing complete or partial destination without losing original bytes/journal', async t => {
  const f = await fixture(t); await f.backup();
  const before = readFileSync(join(f.backupDir, 'journal.json'));
  f.control.copyFail = FILES[1]; f.device.set(FILES[0], Buffer.from('changed'));
  f.calls.length = 0;
  await assert.rejects(f.backup(), /EEXIST/);
  assert.deepEqual(readFileSync(join(f.backupDir, 'journal.json')), before);
  assert.equal(readFileSync(join(f.backupDir, FILES[0]), 'utf8'), 'as-found:progress.json\n');
  assert.equal(f.calls.length, 0);
  const partial = join(f.root, 'partial'); mkdirSync(partial); writeFileSync(join(partial, 'progress.json'), 'precious original');
  await assert.rejects(f.save('backup', partial), /EEXIST/);
  assert.equal(readFileSync(join(partial, 'progress.json'), 'utf8'), 'precious original');
});

for (const adverse of ['device info apps', 'device info processes', 'device process terminate', 'wontStop', 'badApps', 'badProcesses', 'outcome']) {
  test(`restore refuses before ANY write: ${adverse}`, async t => {
    const f = await fixture(t); await f.backup();
    f.device.set(FILES[0], Buffer.from('new progress')); f.control.running = true;
    if (adverse.startsWith('device')) f.control.fail = adverse;
    else if (adverse === 'outcome') f.control.outcome = 'device process terminate';
    else f.control[adverse] = true;
    const before = bytes(f);
    await assert.rejects(f.save('restore', f.backupDir));
    assert.equal(f.writes().length, 0); assert.deepEqual(bytes(f), before);
  });
}
for (const defect of ['corrupt', 'missing', 'bad-journal', 'missing-journal', 'sums', 'symlink', 'extra', 'wrong-install']) {
  test(`complete original validated BEFORE even stopping target: ${defect}`, async t => {
    const f = await fixture(t); await f.backup(); mutable(f);
    if (defect === 'corrupt') writeFileSync(join(f.backupDir, FILES[0]), 'corrupt');
    if (defect === 'missing') unlinkSync(join(f.backupDir, FILES[1]));
    if (defect === 'bad-journal') writeFileSync(join(f.backupDir, 'journal.json'), '{}');
    if (defect === 'missing-journal') unlinkSync(join(f.backupDir, 'journal.json'));
    if (defect === 'sums') writeFileSync(join(f.backupDir, 'SHA256SUMS'), 'bad');
    if (defect === 'extra') writeFileSync(join(f.backupDir, 'unexpected'), 'bad');
    if (defect === 'symlink') { unlinkSync(join(f.backupDir, FILES[1])); symlinkSync(join(f.backupDir, FILES[0]), join(f.backupDir, FILES[1])); }
    if (defect === 'wrong-install') f.control.path = bundlePath.replace('AAAAAAAA', 'BBBBBBBB');
    f.control.running = true; f.calls.length = 0; const before = bytes(f);
    await assert.rejects(f.save('restore', f.backupDir));
    assert(!f.calls.some(a => a[2] === 'terminate')); assert.equal(f.writes().length, 0); assert.deepEqual(bytes(f), before);
  });
}

test('absent original file aborts backup, no usable journal, no launch/deletion or fabricated empty save', async t => {
  const f = await fixture(t); f.device.delete(FILES[1]); const before = bytes(f);
  await assert.rejects(f.backup(), /absent/);
  assert(!existsSync(join(f.backupDir, 'journal.json')));
  await assert.rejects(f.wda('runner', f.backupDir, '/fixture/WebDriverAgent.xcodeproj', '/fixture/dd'));
  assert.deepEqual(bytes(f), before); assert.equal(f.writes().length, 0); assert.equal(f.http.length, 0);
});

for (const defect of ['no-exports', 'absent', 'job', 'foreign-lease', 'foreign-holder', 'foreign-host', 'expired', 'invalid-expiry', 'replaced-inode', 'dead-holder']) {
  test(`save, runner and launch require current local owner Lease: ${defect}`, async t => {
    const f = await fixture(t); await f.backup(); f.writeRunner(); f.calls.length = 0;
    if (defect === 'no-exports') delete f.env.HUB_LEASE_ID;
    if (defect === 'absent') rmSync(join(f.env.HUB_LOCK_DIR, 'mac-ios.lock'), { recursive: true });
    if (defect === 'job') f.owner({ kind: 'job' });
    if (defect === 'foreign-lease') f.owner({ lease_id: 'l-other' });
    if (defect === 'foreign-holder') f.owner({ holder: 'other' });
    if (defect === 'foreign-host') f.owner({ host: 'not-this-host', host_id: 'not-this-machine' });
    if (defect === 'expired') f.owner({ expires_at: new Date(0).toISOString() });
    if (defect === 'invalid-expiry') f.owner({ expires_at: 'junk' });
    if (defect === 'replaced-inode') f.owner({ lock_ino: '-1' });
    if (defect === 'dead-holder') f.owner({ holder_pid: 2147483647 });
    for (const args of [['restore', f.backupDir], ['backup', join(f.root, 'other')]]) await assert.rejects(f.save(...args));
    await assert.rejects(f.wda('launch', f.shot('bad')));
    await assert.rejects(f.wda('runner', f.backupDir, '/fixture/WebDriverAgent.xcodeproj', '/fixture/dd'));
    assert.equal(f.calls.length, 0); assert.equal(f.http.length, 0); assert.equal(f.writes().length, 0);
  });
}

for (const mode of ['wdaError', 'httpError', 'transport', 'badJson', 'legacyError', 'badSession', 'background', 'foreign']) {
  test(`failed WDA launch cannot be masked by screenshot: ${mode}`, async t => {
    const f = await fixture(t); await f.backup(); f.writeRunner();
    if (['badSession', 'background', 'foreign'].includes(mode)) f.control[mode] = true;
    else f.control[mode] = '/session';
    await assert.rejects(f.wda('launch', f.shot('bad')));
    assert(!existsSync(f.shot('bad'))); assert(!f.http.some(([p]) => p.endsWith('/screenshot')));
  });
}
for (const action of ['tap', 'drag']) {
  for (const mode of ['wdaError', 'httpError', 'transport', 'badJson', 'legacyError']) {
    test(`${action} ${mode} propagates despite an available good screenshot`, async t => {
      const f = await fixture(t); await f.backup(); f.writeRunner(); await f.wda('launch', f.shot('before')); f.http.length = 0;
      f.control[mode] = '/session/fixture-session/actions';
      await assert.rejects(f.wda(action, ...(action === 'tap' ? ['10', '20'] : ['10', '20', '30', '40']), f.shot('bad')));
      assert(!existsSync(f.shot('bad'))); assert(!f.http.some(([p]) => p.endsWith('/screenshot')));
    });
  }
}
for (const defect of ['runner-dead', 'supervisor-reused', 'session-owner', 'app-restarted', 'foreign', 'background', 'badPng']) {
  test(`existing touch session fails closed: ${defect}`, async t => {
    const f = await fixture(t); await f.backup(); const record = f.writeRunner(); await f.wda('launch', f.shot('before')); f.http.length = 0;
    if (defect === 'runner-dead') record.child.pid = 2147483647;
    if (defect === 'supervisor-reused') record.supervisor.start = 'old-process';
    if (['runner-dead', 'supervisor-reused'].includes(defect)) writeFileSync(join(f.state, 'runner.json'), JSON.stringify(record));
    if (defect === 'session-owner') { const p = join(f.state, 'session.json'); const session = JSON.parse(readFileSync(p)); session.lease.id = 'l-other'; writeFileSync(p, JSON.stringify(session)); }
    if (defect === 'app-restarted') f.control.pid++;
    if (['foreign', 'background', 'badPng'].includes(defect)) f.control[defect] = true;
    await assert.rejects(f.wda('tap', '1', '2', f.shot('bad')));
    assert(!existsSync(f.shot('bad')));
    if (defect !== 'badPng') assert(!f.http.some(([p]) => p.endsWith('/actions')));
  });
}

test('lease loss during restore stops before first device write', async t => {
  const f = await fixture(t); await f.backup();
  f.control.onCall = args => { if (args[2] === 'processes') f.owner({ lease_id: 'l-new-owner' }); };
  await assert.rejects(f.save('restore', f.backupDir), /Lease/);
  assert.equal(f.writes().length, 0);
});
test('in-flight WDA is aborted on lease loss, not just refused next invocation', async t => {
  const f = await fixture(t); await f.backup(); f.writeRunner(); await f.wda('launch', f.shot('before'));
  f.control.onRequest = async (path, signal) => {
    if (!path.endsWith('/actions')) return;
    f.owner({ expires_at: new Date(0).toISOString() });
    await sleep(5000, undefined, { signal });
  };
  const start = Date.now();
  await assert.rejects(f.wda('tap', '1', '2', f.shot('bad')));
  assert(Date.now() - start < 2000); assert(!existsSync(f.shot('bad')));
});

test('supervised runner is gated by S0, exact Lease, lifetime and retires state on expiry', async t => {
  const f = await fixture(t); await f.backup();
  let called = false;
  const run = async (program, args, opts) => {
    called = true; assert.equal(program, process.execPath); assert(args[0].endsWith('ipad-runner-child.mjs'));
    assert.equal(opts.killSignal, undefined);
    opts.onOutput('ServerURLHere->http://fixture.invalid:8100<-ServerURLHere\n', { pid: process.pid });
    assert(existsSync(join(f.state, 'runner.json')));
    f.owner({ expires_at: new Date(0).toISOString() });
    await sleep(5000, undefined, { signal: opts.signal });
  };
  await assert.rejects(wdaMain(['runner', f.state, f.backupDir, '/fixture/WebDriverAgent.xcodeproj', '/fixture/dd'], { ...f.options, run }));
  assert(called); assert(!existsSync(join(f.state, 'runner.json'))); assert(!existsSync(join(f.state, 'session.json')));
});
test('watchdog refuses absent/reused supervisor and aborts xcodebuild when its parent dies', async t => {
  const f = await fixture(t);
  let called = false;
  await assert.rejects(runnerChild([], { ...f.options, run: async () => { called = true; } }), /supervisor/);
  assert.equal(called, false);
  const parent = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']);
  t.after(() => parent.kill('SIGKILL'));
  const env = { ...f.env, HUB_IPAD_SUPERVISOR: JSON.stringify({ pid: parent.pid, start: processStart(parent.pid) }) };
  await assert.rejects(runnerChild([], { env, platform: 'darwin', run: async (program, args, opts) => {
    assert.equal(program, 'xcodebuild'); parent.kill('SIGKILL'); await sleep(5000, undefined, { signal: opts.signal });
  } }));
});

test('watchdog refuses a live but unrelated supervisor before starting xcodebuild', async t => {
  const f = await fixture(t);
  const other = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']);
  t.after(() => other.kill('SIGKILL'));
  const start = processStart(other.pid);
  assert(start && alive({ pid: other.pid, start }));
  let called = false;
  await assert.rejects(runnerChild([], { ...f.options, env: { ...f.env, HUB_IPAD_SUPERVISOR: JSON.stringify({ pid: other.pid, start }) }, run: async () => { called = true; } }), /reparented/);
  assert.equal(called, false);
});

test('real bounded subprocess is killed by fence and caller gets failure', async t => {
  const f = await fixture(t); const fence = leaseFence(f.options);
  let child;
  await assert.rejects(guarded(fence, signal => command(process.execPath, ['-e', 'console.log("ready"); setInterval(()=>{},1000)'], { signal, onOutput: (text, p) => { child = p; f.owner({ lease_id: 'l-new' }); } })), /Lease/);
  assert(child); assert.equal(processStart(child.pid), null);
});
test('default devicectl adapter consumes structured outcome; no text-parsing success fallback', async t => {
  const f = await fixture(t);
  const ctx = context({ env: f.env, platform: 'darwin', run: async (cmd, args) => {
    assert.equal(cmd, 'xcrun'); assert.deepEqual(args.slice(0, 3), ['devicectl', '--timeout', '30']);
    writeFileSync(args[args.indexOf('--json-output') + 1], JSON.stringify({ info: { outcome: 'failed' } }));
  } });
  await assert.rejects(guarded(ctx.fence, signal => ctx.call(['device', 'info', 'apps'], signal)), /success/);
});

test('same existing mac-ios authority excludes deploy jobs; Reservation excludes a new Lease', async t => {
  const f = await fixture(t);
  assert.equal(liveLease('mac-ios', { env: f.env }).lease_id, 'l-owner');
  await assert.rejects(withLock('mac-ios', () => assert.fail('deploy entered owned device'), { env: f.env, timeoutMs: 2, pollMs: 1, log: () => {}, sleep: ms => sleep(ms) }), /held by lease/);
  releaseLease('mac-ios', 'l-owner', { env: f.env });
  reserve('mac-ios', { env: { ...f.env, GITHUB_REPOSITORY: 'fixture/app', GITHUB_RUN_ID: '1' }, log: () => {} });
  await assert.rejects(acquireLease('mac-ios', { env: f.env, id: 'l-next', holder: 'fixture', why: 'test', forMs: 1000, log: () => {} }), /held/);
  await assert.rejects(f.save('restore', f.backupDir));
});

test('runner and action boundaries recheck lifetime before issuing HTTP, not only on the monitor tick', async t => {
  const f = await fixture(t); await f.backup(); const runner = f.writeRunner(); await f.wda('launch', f.shot('before')); f.http.length = 0;
  f.control.onRequest = path => {
    if (path.endsWith('/wda/activeAppInfo')) {
      runner.child.start = 'reused';
      writeFileSync(join(f.state, 'runner.json'), JSON.stringify(runner));
    }
  };
  await assert.rejects(f.wda('tap', '1', '2', f.shot('bad')), /runner/);
  assert(!f.http.some(([p]) => p.endsWith('/actions')));
});

test('runner process group teardown kills descendants, not unrelated jobs', async t => {
  const f = await fixture(t);
  const childFile = join(f.root, 'descendant.pid');
  const fence = leaseFence(f.options);
  const script = `const {spawn}=require('node:child_process'); const fs=require('node:fs'); const p=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); fs.writeFileSync(process.argv[1],String(p.pid)); console.log('ready'); setInterval(()=>{},1000);`;
  await assert.rejects(guarded(fence, signal => command(process.execPath, ['-e', script, childFile], { signal, onOutput: () => f.owner({ lease_id: 'l-new' }) })), /Lease/);
  const pid = Number(readFileSync(childFile));
  for (let i = 0; i < 300 && !ended(pid); i++) await sleep(10);
  // A zombie has no executable and cannot perform device work until reaped by init.
  assert(ended(pid), 'the process still runs');
  assert(processStart(process.pid), 'fixture process outside detached group survived');
});

test('launcher death tears down a descendant retaining stdout before the deadline', async t => {
  const f = await fixture(t);
  const childFile = join(f.root, 'orphan.pid');
  const script = `const {spawn}=require('node:child_process'); const fs=require('node:fs'); const p=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore',1,2]}); fs.writeFileSync(process.argv[1],String(p.pid)); process.exit(7);`;
  const start = Date.now();
  await assert.rejects(command(process.execPath, ['-e', script, childFile], { timeout: 5000 }), /failed \(7\)/);
  assert(Date.now() - start < 3000, 'must not wait for inherited pipes until the command deadline');
  const pid = Number(readFileSync(childFile));
  // The kill is sent before the command rejects, but a busy machine can take a moment to deliver it (it read 'R' once).
  for (let i = 0; i < 300 && !ended(pid); i++) await sleep(10);
  assert(ended(pid), 'the process still runs');
});

// These run unchanged CLIs/watchdog in a private network namespace; no Mac,
// device tools, live lock root or shared listening port is reachable.
const cliCases = [
  { label: 'nested watchdog retires authorization on launcher exit with inherited pipes (new launch)' },
  { label: 'nested watchdog retires authorization on launcher exit with inherited pipes (existing tap session)', existingSession: true },
  { label: 'native URL entrypoints stop exact escaped installed container before backup/restore and prove foreground', native: true },
  { label: 'non-reaping parent zombie supervisor retires exact runner group and refuses touch', zombie: true },
  { label: 'ps fallback rejects zombie supervisor and refuses touch', zombie: true, psFallback: true },
  ...launchFailurePhases.map(phase => ({ label: `real entrypoint end cleans owned session after post-create ${phase} failure`, phase })),
];
for (const scenario of cliCases) {
  test(scenario.label, { timeout: scenario.zombie ? 45_000 : 30_000 }, async t => {
    if (process.platform !== 'linux' || spawnSync('bwrap', ['--version']).status !== 0) {
      t.skip('executable macOS-platform fixture needs Linux bubblewrap network isolation'); return;
    }
    const f = await fixture(t);
    if (scenario.native) f.control.path = bundlePath.replace('TowerOfLostThings', 'Tower of Lost Things #1 % café');
    if (!scenario.native) await f.backup();
    const bin = join(f.root, 'bin'); mkdirSync(bin);
    const deviceDir = join(f.root, 'device'); mkdirSync(deviceDir);
    for (const [name, data] of f.device) writeFileSync(join(deviceDir, name), data);
    writeFileSync(join(f.root, 'model.json'), JSON.stringify({ running: !!scenario.native, pid: 1610 }));
    writeFileSync(join(f.root, 'platform.mjs'), `
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const realRead = fs.readFileSync, realSpawn = cp.spawnSync;
Object.defineProperty(process, 'platform', { value: 'darwin' });
cp.spawnSync = function(program, args, options) {
  if (program === '/usr/bin/xcrun' && args[0] === 'clang') return { status: 0, stdout: '', stderr: '' };
  if (String(program).endsWith('/identity') && String(program).includes('/ipad-proc-')) {
    try {
      const stat = realRead('/proc/' + args[0] + '/stat', 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/);
      const state = ({ R: 2, S: 3, D: 3, I: 1, T: 4, Z: 5 })[f[0]] ?? 6;
      return { status: 0, stdout: state + ' 1700000000 ' + String(Number(f[19]) % 1000000) + '\\n', stderr: '' };
    } catch { return { status: 1, stdout: '', stderr: '' }; }
  }
  return realSpawn.call(this, program, args, options);
};
${scenario.psFallback ? "fs.readFileSync = function(path, ...args) { if (String(path).startsWith('/proc/')) throw Object.assign(new Error('macOS has no /proc'), { code: 'ENOENT' }); return realRead.call(this, path, ...args); };" : ''}
syncBuiltinESMExports();
`);
    writeFileSync(join(f.root, 'settings.json'), JSON.stringify({ bundlePath: f.control.path ?? bundlePath, bundle: BUNDLE, png, source: resolve('tools/device/ipad-wda.mjs'), ...scenario }));
    if (scenario.zombie) {
      // Keep the foreground supervisor unreaped so its PID and start still match.
      // Compile only a private fixture, never a helper or native device component.
      const source = join(f.root, 'non-reaping.c'), binary = join(f.root, 'non-reaping');
      writeFileSync(source, '#include <unistd.h>\n#include <stdlib.h>\nint main(int n,char **a) { if(n<3) return 64; pid_t p=fork(); if(p<0) return 70; if(p==0) { execv(a[1], &a[1]); _exit(127); } for(;;) pause(); }\n');
      const cc = spawnSync('cc', [source, '-o', binary], { encoding: 'utf8', timeout: 5000 });
      assert.equal(cc.status, 0, cc.stderr);
    }
    // A real HTTP descendant deliberately inherits the launcher's stdout/stderr.
    async function fakeTools() {
      const { readFileSync, writeFileSync, appendFileSync } = await import('node:fs');
      const { join, basename } = await import('node:path');
      const { pathToFileURL } = await import('node:url');
      const { spawn } = await import('node:child_process');
      const root = process.env.FIXTURE_ROOT;
      const settings = JSON.parse(readFileSync(join(root, 'settings.json')));
      const modelPath = join(root, 'model.json');
      const args = process.argv.slice(2), name = basename(process.argv[1]);
      const model = () => JSON.parse(readFileSync(modelPath));
      if (name === 'ioreg') { console.log('"IOPlatformUUID" = "PRIVATE-FIXTURE"'); return; }
      if (name === 'xcrun') {
        const kind = args.slice(args.indexOf('device'), args.indexOf('device') + 3).join(' ');
        const value = key => args[args.indexOf(key) + 1];
        const state = model(); let result = {};
        appendFileSync(join(root, 'device.jsonl'), `${JSON.stringify({ kind, args, running: state.running })}\n`);
        if (state.created && ((settings.phase === 'process-inquiry' && kind === 'device info processes') || (['identity', 'final-identity'].includes(settings.phase) && state.failIdentity && kind === 'device info apps'))) process.exit(17);
        const installedPath = state.created && settings.phase === 'identity-changed' ? settings.bundlePath.replace('AAAAAAAA', 'BBBBBBBB') : settings.bundlePath;
        if (kind === 'device info apps') result = { apps: [{ bundleIdentifier: settings.bundle, version: '1.0.7', bundleVersion: '45', url: pathToFileURL(`${installedPath}/`).href }] };
        else if (kind === 'device info processes') result = { runningProcesses: [
          { executable: 'file:///sbin/launchd', processIdentifier: 1 },
          { executable: pathToFileURL(`${settings.bundlePath.replace('AAAAAAAA', 'BBBBBBBB')}/TowerOfLostThings`).href, processIdentifier: 1700 },
          ...(state.running ? [{ processIdentifier: state.pid, executable: pathToFileURL(`${settings.bundlePath}/TowerOfLostThings`).href }] : []),
          ...(state.created && settings.phase === 'ambiguous-process' ? [{ processIdentifier: 1701, executable: pathToFileURL(`${settings.bundlePath}/SecondProcess`).href }] : []),
        ] };
        else if (kind === 'device process terminate') { assertStoppedPid(value('--pid')); state.running = false; writeFileSync(modelPath, JSON.stringify(state)); }
        else if (kind === 'device copy from') writeFileSync(value('--destination'), readFileSync(join(root, 'device', value('--source').split('/').at(-1))));
        else if (kind === 'device copy to') writeFileSync(join(root, 'device', value('--destination').split('/').at(-1)), readFileSync(value('--source')));
        else throw new Error(`unexpected device command: ${args}`);
        writeFileSync(value('--json-output'), JSON.stringify({ info: { outcome: 'success' }, result })); return;
        function assertStoppedPid(pid) { if (Number(pid) !== state.pid) throw new Error('unrelated process termination'); }
      }
      if (name === 'xcodebuild') {
        writeFileSync(join(root, 'launcher.pid'), String(process.pid));
        spawn(process.execPath, [process.argv[1], 'http-server'], { stdio: ['ignore', 1, 2] });
        process.once('SIGUSR1', () => process.exit(7));
        await new Promise(() => { setInterval(() => {}, 1000); });
      }
      throw new Error(`unexpected fixture tool: ${name}`);
    }
    // Dispatch the HTTP role before tool-name handling to avoid launcher recursion.
    async function httpServer() {
      const { readFileSync, writeFileSync, appendFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { createServer } = await import('node:http');
      const root = process.env.FIXTURE_ROOT;
      const settings = JSON.parse(readFileSync(join(root, 'settings.json')));
      writeFileSync(join(root, 'server.pid'), String(process.pid));
      createServer(async (req, res) => {
        for await (const chunk of req) { /* consume the complete request */ }
        appendFileSync(join(root, 'http.jsonl'), `${req.url}\n`);
        const modelPath = join(root, 'model.json');
        const state = JSON.parse(readFileSync(modelPath)); let value;
        if (req.url === '/session') { state.running = settings.phase !== 'no-process'; state.created = true; state.failIdentity = settings.phase === 'identity'; state.pid++; value = { sessionId: 'nested-fixture' }; }
        else if (req.method === 'DELETE' && req.url === '/session/nested-fixture') { state.deleted = true; value = null; }
        else if (req.url.endsWith('/wda/apps/state')) value = settings.phase === 'state' ? 3 : 4;
        else if (req.url.endsWith('/wda/activeAppInfo')) value = { bundleId: settings.phase === 'active-app' ? 'foreign.bundle' : settings.bundle, pid: state.pid };
        else if (req.url.endsWith('/screenshot')) { value = settings.phase === 'screenshot' ? 'bm90LWltYWdl' : settings.png; if (settings.phase === 'final-identity') state.failIdentity = true; }
        else if (req.url.endsWith('/actions')) value = null;
        else throw new Error(`unexpected WDA route: ${req.url}`);
        writeFileSync(modelPath, JSON.stringify(state));
        res.writeHead(settings.phase === 'screenshot-http' && req.url.endsWith('/screenshot') ? 500 : 200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ value }));
      }).listen(8100, '127.0.0.1', () => console.log('ServerURLHere->http://127.0.0.1:8100<-ServerURLHere'));
    }
    const fake = join(f.root, 'fake.mjs');
    writeFileSync(fake, `#!${process.execPath}\nif (process.argv[2] === 'http-server') await (${httpServer.toString()})(); else await (${fakeTools.toString()})();\n`, { mode: 0o700 });
    for (const name of ['xcrun', 'xcodebuild', 'ioreg']) symlinkSync(fake, join(bin, name));
    symlinkSync('/bin/ps', join(bin, 'ps'));
    async function probe() {
      const assert = (await import('node:assert/strict')).default;
      const { spawn, spawnSync } = await import('node:child_process');
      const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { setTimeout: sleep } = await import('node:timers/promises');
      const root = process.env.FIXTURE_ROOT;
      const { source, existingSession, native, phase, zombie } = JSON.parse(readFileSync(join(root, 'settings.json')));
      const state = join(root, 'touch'), receipt = join(state, 'runner.json');
      const modelPath = join(root, 'model.json');
      const model = () => JSON.parse(readFileSync(modelPath));
      const save = (...args) => spawnSync(process.execPath, [source.replace('ipad-wda.mjs', 'ipad-tower-save.mjs'), ...args, join(root, 'S0')], { encoding: 'utf8', timeout: 8000 });
      if (native) {
        const backup = save('backup'); assert.equal(backup.status, 0, backup.stderr);
        assert.equal(model().running, false, 'actual backup must stop native file-URL target');
        assert(readFileSync(join(root, 'device.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.kind === 'device copy from').every(e => !e.running));
      }
      let output = '', record;
      const runner = spawn(zombie ? join(root, 'non-reaping') : process.execPath,
        zombie ? [process.execPath, source, 'runner', state, join(root, 'S0'), '/fixture/WebDriverAgent.xcodeproj', '/fixture/dd']
          : [source, 'runner', state, join(root, 'S0'), '/fixture/WebDriverAgent.xcodeproj', '/fixture/dd']);
      runner.stdout.on('data', bytes => { output += bytes; }); runner.stderr.on('data', bytes => { output += bytes; });
      const done = new Promise(resolve => runner.once('close', (code, signal) => resolve({ code, signal })));
      const live = pid => {
        try { return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
      };
      const wait = async predicate => {
        const deadline = Date.now() + 3000;
        while (!predicate() && Date.now() < deadline) await sleep(10);
        assert(predicate(), `bounded runner condition failed: ${output}`);
      };
      const cli = (...args) => spawnSync(process.execPath, [source, args[0], state, ...args.slice(1)], { encoding: 'utf8', timeout: 5000 });
      const cliAsync = (...args) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [source, args[0], state, ...args.slice(1)], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
        child.once('error', reject);
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`bounded CLI ${args[0]} timed out: ${stderr}`)); }, 20_000);
        child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
      });
      try {
        await wait(() => output.includes('RUNNER READY:')); record = JSON.parse(readFileSync(receipt));
        if (zombie) {
          const { alive } = await import(new URL('./ipad-safety.mjs', `file://${source}`));
          const launcher = Number(readFileSync(join(root, 'launcher.pid')));
          const server = Number(readFileSync(join(root, 'server.pid')));
          const launched = await cliAsync('launch', join(root, 'before.png')); assert.equal(launched.status, 0, `launch: ${JSON.stringify(launched)}; runner: ${output}`);
          const httpBefore = readFileSync(join(root, 'http.jsonl'), 'utf8');
          process.kill(record.supervisor.pid, 'SIGKILL');
          await wait(() => /^Z/.test(spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(record.supervisor.pid)], { encoding: 'utf8' }).stdout.trim()));
          assert.equal(alive(record.supervisor), false, 'unreaped supervisor must not authorize touch, including ps fallback');
          const rejected = await cliAsync('tap', '7', '8', join(root, 'after-death.png'));
          assert.equal(rejected.status, 1, rejected.stderr); assert(!existsSync(join(root, 'after-death.png')));
          const retired = () => !live(record.child.pid) && !live(launcher) && !live(server);
          const deadline = Date.now() + 4000;
          while (!retired() && Date.now() < deadline) await sleep(20);
          assert(retired(), `exact group not retired: watchdog=${live(record.child.pid)}, launcher=${live(launcher)}, server=${live(server)}, output=${output}`);
          // SIGKILL cannot execute the supervisor's finally cleanup. A stale
          // receipt may remain on disk but cannot grant input or a new launch.
          const stale = await cliAsync('launch', join(root, 'after-death-launch.png'));
          assert.equal(stale.status, 1, stale.stderr); assert(!existsSync(join(root, 'after-death-launch.png')));
          assert.equal(readFileSync(join(root, 'http.jsonl'), 'utf8'), httpBefore, 'no HTTP/input after supervisor death');
          assert.equal(spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(process.pid)], { encoding: 'utf8' }).status, 0, 'unrelated fixture process survived exact-group teardown');
          return;
        }
        if (phase) {
          const capture = join(root, 'failure.png'); if (phase === 'capture-write') writeFileSync(capture, 'prior evidence');
          const launch = cli('launch', capture); assert.equal(launch.status, 1, launch.stdout);
          const session = JSON.parse(readFileSync(join(state, 'session.json')));
          assert.equal(session.id, 'nested-fixture'); assert.equal(session.cleanup_only, true);
          const httpBefore = readFileSync(join(root, 'http.jsonl'), 'utf8');
          for (const args of [['shot', join(root, 'bad.png')], ['tap', '1', '2', join(root, 'bad.png')], ['drag', '1', '2', '3', '4', join(root, 'bad.png')]]) {
            const rejected = cli(...args); assert.equal(rejected.status, 1); assert.match(rejected.stderr, /cleanup/);
          }
          assert.equal(readFileSync(join(root, 'http.jsonl'), 'utf8'), httpBefore);
          const end = cli('end'); assert.equal(end.status, 0, end.stderr); assert.equal(model().deleted, true);
          assert.equal(JSON.parse(readFileSync(join(state, 'session.json'))).ended, true);
          return;
        }
        if (existingSession || native) {
          for (const args of [['launch', join(root, 'before.png')], ['tap', '10', '20', join(root, 'healthy-tap.png')]]) {
            const result = await cliAsync(...args); assert.equal(result.status, 0, result.stderr);
          }
        }
        if (native) {
          const end = cli('end'); assert.equal(end.status, 0, end.stderr);
          const restore = save('restore'); assert.equal(restore.status, 0, restore.stderr);
          assert.equal(model().running, false);
          const events = readFileSync(join(root, 'device.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
          assert.equal(events.filter(e => e.kind === 'device copy to').length, 5);
          assert(events.filter(e => e.kind === 'device copy to').every(e => !e.running));
          return;
        }
        const launcher = Number(readFileSync(join(root, 'launcher.pid'))), server = Number(readFileSync(join(root, 'server.pid')));
        const httpBefore = existsSync(join(root, 'http.jsonl')) ? readFileSync(join(root, 'http.jsonl'), 'utf8') : '';
        process.kill(launcher, 'SIGUSR1');
        await wait(() => !live(launcher));
        // Regresses M57-R1: nested detached:false used to wait indefinitely for
        // the live server's inherited pipes, keeping this receipt authorized.
        await wait(() => !live(server) && !existsSync(receipt) && runner.exitCode !== null);
        assert.equal((await done).code, 1, output);
        for (const args of [['launch', join(root, 'stale-launch.png')], ['tap', '10', '20', join(root, 'stale-tap.png')]]) {
          const result = cli(...args); assert.equal(result.status, 1, result.stdout);
        }
        assert(!existsSync(join(root, 'stale-launch.png'))); assert(!existsSync(join(root, 'stale-tap.png')));
        assert.equal(existsSync(join(root, 'http.jsonl')) ? readFileSync(join(root, 'http.jsonl'), 'utf8') : '', httpBefore, 'no WDA work after launcher exit');
        assert(live(process.pid), 'unrelated fixture process must survive exact-group teardown');
      } finally {
        if (record) { try { process.kill(-record.child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
        if (runner.exitCode === null) runner.kill('SIGKILL');
        await done; writeFileSync(join(root, 'runner-output.txt'), output);
      }
    }
    const driver = join(f.root, 'probe.mjs'); writeFileSync(driver, `await (${probe.toString()})();\n`);
    // /tmp is the fixture root, mounted first: a later mount at /tmp would hide the fixture itself when it lives under /tmp (CI's TMPDIR)
    // and the checkout when it does (a worktree in /tmp). Both are bound again at their own paths after it.
    const checkout = resolve(new URL('../..', import.meta.url).pathname);
    const result = await command('bwrap', ['--ro-bind', '/', '/', '--bind', f.root, '/tmp', '--bind', f.root, f.root, '--ro-bind', checkout, checkout, '--dev-bind', '/dev/null', '/dev/null', '--unshare-net', '--clearenv',
      ...Object.entries({ PATH: bin, HOME: f.root, TMPDIR: f.root, FIXTURE_ROOT: f.root, NODE_OPTIONS: `--import=${join(f.root, 'platform.mjs')}`, LC_ALL: 'C', TZ: 'UTC',
        ...Object.fromEntries(Object.entries(f.env).filter(([key]) => key.startsWith('HUB_'))) }).flatMap(([key, value]) => ['--setenv', key, value]),
      process.execPath, driver], { timeout: scenario.zombie ? 40_000 : 25_000 });
    assert.equal(result, '');
  });
}

test('restoration stages validated snapshot instead of re-reading a backup modified after preflight', async t => {
  const f = await fixture(t); await f.backup(); const original = bytes(f); mutable(f);
  f.control.onCall = args => { if (args[2] === 'apps') writeFileSync(join(f.backupDir, FILES[0]), 'changed after validation'); };
  f.device.set(FILES[0], Buffer.from('progress after touch'));
  await f.save('restore', f.backupDir);
  assert.deepEqual(bytes(f), original);
});

test('CLI and zsh wrappers cannot use Linux/lease-free PATH to reach a live device', async t => {
  const f = await fixture(t);
  for (const name of ['ipad-tower-save.mjs', 'ipad-wda.mjs']) {
    const result = spawnSync(process.execPath, [resolve('tools/device', name), name.includes('tower-save') ? 'backup' : 'launch', join(f.root, 'cli')], { env: f.env, encoding: 'utf8' });
    assert.equal(result.status, 1); assert.match(result.stderr, /hub-mac/);
  }
  for (const name of ['ipad-tower-save.zsh', 'ipad-wda.zsh']) {
    const source = readFileSync(resolve('tools/device', name), 'utf8');
    assert.match(source, /exec node/); assert(!/curl|xcrun|rm -rf/.test(source));
  }
});
