import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPolicy } from './ci/lib/policy.mjs';
import { publishMac } from './publish-mac.mjs';

 test('Mac publishing retains index, rejects conflicts and downgrades, and prunes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mac-build-test-'));
  try {
    const { policy } = loadPolicy();
    const objects = new Map();
    const dmg = join(dir, 'app.dmg');
    const file = Buffer.alloc(600); file.write('koly', 88); writeFileSync(dmg, file);
    const s3 = { put: (path, key) => objects.set(key, Buffer.from(file)), putText: (text, key) => objects.set(key, Buffer.from(text)), list: prefix => [...objects.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })), remove: key => objects.delete(key) };
    const read = async key => objects.has(key) ? objects.get(key).toString() : null;
    const readBytes = async key => objects.get(key) ?? null;
    const publicBytes = async url => objects.get(url.slice(policy.delivery.s3.public.length + 1));
    const lock = async (name, fn) => { assert.equal(name, 's3-index'); return fn(); };
    const input = { policy, slug: 'wingman', dmg, version: '1.2.3', build: 1, commit: 'a'.repeat(40), arch: 'arm64', min_macos: '13.0', s3, read, readBytes, publicBytes, lock };
    await publishMac(input);
    let pointerReads = 0;
    await publishMac({ ...input, read: async key => {
      if (key === 'wingman/mac/latest.json' && ++pointerReads > 1) throw new Error('transient pointer failure');
      return read(key);
    } });
    assert.equal(pointerReads, 1);
    assert.match(objects.get('index.html').toString(), /Download for Mac/);
    const prior = objects.get('wingman/mac/latest.json');
    objects.set('wingman/mac/latest.json', Buffer.from('{invalid'));
    await assert.rejects(publishMac(input));
    objects.set('wingman/mac/latest.json', prior);
    assert.equal(JSON.parse(objects.get('index.json')).desktop[0].slug, 'wingman');
    await publishMac(input);
    await assert.rejects(publishMac({ ...input, version: '1.2.2' }), /older/);
    const changed = Buffer.from(file); changed[0] = 1; writeFileSync(dmg, changed);
    await assert.rejects(publishMac(input), /different bytes/);
    // The fake writer uses the original bytes, so restore them for the next build.
    writeFileSync(dmg, file);
    await publishMac({ ...input, build: 2 });
    assert.equal([...objects.keys()].filter(key => key.endsWith('.dmg')).length, 1);
    writeFileSync(dmg, Buffer.alloc(600));
    await assert.rejects(publishMac({ ...input, build: 3 }), /koly/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
