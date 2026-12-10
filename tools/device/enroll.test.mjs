// MOBI-8: `hub-device enroll` through main(), with a fetchImpl that routes into the Hub API's handle() over a temp lock dir (the shape of
// registry-verbs.test.mjs). No port is bound, no real adb or bb-emit runs and globalThis.fetch is never reached: the adb read and the
// Bloodbank emitter are the two seams `main` takes as `enroll: {verify, emit}`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDevices } from '../ci/lib/devices.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { registryPath } from '../registry/store.mjs';
import { ROUTES, handle } from '../hub-api/routes.mjs';
import { clearEventHistory, createEnrollmentEvent, emitBloodbankEvent, getEventHistory } from './enroll-events.mjs';
import { generateCapabilities, validateDeviceName, validateEnrollmentInput, verifyDeviceIdentity } from './enroll-validation.mjs';
import { main } from './hub-device.mjs';

hermetic();

const policy = loadPolicy().policy;
const NOW = () => Date.parse('2026-12-04T10:00:00Z');
const GETPROP = '[ro.product.model]: [SM-S948U]\n[ro.product.manufacturer]: [Samsung]\n[ro.serialno]: [QAENROLL001]\n';

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'hub-enroll-'));
  const env = { PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events') };
  const apiCtx = { env, policy, routes: ROUTES, now: NOW, hostId: 'test-host', devices: structuredClone(loadDevices({})), qaDevices: () => [], log: { out: () => {}, err: () => {} } };
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    const answer = await handle({ method: init.method, url: target.pathname + target.search, body: init.body === undefined ? undefined : JSON.parse(init.body) }, apiCtx);
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: answer.headers });
  };
  const emitted = [];
  const verified = [];
  const seams = {
    verify: async identity => { verified.push(identity); return { verified: identity.serial === 'QAENROLL001', details: {}, errors: identity.serial === 'QAENROLL001' ? [] : [`serial mismatch: expected ${identity.serial}, detected QAENROLL001`] }; },
    emit: event => { emitted.push(event); return 'ok'; },
  };
  const run = async (argv, extra = {}) => {
    const out = [];
    const err = [];
    const code = await main(argv, { env, stdout: line => out.push(line), stderr: line => err.push(line), policy, qaDevices: () => [], fetchImpl, hostKey: () => 'linux', enroll: seams, ...extra });
    return { code, out, err };
  };
  return { root, env, run, emitted, verified, seams, file: () => JSON.parse(readFileSync(registryPath(env), 'utf8')), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const ENROLL = ['enroll', '--name', 'pixel-lab', '--model', 'SM-S948U', '--serial', 'QAENROLL001', '--holder', 'tester', '--why', 'lab phone'];

test('MOBI-8: enroll refuses a missing name, a missing identity, an unsafe name and flags it does not take (exit 2, nothing written)', async () => {
  const s = scratch();
  try {
    const cases = [
      [['enroll'], /enroll requires --name <device_name>/],
      [['enroll', '--name', 'pixel-lab', '--serial', 'ABC123'], /enroll requires --model <model>/],
      [['enroll', '--name', 'pixel;rm -rf /', '--model', 'SM-X', '--serial', 'ABC123'], /name: device name contains invalid characters/],
      [['enroll', '--name', 'root', '--model', 'SM-X', '--serial', 'ABC123'], /device name "root" is reserved/],
      [['enroll', '--name', 'pixel-lab', '--model', 'SM-X', '--serial', 'AB;C'], /identity: identity\.serial contains invalid characters/],
      [['enroll', '--name', 'pixel-lab', '--model', 'SM-X', '--serial', 'ABC123', '--wait', '5s'], /unknown flag --wait/],
      [['enroll', '--name', 'pixel-lab', '--model', 'SM-X', '--serial', 'ABC123', '--kind', 'phone'], /unknown flag --kind/],
    ];
    for (const [argv, pattern] of cases) {
      const answer = await s.run(argv);
      assert.equal(answer.code, 2, argv.join(' '));
      assert.match(answer.err.join('\n'), pattern, argv.join(' '));
    }
    assert.equal((await s.run(['enroll', '--name', 'pixel-lab', '--model', 'SM-X', '--udid', 'U-1', '--verify'])).code, 2, '--verify reads a phone by its serial');
    const ios = await s.run(['enroll', '--name', 'ipad-lab', '--model', 'iPad', '--udid', 'U-1', '--holder', 'tester']);
    assert.equal(ios.code, 2, 'iOS is not registered with Android capabilities');
    assert.match(ios.err.join('\n'), /iOS enrollment is unavailable/);
    assert.deepEqual([s.emitted.length, s.verified.length], [0, 0]);
    assert.throws(() => s.file(), /ENOENT/, 'no registry file was written');
  } finally { s.cleanup(); }
});

test('MOBI-8: enroll adds a test-target phone through the Registry writer, reports it and emits the lifecycle event', async () => {
  const s = scratch();
  try {
    const answer = await s.run(ENROLL);
    assert.equal(answer.code, 0, answer.err.join('\n'));
    assert.match(answer.out[0], /^HUB_DEVICE_ENROLLED pixel-lab res-pixel-lab$/);
    assert.match(answer.out[1], /^HUB_DEVICE_REV \d+$/);
    const record = s.file().resources.find(entry => entry.id === 'res-pixel-lab');
    assert.deepEqual([record.kind, record.host, record.deploy_target, record.seeded], ['phone', 'linux', false, false]);
    assert.deepEqual(record.identity, { model: 'SM-S948U', serial: 'QAENROLL001' });
    assert.equal(record.capabilities.android_wireless, true);
    assert.equal(record.capabilities.usb_pairing, true);
    assert.equal(record.capabilities.samsung_wireless, true);
    assert.equal(s.file().resources.find(entry => entry.id === 's26').deploy_target, true, 'the deploy target is still the S26');
    assert.equal(s.file().resources.some(entry => entry.deploy_target && entry.id === 'res-pixel-lab'), false, 'an enrolled phone is a test target only');
    assert.equal(s.emitted.length, 1);
    assert.deepEqual([s.emitted[0].type, s.emitted[0].data.device_name, s.emitted[0].data.serial, s.emitted[0].data.device_id], ['bloodbank.project.device.enrolled', 'pixel-lab', 'QAENROLL001', 'res-pixel-lab']);
    assert.match(s.emitted[0].correlation, /^[0-9a-f-]{36}$/);
    const json = await s.run(['enroll', '--name', 'pixel-b', '--model', 'Pixel 8', '--serial', 'ABC123', '--json', '--holder', 'tester']);
    const body = JSON.parse(json.out[0]);
    assert.deepEqual([body.enrolled, body.already_enrolled, body.event, body.resource.id], [true, false, true, 'res-pixel-b']);
  } finally { s.cleanup(); }
});

test('MOBI-8: enrolling the same name and identity again is a no-op (exit 0, one record, one event); any other clash is the Registry\'s refusal', async () => {
  const s = scratch();
  try {
    await s.run(ENROLL);
    const rev = s.file().rev;
    const again = await s.run(ENROLL);
    assert.equal(again.code, 0, again.err.join('\n'));
    assert.equal(again.out[0], 'HUB_DEVICE_ENROLLED pixel-lab res-pixel-lab already-enrolled');
    assert.equal(s.file().rev, rev, 'nothing was written');
    assert.equal(s.emitted.length, 1, 'nothing was announced');
    assert.equal(s.file().resources.filter(entry => entry.identity?.serial === 'QAENROLL001').length, 1);
    const other = await s.run(['enroll', '--name', 'pixel-two', '--model', 'SM-S948U', '--serial', 'QAENROLL001', '--holder', 'tester']);
    assert.equal(other.code, 2);
    assert.match(other.err.join('\n'), /^HUB_REGISTRY_DUPLICATE /);
    const renamed = await s.run(['enroll', '--name', 'pixel-lab', '--model', 'SM-S948U', '--serial', 'OTHER999', '--holder', 'tester']);
    assert.equal(renamed.code, 2);
    assert.match(renamed.err.join('\n'), /^HUB_REGISTRY_NAME /);
    assert.equal(s.file().rev, rev);
    assert.equal(s.emitted.length, 1);
  } finally { s.cleanup(); }
});

test('MOBI-8: --verify refuses a phone whose adb identity differs (exit 1, nothing written, nothing announced) and enrolls one that matches', async () => {
  const s = scratch();
  try {
    const bad = await s.run(['enroll', '--name', 'ghost', '--model', 'SM-S948U', '--serial', 'WRONG123', '--verify', '--holder', 'tester']);
    assert.equal(bad.code, 1);
    assert.match(bad.err.join('\n'), /^HUB_DEVICE_UNVERIFIED ghost: serial mismatch: expected WRONG123, detected QAENROLL001$/);
    assert.throws(() => s.file(), /ENOENT/);
    assert.equal(s.emitted.length, 0);
    const good = await s.run([...ENROLL, '--verify']);
    assert.equal(good.code, 0, good.err.join('\n'));
    assert.equal(s.verified.length, 2);
    assert.ok(s.file().resources.some(entry => entry.id === 'res-pixel-lab'));
  } finally { s.cleanup(); }
});

test('MOBI-8: a dead Bloodbank never undoes an enrollment: it is written, the failure is one stderr line, the exit is 0', async () => {
  const s = scratch();
  try {
    const answer = await s.run(ENROLL, { enroll: { ...s.seams, emit: () => { throw new Error('bb-emit --strict refused the event:\nbus is down'); } } });
    assert.equal(answer.code, 0, answer.err.join('\n'));
    assert.deepEqual(answer.err, ['HUB_DEVICE_ENROLL_EVENT_FAILED res-pixel-lab: bb-emit --strict refused the event:']);
    assert.ok(s.file().resources.some(entry => entry.id === 'res-pixel-lab'));
    const json = await s.run(['enroll', '--name', 'pixel-b', '--model', 'Pixel 8', '--serial', 'ABC123', '--json', '--holder', 'tester'], { enroll: { ...s.seams, emit: () => { throw new Error('down'); } } });
    assert.equal(JSON.parse(json.out[0]).event, false);
  } finally { s.cleanup(); }
});

test('MOBI-8: verifyDeviceIdentity reads one phone by serial (read-only getprop) and reports every mismatch', async () => {
  const calls = [];
  const run = async (command, args) => { calls.push([command, ...args]); return GETPROP; };
  const env = { HUB_ADB: '/fake/adb' };
  const ok = await verifyDeviceIdentity({ serial: 'QAENROLL001', model: 'SM-S948U' }, { env, run });
  assert.deepEqual([ok.verified, ok.details.model, ok.details.manufacturer, ok.errors], [true, 'SM-S948U', 'Samsung', []]);
  assert.deepEqual(calls, [['/fake/adb', 'devices'], ['/fake/adb', '-s', 'QAENROLL001', 'shell', 'getprop']]);
  // Over Wireless debugging the adb id embeds the serial: the read goes to that id, never to a serial adb does not know.
  const wireless = [];
  const overWifi = async (command, args) => { wireless.push(args); return args[0] === 'devices'
    ? 'List of devices attached\nadb-OTHER1-x._adb-tls-connect._tcp\tdevice\nadb-QAENROLL001-NGdiLU._adb-tls-connect._tcp\tdevice\n' : GETPROP; };
  assert.equal((await verifyDeviceIdentity({ serial: 'QAENROLL001', model: 'SM-S948U' }, { env, run: overWifi })).verified, true);
  assert.deepEqual(wireless.at(-1), ['-s', 'adb-QAENROLL001-NGdiLU._adb-tls-connect._tcp', 'shell', 'getprop']);
  const wrongModel = await verifyDeviceIdentity({ serial: 'QAENROLL001', model: 'Pixel 7' }, { env, run });
  assert.deepEqual([wrongModel.verified, wrongModel.errors], [false, ['model mismatch: expected Pixel 7, detected SM-S948U']]);
  const silent = await verifyDeviceIdentity({ serial: 'QAENROLL001' }, { env, run: async () => '' });
  assert.deepEqual([silent.verified, silent.errors], [false, ['serial mismatch: expected QAENROLL001, detected none']]);
  const broken = await verifyDeviceIdentity({ serial: 'QAENROLL001' }, { env, run: async () => { throw new Error('adb: device offline'); } });
  assert.deepEqual([broken.verified, broken.errors], [false, ['device verification failed: adb: device offline']]);
});

test('MOBI-8: the validation rules: names, identity, capabilities', () => {
  assert.deepEqual(validateDeviceName('pixel-lab_2'), []);
  for (const name of ['a b', 'a;b', 'a$(x)', 'a`x`', 'x'.repeat(65), 'Registry', '']) assert.ok(validateDeviceName(name).length > 0, name);
  assert.deepEqual(validateEnrollmentInput({ name: 'pixel-lab', identity: { serial: 'ABC123' }, holder: 'tester', why: 'x' }), []);
  assert.ok(validateEnrollmentInput({ name: 'pixel-lab', identity: { serial: 'a'.repeat(129) } }).some(error => /too long/.test(error)));
  assert.ok(validateEnrollmentInput({ name: 'pixel-lab', identity: { imei: '123' } }).some(error => /unknown identity field/.test(error)));
  const capabilities = generateCapabilities({ model: 'Pixel 7' });
  assert.deepEqual([capabilities.google_services, 'deployment_target' in capabilities, 'deploy_target' in capabilities], [true, false, false], 'an enrolled phone is never a deploy target by capability');
});

test('MOBI-8: the lifecycle event is validated, goes through the hub emitter and never throws', async () => {
  clearEventHistory();
  const record = { id: 'res-pixel-lab', name: 'pixel-lab', host: 'linux', identity: { model: 'SM-S948U', serial: 'QAENROLL001' } };
  const seen = [];
  const sent = await emitBloodbankEvent(createEnrollmentEvent(record), { emit: args => { seen.push(args); return 'ok'; } });
  assert.equal(sent.success, true);
  assert.deepEqual([seen[0].type, seen[0].data.device_id], ['bloodbank.project.device.enrolled', 'res-pixel-lab']);
  const dry = await emitBloodbankEvent(createEnrollmentEvent(record), { dryRun: true, emit: () => assert.fail('a dry run publishes nothing') });
  assert.deepEqual([dry.success, dry.dryRun], [true, true]);
  const invalid = await emitBloodbankEvent({ type: 'bloodbank.project.device.enrolled', published: null, correlation_id: 'c' }, { emit: () => assert.fail('an invalid event is not sent') });
  assert.equal(invalid.success, false);
  assert.match(invalid.error, /event validation failed/);
  const down = await emitBloodbankEvent(createEnrollmentEvent(record), { emit: () => { throw new Error('no bus'); } });
  assert.deepEqual([down.success, down.error], [false, 'no bus']);
  assert.equal(getEventHistory({ type: 'bloodbank.project.device.enrolled' }).length, 3);
});
