import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { recover } from './recover-release.mjs';
import { reconcileRelease } from './ci/lib/github-release.mjs';
import { loadPolicy } from './ci/lib/policy.mjs';
import { hermetic } from './ci/test-fixtures.mjs';
hermetic();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('Release-only front door joins real-shaped evidence, refuses contradictions and invokes reconciliation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'release-only-test-'));
  try {
    const policyInfo = loadPolicy(), policy = policyInfo.policy, repo = 'delorenj/green-in-between', app = policy.apps[repo];
    const source = await readFile(new URL('./ci/policy.json', import.meta.url), 'utf8');
    const caller = await readFile(new URL('../templates/deploy.yml', import.meta.url), 'utf8');
    const dispatch = 'a'.repeat(40), build = 'b'.repeat(40), apk = Buffer.from('apk'), bundle = Buffer.from('bundle');
    const manifest = { schema: 2, project: { slug: app.slug, name: 'App' }, version: { read: 'read', bump: 'bump' }, android: { package: app.android.package, export: 'export', artifact: 'out/app.apk', signer_sha256: app.android.signer_sha256, bundle: 'bundle', bundle_artifact: 'out/app.aab' } };
    const common = { schema: 1, repo, run_id: '42', run_attempt: '1', dry_run: false, dispatch_sha: dispatch, sha: build, version: '0.0.232', android_code: '232', hub_ref: 'v1.2.101', policy: policyInfo.sha256, outcome: 'success' };
    const notes = { schema: 1, version: common.version, commit: build, previous_version: null, previous_commit: null, provenance: 'first', status: 'missing', entries: [] };
    const plan = { ...common, lane: 'plan', ref: 'refs/heads/main', bump: { committed: true, tag: 'v0.0.232', to: common.version }, release_notes: notes };
    const android = { ...common, lane: 'android', signer: app.android.signer_sha256, artifacts: [{ name: 'app.apk', sha256: hash(apk) }, { name: 'app.aab', sha256: hash(bundle) }] };
    const bundleName = `${app.slug}-${common.version}-232.aab`;
    const play = { ...common, lane: 'android-play', play: { package: app.android.store_package, track: 'internal', versionCode: 232, edit: '123', retained: { via: 'release' }, bundle: { name: bundleName, sha256: hash(bundle), play_sha256: hash(bundle), bytes: bundle.length } } };
    const dirs = {};
    for (const name of ['plan-out', 'release-recovery-1', 'play-recovery-1']) { dirs[name] = join(root, name); await mkdir(dirs[name]); }
    const put = (dir, name, content) => writeFile(join(dirs[dir], name), typeof content === 'object' && !Buffer.isBuffer(content) ? JSON.stringify(content) : content);
    await put('plan-out', 'hub-receipt-plan.json', plan);
    for (const dir of ['release-recovery-1', 'play-recovery-1']) { await put(dir, 'hub-receipt-android.json', android); await put(dir, 'hub-receipt-android-play.json', play); await put(dir, 'app.apk', apk); }
    await put('play-recovery-1', bundleName, bundle); await put('play-recovery-1', `${bundleName}.sha256`, `${hash(bundle)}  ${bundleName}\n`);
    const artifacts = Object.keys(dirs).map((name, index) => ({ id: index + 1, name, expired: false, workflow_run: { id: 42, head_sha: dispatch, repository_id: 3, head_repository_id: 3 } }));
    const gh = args => {
      if (args[0] === 'run') { const name = args[args.indexOf('--name') + 1], dir = args[args.indexOf('--dir') + 1]; cpSync(dirs[name], dir, { recursive: true }); return ''; }
      const endpoint = args[1];
      const base = `repos/${repo}`;
      let value;
      if (endpoint === `${base}/actions/runs/42`) value = { id: 42, repository: { full_name: repo, id: 3 }, head_repository: { full_name: repo }, path: policy.callers.workflow, event: 'workflow_dispatch', head_branch: 'main', status: 'completed', run_attempt: 2, head_sha: dispatch };
      else if (endpoint === base) value = { private: true };
      else if (endpoint.includes('/actions/runs/42/artifacts')) value = { total_count: artifacts.length, artifacts };
      else if (endpoint.includes('/contents/')) { const text = endpoint.includes('mobile-deploy-hub/contents') ? source : endpoint.includes('deploy.yml') ? caller : JSON.stringify(manifest); value = { encoding: 'base64', content: Buffer.from(text).toString('base64') }; }
      else throw Error(`unexpected ${endpoint}`);
      return JSON.stringify(value);
    };
    let calls = 0;
    const reconcile = async options => { calls++; assert.equal(options.dryRun, true); assert.equal(options.strictAssets, true); assert.equal(options.stopOnUnknownCreate, true); assert.equal(options.stopOnUnknownUpload, true); assert.deepEqual(options.assets.map(p => basename(p)), ['app.apk', 'hub-receipt-android.json', bundleName, `${bundleName}.sha256`]); return { missing: ['app.apk'] }; };
    const opts = { gh, reconcile, root, readNotes: async () => JSON.stringify(notes), log: () => {} };
    const result = await recover({ repo, runId: '42' }, opts); assert.equal(result.tag, 'v0.0.232'); assert.equal(calls, 1);
    const index = artifacts.findIndex(a => a.name === 'plan-out');
    const [savedPlanArtifact] = artifacts.splice(index, 1);
    await assert.rejects(recover({ repo, runId: '42' }, opts), /original producer job output with its authenticated identity and digest/);
    assert.equal(calls, 1, 'missing authenticated provenance must not reconcile');
    artifacts.splice(index, 0, savedPlanArtifact);
    const baselineAndroid = { ...android };
    for (const [field, value] of [['sha', 'c'.repeat(40)], ['repo', 'wrong/repo'], ['run_id', '99'], ['version', '0.0.233'], ['android_code', '233'], ['policy', 'f'.repeat(64)], ['dispatch_sha', 'f'.repeat(40)]]) {
      await put('release-recovery-1', 'hub-receipt-android.json', { ...baselineAndroid, [field]: value });
      await assert.rejects(recover({ repo, runId: '42' }, opts), /Android receipt mismatch/); assert.equal(calls, 1);
    }
    await put('release-recovery-1', 'hub-receipt-android.json', baselineAndroid);
    await put('release-recovery-1', 'app.apk', 'tampered');
    await assert.rejects(recover({ repo, runId: '42' }, opts), /APK digest mismatch/);
    await put('release-recovery-1', 'app.apk', apk);
    await put('play-recovery-1', bundleName, 'tampered');
    await assert.rejects(recover({ repo, runId: '42' }, opts), /bundle digest or size mismatch/);
    await put('play-recovery-1', bundleName, bundle);
    let releaseState = null, creates = 0, uploads = 0;
    const invoke = args => {
      if (args[0] === 'api' && args[1].includes('/git/ref/')) return { status: 0, stdout: JSON.stringify({ object: { type: 'commit', sha: build } }) };
      if (args[0] === 'api') return releaseState ? { status: 0, stdout: JSON.stringify(releaseState) } : { status: 1, stderr: 'HTTP 404' };
      if (args[1] === 'create') { creates++; if (args.includes('--target')) return { status: 1, stderr: 'HTTP 403: Resource not accessible by integration' }; releaseState = { tag_name: 'v0.0.232', name: 'Android 0.0.232', body: args[args.indexOf('--notes') + 1], draft: false, prerelease: false, published_at: 'yes', assets: [] }; return { status: 0 }; }
      uploads++; const file = args[3]; releaseState.assets.push({ name: basename(file), digest: `sha256:${hash(readFileSync(file))}` }); return { status: 0 };
    };
    const integrated = { ...opts, fenceRoot: join(root, 'success-fences'), reconcile: options => reconcileRelease({ ...options, invoke, sleep: async () => {} }) };
    await recover({ repo, runId: '42', dryRun: false }, integrated); assert.equal(creates, 2); assert.equal(uploads, 4);
    await recover({ repo, runId: '42', dryRun: false }, integrated); assert.equal(creates, 2); assert.equal(uploads, 4);
    for (const [kind, failure] of [['timeout', { status: null, error: { code: 'ETIMEDOUT' } }], ['server', { status: 1, stderr: 'HTTP 503' }], ['invisible-success', { status: 0 }]]) {
      releaseState.assets = []; let attempts = 0;
      const fenceRoot = join(root, `upload-fence-${kind}`);
      const uncertainInvoke = args => {
        if (args[0] === 'release' && args[1] === 'upload') { attempts++; return failure; }
        return invoke(args);
      };
      const uncertain = { ...opts, fenceRoot, reconcile: options => reconcileRelease({ ...options, invoke: uncertainInvoke, sleep: async () => {} }) };
      await assert.rejects(recover({ repo, runId: '42', dryRun: false }, uncertain), /HUB_RELEASE_UPLOAD_UNKNOWN/);
      assert.equal(attempts, 1);
      const fences = await readdir(fenceRoot); assert.equal(fences.length, 1);
      assert.equal(JSON.parse(await readFile(join(fenceRoot, fences[0]), 'utf8')).tag, 'v0.0.232');
      await assert.rejects(recover({ repo, runId: '42', dryRun: false }, uncertain), /previous or concurrent recovery is fenced/);
      assert.equal(attempts, 1);
    }
    releaseState.assets = []; let observedAttempts = 0;
    const observedInvoke = args => {
      if (args[0] === 'release' && args[1] === 'upload' && observedAttempts++ === 0) {
        const file = args[3]; releaseState.assets.push({ name: basename(file), digest: `sha256:${hash(readFileSync(file))}` });
        return { status: null, error: { code: 'ETIMEDOUT' } };
      }
      return invoke(args);
    };
    const observedRoot = join(root, 'observed-fence');
    await recover({ repo, runId: '42', dryRun: false }, { ...opts, fenceRoot: observedRoot, reconcile: options => reconcileRelease({ ...options, invoke: observedInvoke, sleep: async () => {} }) });
    assert.equal(observedAttempts, 4); assert.deepEqual(await readdir(observedRoot), []);
    await assert.rejects(recover({ repo, runId: '42' }, { ...opts, readNotes: async () => null }), /canonical versioned release notes missing/);
    const fenceRoot = join(root, 'fences');
    const liveOpts = { ...opts, fenceRoot, reconcile: async () => { throw Error('ambiguous create'); } };
    await assert.rejects(recover({ repo, runId: '42', dryRun: false }, liveOpts), /ambiguous create/);
    await assert.rejects(recover({ repo, runId: '42', dryRun: false }, liveOpts), /previous or concurrent recovery is fenced/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

import { cpSync, readFileSync } from 'node:fs';
test('shared reconciler handles fallback, retries and conflicting remote assets in strict mode', async () => {
  const root = await mkdtemp(join(tmpdir(), 'release-only-boundary-'));
  try {
    const file = join(root, 'app.apk'); await writeFile(file, 'one');
    const expected = `sha256:${hash(Buffer.from('one'))}`;
    let state = null, creates = 0, uploads = 0, verifications = 0;
    const invoke = args => {
      if (args[0] === 'api' && args[1].includes('/git/ref/')) { verifications++; return { status: 0, stdout: JSON.stringify({ object: { type: 'commit', sha: 'a'.repeat(40) } }) }; }
      if (args[0] === 'api') return state ? { status: 0, stdout: JSON.stringify(state) } : { status: 1, stderr: 'HTTP 404' };
      if (args[1] === 'create') { creates++; if (args.includes('--target')) return { status: 1, stderr: 'HTTP 403: Resource not accessible by integration' }; state = { tag_name: 'v1', name: 'x', body: '', draft: false, prerelease: false, published_at: 'yes', assets: [] }; return { status: 0 }; }
      uploads++; state.assets.push({ name: 'app.apk', digest: expected }); return { status: 0 };
    };
    const opts = { repo: 'o/r', tag: 'v1', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [file], invoke, sleep: async () => {}, strictAssets: true, stopOnUnknownCreate: true };
    await reconcileRelease(opts); assert.equal(creates, 2); assert.equal(uploads, 1); assert.ok(verifications >= 3);
    await reconcileRelease(opts); assert.equal(uploads, 1);
    state.assets.push({ name: 'foreign', digest: expected });
    await assert.rejects(reconcileRelease(opts), /unexpected asset/); assert.equal(uploads, 1);
    state.assets.pop(); state.assets[0].digest = `sha256:${'f'.repeat(64)}`;
    await assert.rejects(reconcileRelease(opts), /ASSET_CONFLICT/); assert.equal(uploads, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('shared reconciliation dry-run and unknown create behavior', async () => {
  const root = await mkdtemp(join(tmpdir(), 'release-only-reconcile-'));
  try {
    const file = join(root, 'app.apk'); await writeFile(file, 'one'); let writes = 0;
    const invoke = args => { if (args[0] === 'api' && args[1].includes('/git/ref/')) return { status: 0, stdout: JSON.stringify({ object: { type: 'commit', sha: 'a'.repeat(40) } }) }; if (args[0] === 'api') return { status: 1, stderr: 'HTTP 404' }; writes++; return { status: 1, error: { code: 'ETIMEDOUT' } }; };
    const options = { repo: 'o/r', tag: 'v1', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [file], invoke, sleep: async () => {}, strictAssets: true, stopOnUnknownCreate: true };
    const dry = await reconcileRelease({ ...options, dryRun: true }); assert.deepEqual(dry.missing, ['app.apk']); assert.equal(writes, 0);
    await assert.rejects(reconcileRelease(options), /HUB_RELEASE_CREATE_UNKNOWN/); assert.equal(writes, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
