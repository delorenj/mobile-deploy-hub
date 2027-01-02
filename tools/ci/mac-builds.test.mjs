import test from 'node:test';
import assert from 'node:assert/strict';
import { readMacPointers, validateMacPointer } from './lib/mac-builds.mjs';
import { indexData, indexPage } from './lib/pages.mjs';
import { loadPolicy, parsePolicy } from './lib/policy.mjs';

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
test('only a registered Mac app has a pointer', () => {
  assert.throws(() => validateMacPointer(policy, 'constructor', { ...pointer, slug: 'constructor', url: pointer.url.replaceAll('demo', 'constructor') }));
});
test('the desktop block is strict', () => {
  const { policy: real } = loadPolicy();
  const parse = desktop => parsePolicy(JSON.stringify({ ...real, desktop }));
  const entry = policy.desktop.demo;
  assert.deepEqual(parse({ demo: entry }).desktop, { demo: entry });
  const { desktop: _, ...mobile } = real;
  assert.deepEqual(parsePolicy(JSON.stringify(mobile)), mobile);
  const bad = {
    'the slug of a mobile app': { [Object.values(real.apps)[0].slug]: entry },
    'a reserved slug': { constructor: entry },
    'a list for a repo': { demo: { ...entry, repo: ['x/y'] } },
    'a blank name': { demo: { ...entry, name: ' ' } },
    'a list for a bundle': { demo: { ...entry, mac: { ...entry.mac, bundle: ['x.y'] } } },
    'a number for a team': { demo: { ...entry, mac: { ...entry.mac, team: 1234567890 } } },
    'an extra key': { demo: { ...entry, more: 1 } },
    'no object': [],
  };
  for (const [what, desktop] of Object.entries(bad)) assert.throws(() => parse(desktop), /desktop/, what);
});
test('unreadable Mac pointers do not stop index rendering', async () => {
  assert.deepEqual(await readMacPointers(policy, async () => { throw new Error('unavailable'); }), []);
});
