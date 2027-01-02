import test from 'node:test';
import assert from 'node:assert/strict';
import { readMacPointers, validateMacPointer } from './lib/mac-builds.mjs';
import { indexData, indexPage } from './lib/pages.mjs';

const policy = { desktop: { demo: { name: 'Demo', repo: 'test/demo', mac: { bundle: 'test.demo', team: 'ABCDEFGHIJ' } } }, delivery: { s3: { public: 'https://example.test/builds' } } };
const pointer = { slug: 'demo', name: 'Demo', version: '1.2.3', build: 4, bytes: 1024, sha256: 'a'.repeat(64), commit: 'b'.repeat(40), min_macos: '13.0', arch: 'arm64', updated_at: '2027-01-01T00:00:00Z', url: 'https://example.test/builds/demo/mac/1.2.3/demo-1.2.3-4.dmg' };
test('Mac pointer and root cards', () => {
  assert.deepEqual(validateMacPointer(policy, 'demo', pointer), pointer);
  assert.equal(validateMacPointer(policy, 'demo', { ...pointer, name: 'Former name' }).name, 'Demo');
  assert.throws(() => validateMacPointer(policy, 'demo', { ...pointer, url: 'https://evil.test/x' }));
  assert.deepEqual(indexData([], { desktop: [pointer] }).desktop, [pointer]);
  assert.match(indexPage([], { desktop: [pointer] }), /Download for Mac/);
  assert.match(indexPage([], { desktop: [pointer] }), /Apple silicon, macOS 13.0 or later/);
});
test('unreadable Mac pointers do not stop index rendering', async () => {
  assert.deepEqual(await readMacPointers(policy, async () => { throw new Error('unavailable'); }), []);
});
