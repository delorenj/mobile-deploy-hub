import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { signerMigrationGuidance } from './lib/signer-migration.mjs';
import { loadDevices } from './lib/devices.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLease, releaseLease } from './lib/lock.mjs';
import { guardedUninstall } from './signer-migration-guard.mjs';

const base = { lock: 'res-holocene-auto', id: 'run-123-abcdef12', host: '127.0.0.1', port: 5060, serial: 'emulator-5554', pkg: 'io.automaticai.holocene' };
const env = { HUB_LEASE_ID: base.id, ANDROID_SERIAL: base.serial, ANDROID_ADB_SERVER_PORT: '5060' };
const nowMs = Date.parse('2026-12-05T17:00:00Z');
const owned = () => ({ lease_id: base.id, expires_at: new Date(nowMs + 600_000).toISOString() });

for (const [name, options] of [
  ['expired', { expires_at: new Date(nowMs - 1).toISOString() }],
  ['near expiry', { expires_at: new Date(nowMs + 29_000).toISOString() }],
  ['different owner', { lease_id: 'competing-holder' }],
  ['no owner', null],
]) {
  test(`operator guard refuses ${name} before invoking adb`, async () => {
    let spawned = 0;
    await assert.rejects(guardedUninstall({ ...base, env, now: () => nowMs,
      lease: () => options === null ? null : { ...owned(), ...options },
      spawnImpl: () => { spawned++; throw Error('unsafe spawn'); },
    }), /not live and owned/);
    assert.equal(spawned, 0);
  });
}

test('operator guard rejects a wrong exported routing or remote ADB server', async () => {
  for (const change of [{ env: { ...env, ANDROID_SERIAL: 'other-device' } }, { host: 'other-adb.example.invalid' }, { env: { ...env, HUB_LEASE_ID: 'competing-holder' } }]) {
    await assert.rejects(guardedUninstall({ ...base, env, now: () => nowMs, lease: owned,
      spawnImpl: () => { throw Error('unsafe spawn'); }, ...change }), /not live and owned/);
  }
});

test('operator guard runs exactly one target-scoped uninstall while live and aborts on ownership loss', async () => {
  let held = owned();
  const child = new EventEmitter();
  child.pid = 987654321;
  child.kill = () => { child.emit('close', null); return true; };
  const calls = [];
  const ongoing = guardedUninstall({ ...base, env, now: () => nowMs, lease: () => held,
    spawnImpl: (binary, args, options) => { calls.push({ binary, args, options }); return child; } });
  assert.deepEqual(calls.map(({ binary, args }) => [binary, args]), [['adb', ['-H', '127.0.0.1', '-P', '5060', '-s', 'emulator-5554', 'uninstall', 'io.automaticai.holocene']]]);
  assert.equal(calls[0].options.detached, true);
  held = { ...held, lease_id: 'competing-holder' };
  await assert.rejects(ongoing, /Lease was lost/);
});

test('operator guard uses the real Resource lock: reclaimed owner and competing holder forbid a late uninstall', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-migration-owner-'));
  const localEnv = { ...env, HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events') };
  let spawned = 0;
  try {
    const first = await acquireLease(base.lock, { env: localEnv, id: base.id, holder: 'operator', why: 'guard fixture', forMs: 60_000, log() {} });
    assert.equal(first.lease_id, base.id);
    releaseLease(base.lock, base.id, { env: localEnv });
    await acquireLease(base.lock, { env: localEnv, id: 'competing-holder', holder: 'other deploy', why: 'competing holder', forMs: 60_000, log() {} });
    await assert.rejects(guardedUninstall({ ...base, env: localEnv, spawnImpl: () => { spawned++; throw Error('unsafe'); } }), /not live and owned/);
    assert.equal(spawned, 0);
  } finally { releaseLease(base.lock, 'competing-holder', { env: localEnv }); rmSync(root, { recursive: true, force: true }); }
});
test('generated command through installed current symlink runs actual guard and ADB before retry', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hub-migration-symlink-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'); mkdirSync(bin);
  const installed = join(root, '.local/share/mobile-deploy-hub'); mkdirSync(installed, { recursive: true });
  symlinkSync(new URL('../../', import.meta.url).pathname, join(installed, 'current'));
  const log = join(root, 'calls');
  const script = (name, source) => { const file = join(bin, name); writeFileSync(file, `#!${process.execPath}\n${source}`); chmodSync(file, 0o755); };
  const deviceUrl = pathToFileURL(new URL('../device/hub-device.mjs', import.meta.url).pathname).href;
  const target = loadDevices({}).android_targets[base.lock];
  script('hub-device', `import { main } from ${JSON.stringify(deviceUrl)}; import { appendFileSync } from 'node:fs'; appendFileSync(process.env.MIGRATION_LOG+'.hub','args='+JSON.stringify(process.argv.slice(2))+'\\n');process.exitCode = await main(process.argv.slice(2), { env: process.env, adbFactory: () => ({ startServer(){}, devices: () => [{id:'emulator-5554',state:'device'}], avd: () => ${JSON.stringify(target.avd)}, feature: () => 'true', currentUser: () => ${target.user}, prop: (_id,key) => key === 'ro.serialno' ? 'emulator-5554' : ${JSON.stringify(target.model)} }) }); appendFileSync(process.env.MIGRATION_LOG+'.hub','code='+process.exitCode+'\\n');`);
  script('adb', `import { appendFileSync } from 'node:fs'; appendFileSync(process.env.MIGRATION_LOG, 'adb '+process.argv.slice(2).join(' ')+'\\n');`);
  // Retry is a fake boundary; the guard runs via the installed symlink with the real Node binary.
  const route = { lock: base.lock, adb_id: base.serial, adb_host: base.host, adb_port: target.adb_port, android_user: target.user };
  const command = signerMigrationGuidance('holocene-auto', { target: route, package: base.pkg }).command;
  const localEnv = { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_QA_DEVICES: join(root, 'qa.json'), MIGRATION_LOG: log, HUB_DEVICE_POLL_MS: '5' };
  writeFileSync(localEnv.HUB_QA_DEVICES, '{"schema":1,"devices":[]}');
  const retryBoundary = 'node() { case "$1" in */tools/catchup/catchup.mjs) shift; printf "retry %s\\n" "$*" >> "$MIGRATION_LOG";; *) command node "$@";; esac; };\n';
  assert.ok(command.includes('node "$HOME/.local/share/mobile-deploy-hub/current/tools/catchup/catchup.mjs" retry'));
  const denied = spawnSync('/bin/sh', ['-c', retryBoundary + command], { input: 'NO\n', env: localEnv, encoding: 'utf8' });
  assert.notEqual(denied.status, 0);
  assert.equal(existsSync(log), false);
  const yes = spawnSync('/bin/sh', ['-c', retryBoundary + command], { input: 'DELETE\n', env: localEnv, encoding: 'utf8', timeout: 20_000 });
  assert.equal(yes.status, 0, yes.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    `adb -H 127.0.0.1 -P ${target.adb_port} -s emulator-5554 uninstall ${base.pkg}`,
    'retry retry holocene-auto android',
  ]);
});
test('operator guard returns success only while same owner remains live at readback', async () => {
  const child = new EventEmitter(); child.pid = 987654322;
  const done = guardedUninstall({ ...base, env, now: () => nowMs, lease: owned, spawnImpl: () => child });
  child.emit('close', 0);
  await done;
  let held = owned();
  const child2 = new EventEmitter(); child2.pid = 987654323;
  const refused = guardedUninstall({ ...base, env, now: () => nowMs, lease: () => held, spawnImpl: () => child2 });
  held = { ...held, lease_id: 'competing-holder' };
  child2.emit('close', 0);
  await assert.rejects(refused, /Lease was lost/);
});
