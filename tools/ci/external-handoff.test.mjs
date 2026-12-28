import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermetic } from './test-fixtures.mjs';
import { publishReceipts } from './workflow-handoff.mjs';
import { externalTicket, markerChunks, readExternalReceipts } from './external-handoff.mjs';

hermetic();
const identity = { repo: 'owner/app', run: '123', attempt: 2, handoff: 'completion-out', dispatch_sha: 'a'.repeat(40), build_sha: 'b'.repeat(40), hub_ref: 'v1.2.3', hub_sha: 'c'.repeat(40), policy_sha256: 'd'.repeat(64), lane: 'announce', version: '1.2.3' };
const { attempt: _, ...fields } = identity;
const expected = { ...fields, currentAttempt: 2, workflow_sha: 'e'.repeat(40) };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'external-handoff-')); t.after(() => rm(root, { recursive: true, force: true }));
  const objects = new Map();
  const store = { async create(k, v) { objects.set(k, Buffer.from(v)); }, async read(k) { if (!objects.has(k)) throw Error('not found'); return objects.get(k); } };
  const source = join(root, 'completion.json'); await writeFile(source, '{"verdict":"COMPLETE"}');
  const ticket = await publishReceipts({ identity, files: [source], store });
  const run = { id: 123, run_attempt: 2, repository: { full_name: identity.repo }, event: 'workflow_dispatch', path: '.github/workflows/deploy.yml', head_sha: identity.dispatch_sha, status: 'completed', referenced_workflows: [{ path: 'delorenj/mobile-deploy-hub/.github/workflows/mobile-deploy.yml@v1', sha: expected.workflow_sha }] };
  const steps = markerChunks(ticket).map(name => ({ name, status: 'completed', conclusion: 'success' }));
  const step = steps[0];
  const job = { id: 44, run_id: 123, run_attempt: 2, head_sha: identity.dispatch_sha, name: 'deploy / announce', status: 'completed', conclusion: 'success', steps };
  const pages = [{ total_count: 1, jobs: [job] }];
  const calls = [];
  const getJson = async path => { calls.push(path); if (path.endsWith('/attempts/2')) return run; const page = Number(/&page=(\d+)$/.exec(path)?.[1]); if (!page || !pages[page - 1]) throw Error('unexpected request'); return pages[page - 1]; };
  const args = { repo: identity.repo, run: identity.run, attempt: 2, job: 'announce', expected, getJson };
  return { root, store, objects, ticket, run, step, job, pages, calls, args };
}

test('authenticated run-attempt marker joins existing private bundle', async t => {
  const f = await fixture(t); const directory = join(f.root, 'result');
  assert.deepEqual(await readExternalReceipts({ ...f.args, directory, store: f.store, required: ['completion.json'] }), ['completion.json']);
  assert.equal(await readFile(join(directory, 'completion.json'), 'utf8'), '{"verdict":"COMPLETE"}');
  assert.deepEqual(await externalTicket(f.args), f.ticket);
});

test('missing, inaccessible, tampered and wrong run cannot return bytes', async t => {
  const f = await fixture(t); const key = [...f.objects.keys()][0]; const original = f.objects.get(key);
  const read = () => readExternalReceipts({ ...f.args, directory: join(f.root, 'out'), store: f.store, required: ['completion.json'] });
  f.objects.delete(key); await assert.rejects(read(), /not found/); f.objects.set(key, original);
  f.objects.set(key, Buffer.from('tampered')); await assert.rejects(read(), /mismatched/); f.objects.set(key, original);
  await assert.rejects(readExternalReceipts({ ...f.args, getJson: async () => { throw Error('denied'); }, directory: join(f.root, 'out'), store: f.store }), /denied/);
  f.run.id = 124; await assert.rejects(read(), /run identity mismatch/); f.run.id = 123;
  await assert.rejects(readExternalReceipts({ ...f.args, expected: { ...expected, build_sha: 'e'.repeat(40) }, directory: join(f.root, 'out'), store: f.store }), /ticket identity mismatch/);
  await assert.rejects(readFile(join(f.root, 'out', 'completion.json')), { code: 'ENOENT' });
});

test('rejects incorrect attempt, caller, producer and duplicate or skipped markers', async t => {
  const f = await fixture(t);
  for (const [field, value] of [['run_attempt', 1], ['head_sha', 'f'.repeat(40)], ['path', '.github/workflows/other.yml'], ['event', 'push'], ['status', 'in_progress']]) {
    const prior = f.run[field]; f.run[field] = value; await assert.rejects(externalTicket(f.args), /run identity mismatch/); f.run[field] = prior;
  }
  f.job.steps.push({ ...f.step }); await assert.rejects(externalTicket(f.args), /invalid marker sequence/); f.job.steps.pop();
  f.step.conclusion = 'skipped'; await assert.rejects(externalTicket(f.args), /marker incomplete/); f.step.conclusion = 'success';
  f.step.name = 'HUB-EVIDENCE-1:bad'; await assert.rejects(externalTicket(f.args), /invalid marker/);
});

test('pagination is complete, bounded and duplicate job identities are rejected', async t => {
  const f = await fixture(t); const others = Array.from({ length: 100 }, (_, i) => ({ id: i + 100, name: `other ${i}` }));
  f.pages.splice(0, 1, { total_count: 101, jobs: others }, { total_count: 101, jobs: [f.job] });
  assert.deepEqual(await externalTicket(f.args), f.ticket); assert.ok(f.calls.some(p => p.endsWith('&page=2')));
  f.pages[1].jobs[0] = { ...f.job, id: others[0].id }; await assert.rejects(externalTicket(f.args), /duplicate jobs/);
  f.pages[1] = { total_count: 102, jobs: [] }; await assert.rejects(externalTicket(f.args), /invalid jobs page/);
});

test('control-plane provenance derives pinned action, policy, accepted caller and plan build independently', async t => {
  const { deriveExternalExpected } = await import('./external-handoff.mjs');
  const { callerHash } = await import('./lib/caller.mjs');
  const { createHash } = await import('node:crypto');
  const f = await fixture(t), caller = 'on: workflow_dispatch\njobs:\n  deploy:\n    uses: delorenj/mobile-deploy-hub/.github/workflows/mobile-deploy.yml@v1\n';
  const policy = JSON.stringify({ callers: { workflow: '.github/workflows/deploy.yml', accept: [callerHash(caller)] } });
  const policySha = createHash('sha256').update(policy).digest('hex');
  const planId = { ...identity, handoff: 'plan-out', lane: 'plan', policy_sha256: policySha };
  const plan = { ...f.job, id: 45, name: 'deploy / plan', steps: markerChunks({ identity: planId, sha256: 'f'.repeat(64) }).map(name => ({ name, status: 'completed', conclusion: 'success' })) };
  f.pages[0] = { total_count: 2, jobs: [f.job, plan] };
  const api = async path => path === 'repos/delorenj/mobile-deploy-hub/commits/v1.2.3' ? { sha: identity.hub_sha } : f.args.getJson(path);
  const text = async path => path.includes('/mobile-deploy.yml?') ? 'jobs:\n  build:\n    steps:\n      - uses: delorenj/mobile-deploy-hub/actions/hub@v1.2.3\n' : path.includes('/policy.json?') ? policy : caller;
  const args = { repo: identity.repo, run: identity.run, attempt: 2, job: 'announce', getJson: api, getText: text };
  const result = await deriveExternalExpected(args);
  assert.equal(result.workflow_sha, expected.workflow_sha); assert.equal(result.hub_sha, identity.hub_sha);
  assert.equal(result.policy_sha256, policySha); assert.equal(result.build_sha, identity.build_sha); assert.equal(result.version, identity.version);
  await assert.rejects(deriveExternalExpected({ ...args, getText: async path => path.includes('/policy.json?') ? policy : path.includes('/mobile-deploy.yml?') ? await text(path) : 'altered' }), /caller not accepted/);
  // The real workflow names the pin pattern in a comment; comments are not steps, but a second live pin still fails.
  const commented = async path => path.includes('/mobile-deploy.yml?') ? `# every \`delorenj/mobile-deploy-hub/actions/hub@<tag>\` pins one version\n${await text(path)}` : text(path);
  assert.equal((await deriveExternalExpected({ ...args, getText: commented })).hub_sha, identity.hub_sha);
  const twoPins = async path => path.includes('/mobile-deploy.yml?') ? `${await text(path)}      - uses: delorenj/mobile-deploy-hub/actions/hub@v1.2.4\n` : text(path);
  await assert.rejects(deriveExternalExpected({ ...args, getText: twoPins }), /ambiguous hub action pin/);
  const real = (await import('node:fs')).readFileSync(new URL('../../.github/workflows/mobile-deploy.yml', import.meta.url), 'utf8');
  const realPin = /actions\/hub@(v\d+\.\d+\.\d+)/.exec(real)[1];
  const api2 = async path => path === `repos/delorenj/mobile-deploy-hub/commits/${realPin}` ? { sha: identity.hub_sha } : api(path);
  // The shipped workflow's pin parses (the fixture's plan marker names v1.2.3, so it stops later, at the marker).
  await assert.rejects(deriveExternalExpected({ ...args, getJson: api2, getText: async path => path.includes('/mobile-deploy.yml?') ? real : text(path) }), /plan marker identity mismatch/);
  plan.steps = []; await assert.rejects(deriveExternalExpected(args), /marker missing/);
  plan.conclusion = 'failure'; const early = await deriveExternalExpected(args);
  assert.equal(early.version, 'preplan-failure'); assert.equal(early.build_sha, identity.dispatch_sha);
  const listing = await deriveExternalExpected({ ...args, job: 'play-listing' }); assert.equal(listing.version, 'nonbuild'); assert.equal(listing.build_sha, identity.dispatch_sha);
});

test('plan evidence reads authenticated original producer after a failed-job rerun', async t => {
  const { deriveExternalExpected } = await import('./external-handoff.mjs');
  const { callerHash } = await import('./lib/caller.mjs');
  const { createHash } = await import('node:crypto');
  const f = await fixture(t);
  const caller = 'trusted caller';
  const policy = JSON.stringify({ callers: { workflow: '.github/workflows/deploy.yml', accept: [callerHash(caller)] } });
  const planId = { ...identity, handoff: 'plan-out', lane: 'plan', policy_sha256: createHash('sha256').update(policy).digest('hex') };
  const source = join(f.root, 'hub-receipt-plan.json'); await writeFile(source, '{"original":true}');
  const ticket = await publishReceipts({ identity: planId, files: [source], store: f.store });
  const plan = { ...f.job, id: 45, name: 'deploy / plan', started_at: '2026-12-21T15:47:13Z', completed_at: '2026-12-21T15:47:25Z', steps: markerChunks(ticket).map(name => ({ name, status: 'completed', conclusion: 'success' })) };
  const current = { ...f.run, run_attempt: 3 }, historical = { ...f.run, run_attempt: 2 };
  const getJson = async path => {
    if (path.endsWith('/attempts/3')) return current;
    if (path.endsWith('/attempts/2')) return historical;
    if (path.includes('/jobs?')) return { total_count: 1, jobs: [plan] };
    if (path === 'repos/delorenj/mobile-deploy-hub/commits/v1.2.3') return { sha: identity.hub_sha };
    throw Error(`unexpected ${path}`);
  };
  const getText = async path => path.includes('/mobile-deploy.yml?') ? 'jobs:\n  deploy:\n    steps:\n      - uses: delorenj/mobile-deploy-hub/actions/hub@v1.2.3\n' : path.includes('/policy.json?') ? policy : caller;
  const args = { repo: identity.repo, run: identity.run, attempt: 3, job: 'plan', getJson, getText };
  const expectedPlan = await deriveExternalExpected(args);
  assert.equal(expectedPlan.handoff, 'plan-out'); assert.equal(expectedPlan.currentAttempt, 3);
  const verified = await externalTicket({ ...args, expected: expectedPlan });
  assert.equal(verified.identity.attempt, 2);
  const directory = join(f.root, 'plan');
  await readExternalReceipts({ ...args, expected: expectedPlan, store: f.store, directory, required: ['hub-receipt-plan.json'] });
  assert.equal(await readFile(join(directory, 'hub-receipt-plan.json'), 'utf8'), '{"original":true}');
  plan.started_at = null;
  await assert.rejects(deriveExternalExpected(args), /execution times missing/);
  plan.started_at = '2026-12-21T15:47:13Z';
  const bad = { ...ticket, sha256: '0'.repeat(64) };
  plan.steps = markerChunks(bad).map(name => ({ name, status: 'completed', conclusion: 'success' }));
  await assert.rejects(readExternalReceipts({ ...args, expected: expectedPlan, store: f.store, directory: join(f.root, 'bad') }), /mismatched/);
});

test('reused original producer attempt is bound to authenticated job metadata', async t => {
  const f = await fixture(t);
  f.run.run_attempt = 3;
  Object.assign(f.job, { started_at: '2026-12-21T15:47:13Z', completed_at: '2026-12-21T15:47:25Z' });
  const getJson = async path => path.endsWith('/attempts/3') ? f.run : path.endsWith('/attempts/2') ? { ...f.run, run_attempt: 2 } : f.args.getJson(path);
  const originalTicket = await externalTicket({ ...f.args, getJson, attempt: 3, expected: { ...expected, currentAttempt: 3 } });
  assert.equal(originalTicket.identity.attempt, 2);
  f.job.run_attempt = 1;
  await assert.rejects(externalTicket({ ...f.args, getJson, attempt: 3, expected: { ...expected, currentAttempt: 3 } }), /producer identity mismatch/);
});
