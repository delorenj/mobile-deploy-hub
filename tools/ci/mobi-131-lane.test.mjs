// MOBI-131, end to end: the android job of a required-track app (green-in-between), attempt by attempt, as GitHub runs it.
// The steps, their order and their `if:` come from the shipped workflow, so a rerun here meets exactly the evidence a real
// rerun meets. Every attempt starts with an empty hub-out (a runner clears its temp folder between jobs); only the evidence
// store, Play, the GitHub Release and the build directory carry over. A rebuild makes other bytes, so an attempt that builds
// where it should reuse shows up as a digest that changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { android, play, release } from './commands/android.mjs';
import { markerChunks } from './external-handoff.mjs';
import { parseConfig } from './lib/config.mjs';
import { digestOf, probeAccess } from './lib/play.mjs';
import { loadPolicy } from './lib/policy.mjs';
import { restore, retain } from './lib/run-evidence.mjs';
import { publishReceipts } from './workflow-handoff.mjs';
import { recover } from '../recover-release.mjs';
import { fakeReleaseGh, hermetic, makeBundle } from './test-fixtures.mjs';
hermetic();

const repo = 'delorenj/green-in-between';
const policyInfo = loadPolicy();
const pins = policyInfo.policy.apps[repo].android;
const [version, code, run] = ['1.2.3', 42, '42'];
const [dispatch, build] = ['a'.repeat(40), 'b'.repeat(40)];
const bundleName = `green-in-between-${version}-${code}.aab`;
const [published, inReview] = ['RELEASE_LIFECYCLE_STATE_PUBLISHED', 'RELEASE_LIFECYCLE_STATE_IN_REVIEW'];
const workflow = JSON.parse(execFileSync('ruby', ['-rpsych', '-rjson', '-e', 'puts JSON.generate(Psych.safe_load_file(ARGV.fetch(0)))', fileURLToPath(new URL('../../.github/workflows/mobile-deploy.yml', import.meta.url))], { encoding: 'utf8' }));
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const clock = () => { let time = 0; return { now: () => time, sleep: async ms => { time += ms; } }; };

// Play as Google documents it: an empty list is left out of the answer, so this bundle-only app has no `apks` field.
function playStore() {
  const store = { bundles: [{ versionCode: 41, sha256: '4'.repeat(64) }], tracks: {}, lifecycle: { internal: published, alpha: published }, apks: {}, uploads: 0, calls: [] };
  const edits = new Map();
  store.fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url), method = init.method ?? 'GET';
    store.calls.push(`${method} ${pathname}`);
    const reply = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && pathname.endsWith('/edits')) { const id = `E${edits.size + 1}`; edits.set(id, { bundles: [...store.bundles], tracks: { ...store.tracks } }); return reply({ id }); }
    const lifecycle = /\/tracks\/(\w+)\/releases$/.exec(pathname)?.[1];
    if (lifecycle) return reply({ releases: [{ track: lifecycle, activeArtifacts: [{ versionCode: Number(store.tracks[lifecycle].releases[0].versionCodes[0]) }], releaseLifecycleState: store.lifecycle[lifecycle] }] });
    const edit = edits.get(/\/edits\/(E\d+)/.exec(pathname)?.[1]);
    if (method === 'DELETE') return new Response(null, { status: 204 });
    if (pathname.endsWith(':commit')) { store.bundles = edit.bundles; store.tracks = edit.tracks; return reply({}); }
    if (pathname.endsWith('/apks')) return reply(store.apks);
    if (pathname.startsWith('/upload/')) { store.uploads += 1; const digest = digestOf(init.body); edit.bundles.push({ versionCode: code, sha256: digest.sha256, sha1: digest.sha1 }); return reply({ versionCode: code, sha256: digest.sha256, sha1: digest.sha1 }); }
    if (pathname.endsWith('/bundles')) return reply({ bundles: edit.bundles });
    const track = /\/tracks\/(\w+)$/.exec(pathname)?.[1];
    if (method === 'PUT') edit.tracks[track] = JSON.parse(init.body);
    return reply(edit.tracks[track]);
  };
  return store;
}

const missing = value => new Proxy(value ?? {}, { get: (target, key) => target[key] ?? '' });
function evaluate(expression, context) {
  const source = String(expression).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const value = new Function('github', 'inputs', 'needs', 'steps', 'always', 'cancelled', `return ${source}`)(context.github, context.inputs, context.needs, context.steps, () => true, () => false);
  return { value, status: /\b(always|cancelled|failure|success)\(\)/.test(source) };
}

async function host(t) {
  t.mock.method(console, 'log', () => {});
  const root = await mkdtemp(join(tmpdir(), 'mobi131-lane-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'app'), bin = join(root, 'bin'), sdk = join(root, 'sdk/build-tools/35.0.0');
  await Promise.all([app, bin, sdk].map(dir => mkdir(dir, { recursive: true })));
  const script = async (file, body) => { await writeFile(file, body.startsWith('#!') ? body : `#!/bin/sh\n${body}\n`); await chmod(file, 0o755); };
  const cert = pins.store_upload_sha256.match(/../g).join(':').toUpperCase();
  await script(join(bin, 'jarsigner'), 'echo jar verified');
  await script(join(bin, 'keytool'), `printf 'Signer #1:\\nSHA256: ${cert}\\n'`);
  await script(join(bin, 'adb'), '[ "$1" = devices ] && echo "List of devices attached"; exit 0');
  await script(join(bin, 'gh'), fakeReleaseGh(root));
  await script(join(sdk, 'apksigner'), `echo "Signer #1 certificate SHA-256 digest: ${pins.signer_sha256}"`);
  await script(join(sdk, 'aapt2'), 'set -- $(cat "$3"); echo "package: name=\'$1\' versionCode=\'$3\' versionName=\'$2\'"');
  for (const n of [1, 2, 3]) await writeFile(join(root, `store-${n}.aab`), makeBundle({ package: pins.store_package, versionCode: code, versionName: `${version}-build${n}` }));
  const manifest = {
    schema: 2, project: { slug: 'green-in-between', name: 'Green In Between' }, version: { read: 'true', bump: 'true' },
    android: {
      package: pins.package, signer_sha256: pins.signer_sha256, artifact: 'artifacts/App.apk', bundle_artifact: 'artifacts/App.aab',
      export: `echo built >> ${root}/exports.log; [ ! -e ${root}/export-fails ] || exit 1; mkdir -p artifacts; echo "${pins.package} ${version} ${code} build$(wc -l < ${root}/exports.log)" > artifacts/App.apk`,
      bundle: `echo built >> ${root}/bundles.log; cp ${root}/store-$(wc -l < ${root}/bundles.log).aab artifacts/App.aab`,
    },
  };
  await writeFile(join(app, 'mobile-deploy.json'), JSON.stringify(manifest));
  const h = { root, app, manifest, store: playStore(), objects: new Map(), attempts: [] };
  h.evidence = join(root, 'evidence');
  h.retained = () => readdirSync(join(h.evidence, repo, run)).sort();
  h.builds = () => ['exports.log', 'bundles.log'].map(name => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8').trim().split('\n').length : 0);
  h.releaseState = () => existsSync(join(root, 'gh-release-state.json')) ? readJson(join(root, 'gh-release-state.json')) : null;
  h.releaseDigest = name => h.releaseState()?.assets.find(asset => asset.name === name)?.digest;
  const env0 = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, JAVA_HOME: join(root, 'java'), ANDROID_HOME: join(root, 'sdk'), HUB_ADB: join(bin, 'adb'), HUB_ADB_LANE_WAIT_MS: '1',
    HUB_RUN_EVIDENCE_ROOT: h.evidence, HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_REF: 'v1.2.111',
    GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_REF: 'refs/heads/main', GITHUB_SHA: dispatch, GH_TOKEN: 'fake', GH_FIXTURE_SHA: build, PLAY_TOKEN: 'fake',
  };
  const notes = { schema: 1, version, commit: build, previous_version: null, previous_commit: null, provenance: 'first', status: 'missing', entries: [] };
  h.plan = { schema: 1, lane: 'plan', outcome: 'success', dry_run: false, repo, run_id: run, run_attempt: '1', dispatch_sha: dispatch, ref: 'refs/heads/main', sha: build, version, android_code: String(code), hub_ref: env0.HUB_REF, policy: policyInfo.sha256, bump: { committed: true, tag: `v${version}`, to: version }, release_notes: notes };

  // One attempt of the android job. `failUpload` names the Release asset GitHub refuses, which leaves that Release half published.
  h.attempt = async ({ failUpload } = {}) => {
    const n = h.attempts.length + 1, out = join(root, `hub-out-${n}`), lane = join(out, 'android');
    await mkdir(join(out, 'receipts/plan'), { recursive: true });
    await writeFile(join(out, 'receipts/plan/hub-receipt-plan.json'), JSON.stringify(h.plan));
    const result = { n, out, lane, ran: [], error: null, playCalls: 0, receipt: name => readJson(join(lane, `hub-receipt-${name}.json`)) };
    const outputs = {};
    const context = {
      github: { run_attempt: n }, inputs: { dry_run: false }, needs: { plan: { outputs: { play_lane: 'true', release_lane: 'true' } } },
      steps: new Proxy({}, { get: (_, id) => ({ outputs: missing(outputs[id]) }) }),
    };
    const before = h.store.calls.length;
    for (const [index, step] of workflow.jobs.android.steps.entries()) {
      if (!step.uses?.startsWith('delorenj/mobile-deploy-hub/') || step.with.command === 'handoff-publish') continue;
      const condition = step.if ? evaluate(step.if, context) : { value: true, status: false };
      if (!condition.value || (result.error && !condition.status)) continue;
      const { command } = step.with, output = join(root, `output-${n}-${index}`);
      await writeFile(output, '');
      const env = { ...env0, GITHUB_RUN_ATTEMPT: String(n), GITHUB_OUTPUT: output, ...(failUpload ? { GH_FAIL_UPLOAD: failUpload } : {}) };
      const config = () => ({ ...parseConfig([command, '--out', out, '--version', version, '--android-code', String(code), '--build-sha', build, '--dry-run', 'false', ...(step.with.play ? ['--play', 'true'] : [])], env), cwd: app });
      const kind = String(step.with.evidence ?? '').replace(/\$\{\{.*?\}\}/g, expression => evaluate(expression, context).value);
      const commands = {
        'evidence-restore': () => restore({ env, into: join(out, `recovery-${run}-${n}`) }),
        'evidence-retain': () => retain({ env, kind, from: lane }),
        android: () => android(config(), { env, home: root, log() {}, smoke: async () => {}, quickdropLink: async () => ({ onLan: false, reason: 'test' }) }),
        play: () => play(config(), { env, fetchImpl: h.store.fetchImpl, publication: clock(), log() {} }),
        release: () => release(config(), {
          env, home: root, s3Factory: async () => ({ putText: (text, key) => h.objects.set(key, text) }),
          fetchImpl: async url => { const key = [...h.objects.keys()].find(name => url.endsWith(`/${name}`)); return key ? new Response(h.objects.get(key)) : new Response('', { status: 404 }); },
        }),
      };
      result.ran.push(kind || command);
      try { await commands[command](); } catch (error) { result.error ??= error; }
      if (step.id) outputs[step.id] = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    }
    result.playCalls = h.store.calls.length - before;
    h.attempts.push(result);
    return result;
  };
  return h;
}

// The Release holds this run's one bundle and the receipts and APK of the attempt that committed or reconciled it.
function assertReleased(h, from) {
  const receipt = from.receipt('android-play');
  assert.equal(h.store.uploads, 1, 'Play got one upload');
  assert.deepEqual(h.releaseState().assets.map(asset => asset.name).sort(), ['App.apk', bundleName, `${bundleName}.sha256`, 'hub-receipt-android.json'].sort());
  assert.equal(h.releaseDigest(bundleName), `sha256:${h.store.bundles.at(-1).sha256}`, 'the Release carries the bytes Play holds');
  assert.equal(receipt.play.bundle.sha256, h.store.bundles.at(-1).sha256);
  for (const name of ['App.apk', 'hub-receipt-android.json']) assert.equal(h.releaseDigest(name), `sha256:${digestOf(readFileSync(join(from.lane, name))).sha256}`, name);
  assert.deepEqual(Object.values(h.store.tracks).map(track => track.releases[0].versionCodes), [[String(code)], [String(code)]]);
}

test('a green required-track deploy uploads once, confirms both tracks and publishes the exact bundle', async t => {
  const h = await host(t);
  const one = await h.attempt();
  assert.equal(one.error, null);
  assert.deepEqual(one.ran, ['android', 'play', 'play-recovery', 'release-recovery', 'release'], 'the Release carries the bundle, so no separate copy is kept');
  assert.equal(one.receipt('android-play').play.availability, 'confirmed_published');
  assertReleased(h, one);
});

test('a build that failed before Play leaves nothing to recover: the rerun builds and uploads once', async t => {
  const h = await host(t);
  await writeFile(join(h.root, 'export-fails'), '');
  const one = await h.attempt();
  assert.match(one.error.message, /android\.export/);
  assert.deepEqual(one.ran, ['android']);
  await rm(join(h.root, 'export-fails'));
  const two = await h.attempt();
  assert.equal(two.error, null);
  assert.equal(two.receipt('android-play').play.state, undefined, 'an upload of its own, not a reconciliation');
  assertReleased(h, two);
});

test('Google still reviewing: the job fails, and the rerun confirms both tracks without a build or an upload', async t => {
  const h = await host(t);
  h.store.lifecycle.alpha = inReview;
  const one = await h.attempt();
  assert.match(one.error.message, /alpha: completed \/ RELEASE_LIFECYCLE_STATE_IN_REVIEW.*rerun with --failed/);
  assert.deepEqual(one.ran, ['android', 'play', `play-bundle:${bundleName}`], 'the failed upload keeps its bundle beside the intent');
  assert.deepEqual(h.retained(), ['play-bundle', 'play-intent-1']);
  assert.equal(h.releaseState(), null);
  h.store.lifecycle.alpha = published;
  const two = await h.attempt();
  assert.equal(two.error, null);
  assert.deepEqual(h.builds(), [1, 1], 'nothing is built again');
  const { play: receipt } = two.receipt('android-play');
  assert.deepEqual([receipt.state, receipt.uploaded, receipt.prior_attempt], ['reconciled', false, 1]);
  assertReleased(h, two);
  assert.match(h.releaseState().body, /Play's sha256 matched on readback/);
});

test('a third attempt still reconciles after two reruns met the review', async t => {
  const h = await host(t);
  h.store.lifecycle.alpha = inReview;
  assert.match((await h.attempt()).error.message, /rerun with --failed/);
  assert.match((await h.attempt()).error.message, /rerun with --failed/);
  h.store.lifecycle.alpha = published;
  const three = await h.attempt();
  assert.equal(three.error, null);
  assert.deepEqual(h.builds(), [1, 1]);
  assert.equal(three.receipt('android-play').play.prior_attempt, 1);
  assertReleased(h, three);
});

for (const reviewed of [false, true]) for (const failUpload of ['hub-receipt-android.json', bundleName]) {
  test(`a Release that stopped at ${failUpload} is finished with the same assets (${reviewed ? 'after a reconciled rerun' : 'after the first upload'})`, async t => {
    const h = await host(t);
    if (reviewed) {
      h.store.lifecycle.internal = inReview;
      assert.match((await h.attempt()).error.message, /rerun with --failed/);
      h.store.lifecycle.internal = published;
    }
    const half = await h.attempt({ failUpload });
    assert.match(half.error.message, /HUB_RELEASE_UPLOAD_FAILED/);
    const kept = h.releaseState().assets;
    assert.ok(kept.length > 0 && kept.length < 4, 'the Release is half published');
    // Two more reruns: the first is refused again, the second goes through. Neither has a reason to ask Play anything.
    const again = await h.attempt({ failUpload });
    assert.match(again.error.message, /HUB_RELEASE_UPLOAD_FAILED/);
    const last = await h.attempt();
    assert.equal(last.error, null);
    assert.deepEqual([again.playCalls, last.playCalls], [0, 0], 'a confirmed upload is not asked about again');
    assert.deepEqual(h.releaseState().assets.slice(0, kept.length), kept, 'published assets are left as they are');
    assert.deepEqual(h.builds(), [1, 1]);
    assertReleased(h, half);
  });
}

test('Release-only recovery finishes a half-published Release from the receipt a reconciled rerun produced', async t => {
  const h = await host(t);
  h.store.lifecycle.alpha = inReview;
  await h.attempt();
  h.store.lifecycle.alpha = published;
  const two = await h.attempt({ failUpload: bundleName });
  assert.match(two.error.message, /HUB_RELEASE_UPLOAD_FAILED/);

  const sha = { hub: 'c'.repeat(40), workflow: 'd'.repeat(40) }, objects = new Map();
  const store = { async create(key, bytes) { objects.set(key, Buffer.from(bytes)); }, async read(key) { return objects.get(key); } };
  const identity = { repo, run, dispatch_sha: dispatch, build_sha: build, hub_ref: h.plan.hub_ref, hub_sha: sha.hub, policy_sha256: policyInfo.sha256, version };
  const plan = await publishReceipts({ identity: { ...identity, attempt: 1, handoff: 'plan-out', lane: 'plan' }, files: [join(two.out, 'receipts/plan/hub-receipt-plan.json')], store });
  const lane = await publishReceipts({ identity: { ...identity, attempt: 2, handoff: 'android-out', lane: 'android' }, files: ['android', 'android-play', 'android-release'].map(name => join(two.lane, `hub-receipt-${name}.json`)), store });
  const job = (name, id, run_attempt, conclusion, ticket) => ({ id, name: `deploy / ${name}`, run_id: Number(run), run_attempt, head_sha: dispatch, status: 'completed', conclusion, started_at: '2026-12-31T01:00:00Z', completed_at: '2026-12-31T01:04:00Z', steps: markerChunks(ticket).map(marker => ({ name: marker, status: 'completed', conclusion: 'success' })) });
  const jobs = [job('plan', 1, 1, 'success', plan), job('android', 2, 2, 'failure', lane)];
  const info = { id: Number(run), repository: { full_name: repo }, head_repository: { full_name: repo }, path: '.github/workflows/deploy.yml', event: 'workflow_dispatch', head_branch: 'main', status: 'completed', run_attempt: 2, head_sha: dispatch, referenced_workflows: [{ path: 'delorenj/mobile-deploy-hub/.github/workflows/mobile-deploy.yml@v1', sha: sha.workflow }] };
  const files = {
    'mobile-deploy.yml': `jobs:\n  deploy:\n    steps:\n      - uses: delorenj/mobile-deploy-hub/actions/hub@${h.plan.hub_ref}\n      - name: \${{ steps.hub.outputs.evidence_01 }}\n`,
    'deploy.yml': await readFile(new URL('../../templates/deploy.yml', import.meta.url), 'utf8'),
    'policy.json': await readFile(new URL('./policy.json', import.meta.url), 'utf8'),
    'mobile-deploy.json': JSON.stringify(h.manifest),
  };
  const gh = ([, endpoint]) => {
    const file = /\/contents\/([^?]+)/.exec(endpoint)?.[1];
    if (file) return JSON.stringify({ encoding: 'base64', content: Buffer.from(files[basename(file)]).toString('base64') });
    if (endpoint.includes('/jobs?')) return JSON.stringify({ total_count: jobs.length, jobs });
    if (endpoint.includes('/commits/')) return JSON.stringify({ sha: sha.hub });
    if (endpoint === `repos/${repo}`) return JSON.stringify({ private: true });
    return JSON.stringify(endpoint.endsWith('/attempts/1') ? { ...info, run_attempt: 1 } : info);
  };
  let handed = null;
  const options = { gh, store, root: h.root, hostEvidenceRoot: h.evidence, readNotes: async (_, key) => h.objects.get(key), log() {}, reconcile: async request => {
    handed = { body: request.notes, digests: Object.fromEntries(await Promise.all(request.assets.map(async file => [basename(file), `sha256:${digestOf(await readFile(file)).sha256}`]))) };
    return { missing: [] };
  } };
  await recover({ repo, runId: run }, options);
  assert.equal(handed.body, h.releaseState().body, 'the same Release text as the job wrote');
  assert.deepEqual(Object.keys(handed.digests), ['App.apk', 'hub-receipt-android.json', bundleName, `${bundleName}.sha256`]);
  assert.equal(handed.digests[bundleName], `sha256:${h.store.bundles.at(-1).sha256}`);
  for (const asset of h.releaseState().assets) assert.equal(handed.digests[asset.name], asset.digest, asset.name);

  // Without the intent the reconciled receipt proves nothing about whose bundle it is.
  handed = null;
  await rm(join(h.evidence, repo, run, 'play-recovery-2/play-intent.json'));
  await assert.rejects(recover({ repo, runId: run }, options), /missing or invalid reconciled intent/);
  assert.equal(handed, null);
});

test('the dry-run probe reads a required-track listing as the upload will', async () => {
  const probe = (answers, requiredTracks) => probeAccess({ pkg: pins.store_package, token: 'fake', requiredTracks, log() {}, fetchImpl: async (url, { method }) => {
    const path = new URL(url).pathname;
    return new Response(method === 'DELETE' ? null : JSON.stringify(path.endsWith('/bundles') ? answers.bundles : path.endsWith('/apks') ? answers.apks : { id: 'E1' }), { status: method === 'DELETE' ? 204 : 200 });
  } });
  const bundles = { bundles: [{ versionCode: 41 }] }, tracks = ['internal', 'alpha'];
  for (const apks of [{}, { apks: [] }, { apks: [{ versionCode: 7 }] }]) assert.equal((await probe({ bundles, apks }, tracks)).max, 41, JSON.stringify(apks));
  const unreadable = [
    ...[null, [], 'none', { apks: null }, { apks: {} }, { apks: [{}] }, { apks: [{ versionCode: 41 }] }].map(apks => ({ bundles, apks })),
    ...[{}, null, { bundles: null }, { bundles: [{ versionCode: 'x' }] }].map(answer => ({ bundles: answer, apks: {} })),
  ];
  for (const answers of unreadable) await assert.rejects(probe(answers, tracks), /HUB_PLAY_ACCESS_REFUSED.*Play artifact.*Nothing was bumped/, JSON.stringify(answers));
  assert.equal((await probe({ bundles: {}, apks: {} }, null)).max, 0, 'an app with no required tracks is probed as before');
});
