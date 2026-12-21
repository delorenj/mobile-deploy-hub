import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileReceipts, reconcile } from './autoship.mjs';
import { parseArguments, ship } from './deploy.mjs';

const sha = 'a'.repeat(40);
const now = Date.parse('2026-12-10T12:00:00Z');
const baseRun = { databaseId: 4, headSha: 'b'.repeat(40), event: 'workflow_dispatch', status: 'completed', conclusion: 'success', createdAt: '2026-12-10T09:00:00Z', displayTitle: 'Deploy REAL', url: 'https://example.test/4' };
const done = { verdict: 'COMPLETE', bumped: true, version: '1.0.0', owed: [] };
const red = { ...done, verdict: 'RED' };
const owed = { ...done, verdict: 'INCOMPLETE', owed: [{ target: 'TestFlight', status: 'missing' }] };

function fixture(t, { mode = 'dispatch', preFailure = false, changedRun = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'autoship-boundary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = 'example/' + mode;
  const app = { slug: mode, auto_ship: { enabled: true, quiet_minutes: 20, min_interval_minutes: 60 } };
  const last = { ...baseRun, conclusion: mode === 'recover' ? 'failure' : 'success' };
  const completion = mode === 'recover' ? red : mode === 'redeliver' ? owed : done;
  let requests = 0, reads = 0, ships = 0;
  const gh = args => {
    const [verb, sub] = args;
    if (verb === 'workflow' && sub === 'run') { requests++; throw new Error('ECONNRESET after accepted workflow dispatch'); }
    if (verb === 'run' && sub === 'rerun') { requests++; throw new Error('ECONNRESET after accepted rerun'); }
    if (verb === 'run' && sub === 'list') return JSON.stringify(changedRun ? [{ ...last, databaseId: 5 }] : [last]);
    if (verb === 'run' && sub === 'download') { writeFileSync(join(args[args.indexOf('-D') + 1], 'completion.json'), JSON.stringify(completion)); return ''; }
    if (verb === 'api') {
      const path = args.find(arg => arg.startsWith('repos/')) ?? '';
      if (path.endsWith('/commits/main')) { if (preFailure) throw new Error('read failed before dispatch'); return sha; }
      if (path.includes('/contents/tools/ci/policy.json')) throw new Error('no policy');
      if (path.includes('/contents/.github/workflows/')) return '';
      if (path.includes('/contents/tools/ci/mobile-deploy.json')) return '{}';
      if (/\/actions\/runs\/\d+$/.test(path)) return JSON.stringify({ status: 'completed', conclusion: 'failure', run_attempt: 1 });
    }
    throw new Error(`unexpected fake call: ${args.join(' ')}`);
  };
  const deps = {
    listRuns: async () => [last], completionOf: async () => completion, mainSha: async () => sha,
    inspect: async () => [{ message: 'feat: change', date: '2026-12-10T09:00:00Z', files: ['src/a'] }],
    macState: async () => ({ state: 'online' }), receipts: fileReceipts(dir), lock: (_slug, f) => f(),
    now: () => now, log: () => {},
    ship: ({ onRealSending, ...options }) => { ships++; return ship({ ...parseArguments(['ship', '--repo', repo, '--preflight', 'false']), ...options }, { gh, evidenceReader: () => ({ kind: 'private', producerAttempt: 1, receipt: completion }), onRealSending, git: () => '', now: () => now, sleep: async () => {}, log: () => {}, timeoutMs: 1, pollMs: 1 }); },
  };
  return { go: () => { reads++; return reconcile(repo, app, deps); }, receipt: () => fileReceipts(dir).read(mode), requests: () => requests, ships: () => ships, reads: () => reads };
}

for (const mode of ['dispatch', 'redeliver', 'recover']) {
  test(`${mode}: accepted request with lost response remains fenced across fresh receipt reads`, async t => {
    const f = fixture(t, { mode });
    assert.equal(await f.go(), { dispatch: 'DISPATCH', redeliver: 'REDELIVER', recover: 'RECOVER' }[mode]);
    assert.equal(f.requests(), 1);
    const book = f.receipt();
    assert.ok(mode === 'dispatch' ? book.dispatched?.sha === sha : mode === 'recover' ? book.recovered?.['4'] : book.redelivered?.from === 4);
    assert.equal(await f.go(), 'FAILED');
    assert.equal(f.requests(), 1, 'invisible accepted request must not be sent again');
    assert.equal(f.ships(), 1);
  });
}

test('real pre-dispatch failure clears receipt and remains retryable', async t => {
  const f = fixture(t, { preFailure: true });
  await assert.rejects(f.go(), /read failed before dispatch/);
  assert.equal(f.receipt().dispatched, undefined);
  await assert.rejects(f.go(), /read failed before dispatch/);
  assert.equal(f.requests(), 0);
  assert.equal(f.ships(), 2);
});

test('recovery cannot dispatch or rerun a different run when ship sees changed state', async t => {
  const f = fixture(t, { mode: 'recover', changedRun: true });
  assert.equal(await f.go(), 'RECOVER');
  assert.equal(f.requests(), 0);
  assert.equal(f.receipt().recovered['4'], undefined);
});
