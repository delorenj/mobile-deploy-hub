import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iosExport, ios } from './commands/ios.mjs';
import { parseConfig } from './lib/config.mjs';
import { hermetic } from './test-fixtures.mjs';

hermetic();
const repo = fileURLToPath(new URL('../..', import.meta.url));

test('actual iosExport saves its producer-attempt bytes and ios retry receives them', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hub-lifecycle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const exportOut = join(root, 'export-out'), macOut = join(root, 'mac-out'), custody = join(root, 'custody');
  const env = { ...process.env, HOME: root, GITHUB_REPOSITORY: 'owner/app', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'a'.repeat(40), HUB_REF: 'v1.2.110', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events') };
  const devices = JSON.parse(readFileSync(join(repo, 'tools/ci/devices.json')));
  devices.mac.min_free_gib = 0.000001;
  writeFileSync(join(root, 'devices.json'), JSON.stringify(devices)); env.HUB_DEVICES = join(root, 'devices.json');
  const manifest = { schema: 2, project: { slug: 'fixture', name: 'Fixture' }, version: { read: 'exit 91', bump: 'exit 92' }, ios: { bundle: 'fixture.app', export: 'mkdir -p "$HUB_OUT/ios/tree"; printf exact-export > "$HUB_OUT/ios/tree/input"; tar -czf "$HUB_OUT/ios/private.tgz" -C "$HUB_OUT/ios/tree" .; printf \'{"version":"1.2.3","distribution":"private"}\' > "$HUB_OUT/ios/private.json"', archive: 'private.tgz', receipt: 'private.json', device: 'exit 94', device_artifact: 'app.xcarchive' } };
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest));
  const cfg = { ...parseConfig(['ios-export', '--manifest', 'manifest.json', '--out', exportOut, '--version', '1.2.3', '--build-sha', 'b'.repeat(40), '--dry-handoff', 'true'], env), cwd: root };
  const writer = (cmd, args) => {
    if (cmd === 'tar') { const p = spawnSync(cmd, args, { encoding: 'utf8' }); if (p.status !== 0) throw new Error(p.stderr); return p.stdout; }
    if (cmd === 'ssh' || cmd === 'rsync') return 'Total bytes sent: 1\nTotal bytes received: 1\n';
    throw new Error(`unexpected ${cmd}`);
  };
  await iosExport(cfg, { env, runner: writer, custodyRoot: custody, log: () => {} });
  const receipt = JSON.parse(readFileSync(join(exportOut, 'ios/hub-receipt-ios-export.json')));
  assert.deepEqual(receipt.recovery, { schema: 2 });
  assert.ok(readFileSync(join(custody, 'owner-app/123/1/private.tgz')).equals(readFileSync(join(exportOut, 'ios/private.tgz'))));
  mkdirSync(join(macOut, 'ios'), { recursive: true });
  writeFileSync(join(macOut, 'ios/hub-receipt-ios-export.json'), JSON.stringify(receipt));
  const retry = { ...env, GITHUB_RUN_ATTEMPT: '2' };
  const mac = { ...cfg, command: 'ios', out: macOut };
  const reader = (cmd, args) => {
    assert.equal(cmd, 'rsync');
    const remote = args.at(-2);
    assert.match(remote, /owner-app\/123\/1\//);
    copyFileSync(join(custody, 'owner-app/123/1', remote.split('/').at(-1)), args.at(-1));
    return '';
  };
  await assert.rejects(ios(mac, { env: retry, home: root, runner: reader, log: () => {} }), /hook ios.device failed/);
  assert.ok(readFileSync(join(macOut, 'ios/private.tgz')).equals(readFileSync(join(exportOut, 'ios/private.tgz'))));
  assert.equal(existsSync(join(custody, 'owner-app/123/1/private.tgz')), true);
  writeFileSync(join(custody, 'owner-app/123/1/private.tgz'), 'corrupt');
  await assert.rejects(ios(mac, { env: retry, home: root, runner: reader, log: () => {} }), /recovered export digest mismatch: private.tgz/);
});
