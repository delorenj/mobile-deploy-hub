import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { hermetic, makeBundle } from './test-fixtures.mjs';
import { parseConfig } from './lib/config.mjs';
import { play } from './commands/android.mjs';
import { playBlockOf, announce } from './commands/announce.mjs';
import { completionOf } from './lib/completion.mjs';
import { loadPolicy } from './lib/policy.mjs';
import { notePlayOrder, clearPlayOrder, playOrderNotes } from './lib/play-order.mjs';

hermetic();

const pkg = 'io.example.app';
const manifest = { schema: 2, project: { slug: 'example-app', name: 'Example App' }, version: { read: 'node tools/version.mjs', bump: 'node tools/version.mjs bump' }, android: { package: pkg, export: 'true', artifact: 'artifacts/App.apk', signer_sha256: '2d4954863dabb5da86d69ce4b60b3e400e73669b50a80658b0941440a7941a97', bundle: 'true', bundle_artifact: 'artifacts/App.aab' } };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mobi79-track-'));
  const locks = join(root, 'locks');
  const setup = (id, code, track = 'internal') => {
    const app = join(root, String(id), 'app'), out = join(root, String(id), 'out');
    mkdirSync(app, { recursive: true }); mkdirSync(join(out, 'android'), { recursive: true });
    writeFileSync(join(app, 'mobile-deploy.json'), JSON.stringify(manifest));
    const bytes = makeBundle({ package: pkg, versionCode: code });
    writeFileSync(join(out, 'android/App.aab'), bytes);
    writeFileSync(join(out, 'android/hub-receipt-android.json'), JSON.stringify({ lane: 'android', play: { sha256: createHash('sha256').update(bytes).digest('hex') } }));
    const env = { HUB_LOCK_DIR: locks, GITHUB_REPOSITORY: 'owner/app', GITHUB_RUN_ID: String(id), GITHUB_RUN_ATTEMPT: '1', PLAY_TOKEN: 'fake', GITHUB_OUTPUT: join(root, `output-${id}`) };
    const config = { ...parseConfig(['play', '--out', out, '--version', '0.3.0', '--android-code', String(code), '--dry-run', 'false', '--play', 'true', '--track', track], env), cwd: app };
    return { env, config, out, code };
  };
  return { root, setup, done: () => rmSync(root, { recursive: true, force: true }) };
}
function api() {
  const bundles = [], tracks = new Map(), calls = [];
  let currentCode, currentTrack, fail = null, trackAnswer;
  const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => 'fixture failure' });
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname, method = options.method;
    calls.push({ method, path });
    if (fail && path.endsWith(fail)) return response({}, 500);
    if (method === 'POST' && path.endsWith('/edits')) return response({ id: 'e' });
    if (method === 'GET' && path.endsWith('/bundles')) return response({ bundles });
    if (method === 'GET' && path.endsWith('/apks')) return response({ apks: apiState.apks });
    if (method === 'GET' && path.includes('/tracks/')) return response(trackAnswer ?? tracks.get(path.split('/').at(-1)) ?? {});
    if (method === 'POST' && path.endsWith('/bundles')) { const hash = createHash('sha256').update(options.body).digest('hex'); return response({ versionCode: currentCode, sha256: hash }); }
    if (method === 'PUT') { currentTrack = path.split('/').at(-1); return response({}); }
    if (method === 'POST' && path.endsWith(':commit')) { bundles.push({ versionCode: currentCode }); tracks.set(currentTrack, { track: currentTrack, releases: [{ status: 'completed', versionCodes: [String(currentCode)] }] }); return response({}); }
    if (method === 'DELETE') return response(null, 204);
    throw new Error(`unexpected ${method} ${path}`);
  };
  const apiState = { fetchImpl, calls, bundles, tracks, apks: [], code: value => { currentCode = value; }, fail: value => { fail = value; }, answer: value => { trackAnswer = value; } };
  return apiState;
}
const invoke = (run, remote, order = {}) => { remote.code(run.code); return play(run.config, { env: run.env, fetchImpl: remote.fetchImpl, log() {}, order }); };
const receipt = run => JSON.parse(readFileSync(join(run.out, 'android/hub-receipt-android-play.json')));

test('timed-out higher upload, then lower: same-track evidence supersedes without falsely retaining an upload', async () => {
  const f = fixture(); try {
    const remote = api(), low = f.setup(1, 5), high = f.setup(2, 6); let now = Date.now();
    notePlayOrder({ pkg, code: 5, env: low.env, now: () => now, log() {} });
    await invoke(high, remote, { now: () => now, sleep: async ms => { now += ms; }, waitMs: 100 });
    assert.equal(receipt(high).play.order.timed_out, true);
    const result = await invoke(low, remote);
    assert.equal(result.state, 'superseded'); assert.equal(result.uploaded, false); assert.equal(result.superseding_code, 6);
    assert.deepEqual(receipt(low).artifacts, []); assert.equal(receipt(low).play.retained, undefined);
    assert.equal(existsSync(join(low.out, 'android/example-app-0.3.0-5.aab')), false);
    assert.match(readFileSync(low.env.GITHUB_OUTPUT, 'utf8'), /play_bundle=\n/);
    assert.equal(remote.calls.filter(c => c.method === 'POST' && c.path.endsWith('/bundles')).length, 1);
    const facts = playBlockOf({ receipt: receipt(low), env: low.env });
    const completion = completionOf({ policy: loadPolicy().policy, repo: 'owner/app', slug: 'example-app', version: '0.3.0', play: facts, required: {}, bumped: true });
    assert.equal(completion.play.uploaded, false); assert.match(completion.summary, /Play 5 not uploaded \(superseded by 6 on internal\)/); assert.deepEqual(completion.owed, []);
  } finally { f.done(); }
});

test('rerun re-noted after higher committed is superseded; cancellation clears notes', async () => {
  const f = fixture(); try {
    const remote = api(), low = f.setup(10, 5), high = f.setup(11, 6);
    await invoke(high, remote);
    notePlayOrder({ pkg, code: 5, env: low.env, log() {} });
    assert.equal((await invoke(low, remote)).state, 'superseded');
    assert.deepEqual(playOrderNotes({ pkg, env: low.env }), []);
    notePlayOrder({ pkg, code: 4, env: low.env, log() {} }); clearPlayOrder({ pkg, env: low.env, log() {} });
    assert.deepEqual(playOrderNotes({ pkg, env: low.env }), []);
  } finally { f.done(); }
});

test('fail closed on unrelated, ambiguous, malformed, draft, halted, and APK-only evidence', async t => {
  const cases = [
    ['different track', { track: 'production', releases: [{ status: 'completed', versionCodes: ['6'] }] }, true],
    ['missing', {}, true], ['draft', { track: 'internal', releases: [{ status: 'draft', versionCodes: ['6'] }] }, true],
    ['halted', { track: 'internal', releases: [{ status: 'halted', versionCodes: ['6'] }] }, true],
    ['unknown status', { track: 'internal', releases: [{ status: 'surprise', versionCodes: ['6'] }] }, true],
    ['bad code', { track: 'internal', releases: [{ status: 'completed', versionCodes: ['6x'] }] }, true],
    ['rollout', { track: 'internal', releases: [{ status: 'inProgress', userFraction: 0.1, versionCodes: ['6'] }] }, true],
    ['ambiguous rollout', { track: 'internal', releases: [{ status: 'inProgress', versionCodes: ['6'] }] }, true],
    ['APK only', { track: 'internal', releases: [{ status: 'completed', versionCodes: ['6'] }] }, false],
  ];
  for (const [name, answer, bundle] of cases) await t.test(name, async () => {
    const f = fixture(); try { const remote = api(), low = f.setup(20, 5); if (bundle) remote.bundles.push({ versionCode: 6 }); else remote.apks.push({ versionCode: 6 }); remote.answer(answer);
      await assert.rejects(invoke(low, remote), error => error.play?.state === 'blocked_by_existing_code');
      assert.equal(receipt(low).outcome, 'failure');
    } finally { f.done(); }
  });
});

test('malformed codes anywhere in bundle or track evidence and contradictory fractions fail closed', async t => {
  const cases = [
    ['nested track code', [{ versionCode: 6 }], [{ status: 'completed', versionCodes: [[6]] }]],
    ['array bundle code', [{ versionCode: [6] }], [{ status: 'completed', versionCodes: ['6'] }]],
    ['boolean track code', [{ versionCode: 6 }], [{ status: 'completed', versionCodes: [true] }]],
    ['object track code', [{ versionCode: 6 }], [{ status: 'completed', versionCodes: [{}] }]],
    ['boolean bundle code', [{ versionCode: 6 }, { versionCode: true }], [{ status: 'completed', versionCodes: ['6'] }]],
    ['object bundle code', [{ versionCode: 6 }, { versionCode: {} }], [{ status: 'completed', versionCodes: ['6'] }]],
    ['malformed sibling release', [{ versionCode: 6 }], [{ status: 'completed', versionCodes: ['6'] }, { status: 'completed', versionCodes: [[7]] }]],
    ['contradictory completed fraction', [{ versionCode: 6 }], [{ status: 'completed', versionCodes: ['6'], userFraction: 0.1 }]],
    ['null completed fraction', [{ versionCode: 6 }], [{ status: 'completed', versionCodes: ['6'], userFraction: null }]],
  ];
  for (const [name, bundles, releases] of cases) await t.test(name, async () => {
    const f = fixture(); try {
      const remote = api(), low = f.setup(50, 5); remote.bundles.push(...bundles); remote.answer({ track: 'internal', releases });
      await assert.rejects(invoke(low, remote), error => error.play?.state === 'blocked_by_existing_code');
      assert.equal(receipt(low).outcome, 'failure');
    } finally { f.done(); }
  });
});

test('retry of the exact existing bundle is not claimed as a new upload', async () => {
  const f = fixture(); try {
    const remote = api(), run = f.setup(40, 5);
    const hash = createHash('sha256').update(readFileSync(join(run.out, 'android/App.aab'))).digest('hex');
    remote.bundles.push({ versionCode: 5, sha256: hash });
    remote.answer({ track: 'internal', releases: [{ status: 'completed', versionCodes: ['5'] }] });
    await assert.rejects(invoke(run, remote), error => error.play?.same_bundle === true && error.play?.uploaded === false);
    assert.equal(receipt(run).outcome, 'failure');
    assert.equal(remote.calls.filter(call => call.method === 'POST' && call.path.endsWith('/bundles')).length, 0);
  } finally { f.done(); }
});

test('completed release evidence is scoped to the requested package and track', async () => {
  const f = fixture(); try {
    const remote = api(), low = f.setup(41, 5);
    remote.bundles.push({ versionCode: 6 });
    remote.answer({ track: 'internal', releases: [{ status: 'completed', versionCodes: ['6'] }] });
    const result = await invoke(low, remote);
    assert.equal(result.evidence.release_status, 'completed');
    const paths = remote.calls.filter(call => call.path.includes('/tracks/'));
    assert.equal(paths.length, 1); assert.match(paths[0].path, /applications\/io\.example\.app\/edits\/e\/tracks\/internal$/);
  } finally { f.done(); }
});

test('announce preserves supersession only with unchanged successful Android receipt', async () => {
  const f = fixture();
  try {
    const { root } = f, app = join(root, 'announce-app'), out = join(root, 'announce-out'), receipts = join(out, 'receipts');
    mkdirSync(app, { recursive: true }); mkdirSync(receipts, { recursive: true });
    const repo = 'delorenj/tower-of-lost-things', pinned = loadPolicy().policy.apps[repo];
    writeFileSync(join(app, 'mobile-deploy.json'), JSON.stringify({ schema: 2, project: { slug: pinned.slug, name: 'Example' }, version: { read: 'true', bump: 'true' }, android: { package: pinned.android.package, export: 'true', artifact: 'a/App.apk', signer_sha256: pinned.android.signer_sha256 } }));
    const playFacts = { state: 'superseded', uploaded: false, package: pkg, track: 'internal', planned_code: 5, superseding_code: 6, evidence: { source: 'play-edit-track-and-bundles', release_status: 'completed' } };
    const android = { lane: 'android', outcome: 'success', run_id: '42', run_attempt: '1', delivery: { status: 'installed', verified: true, build: '5' } };
    const playReceipt = { lane: 'android-play', outcome: 'success', run_id: '42', run_attempt: '1', play: playFacts };
    const save = r => writeFileSync(join(receipts, `hub-receipt-${r.lane}.json`), JSON.stringify(r));
    [{ lane: 'gate', outcome: 'success', gate: { completion: { required: { android: true, ios: false, testflight: false } } } }, { lane: 'plan', outcome: 'success', version: '0.3.20', android_code: 5, sha: 'b'.repeat(40), bump: { committed: true } }, android, playReceipt].forEach(save);
    const needs = { gate: { result: 'success' }, plan: { result: 'success' }, android: { result: 'success' }, 'deliver-android': { result: 'success' } };
    // The stub drains stdin: /bin/true exits before the event is written, and the EPIPE failed this test under load.
    const bbEmit = join(root, 'bb-emit'); writeFileSync(bbEmit, '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
    const env = { ...process.env, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: 'c'.repeat(40), HUB_LOCK_DIR: join(root, 'locks'), HUB_BB_EMIT: bbEmit, HUB_NEEDS: JSON.stringify(needs), HUB_RECEIPTS: receipts };
    const config = { ...parseConfig(['announce', '--out', out, '--dry-run', 'false', '--platform', 'android'], env), cwd: app };
    const run = async () => { await announce(config, { env, home: root, fetchImpl: async () => ({ status: 404, ok: false, text: async () => '' }), credentials: null, log() {}, lostMac: null, releaser: () => ({ status: 'none' }), runner: () => '' }); return JSON.parse(readFileSync(join(out, 'completion/completion.json'))); };
    let result = await run();
    assert.equal(result.play.state, 'superseded'); assert.match(result.summary, /Play 5 not uploaded/);
    save({ ...android, run_attempt: '2' });
    result = await run(); assert.equal(result.play, undefined, 'new Android attempt cannot reuse the old Play receipt');
    save(android); needs.android.result = 'failure'; env.HUB_NEEDS = JSON.stringify(needs);
    result = await run(); assert.equal(result.play, undefined, 'failed Android does not validate a stale success');
    const priorBlocked = { ...playReceipt, outcome: 'failure', play: { state: 'blocked_by_existing_code' } };
    assert.equal(playBlockOf({ receipt: priorBlocked, androidReceipt: android, needs: { android: { result: 'success' } }, env }), null);
    assert.equal(playBlockOf({ receipt: { ...playReceipt, run_id: 'other' }, androidReceipt: android, needs: { android: { result: 'success' } }, env }), null);
    assert.equal(playBlockOf({ receipt: playReceipt, androidReceipt: null, needs: { android: { result: 'success' } }, env }), null);
  } finally { f.done(); }
});

test('track read failures preserve typed refusal; unrelated API failure remains failure', async () => {
  const f = fixture(); try {
    const remote = api(), low = f.setup(30, 5); remote.bundles.push({ versionCode: 6 }); remote.fail('/tracks/internal');
    await assert.rejects(invoke(low, remote), error => error.play?.state === 'blocked_by_existing_code');
    const other = f.setup(31, 7); remote.fail('/bundles');
    await assert.rejects(invoke(other, remote), /Play GET .*:500/); assert.equal(receipt(other).outcome, 'failure');
  } finally { f.done(); }
});
