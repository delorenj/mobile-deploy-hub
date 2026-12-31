// GRUV-184, one level up (every hub app with android.bundle): the Play lane's checksum evidence, the exact-build
// retention, and the read-only readback.
//
//   - uploadBundle hashes the exact bytes it sends and holds Play's own upload answer to them (HUB_PLAY_BUNDLE_VERIFIED);
//     a mismatch fails before any track write or commit and the edit is deleted (HUB_PLAY_BUNDLE_MISMATCH).
//   - the play command refuses a bundle that changed since the android lane staged it, retains the exact AAB beside its
//     receipt, and the release lane attaches it (and its .sha256) to the app's private Release — or holds it for the
//     play-bundle on big-chungus when the repo is public.
//   - the play-readback command opens an edit only to read and deletes it again (never commits), downloads the
//     Google-generated universal APK, and cross-checks the retained evidence against what Play reports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from './lib/config.mjs';
import { accessAdvice, playEditLock, probeAccess, probeRequest, readBack, withPlayEdit, readOnlyRequest, universalApkOf, uploadBundle } from './lib/play.mjs';
import { play, release } from './commands/android.mjs';
import { playReadback } from './commands/readback.mjs';
import { hermetic, makeBundle } from './test-fixtures.mjs';

hermetic(); // offline and outside any workflow job, on every host (test-fixtures.mjs)

const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

const manifestText = JSON.stringify({
  schema: 2,
  project: { slug: 'example-app', name: 'Example App' },
  version: { read: 'node tools/version.mjs', bump: 'node tools/version.mjs bump' },
  android: {
    package: 'io.example.app',
    export: 'mkdir -p artifacts && printf apk > artifacts/App.apk',
    artifact: 'artifacts/App.apk',
    signer_sha256: '2d4954863dabb5da86d69ce4b60b3e400e73669b50a80658b0941440a7941a97',
    bundle: 'mkdir -p artifacts && cp "$STORE_AAB" artifacts/App.aab',
    bundle_artifact: 'artifacts/App.aab',
  },
});

// A throwaway app checkout with the manifest, a prepared bundle staged where the android lane left it, a fake gh and an
// output folder. gh.log records every gh invocation; "release view" answers FAKE_RELEASE_EXISTS; the private probe
// answers GH_PRIVATE (default true, like every real app repo).
async function fixture({ bundle = { package: 'io.example.app', versionCode: 4 } } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hub-play-evidence-'));
  const app = join(root, 'app');
  const out = join(root, 'out');
  const bin = join(root, 'bin');
  await Promise.all([app, out, bin, join(out, 'android')].map(path => mkdir(path, { recursive: true })));
  await writeFile(join(app, 'mobile-deploy.json'), manifestText);
  const aab = makeBundle(bundle);
  await writeFile(join(out, 'android/App.aab'), aab);
  await writeFile(join(root, 'store.aab'), aab);
  await writeFile(join(root, 'github-output.txt'), '');
  await writeFile(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const args = process.argv.slice(2), root = ${JSON.stringify(root)}, statePath = path.join(root, 'gh-state.json');
fs.appendFileSync(path.join(root, 'gh.log'), 'gh ' + args.join(' ') + '\\n');
if (args[0] === 'api' && args.includes('.private')) { console.log(process.env.GH_PRIVATE || 'true'); process.exit(0); }
if (args[0] === 'api' && args[1].includes('/git/ref/tags/')) { console.log(JSON.stringify({object:{type:'commit',sha:'a'.repeat(40)}})); process.exit(0); }
let state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath)) : null;
if (args[0] === 'api') { if (!state) { console.error('HTTP 404'); process.exit(1); } console.log(JSON.stringify(state)); process.exit(0); }
if (args[1] === 'create') state = { tag_name: args[2], name: args[args.indexOf('--title')+1], body: args[args.indexOf('--notes')+1], draft:false, prerelease:false, published_at:'2026-01-01T00:00:00Z', assets: [] };
if (args[1] === 'upload') { const file = args[3]; state.assets.push({ name: path.basename(file), digest: 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }); }
fs.writeFileSync(statePath, JSON.stringify(state));
`);
  await chmod(join(bin, 'gh'), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    GITHUB_OUTPUT: join(root, 'github-output.txt'),
    GITHUB_REPOSITORY: 'delorenj/example-app',
    GITHUB_SHA: 'abc123',
    GITHUB_RUN_ID: '42',
    HUB_OUT: undefined, GH_TOKEN: undefined, PLAY_TOKEN: undefined,
  };
  delete env.HUB_OUT; delete env.GH_TOKEN; delete env.PLAY_TOKEN;
  const configure = (command, extra = [], more = {}) => ({ ...parseConfig([command, '--out', out, '--version', '0.3.0', '--android-code', '4', ...extra], { ...env, ...more }), cwd: app });
  const cleanup = () => rm(root, { recursive: true, force: true });
  return { root, app, out, env, configure, cleanup, ghLog: () => readFile(join(root, 'gh.log'), 'utf8').catch(() => '') };
}

// A Play API fake whose upload answer honestly reports the bytes it got (sha1/sha256 of the request body). tamper
// swaps the stored digests, as a byte-changed copy would produce.
function playApi({ bundles = [], apks = [], uploadedCode = 4, tamper = false, generated = true } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ method: init.method, url: parsed.toString(), path: parsed.pathname, body: init.body });
    const reply = value => ({ ok: true, status: 200, headers: { get: name => (name === 'content-type' ? 'application/json' : null) }, json: async () => value, text: async () => JSON.stringify(value), arrayBuffer: async () => Buffer.from(JSON.stringify(value)) });
    if (parsed.pathname.endsWith('/edits') && init.method === 'POST') return reply({ id: 'E1' });
    if (parsed.pathname.endsWith('/bundles') && init.method === 'GET') return reply({ bundles });
    if (parsed.pathname.endsWith('/apks')) return reply({ apks });
    if (parsed.pathname.endsWith('/bundles') && init.method === 'POST') {
      const body = Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body ?? ''));
      const sha256 = createHash('sha256').update(body).digest('hex');
      const sha1 = createHash('sha1').update(body).digest('hex');
      return reply({ versionCode: uploadedCode, sha256: tamper ? '0'.repeat(64) : sha256, sha1: tamper ? '0'.repeat(40) : sha1 });
    }
    if (/\/generatedApks\/\d+$/.test(parsed.pathname)) return reply(generated ? { generatedApks: [{ generatedUniversalApk: { downloadId: 'D1', certificateSha256Hash: 'ab'.repeat(32) } }] } : { generatedApks: [] });
    if (/\/generatedApks\/\d+\/downloads\//.test(parsed.pathname)) return { ok: true, status: 200, headers: { get: name => (name === 'content-type' ? 'application/octet-stream' : null) }, json: async () => ({}), text: async () => '', arrayBuffer: async () => Buffer.from('the universal apk bytes') };
    return reply({});
  };
  return { fetchImpl, calls };
}

test('the upload is checked byte for byte: Play stores the same sha256/sha1 the hub hashed, and the receipt carries both', async () => {
  const f = await fixture();
  try {
    const api = playApi({ uploadedCode: 4 });
    const logs = [];
    const result = await uploadBundle({ pkg: 'io.example.app', aab: join(f.out, 'android/App.aab'), token: 'tok', expectedCode: 4, fetchImpl: api.fetchImpl, log: line => logs.push(line) });
    const sha256 = createHash('sha256').update(await readFile(join(f.out, 'android/App.aab'))).digest('hex');
    assert.equal(result.bundle.sha256, sha256);
    assert.equal(result.bundle.play_sha256, sha256);
    assert.ok(logs.some(line => new RegExp(`^HUB_PLAY_BUNDLE_VERIFIED io\\.example\\.app versionCode=4 sha256=${sha256} play_sha256=${sha256} bytes=\\d+$`).test(line)), logs.join('\n'));
    assert.ok(api.calls.some(call => call.url.endsWith(':commit')), 'a match commits as before');
  } finally { await f.cleanup(); }
});

test('MOBI-12: the failure receipt of the real play command keeps the upload Play accepted, before and after the commit', async () => {
  const f = await fixture();
  try {
    const sha = createHash('sha256').update(await readFile(join(f.out, 'android/App.aab'))).digest('hex');
    await writeFile(join(f.out, 'android/hub-receipt-android.json'), JSON.stringify({ lane: 'android', play: { sha256: sha } }));
    const config = f.configure('play', ['--dry-run', 'false', '--play', 'true', '--track', 'alpha']);
    const env = { ...f.env, GITHUB_RUN_ATTEMPT: '1', PLAY_TOKEN: 'tok' };
    const api = playApi();
    const receipt = () => readJson(join(f.out, 'android/hub-receipt-android-play.json'));
    await assert.rejects(play(config, { env, fetchImpl: (url, init) => (init.method === 'PUT' ? new Response('no', { status: 500 }) : api.fetchImpl(url, init)) }), /Play PUT/);
    const before = await receipt();
    assert.deepEqual([before.outcome, before.play.state, before.play.versionCode, before.play.bundle.play_sha256, before.play.tracks[0].requested_status], ['failure', 'uploaded', 4, sha, 'draft']);
    // The commit went through and the hub's own next step failed: its retained name is taken by a folder.
    await mkdir(join(f.out, 'android/example-app-0.3.0-4.aab'), { recursive: true });
    await assert.rejects(play(config, { env, fetchImpl: api.fetchImpl }));
    const after = await receipt();
    assert.deepEqual([after.outcome, after.play.state, after.play.status, after.play.availability, after.play.bundle.sha256], ['failure', 'committed', 'draft', 'unverified', sha]);
  } finally { await f.cleanup(); }
});

test('the real play command recovers a prior committed bundle without a second upload', async () => {
  const f = await fixture();
  try {
    const aab = await readFile(join(f.out, 'android/App.aab'));
    const sha = createHash('sha256').update(aab).digest('hex');
    await writeFile(join(f.out, 'android/hub-receipt-android.json'), JSON.stringify({ lane: 'android', play: { sha256: sha } }));
    const config = f.configure('play', ['--dry-run', 'false', '--play', 'true']);
    const api = playApi();
    const firstEnv = { ...f.env, GITHUB_RUN_ATTEMPT: '1', PLAY_TOKEN: 'tok' };
    await play(config, { env: firstEnv, fetchImpl: api.fetchImpl });
    const prior = JSON.parse(await readFile(join(f.out, 'android/hub-receipt-android-play.json')));
    const dir = join(f.out, 'recovery-42-2/play-recovery-1'); await mkdir(dir, { recursive: true });
    const name = prior.play.bundle.name;
    for (const file of ['hub-receipt-android-play.json', name, `${name}.sha256`]) await writeFile(join(dir, file), await readFile(join(f.out, 'android', file)));
    const before = api.calls.length;
    const result = await play(config, { env: { ...firstEnv, GITHUB_RUN_ATTEMPT: '2' }, fetchImpl: api.fetchImpl });
    assert.equal(result.state, 'recovered');
    assert.equal(api.calls.length, before, 'no second Play request');
    assert.deepEqual(await readFile(join(f.out, 'android', name)), aab);
  } finally { await f.cleanup(); }
});

test('a recovered committed Play bundle reaches the private Release unchanged without another Play call', async () => {
  const f = await fixture();
  try {
    const aab = await readFile(join(f.out, 'android/App.aab'));
    const sha = createHash('sha256').update(aab).digest('hex');
    await writeFile(join(f.out, 'android/App.apk'), 'apk');
    await writeFile(join(f.out, 'android/hub-receipt-android.json'), JSON.stringify({ lane: 'android', outcome: 'success', dry_run: false, repo: f.env.GITHUB_REPOSITORY, run_id: '42', run_attempt: '1', sha: 'a'.repeat(40), version: '0.3.0', android_code: '4', artifacts: [{ name: 'App.apk', sha256: createHash('sha256').update('apk').digest('hex') }], play: { sha256: sha } }));
    const api = playApi();
    const config = f.configure('play', ['--dry-run', 'false', '--play', 'true', '--build-sha', 'a'.repeat(40)]);
    const env = { ...f.env, GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ATTEMPT: '1', PLAY_TOKEN: 'tok', GH_TOKEN: 'token' };
    await play(config, { env, fetchImpl: api.fetchImpl });
    const receipt = await readJson(join(f.out, 'android/hub-receipt-android-play.json'));
    const name = receipt.play.bundle.name;
    const dir = join(f.out, 'recovery-42-2/play-recovery-1'); await mkdir(dir, { recursive: true });
    for (const file of ['hub-receipt-android-play.json', 'hub-receipt-android.json', 'App.apk', name, `${name}.sha256`]) await writeFile(join(dir, file), await readFile(join(f.out, 'android', file)));
    const calls = api.calls.length;
    const rerun = { ...env, GITHUB_RUN_ATTEMPT: '2' };
    await play(config, { env: rerun, fetchImpl: api.fetchImpl });
    assert.equal(api.calls.length, calls);
    await mkdir(join(f.out, 'receipts'), { recursive: true });
    await writeFile(join(f.out, 'receipts/hub-receipt-plan.json'), JSON.stringify({ lane: 'plan', version: '0.3.0', sha: env.GITHUB_SHA }));
    const noLatest = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
    const result = await release(f.configure('release', ['--dry-run', 'false', '--build-sha', 'a'.repeat(40)]), { env: rerun, fetchImpl: noLatest, s3Factory: async () => ({ putText() {} }) });
    assert.equal(result.play_bundle.sha256, sha);
    const state = await readJson(join(f.root, 'gh-state.json'));
    assert.equal(state.assets.find(asset => asset.name === name).digest, `sha256:${sha}`);
  } finally { await f.cleanup(); }
});

test('actual Play command refuses malformed scalar commit proof before skip', async () => {
  const f = await fixture();
  try {
    const aab = await readFile(join(f.out, 'android/App.aab'));
    const sha = createHash('sha256').update(aab).digest('hex');
    await writeFile(join(f.out, 'android/hub-receipt-android.json'), JSON.stringify({ lane: 'android', play: { sha256: sha } }));
    const config = f.configure('play', ['--dry-run', 'false', '--play', 'true', '--build-sha', 'a'.repeat(40)]);
    const env = { ...f.env, GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ATTEMPT: '1', PLAY_TOKEN: 'tok' };
    await play(config, { env, fetchImpl: playApi().fetchImpl });
    const receipt = await readJson(join(f.out, 'android/hub-receipt-android-play.json'));
    const name = receipt.play.bundle.name;
    const dir = join(f.out, 'recovery-42-2/play-recovery-1'); await mkdir(dir, { recursive: true });
    for (const file of [name, `${name}.sha256`]) await writeFile(join(dir, file), await readFile(join(f.out, 'android', file)));
    for (const [field, bad] of [['run_id', ['42']], ['run_attempt', true], ['android_code', ['4']], ['play.versionCode', ['4']], ['run_id', '042'], ['run_attempt', '01'], ['android_code', '4.0'], ['play.versionCode', {}]]) {
      const modified = structuredClone(receipt);
      if (field === 'play.versionCode') modified.play.versionCode = bad; else modified[field] = bad;
      await writeFile(join(dir, 'hub-receipt-android-play.json'), JSON.stringify(modified));
      let calls = 0;
      await assert.rejects(play(config, { env: { ...env, GITHUB_RUN_ATTEMPT: '2' }, fetchImpl: () => { calls++; throw Error('unexpected fetch'); } }), /HUB_PLAY_RECOVERY_REFUSED/, field);
      assert.equal(calls, 0);
    }
  } finally { await f.cleanup(); }
});

test('missing recovery evidence never bypasses the real Play code block on a rerun', async () => {
  const f = await fixture();
  try {
    const aab = await readFile(join(f.out, 'android/App.aab'));
    const sha = createHash('sha256').update(aab).digest('hex');
    await writeFile(join(f.out, 'android/hub-receipt-android.json'), JSON.stringify({ lane: 'android', play: { sha256: sha } }));
    const api = playApi({ bundles: [{ versionCode: 4, sha256: sha }] });
    const config = f.configure('play', ['--dry-run', 'false', '--play', 'true']);
    await assert.rejects(play(config, { env: { ...f.env, GITHUB_RUN_ATTEMPT: '2', PLAY_TOKEN: 'tok' }, fetchImpl: api.fetchImpl }), /HUB_PLAY_CODE_BLOCKED/);
    assert.ok(!api.calls.some(call => call.method === 'POST' && call.path.endsWith('/bundles')));
    assert.ok(!api.calls.some(call => call.url.endsWith(':commit')));
  } finally { await f.cleanup(); }
});

test('a byte mismatch fails before any track write or commit, and the edit is deleted', async () => {
  const f = await fixture();
  try {
    const api = playApi({ uploadedCode: 4, tamper: true });
    const logs = [];
    await assert.rejects(
      uploadBundle({ pkg: 'io.example.app', aab: join(f.out, 'android/App.aab'), token: 'tok', expectedCode: 4, fetchImpl: api.fetchImpl, log: line => logs.push(line) }),
      error => {
        assert.match(error.message, /^HUB_PLAY_BUNDLE_MISMATCH io\.example\.app versionCode=4: /);
        assert.match(error.message, /the edit is deleted and nothing was committed/);
        return true;
      });
    assert.ok(!api.calls.some(call => call.url.endsWith(':commit')), 'nothing committed');
    assert.ok(!api.calls.some(call => call.method === 'PUT'), 'no track write');
    assert.ok(api.calls.some(call => call.method === 'DELETE' && call.path.endsWith('/edits/E1')), 'the edit was deleted');
    assert.ok(logs.some(line => /^PLAY_EDIT_DELETED E1$/.test(line)), logs.join('\n'));
  } finally { await f.cleanup(); }
});

test('the play command refuses a bundle that changed since the android lane staged it, before contacting Play', async () => {
  const f = await fixture();
  try {
    const real = f.configure('play', ['--dry-run', 'false', '--play', 'true']);
    // Seeded where the android lane really writes it: hub-out/android/hub-receipt-android.json (the android-out
    // artifact), not hub-out/receipts (only downloads land there, and after the play step).
    const staged = { lane: 'android', play: { package: 'io.example.app', versionCode: 4, upload_sha256: null, sha256: 'f'.repeat(64), bytes: 3 } };
    await writeFile(join(f.out, 'android/hub-receipt-android.json'), JSON.stringify(staged));
    const api = playApi();
    await assert.rejects(play(real, { env: { ...f.env, PLAY_TOKEN: 'tok' }, fetchImpl: api.fetchImpl }), /HUB_PLAY_BUNDLE_REFUSED changed: .*staged sha256=f{64}.*this step reads sha256=/);
    assert.deepEqual(api.calls, [], 'Play was never contacted');
  } finally { await f.cleanup(); }
});

test('a real play run with no android-lane staged sha256 is refused as missing-stage, before contacting Play', async () => {
  const f = await fixture();
  try {
    const real = f.configure('play', ['--dry-run', 'false', '--play', 'true']);
    const api = playApi();
    await assert.rejects(
      play(real, { env: { ...f.env, PLAY_TOKEN: 'tok' }, fetchImpl: api.fetchImpl }),
      error => {
        assert.match(error.message, /^HUB_PLAY_BUNDLE_REFUSED missing-stage: /);
        assert.match(error.message, /hub-receipt|android/);
        return true;
      });
    assert.deepEqual(api.calls, [], 'Play was never contacted');
    // A receipt with no play.sha256 (the android lane never staged a bundle) refuses the same way.
    await writeFile(join(f.out, 'android/hub-receipt-android.json'), JSON.stringify({ lane: 'android', outcome: 'success' }));
    await assert.rejects(play(real, { env: { ...f.env, PLAY_TOKEN: 'tok' }, fetchImpl: api.fetchImpl }), /^Error: HUB_PLAY_BUNDLE_REFUSED missing-stage: /);
    assert.deepEqual(api.calls, [], 'Play was never contacted');
  } finally { await f.cleanup(); }
});

test('readOnlyRequest allows exactly the readback verbs and refuses everything else, commits first', async () => {
  const ok = [
    ['POST', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/edits'],
    ['GET', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/edits/E1/bundles'],
    ['DELETE', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/edits/E1'],
    ['GET', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/generatedApks/4'],
    ['GET', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/generatedApks/4/downloads/D1:download?alt=media'],
  ];
  for (const [method, url] of ok) assert.equal(readOnlyRequest(method, url, 'io.example.app'), url, `${method} ${url}`);
  const refused = [
    ['POST', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/edits/E1:commit'],
    ['PUT', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/edits/E1/tracks/internal'],
    ['POST', 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/io.example.app/edits/E1/bundles?uploadType=media'],
    ['POST', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/edits/E1/validate'],
    ['GET', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/edits'],
    ['GET', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/other.app/edits/E1/bundles'],
    ['GET', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/edits/E1/apks'],
    ['GET', 'https://example.com/androidpublisher/v3/applications/io.example.app/edits/E1/bundles'],
    ['DELETE', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/edits/E1?force=true'],
  ];
  for (const [method, url] of refused) assert.throws(() => readOnlyRequest(method, url, 'io.example.app'), /^Error: HUB_PLAY_READBACK_REFUSED /, `${method} ${url}`);
});

test('the readback opens an edit, reads the bundle, deletes the edit and downloads the universal APK; nothing is committed', async () => {
  const f = await fixture();
  try {
    const api = playApi({ bundles: [{ versionCode: 4, sha256: 'a'.repeat(64), sha1: 'b'.repeat(40) }] });
    const apkPath = join(f.out, 'play-readback', 'example-app-4-universal.apk');
    await mkdir(join(f.out, 'play-readback'), { recursive: true });
    const logs = [];
    const read = await readBack({ pkg: 'io.example.app', versionCode: '4', token: 'tok', apkPath, fetchImpl: api.fetchImpl, log: line => logs.push(line) });
    assert.equal(read.bundle.sha256, 'a'.repeat(64));
    assert.equal(read.edit, 'E1');
    assert.equal(read.edit_deleted, true);
    assert.equal(read.apk.sha256, createHash('sha256').update(Buffer.from('the universal apk bytes')).digest('hex'));
    assert.equal(read.apk.download_id, 'D1');
    assert.equal((await readFile(apkPath)).toString(), 'the universal apk bytes', 'the APK is on disk for the artifact upload');
    assert.deepEqual(api.calls.map(call => `${call.method} ${call.path}`), [
      'POST /androidpublisher/v3/applications/io.example.app/edits',
      'GET /androidpublisher/v3/applications/io.example.app/edits/E1/bundles',
      'DELETE /androidpublisher/v3/applications/io.example.app/edits/E1',
      'GET /androidpublisher/v3/applications/io.example.app/generatedApks/4',
      'GET /androidpublisher/v3/applications/io.example.app/generatedApks/4/downloads/D1:download',
    ], 'exactly the five readback calls, in order');
    assert.ok(!api.calls.some(call => call.url.includes(':commit') || call.method === 'PUT'), 'nothing committed, no track touched');
    assert.ok(logs.some(line => /^HUB_PLAY_READBACK_EDIT E1: opened read-only/.test(line)));
    assert.ok(logs.some(line => /^HUB_PLAY_READBACK_EDIT_DELETED E1: nothing was committed$/.test(line)));
  } finally { await f.cleanup(); }
});

test('the readback deletes its edit even when the listing fails, and refuses a versionCode Play does not hold', async () => {
  const f = await fixture();
  try {
    const api = playApi({ bundles: [{ versionCode: 7, sha256: 'a'.repeat(64), sha1: 'b'.repeat(40) }] });
    await assert.rejects(
      readBack({ pkg: 'io.example.app', versionCode: '4', token: 'tok', apkPath: join(f.out, 'x.apk'), fetchImpl: api.fetchImpl, log() {} }),
      /^Error: HUB_PLAY_READBACK_ABSENT io\.example\.app versionCode=4: .*known: 7/);
    assert.ok(api.calls.some(call => call.method === 'DELETE'), 'the edit was deleted even after the refusal');
    assert.ok(!api.calls.some(call => call.url.includes('generatedApks')), 'no generated-APK call after the refusal');
  } finally { await f.cleanup(); }
});

test('a versionCode whose universal APK Google has not generated yet says so and fails honestly', async () => {
  const f = await fixture();
  try {
    const api = playApi({ bundles: [{ versionCode: 4, sha256: 'a'.repeat(64), sha1: 'b'.repeat(40) }], generated: false });
    await assert.rejects(
      readBack({ pkg: 'io.example.app', versionCode: '4', token: 'tok', apkPath: join(f.out, 'x.apk'), fetchImpl: api.fetchImpl, log() {} }),
      /^Error: HUB_PLAY_READBACK_PENDING io\.example\.app versionCode=4: /);
  } finally { await f.cleanup(); }
});

// ---- MOBI-70(b): the pre-spend access probe ----

test('probeRequest allows exactly open, list bundles, list APKs and delete; a commit, a track write or an upload is refused', () => {
  const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/edits';
  for (const [method, url] of [['POST', base], ['GET', `${base}/E1/bundles`], ['GET', `${base}/E1/apks`], ['DELETE', `${base}/E1`]]) assert.equal(probeRequest(method, url, 'io.example.app'), url, `${method} ${url}`);
  const refused = [
    ['POST', `${base}/E1:commit`],
    ['DELETE', `${base}/E1:commit`],
    ['PUT', `${base}/E1/tracks/internal`],
    ['POST', 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/io.example.app/edits/E1/bundles?uploadType=media'],
    ['POST', `${base}/E1/bundles`],
    ['GET', `${base}/E1/bundles?x=1`],
    ['GET', base.replace('io.example.app', 'other.app') + '/E1/bundles'],
    ['GET', `https://example.com/androidpublisher/v3/applications/io.example.app/edits/E1/bundles`],
    ['GET', 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.example.app/generatedApks/4'],
  ];
  for (const [method, url] of refused) assert.throws(() => probeRequest(method, url, 'io.example.app'), /^Error: HUB_PLAY_ACCESS_REFUSED request /, `${method} ${url}`);
});

test('the probe opens an edit, reads the highest versionCode across bundles and APKs, deletes the edit and never commits', async () => {
  const api = playApi({ bundles: [{ versionCode: 13 }, { versionCode: 9 }], apks: [{ versionCode: 7 }] });
  const logs = [];
  const result = await probeAccess({ pkg: 'io.example.app', token: 'tok', account: 'pub@example.iam.gserviceaccount.com', fetchImpl: api.fetchImpl, log: line => logs.push(line) });
  assert.deepEqual(result, { edit: 'E1', max: 13, edit_deleted: true });
  assert.deepEqual(api.calls.map(call => `${call.method} ${call.path}`), [
    'POST /androidpublisher/v3/applications/io.example.app/edits',
    'GET /androidpublisher/v3/applications/io.example.app/edits/E1/bundles',
    'GET /androidpublisher/v3/applications/io.example.app/edits/E1/apks',
    'DELETE /androidpublisher/v3/applications/io.example.app/edits/E1',
  ]);
  assert.match(logs.join('\n'), /^HUB_PLAY_ACCESS_OK io\.example\.app account=pub@example\.iam\.gserviceaccount\.com console_max_version_code=13 edit=E1 deleted, never committed$/m);
});

const refusing = (status, { at = 'open' } = {}) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push(`${init.method} ${parsed.pathname}`);
    const fail = (at === 'open' && init.method === 'POST') || (at === 'list' && parsed.pathname.endsWith('/bundles'));
    if (fail) return { ok: false, status, text: async () => '{"error":{"code":' + status + ',"message":"The caller does not have permission"}}' };
    return { ok: true, status: 200, json: async () => (init.method === 'POST' ? { id: 'E9' } : {}) };
  };
  return { fetchImpl, calls };
};

test('a publisher that was never invited (403) is refused with the exact Play Console fix, and nothing is left open', async () => {
  const api = refusing(403);
  await assert.rejects(
    probeAccess({ pkg: 'io.automaticai.holocene', token: 'tok', account: 'holocene-play@hub-play-publishers.iam.gserviceaccount.com', fetchImpl: api.fetchImpl, log() {} }),
    error => /^HUB_PLAY_ACCESS_REFUSED io\.automaticai\.holocene 403: the publisher holocene-play@hub-play-publishers\.iam\.gserviceaccount\.com has no access to io\.automaticai\.holocene in Play Console\. Invite it once: .*Release to testing tracks.*Nothing was bumped/.test(error.message) && error.status === 403);
  assert.deepEqual(api.calls, ['POST /androidpublisher/v3/applications/io.automaticai.holocene/edits'], 'no edit was opened, so nothing to delete');
});

test('a refusal after the edit opened still deletes it; an empty token and an unreachable Play refuse before any version is spent', async () => {
  const api = refusing(500, { at: 'list' });
  await assert.rejects(probeAccess({ pkg: 'io.example.app', token: 'tok', fetchImpl: api.fetchImpl, log() {} }), /^Error: HUB_PLAY_ACCESS_REFUSED io\.example\.app 500: Play answered 500/);
  assert.equal(api.calls.at(-1), 'DELETE /androidpublisher/v3/applications/io.example.app/edits/E9');
  await assert.rejects(probeAccess({ pkg: 'io.example.app', token: '', fetchImpl: async () => { throw new Error('contacted'); }, log() {} }), /^Error: HUB_PLAY_ACCESS_REFUSED io\.example\.app: PLAY_TOKEN is empty/);
  await assert.rejects(probeAccess({ pkg: 'io.example.app', token: 'tok', fetchImpl: async () => { throw new Error('ECONNRESET'); }, log() {} }), /^Error: HUB_PLAY_ACCESS_REFUSED io\.example\.app: POST .* did not reach Play \(ECONNRESET\)\. Nothing was bumped/);
  assert.match(accessAdvice(404, { pkg: 'io.example.app', account: 'a@b' }), /Play holds no app io\.example\.app/);
});

test('an edit the probe read but could not delete refuses the bump; it never reports access as fine', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init.method);
    if (init.method === 'DELETE') return { ok: false, status: 500, text: async () => 'backend error' };
    return { ok: true, status: 200, json: async () => (init.method === 'POST' ? { id: 'E1' } : {}) };
  };
  const logs = [];
  await assert.rejects(probeAccess({ pkg: 'io.example.app', token: 'tok', fetchImpl, log: line => logs.push(line) }), /^Error: HUB_PLAY_ACCESS_REFUSED io\.example\.app: the probe's edit E1 was read but could not be deleted .*Nothing was bumped/);
  assert.deepEqual(calls, ['POST', 'GET', 'GET', 'DELETE']);
  assert.ok(!logs.some(line => line.startsWith('HUB_PLAY_ACCESS_OK')), logs.join('\n'));
});

test('every step that opens a Play edit holds one host lock per Play package (Google allows one open edit per publisher)', async () => {
  assert.equal(playEditLock('io.automaticai.holocene'), 'play-edit-io-automaticai-holocene');
  assert.equal(playEditLock('io.Example_App.x'), 'play-edit-io-example-app-x');
  const taken = [];
  const lock = async (name, fn, options) => { taken.push([name, options.timeoutMs, options.timeoutReason]); return fn(); };
  assert.equal(await withPlayEdit('io.example.app', async () => 'done', { env: {}, log() {}, lock }), 'done');
  assert.deepEqual(taken, [['play-edit-io-example-app', 15 * 60_000, 'play-edit']]);
  // The real lock: a second holder waits until the first is done.
  const dir = await mkdtemp(join(tmpdir(), 'play-edit-'));
  try {
    const env = { HUB_LOCK_DIR: dir };
    const order = [];
    let release;
    const first = withPlayEdit('io.example.app', () => new Promise(done => { order.push('first in'); release = () => { order.push('first out'); done(); }; }), { env, log() {} });
    await new Promise(done => setTimeout(done, 50));
    const second = withPlayEdit('io.example.app', async () => { order.push('second in'); }, { env, log() {} });
    await new Promise(done => setTimeout(done, 200));
    assert.deepEqual(order, ['first in'], 'the second edit waits');
    release();
    await first; await second;
    assert.deepEqual(order, ['first in', 'first out', 'second in']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('universalApkOf picks the universal entry', () => {
  assert.equal(universalApkOf({ generatedApks: [{ generatedSplitApk: { downloadId: 'S1' } }, { generatedUniversalApk: { downloadId: 'U1' } }] }).downloadId, 'U1');
  assert.equal(universalApkOf({ generatedApks: [{ generatedSplitApk: { downloadId: 'S1' } }] }), null);
});

// ---- the play-readback command end to end ----

// releases: the JSON the releases listing returns. An asset may carry a `content` field: the gh fake answers it for
// the raw octet-stream fetch of that asset id.
function readbackFixture(f, { releases = [] } = {}) {
  const gh = async args => {
    const line = args.join(' ');
    await writeFile(join(f.root, 'gh.log'), `${await f.ghLog()}gh ${line}\n`);
    if (/^api repos\/delorenj\/example-app\/releases\?per_page=100$/.test(line)) return JSON.stringify(releases);
    const asset = /releases\/assets\/(\d+)/.exec(line)?.[1];
    if (asset) {
      const found = releases.flatMap(release => release.assets ?? []).find(entry => `${entry.id}` === asset);
      return found?.content ?? '';
    }
    return '';
  };
  const identity = () => ({ package: 'io.example.app', versionCode: 4, versionName: '0.3.0' });
  const signers = () => ['cd'.repeat(32)];
  const options = config => ({ env: { ...f.env, PLAY_TOKEN: 'tok', GH_TOKEN: 'gh-tok' }, fetchImpl: null, gh, readApkIdentity: identity, apkSigners: signers });
  return { gh, identity, signers, options };
}

test('the play-readback command writes its receipt with the bundle, the APK and the deleted edit; the universal APK and receipts are the artifact', async () => {
  const sha256 = 'a'.repeat(64);
  const f = await fixture();
  const { gh, identity, signers } = readbackFixture(f, { releases: [{ tag_name: 'v0.3.0', assets: [{ name: 'example-app-0.3.0-4.aab', digest: `sha256:${sha256}`, id: 1 }, { name: 'example-app-0.3.0-4.aab.sha256', id: 2, content: `${sha256}  example-app-0.3.0-4.aab\n` }] }] });
  try {
    const api = playApi({ bundles: [{ versionCode: 4, sha256, sha1: 'b'.repeat(40) }] });
    const logs = [];
    const config = f.configure('play-readback', ['--play-readback', '4']);
    await playReadback(config, { env: { ...f.env, PLAY_TOKEN: 'tok', GH_TOKEN: 'gh-tok' }, fetchImpl: api.fetchImpl, gh, readApkIdentity: identity, apkSigners: signers, log: line => logs.push(line) });
    const receipt = await readJson(join(f.out, 'play-readback/hub-receipt-play-readback.json'));
    assert.equal(receipt.play.package, 'io.example.app');
    assert.equal(receipt.play.versionCode, 4);
    assert.equal(receipt.play.edit, 'E1');
    assert.equal(receipt.play.edit_deleted, true);
    assert.equal(receipt.play.committed, false);
    assert.equal(receipt.bundle.sha256, sha256);
    assert.equal(receipt.universal_apk.name, 'example-app-4-universal.apk');
    assert.equal(receipt.universal_apk.package, 'io.example.app');
    assert.equal(receipt.universal_apk.signer_sha256, 'cd'.repeat(32));
    assert.equal(receipt.universal_apk.certificate_matches, false, 'Google says it re-signed with its own certificate');
    assert.deepEqual(receipt.retained, { release: 'v0.3.0', asset: 'example-app-0.3.0-4.aab', api_digest: sha256, sha256_file: 'example-app-0.3.0-4.aab.sha256', matches: true });
    assert.equal(receipt.outcome, 'success');
    const { validateExternalContent } = await import('./external-content.mjs');
    validateExternalContent(receipt, 'play-readback');
    // A readback deploys nothing.
    assert.equal(receipt.dry_run, false, 'not a dry run: this readback really contacted Play');
    assert.equal(receipt.readback, true);
    assert.equal(receipt.channel, 'play-readback', 'not the deploy default sideload');
    assert.equal(receipt.version, null, 'no version was built');
    assert.equal(receipt.android_code, null);
    assert.equal(receipt.sha, null, 'nothing was built from the dispatch sha');
    assert.equal(receipt.dispatch_sha, 'abc123', 'the dispatch commit stays, honestly named');
    assert.deepEqual(receipt.candidate_hint, { release: 'v0.3.0', asset: 'example-app-0.3.0-4.aab' }, 'binds the receipt to its build without the evidence file');
    assert.ok(logs.some(line => new RegExp(`^HUB_PLAY_READBACK_OK io\\.example\\.app versionCode=4 bundle_sha256=${sha256} universal_apk=example-app-4-universal\\.apk apk_sha256=[0-9a-f]{64} bytes=23$`).test(line)), logs.join('\n'));
    assert.ok(logs.some(line => /^HUB_PLAY_READBACK_RETAINED example-app-0\.3\.0-4\.aab on Release v0\.3\.0: /.test(line)), logs.join('\n'));
  } finally { await f.cleanup(); }
});

test('the readback fails when the retained release asset does not match what Play reports', async () => {
  const f = await fixture();
  const { gh, identity, signers } = readbackFixture(f, { releases: [{ tag_name: 'v0.3.0', assets: [{ name: 'example-app-0.3.0-4.aab', digest: `sha256:${'9'.repeat(64)}`, id: 1 }, { name: 'example-app-0.3.0-4.aab.sha256', id: 2, content: `${'9'.repeat(64)}  example-app-0.3.0-4.aab\n` }] }] });
  try {
    const api = playApi({ bundles: [{ versionCode: 4, sha256: 'a'.repeat(64), sha1: 'b'.repeat(40) }] });
    const config = f.configure('play-readback', ['--play-readback', '4']);
    await assert.rejects(
      playReadback(config, { env: { ...f.env, PLAY_TOKEN: 'tok', GH_TOKEN: 'gh-tok' }, fetchImpl: api.fetchImpl, gh, readApkIdentity: identity, apkSigners: signers, log() {} }),
      /^Error: HUB_PLAY_READBACK_MISMATCH retained: /);
    const receipt = await readJson(join(f.out, 'play-readback/hub-receipt-play-readback.json'));
    assert.equal(receipt.outcome, 'failure');
    assert.match(receipt.reason, /^HUB_PLAY_READBACK_MISMATCH/);
  } finally { await f.cleanup(); }
});

test('the readback fails when the universal APK is not the asked package or code', async () => {
  const f = await fixture();
  const { gh, signers } = readbackFixture(f);
  try {
    const api = playApi({ bundles: [{ versionCode: 4, sha256: 'a'.repeat(64), sha1: 'b'.repeat(40) }] });
    const config = f.configure('play-readback', ['--play-readback', '4']);
    await assert.rejects(
      playReadback(config, { env: { ...f.env, PLAY_TOKEN: 'tok', GH_TOKEN: 'gh-tok' }, fetchImpl: api.fetchImpl, gh, readApkIdentity: () => ({ package: 'io.example.other', versionCode: 4 }), apkSigners: signers, log() {} }),
      /^Error: HUB_PLAY_READBACK_MISMATCH package: /);
    await assert.rejects(
      playReadback(config, { env: { ...f.env, PLAY_TOKEN: 'tok', GH_TOKEN: 'gh-tok' }, fetchImpl: api.fetchImpl, gh, readApkIdentity: () => ({ package: 'io.example.app', versionCode: 5 }), apkSigners: signers, log() {} }),
      /^Error: HUB_PLAY_READBACK_MISMATCH versionCode: /);
  } finally { await f.cleanup(); }
});

test('a readback with no retained evidence records none instead of inventing one', async () => {
  const f = await fixture();
  const { gh, identity, signers } = readbackFixture(f);
  try {
    const api = playApi({ bundles: [{ versionCode: 4, sha256: 'a'.repeat(64), sha1: 'b'.repeat(40) }] });
    const logs = [];
    const config = f.configure('play-readback', ['--play-readback', '4']);
    await playReadback(config, { env: { ...f.env, PLAY_TOKEN: 'tok', GH_TOKEN: 'gh-tok' }, fetchImpl: api.fetchImpl, gh, readApkIdentity: identity, apkSigners: signers, log: line => logs.push(line) });
    const receipt = await readJson(join(f.out, 'play-readback/hub-receipt-play-readback.json'));
    assert.equal(receipt.retained, null);
    assert.equal(receipt.candidate_hint, null, 'no retained asset, so no candidate hint is invented');
    assert.equal(receipt.readback, true);
    assert.equal(receipt.dry_run, false);
    assert.ok(logs.some(line => /^HUB_PLAY_READBACK_RETAINED none: /.test(line)), logs.join('\n'));
  } finally { await f.cleanup(); }
});

// ---- the release lane attaches the retained AAB (or holds it on a public repo) ----

// The play step's output as the release step finds it: the retained copy and its sha256 file beside the play receipt,
// whose retained.via 'release' names the name. ghPrivate answers the repo-privacy probe.
async function releaseFixture({ ghPrivate = 'true' } = {}) {
  const f = await fixture();
  const bytes = await readFile(join(f.out, 'android/App.aab'));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const name = 'example-app-0.3.0-4.aab';
  // The device APK and its lane receipt, as the android lane left them: a private repo's Release carries them too.
  await writeFile(join(f.out, 'android/App.apk'), 'apk');
  await writeFile(join(f.out, 'android/hub-receipt-android.json'), JSON.stringify({ lane: 'android', outcome: 'success' }));
  await writeFile(join(f.out, `android/${name}`), bytes);
  await writeFile(join(f.out, `android/${name}.sha256`), `${sha256}  ${name}\n`);
  const playReceipt = {
    lane: 'android-play', outcome: 'success',
    play: { package: 'io.example.app', versionCode: 4, bundle: { name, bytes: bytes.length, sha256 }, retained: { via: 'release', name, sha256_file: `${name}.sha256` } },
  };
  await writeFile(join(f.out, 'android/hub-receipt-android-play.json'), JSON.stringify(playReceipt));
  const noLatest = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
  const buildSha = 'a'.repeat(40);
  await mkdir(join(f.out, 'receipts'), { recursive: true });
  await writeFile(join(f.out, 'receipts/hub-receipt-plan.json'), JSON.stringify({ lane: 'plan', version: '0.3.0', sha: buildSha }));
  return { f, sha256, name, env: { ...f.env, GITHUB_SHA: buildSha, GH_TOKEN: 'token', GH_PRIVATE: ghPrivate }, fetchImpl: noLatest };
}

test('the release lane attaches the exact uploaded AAB and its .sha256 to the private Release, and says so in the notes and receipt', async () => {
  const { f, sha256, name, env, fetchImpl } = await releaseFixture();
  try {
    const result = await release(f.configure('release', ['--dry-run', 'false']), { env, fetchImpl, s3Factory: async () => ({ putText() {} }) });
    assert.equal(result.play_bundle.name, name);
    assert.equal(result.play_bundle.sha256, sha256);
    assert.equal(result.play_bundle.retained, 'release');
    const log = await f.ghLog();
    const assets = [...log.matchAll(/gh release upload v0\.3\.0 (\S+) --repo/g)].map(match => match[1].split('/').pop());
    assert.deepEqual(assets, ['App.apk', 'hub-receipt-android.json', name, `${name}.sha256`], log);
    assert.match(log, /--verify-tag\n/);
    assert.match(log, new RegExp(`Play bundle: ${name.replaceAll('.', '\\.')} sha256 ${sha256} \\(\\d+ bytes; Play's sha256 matched at upload\\)\\.`));
    const receipt = await readJson(join(f.out, 'android/hub-receipt-android-release.json'));
    assert.equal(receipt.play_bundle.name, name);
    assert.equal(receipt.play_bundle.sha256, sha256);
    assert.equal(receipt.play_bundle.retained, 'release');
    assert.equal(receipt.play_bundle.tag, 'v0.3.0');
    assert.match(await readFile(f.env.GITHUB_OUTPUT, 'utf8'), /^play_bundle_release=true$/m);
    const playReceipt = await readJson(join(f.out, 'android/hub-receipt-android-play.json'));
    assert.equal(playReceipt.play.retained.via, 'release', 'a private repo really attaches it: the play receipt stands as written');
  } finally { await f.cleanup(); }
});

test('a public repo holds the retained AAB off the Release: big-chungus keeps it as play-bundle, the notes say so', async () => {
  const { f, sha256, name, env, fetchImpl } = await releaseFixture({ ghPrivate: 'false' });
  try {
    const result = await release(f.configure('release', ['--dry-run', 'false']), { env, fetchImpl, s3Factory: async () => ({ putText() {} }) });
    assert.equal(result.play_bundle, null);
    assert.equal(result.play_bundle_held, true);
    const log = await f.ghLog();
    assert.match(log, /gh release create v0\.3\.0 --repo/, 'the public Release still publishes (no assets ride it)');
    assert.doesNotMatch(log, new RegExp(`/android/${name.replaceAll('.', '\\.')} `), 'the AAB itself never lands on a public Release (the notes only name its sha256)');
    const receipt = await readJson(join(f.out, 'android/hub-receipt-android-release.json'));
    assert.equal(receipt.play_bundle, undefined);
    assert.match(log, new RegExp(`--notes [\\s\\S]*Play bundle ${name.replaceAll('.', '\\.')} \\(sha256 ${sha256}, \\d+ bytes; Play's sha256 matched at upload\\) stays off this public Release; it is kept on big-chungus as play-bundle \\(14 days\\)\\.`), log);
    assert.match(await readFile(f.env.GITHUB_OUTPUT, 'utf8'), /^play_bundle_release=$/m, 'empty: the workflow\'s fallback uploads the play-bundle artifact');
    // H3: the play receipt said retained.via 'release' from the policy alone; the release lane rewrites it to record
    // the artifact fallback truthfully (the android-out upload follows this step, so the truthful receipt is kept).
    const playReceipt = await readJson(join(f.out, 'android/hub-receipt-android-play.json'));
    assert.equal(playReceipt.play.retained.via, 'big-chungus', 'the bundle never rode a Release here');
    assert.equal(playReceipt.play.retained.artifact, 'play-bundle');
    assert.equal(playReceipt.play.retained.retention_days, 14);
    assert.equal(playReceipt.play.retained.name, name);
    assert.equal(playReceipt.play.retained.sha256_file, `${name}.sha256`);
    assert.match(playReceipt.play.retained.reason, /is not a private repository, so the Release holds the bundle off/);
  } finally { await f.cleanup(); }
});

test('a play receipt that names a retained bundle whose file no longer matches fails the release lane', async () => {
  const { f, name, env, fetchImpl } = await releaseFixture();
  try {
    await writeFile(join(f.out, `android/${name}`), 'tampered');
    await assert.rejects(
      release(f.configure('release', ['--dry-run', 'false']), { env, fetchImpl, s3Factory: async () => ({ putText() {} }) }),
      new RegExp(`^Error: the retained Play bundle ${name.replaceAll('.', '\\.')} has sha256=[0-9a-f]{64}, the play receipt says`));
    assert.equal((await f.ghLog()).includes('release create'), false, 'no Release was made');
  } finally { await f.cleanup(); }
});

// MOBI-70(b) review: the plan and play-listing jobs now carry PLAY_TOKEN and the OIDC request pair, so no git child in a
// job may inherit them. Every git spawn under tools/ci names a scrubbed env (withoutCredentials or a filtered copy),
// never the job's own env, process.env or no env at all.
test('no git child in a hub job inherits the job environment (Play and OIDC credentials stay out of git)', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const root = new URL('.', import.meta.url).pathname;
  const files = readdirSync(root, { recursive: true }).filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !name.includes('node_modules'));
  const offenders = [];
  let seen = 0;
  for (const name of files) {
    readFileSync(join(root, name), 'utf8').split('\n').forEach((line, index) => {
      if (!/\(\s*'git'\s*,/.test(line)) return;
      seen += 1;
      const value = /\benv\s*:\s*([A-Za-z_][\w.]*(?:\([^)]*\))?)/.exec(line)?.[1];
      if (!value || value === 'env' || value === 'process.env') offenders.push(`${name}:${index + 1} ${line.trim().slice(0, 120)}`);
    });
  }
  assert.ok(seen >= 10, `found only ${seen} git spawns; the scan is looking in the wrong place`);
  assert.deepEqual(offenders, []);
});
