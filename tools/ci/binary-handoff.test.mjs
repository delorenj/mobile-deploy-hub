import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermetic } from './test-fixtures.mjs';
import { consumeBinary, publishBinary } from './binary-handoff.mjs';

hermetic();
const identity = { repo: 'owner/app', run: '123', attempt: 1, handoff: 'play-readback-apk', dispatch_sha: 'a'.repeat(40), build_sha: 'b'.repeat(40), hub_ref: 'v1.2.3', hub_sha: 'c'.repeat(40), policy_sha256: 'd'.repeat(64), lane: 'play-readback', version: '123' };
const { attempt: _, ...fields } = identity;
const expected = { ...fields, currentAttempt: 1 };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'binary-handoff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'app-123-universal.apk');
  const bytes = Buffer.alloc(17 * 1024 * 1024 + 37, 0x71);
  bytes.write('APK fixture', 0);
  await writeFile(source, bytes);
  const directory = join(root, 'output'); await mkdir(directory);
  const objects = new Map();
  const store = { async create(key, value) { if (objects.has(key)) throw Error('exists'); objects.set(key, Buffer.from(value)); }, async read(key) { if (!objects.has(key)) throw Error('missing'); return objects.get(key); } };
  return { root, source, bytes, directory, objects, store };
}

test('separate authenticated object restores an APK larger than the receipt limit', async t => {
  const f = await fixture(t);
  const published = await publishBinary({ identity, path: f.source, store: f.store });
  assert.equal(published.file.bytes, f.bytes.length);
  assert.equal(published.file.sha256, createHash('sha256').update(f.bytes).digest('hex'));
  const path = await consumeBinary({ ...published, expected, directory: f.directory, store: f.store });
  assert.deepEqual(await readFile(path), f.bytes);
});

test('missing, denied, tampered, wrong-run and wrong receipt metadata fail without a file', async t => {
  const f = await fixture(t);
  const published = await publishBinary({ identity, path: f.source, store: f.store });
  const key = [...f.objects.keys()][0], object = f.objects.get(key);
  const consume = (options = {}) => consumeBinary({ ...published, expected, directory: f.directory, store: f.store, ...options });
  await assert.rejects(consume({ expected: { ...expected, run: '124' } }), /identity/);
  await assert.rejects(consume({ file: { ...published.file, sha256: 'f'.repeat(64) } }), /metadata mismatch/);
  await assert.rejects(consume({ file: { ...published.file, name: '../app.apk' } }), /metadata/);
  f.objects.set(key, Buffer.from('tampered'));
  await assert.rejects(consume(), /mismatched/);
  f.objects.delete(key);
  await assert.rejects(consume(), /missing/);
  f.objects.set(key, object);
  await assert.rejects(consume({ store: { read: async () => { throw Error('denied'); } } }), /denied/);
  await assert.rejects(readFile(join(f.directory, published.file.name)), { code: 'ENOENT' });
});

test('refuses symlink input, oversized input and an existing destination', async t => {
  const f = await fixture(t);
  const sourceLink = join(f.root, 'link.apk'); await symlink(f.source, sourceLink);
  await assert.rejects(publishBinary({ identity, path: sourceLink, store: f.store }));
  const large = join(f.root, 'large.apk'); await writeFile(large, ''); await truncate(large, 512 * 1024 * 1024 + 1);
  await assert.rejects(publishBinary({ identity, path: large, store: f.store }), /bounded/);
  const published = await publishBinary({ identity, path: f.source, store: f.store });
  const dirLink = join(f.root, 'output-link'); await symlink(f.directory, dirLink);
  await assert.rejects(consumeBinary({ ...published, expected, directory: dirLink, store: f.store }), /unsafe destination/);
  const destination = join(f.directory, published.file.name); await symlink(f.source, destination);
  await assert.rejects(consumeBinary({ ...published, expected, directory: f.directory, store: f.store }), { code: 'EEXIST' });
  assert.deepEqual(await readFile(f.source), f.bytes);
});
