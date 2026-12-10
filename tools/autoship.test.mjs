import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decide, reconcile } from './autoship.mjs';
import { parsePolicy } from './ci/lib/policy.mjs';
const cfg = { enabled: true, quiet_minutes: 20, min_interval_minutes: 60 };
const now = Date.parse('2026-12-10T12:00:00Z');
const commit = { message: 'feat: build', date: '2026-12-10T10:00:00Z', files: ['src/app.js'] };
const real = { databaseId: 4, status: 'completed', conclusion: 'success', displayTitle: 'REAL', createdAt: '2026-12-10T11:50:00Z' };
test('classifies landed changes and run state', () => {
  assert.equal(decide([], [], cfg, now), 'UP_TO_DATE');
  assert.equal(decide([], [{ ...real, status: 'queued' }], cfg, now), 'BUSY');
  assert.equal(decide([], [{ ...real, conclusion: 'failure' }], cfg, now), 'RECOVERY_REQUIRED');
  assert.equal(decide([{ ...commit, files: ['docs/a.png', 'x.md'] }], [], cfg, now), 'UP_TO_DATE');
  assert.equal(decide([{ ...commit, message: 'chore(release): v1.2.3' }], [], cfg, now), 'UP_TO_DATE');
  assert.equal(decide([{ ...commit, date: '2026-12-10T11:50:00Z' }], [], cfg, now), 'WAITING');
  assert.equal(decide([commit], [{ ...real, status: 'queued' }], cfg, now), 'BUSY');
  assert.equal(decide([commit], [real], cfg, now), 'RATE_LIMITED');
  assert.equal(decide([commit], [], cfg, now), 'DISPATCH');
  assert.equal(decide([commit], [{ ...real, conclusion: 'failure', createdAt: '2026-12-10T09:00:00Z' }], cfg, now), 'RECOVERY_REQUIRED');
});
test('skipped apps are never inspected, and plan never dispatches', async () => {
  const no = () => { throw Error('touched'); };
  assert.equal(await reconcile('a/b', {}, { inspect: no, log: () => {} }), 'SKIPPED');
  assert.equal(await reconcile('a/b', { auto_ship: cfg }, { inspect: async () => [commit], listRuns: async () => [], dispatch: no, plan: true, now: () => now, log: () => {} }), 'DISPATCH');
});
test('serialized checks prevent concurrent dispatch', async () => {
  let queue = Promise.resolve(), runs = [], sent = 0;
  const deps = { inspect: async () => [commit], listRuns: async () => runs, dispatch: async () => { sent++; runs = [{ ...real, status: 'queued' }]; }, lock: (_name, fn) => { const next = queue.then(fn); queue = next; return next; }, now: () => now, log: () => {} };
  assert.deepEqual(await Promise.all([reconcile('a/b', { slug: 'x', auto_ship: cfg }, deps), reconcile('a/b', { slug: 'x', auto_ship: cfg }, deps)]), ['DISPATCH', 'BUSY']);
  assert.equal(sent, 1);
});
test('auto ship policy is strictly parsed', () => {
  const source = JSON.parse(readFileSync(new URL('./ci/policy.json', import.meta.url)));
  const app = source.apps['delorenj/tower-of-lost-things'];
  for (const bad of [{ ...cfg, enabled: 'true' }, { ...cfg, quiet_minutes: 0 }, { ...cfg, min_interval_minutes: 1.5 }, { ...cfg, unexpected: true }, { enabled: false }]) {
    app.auto_ship = bad;
    assert.throws(() => parsePolicy(JSON.stringify(source)));
  }
  delete app.auto_ship;
  assert.doesNotThrow(() => parsePolicy(JSON.stringify(source)));
});

test('dispatch polling accepts asynchronous run lists', async () => {
  const { dispatchRun } = await import('./deploy.mjs');
  let polls = 0, sent = 0;
  const sha = 'a'.repeat(40);
  const run = { event: 'workflow_dispatch', databaseId: 5, headSha: sha, displayTitle: 'REAL' };
  const found = await dispatchRun({ gh: () => { sent++; }, args: [], listRuns: async () => ++polls === 1 ? [] : [run], after: 4, sha, sleep: async () => {}, log: () => {}, pollMs: 1, timeoutMs: 5 });
  assert.deepEqual(found, [run]);
  assert.equal(sent, 1);
});
