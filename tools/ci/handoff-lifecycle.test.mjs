import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iosExport, ios } from './commands/ios.mjs';
import { parseConfig } from './lib/config.mjs';
import { sendHandoffDelta } from './lib/handoff.mjs';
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
  const manifest = { schema: 2, project: { slug: 'fixture', name: 'Fixture' }, version: { read: 'exit 91', bump: 'exit 92' }, ios: { bundle: 'fixture.app', export: 'mkdir -p "$HUB_OUT/ios/tree"; printf exact-export > "$HUB_OUT/ios/tree/input"; tar -czf "$HUB_OUT/ios/private.tgz" -C "$HUB_OUT/ios/tree" .; printf \'{"version":"1.2.3","distribution":"private"}\' > "$HUB_OUT/ios/private.json"', archive: 'private.tgz', receipt: 'private.json', device: 'tar -xzf "$HUB_OUT/ios/private.tgz" -C "$HUB_OUT/ios"; cp "$HUB_OUT/ios/input" "$HUB_OUT/ios/device.ipa"', device_artifact: 'device.ipa' } };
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
  const generation = join(root, devices.mac.handoff_dir, '.v2/owner-app/123/1', receipt.handoff.generation_id);
  mkdirSync(generation, { recursive: true });
  copyFileSync(join(exportOut, 'ios/private.tgz'), join(generation, 'private.tgz'));
  copyFileSync(join(exportOut, 'ios/private.json'), join(generation, 'private.json'));
  // Simulate the tarball fallback in the trusted producer receipt, then run the
  // actual consumer successfully with device/inspection boundaries faked.
  receipt.handoff.archives = [{ name: 'private.tgz', mode: 'tgz' }];
  writeFileSync(join(macOut, 'ios/hub-receipt-ios-export.json'), JSON.stringify(receipt));
  const boundaries = { inspect: () => ({ bundle: 'fixture.app', version: '1.2.3', build: '1', signer: 'fixture-signer', profile: { name: 'fixture' }, app: 'fixture.app' }), ipadFactory: () => ({ find: () => ({ tunnel: 'connected' }), installed: () => null }), linkNow: () => ({ link: 'metered' }) };
  const mac = { ...cfg, command: 'ios', out: macOut };
  const base = join(root, devices.mac.handoff_dir);
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const paths = ['1', '2', '3', '4'].map(run => join(base, '.v2/delorenj-gruvato', run, '1', id));
  const old = Date.now() - 33 * 24 * 60 * 60_000;
  for (const path of paths) { mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'payload'), 'fixture'); utimesSync(path, new Date(old), new Date(old)); }
  const states = { 1: { status: 'completed', conclusion: 'failure', createdMs: old, endedMs: old }, 2: { status: 'queued' }, 3: null, 4: { status: 'completed', conclusion: 'success', createdMs: old, endedMs: Date.now() } };
  await assert.rejects(ios(mac, { env, home: root, runner: writer, log: () => {}, ...boundaries, inspect: () => { throw new Error('inspection failed'); }, retentionStateOf: () => null }), /inspection failed/);
  assert.equal(existsSync(generation), true, 'failed consumer keeps producer handoff');
  await ios(mac, { env, home: root, runner: writer, log: () => {}, retentionStateOf: (full, run) => { assert.equal(full, 'delorenj/gruvato'); return states[run]; }, ...boundaries });
  assert.deepEqual(paths.map(existsSync), [false, true, true, true]);
  assert.equal(readFileSync(join(macOut, 'ios/device.ipa'), 'utf8'), 'exact-export');
  // Model a later composite publication failure. The production consumer must
  // have removed its own inputs before the rerun recovers the exact bytes.
  assert.equal(existsSync(generation), false);
  const retry = { ...env, GITHUB_RUN_ATTEMPT: '2' };
  const reader = (cmd, args) => {
    assert.equal(cmd, 'rsync');
    const remote = args.at(-2);
    assert.match(remote, /owner-app\/123\/1\//);
    copyFileSync(join(custody, 'owner-app/123/1', remote.split('/').at(-1)), args.at(-1));
    return '';
  };
  await ios(mac, { env: retry, home: root, runner: reader, log: () => {}, ...boundaries });
  assert.equal(readFileSync(join(macOut, 'ios/device.ipa'), 'utf8'), 'exact-export');
  assert.ok(readFileSync(join(macOut, 'ios/private.tgz')).equals(readFileSync(join(exportOut, 'ios/private.tgz'))));
  assert.equal(existsSync(join(custody, 'owner-app/123/1/private.tgz')), true);
  writeFileSync(join(custody, 'owner-app/123/1/private.tgz'), 'corrupt');
  await assert.rejects(ios(mac, { env: retry, home: root, runner: reader, log: () => {}, ...boundaries }), /recovered export digest mismatch: private.tgz/);
});

test('uncertain writes to incoming never trigger publish or retry', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hub-incoming-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'tree'); mkdirSync(source); writeFileSync(join(source, 'x'), 'payload');
  const archive = join(root, 'private.tgz');
  assert.equal(spawnSync('tar', ['-czf', archive, '-C', source, '.']).status, 0);
  const receipt = join(root, 'private.json'); writeFileSync(receipt, '{}');
  for (const fail of ['clone', 'receipts']) {
    const calls = [];
    const runner = (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'tar') { const p = spawnSync(cmd, args); if (p.status !== 0) throw Error('tar failed'); return ''; }
      if ((fail === 'clone' && cmd === 'ssh' && args.at(-1).includes('cp -cR')) || (fail === 'receipts' && cmd === 'rsync' && args.includes(receipt))) throw new Error('remote outcome unknown');
      return 'Total bytes sent: 1\nTotal bytes received: 1\n';
    };
    await assert.rejects(sendHandoffDelta({ host: 'hub-mac', base: 'handoff', cache: 'cache', archives: [{ name: 'private.tgz', tgz: archive }], receipts: [receipt], unpackInto: join(root, 'unpack'), env: { GITHUB_REPOSITORY: 'owner/app', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' }, generation: true, runner, log: () => {}, retryOptions: { sleep: () => {} } }), /remote outcome unknown/);
    assert.equal(calls.filter(([cmd, args]) => cmd === 'ssh' && args.at(-1).includes("mv '")).length, 0);
    assert.equal(calls.filter(([cmd, args]) => fail === 'clone' ? cmd === 'ssh' && args.at(-1).includes('cp -cR') : cmd === 'rsync' && args.includes(receipt)).length, 1);
  }
});
