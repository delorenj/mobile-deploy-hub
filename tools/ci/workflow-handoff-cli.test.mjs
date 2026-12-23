import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { publishReceipts } from './workflow-handoff.mjs';
import { EventEmitter } from 'node:events';
import { hermetic } from './test-fixtures.mjs';
import { main, resolveHubSha, sshRequest } from './workflow-handoff-cli.mjs';
import { buildReceipt } from './lib/receipt.mjs';
import { readReceipts } from './commands/common.mjs';
import { completionOf } from './lib/completion.mjs';
import { loadPolicy } from './lib/policy.mjs';
hermetic();
const sha = 'a'.repeat(40), hubSha = 'b'.repeat(40), build = 'c'.repeat(40);
const resolveHub = async () => hubSha;
function storeFixture() { const objects = new Map(); return { objects, store: { async create(k, v) { if (objects.has(k)) throw Error('exists'); objects.set(k, Buffer.from(v)); }, async read(k) { if (!objects.has(k)) throw Error('missing'); return objects.get(k); } } }; }
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-adapter-')); t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, 'output'); await writeFile(output, '');
  return { root, env: { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'owner/app', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: sha, HUB_REF: 'v1.2.3', HUB_NEEDS: '{}', RUNNER_OS: 'Linux', RUNNER_TEMP: root, GITHUB_OUTPUT: output, GH_TOKEN: 'fake' }, ...storeFixture() };
}
function job(f, name, extra = {}) { return { ...f.env, GITHUB_JOB: name, HUB_EXPECTED_JOB: name, HUB_COMMAND: name, ...extra }; }
async function receipt(f, dirName, name, data = {}) { const dir = join(f.root, 'hub-out', dirName); await mkdir(dir, { recursive: true }); const lane = data.lane; const value = lane ? { ...buildReceipt({ lane, config: { dryRun: true, buildSha: lane === 'gate' ? sha : data.sha || build }, env: f.env, version: lane === 'gate' ? undefined : data.version || '1.0.0' }), ...data } : data; await writeFile(join(dir, name), JSON.stringify(value)); }
async function output(f) { const lines = (await readFile(f.env.GITHUB_OUTPUT, 'utf8')).trim().split('\n'); return JSON.parse(lines.at(-1).slice('handoff='.length)); }
const need = (ticket, extra = {}) => ({ result: 'success', outputs: { handoff: JSON.stringify(ticket), ...extra } });
test('gate to plan and plan to android, with prior attempt provenance', async t => {
  const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
  await receipt(f, 'gate', 'hub-receipt-gate.json', { lane: 'gate' });
  await main('publish', job(f, 'gate'), deps); const gate = await output(f);
  await main('consume', job(f, 'plan', { HUB_NEEDS: JSON.stringify({ gate: need(gate) }), GITHUB_RUN_ATTEMPT: '2' }), deps);
  assert.equal(JSON.parse(await readFile(join(f.root, 'hub-out/receipts/gate-out/hub-receipt-gate.json'))).lane, 'gate');
  await receipt(f, 'plan', 'hub-receipt-plan.json', { lane: 'plan', sha: build, version: '1.0.0' });
  await main('publish', job(f, 'plan', { HUB_PUBLISHED_BUILD_SHA: build, HUB_PUBLISHED_VERSION: '1.0.0' }), deps); const plan = await output(f);
  const android = job(f, 'android', { HUB_NEEDS: JSON.stringify({ plan: need(plan, { build_sha: build, version: '1.0.0' }) }), HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0', GITHUB_RUN_ATTEMPT: '2' });
  await main('consume', android, deps); await main('consume', { ...android, HUB_COMMAND: 'release' }, deps);
  assert.equal(JSON.parse(await readFile(join(f.root, 'hub-out/receipts/plan/hub-receipt-plan.json'))).sha, build);
  await assert.rejects(main('consume', { ...android, HUB_VERSION: '2.0.0' }, deps), /plan version mismatch/);
  await assert.rejects(main('consume', { ...android, GITHUB_RUN_ID: '124' }, deps), /identity differs/);
});
test('no early android publishing; final handoff and absent failure evidence', async t => {
  const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
  await receipt(f, 'android', 'hub-receipt-android.json', { lane: 'android' });
  const env = job(f, 'android', { HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0' });
  await main('publish', env, deps); assert.equal(f.objects.size, 0);
  await main('publish', { ...env, HUB_COMMAND: 'handoff-publish' }, deps); assert.equal((await output(f)).identity.handoff, 'android-out');
  await main('consume', job(f, 'announce', { HUB_NEEDS: JSON.stringify({ gate: { result: 'failure', outputs: {} } }) }), deps);
  assert.match(await readFile(f.env.GITHUB_OUTPUT, 'utf8'), /handoff_missing=\["gate"\]/);
});
test('Android handoff excludes app-owned receipts without weakening the hub namespace', async t => {
  for (const dryRun of [true, false]) for (const hasAppReceipt of [true, false]) {
    const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
    f.env.GITHUB_REPOSITORY = 'delorenj/earshot';
    for (const lane of ['android', 'android-play', 'android-release', 'android-edition-beta']) {
      await receipt(f, 'android', `hub-receipt-${lane}.json`, { lane, dry_run: dryRun });
    }
    const app = join(f.root, 'hub-out/android/app-release.apk.json'), data = '{"version":"1.0.0","app_owned":true}\n';
    if (hasAppReceipt) await writeFile(app, data);
    const publisher = job(f, 'android', { HUB_COMMAND: 'handoff-publish', HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0' });
    await writeFile(join(f.root, 'hub-out/android/hub-receipt-fake.json'), '{"lane":"plan"}');
    await assert.rejects(main('publish', publisher, deps), /unexpected android file/);
    assert.equal(f.objects.size, 0);
    await rm(join(f.root, 'hub-out/android/hub-receipt-fake.json'));
    await main('publish', publisher, deps); const ticket = await output(f);
    if (hasAppReceipt) assert.equal(await readFile(app, 'utf8'), data);
    const { readPrivateHandoff } = await import('./lib/private-handoff.mjs');
    const object = JSON.parse(await readPrivateHandoff({ identity: ticket.identity, expectedDigest: ticket.sha256, store: f.store }));
    assert.deepEqual(object.files.map(x => x.name).sort(), ['hub-receipt-android-edition-beta.json', 'hub-receipt-android-play.json', 'hub-receipt-android-release.json', 'hub-receipt-android.json'].sort());
    const announce = job(f, 'announce', { HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0', HUB_NEEDS: JSON.stringify({ android: need(ticket) }) });
    await main('consume', announce, deps);
    const lines = (await readFile(f.env.GITHUB_OUTPUT, 'utf8')).trim().split('\n');
    assert.equal(lines.findLast(x => x.startsWith('handoff_missing=')), 'handoff_missing=[]');
    const dir = lines.findLast(x => x.startsWith('handoff_dir=')).slice(12);
    assert.equal(readReceipts(dir).android.dry_run, dryRun);
    assert.equal(readReceipts(dir)['android-edition-beta'].lane, 'android-edition-beta');
    await assert.rejects(readFile(join(dir, 'android-out', 'app-release.apk.json')), { code: 'ENOENT' });
    const fake = join(f.root, 'hub-receipt-plan.json'); await writeFile(fake, JSON.stringify({ lane: 'plan' }));
    const forged = await publishReceipts({ identity: { ...ticket.identity, attempt: 2 }, files: [join(f.root, 'hub-out/android/hub-receipt-android.json'), fake], store: f.store });
    await main('consume', { ...announce, GITHUB_RUN_ATTEMPT: '2', HUB_NEEDS: JSON.stringify({ android: need(forged) }) }, deps);
    assert.equal((await readFile(f.env.GITHUB_OUTPUT, 'utf8')).trim().split('\n').findLast(x => x.startsWith('handoff_missing=')), 'handoff_missing=["android"]');
  }
});

test('producer schema blocks lane injection and consumer rejects a malicious authenticated bundle before real reader', async t => {
  const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
  await receipt(f, 'plan', 'hub-receipt-plan.json', { lane: 'plan', version: '1.0.0', sha: build });
  await receipt(f, 'plan', 'hub-receipt-fake.json', { lane: 'android', marker: 'forged' });
  const planEnv = job(f, 'plan', { HUB_PUBLISHED_BUILD_SHA: build, HUB_PUBLISHED_VERSION: '1.0.0' });
  await assert.rejects(main('publish', planEnv, deps), /unexpected plan file/); assert.equal(f.objects.size, 0);
  await rm(join(f.root, 'hub-out/plan/hub-receipt-fake.json'));
  await main('publish', planEnv, deps); const valid = await output(f);
  const forgedFile = join(f.root, 'forged.json'); await writeFile(forgedFile, JSON.stringify({ lane: 'android', marker: 'forged' }));
  const fakeName = join(f.root, 'hub-receipt-fake.json'); await renameForTest(forgedFile, fakeName);
  const malicious = await publishReceipts({ identity: { ...valid.identity, attempt: 2 }, files: [join(f.root, 'hub-out/plan/hub-receipt-plan.json'), fakeName], store: f.store });
  const env = job(f, 'android', { GITHUB_RUN_ATTEMPT: '2', HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0', HUB_NEEDS: JSON.stringify({ plan: need(malicious, { build_sha: build, version: '1.0.0' }) }) });
  await assert.rejects(main('consume', env, deps), /unexpected plan file|provenance mismatch/);
  assert.equal(readReceipts(join(f.root, 'hub-out/receipts')).android, undefined);
});

test('preflight and export require verified upstream before hooks', async t => {
  const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
  for (const name of ['preflight-ios', 'ios-export']) await assert.rejects(main('consume', job(f, name), deps), /producer not successful/);
  await receipt(f, 'gate', 'hub-receipt-gate.json', { lane: 'gate' }); await main('publish', job(f, 'gate'), deps); const gate = await output(f);
  await main('consume', job(f, 'preflight-ios', { HUB_NEEDS: JSON.stringify({ gate: need(gate) }) }), deps);
  await receipt(f, 'plan', 'hub-receipt-plan.json', { lane: 'plan' });
  await main('publish', job(f, 'plan', { HUB_PUBLISHED_BUILD_SHA: build, HUB_PUBLISHED_VERSION: '1.0.0' }), deps); const plan = await output(f);
  const ex = job(f, 'ios-export', { HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0', HUB_NEEDS: JSON.stringify({ plan: need(plan, { build_sha: build, version: '1.0.0' }) }) });
  await main('consume', ex, deps); assert.equal(readReceipts(join(f.root, 'hub-out/receipts')).plan.sha, build);
  const key = [...f.objects.keys()].find(x => x.endsWith('/plan-out')); f.objects.delete(key);
  await assert.rejects(main('consume', ex, deps), /missing/);
});

test('early plan failure uses preplan identity and survives announce custody', async t => {
  const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
  await receipt(f, 'plan', 'hub-receipt-plan.json', { lane: 'plan', sha, version: null, outcome: 'failure', refused: 'play' });
  await main('publish', job(f, 'plan', { HUB_STEP_OUTCOME: 'failure' }), deps); const plan = await output(f);
  assert.equal(plan.identity.version, 'preplan-failure');
  await main('consume', job(f, 'announce', { HUB_NEEDS: JSON.stringify({ plan: { ...need(plan), result: 'failure' } }) }), deps);
  const lines = (await readFile(f.env.GITHUB_OUTPUT, 'utf8')).trim().split('\n'); const dir = lines.findLast(x => x.startsWith('handoff_dir=')).slice(12);
  assert.equal(readReceipts(dir).plan.refused, 'play');
});

test('external action adapter publishes genuine lane receipts and trusted markers, including RED and failure', async t => {
  for (const lane of ['announce', 'play-listing', 'play-readback']) {
    const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
    let env = job(f, lane);
    if (lane === 'announce') {
      env = { ...env, HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0', HUB_NEEDS: JSON.stringify({ plan: { result: 'success', outputs: { build_sha: build, version: '1.0.0' } } }) };
      await receipt(f, 'completion', 'completion.json', completionOf({ policy: loadPolicy().policy, repo: f.env.GITHUB_REPOSITORY, run: { id: '123', attempt: 1 }, version: '1.0.0', commit: build, failure: { job: 'android', stage: 'build', reason: 'failed' } }));
    } else {
      await receipt(f, lane, `hub-receipt-${lane}.json`, { lane, sha: null, version: null, outcome: 'failure', stage: lane, reason: 'failed' });
    }
    await main('publish', env, deps);
    const ticket = await output(f), lines = (await readFile(f.env.GITHUB_OUTPUT, 'utf8')).trim().split('\n');
    assert.equal(ticket.identity.lane, lane);
    assert.ok(lines.some(line => line.startsWith('evidence_01=HUB-EVIDENCE-1:')));
    assert.equal(ticket.identity.version, lane === 'announce' ? '1.0.0' : 'nonbuild');
    assert.equal(f.objects.size, 1);
  }
  const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
  const env = job(f, 'announce', { HUB_NEEDS: JSON.stringify({ plan: { result: 'skipped' } }) });
  await assert.rejects(main('publish', env, deps), { code: 'ENOENT' });
  assert.equal(await readFile(f.env.GITHUB_OUTPUT, 'utf8'), '');
  await receipt(f, 'completion', 'completion.json', { schema: 1, repo: f.env.GITHUB_REPOSITORY, run: { id: '123', attempt: 1 }, verdict: 'COMPLETE', version: '1.0.0', commit: sha });
  await assert.rejects(main('publish', env, deps), /must be RED/);
  await receipt(f, 'completion', 'completion.json', completionOf({ policy: loadPolicy().policy, repo: f.env.GITHUB_REPOSITORY, run: { id: '123', attempt: 1 }, version: '1.0.0', commit: sha, failure: { job: 'plan', stage: 'plan', reason: 'failed' } }));
  await main('publish', env, deps);
  assert.equal((await output(f)).identity.version, 'preplan-failure');
});

test('listing success publishes the actual nonbuild receipt through the action adapter', async t => {
  const f = await fixture(t), lane = 'play-listing';
  await receipt(f, lane, 'hub-receipt-play-listing.json', { lane, sha: null, version: null, outcome: 'success', play_listing: { package: 'io.example.app', locale: 'en-US', committed: false, changed: false, edit: 'E1', images: {}, text: [], verified: null } });
  await main('publish', job(f, lane), { store: f.store, resolveHubSha: resolveHub });
  const ticket = await output(f), { attempt, ...fields } = ticket.identity;
  const { consumeReceipts } = await import('./workflow-handoff.mjs');
  const dir = join(f.root, 'listing-verified');
  await consumeReceipts({ ticket, expected: { ...fields, currentAttempt: attempt }, store: f.store, directory: dir, required: ['hub-receipt-play-listing.json'] });
  assert.equal(JSON.parse(await readFile(join(dir, 'hub-receipt-play-listing.json'))).play_listing.changed, false);
});

const renameForTest = async (a, b) => { const data = await readFile(a); await writeFile(b, data); };

test('policy edition and declared export receipts survive; extra hook JSON is refused', async t => {
  const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
  f.env.GITHUB_REPOSITORY = 'delorenj/earshot';
  await receipt(f, 'android', 'hub-receipt-android.json', { lane: 'android' });
  await receipt(f, 'android', 'hub-receipt-android-edition-beta.json', { lane: 'android-edition-beta' });
  const android = job(f, 'android', { HUB_COMMAND: 'handoff-publish', HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0' });
  await main('publish', android, deps); const ticket = await output(f);
  const { consumeReceipts } = await import('./workflow-handoff.mjs'); const { attempt, ...id } = ticket.identity;
  await consumeReceipts({ ticket, expected: { ...id, currentAttempt: attempt }, directory: join(f.root, 'editions'), store: f.store });
  assert.equal(readReceipts(join(f.root, 'editions'))['android-edition-beta'].lane, 'android-edition-beta');
  const manifest = { schema: 2, project: { slug: 'fixture', name: 'Fixture' }, version: { read: 'true', bump: 'true' }, ios: { bundle: 'x.example', export: 'true', archive: 'device.tgz', receipt: 'device.json', device: 'true', device_artifact: 'x.xcarchive', store: { archive: 'store.tgz', receipt: 'store.json', upload: 'true', assign: 'true' } } };
  await writeFile(join(f.root, 'manifest.json'), JSON.stringify(manifest));
  const device = Buffer.from('{"distribution":"private"}'), store = Buffer.from('{"distribution":"store"}');
  await mkdir(join(f.root, 'hub-out/ios'), { recursive: true });
  await writeFile(join(f.root, 'hub-out/ios/device.json'), device); await writeFile(join(f.root, 'hub-out/ios/store.json'), store);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  await receipt(f, 'ios', 'hub-receipt-ios-export.json', { lane: 'ios-export', artifacts: [{ name: 'device.json', sha256: hash(device) }, { name: 'store.json', sha256: hash(store) }] });
  const env = job(f, 'ios-export', { HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0', HUB_MANIFEST: 'manifest.json', HUB_TESTFLIGHT: 'true', GITHUB_WORKSPACE: f.root });
  await writeFile(join(f.root, 'hub-out/ios/unexpected-hook-input.json'), '{}');
  await assert.rejects(main('publish', env, deps), /unexpected ios-export file/);
  await rm(join(f.root, 'hub-out/ios/unexpected-hook-input.json')); await main('publish', env, deps); const exported = await output(f);
  await rm(join(f.root, 'hub-out/ios'), { recursive: true });
  await receipt(f, 'plan', 'hub-receipt-plan.json', { lane: 'plan' }); await main('publish', job(f, 'plan', { HUB_PUBLISHED_BUILD_SHA: build, HUB_PUBLISHED_VERSION: '1.0.0' }), deps); const plan = await output(f);
  await main('consume', job(f, 'ios', { HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0', HUB_MANIFEST: 'manifest.json', HUB_TESTFLIGHT: 'true', GITHUB_WORKSPACE: f.root, HUB_NEEDS: JSON.stringify({ plan: need(plan, { build_sha: build, version: '1.0.0' }), 'ios-export': need(exported) }) }), deps);
  assert.deepEqual(await readFile(join(f.root, 'hub-out/ios/device.json')), device);
  assert.deepEqual(await readFile(join(f.root, 'hub-out/ios/store.json')), store);
});

test('iOS failed-job rerun restores the producer attempt named by needs, never a later export', async t => {
  const f = await fixture(t), deps = { store: f.store, resolveHubSha: resolveHub };
  const manifest = { schema: 2, project: { slug: 'fixture', name: 'Fixture' }, version: { read: 'true', bump: 'true' }, ios: { bundle: 'x.example', export: 'true', archive: 'device.tgz', receipt: 'device.json', device: 'true', device_artifact: 'x.xcarchive' } };
  await writeFile(join(f.root, 'manifest.json'), JSON.stringify(manifest));
  f.env.GITHUB_WORKSPACE = f.root;
  f.env.HUB_MANIFEST = 'manifest.json';
  await receipt(f, 'plan', 'hub-receipt-plan.json', { lane: 'plan' });
  await main('publish', job(f, 'plan', { HUB_PUBLISHED_BUILD_SHA: build, HUB_PUBLISHED_VERSION: '1.0.0' }), deps);
  const plan = await output(f);
  const bytes = Buffer.from('{"distribution":"private"}');
  await receipt(f, 'ios', 'hub-receipt-ios-export.json', { lane: 'ios-export', marker: 'original', artifacts: [{ name: 'device.json', sha256: createHash('sha256').update(bytes).digest('hex') }] });
  await writeFile(join(f.root, 'hub-out/ios/device.json'), bytes);
  const exporter = job(f, 'ios-export', { HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0' });
  await main('publish', exporter, deps);
  const original = await output(f);
  await receipt(f, 'ios', 'hub-receipt-ios-export.json', { lane: 'ios-export', run_attempt: 2, marker: 'later', artifacts: [{ name: 'device.json', sha256: createHash('sha256').update(bytes).digest('hex') }] });
  await main('publish', { ...exporter, GITHUB_RUN_ATTEMPT: '2' }, deps);
  const later = await output(f);
  assert.equal(original.identity.attempt, 1);
  assert.equal(later.identity.attempt, 2);
  await rm(join(f.root, 'hub-out/ios'), { recursive: true });
  const env = job(f, 'ios', { GITHUB_RUN_ATTEMPT: '3', HUB_BUILD_SHA: build, HUB_VERSION: '1.0.0', HUB_NEEDS: JSON.stringify({ plan: need(plan, { build_sha: build, version: '1.0.0' }), 'ios-export': need(original) }) });
  await main('consume', env, deps);
  const restored = JSON.parse(await readFile(join(f.root, 'hub-out/ios/hub-receipt-ios-export.json')));
  assert.equal(restored.marker, 'original');
  assert.equal(Number(restored.run_attempt), 1);
  await rm(join(f.root, 'hub-out/ios'), { recursive: true });
  const corrupted = { ...original, sha256: later.sha256 };
  await assert.rejects(main('consume', { ...env, HUB_NEEDS: JSON.stringify({ plan: need(plan, { build_sha: build, version: '1.0.0' }), 'ios-export': need(corrupted) }) }, deps), /mismatched authenticated object/);
  await assert.rejects(readFile(join(f.root, 'hub-out/ios/hub-receipt-ios-export.json')), { code: 'ENOENT' });
  await assert.rejects(main('consume', { ...env, GITHUB_RUN_ID: '124' }, deps), /identity differs/);
});

test('tag lookup is authenticated and fails closed', async () => {
  let call; const fake = async (...args) => { call = args; return { status: 200, json: async () => ({ sha: hubSha }) }; };
  assert.equal(await resolveHubSha('v1.2.3', 'secret', fake), hubSha);
  assert.equal(call[0], 'https://api.github.com/repos/delorenj/mobile-deploy-hub/commits/v1.2.3');
  assert.equal(call[1].headers.authorization, 'Bearer secret');
  await assert.rejects(resolveHubSha('main', 'secret', fake));
  await assert.rejects(resolveHubSha('v1.2.3', 'secret', async () => ({ status: 404 })));
});
test('SSH sends payload on stdin and verifies host, never argv', async () => {
  let args, body = '';
  const spawnImpl = (command, argv) => { args = [command, ...argv]; const p = new EventEmitter(); p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = new PassThrough(); p.kill = () => {}; p.stdin.on('data', c => body += c); p.stdin.on('end', () => { p.stdout.end('{"ok":true}'); p.emit('close', 0); }); return p; };
  assert.deepEqual(await sshRequest({ op: 'create', key: 'private-key', bytes: 'c2VjcmV0' }, { spawnImpl, sources: {} }), { ok: true });
  assert.match(args.join(' '), /StrictHostKeyChecking=yes/); assert.match(args.join(' '), /big-chungus/);
  assert.doesNotMatch(args.join(' '), /private-key|c2VjcmV0/); assert.equal(JSON.parse(body).key, 'private-key');
  body = '';
  await sshRequest({ op: 'read', key: 'private-key' }, { spawnImpl });
  assert.ok(JSON.parse(body).sources['tools/ci/lib/private-handoff.mjs']);
});
