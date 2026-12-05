import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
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
