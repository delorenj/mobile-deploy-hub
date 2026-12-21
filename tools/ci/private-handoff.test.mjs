import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hermetic } from './test-fixtures.mjs';
import { signedHeaders } from './lib/sigv4.mjs';
import { createPrivateHandoffStore, handoffKey, readPrivateHandoff, writePrivateHandoff } from './lib/private-handoff.mjs';

hermetic();
const identity = Object.freeze({ repo: 'delorenj/tower-of-lost-things', run: '123', attempt: 1, handoff: 'ios-out', dispatch_sha: 'a'.repeat(40), build_sha: 'b'.repeat(40), hub_ref: 'v1.2.3', hub_sha: 'c'.repeat(40), policy_sha256: 'd'.repeat(64), lane: 'ios', version: '1.2.3' });
const creds = { access: 'test-access', secret: 'test-secret-not-live' };
const now = new Date('2026-12-01T00:00:00Z');
const sha = b => createHash('sha256').update(b).digest('hex');

function fixture() {
  const objects = new Map(), calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    assert.equal(new URL(url).origin, 'http://127.0.0.1:9012');
    const body = init.body;
    const extra = init.method === 'PUT' ? { 'if-none-match': '*', 'content-type': 'application/octet-stream', 'cache-control': 'private, no-store' } : { 'cache-control': 'no-store' };
    assert.deepEqual(init.headers, signedHeaders({ credentials: creds, url, method: init.method, now, extra, ...(body ? { payload: sha(body) } : {}) }));
    assert.equal(init.redirect, 'error');
    if (init.method === 'PUT') {
      if (objects.has(url)) return new Response(null, { status: 412 });
      objects.set(url, Buffer.from(body));
      return new Response(null, { status: 200 });
    }
    return objects.has(url) ? new Response(objects.get(url), { status: 200 }) : new Response(null, { status: 404 });
  };
  const store = createPrivateHandoffStore({ credentials: creds, fetchImpl, now: () => now });
  return { store, objects, calls, fetchImpl };
}
const write = (store, id = identity, bytes = Buffer.from('private bytes')) => writePrivateHandoff({ identity: id, bytes, store });
const read = (store, expectedDigest, id = identity) => readPrivateHandoff({ identity: id, expectedDigest, store });

test('signed private producer and consumer round trip exact identity and bytes', async () => {
  const f = fixture(); const data = Buffer.from([0, 1, 2, 255]);
  const record = await write(f.store, identity, data);
  assert.match(record.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(await read(f.store, record.sha256), data);
  assert.deepEqual(f.calls.map(c => c.init.method), ['PUT', 'GET']);
  assert.match(f.calls[0].url, /\/builds\/\.private-handoffs\/v1\//);
  assert.equal(f.calls[0].init.headers['if-none-match'], '*');
  assert.equal(f.calls[0].init.headers['x-amz-content-sha256'], record.sha256);
  assert.match(f.calls[0].init.headers.authorization, /SignedHeaders=.*if-none-match/);
  assert.equal(f.calls[0].init.headers['cache-control'], 'private, no-store');
});

test('only completed 200 PUT and full 200 GET return evidence; other 2xx fail closed', async () => {
  const f = fixture();
  const receipt = await write(f.store);
  const object = f.objects.get(f.calls[0].url);
  assert.deepEqual(await read(f.store, receipt.sha256), Buffer.from('private bytes'));
  for (const status of [201, 202, 203, 204, 205, 206, 207, 208, 226]) {
    for (const method of ['PUT', 'GET']) {
      const calls = [];
      const store = createPrivateHandoffStore({ credentials: creds, fetchImpl: async (url, init) => {
        calls.push({ url, method: init.method });
        return new Response([204, 205].includes(status) ? null : object, { status });
      } });
      const operation = method === 'PUT' ? write(store) : read(store, receipt.sha256);
      await assert.rejects(operation, error => error.message.includes(`${method} refused (${status})`) && (method !== 'PUT' || error.message.includes('write outcome not confirmed')));
      assert.deepEqual(calls.map(call => call.method), [method], `${method} ${status} must not fall back`);
    }
  }
});

test('one winner for concurrent and repeated creates; other attempts isolated', async () => {
  const f = fixture();
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => write(f.store, identity, Buffer.from(String(i)))));
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(results.filter(x => x.status === 'rejected').length, 7);
  await assert.rejects(write(f.store), /412/);
  const second = { ...identity, attempt: 2 };
  const secondReceipt = await write(f.store, second, Buffer.from('two'));
  assert.deepEqual(await read(f.store, secondReceipt.sha256, second), Buffer.from('two'));
  await assert.rejects(read(f.store, results.find(x => x.status === 'fulfilled').value.sha256, second), /mismatched/);
  assert.notEqual(handoffKey(identity), handoffKey(second));
});

test('missing, tampered bytes, invalid provenance and identity changes fail closed', async () => {
  const f = fixture(); const r = await write(f.store); const url = f.calls[0].url;
  for (const [name, value] of Object.entries({ repo: 'other/repo', run: '124', attempt: 2, handoff: 'other', dispatch_sha: 'e'.repeat(40), build_sha: 'e'.repeat(40), hub_ref: 'v1.2.4', hub_sha: 'e'.repeat(40), policy_sha256: 'e'.repeat(64), lane: 'android', version: '1.2.4' })) {
    await assert.rejects(read(f.store, r.sha256, { ...identity, [name]: value }), undefined, name);
  }
  await assert.rejects(read(f.store, undefined), /authenticated digest/);
  await assert.rejects(read(f.store, '0'.repeat(64)), /mismatched/);
  const stored = f.objects.get(url); const modified = Buffer.from(stored); modified[modified.length - 1] ^= 1; f.objects.set(url, modified);
  await assert.rejects(read(f.store, r.sha256), /mismatched/);
  await assert.rejects(read(f.store, sha(modified)), /content integrity/);
  f.objects.delete(url);
  await assert.rejects(read(f.store, r.sha256), /404/);
});

test('object authenticated for a different identity cannot be substituted', async () => {
  const f = fixture(); const other = { ...identity, build_sha: 'e'.repeat(40) };
  const r = await write(f.store, other);
  await assert.rejects(read(f.store, r.sha256), /identity mismatch/);
});

test('unauthorized and transport failures stop without fallback or secret disclosure', async () => {
  for (const status of [401, 403, 500]) {
    const calls = [];
    const store = createPrivateHandoffStore({ credentials: creds, fetchImpl: async (...args) => { calls.push(args); return new Response(null, { status }); } });
    await assert.rejects(write(store), new RegExp(`${status}`));
    await assert.rejects(read(store, 'a'.repeat(64)), new RegExp(`${status}`));
    assert.equal(calls.length, 2);
  }
  const store = createPrivateHandoffStore({ credentials: creds, fetchImpl: async () => { throw new Error(creds.secret); } });
  await assert.rejects(write(store), error => /transport failure/.test(error.message) && !error.message.includes(creds.secret));
  await assert.rejects(read(store, 'a'.repeat(64)), /transport failure/);
  const broken = createPrivateHandoffStore({ credentials: creds, fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: { async *[Symbol.asyncIterator]() { throw new Error('connection lost'); } } }) });
  await assert.rejects(read(broken, 'a'.repeat(64)), /GET transport failure/);
});

test('rejects malformed identity, unsafe config and missing credentials before I/O', async () => {
  const f = fixture();
  for (const patch of [{ repo: '../x' }, { run: '01' }, { attempt: 0 }, { handoff: '..' }, { lane: '../x' }, { hub_ref: 'v1' }, { build_sha: 'x' }, { policy_sha256: 'x' }, { extra: 'x' }]) {
    await assert.rejects(write(f.store, { ...identity, ...patch }), /identity/);
  }
  assert.equal(f.calls.length, 0);
  assert.throws(() => createPrivateHandoffStore(), /credentials/);
  assert.throws(() => createPrivateHandoffStore({ policy: {}, credentials: creds }), /unsupported store option/);
  await assert.rejects(f.store.read('gruvato/latest.json'), /private key/);
});
