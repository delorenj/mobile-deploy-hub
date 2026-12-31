import test from 'node:test';
import assert from 'node:assert/strict';
import { findInstalled } from './android-installed.mjs';

const devices = { android: { serial: 'SERIAL', model: 'Model' } };
const wrapped = (status, diagnostic = '') => new Error(`adb -s SERIAL shell dumpsys failed (exit ${status})${diagnostic ? `\n${diagnostic}\n` : ''}`);
const offline = () => wrapped(255, 'adb: error: device offline');
const quiet = () => {};

function fixture({ reconnectAt = 0, first = offline(), second = null } = {}) {
  let clock = 0, reads = 0;
  const adb = {
    startServer: async () => {},
    devices: async () => reads && clock < reconnectAt ? [] : [{ id: 'SERIAL', state: 'device' }],
    prop: async (id, name) => name === 'ro.serialno' ? 'SERIAL' : 'Model',
    installed: async () => { reads++; if (reads === 1) throw first; if (second) throw second; return { versionCode: 4, versionName: '0.2.1' }; },
  };
  const options = { waitMs: 15000, pollMs: 1000, now: () => clock, sleep: async ms => { clock += ms; }, log: quiet };
  return { adb, options, time: () => clock, reads: () => reads };
}

test('reconnect just before 15 seconds is read again; permanent absence is pending at the deadline', async () => {
  for (const [at, present] of [[14000, true], [Infinity, false]]) {
    const f = fixture({ reconnectAt: at });
    if (present) {
      const result = await findInstalled(f.adb, devices, 'io.example.app', f.options);
      assert.equal(result.installed.versionCode, 4);
      assert.equal(f.time(), 14000);
      assert.equal(f.reads(), 2);
    } else {
      await assert.rejects(findInstalled(f.adb, devices, 'io.example.app', f.options), { code: 'HUB_PHONE_AWAY', reason: 'absent' });
      assert.equal(f.time(), 15000);
      assert.equal(f.reads(), 1);
    }
  }
});

test('retry read recognizes only supported link evidence; mixed or explicit faults stay faults', async () => {
  for (const [error, away] of [[offline(), true], [wrapped(255, 'remote shell failure: storage I/O error'), false], [wrapped(255, 'adb: error: device offline\nPermission Denial'), false], [wrapped(255), false]]) {
    const f = fixture({ second: error });
    await assert.rejects(findInstalled(f.adb, devices, 'io.example.app', f.options), e => away ? e.code === 'HUB_PHONE_AWAY' && e.reason === 'dropped' : e === error);
    assert.equal(f.reads(), 2);
  }
});

test('silent 255 uses read-only liveness; server failure, cancellation and wrong identity are never away', async () => {
  const missing = fixture({ first: wrapped(255), reconnectAt: 1000 });
  assert.equal((await findInstalled(missing.adb, devices, 'io.example.app', missing.options)).installed.versionCode, 4);
  assert.equal(missing.time(), 1000);

  const broken = fixture({ first: wrapped(255) });
  let calls = 0;
  broken.adb.devices = async () => { if (++calls === 1) return [{ id: 'SERIAL', state: 'device' }]; throw new Error('adb server broken'); };
  await assert.rejects(findInstalled(broken.adb, devices, 'io.example.app', broken.options), /adb server broken/);

  const abort = new AbortController();
  const cancelled = fixture();
  cancelled.adb.installed = async () => { abort.abort(); throw offline(); };
  await assert.rejects(findInstalled(cancelled.adb, devices, 'io.example.app', { ...cancelled.options, signal: abort.signal }), { name: 'AbortError' });

  const wrong = fixture();
  wrong.adb.prop = async (id, name) => name === 'ro.serialno' ? 'SERIAL' : wrong.reads() ? 'Wrong' : 'Model';
  await assert.rejects(findInstalled(wrong.adb, devices, 'io.example.app', wrong.options), /not Model/);
});
