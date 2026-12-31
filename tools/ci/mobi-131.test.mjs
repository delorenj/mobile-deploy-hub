import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { uploadBundle, digestOf } from './lib/play.mjs';
import { recoverPlayIntent } from './lib/play-recovery.mjs';
import { loadPolicy, parsePolicy, requiredPlayTracksOf } from './lib/policy.mjs';

const tracks = ['internal', 'alpha'];
const published = 'RELEASE_LIFECYCLE_STATE_PUBLISHED';
function fake({ badTrack, mode } = {}) {
  const calls = [];
  let edits = 0;
  return { calls, fetchImpl: async (url, opts) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: opts.method, body: opts.body });
    let data = {};
    const track = tracks.find(t => path.endsWith(`/tracks/${t}`) || path.endsWith(`/tracks/${t}/releases`));
    if (opts.method === 'POST' && path.endsWith('/edits')) data = { id: `E${++edits}` };
    else if (path.endsWith('/bundles') && opts.method === 'GET') data = { bundles: [] };
    else if (path.endsWith('/apks')) data = { apks: [] };
    else if (path.includes('/upload/') && path.endsWith('/bundles')) data = { versionCode: 42, ...digestOf(opts.body) };
    else if (track && opts.method === 'PUT' && track === badTrack && mode === 'put') return new Response('denied', { status: 400 });
    else if (track && opts.method === 'GET' && path.endsWith('/releases')) data = { releases: [{ track, activeArtifacts: [{ versionCode: 42 }], releaseLifecycleState: track === badTrack && mode === 'review' ? 'RELEASE_LIFECYCLE_STATE_IN_REVIEW' : published }] };
    else if (track && opts.method === 'GET') data = { track, releases: [{ versionCodes: [track === badTrack && mode === 'missing' ? '41' : '42'], status: track === badTrack && mode === 'draft' ? 'draft' : track === badTrack && mode === 'partial' ? 'inProgress' : 'completed' }] };
    return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  } };
}
async function run(opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'mobi131-'));
  try {
    const aab = join(dir, 'app.aab'); await writeFile(aab, 'one bundle');
    const api = fake(opts);
    try { return { value: await uploadBundle({ pkg: 'io.lasertoast.gib', aab, token: 'fake', expectedCode: 42, requiredTracks: tracks, fetchImpl: api.fetchImpl, publication: { now: () => 0, sleep: async () => {} }, log() {} }), calls: api.calls }; }
    catch (error) { return { error, calls: api.calls }; }
  } finally { await rm(dir, { recursive: true, force: true }); }
}
test('multiple intents must all bind the same bytes and current run', async t => {
  const out = await mkdtemp(join(tmpdir(), 'mobi131-intents-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const config = { out, androidCode: '42', version: '1.2.3', buildSha: 'b'.repeat(40) };
  const env = { GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '3', GITHUB_REPOSITORY: 'owner/app', GITHUB_SHA: 'a'.repeat(40) };
  const manifest = { project: { slug: 'example' } }, target = { package: 'io.example.app' };
  const name = 'example-1.2.3-42.aab';
  const save = async (attempt, data) => {
    const dir = join(out, 'recovery-17-3', `play-intent-${attempt}`), digest = digestOf(data);
    await mkdir(dir, { recursive: true });
    const intent = { schema: 1, state: 'prepared_unknown', repo: env.GITHUB_REPOSITORY, run_id: '17', run_attempt: String(attempt), dispatch_sha: env.GITHUB_SHA, build_sha: config.buildSha, version: config.version, versionCode: '42', package: target.package, tracks, bundle: { name, bytes: digest.bytes, sha256: digest.sha256 } };
    await writeFile(join(dir, 'play-intent.json'), JSON.stringify(intent));
    await writeFile(join(dir, name), data);
    await writeFile(join(dir, `${name}.sha256`), `${digest.sha256}  ${name}\n`);
  };
  await save(1, Buffer.from('same'));
  await save(2, Buffer.from('same'));
  const args = { config, env, manifest, target, tracks };
  assert.equal((await recoverPlayIntent(args)).attempt, 2);
  await save(2, Buffer.from('other'));
  await assert.rejects(recoverPlayIntent(args), /conflicting prior transaction intents/);
  await writeFile(join(out, 'recovery-17-3/play-intent-2/play-intent.json'), '{');
  await assert.rejects(recoverPlayIntent(args), /incomplete transaction intent/);
});

test('only GIB opts into required internal and alpha', () => {
  const policy = loadPolicy().policy;
  for (const [repo, app] of Object.entries(policy.apps)) assert.deepEqual(requiredPlayTracksOf(app), repo === 'delorenj/green-in-between' ? tracks : null);
  const bad = structuredClone(policy); bad.apps['delorenj/green-in-between'].android.play_required_tracks = ['internal', 'production'];
  assert.throws(() => parsePolicy(JSON.stringify(bad)), /play_required_tracks/);
});
test('one uploaded bundle is assigned to both and independently confirmed', async () => {
  const { value, calls, error } = await run(); assert.ifError(error);
  assert.equal(calls.filter(c => c.path.includes('/upload/')).length, 1);
  assert.deepEqual(calls.filter(c => c.method === 'PUT').map(c => [JSON.parse(c.body).track, JSON.parse(c.body).releases[0].versionCodes]), tracks.map(t => [t, ['42']]));
  assert.deepEqual(value.tracks.map(t => t.availability), ['confirmed_published', 'confirmed_published']);
});
for (const track of tracks) for (const mode of ['put', 'missing', 'draft', 'partial', 'review']) test(`${track} ${mode} fails closed`, async () => {
  const { error } = await run({ badTrack: track, mode });
  assert.ok(error); assert.notEqual(error.play?.state, 'confirmed_published');
  assert.equal(error.play.tracks.find(t => t.track === track).availability, 'unknown');
});
