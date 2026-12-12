import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { hermetic } from '../ci/test-fixtures.mjs';
import { verifyAndroidIdentity, verifyDeviceIdentity } from '../device/enroll-validation.mjs';
import { enrollDevice } from '../device/enroll.mjs';
import { handle } from './routes.mjs';

hermetic();
const at = Date.parse('2026-12-12T12:00:00Z');
const identity = { serial: 'ABC123', model: 'Pixel 9' };
const props = (serial = 'ABC123', model = 'Pixel 9') => `[ro.serialno]: [${serial}]\n[ro.product.model]: [${model}]\n[ro.product.manufacturer]: [Google]\n`;
function wire({ state = 'device', output = props(), failList = false, failRead = false, id = 'ABC123' } = {}) {
  const calls = [];
  return { calls, async devices() { calls.push('devices'); if (failList) throw Error('offline'); return state === null ? [] : [{ id, state }]; },
    async shell(target, command) { calls.push([target, command]); if (failRead) throw Error('unauthorized'); return output; } };
}
function context(adbWire, qaDevices = () => []) {
  const root = mkdtempSync(join(tmpdir(), 'identity-api-'));
  return { root, ctx: { env: { HOME: root, HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events') }, adbWire, qaDevices, now: () => at }, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const post = (ctx, body) => handle({ method: 'POST', url: '/identity/verify', body }, ctx);

test('fresh verification returns actual observed identity, no writes, and repeats the read', async () => {
  const adb = wire({ id: 'adb-ABC123-zz._adb-tls-connect._tcp' });
  const s = context(adb);
  try {
    for (let n = 0; n < 2; n++) {
      const answer = await post(s.ctx, { platform: 'android', ...identity });
      assert.equal(answer.status, 200); assert.equal(answer.headers['Cache-Control'], 'no-store');
      assert.deepEqual(answer.body, { outcome: 'verified', verified: true, checked_at: '2026-12-12T12:00:00.000Z', observed: { serial: 'ABC123', model: 'Pixel 9', manufacturer: 'Google' } });
    }
    assert.deepEqual(adb.calls, ['devices', ['adb-ABC123-zz._adb-tls-connect._tcp', 'getprop'], 'devices', ['adb-ABC123-zz._adb-tls-connect._tcp', 'getprop']]);
    assert.deepEqual(readdirSync(s.root), []);
  } finally { s.cleanup(); }
});

test('default runtime speaks the read-only protocol to the configured loopback server', async () => {
  const requests = []; const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = parseInt(buffer.subarray(0, 4).toString(), 16);
        if (buffer.length < 4 + length) break;
        const request = buffer.subarray(4, 4 + length).toString(); buffer = buffer.subarray(4 + length); requests.push(request);
        if (request === 'host:devices') { const data = 'ABC123\tdevice\n'; socket.end(`OKAY${Buffer.byteLength(data).toString(16).padStart(4, '0')}${data}`); }
        else if (request === 'host:transport:ABC123') socket.write('OKAY');
        else if (request === 'shell:getprop') socket.end(`OKAY${props()}`);
        else socket.destroy();
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const s = context(undefined);
  try {
    s.ctx.env.HUB_ADB_SERVER_PORT = String(server.address().port);
    const answer = await post(s.ctx, { platform: 'android', ...identity });
    assert.equal(answer.body.outcome, 'verified');
    assert.deepEqual(requests, ['host:devices', 'host:transport:ABC123', 'shell:getprop']);
    assert.deepEqual(readdirSync(s.root), []);
  } finally { s.cleanup(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
});

test('failures are distinct and never verified', async () => {
  for (const [options, outcome] of [
    [{ state: null }, 'unavailable'], [{ failList: true }, 'unavailable'], [{ state: 'offline' }, 'unavailable'],
    [{ state: 'unauthorized' }, 'unauthorized'], [{ state: 'no' }, 'unauthorized'],
    [{ failRead: true }, 'readback_failed'], [{ output: props('', 'Pixel 9') }, 'missing_fields'],
    [{ output: props('ABC123', '') }, 'missing_fields'], [{ output: props('OTHER', 'Pixel 9') }, 'identity_mismatch'],
    [{ output: props('ABC123', 'Pixel 8') }, 'identity_mismatch'],
  ]) {
    const adb = wire(options); const result = await verifyAndroidIdentity(identity, { wire: adb, now: () => at });
    assert.equal(result.outcome, outcome, JSON.stringify(options)); assert.equal(result.verified, false);
    assert.equal(result.checked_at, '2026-12-12T12:00:00.000Z');
  }
});

test('invalid and iOS requests never read; private QA remains redacted even in readback', async () => {
  const adb = wire({ output: props('SECRETQA', 'Pixel 9') }); const s = context(adb, () => [{ serial: 'SECRETQA' }]);
  try {
    for (const [body, outcome] of [[{ platform: 'ios' }, 'platform_unavailable'], [{ platform: 'android', model: 'Pixel 9' }, 'invalid_request'], [{ platform: 'android', ...identity, previous: { verified: true } }, 'invalid_request'], [{ platform: 'android', serial: 'secretqa', model: 'Pixel 9' }, 'unavailable'], [{ platform: 'android', serial: 'SECRETQA', model: 'Pixel 9' }, 'unavailable']]) {
      const result = await post(s.ctx, body); assert.equal(result.body.outcome, outcome); assert.equal(result.body.checked_at, null); assert.equal(result.body.verified, false);
    }
    assert.deepEqual(adb.calls, []);
    const result = await post(s.ctx, { platform: 'android', ...identity });
    assert.equal(result.body.outcome, 'unavailable'); assert.ok(!JSON.stringify(result.body).includes('SECRETQA'));
    assert.deepEqual(readdirSync(s.root), []);
  } finally { s.cleanup(); }
});

test('successful preliminary read does not substitute for enrollment verification', async () => {
  const adb = wire(); const s = context(adb); let writes = 0; let checks = 0;
  try {
    assert.equal((await post(s.ctx, { platform: 'android', ...identity })).body.verified, true);
    const result = await enrollDevice({ name: 'pixel', identity, verify: true, holder: 'test', why: 'test' }, s.ctx, {
      verify: async input => { checks++; return verifyDeviceIdentity(input, { adbPath: 'fake', run: async (_cmd, args) => args[0] === 'devices' ? 'ABC123\tdevice\n' : props('ABC123', 'Pixel 8') }); },
      registryList: () => [], registryWrite: () => { writes++; },
    });
    assert.equal(checks, 1); assert.equal(result.outcome, 'unverified'); assert.equal(writes, 0);
  } finally { s.cleanup(); }
});
