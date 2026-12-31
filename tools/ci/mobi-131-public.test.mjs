import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseConfig } from './lib/config.mjs';
import { loadPolicy } from './lib/policy.mjs';
import { digestOf, probeAccess, withPlayEdit } from './lib/play.mjs';
import { withLock } from './lib/lock.mjs';
import { restore, retain } from './lib/run-evidence.mjs';
import { recoverPlay } from './lib/play-recovery.mjs';
import { RELEASE_RESERVE_MS } from './lib/github-release.mjs';
import { play, publicationDeadline, PLAY_PUBLICATION_RESERVE_MS } from './commands/android.mjs';
import { hermetic, makeBundle } from './test-fixtures.mjs';
hermetic();

const repo = 'delorenj/green-in-between';
const appPolicy = loadPolicy().policy.apps[repo];
const tracks = ['internal', 'alpha'];
const published = 'RELEASE_LIFECYCLE_STATE_PUBLISHED';
const fast = () => { let time = 0; return { now: () => time, sleep: async ms => { time += ms; } }; };
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'mobi131-public-'));
  const cwd = join(root, 'app'), out = join(root, 'out'), bin = join(root, 'bin');
  await Promise.all([cwd, join(out, 'android'), bin].map(p => mkdir(p, { recursive: true })));
  const manifest = { schema: 2, project: { slug: 'green-in-between', name: 'GIB' }, version: { read: 'true', bump: 'true' }, android: { package: appPolicy.android.package, signer_sha256: appPolicy.android.signer_sha256, export: 'true', artifact: 'App.apk', bundle: 'true', bundle_artifact: 'App.aab' } };
  await writeFile(join(cwd, 'mobile-deploy.json'), JSON.stringify(manifest));
  const cert = appPolicy.android.store_upload_sha256.match(/../g).join(':').toUpperCase();
  for (const [name, body] of [['jarsigner', 'echo jar verified'], ['keytool', `printf 'Signer #1:\\nSHA256: ${cert}\\n'`]]) { const file = join(bin, name); await writeFile(file, `#!/bin/sh\n${body}\n`); await chmod(file, 0o755); }
  const bytes = makeBundle({ package: appPolicy.android.store_package, versionCode: 42 });
  const digest = digestOf(bytes);
  await writeFile(join(out, 'android/App.aab'), bytes);
  await writeFile(join(out, 'android/hub-receipt-android.json'), JSON.stringify({ lane: 'android', outcome: 'success', play: { sha256: digest.sha256 } }));
  const output = join(root, 'output'); await writeFile(output, '');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, JAVA_HOME: root, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'a'.repeat(40), GITHUB_OUTPUT: output, HUB_RUN_EVIDENCE_ROOT: join(root, 'evidence'), HUB_LOCK_DIR: join(root, 'locks'), PLAY_TOKEN: 'fake' };
  const config = { ...parseConfig(['play', '--out', out, '--version', '1.2.3', '--android-code', '42', '--dry-run', 'false', '--play', 'true'], env), cwd, buildSha: 'b'.repeat(40) };
  return { root, out, env, config, digest, output, cleanup: () => rm(root, { recursive: true, force: true }) };
}
function fake(digest, mode = 'ok') {
  const calls = []; let edits = 0;
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname, method = init.method;
    calls.push({ path, method });
    const track = tracks.find(t => path.endsWith(`/tracks/${t}`) || path.endsWith(`/tracks/${t}/releases`));
    let data = {};
    if (method === 'POST' && path.endsWith('/edits')) data = { id: `E${++edits}` };
    else if (method === 'GET' && path.endsWith('/bundles')) data = { bundles: mode === 'blocked-same' ? [{ versionCode: 42, sha256: digest.sha256 }] : mode === 'blocked-other' ? [{ versionCode: 42, sha256: 'f'.repeat(64) }] : mode === 'blocked-newer' ? [{ versionCode: 43 }] : mode === 'reconcile' ? [{ versionCode: 42, sha256: digest.sha256 }] : [] };
    else if (method === 'GET' && path.endsWith('/apks')) data = { apks: [] };
    else if (path.includes('/upload/')) data = { versionCode: 42, ...digestOf(init.body) };
    else if (method === 'PUT' && mode === `put-${track}`) return new Response('bad', { status: 400 });
    else if (method === 'POST' && path.endsWith(':commit') && mode === 'commit-lost') throw new Error('connection lost');
    else if (method === 'GET' && track && path.endsWith('/releases')) {
      if (mode === `http-${track}`) throw new Error('read timeout');
      const artifact = mode === `array-${track}` ? [42] : mode === `string-artifact-${track}` ? '42' : 42;
      const lifecycle = mode === `review-${track}` || (mode === 'pending' && track === 'alpha') ? 'RELEASE_LIFECYCLE_STATE_IN_REVIEW' : mode === `rejected-${track}` ? 'RELEASE_LIFECYCLE_STATE_NOT_APPROVED' : published;
      const s = { track, activeArtifacts: [{ versionCode: artifact }], releaseLifecycleState: lifecycle };
      data = { releases: mode === 'duplicate' && track === 'alpha' ? [s, s] : mode === `capped-${track}` ? Array(20).fill(s) : [s] };
    } else if (method === 'GET' && track) {
      const status = mode === `draft-${track}` ? 'draft' : mode === `partial-${track}` ? 'inProgress' : mode === `halted-${track}` ? 'halted' : 'completed';
      const code = mode === `missing-${track}` ? '41' : mode === `bad-code-${track}` ? '042' : '42';
      data = { track, releases: [{ versionCodes: [code], status, ...(['inProgress', 'halted'].includes(status) ? { userFraction: 0.5 } : {}) }] };
    }
    return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}
for (const mode of ['ok', 'duplicate', 'pending', 'put-internal', 'put-alpha', 'commit-lost', 'blocked-same', 'blocked-other', 'blocked-newer', ...tracks.flatMap(t => ['array', 'string-artifact', 'review', 'rejected', 'capped', 'http', 'draft', 'partial', 'halted', 'missing', 'bad-code'].map(m => `${m}-${t}`))]) test(`public GIB Play ${mode}`, async t => {
  const f = await setup(); t.after(f.cleanup); const api = fake(f.digest, mode);
  if (mode === 'ok') { const result = await play(f.config, { env: f.env, fetchImpl: api.fetchImpl, publication: fast(), log() {} }); assert.deepEqual(result.tracks.map(x => x.availability), ['confirmed_published', 'confirmed_published']); }
  else await assert.rejects(play(f.config, { env: f.env, fetchImpl: api.fetchImpl, publication: fast(), log() {} }));
  const receipt = JSON.parse(await readFile(join(f.out, 'android/hub-receipt-android-play.json'), 'utf8'));
  assert.equal(receipt.outcome, mode === 'ok' ? 'success' : 'failure');
  const saved = join(f.env.HUB_RUN_EVIDENCE_ROOT, repo, '42', 'play-intent-1');
  if (!mode.startsWith('blocked')) {
    assert.equal(digestOf(await readFile(join(saved, 'green-in-between-1.2.3-42.aab'))).sha256, f.digest.sha256);
    assert.match(await readFile(f.output, 'utf8'), /play_bundle=green-in-between-1.2.3-42.aab/);
  }
  if (mode.startsWith('blocked')) { assert.equal(receipt.play.state, 'blocked_by_existing_code'); assert.equal(receipt.play.same_bundle, mode === 'blocked-same'); assert.equal(receipt.play.transaction.state, 'not_submitted'); assert.equal(api.calls.some(c => c.path.includes('/upload/')), false); }
  if (mode === 'pending') {
    const env2 = { ...f.env, GITHUB_RUN_ATTEMPT: '2' };
    restore({ env: env2, into: join(f.out, 'recovery-42-2') });
    const api2 = fake(f.digest, 'reconcile');
    const result = await play(f.config, { env: env2, fetchImpl: api2.fetchImpl, publication: fast(), log() {} });
    assert.equal(result.state, 'reconciled'); assert.equal(result.uploaded, false);
    assert.equal(api2.calls.some(c => c.path.includes('/upload/') || c.method === 'PUT' || c.path.endsWith(':commit')), false);
    retain({ env: env2, kind: 'play-recovery', from: join(f.out, 'android') });
    const env3 = { ...f.env, GITHUB_RUN_ATTEMPT: '3' };
    restore({ env: env3, into: join(f.out, 'recovery-42-3') });
    const manifest = JSON.parse(await readFile(join(f.config.cwd, 'mobile-deploy.json')));
    const target = { package: appPolicy.android.store_package };
    const recovered = await recoverPlay({ config: f.config, env: env3, manifest, target });
    assert.equal(recovered.receipt.play.state, 'reconciled');
    const recoveryDir = join(f.out, 'recovery-42-3/play-recovery-2');
    const receiptFile = join(recoveryDir, 'hub-receipt-android-play.json');
    const originalReceipt = await readFile(receiptFile, 'utf8');
    for (const mutation of [r => { r.play.state = 'mystery'; }, r => { delete r.play.state; r.play.edit = 'invented-edit'; r.play.tracks[1].lifecycle = 'RELEASE_LIFECYCLE_STATE_IN_REVIEW'; r.play.availability = 'unknown'; }, r => { r.play.tracks[1].lifecycle = 'RELEASE_LIFECYCLE_STATE_IN_REVIEW'; }, r => { r.play.intent_sha256 = '0'.repeat(64); }]) {
      const r = JSON.parse(originalReceipt); mutation(r); await writeFile(receiptFile, JSON.stringify(r));
      await assert.rejects(recoverPlay({ config: f.config, env: env3, manifest, target }), /HUB_PLAY_RECOVERY_REFUSED/);
    }
    await writeFile(receiptFile, originalReceipt);
    const savedIntent = await readFile(join(recoveryDir, 'play-intent.json'));
    await writeFile(join(recoveryDir, 'play-intent.json'), '{}');
    await assert.rejects(recoverPlay({ config: f.config, env: env3, manifest, target }), /HUB_PLAY_RECOVERY_REFUSED/);
    await writeFile(join(recoveryDir, 'play-intent.json'), savedIntent);
    await writeFile(join(recoveryDir, 'green-in-between-1.2.3-42.aab'), 'tampered');
    await assert.rejects(recoverPlay({ config: f.config, env: env3, manifest, target }), /HUB_PLAY_RECOVERY_REFUSED/);
  }
});

test('policy, bundle and staged-digest refusals occur before Play or intent retention', async t => {
  for (const mode of ['production', 'beta', 'wrong-package', 'wrong-signer', 'wrong-digest', 'play-false']) {
    const f = await setup(); t.after(f.cleanup); const api = fake(f.digest);
    if (mode === 'production' || mode === 'beta') f.config.track = mode;
    if (mode === 'play-false') f.config.play = false;
    if (mode === 'wrong-package') await writeFile(join(f.out, 'android/App.aab'), makeBundle({ package: 'io.other.app', versionCode: 42 }));
    if (mode === 'wrong-signer') await writeFile(join(f.root, 'bin/keytool'), '#!/bin/sh\nprintf "Signer #1:\\nSHA256: 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00\\n"\n');
    if (mode === 'wrong-digest') await writeFile(join(f.out, 'android/hub-receipt-android.json'), JSON.stringify({ lane: 'android', play: { sha256: '0'.repeat(64) } }));
    await assert.rejects(play(f.config, { env: f.env, fetchImpl: api.fetchImpl, publication: fast(), log() {} }), undefined, mode);
    assert.equal(api.calls.length, 0, mode);
  }
});

test('rerun refuses a committed code without intent and altered intent before Play', async t => {
  const f = await setup(); t.after(f.cleanup);
  const env2 = { ...f.env, GITHUB_RUN_ATTEMPT: '2' };
  const api = fake(f.digest, 'reconcile');
  await assert.rejects(play(f.config, { env: env2, fetchImpl: api.fetchImpl, publication: fast(), log() {} }), /HUB_PLAY_CODE_BLOCKED/);
  assert.equal(api.calls.some(c => c.path.includes('/upload/')), false);
  api.calls.length = 0;
  await assert.rejects(play(f.config, { env: f.env, fetchImpl: fake(f.digest, 'pending').fetchImpl, publication: fast(), log() {} }));
  const root = join(f.out, 'recovery-42-2');
  restore({ env: env2, into: root });
  await writeFile(join(root, 'play-intent-1', 'green-in-between-1.2.3-42.aab'), 'not the retained AAB');
  await assert.rejects(play(f.config, { env: env2, fetchImpl: api.fetchImpl, publication: fast(), log() {} }), /transaction intent does not match/);
  assert.equal(api.calls.length, 0);
});


test('missing intent retries only after Play proves the code is unspent', async t => {
  const f = await setup(); t.after(f.cleanup);
  const env2 = { ...f.env, GITHUB_RUN_ATTEMPT: '2' }, api = fake(f.digest);
  await play(f.config, { env: env2, fetchImpl: api.fetchImpl, publication: fast(), log() {} });
  assert.equal(api.calls.filter(c => c.path.includes('/upload/')).length, 1);
});

test('retained intent with unspent code uploads the same bytes', async t => {
  const f = await setup(); t.after(f.cleanup);
  await assert.rejects(play(f.config, { env: f.env, fetchImpl: fake(f.digest, 'commit-lost').fetchImpl, publication: fast(), log() {} }));
  const env2 = { ...f.env, GITHUB_RUN_ATTEMPT: '2' }; restore({ env: env2, into: join(f.out, 'recovery-42-2') });
  const api = fake(f.digest);
  await play(f.config, { env: env2, fetchImpl: api.fetchImpl, publication: fast(), log() {} });
  assert.equal(api.calls.filter(c => c.path.includes('/upload/')).length, 1);
  assert.equal(digestOf(await readFile(join(f.env.HUB_RUN_EVIDENCE_ROOT, repo, '42', 'play-intent-2', 'green-in-between-1.2.3-42.aab'))).sha256, f.digest.sha256);
});

test('third attempt accepts two consistent intents and refuses conflicts', async t => {
  const f = await setup(); t.after(f.cleanup);
  await assert.rejects(play(f.config, { env: f.env, fetchImpl: fake(f.digest, 'commit-lost').fetchImpl, publication: fast(), log() {} }));
  const env2 = { ...f.env, GITHUB_RUN_ATTEMPT: '2' };
  restore({ env: env2, into: join(f.out, 'recovery-42-2') });
  await assert.rejects(play(f.config, { env: env2, fetchImpl: fake(f.digest, 'commit-lost').fetchImpl, publication: fast(), log() {} }));
  const env3 = { ...f.env, GITHUB_RUN_ATTEMPT: '3' };
  restore({ env: env3, into: join(f.out, 'recovery-42-3') });
  const api = fake(f.digest, 'reconcile');
  assert.equal((await play(f.config, { env: env3, fetchImpl: api.fetchImpl, publication: fast(), log() {} })).state, 'reconciled');
  const dir = join(f.out, 'recovery-42-3/play-intent-1');
  await writeFile(join(dir, 'green-in-between-1.2.3-42.aab'), 'different');
  await assert.rejects(play(f.config, { env: env3, fetchImpl: api.fetchImpl, publication: fast(), log() {} }), /HUB_PLAY_RECOVERY_REFUSED/);
});

test('publication lag retries only outstanding track and then succeeds', async t => {
  const f = await setup(); t.after(f.cleanup); const api = fake(f.digest); let alphaReads = 0;
  const fetchImpl = async (url, init) => {
    if (init.method === 'GET' && url.endsWith('/tracks/alpha/releases') && alphaReads++ === 0) return new Response(JSON.stringify({ releases: [{ track: 'alpha', activeArtifacts: [{ versionCode: 42 }], releaseLifecycleState: 'RELEASE_LIFECYCLE_STATE_IN_REVIEW' }] }));
    return api.fetchImpl(url, init);
  };
  await play(f.config, { env: f.env, fetchImpl, publication: fast(), log() {} });
  assert.equal(alphaReads, 2);
  assert.equal(api.calls.filter(c => c.path.endsWith('/tracks/internal/releases')).length, 1);
});

test('publication beyond the former cutoff succeeds on the same code without another upload', async t => {
  const f = await setup(); t.after(f.cleanup); const api = fake(f.digest); let time = 0; const reads = [];
  const fetchImpl = async (url, init) => {
    if (init.method === 'GET' && url.endsWith('/tracks/alpha/releases')) {
      reads.push(time);
      if (time < 11 * 60_000) return new Response(JSON.stringify({ releases: [{ track: 'alpha', activeArtifacts: [{ versionCode: 42 }], releaseLifecycleState: 'RELEASE_LIFECYCLE_STATE_IN_REVIEW' }] }));
    }
    return api.fetchImpl(url, init);
  };
  const result = await play(f.config, { env: f.env, fetchImpl, publication: { now: () => time, sleep: async ms => { time += ms; } }, log() {} });
  assert.ok(reads.at(-1) > 600_000);
  assert.deepEqual(result.tracks.map(x => [x.versionCode, x.availability]), [[42, 'confirmed_published'], [42, 'confirmed_published']]);
  assert.equal(api.calls.filter(c => c.path.includes('/upload/')).length, 1);
  assert.equal(api.calls.filter(c => c.path.endsWith(':commit')).length, 1);
  assert.equal(api.calls.filter(c => c.path.endsWith('/tracks/internal/releases')).length, 1);
});

test('deadline retains unknown when other-version publication appears', async t => {
  const f = await setup(); t.after(f.cleanup); const api = fake(f.digest); let time = 0;
  const fetchImpl = async (url, init) => {
    if (init.method === 'GET' && url.endsWith('/tracks/alpha/releases')) return new Response(JSON.stringify({ releases: [{ track: 'alpha', activeArtifacts: [{ versionCode: 43 }], releaseLifecycleState: published }] }));
    return api.fetchImpl(url, init);
  };
  await assert.rejects(play(f.config, { env: f.env, fetchImpl, publication: { now: () => time, sleep: async ms => { time += ms; }, deadline: 200_000 }, log() {} }), /HUB_PLAY_PUBLICATION_UNKNOWN/);
  assert.ok(time <= 200_000);
  assert.equal(api.calls.filter(c => c.path.includes('/upload/')).length, 1);
});

test('a hanging publication body is bounded and remains unknown', async t => {
  const f = await setup(); t.after(f.cleanup); const api = fake(f.digest); let entered = false, aborted = false;
  const fetchImpl = async (url, init) => {
    if (init.method === 'GET' && url.endsWith('/tracks/alpha/releases')) {
      entered = true;
      init.signal.addEventListener('abort', () => { aborted = true; });
      return { ok: true, status: 200, json: () => new Promise(() => {}) };
    }
    return api.fetchImpl(url, init);
  };
  await assert.rejects(play(f.config, { env: f.env, fetchImpl, publication: { now: () => 0, deadline: 1000, requestMs: 20 }, log() {} }), /HUB_PLAY_PUBLICATION_UNKNOWN/);
  assert.equal(entered, true); assert.equal(aborted, true);
  const receipt = JSON.parse(await readFile(join(f.out, 'android/hub-receipt-android-play.json'), 'utf8'));
  assert.match(receipt.play.tracks.find(x => x.track === 'alpha').read_error, /publication read timed out/);
  assert.equal(api.calls.filter(c => c.path.includes('/upload/')).length, 1);
});

for (const rerun of [false, true]) for (const bound of [660_000, 1_200_000]) test(`${rerun ? 'rerun' : 'upload'} reads near ${bound}ms bound and confirms same code`, async t => {
  const f = await setup(); t.after(f.cleanup); let env = f.env;
  if (rerun) {
    await assert.rejects(play(f.config, { env, fetchImpl: fake(f.digest, 'pending').fetchImpl, publication: fast(), log() {} }));
    env = { ...env, GITHUB_RUN_ATTEMPT: '2' }; restore({ env, into: join(f.out, 'recovery-42-2') });
  }
  const api = fake(f.digest, rerun ? 'reconcile' : 'ok'); let time = 0; const reads = [];
  const fetchImpl = async (url, init) => {
    if (init.method === 'GET' && url.endsWith('/tracks/alpha/releases')) {
      reads.push(time);
      if (time < bound - 50_000) return new Response(JSON.stringify({ releases: [{ track: 'alpha', activeArtifacts: [{ versionCode: 42 }], releaseLifecycleState: 'RELEASE_LIFECYCLE_STATE_IN_REVIEW' }] }));
    }
    return api.fetchImpl(url, init);
  };
  const options = { now: () => time, sleep: async ms => { time += ms; }, ...(bound === 660_000 ? { deadline: bound } : {}) };
  const result = await play(f.config, { env, fetchImpl, publication: options, log() {} });
  assert.equal(reads.at(-1), bound - 15_000);
  assert.deepEqual(result.tracks.map(x => [x.versionCode, x.availability]), [[42, 'confirmed_published'], [42, 'confirmed_published']]);
  assert.equal(api.calls.filter(c => c.path.includes('/upload/')).length, rerun ? 0 : 1);
  assert.equal(api.calls.filter(c => c.path.endsWith(':commit')).length, rerun ? 0 : 1);
});

test('confirmation cannot succeed when lifecycle response finishes at the deadline', async t => {
  const f = await setup(); t.after(f.cleanup); const api = fake(f.digest); let time = 0;
  const fetchImpl = async (url, init) => {
    if (init.method === 'GET' && url.endsWith('/tracks/alpha/releases')) time = 1000;
    return api.fetchImpl(url, init);
  };
  await assert.rejects(play(f.config, { env: f.env, fetchImpl, publication: { now: () => time, sleep: async ms => { time += ms; }, deadline: 1000 }, log() {} }), /HUB_PLAY_PUBLICATION_UNKNOWN/);
});

for (const rerun of [false, true]) test(`the package lock is free during ${rerun ? 'reconciliation' : 'confirmation'} sleeps but serializes open read edits`, async t => {
  const f = await setup(); t.after(f.cleanup); let env = f.env;
  if (rerun) {
    await assert.rejects(play(f.config, { env, fetchImpl: fake(f.digest, 'pending').fetchImpl, publication: fast(), log() {} }));
    env = { ...env, GITHUB_RUN_ATTEMPT: '2' }; restore({ env, into: join(f.out, 'recovery-42-2') });
  }
  const api = fake(f.digest, rerun ? 'reconcile' : 'ok'); let time = 0, blockRead, enteredRead;
  const readEntered = new Promise(resolve => { enteredRead = resolve; });
  const readBlock = new Promise(resolve => { blockRead = resolve; }); t.after(() => blockRead());
  let gate = false, slept = false, probeDone = false;
  const lock = (name, fn, options) => withLock(name, fn, { ...options, pollMs: 5 });
  const fetchImpl = async (url, init) => {
    if (gate && init.method === 'GET' && url.endsWith('/tracks/alpha')) { enteredRead(); await readBlock; }
    if (init.method === 'GET' && url.endsWith('/tracks/alpha/releases') && time === 0) return new Response(JSON.stringify({ releases: [{ track: 'alpha', activeArtifacts: [{ versionCode: 42 }], releaseLifecycleState: 'RELEASE_LIFECYCLE_STATE_IN_REVIEW' }] }));
    return api.fetchImpl(url, init);
  };
  const running = play(f.config, { env, fetchImpl, publication: { now: () => time, sleep: async ms => {
    if (!slept) {
      slept = true;
      await withPlayEdit(appPolicy.android.store_package, async () => {
        await probeAccess({ pkg: appPolicy.android.store_package, token: 'fake', fetchImpl: api.fetchImpl, log() {} }); probeDone = true;
      }, { env: f.env, lock, timeoutMs: 100, log() {} });
      gate = true;
    }
    time += ms;
  } }, log() {} });
  await readEntered;
  let waiterRan = false;
  await assert.rejects(withPlayEdit(appPolicy.android.store_package, async () => { waiterRan = true; }, { env: f.env, lock, timeoutMs: 40, log() {} }), /gave up/);
  assert.equal(waiterRan, false); assert.equal(probeDone, true);
  blockRead(); await running;
  assert.equal(api.calls.filter(c => c.path.includes('/upload/')).length, rerun ? 0 : 1);
});

test('the default publication window ends with pending evidence, not success', async t => {
  const f = await setup(); t.after(f.cleanup); const api = fake(f.digest, 'pending'); let time = 0;
  await assert.rejects(play(f.config, { env: f.env, fetchImpl: api.fetchImpl, publication: { now: () => time, sleep: async ms => { time += ms; } }, log() {} }), /HUB_PLAY_PUBLICATION_UNKNOWN/);
  assert.ok(time > 600_000 && time <= 20 * 60_000);
  assert.equal(api.calls.filter(c => c.path.includes('/upload/')).length, 1);
});

test('rerun identity listing that hangs is bounded and never uploads', async t => {
  const f = await setup(); t.after(f.cleanup);
  await assert.rejects(play(f.config, { env: f.env, fetchImpl: fake(f.digest, 'pending').fetchImpl, publication: fast(), log() {} }));
  const env2 = { ...f.env, GITHUB_RUN_ATTEMPT: '2' }; restore({ env: env2, into: join(f.out, 'recovery-42-2') });
  const api = fake(f.digest, 'reconcile'); let aborted = false;
  const fetchImpl = async (url, init) => {
    if (init.method === 'GET' && url.endsWith('/bundles')) {
      init.signal.addEventListener('abort', () => { aborted = true; });
      return new Promise(() => {});
    }
    return api.fetchImpl(url, init);
  };
  await assert.rejects(play(f.config, { env: env2, fetchImpl, publication: { requestMs: 20 }, log() {} }), /HUB_PLAY_RECOVERY_REFUSED/);
  assert.equal(aborted, true);
  assert.equal(api.calls.some(c => c.path.includes('/upload/') || c.path.endsWith(':commit') || c.method === 'PUT'), false);
});

test('rejected publication stops without sleeping', async t => {
  const f = await setup(); t.after(f.cleanup); let sleeps = 0;
  await assert.rejects(play(f.config, { env: f.env, fetchImpl: fake(f.digest, 'rejected-internal').fetchImpl, publication: { now: () => 0, sleep: async () => { sleeps++; } }, log() {} }), /publication stopped/);
  assert.equal(sleeps, 0);
});


test('malformed Play listing refuses without uploading', async t => {
  const f = await setup(); t.after(f.cleanup); const api = fake(f.digest);
  const fetchImpl = async (url, init) => init.method === 'GET' && url.endsWith('/apks') ? new Response(JSON.stringify({ apks: [{ versionCode: 'bogus' }] })) : api.fetchImpl(url, init);
  await assert.rejects(play(f.config, { env: { ...f.env, GITHUB_RUN_ATTEMPT: '2' }, fetchImpl, publication: fast(), log() {} }), /HUB_PLAY_RECOVERY_REFUSED malformed/);
  assert.equal(api.calls.some(c => c.path.includes('/upload/')), false);
});

test('transient publication errors retry within the deadline', async t => {
  const f = await setup(); t.after(f.cleanup); const api = fake(f.digest); let reads = 0;
  const fetchImpl = async (url, init) => {
    if (init.method === 'GET' && url.endsWith('/tracks/alpha/releases') && reads++ === 0) return new Response('busy', { status: 429 });
    return api.fetchImpl(url, init);
  };
  await play(f.config, { env: f.env, fetchImpl, publication: fast(), log() {} });
  assert.equal(reads, 2);
});

test('publication deadline reserves time for receipt and evidence handoff', () => {
  assert.equal(publicationDeadline({ HUB_JOB_TIMEOUT_MINUTES: '45' }, () => 1000), 1000 + 45 * 60_000 - PLAY_PUBLICATION_RESERVE_MS);
  assert.ok(PLAY_PUBLICATION_RESERVE_MS > RELEASE_RESERVE_MS, 'a late publication still leaves the Release time to upload');
});

test('publication deadline preserves track evidence and rerun advice', async t => {
  const f = await setup(); t.after(f.cleanup);
  await assert.rejects(play(f.config, { env: f.env, fetchImpl: fake(f.digest, 'pending').fetchImpl, publication: { ...fast(), deadline: 1000 }, log() {} }), /alpha: completed \/ RELEASE_LIFECYCLE_STATE_IN_REVIEW.*rerun with --failed/);
  const receipt = JSON.parse(await readFile(join(f.out, 'android/hub-receipt-android-play.json'), 'utf8'));
  assert.equal(receipt.play.tracks.find(x => x.track === 'alpha').lifecycle, 'RELEASE_LIFECYCLE_STATE_IN_REVIEW');
});
