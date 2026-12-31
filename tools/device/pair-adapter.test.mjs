// MOBI-82: pair-adapter.py against a fake adb server (wire-fixtures.mjs), alone and behind Bloodbank's real ingress, then the ordinary
// enrollment of the phone it paired. No real phone, adb server or shared broker is reached. A live pairing has not been done yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDevices } from '../ci/lib/devices.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { ROUTES, handle } from '../hub-api/routes.mjs';
import { verifyDeviceIdentity } from './enroll-validation.mjs';
import { main } from './hub-device.mjs';
import { fakeAdbServer } from './wire-fixtures.mjs';

const INGRESS = join(process.env.HUB_BLOODBANK ?? join(homedir(), 'code/33GOD/bloodbank'), 'services/ephemeral-ingress');
hermetic();

const here = name => fileURLToPath(new URL(name, import.meta.url));
const NAME = 'adb-QAENROLL001-AbCdEf';
const CODE = '482913';
const scope = (change = {}) => ({ operation: 'wireless_pair', resource: { kind: 'android_adb_pairing_service', id: NAME }, parameters: { address: '192.0.2.10', port: 37123 }, ...change });

// A phone with its pairing dialog open, as adb's server shows it. `answer` replaces what the server says to a pairing request: null hangs up.
async function phone({ rows = [`${NAME}\t_adb-tls-pairing._tcp\t192.0.2.10:37123`], paired = false, answer } = {}) {
  const state = { rows, paired, pairings: [] };
  const server = await fakeAdbServer({ also: request => {
    if (request === 'host:mdns:services') return state.rows.map(row => `${row}\n`).join('');
    if (request === 'host:devices') return `USB0001\tdevice\n${state.paired ? `${NAME}._adb-tls-connect._tcp\tdevice\n` : ''}`;
    if (!request.startsWith('host:pair:')) return undefined;
    state.pairings.push(request);
    const right = request === `host:pair:${CODE}:192.0.2.10:37123`;
    state.paired ||= right;
    if (answer !== undefined) return answer;
    return right ? `Successfully paired to 192.0.2.10:37123 [guid=${NAME}]` : 'Failed: Wrong password or connection was dropped.';
  } });
  return Object.assign(state, { port: server.port, close: server.close });
}

function python(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-B', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => { out[name] += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, ...out }));
    child.stdin.end(JSON.stringify(input));
  });
}

// One call into the adapter, the way service.py makes it: authorize(caller, scope), then perform(scope, bytearray).
const DRIVER = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("adapter", sys.argv[1])
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)
adapter.CONNECT_SECONDS = 0.5
call = json.load(sys.stdin)
(name, schema, authorize, perform), = adapter.operations(None, {"adb_port": call["port"]})
try:
    print(json.dumps(authorize("holocene", call["scope"]) if call["code"] is None else perform(call["scope"], bytearray(call["code"].encode()))))
except adapter.PairingError as error:
    print(json.dumps({"refused": str(error)}))
`;
async function adapter(port, code = null, at = scope()) {
  const ran = await python(['-c', DRIVER, here('pair-adapter.py')], { port, code, scope: at });
  assert.equal(ran.code, 0, ran.stderr);
  if (code !== null) assert.equal((ran.stdout + ran.stderr).includes(code), false, 'the code is in no message');
  return JSON.parse(ran.stdout);
}

test('MOBI-82: only the one pairing service adb lists, at exactly that endpoint, may be paired', async () => {
  const open = await phone();
  try {
    assert.equal(await adapter(open.port), true);
    for (const other of [
      scope({ resource: { kind: 'android_adb_pairing_service', id: 'adb-QAENROLL002-AbCdEf' } }),
      scope({ parameters: { address: '192.0.2.11', port: 37123 } }),
      scope({ parameters: { address: '192.0.2.10', port: 37124 } }),
      scope({ parameters: { address: '192.0.2.010', port: 37123 } }),
    ]) assert.equal(await adapter(open.port, null, other), false, JSON.stringify(other));
    for (const rows of [
      [],
      [`${NAME}\t_adb-tls-connect._tcp\t192.0.2.10:37123`],
      [...open.rows, `${NAME}\t_adb-tls-pairing._tcp\t198.51.100.7:37123`],
    ]) {
      open.rows = rows;
      assert.equal(await adapter(open.port), false, JSON.stringify(rows));
    }
    open.rows = [`${NAME}\t_adb-tls-pairing._tcp.\t192.0.2.10:37123`];
    assert.equal(await adapter(open.port), true, 'an adb that ends the type with a dot');
    assert.deepEqual(open.pairings, []);
  } finally { await open.close(); }
  assert.deepEqual(await adapter(open.port), { refused: 'adb did not answer' }, 'no server is started when there is none');
});

test('MOBI-82: the code pairs the phone once; every other answer is a failure', async () => {
  const cases = [
    ['the right code', {}, CODE, null],
    ['a wrong or expired code', {}, '000000', 'adb did not pair that phone'],
    ['another phone answered', { answer: 'Successfully paired to 192.0.2.10:37123 [guid=adb-OTHER-AbCdEf]' }, CODE, 'adb did not pair that phone'],
    ['the answer was lost, and the phone is there', { answer: null }, CODE, null],
    ['the answer was lost, and the phone is not', { answer: null }, '000000', 'adb never said whether it paired'],
    ['the answer was lost, and the phone was there before', { answer: null, paired: true }, '000000', 'adb never said whether it paired'],
  ];
  for (const [label, options, code, refused] of cases) {
    const open = await phone(options);
    try {
      assert.deepEqual(await adapter(open.port, code), refused === null ? null : { refused }, label);
      assert.deepEqual(open.pairings, [`host:pair:${code}:192.0.2.10:37123`], label);
    } finally { await open.close(); }
  }
  const open = await phone();
  try {
    for (const code of ['48291', '4829133', '48291a', '482:13', '４８']) assert.deepEqual(await adapter(open.port, code), { refused: 'a pairing code is six digits' });
    assert.deepEqual(open.pairings, [], 'nothing else is sent to adb');
  } finally { await open.close(); }
});

// The ordinary enrollment (MOBI-8), with the real identity check reading the same fake adb.
async function enroll(open) {
  const root = mkdtempSync(join(tmpdir(), 'hub-pair-'));
  const policy = loadPolicy().policy;
  const env = { PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events') };
  const api = { env, policy, routes: ROUTES, now: Date.now, hostId: 'test-host', devices: structuredClone(loadDevices({})), qaDevices: () => [], log: { out: () => {}, err: () => {} } };
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    const answer = await handle({ method: init.method, url: target.pathname + target.search, body: init.body === undefined ? undefined : JSON.parse(init.body) }, api);
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: answer.headers });
  };
  const id = `${NAME}._adb-tls-connect._tcp`;
  const adb = async (_adb, args) => {
    if (args[0] === 'devices') return `List of devices attached\n${open.paired ? `${id}\tdevice\n` : ''}`;
    if (!open.paired || args[1] !== id) throw new Error(`device '${args[1]}' not found`);
    return '[ro.product.model]: [SM-S948U]\n[ro.serialno]: [QAENROLL001]\n';
  };
  const out = [];
  try {
    const code = await main(['enroll', '--name', 'pixel-lab', '--model', 'SM-S948U', '--serial', 'QAENROLL001', '--holder', 'tester', '--verify'], {
      env, policy, qaDevices: () => [], fetchImpl, hostKey: () => 'linux', stdout: line => out.push(line), stderr: line => out.push(line),
      enroll: { verify: identity => verifyDeviceIdentity(identity, { adbPath: 'adb', run: adb }), emit: () => 'ok' },
    });
    return [code, out[0].split(' ').slice(0, 2).join(' ')];
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('MOBI-82: a code goes through Bloodbank\'s ingress, pairs the phone once, stays off the bus, and the phone then enrolls', async t => {
  if (!existsSync(join(INGRESS, 'service.py'))) { t.skip(`no Bloodbank checkout with the ephemeral ingress at ${INGRESS}`); return; }
  const open = await phone();
  try {
    assert.deepEqual(await enroll(open), [1, 'HUB_DEVICE_UNVERIFIED pixel-lab:'], 'adb does not know the phone yet');
    const ran = await python([here('pair-journey.py'), INGRESS], { adb_port: open.port, scope: scope(), steps: [
      { code: '731406', port: 37123 }, // a wrong code
      { code: '905172', port: 37124 }, // not where adb sees the phone: refused before any command exists
      { code: CODE, port: 37123 },
    ] });
    if (ran.code === 77) { t.skip(`the ingress cannot run here: ${ran.stderr.trim().split('\n').at(-1)}`); return; }
    assert.equal(ran.code, 0, ran.stderr);
    const journey = JSON.parse(ran.stdout);
    assert.deepEqual(journey.exits, [0, 1, 0]);
    assert.deepEqual(journey.answers.map(answer => [answer.outcome, answer.retryable]), [['execution_uncertain', false], ['success', false]]);
    assert.deepEqual(journey.commands.map(data => Object.keys(data).sort()), [['scope', 'secret_ref'], ['scope', 'secret_ref']]);
    assert.deepEqual(open.pairings, ['host:pair:731406:192.0.2.10:37123', `host:pair:${CODE}:192.0.2.10:37123`], 'a second delivery after a restart pairs nothing');
    assert.deepEqual(journey.leaked, [], 'no code in the stream, the journal, a route file, the output or a log');
    assert.deepEqual(await enroll(open), [0, 'HUB_DEVICE_ENROLLED pixel-lab']);
  } finally { await open.close(); }
});
