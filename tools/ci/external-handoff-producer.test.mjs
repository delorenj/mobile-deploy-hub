import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermetic } from './test-fixtures.mjs';
import { publishExternal } from './external-handoff-producer.mjs';
import { readExternalReceipts } from './external-handoff.mjs';
import { consumeBinary } from './binary-handoff.mjs';
import { completionOf } from './lib/completion.mjs';
import { loadPolicy } from './lib/policy.mjs';

hermetic();
const base = { repo: 'owner/app', run: '123', attempt: 1, handoff: 'play-readback', dispatch_sha: 'a'.repeat(40), build_sha: 'a'.repeat(40), hub_ref: 'v1.2.3', hub_sha: 'b'.repeat(40), policy_sha256: 'c'.repeat(64), lane: 'play-readback', version: 'nonbuild' };
async function fixture(t, id = base) {
  const root = await mkdtemp(join(tmpdir(), 'external-producer-')); t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'input'); await mkdir(dir);
  const objects = new Map();
  const store = { async create(k, v) { if (objects.has(k)) throw Error('exists'); objects.set(k, Buffer.from(v)); }, async read(k) { if (!objects.has(k)) throw Error('missing'); return objects.get(k); } };
  return { root, dir, objects, store, id, publish: () => publishExternal({ identity: id, directory: dir, scratch: root, store }) };
}
function receipt(id, extra = {}) { return { schema: 1, lane: id.lane, repo: id.repo, run_id: id.run, run_attempt: id.attempt, dispatch_sha: id.dispatch_sha, hub_ref: id.hub_ref, policy: id.policy_sha256, outcome: 'success', play: { package: 'io.example.app', versionCode: 4, committed: false, edit_deleted: true, edit: 'E1' }, bundle: { sha256: 'a'.repeat(64) }, ...extra }; }
function github(id, markers) {
  const workflow = 'e'.repeat(40);
  const run = { id: Number(id.run), run_attempt: id.attempt, repository: { full_name: id.repo }, event: 'workflow_dispatch', path: '.github/workflows/deploy.yml', head_sha: id.dispatch_sha, status: 'completed', referenced_workflows: [{ path: 'delorenj/mobile-deploy-hub/.github/workflows/mobile-deploy.yml@v1', sha: workflow }] };
  const producer = { id: 1, run_id: Number(id.run), run_attempt: id.attempt, head_sha: id.dispatch_sha, name: `deploy / ${id.lane}`, status: 'completed', conclusion: 'success', steps: markers.map(name => ({ name, status: 'completed', conclusion: 'success' })) };
  const { attempt, ...fields } = id;
  return { repo: id.repo, run: id.run, attempt, job: id.lane, expected: { ...fields, currentAttempt: attempt, workflow_sha: workflow }, getJson: async path => path.endsWith(`/attempts/${attempt}`) ? run : { total_count: 1, jobs: [producer] } };
}

test('producer publishes large binary separately before receipt and trusted marker', async t => {
  const f = await fixture(t), data = Buffer.alloc(17 * 1024 * 1024 + 3, 9), name = 'sample-123-universal.apk';
  await writeFile(join(f.dir, name), data);
  await writeFile(join(f.dir, 'hub-receipt-play-readback.json'), JSON.stringify(receipt(f.id, { universal_apk: { name, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), package: 'io.example.app', versionCode: 4 } })));
  const { ticket, markers } = await f.publish();
  assert.equal(f.objects.size, 2); assert.equal(markers.length > 1, true);
  const output = join(f.root, 'verified');
  await readExternalReceipts({ ...github(f.id, markers), store: f.store, directory: output, required: ['binary-handoff.json', 'hub-receipt-play-readback.json'] });
  const binary = JSON.parse(await readFile(join(output, 'binary-handoff.json')));
  assert.equal(binary.ticket.identity.handoff, 'play-readback-apk');
  const { attempt, ...fields } = binary.ticket.identity;
  const file = await consumeBinary({ ...binary, expected: { ...fields, currentAttempt: attempt }, directory: output, store: f.store });
  assert.deepEqual(await readFile(file), data);
  const key = [...f.objects.keys()].find(k => k.endsWith('/play-readback'));
  f.objects.set(key, Buffer.from('tampered'));
  await assert.rejects(readExternalReceipts({ ...github(f.id, markers), store: f.store, directory: join(f.root, 'bad') }), /mismatched/);
  assert.equal(ticket.identity.run, '123');
});

test('failure receipt is publishable without inventing an APK; missing or mismatched evidence is not', async t => {
  const f = await fixture(t), path = join(f.dir, 'hub-receipt-play-readback.json');
  await assert.rejects(f.publish(), { code: 'ENOENT' }); assert.equal(f.objects.size, 0);
  await writeFile(path, JSON.stringify(receipt(f.id, { outcome: 'failure', stage: 'readback', reason: 'failed' })));
  assert.equal((await f.publish()).ticket.identity.handoff, 'play-readback'); assert.equal(f.objects.size, 1);
  const g = await fixture(t); const target = join(g.dir, 'hub-receipt-play-readback.json');
  await writeFile(target, JSON.stringify(receipt(g.id, { run_id: '124', outcome: 'failure' })));
  await assert.rejects(g.publish(), /provenance mismatch/); assert.equal(g.objects.size, 0);
  await writeFile(target, JSON.stringify(receipt(g.id, { universal_apk: { name: '../bad.apk', bytes: 1, sha256: '1'.repeat(64), package: 'io.example.app', versionCode: 4 } })));
  await assert.rejects(g.publish(), /APK declaration/); assert.equal(g.objects.size, 0);
});

test('announce publishes a RED verdict but not missing or mismatched completion', async t => {
  const id = { ...base, lane: 'announce', handoff: 'completion-out', build_sha: 'd'.repeat(40), version: '1.2.3' };
  const f = await fixture(t, id), path = join(f.dir, 'completion.json');
  const completion = completionOf({ policy: loadPolicy().policy, repo: id.repo, version: id.version, commit: id.build_sha, run: { id: id.run, attempt: id.attempt }, failure: { job: 'android', stage: 'build', reason: 'failed' } });
  await writeFile(path, JSON.stringify(completion)); const { markers } = await f.publish();
  const result = join(f.root, 'result'); await readExternalReceipts({ ...github(id, markers), store: f.store, directory: result, required: ['completion.json'] });
  assert.equal(JSON.parse(await readFile(join(result, 'completion.json'))).verdict, 'RED');
  const g = await fixture(t, id); await writeFile(join(g.dir, 'completion.json'), JSON.stringify({ ...completion, commit: 'f'.repeat(40) }));
  await assert.rejects(g.publish(), /build mismatch/); assert.equal(g.objects.size, 0);
});
