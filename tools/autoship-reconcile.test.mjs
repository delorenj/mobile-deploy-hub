import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileReceipts, main, reconcile } from './autoship.mjs';
import { parseArguments, ship } from './deploy.mjs';
import { completionOf } from './ci/lib/completion.mjs';
import { loadPolicy } from './ci/lib/policy.mjs';
import { withLock } from './ci/lib/lock.mjs';

const repo = 'delorenj/tower-of-lost-things', sha = 'a'.repeat(40), now = Date.parse('2026-12-10T12:00:00Z');
const app = { slug: 'mobi-128', auto_ship: { enabled: true, quiet_minutes: 20, min_interval_minutes: 60 } };
const run = (id, conclusion = 'success') => ({ databaseId: id, headSha: id === 4 ? 'b'.repeat(40) : sha, event: 'workflow_dispatch', status: 'completed', conclusion, createdAt: '2026-12-10T09:00:00Z', displayTitle: 'Deploy REAL', url: `https://example.test/${id}` });

function fixture(t, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'mobi128-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receipts = fileReceipts(dir), last = run(4, mode === 'recover' ? 'failure' : 'success');
  const old = mode === 'recover' ? { verdict: 'RED', bumped: true, version: '1.0.0', owed: [] } : mode === 'redeliver' ? { verdict: 'INCOMPLETE', bumped: true, version: '1.0.0', owed: [{ target: 'S26', status: 'skipped' }] } : { verdict: 'COMPLETE', bumped: true, version: '1.0.0', owed: [] };
  let sends = 0, accepted = false, source = sha, evidenceMode = 'ok', change = false, calls = 0;
  const gh = args => {
    if (args[0] === 'api' && args.includes('POST')) { sends++; accepted = true; return JSON.stringify({ workflow_run_id: 5 }); }
    if (args[0] === 'run' && args[1] === 'rerun') { sends++; accepted = true; return ''; }
    if (args[0] === 'run' && args[1] === 'list') { if (accepted) throw Error('provider poll unavailable'); return JSON.stringify([last]); }
    if (args[0] === 'api') {
      const path = args.find(a => a.startsWith('repos/')) ?? '';
      if (path.endsWith('/commits/main')) return source;
      if (path.includes('/contents/tools/ci/policy.json')) throw Error('missing');
      if (path.includes('/contents/')) return '';
      if (path.endsWith('/actions/runs/4')) return JSON.stringify({ id: 4, head_sha: 'b'.repeat(40), status: 'completed', conclusion: 'failure', run_attempt: 1 });
    }
    throw Error(`unexpected gh call ${args.join(' ')}`);
  };
  const deps = { receipts, lock: (_s, fn) => fn(), now: () => now, log: () => {},
    listRuns: async () => [last], completionOf: async () => old, mainSha: async () => source,
    inspect: async () => [{ message: 'feat: source', date: '2026-12-10T09:00:00Z', files: ['src/a'] }], macState: async () => ({ state: 'online' }),
    ship: ({ onRealSending, onRealAccepted, ...options }) => ship({ ...parseArguments(['ship', '--repo', repo, '--preflight', 'false']), ...options, captureDispatch: true }, { gh, onRealSending, onRealAccepted, evidenceReader: () => ({ kind: 'private', producerAttempt: 1, receipt: old }), git: () => '', now: () => now, sleep: async () => {}, log: () => {}, timeoutMs: 1, pollMs: 1 }),
  };
  const id = mode === 'recover' ? 4 : 5, attempt = mode === 'recover' ? 2 : 1;
  const info = { id, repository: { full_name: repo }, event: 'workflow_dispatch', path: '.github/workflows/deploy.yml', status: 'completed', conclusion: 'success', run_attempt: attempt, head_sha: mode === 'recover' ? 'b'.repeat(40) : sha, display_title: 'Deploy REAL both bump=patch' };
  const proof = completionOf({ policy: loadPolicy().policy, repo, run: { id: String(id), attempt }, version: '1.0.0', commit: 'c'.repeat(40), platform: 'both', dryRun: false, bumped: true });
  let block = null;
  const rd = { receipts, lock: (slug, fn) => withLock(`autoship-${slug}`, fn, { env: { HUB_LOCK_DIR: join(dir, 'locks'), HUB_EVENT_DIR: join(dir, 'events') }, kind: 'hub-job', timeoutMs: 0, log: () => {} }), runInfo: async () => { calls++; if (block) { const wait = block; block = null; await wait(); } return evidenceMode === 'wrong-run' ? { ...info, id: id + 1 } : info; }, evidence: async () => {
    if (change) receipts.write(app.slug, { ...receipts.read(app.slug), changed: true });
    if (evidenceMode === 'missing') throw Error('missing');
    if (evidenceMode === 'wrong-attempt') return { kind: 'private', producerAttempt: attempt + 1, receipt: proof };
    return { kind: 'private', producerAttempt: attempt, receipt: proof };
  } };
  const args = ['reconcile', '--app', repo, '--run', String(id), '--attempt', String(attempt)];
  const command = extra => main([...args, ...(extra ?? [])], { policy: { apps: { [repo]: app } }, deps: rd, log: () => {} });
  return { start: () => reconcile(repo, app, deps), command, book: () => receipts.read(app.slug), receipts, sends: () => sends, setSource: x => { source = x; }, setEvidence: x => { evidenceMode = x; }, setChange: x => { change = x; }, setBlock: x => { block = x; }, calls: () => calls };
}

test('dispatch: actual ship accepted response, public inspect and apply never send', async t => {
  const mode = 'dispatch';
  const f = fixture(t, mode); await f.start(); assert.equal(f.sends(), 1); assert.ok(f.book().unknown?.binding);
  f.setSource('d'.repeat(40)); assert.equal(await f.start(), 'FAILED'); assert.equal(f.sends(), 1);
  const before = f.book(), inspected = await f.command(); assert.equal(inspected.status, 'READY'); assert.deepEqual(f.book(), before);
  const applied = await f.command(['--apply', '--observed', inspected.observed]); assert.equal(applied.status, 'SETTLED'); assert.equal(f.book().unknown, null); assert.equal(f.book().reconciled.length, 1);
  assert.ok(mode === 'recover' ? f.book().recovered['4'] : f.book().dispatched.sha === sha);
  assert.equal((await f.command(['--apply', '--observed', inspected.observed])).status, 'REFUSED'); assert.equal(f.sends(), 1);
});

test('accepted recovery remains fenced despite target completion: request may still start later', async t => {
  const f = fixture(t, 'recover'); await f.start(); assert.equal(f.sends(), 1);
  const book = f.book(); assert.deepEqual(book.unknown.target, { kind: 'recovery', run: 4, before: 1, sha: 'b'.repeat(40) });
  f.setSource('d'.repeat(40)); assert.equal(await f.start(), 'FAILED');
  const before = f.book(), result = await f.command(); assert.equal(result.status, 'REFUSED');
  assert.match(result.reason, /not bound/); assert.deepEqual(f.book(), before); assert.equal(f.sends(), 1);
});

test('redelivery captures original guard, rejects changed origin, and hidden run cannot cause second send', async t => {
  const f = fixture(t, 'redeliver'); await f.start(); assert.equal(f.sends(), 1);
  const original = f.book(); assert.deepEqual(original.unknown.guard, original.redelivered); assert.equal(original.redelivered.from, 4);
  f.receipts.write(app.slug, { ...original, redelivered: { ...original.redelivered, from: 999 } });
  const mismatched = f.book(); assert.equal((await f.command()).status, 'REFUSED'); assert.deepEqual(f.book(), mismatched);
  f.receipts.write(app.slug, original); const seen = await f.command(); assert.equal(seen.status, 'READY');
  assert.equal((await f.command(['--apply', '--observed', seen.observed])).status, 'SETTLED');
  assert.equal(await f.start(), 'FAILED'); assert.equal(f.sends(), 1);
});

test('real per-app lock excludes concurrent apply and repeated apply stays refused', async t => {
  const f = fixture(t, 'dispatch'); await f.start(); const seen = await f.command(); assert.equal(seen.status, 'READY');
  let entered, release; const enteredPromise = new Promise(resolve => { entered = resolve; }); const held = new Promise(resolve => { release = resolve; });
  f.setBlock(async () => { entered(); await held; });
  const first = f.command(['--apply', '--observed', seen.observed]); await enteredPromise;
  await assert.rejects(f.command(['--apply', '--observed', seen.observed]), error => error.code === 'HUB_LOCK_TIMEOUT');
  release(); assert.equal((await first).status, 'SETTLED'); assert.equal((await f.command(['--apply', '--observed', seen.observed])).status, 'REFUSED'); assert.equal(f.sends(), 1);
});

test('recovery rejects changed guard, target, attempt and unauthenticated evidence', async t => {
  const f = fixture(t, 'recover'); await f.start(); const original = f.book();
  for (const altered of [
    { ...original, recovered: { '4': 'different' } },
    { ...original, unknown: { ...original.unknown, target: { ...original.unknown.target, run: 5 } } },
    { ...original, unknown: { ...original.unknown, target: { ...original.unknown.target, sha: 'd'.repeat(40) } } },
    { ...original, unknown: { ...original.unknown, binding: { ...original.unknown.binding, attempt: 3 } } },
  ]) { f.receipts.write(app.slug, altered); assert.equal((await f.command()).status, 'REFUSED'); assert.deepEqual(f.book(), altered); }
  f.receipts.write(app.slug, original);
  for (const mode of ['wrong-run', 'missing', 'wrong-attempt']) { f.setEvidence(mode); assert.equal((await f.command()).status, 'REFUSED'); assert.deepEqual(f.book(), original); }
  assert.equal(f.sends(), 1);
});

test('legacy, unrelated run, missing or contradictory evidence, stale and concurrently changed receipt refuse', async t => {
  const f = fixture(t, 'dispatch'); await f.start();
  for (const mode of ['wrong-run', 'missing', 'wrong-attempt']) { f.setEvidence(mode); const book = f.book(); assert.equal((await f.command()).status, 'REFUSED'); assert.deepEqual(f.book(), book); }
  f.setEvidence('ok'); const seen = await f.command(); assert.equal(seen.status, 'READY');
  f.receipts.write(app.slug, { ...f.book(), marker: 'new' }); const changed = f.book();
  assert.equal((await f.command(['--apply', '--observed', seen.observed])).status, 'REFUSED'); assert.deepEqual(f.book(), changed);
  f.setChange(true); assert.equal((await f.command()).status, 'REFUSED'); f.setChange(false);
  f.receipts.write(app.slug, { ...f.book(), unknown: { state: 'RECOVER', at: 'legacy' } });
  const legacy = f.book(), calls = f.calls(); assert.equal((await f.command()).status, 'REFUSED'); assert.equal(f.calls(), calls); assert.deepEqual(f.book(), legacy); assert.equal(f.sends(), 1);
});
