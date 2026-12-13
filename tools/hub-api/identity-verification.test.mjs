import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { loadPolicy } from '../ci/lib/policy.mjs';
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

test('host:port hint selects only a listed transport and verifies fresh over the real wire', async () => {
  const endpoint = '192.0.2.10:5555'; const requests = []; const sockets = new Set();
  let listing = `${endpoint}\tdevice\n`; let output = props();
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = parseInt(buffer.subarray(0, 4).toString(), 16); if (buffer.length < 4 + length) break;
        const request = buffer.subarray(4, 4 + length).toString(); buffer = buffer.subarray(4 + length); requests.push(request);
        if (request === 'host:devices') socket.end(`OKAY${Buffer.byteLength(listing).toString(16).padStart(4, '0')}${listing}`);
        else if (request === `host:transport:${endpoint}`) socket.write('OKAY');
        else if (request === 'shell:getprop') socket.end(`OKAY${output}`);
        else socket.destroy();
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const s = context(undefined, () => [{ serial: 'SECRETQA' }]); s.ctx.env.HUB_ADB_SERVER_PORT = String(server.address().port);
  const check = async expected => {
    requests.length = 0;
    const result = (await post(s.ctx, { platform: 'android', ...identity, transport_id: endpoint })).body;
    assert.equal(result.outcome, expected); assert.equal(result.verified, expected === 'verified');
    return result;
  };
  try {
    assert.equal((await check('verified')).observed.serial, identity.serial);
    assert.deepEqual(requests, ['host:devices', `host:transport:${endpoint}`, 'shell:getprop']);
    output = props('ABC123', 'Pixel 8'); await check('identity_mismatch');
    output = props('OTHER123', 'Pixel 9'); assert.equal((await check('identity_mismatch')).observed.serial, 'OTHER123');
    output = props('', 'Pixel 9'); await check('missing_fields');
    output = props('ABC123', ''); await check('missing_fields');
    output = props('SECRETQA', 'Pixel 9'); const hidden = await check('unavailable'); assert.equal(hidden.observed.serial, null);
    listing = `${endpoint}\toffline\n`; await check('unavailable'); assert.deepEqual(requests, ['host:devices']);
    listing = '192.0.2.11:5555\tdevice\n'; await check('unavailable'); assert.deepEqual(requests, ['host:devices']);
    listing = `${endpoint}\tunauthorized\n`; await check('unauthorized'); assert.deepEqual(requests, ['host:devices']);
    for (const invalid of ['', null, '192.0.2.10:0', '192.0.2.10:65536', 'host:5555\nshell:bad', 'ABC123']) {
      requests.length = 0;
      assert.equal((await post(s.ctx, { platform: 'android', ...identity, transport_id: invalid })).body.outcome, 'invalid_request');
      assert.deepEqual(requests, []);
    }
    assert.deepEqual(readdirSync(s.root), []);
  } finally { s.cleanup(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
});

test('live wireless beats offline exact regardless of listing order; exact live wins otherwise', async () => {
  const wifi = 'adb-ABC123-zz._adb-tls-connect._tcp';
  for (const listed of [
    [{ id: 'ABC123', state: 'offline' }, { id: wifi, state: 'device' }],
    [{ id: wifi, state: 'device' }, { id: 'ABC123', state: 'offline' }],
    [{ id: wifi, state: 'device' }, { id: 'ABC123', state: 'device' }],
  ]) {
    const calls = []; const adb = { devices: async () => listed, shell: async target => { calls.push(target); return props(); } };
    const result = await verifyAndroidIdentity(identity, { wire: adb, now: () => at });
    assert.equal(result.verified, true);
    assert.deepEqual(calls, [listed.some(entry => entry.id === 'ABC123' && entry.state === 'device') ? 'ABC123' : wifi]);
  }
});

test('transport FAIL after an initially live listing classifies the transition, not shell failures', async () => {
  for (const [failure, atShell, outcome] of [
    ['device unauthorized', false, 'unauthorized'], ['device unauthorized. Please check the confirmation dialog', false, 'unauthorized'],
    ['device offline', false, 'unavailable'], ["device 'ABC123' not found", false, 'unavailable'],
    ['device not found', false, 'unavailable'], ['no devices/emulators found', false, 'unavailable'],
    ['device unauthorized', true, 'readback_failed'], ['permission denied', false, 'readback_failed'],
  ]) {
    const requests = []; const sockets = new Set();
    const server = createServer(socket => {
      sockets.add(socket); socket.on('close', () => sockets.delete(socket)); let buffer = Buffer.alloc(0);
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
          const length = parseInt(buffer.subarray(0, 4).toString(), 16); if (buffer.length < length + 4) break;
          const request = buffer.subarray(4, length + 4).toString(); buffer = buffer.subarray(length + 4); requests.push(request);
          if (request === 'host:devices') { const text = 'ABC123\tdevice\n'; socket.end(`OKAY${Buffer.byteLength(text).toString(16).padStart(4, '0')}${text}`); }
          else if (request === 'host:transport:ABC123' && atShell) socket.write('OKAY');
          else if (request === 'host:transport:ABC123' || request === 'shell:getprop') socket.end(`FAIL${Buffer.byteLength(failure).toString(16).padStart(4, '0')}${failure}`);
          else socket.destroy();
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const s = context(undefined);
    try {
      s.ctx.env.HUB_ADB_SERVER_PORT = String(server.address().port);
      const result = (await post(s.ctx, { platform: 'android', ...identity })).body;
      assert.equal(result.outcome, outcome, failure); assert.equal(result.verified, false);
      assert.deepEqual(requests, ['host:devices', 'host:transport:ABC123', ...(atShell ? ['shell:getprop'] : [])]);
    } finally { s.cleanup(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
  }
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

test('canonical registry private flags are read fresh and redact request and unexpected readback', async () => {
  const adb = wire({ id: 'PRIVATE123', output: props('PRIVATE123', 'Pixel 9') });
  adb.devices = async () => { adb.calls.push('devices'); return [{ id: 'ABC123', state: 'device' }, { id: 'PRIVATE123', state: 'device' }]; };
  const s = context(adb);
  s.ctx.policy = loadPolicy().policy;
  const call = (method, url, body) => handle({ method, url, body }, s.ctx);
  try {
    const added = await call('POST', '/registry/resources', { kind: 'phone', name: 'private-pixel', host: 'linux', identity: { serial: 'PRIVATE123', model: 'Pixel 9' }, capabilities: { dedicated_qa: true }, holder: 'tester' });
    assert.equal(added.status, 201);
    assert.equal((await call('GET', '/resources/res-private-pixel')).body.resource.identity.serial, null);
    const registry = join(s.ctx.env.HUB_LOCK_DIR, 'registry.json');
    const before = readFileSync(registry, 'utf8');
    const direct = await post(s.ctx, { platform: 'android', serial: 'PRIVATE123', model: 'Pixel 9' });
    assert.equal(direct.body.outcome, 'unavailable'); assert.deepEqual(adb.calls, []);
    const unexpected = await post(s.ctx, { platform: 'android', ...identity });
    assert.equal(unexpected.body.outcome, 'unavailable'); assert.ok(!JSON.stringify(unexpected).includes('PRIVATE123'));
    assert.equal(readFileSync(registry, 'utf8'), before);
    const edited = await call('POST', '/registry/resources/res-private-pixel', { if_rev: added.body.rev, capabilities: { dedicated_qa: false }, holder: 'tester' });
    assert.equal(edited.status, 200);
    const unmarked = await post(s.ctx, { platform: 'android', serial: 'PRIVATE123', model: 'Pixel 9' });
    assert.equal(unmarked.body.outcome, 'verified');
    const marked = await call('POST', '/registry/resources/res-private-pixel', { if_rev: edited.body.rev, capabilities: { dedicated_qa: true }, holder: 'tester' });
    assert.equal(marked.status, 200);
    assert.equal((await post(s.ctx, { platform: 'android', serial: 'PRIVATE123', model: 'Pixel 9' })).body.outcome, 'unavailable');
    writeFileSync(registry, '{broken');
    assert.equal((await post(s.ctx, { platform: 'android', ...identity })).body.outcome, 'unavailable', 'unreadable registry fails closed');
  } finally { s.cleanup(); }
});

test('a registry QA mark made during readback suppresses the result', async () => {
  const adb = wire(); const s = context(adb); s.ctx.policy = loadPolicy().policy;
  const call = (method, url, body) => handle({ method, url, body }, s.ctx);
  try {
    const added = await call('POST', '/registry/resources', { kind: 'phone', name: 'pixel', host: 'linux', identity, capabilities: { dedicated_qa: false }, holder: 'tester' });
    assert.equal(added.status, 201);
    adb.shell = async () => {
      const edited = await call('POST', '/registry/resources/res-pixel', { if_rev: added.body.rev, capabilities: { dedicated_qa: true }, holder: 'tester' });
      assert.equal(edited.status, 200); return props();
    };
    const result = await post(s.ctx, { platform: 'android', ...identity });
    assert.equal(result.body.outcome, 'unavailable'); assert.ok(!JSON.stringify(result.body).includes(identity.serial));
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
