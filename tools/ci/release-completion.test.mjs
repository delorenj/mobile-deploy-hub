import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseDryRun } from '../release.mjs';
import { unknownStatus } from '../deploy.mjs';
import { completionOf, testflightOf } from './lib/completion.mjs';
import { loadPolicy } from './lib/policy.mjs';
import { hermetic } from './test-fixtures.mjs';

hermetic();
const { policy: compatible } = loadPolicy();
const policy = { ...compatible, completion: { required: { devices: 'lanes', testflight: 'store' }, lane_unavailable: 'refuse', reruns: 1 } };
const repo = 'delorenj/tower-of-lost-things';
const pin = policy.apps[repo];
const run = { databaseId: 555, headSha: 'a'.repeat(40), url: `https://github.com/${repo}/actions/runs/555` };

const manifestFor = (store = true) => ({
  schema: 2, project: { slug: pin.slug, name: 'Tower' }, version: { read: 'true', bump: 'true' },
  android: { package: pin.android.package, signer_sha256: pin.android.signer_sha256, export: 'true', artifact: 'App.apk' },
  ios: { bundle: pin.ios.bundle, device: 'true', device_artifact: 'App.ipa', ...(store ? {
    store: { bundle: pin.ios.store_bundle ?? pin.ios.bundle, build: 'true', artifact: 'Store.ipa', upload: 'true', assign: 'true', signer_sha1: 'A'.repeat(40) },
  } : {}) },
});

function proofFor(store = true) {
  return completionOf({
    policy, repo, slug: pin.slug, store, dryRun: true, bumped: false, version: '0.3.30', androidCode: '35', iosBuild: '35', commit: run.headSha,
    run: { id: String(run.databaseId), attempt: 1, url: run.url },
    deliveries: [{ platform: 'android', status: 'pending', verified: true, sha256: 'a'.repeat(64), build: '35', proof: { sha256: 'a'.repeat(64), build: '35', signer: 'A'.repeat(64) } }, { platform: 'ios', status: 'pending', verified: true, sha256: 'b'.repeat(64), build: '35', proof: { sha256: 'b'.repeat(64), build: '35', signer: 'B'.repeat(40), profile: { name: 'Development' } } }], testflight: store ? { status: 'checked', build: '35', proof: { sha256: 'c'.repeat(64), build: '35', version: '0.3.30', signer: 'C'.repeat(40), profile: { name: 'App Store' } } } : null,
  });
}

async function exercise({ proof = proofFor(), manifest = manifestFor(), usePolicy = policy, download = 'ok', deployStatus = 0, resultRun = run, compare = () => { throw new Error('no comparison expected'); } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hub-release-test-'));
  const calls = [];
  const logs = [];
  const gh = args => {
    calls.push(args);
    if (args[0] === 'api' && args[1].includes('/compare/')) return JSON.stringify(compare(args[1].split('/compare/')[1]));
    if (args[0] === 'api') {
      assert.equal(args.at(-1), `repos/${repo}/contents/${policy.callers.manifest}?ref=${run.headSha}`);
      return JSON.stringify(manifest);
    }
    assert.deepEqual(args.slice(0, 8), ['run', 'download', String(run.databaseId), '--repo', repo, '-n', 'completion-out', '-D']);
    if (download === 'missing') throw new Error('artifact not found');
    writeFileSync(join(args.at(-1), 'completion.json'), download === 'malformed' ? '{' : JSON.stringify(proof));
    return '';
  };
  try {
    const result = await releaseDryRun({ policy: usePolicy, repo, hubRef: 'v1' }, {
      gh, git: () => { throw new Error('no git calls expected'); }, log: line => logs.push(line), scratch: () => root,
      completionReader: () => { calls.push(['private-evidence']); return download === 'ok' ? proof : null; },
      deployImpl: async options => {
        assert.equal(options.dryRun, true);
        assert.equal(options.dryHandoff, true);
        assert.equal(options.platform, 'both');
        assert.equal(options.testflight, false, 'the gate derives mandatory TestFlight from policy and manifest');
        return { run: resultRun, status: deployStatus };
      },
    });
    if (calls.some(args => args[0] === 'run')) assert.equal(existsSync(root), false, 'artifact scratch is removed');
    return { result, calls, logs };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('strict release dry-run entrypoint accepts actual completionOf output for store and device-only iOS apps', async () => {
  for (const store of [true, false]) {
    const { result, calls, logs } = await exercise({ proof: proofFor(store), manifest: manifestFor(store) });
    assert.equal(result.status, 0);
    assert.equal(calls.length, 2);
    assert.match(logs.at(-1), /RELEASE_COMPLETION .*required targets checked/);
  }
});

test('strict release rejects green artifacts omitting TestFlight from required or targets independently', async () => {
  for (const field of ['required', 'targets']) {
    const proof = proofFor();
    proof[field] = proof[field].filter(item => (typeof item === 'string' ? item : item.target) !== 'TestFlight');
    const { result } = await exercise({ proof });
    assert.equal(result.status, 1);
    assert.match(result.error, /required target set differs from policy/);
  }
});

test('strict release fails closed on missing, malformed, vacuous, wrong-identity, bumped or non-dry proof', async () => {
  for (const download of ['missing', 'malformed']) assert.equal((await exercise({ download })).result.status, 1);
  const mutations = {
    null: () => null,
    schema: p => ({ ...p, schema: 2 }),
    incomplete: p => ({ ...p, verdict: 'INCOMPLETE' }),
    red: p => ({ ...p, verdict: 'RED' }),
    wrongRun: p => ({ ...p, run: { ...p.run, id: '556' } }),
    wrongRepo: p => ({ ...p, repo: 'elsewhere/app' }),
    wrongSlug: p => ({ ...p, slug: 'elsewhere' }),
    wrongCommit: p => ({ ...p, commit: 'b'.repeat(40) }),
    unboundCommit: p => ({ ...p, commit: null }),
    bumped: p => ({ ...p, bumped: true }),
    missingBump: p => { delete p.bumped; return p; },
    real: p => ({ ...p, dry_run: false }),
    missingDry: p => { delete p.dry_run; return p; },
    missingVersion: p => ({ ...p, version: null }),
    failure: p => ({ ...p, failure: { job: 'ios' } }),
    owed: p => ({ ...p, owed: [{ target: 'TestFlight' }] }),
    narrowed: p => ({ ...p, platform: 'android' }),
    skippedLane: p => ({ ...p, ios_lane: 'skip-offline' }),
    vacuous: p => ({ ...p, required: [], targets: [] }),
    assignedNotChecked: p => ({ ...p, targets: p.targets.map(t => t.target === 'TestFlight' ? { ...t, status: 'assigned' } : t) }),
    duplicate: p => ({ ...p, targets: [...p.targets, p.targets[2]] }),
    wrongPlatform: p => ({ ...p, targets: p.targets.map(t => t.target === 'TestFlight' ? { ...t, platform: 'ios' } : t) }),
    noDeviceProof: p => ({ ...p, targets: p.targets.map(t => t.target === 'S26' ? { ...t, proof: null } : t) }),
    noStoreProof: p => ({ ...p, targets: p.targets.map(t => t.target === 'TestFlight' ? { ...t, proof: null } : t) }),
    borrowedStoreBuild: p => ({ ...p, targets: p.targets.map(t => t.target === 'TestFlight' ? { ...t, proof: { ...t.proof, build: '36' } } : t) }),
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const { result } = await exercise({ proof: mutate(proofFor()) });
    assert.equal(result.status, 1, name);
    assert.ok(result.error, name);
  }
  assert.equal((await exercise({ resultRun: null })).result.status, 1);
});

test('strict device dry-run proof requires verified artifact, sha256 and build for each lane', () => {
  const good = { status: 'pending', verified: true, sha256: 'a'.repeat(64), build: '35', proof: { sha256: 'a'.repeat(64), build: '35', signer: 'A'.repeat(40), profile: { name: 'Development' } } };
  for (const platform of ['android', 'ios']) {
    const judge = delivery => completionOf({ policy, repo, store: false, dryRun: true, deliveries: ['android', 'ios'].map(p => ({ platform: p, ...good, ...(p === platform ? delivery : {}) })) });
    assert.equal(judge({}).verdict, 'COMPLETE');
    for (const bad of [{ verified: false }, { sha256: null }, { sha256: 'bogus' }, { build: null }, { build: '' }, { proof: null }, { proof: { ...good.proof, sha256: 'b'.repeat(64) } }]) assert.equal(judge(bad).verdict, 'INCOMPLETE');
  }
});

test('strict TestFlight dry-run requires a signed Store IPA for the exact build, not a checked note', () => {
  const store = { status: 'checked', version: '1.2.3', build: '35' };
  const ipa = { sha256: 'a'.repeat(64), build: '35', version: '1.2.3', signer: 'A'.repeat(40), profile: { name: 'App Store' } };
  const judge = ios => testflightOf({ testflight: true, dryRun: true, policy, receipts: { ios } });
  assert.equal(judge({ store, store_ipa: ipa }).status, 'checked');
  for (const ios of [{ store }, { store: { ...store, build: null }, store_ipa: ipa }, { store, store_ipa: { ...ipa, build: '36' } }, { store, store_ipa: { ...ipa, sha256: null } }, { testflight: 'dry run: upload skipped' }]) assert.notEqual(judge(ios).status, 'checked');
  const proof = proofFor();
  const tf = judge({ store });
  const incomplete = completionOf({ policy, repo, store: true, dryRun: true, deliveries: [{ platform: 'android', status: 'pending', verified: true, sha256: 'a'.repeat(64), build: '35' }, { platform: 'ios', status: 'pending', verified: true, sha256: 'b'.repeat(64), build: '35' }], testflight: tf });
  assert.equal(incomplete.verdict, 'INCOMPLETE');
  assert.equal(proof.verdict, 'COMPLETE');
  assert.equal(testflightOf({ testflight: true, dryRun: true, policy: compatible, receipts: { ios: { store } } }).status, 'checked');
});

test('optional compatibility also requires readable completion; non-green verdicts stay unchanged', async () => {
  const optional = await exercise({ usePolicy: compatible, download: 'missing' });
  assert.equal(optional.result.status, 1);
  for (const deployStatus of [1, 3]) {
    const { result, calls } = await exercise({ deployStatus });
    assert.equal(result.status, deployStatus);
    assert.deepEqual(calls, []);
  }
});

test('released policy refuses green app dry runs without completion evidence', async () => {
  const repos = Object.keys(compatible.apps);
  assert.equal(repos.length, 7);
  const seen = [];
  for (const appRepo of repos) {
    const result = await releaseDryRun({ policy: compatible, repo: appRepo, hubRef: 'v1' }, {
      deployImpl: async options => { seen.push(options.repo); return { status: 0 }; },
      gh: () => { throw new Error('released policy must not download completion proof'); },
      log: () => {},
    });
    assert.equal(result.status, 1, appRepo);
  }
  assert.deepEqual(seen, repos);
});

// v1.2.111: Tower's dry run was green, but the release read it through the installed hub (still v1.2.110), which refused the new policy
// key, so the release stopped with no verdict. The deploy that settles the run gets the release's reader too.
const readThrough = async answer => {
  const spawned = [];
  const logs = [];
  const gh = args => {
    if (args[0] === 'api' && args.at(-1).includes(`/contents/${policy.callers.manifest}`)) return JSON.stringify(manifestFor());
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const spawn = (cmd, args, options) => { spawned.push({ cmd, args, input: JSON.parse(options.input) }); return answer; };
  const result = await releaseDryRun({ policy, repo, hubRef: 'v1' }, {
    gh, git: () => { throw new Error('no git calls expected'); }, log: line => logs.push(line), spawn,
    deployImpl: async (options, deps) => {
      const settled = deps.completionReader(gh, repo, run.databaseId);
      return { run, status: settled?.verdict === 'COMPLETE' ? 0 : unknownStatus };
    },
  });
  return { result, spawned, logs };
};

test('a release reads its dry runs with its own reader, never the installed hub', async () => {
  const { result, spawned, logs } = await readThrough({ status: 0, stdout: JSON.stringify({ kind: 'private', receipt: proofFor(), producerAttempt: 1 }), stderr: '' });
  assert.equal(result.status, 0);
  assert.equal(spawned.length, 2, 'once to settle the run, once for the release proof');
  for (const call of spawned) {
    assert.equal(call.cmd, process.execPath);
    assert.deepEqual(call.args, [fileURLToPath(new URL('./external-reader.mjs', import.meta.url))]);
    assert.deepEqual(call.input, { repo, run: String(run.databaseId), job: 'announce' });
  }
  assert.match(logs.at(-1), /RELEASE_COMPLETION .*required targets checked/);
});

test('a reader that refuses a release dry run says why', async () => {
  const { result, logs } = await readThrough({ status: 1, stdout: '', stderr: 'policy.json: apps.x.android has unknown key "play_required_tracks"\nsecond line' });
  assert.equal(result.status, unknownStatus);
  assert.deepEqual(logs, [`RELEASE_READER_REFUSED ${repo} run ${run.databaseId}: policy.json: apps.x.android has unknown key "play_required_tracks"`]);
});

test('a run that waited while main moved proves the newer main commit it built, and nothing else', async () => {
  const [sent, built] = [run.headSha, 'b'.repeat(40)];
  const proof = { ...proofFor(), commit: built };
  const forward = { [`${sent}...${built}`]: { status: 'ahead', behind: 0, base: sent }, [`${built}...main`]: { status: 'identical', behind: 0, base: built } };
  const accepted = await exercise({ proof, compare: range => forward[range] });
  assert.equal(accepted.result.status, 0);
  assert.match(accepted.logs.join('\n'), /RELEASE_BUILT_NEWER .*aaaaaaaa -> bbbbbbbb/);
  const moved = await exercise({ proof, compare: range => ({ ...forward, [`${built}...main`]: { status: 'ahead', behind: 0, base: built } })[range] });
  assert.equal(moved.result.status, 0, 'main may move again after the plan');
  for (const [range, wrong] of [
    [`${sent}...${built}`, { status: 'behind', behind: 2, base: built }],
    [`${sent}...${built}`, { status: 'diverged', behind: 1, base: 'c'.repeat(40) }],
    [`${built}...main`, { status: 'diverged', behind: 1, base: sent }],
  ]) {
    const { result } = await exercise({ proof, compare: asked => ({ ...forward, [range]: wrong })[asked] });
    assert.notEqual(result.status, 0);
    assert.match(result.error, /wrong dispatched commit/);
  }
  const unreadable = await exercise({ proof, compare: () => { throw new Error('HTTP 502'); } });
  assert.notEqual(unreadable.result.status, 0, 'an unreadable comparison is not a pass');
});
