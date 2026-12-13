import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseConfig } from './lib/config.mjs';
import { inspectApple, reviewProvider, reviewWriteTransport, submitExistingApple } from './lib/store-review.mjs';
import { storeInspect } from './commands/store-inspect.mjs';
import { play } from './commands/android.mjs';
import { main } from './hub.mjs';

const bundle = 'io.lasertoast.tolt';
function readerFixture() {
  const calls = [];
  return { calls, reader: { async get(path) {
    calls.push(path); const u = new URL(path, 'https://api.appstoreconnect.apple.com');
    if (u.pathname === '/v1/apps') return { data: [{ type: 'apps', id: 'app', attributes: { bundleId: bundle } }] };
    if (u.pathname === '/v1/apps/app/appStoreVersions') return { data: [{ type: 'appStoreVersions', id: 'version', attributes: { platform: 'IOS', versionString: '1.2.3' } }] };
    if (u.pathname === '/v1/appStoreVersions/version') return { data: { type: 'appStoreVersions', id: 'version', attributes: { platform: 'IOS', versionString: '1.2.3', appStoreState: 'PREPARE_FOR_SUBMISSION', releaseType: 'MANUAL' }, relationships: { app: { data: { type: 'apps', id: 'app' } }, build: { data: { type: 'builds', id: 'build' } } } } };
    if (u.pathname === '/v1/builds/build') return { data: { type: 'builds', id: 'build', attributes: { version: '42', processingState: 'VALID' }, relationships: { app: { data: { type: 'apps', id: 'app' } } } } };
    if (u.pathname === '/v1/appStoreVersions/version/appStoreVersionLocalizations') return { data: [{ id: 'localization' }] };
    if (u.pathname === '/v1/appStoreVersions/version/appStoreReviewDetail') return { data: { id: 'review' } };
    throw new Error(`unexpected GET ${path}`);
  } } };
}

const req = { repo: 'delorenj/tower-of-lost-things', run: '10', attempt: '1', hubSha: 'a'.repeat(40), policyDigest: 'b'.repeat(64), callerDigest: 'c'.repeat(64), sourceSha: 'd'.repeat(40), bundle, version: '1.2.3', build: '42', buildId: 'build', artifactSha256: 'e'.repeat(64), releaseType: 'MANUAL', requestId: 'request' };
function journalFixture() {
  const data = new Map();
  return { async proven() { return 'verified'; }, async create(k, v) { if (data.has(k)) return false; data.set(k, structuredClone(v)); return true; }, async get(k) { return structuredClone(data.get(k)); }, async compareAndSet(k, rev, v) { if (data.get(k)?.revision !== rev) return false; data.set(k, structuredClone(v)); return true; } };
}
function dependencies() {
  const calls = [];
  const provider = { async inspect({ request, state }) { return { state: 'verified', metadata: 'verified', conflicts: 'none', platform: 'IOS', appId: state.appId, versionId: state.versionId, bundle: request.bundle, version: request.version, build: request.build, buildId: request.buildId, releaseType: request.releaseType, submissionId: state.submissionId ?? null, itemIds: state.itemId ? [state.itemId] : [] }; }, async create() { calls.push('create'); return { id: 'submission' }; }, async add() { calls.push('add'); return { id: 'item' }; }, async submit() { calls.push('submit'); }, async readback() { return 'submitted'; } };
  return { calls, provider, journal: journalFixture(), verifyPolicy: async () => 'verified', verifyAuthority: async () => 'verified', verifyBuild: async () => 'verified', preflight: async () => ({ state: 'verified', bundle, version: '1.2.3', build: '42', buildId: 'build', releaseType: 'MANUAL', appId: 'app', versionId: 'version' }) };
}

test('read-only inspect resolves exact ASC app, version, build and reports unknown readiness', async () => {
  const f = readerFixture();
  const result = await inspectApple({ bundle, version: '1.2.3', build: '42' }, f);
  assert.equal(result.facts.buildId, 'build'); assert.equal(result.readiness, 'unknown'); assert.equal(f.calls.length, 6);
  await assert.rejects(inspectApple({ bundle, version: '1.2.3', build: '43' }, f), /build or app mismatch/);
});

test('inspect rejects contradictory detail and relationship types', async () => {
  const mutations = [
    d => { d.data.type = 'builds'; },
    d => { d.data.attributes.versionString = '9.9.9'; },
    d => { d.data.attributes.platform = 'MAC_OS'; },
    d => { d.data.relationships.app.data.type = 'builds'; },
    d => { d.data.relationships.app.data.id = 'foreign'; },
    d => { d.data.relationships.build.data.type = 'apps'; },
  ];
  for (const mutate of mutations) {
    const f = readerFixture(); const get = f.reader.get;
    f.reader.get = async path => { const d = await get(path); if (new URL(path, 'https://api.appstoreconnect.apple.com').pathname === '/v1/appStoreVersions/version') mutate(d); return d; };
    await assert.rejects(inspectApple({ bundle, version: '1.2.3', build: '42' }, f), /readback mismatch|relationship missing/);
  }
  for (const change of ['type', 'id']) {
    const f = readerFixture(); const get = f.reader.get;
    f.reader.get = async path => { const d = await get(path); if (new URL(path, 'https://api.appstoreconnect.apple.com').pathname === '/v1/builds/build') d.data.relationships.app.data[change] = 'foreign'; return d; };
    await assert.rejects(inspectApple({ bundle, version: '1.2.3', build: '42' }, f), /build or app mismatch/);
  }
});

test('actual command performs read-only preflight under caller policy', async () => {
  const f = readerFixture();
  const config = parseConfig(['store-inspect', '--manifest', 'tools/ci/mobile-deploy.json', '--platform', 'ios', '--ios-version', '1.2.3', '--ios-build', '42'], {});
  config.cwd = process.cwd();
  // checkRun reads the caller from the checkout; use a private fixture directory below.
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'store-inspect-'));
  try {
    mkdirSync(join(root, '.github/workflows'), { recursive: true });
    writeFileSync(join(root, '.github/workflows/deploy.yml'), readFileSync('templates/deploy.yml'));
    config.cwd = root;
    const env = { GITHUB_REPOSITORY: 'delorenj/tower-of-lost-things', GITHUB_WORKFLOW_REF: 'delorenj/tower-of-lost-things/.github/workflows/deploy.yml@refs/heads/main' };
    const result = await storeInspect(config, { env, reader: f.reader, log() {} });
    assert.equal(result.facts.buildId, 'build'); assert.equal(f.calls.length, 6);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('main command refuses forged caller without reaching store', async () => {
  await assert.rejects(main(['store-inspect', '--platform', 'ios', '--ios-version', '1.2.3', '--ios-build', '42'], { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'delorenj/tower-of-lost-things', GITHUB_WORKFLOW_REF: 'other/workflow' }), /caller/);
});

test('conflicting inspect flags refuse before policy or ASC reads', async () => {
  for (const extra of [['--play-listing', 'true'], ['--play-readback', '123']]) {
    const config = parseConfig(['store-inspect', '--platform', 'ios', '--ios-version', '1.2.3', '--ios-build', '42', ...extra], {});
    const f = readerFixture();
    await assert.rejects(storeInspect(config, { env: {}, reader: f.reader, log() {} }), /no deploy lanes/);
    assert.equal(f.calls.length, 0);
  }
});

test('direct Play production command refuses before any network call', async () => {
  const config = parseConfig(['play', '--track', 'production', '--dry-run', 'false', '--play', 'true'], {});
  let calls = 0;
  await assert.rejects(play(config, { env: {}, fetchImpl: async () => { calls++; throw new Error('unexpected'); }, log() {} }), /HUB_PLAY_PRODUCTION_UNKNOWN/);
  assert.equal(calls, 0);
});

test('trusted fixtures exercise create, item, submit, readback and idempotent rerun', async () => {
  const d = dependencies(); const result = await submitExistingApple(req, d);
  assert.equal(result.stage, 'done'); assert.deepEqual(d.calls, ['create', 'add', 'submit']);
  await submitExistingApple(req, d); assert.deepEqual(d.calls, ['create', 'add', 'submit']);
});

test('unknown authority, build or journal is denied before sending', async () => {
  for (const field of ['verifyAuthority', 'verifyBuild', 'verifyPolicy']) {
    const d = dependencies(); d[field] = async () => 'unknown';
    await assert.rejects(submitExistingApple(req, d), /unknown or failed/); assert.deepEqual(d.calls, []);
  }
  const d = dependencies(); d.journal.proven = async () => 'unknown';
  await assert.rejects(submitExistingApple(req, d), /journal unknown/); assert.deepEqual(d.calls, []);
});

test('lost response freezes a fixture sending marker, rerun never sends twice', async () => {
  const d = dependencies(); d.provider.create = async () => { d.calls.push('create'); throw new Error('lost response'); };
  await assert.rejects(submitExistingApple(req, d), /lost response/);
  await assert.rejects(submitExistingApple(req, d), /uncertain prior send/);
  assert.deepEqual(d.calls, ['create']);
});

test('concurrent writers use journal compare-and-set so only one create is sent', async () => {
  const d = dependencies();
  await Promise.allSettled([submitExistingApple(req, d), submitExistingApple(req, d)]);
  assert.equal(d.calls.filter(c => c === 'create').length, 1);
});

test('distinct requests share one target reservation, and retry links original authority', async () => {
  const d = dependencies(); let release; let entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const observing = new Promise(resolve => { entered = resolve; });
  const inspect = d.provider.inspect;
  d.provider.inspect = async value => { entered(); await blocked; return inspect(value); };
  const first = submitExistingApple(req, d); await observing;
  await assert.rejects(submitExistingApple({ ...req, requestId: 'request2', attempt: '2' }, d), /reserved|concurrent/);
  release(); await first;
  assert.deepEqual(d.calls, ['create', 'add', 'submit']);
  let original;
  d.verifyAuthority = async value => { if (value.original) original = value.original; return 'verified'; };
  await submitExistingApple({ ...req, requestId: 'request2', attempt: '2' }, d);
  assert.deepEqual(original, { run: '10', attempt: '1', requestId: 'request' });
  assert.deepEqual(d.calls, ['create', 'add', 'submit']);
  await assert.rejects(submitExistingApple({ ...req, requestId: 'other', buildId: 'other' }, d), /different intent/);
  d.verifyAuthority = async ({ original: o }) => o ? 'failed' : 'verified';
  await assert.rejects(submitExistingApple({ ...req, requestId: 'forged' }, d), /linkage/);
});

test('fresh observations fence metadata and build races before every send', async () => {
  for (const field of ['buildId', 'releaseType', 'version', 'metadata', 'conflicts', 'itemIds']) {
    for (const onInspection of [2, 4, 6]) {
      const d = dependencies(); let n = 0; const inspect = d.provider.inspect;
      d.provider.inspect = async value => {
        const o = await inspect(value); n++;
        if (n === onInspection) o[field] = field === 'itemIds' ? ['foreign'] : 'changed';
        return o;
      };
      await assert.rejects(submitExistingApple(req, d), /identity ambiguous or conflicting/);
      assert.equal(d.calls.length, onInspection / 2 - 1, `${field} before send ${onInspection / 2}`);
      await assert.rejects(submitExistingApple({ ...req, attempt: '2' }, d), /uncertain prior send/);
    }
  }
  const d = dependencies(); d.provider.inspect = async () => 'safe';
  await assert.rejects(submitExistingApple(req, d), /identity ambiguous or conflicting/);
  assert.deepEqual(d.calls, []);
  const e = dependencies(); let checks = 0; const preflight = e.preflight;
  e.preflight = async r => { const c = await preflight(r); if (++checks === 3) c.buildId = 'other'; return c; };
  await assert.rejects(submitExistingApple(req, e), /exact build preflight/);
  assert.deepEqual(e.calls, []);
});

test('lost item or submit response freezes without repeating the send', async () => {
  for (const method of ['add', 'submit']) {
    const d = dependencies();
    d.provider[method] = async () => { d.calls.push(method); throw new Error('lost response'); };
    await assert.rejects(submitExistingApple(req, d), /lost response/);
    await assert.rejects(submitExistingApple(req, d), /uncertain prior send/);
    assert.equal(d.calls.filter(call => call === method).length, 1);
  }
});

test('review transport sends exact JSON:API paths without retry or redirect', async () => {
  const calls = [];
  const api = reviewWriteTransport({ bearer: async () => 'fake', fetchImpl: async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({ data: { id: 'x' } }) }; } });
  await api.create('app'); await api.add('submission', 'version'); await api.submit('submission');
  assert.deepEqual(calls.map(x => x.init.method), ['POST', 'POST', 'PATCH']);
  assert.ok(calls.every(x => x.init.redirect === 'error'));
  assert.equal(calls[0].body.data.relationships.app.data.id, 'app');
  assert.equal(calls[1].body.data.relationships.appStoreVersion.data.id, 'version');
  assert.equal(calls[2].body.data.attributes.submitted, true);
  let count = 0;
  const bad = reviewWriteTransport({ bearer: async () => 'fake', fetchImpl: async () => { count++; return { ok: false, status: 503 }; } });
  await assert.rejects(bad.create('app'), /uncertain/); assert.equal(count, 1);
  assert.throws(() => bad.submit('../other'), /invalid/); assert.equal(count, 1);
});

test('core composes with actual narrow transport and exact request bodies', async () => {
  const d = dependencies(); const calls = [];
  const writer = reviewWriteTransport({ bearer: async () => 'fake', fetchImpl: async (url, init) => {
    calls.push({ url, method: init.method, redirect: init.redirect, body: JSON.parse(init.body) });
    const n = calls.length; return { ok: true, json: async () => ({ data: n === 2 ? { type: 'reviewSubmissionItems', id: 'item' } : { type: 'reviewSubmissions', id: 'submission' } }) };
  } });
  d.provider = reviewProvider({ writer, inspect: d.provider.inspect, readback: d.provider.readback });
  assert.equal((await submitExistingApple(req, d)).stage, 'done');
  assert.deepEqual(calls, [
    { url: 'https://api.appstoreconnect.apple.com/v1/reviewSubmissions', method: 'POST', redirect: 'error', body: { data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: { type: 'apps', id: 'app' } } } } } },
    { url: 'https://api.appstoreconnect.apple.com/v1/reviewSubmissionItems', method: 'POST', redirect: 'error', body: { data: { type: 'reviewSubmissionItems', relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: 'submission' } }, appStoreVersion: { data: { type: 'appStoreVersions', id: 'version' } } } } } },
    { url: 'https://api.appstoreconnect.apple.com/v1/reviewSubmissions/submission', method: 'PATCH', redirect: 'error', body: { data: { type: 'reviewSubmissions', id: 'submission', attributes: { submitted: true } } } },
  ]);
});

test('malformed or uncertain transport response freezes without resend', async () => {
  for (const which of ['type', 'id', 'network', 'wrong-submission']) {
    const d = dependencies(); let count = 0;
    const writer = reviewWriteTransport({ bearer: async () => 'fake', fetchImpl: async () => {
      count++; if (which === 'network') throw new Error('lost');
      const data = which === 'type' ? { type: 'builds', id: 'submission' } : which === 'id' ? { type: 'reviewSubmissions', id: '../x' } : count === 2 ? { type: 'reviewSubmissionItems', id: 'item' } : { type: 'reviewSubmissions', id: count === 3 ? 'wrong' : 'submission' };
      return { ok: true, json: async () => ({ data }) };
    } });
    d.provider = reviewProvider({ writer, inspect: d.provider.inspect, readback: d.provider.readback });
    await assert.rejects(submitExistingApple(req, d));
    const firstCount = count;
    await assert.rejects(submitExistingApple({ ...req, requestId: 'retry' }, d), /uncertain prior send/);
    assert.equal(count, firstCount);
  }
});

test('inspection consumes all pages and refuses ambiguous later matches', async () => {
  for (const duplicate of [false, true]) {
    const f = readerFixture(); const get = f.reader.get;
    f.reader.get = async path => {
      const u = new URL(path, 'https://api.appstoreconnect.apple.com');
      if (u.pathname === '/v1/apps/app/appStoreVersions') {
        const d = await get(path);
        if (u.searchParams.get('cursor') === 'next') return { data: duplicate ? d.data : [] };
        return { ...d, links: { next: `${u.origin}${u.pathname}?cursor=next` } };
      }
      return get(path);
    };
    const work = inspectApple({ bundle, version: '1.2.3', build: '42' }, f);
    if (duplicate) await assert.rejects(work, /version missing or ambiguous/);
    else assert.equal((await work).facts.version, '1.2.3');
  }
});

test('pagination on a different host or endpoint is refused', async () => {
  for (const next of ['https://evil.example/v1/apps', 'https://api.appstoreconnect.apple.com/v1/builds']) {
    const reader = { get: async () => ({ data: [], links: { next } }) };
    await assert.rejects(inspectApple({ bundle, version: '1.2.3', build: '42' }, { reader }), /pagination/);
  }
});
