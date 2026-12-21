import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermetic } from './test-fixtures.mjs';
import { callerHash } from './lib/caller.mjs';
import { publishExternal } from './external-handoff-producer.mjs';
import { markerChunks } from './external-handoff.mjs';
import { runReader, classifyRun } from './external-reader.mjs';
import { externalEvidence, readCompletion } from '../deploy.mjs';
import { completionOf } from './lib/completion.mjs';
import { publishReceipts } from './workflow-handoff.mjs';
import { fetchExternal } from '../read-external.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { loadPolicy } from './lib/policy.mjs';
hermetic();
const hash = x => createHash('sha256').update(x).digest('hex');
const repo = 'owner/app', run = '123', dispatch = 'a'.repeat(40), build = 'b'.repeat(40), hub = 'c'.repeat(40), workflowSha = 'd'.repeat(40);
async function fixture(t, job = 'announce') {
  const root = await mkdtemp(join(tmpdir(), 'reader-')); t.after(() => rm(root, { recursive: true, force: true }));
  const caller = 'accepted caller', policy = JSON.stringify({ callers: { workflow: '.github/workflows/deploy.yml', accept: [callerHash(caller)] }, apps: { [repo]: { android: { package: 'io.example.app' } } } });
  const workflow = 'jobs:\n  x:\n    steps:\n      - uses: delorenj/mobile-deploy-hub/actions/hub@v1.2.3\n      - name: ${{ steps.hub.outputs.evidence_01 }}\n';
  const id = { repo, run, attempt: 1, handoff: job === 'announce' ? 'completion-out' : job, dispatch_sha: dispatch, build_sha: job === 'announce' ? build : dispatch, hub_ref: 'v1.2.3', hub_sha: hub, policy_sha256: hash(policy), lane: job, version: job === 'announce' ? '1.2.3' : 'nonbuild' };
  const input = join(root, 'input'); await mkdir(input);
  const files = new Map(), store = { async create(k, v) { files.set(k, Buffer.from(v)); }, async read(k) { if (!files.has(k)) throw Error('missing'); return files.get(k); } };
  let receipt;
  if (job === 'announce') receipt = completionOf({ policy: loadPolicy().policy, repo, run: { id: run, attempt: 1 }, version: id.version, commit: build });
  else receipt = { schema: 1, repo, run_id: run, run_attempt: 1, dispatch_sha: dispatch, hub_ref: id.hub_ref, policy: id.policy_sha256, lane: job, outcome: 'success', ...(job === 'play-listing' ? { play_listing: { package: 'io.example.app', locale: 'en-US', committed: false, changed: false, edit: 'E1', images: {}, text: [], verified: null } } : { play: { package: 'io.example.app', versionCode: 4, committed: false, edit_deleted: true, edit: 'E1' }, bundle: { sha256: 'a'.repeat(64) } }) };
  let bytes;
  if (job === 'play-readback') { bytes = Buffer.alloc(17 * 1024 * 1024 + 1, 42); receipt.universal_apk = { name: 'app-universal.apk', bytes: bytes.length, sha256: hash(bytes), package: 'io.example.app', versionCode: 4 }; await writeFile(join(input, receipt.universal_apk.name), bytes); }
  await writeFile(join(input, job === 'announce' ? 'completion.json' : `hub-receipt-${job}.json`), JSON.stringify(receipt));
  const published = await publishExternal({ identity: id, directory: input, scratch: root, store });
  const steps = markers => markers.map(name => ({ name, status: 'completed', conclusion: 'success' }));
  const producer = { id: 2, run_id: 123, run_attempt: 1, head_sha: dispatch, status: 'completed', conclusion: 'success', name: `deploy / ${job}`, steps: steps(published.markers) };
  const planId = { ...id, handoff: 'plan-out', lane: 'plan', build_sha: build, version: '1.2.3' };
  const plan = { ...producer, id: 1, name: 'deploy / plan', steps: steps(markerChunks({ identity: planId, sha256: 'e'.repeat(64) })) };
  const info = { id: 123, run_attempt: 1, repository: { full_name: repo }, event: 'workflow_dispatch', path: '.github/workflows/deploy.yml', head_sha: dispatch, status: 'completed', referenced_workflows: [{ path: 'delorenj/mobile-deploy-hub/.github/workflows/mobile-deploy.yml@v1', sha: workflowSha }] };
  const getJson = async path => path.includes('/commits/') ? { sha: hub } : path.includes('/jobs?') ? { total_count: 2, jobs: [plan, producer] } : info;
  const getText = async path => path.includes('mobile-deploy.yml?') ? workflow : path.includes('policy.json?') ? policy : caller;
  return { root, input, id, store, files, receipt, bytes, info, producer, getJson, getText, request: { repo, run, job } };
}
test('real reader joins producer metadata and authenticates announce and listing', async t => {
  for (const job of ['announce', 'play-listing']) { const f = await fixture(t, job); const result = await runReader(f.request, f); assert.deepEqual(result.receipt, f.receipt); }
});
test('reader refuses missing, denied, tampered, wrong app, run, attempt or markers', async t => {
  const f = await fixture(t); const key = [...f.files.keys()][0], good = f.files.get(key);
  f.files.delete(key); await assert.rejects(runReader(f.request, f), /missing/); f.files.set(key, Buffer.from('bad')); await assert.rejects(runReader(f.request, f), /mismatched/); f.files.set(key, good);
  await assert.rejects(runReader(f.request, { ...f, getJson: async () => { throw Error('denied'); } }), /denied/);
  await assert.rejects(runReader({ ...f.request, repo: 'other/app' }, f), /identity mismatch/);
  await assert.rejects(runReader({ ...f.request, run: '124' }, f), /identity mismatch/);
  f.producer.run_attempt = 2; await assert.rejects(runReader(f.request, f), /producer identity mismatch/); f.producer.run_attempt = 1;
  f.producer.steps = []; await assert.rejects(runReader(f.request, f), /marker missing/);
});
test('real reader verifies and streams APK exceeding receipt cap', async t => {
  const f = await fixture(t, 'play-readback'); let copied;
  const result = await runReader(f.request, { ...f, binarySink: async path => { copied = await readFile(path); } });
  assert.equal(result.receipt.universal_apk.bytes, f.bytes.length); assert.deepEqual(copied, f.bytes);
  const key = [...f.files.keys()][0]; f.files.set(key, Buffer.from('tampered'));
  await assert.rejects(runReader(f.request, { ...f, binarySink: async () => assert.fail('must not publish') }), /mismatch/);
});
test('authenticated old workflow alone permits legacy, ambiguous or unknown fails closed', async t => {
  const f = await fixture(t);
  const old = '      name: completion-out\n      name: play-listing\n      name: play-readback\n';
  assert.equal((await classifyRun({ ...f.request, ...f, getText: async () => old })).kind, 'legacy');
  await assert.rejects(classifyRun({ ...f.request, ...f, getText: async () => `${old} steps.hub.outputs.evidence_01` }), /ambiguous/);
  await assert.rejects(classifyRun({ ...f.request, ...f, getText: async () => '' }), /unknown/);
});
test('authenticated malformed content is refused by publisher, reader and front door', async t => {
  for (const [job, mutate] of [
    ['play-listing', r => delete r.play_listing],
    ['play-listing', r => { r.play_listing.package = 'bad package'; }],
    ['play-listing', r => { r.play_listing.package = 'other.valid'; }],
    ['play-readback', r => { delete r.play; }],
    ['play-readback', r => { r.play.versionCode = '4'; }],
    ['announce', r => { r.required = ['S26']; r.targets = []; }],
  ]) {
    const f = await fixture(t, job); const receipt = structuredClone(f.receipt); mutate(receipt);
    const path = join(f.input, job === 'announce' ? 'completion.json' : `hub-receipt-${job}.json`);
    await writeFile(path, JSON.stringify(receipt));
    if (!(job === 'play-listing' && receipt.play_listing?.package === 'other.valid')) await assert.rejects(publishExternal({ identity: f.id, directory: f.input, scratch: f.root, store: f.store }), /invalid receipt content/);
    // Simulate an independently authenticated malformed producer, bypassing the producer adapter.
    const ticket = await publishReceipts({ identity: f.id, files: [path], store: f.store });
    f.producer.steps = markerChunks(ticket).map(name => ({ name, status: 'completed', conclusion: 'success' }));
    await assert.rejects(runReader(f.request, f), /invalid receipt content|pinned policy/);
    if (job === 'play-listing') {
      const spawnImpl = () => {
        const c = new EventEmitter(); c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.stdin.resume(); c.kill = () => {};
        process.nextTick(async () => { try { c.stdout.end(JSON.stringify(await runReader(f.request, f))); c.emit('close', 0); } catch { c.stdout.end(); c.emit('close', 1); } c.stderr.end(); }); return c;
      };
      await assert.rejects(fetchExternal(f.request, { spawnImpl }), /reader failed/);
    }
  }
});
test('standalone front door uses bounded fixed SSH and never downloads after private error', () => {
  const receipt = { schema: 1, repo, run: { id: run, attempt: 1 }, verdict: 'COMPLETE' };
  let invoked;
  const spawn = (cmd, args, opts) => { invoked = { cmd, args, opts }; return { status: 0, stdout: JSON.stringify({ kind: 'private', receipt, producerAttempt: 1 }) }; };
  assert.equal(externalEvidence(repo, run, 'announce', { spawn }).receipt.verdict, 'COMPLETE');
  assert.equal(invoked.cmd, 'ssh'); assert.equal(JSON.parse(invoked.opts.input).run, run); assert.ok(invoked.args.includes('StrictHostKeyChecking=yes'));
  let downloads = 0; const gh = () => { downloads++; };
  assert.equal(readCompletion(gh, repo, run, undefined, () => { throw Error('denied'); }), null); assert.equal(downloads, 0);
});
