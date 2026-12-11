import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseConfig } from './lib/config.mjs';
import { inspectApple, reviewWriteTransport, submitExistingApple } from './lib/store-review.mjs';
import { storeInspect } from './commands/store-inspect.mjs';
import { play } from './commands/android.mjs';
import { main } from './hub.mjs';

const bundle = 'io.lasertoast.tolt';
function readerFixture() {
  const calls = [];
  return { calls, reader: { async get(path) {
    calls.push(path); const u = new URL(path, 'https://api.appstoreconnect.apple.com');
    if (u.pathname === '/v1/apps') return { data: [{ id: 'app', attributes: { bundleId: bundle } }] };
    if (u.pathname === '/v1/apps/app/appStoreVersions') return { data: [{ id: 'version', attributes: { platform: 'IOS', versionString: '1.2.3' } }] };
    if (u.pathname === '/v1/appStoreVersions/version') return { data: { id: 'version', attributes: { appStoreState: 'PREPARE_FOR_SUBMISSION', releaseType: 'MANUAL' }, relationships: { build: { data: { type: 'builds', id: 'build' } } } } };
    if (u.pathname === '/v1/builds/build') return { data: { id: 'build', attributes: { version: '42', processingState: 'VALID' }, relationships: { app: { data: { type: 'apps', id: 'app' } } } } };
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
  const provider = { async inspect() { return 'safe'; }, async create() { calls.push('create'); return { id: 'submission' }; }, async add() { calls.push('add'); return { id: 'item' }; }, async submit() { calls.push('submit'); }, async readback() { return 'submitted'; } };
  return { calls, provider, journal: journalFixture(), verifyPolicy: async () => 'verified', verifyAuthority: async () => 'verified', verifyBuild: async () => 'verified', preflight: async () => ({ state: 'verified', bundle, version: '1.2.3', build: '42', buildId: 'build', releaseType: 'MANUAL', appId: 'app', versionId: 'version' }) };
}

test('read-only inspect resolves exact ASC app, version, build and reports unknown readiness', async () => {
  const f = readerFixture();
  const result = await inspectApple({ bundle, version: '1.2.3', build: '42' }, f);
  assert.equal(result.facts.buildId, 'build'); assert.equal(result.readiness, 'unknown'); assert.equal(f.calls.length, 6);
  await assert.rejects(inspectApple({ bundle, version: '1.2.3', build: '43' }, f), /build or app mismatch/);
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

test('lost response freezes a durable sending marker, rerun never sends twice', async () => {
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

test('pagination on a different host or endpoint is refused', async () => {
  for (const next of ['https://evil.example/v1/apps', 'https://api.appstoreconnect.apple.com/v1/builds']) {
    const reader = { get: async () => ({ data: [], links: { next } }) };
    await assert.rejects(inspectApple({ bundle, version: '1.2.3', build: '42' }, { reader }), /pagination/);
  }
});
