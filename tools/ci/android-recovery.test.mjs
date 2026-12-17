import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile, cp, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermetic, makeBundle } from './test-fixtures.mjs';
import { digestOf } from './lib/play.mjs';
import { recoverPlay, stageRecoveredPlay } from './lib/play-recovery.mjs';
import { reconcileRelease, uploadTimeout, RELEASE_RESERVE_MS } from './lib/github-release.mjs';
hermetic();

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mobi89-'));
  const config = { out: root, dryRun: false, play: true, version: '0.3.0', androidCode: '4', track: 'internal' };
  const env = { GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2', GITHUB_REPOSITORY: 'owner/app', GITHUB_SHA: 'abc' };
  const manifest = { project: { slug: 'example' } }, target = { package: 'io.example.app' };
  const name = 'example-0.3.0-4.aab', bytes = makeBundle({ package: target.package, versionCode: 4 }), digest = digestOf(bytes);
  const receipt = { lane: 'android-play', outcome: 'success', dry_run: false, repo: env.GITHUB_REPOSITORY, run_id: '42', run_attempt: '1', dispatch_sha: 'abc', version: config.version, android_code: '4', play: { package: target.package, track: 'internal', versionCode: 4, edit: 'edit', bundle: { name, bytes: digest.bytes, sha256: digest.sha256, play_sha256: digest.sha256 } } };
  const dir = join(root, 'recovery-42-2/play-recovery-1'); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), bytes); await writeFile(join(dir, `${name}.sha256`), `${digest.sha256}  ${name}\n`);
  const save = () => writeFile(join(dir, 'hub-receipt-android-play.json'), JSON.stringify(receipt)); await save();
  return { root, config, env, manifest, target, receipt, name, bytes, dir, save, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('recovery joins prior commit to exact bytes; conflicting evidence fails closed', async () => {
  const f = await fixture();
  try {
    const args = { config: f.config, env: f.env, manifest: f.manifest, target: f.target };
    const recovered = await recoverPlay(args); await mkdir(join(f.root, 'android')); await stageRecoveredPlay(recovered, join(f.root, 'android'), 'App.aab');
    assert.deepEqual(await readFile(join(f.root, 'android/App.aab')), f.bytes);
    for (const [field, value] of [['run_id', '99'], ['run_attempt', '2'], ['outcome', 'failure'], ['repo', 'other/app'], ['dispatch_sha', 'different'], ['version', '0.3.1'], ['android_code', '5']]) {
      const old = f.receipt[field]; f.receipt[field] = value; await f.save(); await assert.rejects(recoverPlay(args), /HUB_PLAY_RECOVERY_REFUSED/); f.receipt[field] = old;
    }
    for (const [field, value] of [['package', 'other.app'], ['track', 'beta'], ['versionCode', 5], ['edit', '']]) {
      const old = f.receipt.play[field]; f.receipt.play[field] = value; await f.save(); await assert.rejects(recoverPlay(args), /HUB_PLAY_RECOVERY_REFUSED/); f.receipt.play[field] = old;
    }
    await f.save();
    await rm(join(f.dir, f.name)); await assert.rejects(recoverPlay(args), /bundle or digest is missing/);
    await writeFile(join(f.dir, f.name), 'other'); await assert.rejects(recoverPlay(args), /digest or size mismatch/);
  } finally { await f.cleanup(); }
});

test('multiple attempts select latest consistent proof, historical layout joins, missing evidence refuses', async () => {
  const f = await fixture();
  try {
    const args = { config: f.config, env: { ...f.env, GITHUB_RUN_ATTEMPT: '3' }, manifest: f.manifest, target: f.target };
    await cp(join(f.root, 'recovery-42-2'), join(f.root, 'recovery-42-3'), { recursive: true });
    const first = join(f.root, 'recovery-42-3/play-recovery-1');
    const second = join(f.root, 'recovery-42-3/play-recovery-2');
    await cp(first, second, { recursive: true });
    await writeFile(join(second, 'hub-receipt-android-play.json'), JSON.stringify({ ...f.receipt, run_attempt: '2' }));
    assert.equal((await recoverPlay(args)).attempt, 2);
    await rm(second, { recursive: true });
    await cp(first, join(f.root, 'recovery-42-3/android-out'), { recursive: true });
    await cp(first, join(f.root, 'recovery-42-3/play-bundle'), { recursive: true });
    await rm(first, { recursive: true });
    assert.equal((await recoverPlay(args)).attempt, 1);
    await rm(join(f.root, 'recovery-42-3/play-bundle', f.name));
    await assert.rejects(recoverPlay(args), /bundle or digest is missing/);
    await rm(join(f.root, 'recovery-42-3'), { recursive: true });
    assert.equal(await recoverPlay(args), null);
  } finally { await f.cleanup(); }
});

const ref = args => args[0] === 'api' && args[1].includes('/git/ref/tags/');
const refReply = { status: 0, stdout: JSON.stringify({ object: { type: 'commit', sha: 'a'.repeat(40) } }) };
const releaseState = (title, assets = []) => ({ tag_name: 'v1', name: title, body: '', draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z', assets });

test('Release reconciles uncertain create and upload and refuses conflicting bytes', async () => {
  const f = await fixture();
  try {
    const path = join(f.root, 'asset'); await writeFile(path, 'one'); const digest = `sha256:${digestOf(Buffer.from('one')).sha256}`;
    let exists = false, asset = false, writes = 0;
    const invoke = args => {
      if (ref(args)) return refReply;
      if (args[0] === 'api') return exists ? { status: 0, stdout: JSON.stringify(releaseState('x', asset ? [{ name: 'asset', digest }] : [])) } : { status: 1, stderr: 'HTTP 404' };
      writes++; if (args[1] === 'create') exists = true; else asset = true;
      return { status: 1, stderr: 'HTTP 502' };
    };
    await reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [path], invoke, sleep: async () => {} });
    assert.equal(writes, 2);
    await writeFile(path, 'different');
    await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [path], invoke, sleep: async () => {} }), /HUB_RELEASE_ASSET_CONFLICT/);
    assert.equal(writes, 2);
  } finally { await f.cleanup(); }
});

// MOBI-115: GIB v0.0.232's create named --target <release commit> after main had changed a workflow file, and GitHub
// answered a job token 403 "Resource not accessible by integration" (X-Accepted-Github-Permissions: contents=write;
// contents=write,workflows=write). Only that refusal falls back to naming the verified existing tag alone.
const integration403 = { status: 1, stderr: 'HTTP 403: Resource not accessible by integration (https://api.github.com/repos/o/r/releases)' };
test('a workflows-permission 403 on a --target create falls back to the verified tag alone', async () => {
  const f = await fixture();
  try {
    const path = join(f.root, 'asset'); await writeFile(path, 'one'); const digest = `sha256:${digestOf(Buffer.from('one')).sha256}`;
    let exists = false, asset = false;
    const calls = [];
    const invoke = args => {
      calls.push(ref(args) ? 'verify' : args[0] === 'api' ? 'view' : args[1] === 'create' ? (args.includes('--target') ? 'create-target' : 'create-tag') : 'upload');
      if (ref(args)) return refReply;
      if (args[0] === 'api') return exists ? { status: 0, stdout: JSON.stringify(releaseState('x', asset ? [{ name: 'asset', digest }] : [])) } : { status: 1, stderr: 'HTTP 404' };
      if (args[1] === 'create') {
        assert.ok(args.includes('--verify-tag'));
        if (args.includes('--target')) { assert.equal(args[args.indexOf('--target') + 1], 'a'.repeat(40)); return integration403; }
        exists = true; return { status: 0, stdout: '' };
      }
      asset = true; return { status: 0, stdout: '' };
    };
    await reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [path], invoke, sleep: async () => {} });
    assert.deepEqual(calls.slice(0, 7), ['verify', 'view', 'create-target', 'view', 'verify', 'create-tag', 'view']);
    assert.equal(calls[7], 'verify', 'the tag is checked again before any asset rides the tag-only Release');
    assert.equal(calls.filter(c => c.startsWith('create')).length, 2);
    // Any other 403 is still final after one write.
    let writes = 0;
    const plain = args => { if (ref(args)) return refReply; if (args[0] === 'api') return { status: 1, stderr: 'HTTP 404' }; writes++; return { status: 1, stderr: 'HTTP 403: Forbidden' }; };
    await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [path], invoke: plain, sleep: async () => {} }), /HUB_RELEASE_CREATE_FAILED[\s\S]*Forbidden/);
    assert.equal(writes, 1);
  } finally { await f.cleanup(); }
});

test('a tag that moves under a tag-only create is refused before any asset is uploaded', async () => {
  const f = await fixture();
  try {
    const path = join(f.root, 'asset'); await writeFile(path, 'one');
    let exists = false, uploads = 0, moved = false;
    const invoke = args => {
      if (ref(args)) return { status: 0, stdout: JSON.stringify({ object: { type: 'commit', sha: (moved ? 'b' : 'a').repeat(40) } }) };
      if (args[0] === 'api') return exists ? { status: 0, stdout: JSON.stringify(releaseState('x')) } : { status: 1, stderr: 'HTTP 404' };
      if (args[1] === 'create') { if (args.includes('--target')) return integration403; exists = true; moved = true; return { status: 0, stdout: '' }; }
      uploads++; return { status: 0, stdout: '' };
    };
    await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [path], invoke, sleep: async () => {} }), /HUB_RELEASE_REFUSED v1: tag commit differs from plan/);
    assert.equal(uploads, 0);
  } finally { await f.cleanup(); }
});

test('write retries are bounded for 5xx; nontransient and uncertain failures reconcile without duplicate writes', async () => {
  const f = await fixture();
  try {
    const assetPath = join(f.root, 'asset'); await writeFile(assetPath, 'bytes');
    const digest = `sha256:${digestOf(Buffer.from('bytes')).sha256}`;
    for (const phase of ['create', 'upload']) {
      for (const status of [503, 403]) {
        let exists = phase === 'upload', writes = 0, sleeps = [];
        const invoke = args => {
          if (ref(args)) return refReply;
          if (args[0] === 'api') return exists ? { status: 0, stdout: JSON.stringify(releaseState('')) } : { status: 1, stderr: 'HTTP 404' };
          writes++;
          return { status: 1, stderr: `HTTP ${status}` };
        };
        await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: '', notes: '', assets: [assetPath], invoke, sleep: async ms => sleeps.push(ms) }), status === 503 ? /retry exhausted/ : /HTTP 403/);
        assert.equal(writes, status === 503 ? 4 : 1, `${phase} ${status}`);
        assert.deepEqual(sleeps, status === 503 ? [500, 1000, 2000] : []);
      }
    }
    let exists = false, stored = false, writes = 0;
    const invoke = args => {
      if (ref(args)) return refReply;
      if (args[0] === 'api') return exists ? { status: 0, stdout: JSON.stringify(releaseState('', stored ? [{ name: 'asset', digest }] : [])) } : { status: 1, stderr: 'HTTP 404' };
      writes++;
      if (args[1] === 'create') exists = true; else stored = true;
      return { status: null, error: new Error('ETIMEDOUT') };
    };
    await reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: '', notes: '', assets: [assetPath], invoke, sleep: async () => {} });
    assert.equal(writes, 2, 'timed-out writes reconciled, never replayed');
  } finally { await f.cleanup(); }
});

test('Release upload timeout scales with asset size while reads remain short', async () => {
  const f = await fixture();
  try {
    const file = join(f.root, 'App.apk');
    await writeFile(file, '');
    await truncate(file, 296_993_150);
    const calls = [];
    const invoke = (args, options) => {
      calls.push({ args, ...options });
      if (ref(args)) return refReply;
      if (args[0] === 'api') return { status: 0, stdout: JSON.stringify(releaseState('x')) };
      return { status: 1, stderr: 'HTTP 403' };
    };
    const small = join(f.root, 'small.apk');
    await writeFile(small, 'small');
    await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [small], invoke, jobEnd: null, sleep: async () => {} }), /HUB_RELEASE_UPLOAD_FAILED/);
    await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [file], invoke, jobEnd: null, sleep: async () => {} }), /HUB_RELEASE_UPLOAD_FAILED/);
    const uploads = calls.filter(call => call.args[0] === 'release' && call.args[1] === 'upload');
    assert.deepEqual(uploads.map(call => call.args[3]), [small, file]);
    assert.deepEqual(uploads.map(call => call.timeout), [600_001, 896_994]);
    const reads = calls.filter(call => call.args[0] === 'api');
    assert.ok(reads.length >= 4);
    assert.ok(reads.every(call => call.timeout === 60_000));
  } finally { await f.cleanup(); }
});

test('a Release upload stops while the job can still read back, and refuses when the job is nearly out of time', async () => {
  const f = await fixture();
  try {
    const file = join(f.root, 'App.apk');
    await writeFile(file, '');
    await truncate(file, 296_993_150);
    const run = async left => {
      const calls = [];
      const invoke = (args, options) => {
        calls.push({ args, ...options });
        if (ref(args)) return refReply;
        if (args[0] === 'api') return { status: 0, stdout: JSON.stringify(releaseState('x')) };
        return { status: 1, stderr: 'HTTP 403' };
      };
      const error = await reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [file], invoke, now: () => 1_000_000, jobEnd: 1_000_000 + left, sleep: async () => {} }).catch(e => e);
      return { error, uploads: calls.filter(call => call.args[0] === 'release') };
    };
    // Ten minutes left: the attempt gets what remains after the readback reserve, not its own 15 minutes.
    const roomy = await run(10 * 60_000);
    assert.match(String(roomy.error), /HUB_RELEASE_UPLOAD_FAILED/);
    assert.equal(roomy.uploads[0].timeout, 10 * 60_000 - RELEASE_RESERVE_MS);
    // Under a minute beyond the reserve: no upload starts, and the error says a rerun finishes it.
    const late = await run(RELEASE_RESERVE_MS + 30_000);
    assert.equal(late.uploads.length, 0);
    assert.match(String(late.error), /too little to upload and read back/);
    assert.equal(uploadTimeout(296_993_150), 896_994);
  } finally { await f.cleanup(); }
});

test('Release read timeouts remain bounded failures', async () => {
  for (const phase of ['tag', 'release']) {
    const calls = [];
    const invoke = (args, options) => {
      calls.push({ args, ...options });
      if (phase === 'release' && ref(args)) return refReply;
      return { status: null, error: Object.assign(new Error('spawnSync gh timed out'), { code: 'ETIMEDOUT' }) };
    };
    await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [], invoke, sleep: async () => {} }), phase === 'tag' ? /HUB_RELEASE_VERIFY_FAILED.*retry exhausted/ : /HUB_RELEASE_VIEW_FAILED.*retry exhausted/);
    const timedOut = calls.filter(call => phase === 'tag' || !ref(call.args));
    assert.equal(timedOut.length, 4);
    assert.ok(calls.every(call => call.args[0] === 'api' && call.timeout === 60_000));
  }
});

test('Release post-upload reads and final tag verification preserve the failure-receipt reserve', async () => {
  const f = await fixture();
  try {
    const file = join(f.root, 'App.apk'); await writeFile(file, 'planned APK');
    const digest = `sha256:${digestOf(Buffer.from('planned APK')).sha256}`;
    for (const phase of ['readback', 'tag']) {
      let clock = 1_000_000, uploads = 0, refs = 0, views = 0;
      const end = clock + 10 * 60_000, calls = [], sleeps = [];
      const invoke = (args, { timeout }) => {
        calls.push({ args, timeout, at: clock });
        if (args[0] === 'release') {
          uploads++; clock += timeout;
          return { status: null, error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) };
        }
        if (ref(args)) {
          refs++;
          if (phase === 'tag' && refs > 1) { clock += timeout; return { status: null, error: { code: 'ETIMEDOUT' } }; }
          return refReply;
        }
        views++;
        if (phase === 'readback' && views > 1) { clock += timeout; return { status: null, error: { code: 'ETIMEDOUT' } }; }
        return { status: 0, stdout: JSON.stringify(releaseState('x', uploads ? [{ name: 'App.apk', digest }] : [])) };
      };
      await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [file], invoke, now: () => clock, jobEnd: end, sleep: async ms => { sleeps.push(ms); clock += ms; } }), phase === 'readback' ? /HUB_RELEASE_VIEW_FAILED/ : /HUB_RELEASE_VERIFY_FAILED/);
      assert.equal(uploads, 1);
      assert.equal(calls.find(call => call.args[1] === 'upload').timeout, 10 * 60_000 - RELEASE_RESERVE_MS);
      assert.ok(clock <= end - 60_000, `${phase}: must leave a minute for receipts`);
      assert.ok(calls.filter(call => call.args[0] === 'api').every(call => call.timeout <= 60_000));
      assert.ok(calls.some(call => call.args[0] === 'api' && call.timeout < 60_000), `${phase}: final read uses remaining budget`);
      assert.deepEqual(sleeps, [500, 1000]);
    }
  } finally { await f.cleanup(); }
});

test('Release succeeds after an ambiguous upload within the shared deadline', async () => {
  const f = await fixture();
  try {
    const file = join(f.root, 'App.apk'); await writeFile(file, 'planned APK');
    const digest = `sha256:${digestOf(Buffer.from('planned APK')).sha256}`;
    let clock = 1_000_000, uploads = 0, refs = 0;
    const end = clock + 10 * 60_000;
    const invoke = (args, { timeout }) => {
      if (ref(args)) { refs++; assert.equal(timeout, 60_000); return refReply; }
      if (args[0] === 'api') return { status: 0, stdout: JSON.stringify(releaseState('x', uploads ? [{ name: 'App.apk', digest }] : [])) };
      uploads++; clock += timeout;
      return { status: null, error: { code: 'ETIMEDOUT' } };
    };
    assert.deepEqual(await reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [file], invoke, now: () => clock, jobEnd: end }), { updated: true });
    assert.equal(uploads, 1); assert.equal(refs, 2);
    assert.equal(end - clock, RELEASE_RESERVE_MS);
  } finally { await f.cleanup(); }
});

test('timed-out Release uploads reconcile landed bytes and retry only after absence is confirmed', async () => {
  const f = await fixture();
  try {
    const file = join(f.root, 'App.apk'); await writeFile(file, 'planned APK');
    const digest = `sha256:${digestOf(Buffer.from('planned APK')).sha256}`;
    for (const mode of ['landed', 'not-landed', 'conflict', 'unverifiable']) {
      let uploads = 0, views = 0;
      const invoke = args => {
        if (ref(args)) return refReply;
        if (args[0] === 'api') {
          views++;
          if (mode === 'unverifiable' && views > 1) return { status: 1, stderr: 'HTTP 403' };
          const assets = uploads && mode === 'landed' ? [{ name: 'App.apk', digest }]
            : uploads && mode === 'conflict' ? [{ name: 'App.apk', digest: `sha256:${'f'.repeat(64)}` }] : [];
          return { status: 0, stdout: JSON.stringify(releaseState('x', assets)) };
        }
        uploads++;
        return { status: null, error: Object.assign(new Error('spawnSync gh timed out'), { code: 'ETIMEDOUT' }) };
      };
      const run = reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [file], invoke, sleep: async () => {} });
      if (mode === 'landed') await run;
      else await assert.rejects(run, mode === 'not-landed' ? /HUB_RELEASE_UPLOAD_FAILED.*retry exhausted/ : mode === 'conflict' ? /HUB_RELEASE_ASSET_CONFLICT/ : /HUB_RELEASE_VIEW_FAILED/);
      assert.equal(uploads, mode === 'not-landed' ? 4 : 1, mode);
    }
  } finally { await f.cleanup(); }
});

test('Release rejects incompatible publication metadata and tag targets before writes; peels annotated tags', async () => {
  const sha = 'a'.repeat(40), annotation = 'b'.repeat(40), f = await fixture();
  try {
    const path = join(f.root, 'asset'); await writeFile(path, 'bytes');
    const base = releaseState('title'); base.body = 'canonical';
    for (const [change, badSha] of [[{ draft: true }, false], [{ prerelease: true }, false], [{ published_at: null }, false], [{ name: 'old' }, false], [{ body: 'old' }, false], [{}, true]]) {
      let writes = 0;
      const invoke = args => {
        if (ref(args)) return { status: 0, stdout: JSON.stringify({ object: { type: 'commit', sha: badSha ? 'c'.repeat(40) : sha } }) };
        if (args[0] === 'api') return { status: 0, stdout: JSON.stringify({ ...base, ...change }) };
        writes++; return { status: 0 };
      };
      await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha, title: 'title', notes: 'canonical', assets: [path], invoke, sleep: async () => {} }), /HUB_RELEASE_REFUSED/);
      assert.equal(writes, 0);
    }
    let peeled = 0;
    const invoke = args => {
      if (ref(args)) return { status: 0, stdout: JSON.stringify({ object: { type: 'tag', sha: annotation } }) };
      if (args[1]?.includes('/git/tags/')) { peeled++; return { status: 0, stdout: JSON.stringify({ object: { type: 'commit', sha } }) }; }
      return { status: 0, stdout: JSON.stringify(base) };
    };
    await reconcileRelease({ tag: 'v1', repo: 'o/r', sha, title: 'title', notes: 'canonical', assets: [], invoke });
    assert.equal(peeled, 2);
    const cyclic = args => ({ status: 0, stdout: JSON.stringify({ object: { type: 'tag', sha: annotation } }) });
    await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha, title: 'title', notes: 'canonical', assets: [], invoke: cyclic }), /depth exceeded/);
  } finally { await f.cleanup(); }
});

test('Release retries bounded 5xx and does not retry 403', async () => {
  const f = await fixture();
  try {
    for (const [status, count] of [[503, 4], [403, 1]]) {
      let calls = 0;
      const invoke = args => { if (ref(args)) return refReply; calls++; return { status: 1, stderr: `HTTP ${status}` }; };
      await assert.rejects(reconcileRelease({ tag: 'v1', repo: 'o/r', sha: 'a'.repeat(40), title: 'x', notes: '', assets: [], invoke, sleep: async () => {} }), /HUB_RELEASE_VIEW_FAILED/);
      assert.equal(calls, count);
    }
  } finally { await f.cleanup(); }
});
