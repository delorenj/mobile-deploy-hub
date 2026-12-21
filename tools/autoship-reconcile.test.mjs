import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileReceipts, main, reconcile } from './autoship.mjs';
import { parseArguments, ship } from './deploy.mjs';
import { completionOf } from './ci/lib/completion.mjs';
import { loadPolicy } from './ci/lib/policy.mjs';

const repo = 'delorenj/tower-of-lost-things', sha = 'a'.repeat(40), now = Date.parse('2026-12-10T12:00:00Z');
const app = { slug: 'mobi-128', auto_ship: { enabled: true, quiet_minutes: 20, min_interval_minutes: 60 } };
const run = (id, conclusion = 'success') => ({ databaseId: id, headSha: id === 4 ? 'b'.repeat(40) : sha, event: 'workflow_dispatch', status: 'completed', conclusion, createdAt: '2026-12-10T09:00:00Z', displayTitle: 'Deploy REAL', url: `https://example.test/${id}` });

function fixture(t, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'mobi128-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receipts = fileReceipts(dir), last = run(4, mode === 'recover' ? 'failure' : 'success');
  const old = { verdict: mode === 'recover' ? 'RED' : 'COMPLETE', bumped: true, version: '1.0.0', owed: [] };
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
      if (path.endsWith('/actions/runs/4')) return JSON.stringify({ status: 'completed', conclusion: 'failure', run_attempt: 1 });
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
  const proof = completionOf({ policy: loadPolicy().policy, repo, run: { id: String(id), attempt }, version: '1.0.0', commit: 'c'.repeat(40), platform: 'both', dryRun: false });
  const rd = { receipts, lock: deps.lock, runInfo: async () => { calls++; return evidenceMode === 'wrong-run' ? { ...info, id: id + 1 } : info; }, evidence: async () => {
    if (change) receipts.write(app.slug, { ...receipts.read(app.slug), changed: true });
    if (evidenceMode === 'missing') throw Error('missing');
    if (evidenceMode === 'wrong-attempt') return { kind: 'private', producerAttempt: attempt + 1, receipt: proof };
    return { kind: 'private', producerAttempt: attempt, receipt: proof };
  } };
  const args = ['reconcile', '--app', repo, '--run', String(id), '--attempt', String(attempt)];
  const command = extra => main([...args, ...(extra ?? [])], { policy: { apps: { [repo]: app } }, deps: rd, log: () => {} });
  return { start: () => reconcile(repo, app, deps), command, book: () => receipts.read(app.slug), receipts, sends: () => sends, setSource: x => { source = x; }, setEvidence: x => { evidenceMode = x; }, setChange: x => { change = x; }, calls: () => calls };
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

test('accepted rerun with no provider attempt identity remains fenced', async t => {
  const f = fixture(t, 'recover'); await f.start(); assert.equal(f.sends(), 1);
  const before = f.book(), result = await f.command();
  assert.equal(result.status, 'REFUSED'); assert.match(result.reason, /does not identify/); assert.deepEqual(f.book(), before); assert.equal(f.sends(), 1);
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
