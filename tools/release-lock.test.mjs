// MOBI-83: the release lock. Two sessions released from one checkout at the same time on 2026-12-10 (v1.2.85 and
// v1.2.86); nothing stopped the second. These tests run the lock against a real bare repository as origin, so the
// create-if-absent lease is the server's, not a fake's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireReleaseLock, assertLockHeld, describeLock, gitIn, lockHolder, lockMessage, parseLockMessage, pidAlive, pidNamespace, procStart,
  readReleaseLock, releaseLockRef, releaseReleaseLock, staleReason, stopGate,
} from './release.mjs';

// No global hooks (the machine's pre-push guard) and a fixed identity: the test is about the lease, nothing else.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'release-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  sh(root, 'init', '-q', '--bare', 'origin.git');
  const clone = name => {
    sh(root, 'clone', '-q', join(root, 'origin.git'), name);
    return gitIn(join(root, name), env);
  };
  return { root, a: clone('a'), b: clone('b'), remoteRef: () => sh(join(root, 'origin.git'), 'for-each-ref', '--format=%(objectname)', releaseLockRef) };
}

const quiet = () => {};
const now = Date.parse('2026-12-10T14:00:00Z');
const here = 'machine-1/pid:[4026531836]';

test('the lock message round-trips its fields, and a malformed one reads as nulls', () => {
  const message = lockMessage({ version: 'v1.2.87', host: 'big-chungus', pid: 4242, pidStart: '123456', namespace: here, startedAt: '2026-12-10T14:00:00.000Z', cwd: '/home/x/hub', nonce: 'n1' });
  assert.deepEqual(parseLockMessage(message), { version: 'v1.2.87', host: 'big-chungus', pid: 4242, pidStart: '123456', namespace: here, startedAt: '2026-12-10T14:00:00.000Z', cwd: '/home/x/hub' });
  assert.deepEqual(parseLockMessage('garbage\npid: -3\nstarted_at: yesterday\nnamespace: -'), { version: null, host: null, pid: null, pidStart: null, namespace: null, startedAt: null, cwd: null });
});

test('stale only when death is proven in this pid namespace; age, another host or an unknown namespace never frees a lock', () => {
  const lock = { sha: 'a'.repeat(40), version: 'v1.2.86', host: 'big-chungus', pid: 77, pidStart: '5', namespace: here, startedAt: new Date(now - 48 * 3_600_000).toISOString(), cwd: '/x' };
  assert.match(staleReason(lock, { namespace: here, isAlive: () => false }), /pid 77 on big-chungus\) is gone/);
  assert.equal(staleReason(lock, { namespace: here, isAlive: () => true }), null, 'a live owner is held however old its lock is');
  assert.equal(staleReason(lock, { namespace: 'machine-2/pid:[1]', isAlive: () => false }), null, 'same hostname, other machine or container');
  assert.equal(staleReason({ ...lock, namespace: null }, { namespace: here, isAlive: () => false }), null, 'a lock from the Mac (no namespace)');
  assert.equal(staleReason(lock, { namespace: null, isAlive: () => false }), null, 'this host cannot say');
  const seen = [];
  staleReason(lock, { namespace: here, isAlive: (pid, start) => { seen.push([pid, start]); return true; } });
  assert.deepEqual(seen, [[77, '5']], 'the start time goes with the pid, so a reused pid reads as gone');
});

test('supervised custody is never automatically reclaimed on supervisor death', t => {
  const f = fixture(t);
  const lock = acquireReleaseLock({ version: 'v1.2.87', run: f.a, log: quiet, host: 'host', pid: 1001, namespace: here, supervised: true });
  assert.equal(readReleaseLock(f.b).supervised, true);
  assert.throws(() => acquireReleaseLock({ version: 'v1.2.88', run: f.b, log: quiet, namespace: here, isAlive: () => false }), /another hub release is running/);
  assert.equal(f.remoteRef(), lock.sha);
  const next = acquireReleaseLock({ version: 'v1.2.88', run: f.b, log: quiet, namespace: here, takeLock: true });
  assert.notEqual(next.sha, lock.sha);
});

test('this process: a start time and a namespace on Linux; a reused pid (other start time) is not alive', () => {
  if (process.platform !== 'linux') return;
  const start = procStart(process.pid);
  assert.match(start, /^\d+$/);
  assert.match(pidNamespace(), /^[0-9a-f]+\/pid:\[\d+\]$/);
  assert.equal(pidAlive(process.pid, start), true);
  assert.equal(pidAlive(process.pid, String(Number(start) + 1)), false);
  assert.equal(procStart(process.pid, () => '1 (a) b) S ' + Array.from({ length: 30 }, (_, i) => i + 1).join(' ')), '19', 'a ) in the command name: field 22');
});

test('a second release while one runs is refused at once, naming the running version and pid, and the lock is untouched', t => {
  const f = fixture(t);
  const first = acquireReleaseLock({ version: 'v1.2.86', run: f.a, log: quiet, host: 'big-chungus', pid: 1001, namespace: here, now, cwd: '/a', isAlive: () => true });
  assert.equal(f.remoteRef(), first.sha);
  assert.throws(
    () => acquireReleaseLock({ version: 'v1.2.87', run: f.b, log: quiet, host: 'big-chungus', pid: 2002, namespace: here, now, cwd: '/b', isAlive: () => true }),
    error => /another hub release is running: v1\.2\.86 \(pid 1001 on big-chungus/.test(error.message) && /--take-lock/.test(error.message),
  );
  assert.equal(f.remoteRef(), first.sha, 'the refused release changed nothing');
  const read = readReleaseLock(f.b);
  assert.equal(read.sha, first.sha);
  assert.equal(read.version, 'v1.2.86');
  assert.match(describeLock(read), /v1\.2\.86 \(pid 1001 on big-chungus, since .* in \/a; lock /);
});

test('two releases with every field the same still make different lock commits (the nonce), so only one gets the lock', t => {
  const f = fixture(t);
  const same = { version: 'v1.2.87', log: quiet, host: 'big-chungus', pid: 1001, pidStart: '9', namespace: here, now, cwd: '/a', isAlive: () => true };
  const first = acquireReleaseLock({ ...same, run: f.a });
  assert.throws(() => acquireReleaseLock({ ...same, run: f.b }), /another hub release is running/);
  assert.equal(f.remoteRef(), first.sha);
});

test('a lock whose process is gone in this namespace is taken over and said so; the old owner is fenced and cannot drop it', t => {
  const f = fixture(t);
  const dead = acquireReleaseLock({ version: 'v1.2.86', run: f.a, log: quiet, host: 'big-chungus', pid: 1001, namespace: here, now, isAlive: () => true });
  const lines = [];
  const taken = acquireReleaseLock({ version: 'v1.2.87', run: f.b, log: line => lines.push(line), host: 'big-chungus', pid: 2002, namespace: here, now, isAlive: pid => pid !== 1001 });
  assert.notEqual(taken.sha, dead.sha);
  assert.equal(f.remoteRef(), taken.sha);
  assert.match(lines.join('\n'), /RELEASE_LOCK taken over from v1\.2\.86 .*pid 1001 on big-chungus\) is gone/);
  assert.throws(() => assertLockHeld(dead, 'moving v1', f.a), /no longer ours \(now [0-9a-f]{8}\); this release stops before moving v1/);
  assert.doesNotThrow(() => assertLockHeld(taken, 'moving v1', f.b));
  assert.equal(releaseReleaseLock(dead, { run: f.a, log: quiet }), true, 'not ours any more: left alone, nothing to report');
  assert.equal(f.remoteRef(), taken.sha);
  assert.equal(releaseReleaseLock(taken, { run: f.b, log: quiet }), true);
  assert.equal(f.remoteRef(), '');
  assert.equal(lockHolder(f.a), null);
});

test('a live lock taken in another namespace, or from the Mac, is held; --take-lock takes it; a dropped lock lets the next release in', t => {
  const f = fixture(t);
  const mac = acquireReleaseLock({ version: 'v1.2.86', run: f.a, log: quiet, host: 'carries-macbook-air', pid: 1001, pidStart: null, namespace: null, now, isAlive: () => true });
  assert.throws(() => acquireReleaseLock({ version: 'v1.2.87', run: f.b, log: quiet, host: 'big-chungus', pid: 2002, namespace: here, now, isAlive: () => false }), /another hub release is running/);
  const taken = acquireReleaseLock({ version: 'v1.2.87', run: f.b, log: quiet, host: 'big-chungus', pid: 2002, namespace: here, now, isAlive: () => true, takeLock: true });
  assert.equal(f.remoteRef(), taken.sha);
  assert.throws(() => assertLockHeld(mac, 'moving v1 back', f.a), /stops before moving v1 back/);
  assert.equal(releaseReleaseLock(taken, { run: f.b, log: quiet }), true);
  assert.equal(readReleaseLock(f.a), null);
  assert.throws(() => assertLockHeld(taken, 'moving v1', f.b), /it is gone/);
  const next = acquireReleaseLock({ version: 'v1.2.88', run: f.a, log: quiet, host: 'big-chungus', pid: 3003, namespace: here, now, isAlive: () => true });
  assert.equal(f.remoteRef(), next.sha);
});

test('an origin that cannot be asked is never read as "no release is running", and a lock that cannot be dropped is said', () => {
  const run = (args, { allowFail = false } = {}) => {
    if (args[0] === 'commit-tree') return { ok: true, out: 'c'.repeat(40), err: '' };
    if (args[0] === 'push' || args[0] === 'ls-remote') return { ok: false, out: '', err: 'fatal: unable to access' };
    if (!allowFail) throw new Error('unexpected');
    return { ok: false, out: '', err: '' };
  };
  assert.throws(() => acquireReleaseLock({ version: 'v1.2.87', run, log: quiet }), /cannot tell whether a release is running/);
  const lines = [];
  assert.equal(releaseReleaseLock({ sha: 'd'.repeat(40) }, { run, log: line => lines.push(line) }), false);
  assert.match(lines.join('\n'), /RELEASE_LOCK_LEFT dddddddd: could not drop it \(fatal: unable to access\)\. Drop it by hand: git push origin --force-with-lease=refs\/hub\/release-lock:d{40} :refs\/hub\/release-lock/);
  assert.throws(() => assertLockHeld({ sha: 'd'.repeat(40) }, 'moving v1', run), /cannot tell/);
});

test('every network git call of the lock is bounded in time', () => {
  const timeouts = [];
  const run = (args, { timeout } = {}) => {
    if (args[0] !== 'commit-tree') timeouts.push([args[0], timeout]);
    if (args[0] === 'commit-tree') return { ok: true, out: 'e'.repeat(40), err: '' };
    if (args[0] === 'ls-remote') return { ok: true, out: `${'e'.repeat(40)}\t${releaseLockRef}`, err: '' };
    return { ok: true, out: '', err: '' };
  };
  const lock = acquireReleaseLock({ version: 'v1.2.87', run, log: quiet });
  releaseReleaseLock(lock, { run, log: quiet });
  assert.ok(timeouts.length >= 3);
  for (const [verb, timeout] of timeouts) assert.ok(timeout > 0, `${verb} has a timeout`);
});

test('stopGate stops the whole process group of the gate, grandchildren included, before it returns', async t => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'release-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'grandchild.pid');
  writeFileSync(join(dir, 'gate.sh'), `sleep 300 & echo $! > ${pidFile}\nwait\n`);
  const child = spawn('sh', [join(dir, 'gate.sh')], { detached: true, stdio: 'ignore' });
  let grandchild = null;
  for (let i = 0; i < 100 && !grandchild; i++) {
    await new Promise(done => setTimeout(done, 20));
    try { grandchild = Number(execFileSync('cat', [pidFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()) || null; } catch { /* not yet */ }
  }
  assert.ok(grandchild, 'the gate started its grandchild');
  await stopGate(child, 5_000);
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'the gate itself is gone');
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) { alive = pidAlive(grandchild); if (alive) await new Promise(done => setTimeout(done, 20)); }
  assert.equal(alive, false, 'the grandchild is gone too');
});
