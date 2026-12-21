import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileReceipts, owedBuilds, qualifying, reconcile } from './autoship.mjs';
import { parsePolicy } from './ci/lib/policy.mjs';

const repo = 'delorenj/tower-of-lost-things';
const cfg = { enabled: true, quiet_minutes: 20, min_interval_minutes: 60 };
const app = { slug: 'tower-of-lost-things', auto_ship: cfg };
const now = Date.parse('2026-12-10T12:00:00Z');
const S = 'a'.repeat(40), T = 'b'.repeat(40);
const commit = { message: 'feat: build', date: '2026-12-10T10:00:00Z', files: ['src/app.js'] };
const run = extra => ({ databaseId: 4, headSha: T, status: 'completed', conclusion: 'success', displayTitle: 'Deploy REAL both bump=patch', createdAt: '2026-12-10T09:00:00Z', url: 'https://x/4', ...extra });
const complete = { verdict: 'COMPLETE', version: '1.0.9', bumped: true, owed: [] };
const owesTestflight = { verdict: 'INCOMPLETE', version: '1.0.9', bumped: true, owed: [{ target: 'iPad', status: 'skipped' }, { target: 'TestFlight', status: 'missing' }] };

// A little world: GitHub's runs and verdicts, main, the commits since the tag, the Mac, the receipts, and ship's calls.
function world({ runs = [], completions = {}, main = S, commits = [], mac = 'online', book = {}, verdict = 'COMPLETE', shipThrows = null } = {}) {
  const state = { shipped: [], alerts: [], logs: [], book: structuredClone(book), mainReads: 0 };
  const deps = {
    listRuns: async () => runs,
    completionOf: async (_repo, id) => completions[id] ?? null,
    mainSha: async () => { state.mainReads++; return main; },
    inspect: async (_repo, _app, sha) => { assert.equal(sha, main, 'inspection is bound to the main that was read'); return commits; },
    macState: async () => ({ state: mac }),
    ship: async ({ onRealSending, onRealAccepted, ...options }) => { state.shipped.push(options); if (shipThrows) throw shipThrows; if (!['MOVED', 'BUSY', 'BLOCKED'].includes(verdict)) onRealSending(); return { verdict, run: { databaseId: 99 } }; },
    receipts: { read: () => structuredClone(state.book), write: (_slug, value) => { state.book = structuredClone(value); } },
    alert: message => state.alerts.push(message),
    lock: (_slug, fn) => fn(),
    now: () => now,
    log: line => state.logs.push(line),
  };
  return { state, deps, go: (extra = {}) => reconcile(repo, app, { ...deps, ...extra }) };
}

test('what qualifies: docs, BMAD output and release commits do not; a code change does', () => {
  assert.equal(qualifying(commit), true);
  assert.equal(qualifying({ ...commit, files: ['docs/a.png', 'x.md'] }), false);
  assert.equal(qualifying({ ...commit, message: 'chore(release): v1.2.3' }), false);
});

test('skipped apps are never inspected', async () => {
  const no = () => { throw Error('touched'); };
  assert.equal(await reconcile(repo, {}, { listRuns: no, log: () => {} }), 'SKIPPED');
});

test('a queued or running real run is BUSY, and nothing else is read', async () => {
  const w = world({ runs: [run({ status: 'in_progress', conclusion: null })] });
  assert.equal(await w.go(), 'BUSY');
  assert.equal(w.state.mainReads, 0);
  assert.deepEqual(w.state.shipped, []);
});

test('a red real run that spent its version gets exactly one rerun through ship, then FAILED with one alert, never a loop', async () => {
  const red = run({ conclusion: 'failure', createdAt: '2026-12-10T11:00:00Z' });
  const w = world({ runs: [red], completions: { 4: { verdict: 'RED', version: '1.0.9', bumped: true, owed: [] } }, commits: [commit] });
  assert.equal(await w.go(), 'RECOVER');
  assert.deepEqual(w.state.shipped, [{ repo, reruns: 1, expectRecoveryId: 4 }]);
  assert.ok(w.state.book.recovered['4']);
  assert.equal(await w.go(), 'FAILED');
  assert.equal(await w.go(), 'FAILED');
  assert.equal(w.state.shipped.length, 1, 'no second rerun');
  assert.equal(w.state.alerts.length, 1, 'one alert, not one per pass');
  assert.match(w.state.alerts[0], /still red after its one automatic rerun.*--abandon 4/);
});

test('a red run before its bump is not retried on the same commit; a new commit ships', async () => {
  const red = run({ conclusion: 'failure', headSha: S, createdAt: '2026-12-10T09:00:00Z' });
  const unbumped = { 4: { verdict: 'RED', bumped: false, owed: [] } };
  assert.equal(await world({ runs: [red], completions: unbumped, commits: [commit] }).go(), 'FAILED');
  const w = world({ runs: [{ ...red, headSha: T }], completions: unbumped, commits: [commit] });
  assert.equal(await w.go(), 'DISPATCH');
  assert.equal(w.state.shipped[0].expectSha, S);
});

test('an unreadable verdict is never treated as delivered', async () => {
  for (const conclusion of ['success', 'failure']) {
    const w = world({ runs: [run({ conclusion, createdAt: '2026-12-10T11:00:00Z' })], commits: [commit] });
    assert.equal(await w.go(), 'FAILED', conclusion);
    assert.deepEqual(w.state.shipped, []);
  }
});

test('a green run that skipped TestFlight is OWED while the Mac is offline and REDELIVERED once it is back; a redelivery that still owes is FAILED', async () => {
  const offline = world({ runs: [run()], completions: { 4: owesTestflight }, mac: 'offline' });
  assert.equal(await offline.go(), 'OWED');
  assert.deepEqual(offline.state.shipped, []);
  assert.equal(await world({ runs: [run()], completions: { 4: owesTestflight }, mac: 'unknown' }).go(), 'OWED');

  const back = world({ runs: [run()], completions: { 4: owesTestflight }, mac: 'online' });
  assert.equal(await back.go(), 'REDELIVER');
  assert.deepEqual(back.state.shipped, [{ repo, reruns: 0, expectSha: S }]);
  assert.equal(back.state.book.redelivered.from, 4);

  // The redelivery (run 5) went out and still owes TestFlight: alert, do not burn another version.
  const again = world({ runs: [run(), run({ databaseId: 5, createdAt: '2026-12-10T13:00:00Z' })], completions: { 5: owesTestflight }, book: { redelivered: { from: 4, at: '2026-12-10T12:00:00Z' } } });
  assert.equal(await again.go({ now: () => Date.parse('2026-12-10T15:00:00Z') }), 'FAILED');
  assert.deepEqual(again.state.shipped, []);
});

test('a redelivery waits for the interval; a pending device install is the catch-up\'s and settles an earlier redelivery', async () => {
  assert.equal(await world({ runs: [run({ createdAt: '2026-12-10T11:30:00Z' })], completions: { 4: owesTestflight } }).go(), 'RATE_LIMITED');
  const pending = { verdict: 'INCOMPLETE', version: '1.0.9', bumped: true, owed: [{ target: 'iPad', status: 'pending' }] };
  assert.deepEqual(owedBuilds(pending), []);
  const w = world({ runs: [run()], completions: { 4: pending }, book: { redelivered: { from: 3, at: '2026-12-10T08:00:00Z' } } });
  assert.equal(await w.go(), 'PENDING', 'nothing to build, but not proved delivered either');
  assert.equal(w.state.book.redelivered, null);
});

test('landed changes: quiet window, rate limit, then one dispatch bound to the inspected commit with no dry preflight', async () => {
  const done = { 4: complete };
  assert.equal(await world({ runs: [run()], completions: done }).go(), 'UP_TO_DATE');
  assert.equal(await world({ runs: [run()], completions: done, commits: [{ ...commit, date: '2026-12-10T11:50:00Z' }] }).go(), 'WAITING');
  assert.equal(await world({ runs: [run({ createdAt: '2026-12-10T11:30:00Z' })], completions: done, commits: [commit] }).go(), 'RATE_LIMITED');
  const w = world({ runs: [run()], completions: done, commits: [commit] });
  assert.equal(await w.go(), 'DISPATCH');
  assert.deepEqual(w.state.shipped, [{ repo, reruns: 0, expectSha: S }]);
  assert.equal(w.state.book.dispatched.sha, S);
  // The same commit is never dispatched twice, even if its run is not visible yet.
  assert.equal(await w.go(), 'FAILED');
  assert.equal(w.state.shipped.length, 1);
});

test('plan mode reads and reports, but never ships, writes a receipt or alerts', async () => {
  for (const shape of [
    { runs: [run()], completions: { 4: complete }, commits: [commit] },
    { runs: [run()], completions: { 4: owesTestflight } },
    { runs: [run({ conclusion: 'failure', createdAt: '2026-12-10T11:00:00Z' })], completions: { 4: { verdict: 'RED', bumped: true, owed: [] } } },
    { runs: [run()], completions: {} },
  ]) {
    const w = world(shape);
    await w.go({ plan: true, lock: () => { throw Error('plan takes no lock'); } });
    assert.deepEqual([w.state.shipped, w.state.alerts, w.state.book], [[], [], {}]);
  }
});

test('passes are serialized per app; a pass that finds the lock held is LOCKED, not an error', async () => {
  const w = world({ runs: [run()], completions: { 4: complete }, commits: [commit] });
  const held = Object.assign(new Error('HUB_LOCK_TIMEOUT autoship-tower-of-lost-things is held'), { code: 'HUB_LOCK_TIMEOUT' });
  assert.equal(await w.go({ lock: () => { throw held; } }), 'LOCKED');
  await assert.rejects(w.go({ lock: () => { throw new Error('disk full'); } }), /disk full/);
});

test('file receipts round-trip atomically and read empty when absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoship-'));
  try {
    const receipts = fileReceipts(dir);
    assert.deepEqual(receipts.read('x'), {});
    receipts.write('x', { dispatched: { sha: S } });
    assert.deepEqual(receipts.read('x'), { dispatched: { sha: S } });
    assert.equal(JSON.parse(readFileSync(join(dir, 'x.json'), 'utf8')).dispatched.sha, S);
    writeFileSync(join(dir, 'x.json'), '{broken');
    assert.throws(() => receipts.read('x'), SyntaxError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('auto ship policy is strictly parsed', () => {
  const source = JSON.parse(readFileSync(new URL('./ci/policy.json', import.meta.url)));
  const tower = source.apps[repo];
  for (const bad of [{ ...cfg, enabled: 'true' }, { ...cfg, quiet_minutes: 0 }, { ...cfg, min_interval_minutes: 1.5 }, { ...cfg, unexpected: true }, { enabled: false }]) {
    tower.auto_ship = bad;
    assert.throws(() => parsePolicy(JSON.stringify(source)));
  }
  delete tower.auto_ship;
  assert.doesNotThrow(() => parsePolicy(JSON.stringify(source)));
});

test('dispatch polling accepts asynchronous run lists', async () => {
  const { dispatchRun } = await import('./deploy.mjs');
  let polls = 0, sent = 0;
  const found = { event: 'workflow_dispatch', databaseId: 5, headSha: S, displayTitle: 'REAL' };
  const started = await dispatchRun({ gh: () => { sent++; }, args: [], listRuns: async () => ++polls === 1 ? [] : [found], after: 4, sha: S, sleep: async () => {}, log: () => {}, pollMs: 1, timeoutMs: 5 });
  assert.deepEqual(started, [found]);
  assert.equal(sent, 1);
});

test('a receipt stands only for a run that may exist: ship dispatching nothing (moved, busy, blocked, an early throw) takes it back', async () => {
  for (const verdict of ['MOVED', 'BUSY', 'BLOCKED']) {
    const w = world({ runs: [run()], completions: { 4: complete }, commits: [commit], verdict });
    assert.equal(await w.go(), 'DISPATCH');
    assert.equal(w.state.book.dispatched, undefined, verdict);
    assert.equal(await w.go(), 'DISPATCH', `${verdict}: the next pass tries again`);
  }
  const redeliver = world({ runs: [run()], completions: { 4: owesTestflight }, verdict: 'MOVED' });
  assert.equal(await redeliver.go(), 'REDELIVER');
  assert.equal(redeliver.state.book.redelivered, undefined);
  const red = world({ runs: [run({ conclusion: 'failure', createdAt: '2026-12-10T11:00:00Z' })], completions: { 4: { verdict: 'RED', bumped: true, owed: [] } }, verdict: 'BUSY' });
  assert.equal(await red.go(), 'RECOVER');
  assert.deepEqual(red.state.book.recovered, {});
  const threw = world({ runs: [run()], completions: { 4: complete }, commits: [commit], shipThrows: new Error('gh down') });
  await assert.rejects(threw.go(), /gh down/);
  assert.equal(threw.state.book.dispatched, undefined);
  const kept = world({ runs: [run()], completions: { 4: complete }, commits: [commit], verdict: 'UNKNOWN' });
  await kept.go();
  assert.equal(kept.state.book.dispatched.sha, S, 'a run may be in flight: the receipt stays');
});

test('a thrown error after transport entry keeps the durable unknown fence', async () => {
  const w = world({ runs: [run()], completions: { 4: complete }, commits: [commit] });
  let sends = 0;
  w.deps.ship = async ({ onRealSending }) => { onRealSending(); sends++; throw new Error('lost after send'); };
  await assert.rejects(w.go(), /lost after send/);
  assert.ok(w.state.book.unknown);
  assert.equal(await w.go(), 'FAILED');
  assert.equal(sends, 1);
});

test('a red run that spent its version and aged past the rerun window is never up to date: one new version, then an alert', async () => {
  const aged = run({ conclusion: 'failure', createdAt: '2026-12-01T09:00:00Z' });
  const w = world({ runs: [aged], completions: { 4: { verdict: 'RED', version: '1.0.8', bumped: true, owed: [] } } });
  assert.equal(await w.go(), 'REDELIVER');
  assert.deepEqual(w.state.shipped, [{ repo, reruns: 0, expectSha: S }]);
  assert.equal(w.state.book.redelivered.from, 4);
});
