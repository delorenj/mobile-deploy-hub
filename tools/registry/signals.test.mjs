// Story 11.2 (AD-57): `claimantOf` turns any waiter row — this pin's, a pushed view's or an older pin's without the field — into the
// Claimant object {kind, holder, repo, run}, one test per row of the spec's I/O matrix, plus an end-to-end pass over a real
// `statusView` of a temp lock dir. Hermetic: temp dirs, an injected adb wire and inventory, a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTicket } from '../ci/lib/lock.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import * as claims from '../device/claims.mjs';
import { fakeWire } from '../device/wire-fixtures.mjs';
import { CLAIMANT_KEYS, claimantOf } from './signals.mjs';

hermetic();

// Every answer is an object with exactly CLAIMANT_KEYS, in order.
const claim = row => {
  const result = claimantOf(row);
  assert.equal(typeof result === 'object' && result !== null, true, 'an object, never a string');
  assert.deepEqual(Object.keys(result), [...CLAIMANT_KEYS]);
  return result;
};

test('an API person Lease waiter keeps its recorded kind', () => {
  assert.deepEqual(claim({ kind: 'lease', claimant_kind: 'person', holder: 'jarad', repo: null, run: null }),
    { kind: 'person', holder: 'jarad', repo: null, run: null });
});

test('a CLI agent Lease waiter keeps its recorded kind', () => {
  assert.deepEqual(claim({ kind: 'lease', claimant_kind: 'agent' }).kind, 'agent');
});

test('a deploy job waiter (ticket has claimant_kind: null) is a deploy', () => {
  assert.deepEqual(claim({ kind: 'job', claimant_kind: null, holder: 'delorenj/gruvato#77', repo: 'delorenj/gruvato', run: '77' }),
    { kind: 'deploy', holder: 'delorenj/gruvato#77', repo: 'delorenj/gruvato', run: '77' });
});

test('a catch-up waiter is a hub-job', () => {
  assert.equal(claim({ kind: 'hub-job', claimant_kind: null }).kind, 'hub-job');
});

test('a v1.2.46-shape Lease ticket (no claimant_kind) says nothing: kind null', () => {
  assert.deepEqual(claim({ kind: 'lease', claimant_kind: null, holder: 'old-agent' }),
    { kind: null, holder: 'old-agent', repo: null, run: null });
});

test('a row from an older pin\'s view (no claimant_kind key) falls back on its kind', () => {
  assert.equal(claim({ kind: 'job' }).kind, 'deploy');
  assert.equal(claim({ kind: 'hub-job' }).kind, 'hub-job');
  assert.equal(claim({ kind: 'lease' }).kind, null);
});

test('a row with no kind is a Lease (ticketKind owns the rule): kind null', () => {
  assert.deepEqual(claim({ holder: 'x' }), { kind: null, holder: 'x', repo: null, run: null });
  assert.equal(claim({ kind: null }).kind, null);
  assert.equal(claim({ kind: '' }).kind, null);
});

test('a junk claimant_kind is no value and the fallback applies', () => {
  assert.equal(claim({ claimant_kind: 7, kind: 'job' }).kind, 'deploy');
  assert.equal(claim({ claimant_kind: '', kind: 'job' }).kind, 'deploy');
});

test('extra unknown keys are ignored; the answer is exactly the four keys, fresh each call', () => {
  const row = { kind: 'job', claimant_kind: null, holder: 'h', future_field: 1 };
  const first = claimantOf(row);
  const second = claimantOf(row);
  assert.deepEqual(Object.keys(first), ['kind', 'holder', 'repo', 'run']);
  assert.notEqual(first, second, 'a fresh object every call');
});

// A real statusView over four tickets in one queue: a Lease with claimant_kind 'person', a job, a hub-job and a v1.2.46-shape Lease
// (a buildTicket body with the claimant_kind key deleted).
test('statusView rows map to person, deploy, hub-job and null claimants', async () => {
  const T0 = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'signals-view-'));
  try {
    const env = { PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_DEVICE_POLL_MS: '5', HUB_ADB_SERVER_PORT: '5037' };
    const ctx = claims.createContext({
      env, now: () => T0, fleet: claims.loadFleet(env), policy: loadPolicy().policy,
      adbWire: fakeWire({ listed: [] }), inventory: () => ({ adb_servers: [], emulators: [], xvfb: [] }),
      adbFactory: () => { throw new Error('status must never build an adb client'); },
    });
    const queue = join(env.HUB_LOCK_DIR, 'adb.queue');
    mkdirSync(queue, { recursive: true });
    const file = n => `${String(T0).padStart(15, '0')}-00000${n}-00000001.json`;
    const lease = id => buildTicket('lease', { env, requested: T0, lease_id: id, holder: 'jarad', why: 'queued', expires_at: new Date(T0 + 3_600_000).toISOString() });
    writeFileSync(join(queue, file(1)), JSON.stringify({ ...lease('w-person'), claimant_kind: 'person' }));
    writeFileSync(join(queue, file(2)), JSON.stringify(buildTicket('job', { env: { ...env, GITHUB_REPOSITORY: 'delorenj/gruvato', GITHUB_RUN_ID: '77' }, requested: T0 })));
    writeFileSync(join(queue, file(3)), JSON.stringify(buildTicket('hub-job', { env, requested: T0 })));
    const old = lease('w-old');
    delete old.claimant_kind;
    writeFileSync(join(queue, file(4)), JSON.stringify(old));
    const view = await claims.statusView('linux', { audience: 'local' }, ctx);
    assert.equal(view.waiters.length, 4);
    assert.deepEqual(view.waiters.map(row => claimantOf(row).kind), ['person', 'deploy', 'hub-job', null]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
