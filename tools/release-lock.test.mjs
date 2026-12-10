// MOBI-83: the release lock. Two sessions released from one checkout at the same time on 2026-12-10 (v1.2.85 and
// v1.2.86); nothing stopped the second. These tests run the lock against a real bare repository as origin, so the
// create-if-absent lease is the server's, not a fake's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireReleaseLock, describeLock, gitIn, lockMessage, parseLockMessage, readReleaseLock, releaseLockRef, releaseLockStaleMs, releaseReleaseLock, staleReason } from './release.mjs';

// No global hooks (the machine's pre-push guard) and a fixed identity: the test is about the lease, nothing else.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'release-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  sh(root, 'init', '-q', '--bare', 'origin.git');
  const clone = name => {
    sh(root, 'clone', '-q', join(root, 'origin.git'), name);
    const dir = join(root, name);
    return gitIn(dir, env);
  };
  return { root, a: clone('a'), b: clone('b'), remoteRef: () => sh(join(root, 'origin.git'), 'for-each-ref', '--format=%(objectname)', releaseLockRef) };
}

const quiet = () => {};
const now = Date.parse('2026-12-10T14:00:00Z');

test('the lock message round-trips its fields, and a malformed one reads as nulls', () => {
  const message = lockMessage({ version: 'v1.2.87', host: 'big-chungus', pid: 4242, startedAt: '2026-12-10T14:00:00.000Z', cwd: '/home/x/hub' });
  assert.deepEqual(parseLockMessage(message), { version: 'v1.2.87', host: 'big-chungus', pid: 4242, startedAt: '2026-12-10T14:00:00.000Z', cwd: '/home/x/hub' });
  assert.deepEqual(parseLockMessage('garbage\npid: -3\nstarted_at: yesterday'), { version: null, host: null, pid: null, startedAt: null, cwd: null });
});

test('stale: a dead pid on this host, or older than the stale age anywhere; a live pid or another host young is held', () => {
  const lock = { sha: 'a'.repeat(40), version: 'v1.2.86', host: 'big-chungus', pid: 77, startedAt: new Date(now - 60_000).toISOString(), cwd: '/x' };
  assert.match(staleReason(lock, { host: 'big-chungus', now, isAlive: () => false }), /pid 77 on big-chungus is gone/);
  assert.equal(staleReason(lock, { host: 'big-chungus', now, isAlive: () => true }), null);
  assert.equal(staleReason(lock, { host: 'carries-macbook-air', now, isAlive: () => false }), null, 'a pid on another host cannot be checked from here');
  const old = { ...lock, startedAt: new Date(now - releaseLockStaleMs - 60_000).toISOString() };
  assert.match(staleReason(old, { host: 'carries-macbook-air', now, isAlive: () => true }), /h old/);
  assert.equal(staleReason({ ...lock, host: null, pid: null, startedAt: null }, { host: 'big-chungus', now }), null, 'an unreadable lock is held');
});

test('a second release while one runs is refused at once, naming the running version and pid, and the lock is untouched', t => {
  const f = fixture(t);
  const first = acquireReleaseLock({ version: 'v1.2.86', run: f.a, log: quiet, host: 'big-chungus', pid: 1001, now, cwd: '/a', isAlive: () => true });
  assert.equal(f.remoteRef(), first.sha);
  assert.throws(
    () => acquireReleaseLock({ version: 'v1.2.87', run: f.b, log: quiet, host: 'big-chungus', pid: 2002, now, cwd: '/b', isAlive: () => true }),
    error => /another hub release is running: v1\.2\.86 \(pid 1001 on big-chungus/.test(error.message) && /--take-lock/.test(error.message),
  );
  assert.equal(f.remoteRef(), first.sha, 'the refused release changed nothing');
  const read = readReleaseLock(f.b);
  assert.equal(read.sha, first.sha);
  assert.equal(read.version, 'v1.2.86');
  assert.match(describeLock(read), /v1\.2\.86 \(pid 1001 on big-chungus, since .* in \/a; lock /);
});

test('a lock whose pid is dead on this host is taken over and said so; the old owner then cannot drop the new lock', t => {
  const f = fixture(t);
  const dead = acquireReleaseLock({ version: 'v1.2.86', run: f.a, log: quiet, host: 'big-chungus', pid: 1001, now, isAlive: () => true });
  const lines = [];
  const taken = acquireReleaseLock({ version: 'v1.2.87', run: f.b, log: line => lines.push(line), host: 'big-chungus', pid: 2002, now, isAlive: pid => pid !== 1001 });
  assert.notEqual(taken.sha, dead.sha);
  assert.equal(f.remoteRef(), taken.sha);
  assert.match(lines.join('\n'), /RELEASE_LOCK taken over from v1\.2\.86 .*pid 1001 on big-chungus is gone/);
  assert.equal(releaseReleaseLock(dead, { run: f.a, log: quiet }), false, 'a lease on the old sha cannot delete the new lock');
  assert.equal(f.remoteRef(), taken.sha);
  assert.equal(releaseReleaseLock(taken, { run: f.b, log: quiet }), true);
  assert.equal(f.remoteRef(), '');
});

test('--take-lock takes a live lock; a dropped lock lets the next release in', t => {
  const f = fixture(t);
  const live = acquireReleaseLock({ version: 'v1.2.86', run: f.a, log: quiet, host: 'carries-macbook-air', pid: 1001, now, isAlive: () => true });
  const taken = acquireReleaseLock({ version: 'v1.2.87', run: f.b, log: quiet, host: 'big-chungus', pid: 2002, now, isAlive: () => true, takeLock: true });
  assert.equal(f.remoteRef(), taken.sha);
  assert.equal(releaseReleaseLock(taken, { run: f.b, log: quiet }), true);
  assert.equal(readReleaseLock(f.a), null);
  const next = acquireReleaseLock({ version: 'v1.2.88', run: f.a, log: quiet, host: 'big-chungus', pid: 3003, now, isAlive: () => true });
  assert.equal(f.remoteRef(), next.sha);
  assert.notEqual(next.sha, live.sha);
});

test('an origin that cannot be asked is never read as "no release is running"', () => {
  const run = (args, { allowFail = false } = {}) => {
    if (args[0] === 'commit-tree') return { ok: true, out: 'c'.repeat(40), err: '' };
    if (args[0] === 'push') return { ok: false, out: '', err: 'fatal: unable to access' };
    if (args[0] === 'ls-remote') return { ok: false, out: '', err: 'fatal: unable to access' };
    if (!allowFail) throw new Error('unexpected');
    return { ok: false, out: '', err: '' };
  };
  assert.throws(() => acquireReleaseLock({ version: 'v1.2.87', run, log: quiet }), /cannot tell whether a release is running/);
});
