// Story 5.4: `claims.statusView` and the status it feeds, driven hermetically: temp lock and event dirs, an injected adb wire, devicectl,
// host key and clock. Nothing here reaches a real adb server (5037), devicectl or a real host key; the child-process cases talk to a
// TCP fake on a free port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPhoneDevices as loadDevices, phoneDevicesFile } from '../ci/phone-fixtures.mjs';
import { eta } from '../ci/lib/eta.mjs';
import { appendEvent } from '../ci/lib/events.mjs';
import { acquireLease, buildTicket, reserve } from '../ci/lib/lock.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { dedicatedQaIds, loadQaDevices, seed } from '../registry/seed.mjs';
import * as claims from './claims.mjs';
import { main } from './hub-device.mjs';
import { createAdbWire, parseDevicesLong } from './adb-wire.mjs';
import { fakeAdbServer, fakeHub, fakeWire } from './wire-fixtures.mjs';

hermetic();

const tool = fileURLToPath(new URL('./hub-device.mjs', import.meta.url));
const S26 = 'R5GL43A7PCH';
const S24 = 'R5CX31AEJDA';
const T0 = Date.now();
const iso = ms => new Date(ms).toISOString();
const usbId = serial => `adb-${serial}-zz._adb-tls-connect._tcp`;
const phone = (serial, state = 'device') => ({ id: usbId(serial), state, model: serial === S26 ? 'SM_S948U' : 'SM_S928U' });
const bothUp = [phone(S24), phone(S26)];
const serverUp = () => ({ adb_servers: [{ port: 5037, pid: 4242, cwd: null }], emulators: [], xvfb: [] });
const serverDown = () => ({ adb_servers: [], emulators: [], xvfb: [] });
const policy = () => loadPolicy().policy;

// A sleep that runs a hundredth of the time: the 5s probe bound fires fast when something hangs, and every call is recorded with its signal.
function quickSleep() {
  const calls = [];
  const sleep = (ms, signal) => new Promise(done => {
    calls.push({ ms, signal });
    if (signal?.aborted) { done(); return; }
    const timer = setTimeout(done, ms / 100);   // 5s becomes 50ms and 1.5s 15ms: the bounds keep their order
    signal?.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true });
  });
  return Object.assign(sleep, { calls });
}

function side({ wire = fakeWire({ listed: bothUp }), inventory = serverUp, devicectl, sleep = quickSleep(), settings = policy() } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'status-view-'));
  const adbCalls = join(root, 'adb-calls.log');
  const adbBinary = join(root, 'adb');
  writeFileSync(adbBinary, `#!/bin/sh\necho "$*" >> "${adbCalls}"\nexit 1\n`);
  chmodSync(adbBinary, 0o755);
  const env = { HUB_DEVICES: phoneDevicesFile, PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_DEVICE_POLL_MS: '5', HUB_ADB_SERVER_PORT: '5037', HUB_ADB: adbBinary };
  const factoryCalls = [];
  const adbFactory = (...args) => { factoryCalls.push(args); throw new Error('status must never build an adb client'); };
  const ctx = claims.createContext({ env, now: () => T0, sleep, adbFactory, adbWire: wire, devicectl, inventory, policy: settings, fleet: claims.loadFleet(env) });
  const cli = (argv, extra = {}) => runCli(env, argv, { adbFactory, adbWire: wire, devicectl, inventory, policy: settings, sleep, now: () => T0, hostKey: () => 'linux', fetchImpl: apiDown, ...extra });
  const rows = (view, list) => Object.fromEntries(view[list].map(row => [row.device ?? row.lock, row]));
  return {
    root, env, ctx, wire, cli, rows, sleep, adbFactory, factoryCalls,
    adbRan: () => existsSync(adbCalls),
    view: (key = 'linux', options = { audience: 'local' }) => claims.statusView(key, options, ctx),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

// The Hub API is not running: the connect is refused (`hub-client` answers HUB_API_DOWN), so a linux `status` lists the Mac `unavailable`.
const apiDown = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };

async function runCli(env, argv, seams) {
  const out = [];
  const err = [];
  const code = await main(argv, { env, stdout: line => out.push(line), stderr: line => err.push(line), ...seams });
  return { code, out, err };
}

const allowed = ['host:version', 'host:devices-l'];
const wireOnly = requests => requests.every(request => allowed.includes(request) || /^host:transport:[^\s]+$/.test(request) || request === 'shell:getprop ro.serialno');

// ---- the shape ----

test('statusView keeps today\'s root keys and every v1a key in place, then adds resource, deploy_target and reachability to every row', async () => {
  const s = side();
  try {
    await acquireLease('adb', { holder: 'agent-a', why: 'device proof', forMs: 3_600_000, id: 'held', env: s.env, log: () => {}, now: () => T0 });
    mkdirSync(join(s.env.HUB_LOCK_DIR, 'adb.queue'), { recursive: true });
    const job = buildTicket('job', { env: { ...s.env, GITHUB_REPOSITORY: 'delorenj/gruvato', GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'android' }, requested: T0 });
    writeFileSync(join(s.env.HUB_LOCK_DIR, 'adb.queue', `${String(T0).padStart(15, '0')}-000001-00000001.json`), JSON.stringify(job));
    reserve('adb', { env: { ...s.env, GITHUB_REPOSITORY: 'delorenj/earshot', GITHUB_RUN_ID: '9' }, now: () => T0, policy: policy(), log: () => {} });
    const records = join(s.env.HUB_LOCK_DIR, 'emulators');
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, 'e-aaaaaaaaaaaa.json'), JSON.stringify({ lease_id: 'e-aaaaaaaaaaaa', slot: 'emulator-1', profile: 'default', serial: 'emulator-5554', console_port: 5554, adb_server_port: 15170, avd: { name: 'hub-a' }, created_at: iso(T0), pids: [] }));
    const view = await s.view();
    assert.deepEqual(Object.keys(view), ['phones', 'locks', 'waiters', 'reservations', 'inventory', 'emulators']);
    const v1a = {
      phones: ['device', 'lock', 'deploy', 'name', 'model', 'serial', 'held', 'holder', 'lease_id', 'why', 'expires_at', 'adb_id', 'repo', 'run', 'presence'],
      locks: ['lock', 'device', 'kind', 'stale', 'lease_id', 'holder', 'why', 'repo', 'run', 'pid', 'holder_pid', 'started_at', 'expires_at', 'phone', 'emulator'],
      waiters: ['lock', 'device', 'position', 'lease_id', 'holder', 'why', 'since', 'stale', 'kind', 'repo', 'run', 'job', 'eta', 'claimant_kind'],
      reservations: ['lock', 'device', 'run_key', 'repo', 'run', 'place', 'blocking', 'grace', 'reserved_at', 'expires_at', 'stale'],
      emulators: ['lease_id', 'slot', 'profile', 'serial', 'console_port', 'adb_server_port', 'avd', 'created_at', 'pids'],
    };
    for (const [list, keys] of Object.entries(v1a)) {
      assert.ok(view[list].length > 0, `${list} has a row to check`);
      for (const row of view[list]) assert.deepEqual(Object.keys(row), [...keys, ...(list === 'phones' ? ['usb'] : []), 'resource', 'deploy_target', 'reachability', ...(list === 'locks' ? ['expected_end'] : [])], `${list} row keys`);
    }
    const strip = ({ usb, resource, deploy_target, reachability, ...rest }) => rest;
    const [s24, s26] = view.phones;
    assert.deepEqual(strip(s24), { device: 's24', lock: 's24', deploy: false, name: 'S24', model: 'SM-S928U', serial: S24, held: 'free', holder: null, lease_id: null, why: null, expires_at: null, adb_id: null, repo: null, run: null, presence: 'reachable' });
    assert.deepEqual(s24.usb, { attached: null, holders: [], unread: [] }, 'a host whose USB devices cannot be read says attached: null');
    assert.deepEqual([s26.device, s26.held, s26.holder, s26.lease_id, s26.presence, s26.resource, s26.reachability.state], ['s26', 'lease', 'agent-a', 'held', 'reachable', 's26', 'reachable']);
    const adb = view.locks.find(entry => entry.lock === 'adb');
    assert.deepEqual([adb.device, adb.kind, adb.lease_id, adb.holder, adb.why, adb.stale, adb.resource], ['s26', 'lease', 'held', 'agent-a', 'device proof', false, 's26']);
    assert.deepEqual(view.waiters.map(waiter => [waiter.lock, waiter.position, waiter.kind, waiter.repo, waiter.run, waiter.job, waiter.resource]), [['adb', 1, 'job', 'delorenj/gruvato', '77', 'android', 's26']]);
    assert.deepEqual(view.reservations.map(entry => [entry.lock, entry.run_key, entry.resource]), [['adb', 'delorenj--earshot--9', 's26']]);
    assert.deepEqual(view.emulators.map(entry => [entry.lease_id, entry.slot, entry.resource]), [['e-aaaaaaaaaaaa', 'emulator-1', 'emulator']]);
    assert.deepEqual(view.emulators[0].reachability, { state: 'unknown', checked_at: null, age_ms: null, stale: true }, 'the emulator Pool has no transport yet: nobody checked');
    assert.deepEqual(Object.keys(view.inventory), ['adb_servers', 'emulators', 'xvfb']);
  } finally { s.cleanup(); }
});

// ---- claimant_kind (Story 11.2, AD-57) ----

// A waiter row's claimant_kind is its ticket's value as written: 'person' when the ticket says so, null for a job ticket, null for a
// v1.2.46-shape Lease ticket (no such key). Interpretation is claimantOf's, never the row builder's.
test('a waiter row\'s claimant_kind is the ticket\'s value as written', async () => {
  const s = side();
  try {
    const queue = join(s.env.HUB_LOCK_DIR, 'adb.queue');
    mkdirSync(queue, { recursive: true });
    const lease = id => buildTicket('lease', { env: s.env, requested: T0, lease_id: id, holder: 'jarad', why: 'queued', expires_at: iso(T0 + 3_600_000) });
    writeFileSync(join(queue, `${String(T0).padStart(15, '0')}-000001-00000001.json`), JSON.stringify({ ...lease('w-person'), claimant_kind: 'person' }));
    writeFileSync(join(queue, `${String(T0).padStart(15, '0')}-000002-00000001.json`), JSON.stringify(buildTicket('job', { env: { ...s.env, GITHUB_REPOSITORY: 'delorenj/gruvato', GITHUB_RUN_ID: '77' }, requested: T0 })));
    const old = lease('w-old');
    delete old.claimant_kind;
    writeFileSync(join(queue, `${String(T0).padStart(15, '0')}-000003-00000001.json`), JSON.stringify(old));
    const view = await s.view();
    assert.deepEqual(view.waiters.map(waiter => [waiter.lease_id, waiter.claimant_kind]), [['w-person', 'person'], ['job:delorenj/gruvato#77.1/job', null], ['w-old', null]]);
    for (const waiter of view.waiters) assert.ok(Object.hasOwn(waiter, 'claimant_kind'), 'the key is always present on rows this pin builds');
  } finally { s.cleanup(); }
});

// A Pool request has a ticket in every member's queue and is folded to one row (Object.assign at the fold): the folded row carries
// claimant_kind too.
test('the single folded row of a Pool request carries claimant_kind', async () => {
  const s = side();
  try {
    const ticket = id => ({ ...buildTicket('lease', { env: s.env, requested: T0, lease_id: id, holder: 'jarad', why: 'queued', expires_at: iso(T0 + 3_600_000), claimant_kind: 'person' }), request: 'req-1', pool: 'phone' });
    for (const [queue, id, n] of [['adb', 'w-pool', 1], ['s24', 'w-pool-s24', 2]]) {
      mkdirSync(join(s.env.HUB_LOCK_DIR, `${queue}.queue`), { recursive: true });
      writeFileSync(join(s.env.HUB_LOCK_DIR, `${queue}.queue`, `${String(T0).padStart(15, '0')}-00000${n}-00000001.json`), JSON.stringify(ticket(id)));
    }
    const view = await s.view();
    const rows = view.waiters.filter(waiter => waiter.request === 'req-1');
    assert.equal(rows.length, 1, 'the request is listed once');
    assert.equal(rows[0].pool, 'phone');
    assert.equal(rows[0].claimant_kind, 'person');
  } finally { s.cleanup(); }
});

// AD-2: the v1a text reader predates the field. A Lease waiter whose ticket carries claimant_kind prints exactly as the same ticket
// without the key; `status --json` carries the field.
test('the status text is identical with and without claimant_kind, and --json carries the field', async () => {
  const s = side();
  try {
    const queue = join(s.env.HUB_LOCK_DIR, 'adb.queue');
    mkdirSync(queue, { recursive: true });
    const file = join(queue, `${String(T0).padStart(15, '0')}-000001-00000001.json`);
    const ticket = buildTicket('lease', { env: s.env, requested: T0, lease_id: 'w-person', holder: 'jarad', why: 'queued', expires_at: iso(T0 + 3_600_000), claimant_kind: 'person' });
    writeFileSync(file, JSON.stringify(ticket));
    const withField = await s.cli(['status']);
    assert.equal(withField.code, 0, withField.err.join('\n'));
    const without = { ...ticket };
    delete without.claimant_kind;
    writeFileSync(file, JSON.stringify(without));
    const withoutField = await s.cli(['status']);
    assert.equal(withoutField.code, 0, withoutField.err.join('\n'));
    assert.deepEqual(withField.out, withoutField.out, 'the text reader never sees the field');
    writeFileSync(file, JSON.stringify(ticket));
    const json = await s.cli(['status', '--json']);
    assert.equal(json.code, 0, json.err.join('\n'));
    assert.equal(JSON.parse(json.out.join('\n')).waiters[0].claimant_kind, 'person');
  } finally { s.cleanup(); }
});

// ---- the I/O matrix ----

test('a phone the wire lists as device is reachable, read at probe time with age 0 and not stale', async () => {
  const s = side();
  try {
    const view = await s.view('linux');
    const phones = s.rows(view, 'phones');
    for (const name of ['s24', 's26']) {
      assert.equal(phones[name].presence, 'reachable');
      assert.deepEqual(phones[name].reachability, { state: 'reachable', checked_at: iso(T0), age_ms: 0, stale: false }, name);
    }
    assert.deepEqual([phones.s24.resource, phones.s26.resource], ['s24', 's26']);
    assert.deepEqual(s.wire.requests, ['host:version', 'host:devices-l']);
    assert.equal(s.wire.opened[0].port, 5037);
    assert.ok(s.wire.opened[0].signal.aborted, 'the probe\'s sockets are closed when it is done');
    assert.ok(s.sleep.calls.every(call => call.signal.aborted), 'the probe\'s timer is cleared');
    assert.deepEqual(s.sleep.calls.map(call => call.ms), [5000], 'the whole probe is bounded at 5s');
  } finally { s.cleanup(); }
});

test('unauthorized and offline phones keep adb\'s word as presence and as reachability', async () => {
  const s = side({ wire: fakeWire({ listed: [phone(S24, 'unauthorized'), phone(S26, 'offline')] }) });
  try {
    const phones = s.rows(await s.view('linux'), 'phones');
    assert.deepEqual([phones.s24.presence, phones.s24.reachability.state], ['unauthorized', 'unauthorized']);
    assert.deepEqual([phones.s26.presence, phones.s26.reachability.state], ['offline', 'offline']);
    assert.equal(phones.s26.reachability.stale, false);
  } finally { s.cleanup(); }
});

test('a live matching transport wins over a stale matching transport in either order', async () => {
  const wireless = { id: '192.168.1.50:41234', state: 'device' };
  for (const stale of ['offline', 'unauthorized', 'detached']) {
    for (const listed of [[phone(S26, stale), wireless], [wireless, phone(S26, stale)]]) {
      const s = side({ wire: fakeWire({ listed, serials: { [wireless.id]: S26 } }) });
      try {
        const row = s.rows(await s.view('linux'), 'phones').s26;
        assert.deepEqual([row.presence, row.reachability.state], ['reachable', 'reachable'], stale);
      } finally { s.cleanup(); }
    }
  }
});

test('a state adb has that the map does not know (recovery) is unknown, never reachable', async () => {
  const s = side({ wire: fakeWire({ listed: [phone(S24, 'recovery'), phone(S26)] }) });
  try {
    const phones = s.rows(await s.view('linux'), 'phones');
    assert.deepEqual([phones.s24.presence, phones.s24.reachability.state, phones.s24.reachability.stale], ['recovery', 'unknown', false]);
  } finally { s.cleanup(); }
});

test('a phone the wire does not list is absent', async () => {
  const s = side({ wire: fakeWire({ listed: [phone(S26)] }) });
  try {
    const phones = s.rows(await s.view('linux'), 'phones');
    assert.deepEqual([phones.s24.presence, phones.s24.reachability.state], ['absent', 'absent']);
    assert.deepEqual([phones.s26.presence, phones.s26.reachability.state], ['reachable', 'reachable']);
  } finally { s.cleanup(); }
});

test('with no hub adb server nothing is asked: presence says so, reachability is unknown, and no socket opens', async () => {
  const s = side({ inventory: serverDown });
  try {
    const phones = s.rows(await s.view('linux'), 'phones');
    for (const name of ['s24', 's26']) {
      assert.equal(phones[name].presence, 'no adb server');
      assert.deepEqual(phones[name].reachability, { state: 'unknown', checked_at: iso(T0), age_ms: 0, stale: false }, 'the probe ran: there is no server to ask, which is unknown, not reachable');
    }
    assert.equal(s.wire.opened.length, 0);
    assert.deepEqual(s.wire.requests, []);
    assert.equal(s.sleep.calls.length, 0);
    // a server on some other port is not the hub's
    const other = side({ inventory: () => ({ adb_servers: [{ port: 5555, pid: 1 }], emulators: [], xvfb: [] }) });
    try { assert.equal((await other.view('linux')).phones[0].presence, 'no adb server'); assert.equal(other.wire.opened.length, 0); } finally { other.cleanup(); }
  } finally { s.cleanup(); }
});

test('a wire that fails never fails status: adb did not answer, unknown, timer cleared', async () => {
  for (const fail of ['version', 'devices']) {
    const s = side({ wire: fakeWire({ listed: bothUp, fail }) });
    try {
      const view = await s.view('linux');
      for (const row of view.phones) assert.deepEqual([row.presence, row.reachability.state], ['adb did not answer', 'unknown'], fail);
      assert.ok(s.sleep.calls.every(call => call.signal.aborted), 'the timer is cleared');
      assert.ok(s.wire.opened.every(opened => opened.signal.aborted), 'the sockets are closed');
    } finally { s.cleanup(); }
  }
  const broken = side({ wire: Object.assign(() => { throw new Error('no such port'); }, { requests: [], opened: [] }) });
  try { assert.equal((await broken.view('linux')).phones[0].presence, 'adb did not answer'); } finally { broken.cleanup(); }
});

test('a wire that hangs is given up on after the bound: adb did not answer, unknown, and everything is cleaned up', async () => {
  const s = side({ wire: fakeWire({ listed: bothUp, hang: true }) });
  try {
    const view = await s.view('linux');
    for (const row of view.phones) assert.deepEqual([row.presence, row.reachability.state], ['adb did not answer', 'unknown']);
    assert.deepEqual(s.sleep.calls.map(call => call.ms), [5000]);
    assert.ok(s.wire.opened[0].signal.aborted, 'the hung request is aborted');
  } finally { s.cleanup(); }
});

test('a host:port id is tied to its phone by reading ro.serialno over the wire, and an unreadable one is not matched', async () => {
  const wire = fakeWire({ listed: [{ id: '192.168.1.50:41234', state: 'device', model: 'SM_S948U' }, { id: '192.168.1.34:38423', state: 'device', model: 'SM_S928U' }], serials: { '192.168.1.50:41234': S26 } });
  const s = side({ wire });
  try {
    const phones = s.rows(await s.view('linux'), 'phones');
    assert.deepEqual([phones.s26.presence, phones.s26.reachability.state], ['reachable', 'reachable'], 'that phone matched');
    assert.deepEqual([phones.s24.presence, phones.s24.reachability.state], ['absent', 'absent'], 'an unreadable serial is not matched');
    assert.deepEqual(wire.requests, ['host:version', 'host:devices-l', 'host:transport:192.168.1.50:41234', 'shell:getprop ro.serialno', 'host:transport:192.168.1.34:38423', 'shell:getprop ro.serialno']);
    assert.ok(wireOnly(wire.requests));
  } finally { s.cleanup(); }
  const unauthorized = fakeWire({ listed: [{ id: '192.168.1.50:41234', state: 'unauthorized' }], serials: { '192.168.1.50:41234': S26 } });
  const t = side({ wire: unauthorized });
  try {
    assert.equal(s.rows(await t.view('linux'), 'phones').s26.presence, 'absent');
    assert.deepEqual(unauthorized.requests, ['host:version', 'host:devices-l'], 'only a host:port id in device state is read');
  } finally { t.cleanup(); }
});

test('one wedged host:port serial read costs only that phone: the others keep their listed states, and every timer and socket is cleaned up', async () => {
  const wire = fakeWire({ listed: [{ id: '192.168.1.50:41234', state: 'device', model: 'SM_S948U' }, phone(S24)], hangShell: ['192.168.1.50:41234'] });
  const s = side({ wire });
  try {
    const phones = s.rows(await s.view('linux'), 'phones');
    assert.deepEqual([phones.s24.presence, phones.s24.reachability.state], ['reachable', 'reachable'], 'the finished listing is kept');
    assert.deepEqual([phones.s26.presence, phones.s26.reachability.state], ['absent', 'absent'], 'the hung id is unmatched');
    assert.deepEqual(wire.requests, ['host:version', 'host:devices-l', 'host:transport:192.168.1.50:41234', 'shell:getprop ro.serialno']);
    assert.deepEqual(s.sleep.calls.map(call => call.ms).sort((a, b) => a - b), [1500, 5000], 'a short bound per read, inside the probe\'s 5s');
    assert.ok(s.sleep.calls.every(call => call.signal.aborted), 'every timer is cleared');
    assert.ok(wire.opened.every(opened => opened.signal.aborted), 'every socket is closed');
  } finally { s.cleanup(); }
});

test('a host that does not know its key reads nothing: every reading is missing, and presence is still today\'s', async () => {
  const s = side();
  try {
    const view = await s.view(null);
    const missing = { state: 'unknown', checked_at: null, age_ms: null, stale: true };
    for (const row of view.phones) {
      assert.equal(row.presence, 'reachable', 'presence is read as before');
      assert.deepEqual(row.reachability, missing);
    }
    assert.deepEqual(s.wire.requests, ['host:version', 'host:devices-l'], 'the wire is still asked for presence');
    await acquireLease('adb', { holder: 'a', why: 'x', forMs: 60_000, id: 'held', env: s.env, log: () => {}, now: () => T0 });
    assert.deepEqual((await s.view(null)).locks.find(entry => entry.lock === 'adb').reachability, missing);
  } finally { s.cleanup(); }
});

function ipadDocument(patch = {}) {
  const { udid } = loadDevices({}).ios;
  return { result: { devices: [{ identifier: 'IPAD', hardwareProperties: { udid, reality: 'physical', productType: loadDevices({}).ios.model }, connectionProperties: { pairingState: 'paired', tunnelState: 'connected', transportType: 'wired' }, deviceProperties: { name: 'iPad', developerModeStatus: 'enabled', bootState: 'booted', ...patch } }] } };
}

test('the Mac reads the iPad through devicectl, only when a row names ios-lane', async () => {
  const calls = [];
  const s = side({ inventory: serverDown, devicectl: (args, timeout) => { calls.push([args, timeout]); return ipadDocument(); } });
  try {
    await acquireLease('mac-ios', { holder: 'agent-m', why: 'ipad proof', forMs: 60_000, id: 'ipad', env: s.env, log: () => {}, now: () => T0 });
    const view = await s.view('mac');
    const lock = view.locks.find(entry => entry.lock === 'mac-ios');
    assert.equal(lock.resource, 'ios-lane');
    assert.deepEqual(lock.reachability, { state: 'reachable', checked_at: iso(T0), age_ms: 0, stale: false });
    assert.deepEqual(calls, [[['list', 'devices'], 10]]);
    for (const row of view.phones) assert.deepEqual([row.presence, row.reachability.state, row.reachability.stale], ['no adb server', 'unknown', true], 'the Mac owns no phone');
    assert.deepEqual(s.wire.requests, []);
  } finally { s.cleanup(); }
  const quiet = side({ inventory: serverDown, devicectl: () => { throw new Error('devicectl must not be asked: no row names the iPad'); } });
  try { await quiet.view('mac'); } finally { quiet.cleanup(); }
  const linux = side({ devicectl: () => { throw new Error('the Linux host never asks devicectl'); } });
  try {
    await acquireLease('mac-ios', { holder: 'agent-m', why: 'x', forMs: 60_000, id: 'ipad', env: linux.env, log: () => {}, now: () => T0 });
    const lock = (await linux.view('linux')).locks.find(entry => entry.lock === 'mac-ios');
    assert.deepEqual(lock.reachability, { state: 'unknown', checked_at: null, age_ms: null, stale: true }, 'a Resource this host does not own is never read here');
  } finally { linux.cleanup(); }
});

// A `mac-ios` row that is no held lock: only a waiter in its queue, or only a run's Reservation, still names the iPad.
test('a mac-ios row that is only a waiter, or only a Reservation, makes the Mac read the iPad once', async () => {
  const reachable = { state: 'reachable', checked_at: iso(T0), age_ms: 0, stale: false };
  for (const kind of ['waiter', 'reservation']) {
    const calls = [];
    const s = side({ inventory: serverDown, devicectl: (args, timeout) => { calls.push([args, timeout]); return ipadDocument(); } });
    try {
      if (kind === 'waiter') {
        mkdirSync(join(s.env.HUB_LOCK_DIR, 'mac-ios.queue'), { recursive: true });
        writeFileSync(join(s.env.HUB_LOCK_DIR, 'mac-ios.queue', `${String(T0).padStart(15, '0')}-000001-00000001.json`), JSON.stringify(buildTicket('lease', { env: s.env, requested: T0, lease_id: 'w-ios', holder: 'w', why: 'queued', expires_at: iso(T0 + 3_600_000) })));
      } else {
        reserve('mac-ios', { env: { ...s.env, GITHUB_REPOSITORY: 'delorenj/gruvato', GITHUB_RUN_ID: '9' }, now: () => T0, policy: policy(), log: () => {} });
      }
      assert.equal(existsSync(join(s.env.HUB_LOCK_DIR, 'mac-ios.lock')), false, 'the lock is free');
      const view = await s.view('mac');
      const row = kind === 'waiter' ? view.waiters[0] : view.reservations[0];
      assert.equal(view.locks.length, 0);
      assert.equal(row.lock, 'mac-ios');
      assert.equal(row.resource, 'ios-lane', kind);
      assert.deepEqual(row.reachability, reachable, kind);
      assert.deepEqual(calls, [[['list', 'devices'], 10]], `${kind}: devicectl was asked exactly once`);
    } finally { s.cleanup(); }
  }
});

test('the iPad reads offline, unauthorized and unknown from devicectl\'s record, and a devicectl that throws is unknown', async () => {
  const cases = [
    [() => ipadDocument({ bootState: 'shutdown' }), 'offline'],
    [() => ipadDocument({ developerModeStatus: 'disabled' }), 'unauthorized'],
    [() => ({ result: { devices: [] } }), 'absent'],
    [() => { throw new Error('devicectl list devices did not succeed (failed)'); }, 'unknown'],
  ];
  for (const [devicectl, expected] of cases) {
    const s = side({ inventory: serverDown, devicectl });
    try {
      await acquireLease('mac-ios', { holder: 'agent-m', why: 'x', forMs: 60_000, id: 'ipad', env: s.env, log: () => {}, now: () => T0 });
      const lock = (await s.view('mac')).locks.find(entry => entry.lock === 'mac-ios');
      assert.equal(lock.reachability.state, expected);
    } finally { s.cleanup(); }
  }
});

test('a lock that is no Resource has no resource and no reachability', async () => {
  const s = side();
  try {
    const dir = join(s.env.HUB_LOCK_DIR, 's3-index.lock');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname(), repo: 'delorenj/earshot', run: '5', started_at: iso(T0) }));
    const lock = (await s.view('linux')).locks.find(entry => entry.lock === 's3-index');
    assert.equal(lock.resource, null);
    assert.equal(lock.reachability, null);
    assert.equal(lock.kind, 'lock');
  } finally { s.cleanup(); }
});

test('the walk reaches a free res-<slug> and emulator-<n> queue, skips an emulator past the pool, and never walks a service or registry.json', async () => {
  const s = side();
  try {
    const locks = s.env.HUB_LOCK_DIR;
    const ticket = (queue, id) => {
      mkdirSync(join(locks, queue), { recursive: true });
      writeFileSync(join(locks, queue, `${String(T0).padStart(15, '0')}-000001-00000001.json`), JSON.stringify(buildTicket('lease', { env: s.env, requested: T0, lease_id: id, holder: 'w', why: 'queued', expires_at: iso(T0 + 3_600_000) })));
    };
    ticket('emulator-3.queue', 'w-e3');
    ticket('res-foo.queue', 'w-foo');
    ticket('emulator-9.queue', 'w-e9');       // past MAX_POOL
    ticket('emulator-03.queue', 'w-e03');     // not a slot's name
    ticket('emulator-0.queue', 'w-e0');
    ticket('res-Bad_Name.queue', 'w-bad');    // not a slug
    ticket('hub-api.queue', 'w-api');         // a service name
    ticket('s3-index.queue', 'w-s3');         // not a Resource
    writeFileSync(join(locks, 'registry.json'), '{"resources":[]}');
    mkdirSync(join(locks, 'registry.reservations'), { recursive: true });   // the word `registry` is reserved, never a Resource
    const view = await s.view('linux');
    assert.deepEqual(view.waiters.map(waiter => [waiter.lock, waiter.lease_id, waiter.resource]), [['emulator-3', 'w-e3', 'emulator'], ['res-foo', 'w-foo', 'res-foo']]);
    assert.ok(view.waiters.every(waiter => waiter.reachability !== null && waiter.reachability.stale === true), 'nobody checked a Resource this host has no transport for');
    assert.equal(statSync(join(locks, 'registry.json')).size, 16, 'registry.json is untouched');
  } finally { s.cleanup(); }
});

test('a broken policy never fails status: readings are stale and ETAs are null', async () => {
  const s = side({ settings: { queue: {} } });
  try {
    await acquireLease('adb', { holder: 'agent-a', why: 'x', forMs: 3_600_000, id: 'held', env: s.env, log: () => {}, now: () => T0 });
    mkdirSync(join(s.env.HUB_LOCK_DIR, 'adb.queue'), { recursive: true });
    writeFileSync(join(s.env.HUB_LOCK_DIR, 'adb.queue', `${String(T0).padStart(15, '0')}-000001-00000001.json`), JSON.stringify(buildTicket('lease', { env: s.env, requested: T0, lease_id: 'next', holder: 'b', why: 'y', expires_at: iso(T0 + 3_600_000) })));
    const result = await s.cli(['status', '--json']);
    assert.equal(result.code, 0, result.err.join('\n'));
    const view = JSON.parse(result.out.join('\n'));
    for (const row of view.phones) assert.deepEqual([row.reachability.state, row.reachability.stale, row.reachability.age_ms], ['reachable', true, 0], 'shown with its age, never as current');
    assert.deepEqual(view.waiters.map(waiter => [waiter.lease_id, waiter.eta]), [['next', null]]);
  } finally { s.cleanup(); }
});

test('the freshness limit comes from the policy: a reading older than it is shown with its age and flagged stale', async () => {
  for (const [limit, stale] of [[1, true], [60, false]]) {
    const s = side();
    try {
      // The reader's clock moves 2 s between taking the reading and showing it.
      let clock = T0;
      const ctx = claims.createContext({ env: s.env, now: () => { clock += 2000; return clock; }, sleep: quickSleep(), adbWire: s.wire, inventory: serverUp, policy: { ...policy(), registry: { reachability_max_age_s: limit } }, fleet: claims.loadFleet(s.env) });
      const row = (await claims.statusView('linux', { audience: 'local' }, ctx)).phones[0];
      assert.deepEqual([row.reachability.state, row.reachability.age_ms, row.reachability.stale], ['reachable', 2000, stale], `limit ${limit}s`);
    } finally { s.cleanup(); }
  }
});

// ---- audiences ----

test('a service sees no serial, UDID or adb id of a QA Resource, and no key is removed; local sees everything', async () => {
  const s = side();
  try {
    await acquireLease('s24', { holder: 'qa-agent', why: 'qa run', forMs: 3_600_000, id: 'qa-lease', env: s.env, log: () => {}, now: () => T0 });
    const owner = JSON.parse(readFileSync(join(s.env.HUB_LOCK_DIR, 's24.lock', 'owner.json'), 'utf8'));
    owner.device = { phone: 's24', serial: S24, adb_id: usbId(S24), adb_port: 5037 };
    writeFileSync(join(s.env.HUB_LOCK_DIR, 's24.lock', 'owner.json'), JSON.stringify(owner));
    const local = await s.view('linux', { audience: 'local', qa_ids: ['s24'] });
    const service = await s.view('linux', { audience: 'service', qa_ids: ['s24'] });
    const open = await s.view('linux', { audience: 'service', qa_ids: [] });
    const [lockLocal, lockService] = [local, service].map(view => view.locks.find(entry => entry.lock === 's24'));
    assert.deepEqual([lockLocal.phone.serial, lockLocal.phone.adb_id], [S24, usbId(S24)]);
    assert.deepEqual(lockService.phone, { phone: 's24', serial: null, adb_id: null, adb_port: 5037 }, 'the nested keys stay, their values go');
    const [phoneLocal, phoneService] = [local, service].map(view => view.phones.find(row => row.device === 's24'));
    assert.equal(phoneLocal.serial, S24);
    assert.deepEqual([phoneService.serial, phoneService.adb_id], [null, null]);
    assert.deepEqual(Object.keys(phoneService), Object.keys(phoneLocal), 'no key is ever removed');
    assert.deepEqual(Object.keys(lockService), Object.keys(lockLocal));
    assert.equal(service.phones.find(row => row.device === 's26').serial, S26, 'a Resource outside the QA set is untouched');
    assert.equal(service.phones.find(row => row.device === 's24').model, 'SM-S928U', 'only the identifying values go');
    assert.equal(open.phones.find(row => row.device === 's24').serial, S24, 'an empty QA set redacts nothing');
    assert.equal(service.phones.find(row => row.device === 's24').reachability.state, 'reachable', 'a QA phone\'s Reachability is still shown');
  } finally { s.cleanup(); }
});

test('any other audience is HUB_USAGE, before anything is read', async () => {
  const s = side();
  try {
    for (const audience of ['admin', 'LOCAL', '', undefined, null, 5]) {
      await assert.rejects(claims.statusView('linux', { audience }, s.ctx), error => error.code === 'HUB_USAGE' && /audience/.test(error.message), String(audience));
    }
    await assert.rejects(claims.statusView('linux', undefined, s.ctx), error => error.code === 'HUB_USAGE');
    await assert.rejects(claims.statusView('linux', null, s.ctx), error => error.code === 'HUB_USAGE');
    assert.deepEqual(s.wire.requests, [], 'nothing was asked');
    assert.equal(claims.exitCodeOf(Object.assign(new Error('x'), { code: 'HUB_USAGE' })), 2);
  } finally { s.cleanup(); }
});

// ---- read only, and only the wire ----

test('status asks only the wire\'s read-only requests: no adb client, no start-server, connect or mdns argv', async () => {
  const wire = fakeWire({ listed: [{ id: '192.168.1.50:41234', state: 'device' }, phone(S24)], serials: { '192.168.1.50:41234': S26 } });
  const s = side({ wire });
  try {
    await s.view('linux');
    await s.view(null);
    assert.ok(wireOnly(wire.requests), wire.requests.join(', '));
    assert.ok(!wire.requests.some(request => /start-server|connect|mdns|kill-server|disconnect/.test(request)));
    assert.equal(s.factoryCalls.length, 0, 'the adb client factory was never called');
    assert.equal(s.adbRan(), false, 'the adb binary never ran');
    const source = readFileSync(fileURLToPath(new URL('./claims.mjs', import.meta.url)), 'utf8');
    const status = source.slice(source.indexOf('// ---- status ----'));
    assert.doesNotMatch(status, /findPhone|startServer|mdnsServices|createAsyncAdb|adbFactory|\.connect\(/, 'the status builder has no path to the adb client');
  } finally { s.cleanup(); }
});

// A sha256 of every file under the dirs, by relative path: any write, new file or removal changes it.
function digest(...dirs) {
  const hash = createHash('sha256');
  const walk = (dir, base) => {
    let names = [];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { hash.update(`d:${base}/${name}\n`); walk(path, `${base}/${name}`); } else hash.update(`f:${base}/${name}:${readFileSync(path).toString('hex')}\n`);
    }
  };
  for (const dir of dirs) walk(dir, dir === dirs[0] ? 'locks' : 'events');
  return hash.digest('hex');
}

test('status and status --json leave the lock dir and the Event Log byte-identical', async () => {
  const s = side();
  try {
    const runEnv = { ...s.env, GITHUB_REPOSITORY: 'delorenj/earshot', GITHUB_RUN_ID: '9' };
    await acquireLease('adb', { holder: 'agent-a', why: 'device proof', forMs: 3_600_000, id: 'held', env: s.env, log: () => {} });
    await acquireLease('s24', { holder: 'agent-b', why: 'qa', forMs: 3_600_000, id: 'held-2', env: s.env, log: () => {} });
    reserve('mac-ios', { env: runEnv, policy: policy(), log: () => {} });
    const locks = s.env.HUB_LOCK_DIR;
    const ticket = (queue, kind, id) => {
      mkdirSync(join(locks, queue), { recursive: true });
      const body = kind === 'job' ? buildTicket('job', { env: { ...s.env, GITHUB_REPOSITORY: 'delorenj/gruvato', GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'android' }, requested: Date.now() }) : buildTicket('lease', { env: s.env, requested: Date.now(), lease_id: id, holder: 'w', why: 'queued', expires_at: iso(Date.now() + 3_600_000) });
      writeFileSync(join(locks, queue, `${String(Date.now()).padStart(15, '0')}-000001-0000000${id.length}.json`), JSON.stringify(body));
    };
    ticket('adb.queue', 'job', 'j');
    ticket('res-foo.queue', 'lease', 'w-foo');
    ticket('emulator-2.queue', 'lease', 'w-e2');
    const before = digest(locks, s.env.HUB_EVENT_DIR);
    assert.ok(readdirSync(s.env.HUB_EVENT_DIR).length > 0, 'the Event Log has history to protect');
    await s.view('linux');
    await s.view(null, { audience: 'service', qa_ids: ['s24'] });
    assert.equal((await s.cli(['status'])).code, 0);
    assert.equal((await s.cli(['status', '--json'])).code, 0);
    assert.equal((await s.cli(['status', '--json'], { hostKey: () => { throw Object.assign(new Error('unknown'), { code: 'HUB_HOST_UNKNOWN' }); } })).code, 0);
    assert.equal(digest(locks, s.env.HUB_EVENT_DIR), before, 'nothing was written, created or removed');
  } finally { s.cleanup(); }
});

// ---- the CLI ----

test('the CLI resolves the host key through its seam, passes null when it is unknown, and a missing key never fails status', async () => {
  const s = side();
  try {
    const keyed = JSON.parse((await s.cli(['status', '--json'], { hostKey: () => 'linux' })).out.join('\n'));
    assert.equal(keyed.phones[0].reachability.state, 'reachable');
    const unknown = await s.cli(['status', '--json'], { hostKey: () => { throw Object.assign(new Error('this host does not know which host it is'), { code: 'HUB_HOST_UNKNOWN' }); } });
    assert.equal(unknown.code, 0);
    assert.deepEqual(unknown.err, []);
    const view = JSON.parse(unknown.out.join('\n'));
    assert.deepEqual(view.phones.map(row => [row.presence, row.reachability]), [['reachable', { state: 'unknown', checked_at: null, age_ms: null, stale: true }], ['reachable', { state: 'unknown', checked_at: null, age_ms: null, stale: true }]]);
    // no seam and no key file: the real resolver reports the host unknown and status goes on
    const none = await runCli(s.env, ['status', '--json'], { adbWire: s.wire, inventory: serverUp, policy: policy(), now: () => T0 });
    assert.equal(none.code, 0);
    assert.equal(JSON.parse(none.out.join('\n')).phones[0].reachability.stale, true);
    // any other failure of the resolver is still a failure
    const broken = await s.cli(['status', '--json'], { hostKey: () => { throw new Error('boom'); } });
    assert.equal(broken.code, 1);
  } finally { s.cleanup(); }
});

test('the text status is byte-identical whatever the host key says', async () => {
  const s = side();
  try {
    const known = await s.cli(['status'], { hostKey: () => 'linux' });
    const unknown = await s.cli(['status'], { hostKey: () => { throw Object.assign(new Error('x'), { code: 'HUB_HOST_UNKNOWN' }); } });
    assert.equal(known.code, 0);
    // The one difference is the linux host's REMOTE HOSTS block (Story 8.1), which is its last block.
    const at = known.out.findIndex(line => line.startsWith('REMOTE HOSTS'));
    assert.ok(at > 0, 'the linux run has the REMOTE HOSTS block');
    assert.deepEqual(known.out.slice(0, at), unknown.out);
    assert.ok(!unknown.out.some(line => line.startsWith('REMOTE HOSTS')));
    assert.equal(known.out[0], 'PHONES (read only; adb is queried, never connected)');
    assert.match(known.out[1], /^ {2}s24 {2}free {2}reachable {2}SM-S928U {2}serial R5CX31AEJDA {2}lock s24$/);
    assert.ok(!known.out.join('\n').includes('reachability'), 'the text output has no new fields');
  } finally { s.cleanup(); }
});

// ---- Story 8.1: remote hosts and expected_end ----

const statusBody = (hosts, extra = {}) => ({ format: 1, contract: 1, hosts, registry: { rev: 0, source: 'seed', resources: [] }, stale: {}, checked_at: iso(T0), ...extra });
const hubView = { phones: [], locks: [{ lock: 'mac-ios' }], waiters: [{ lock: 'mac-ios' }, { lock: 'mac-ios' }], reservations: [], inventory: {}, emulators: [] };

// A fake Hub API: `/health` is the service, `/status` answers `status` (a function of the call count, or a body), and every call is recorded.
function fakeApi(status) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method ?? 'GET' });
    const json = (code, body) => ({ status: code, headers: { get: () => 'application/json; charset=utf-8' }, text: async () => JSON.stringify(body) });
    if (path === '/health') return json(200, { ok: true, service: 'mobile-deploy-hub-api', contract: 1 });
    if (path === '/status') return typeof status === 'function' ? status() : json(200, status);
    return json(404, {});
  };
  return { fetchImpl, calls };
}

test('hub-device status on linux with the Hub API down lists the Mac unavailable (api-down), exits 0 and writes nothing', async () => {
  const s = side();
  try {
    await acquireLease('adb', { holder: 'agent-a', why: 'device proof', forMs: 3_600_000, id: 'held', env: s.env, log: () => {}, now: () => T0 });
    const before = digest(s.env.HUB_LOCK_DIR, s.env.HUB_EVENT_DIR);
    const json = await s.cli(['status', '--json']);
    assert.equal(json.code, 0, json.err.join('\n'));
    const body = JSON.parse(json.out.join('\n'));
    assert.deepEqual(body.remote_hosts, { mac: { state: 'unavailable', reason: 'api-down', view: null, stale: null } });
    assert.deepEqual(Object.keys(body).slice(0, 6), ['phones', 'locks', 'waiters', 'reservations', 'inventory', 'emulators'], 'every v1a key stays in place');
    const text = await s.cli(['status']);
    assert.equal(text.code, 0);
    assert.ok(text.out.includes('REMOTE HOSTS (from the Hub API)'));
    assert.ok(text.out.includes('  mac  unavailable (the Hub API is not answering)'));
    assert.equal(digest(s.env.HUB_LOCK_DIR, s.env.HUB_EVENT_DIR), before, 'status stays read only');
  } finally { s.cleanup(); }
});

test('hub-device status on linux takes the Mac from /status: its view and stale, never its own host, with not-served and bad-answer as reasons', async () => {
  const s = side();
  try {
    const up = fakeApi(statusBody({ linux: { phones: [] }, mac: hubView }, { stale: { mac: { since: iso(T0 - 60_000) } } }));
    const json = await s.cli(['status', '--json'], { fetchImpl: up.fetchImpl });
    const body = JSON.parse(json.out.join('\n'));
    assert.deepEqual(Object.keys(body.remote_hosts), ['mac'], 'the own host is not listed');
    assert.deepEqual(body.remote_hosts.mac, { state: 'available', reason: null, view: hubView, stale: { since: iso(T0 - 60_000) } });
    assert.deepEqual(up.calls.map(call => `${call.method} ${call.path}`), ['GET /health', 'GET /status'], 'one read-only GET behind the health probe');
    const text = await s.cli(['status'], { fetchImpl: up.fetchImpl });
    assert.ok(text.out.includes(`  mac  1 held, 2 waiting (from the Hub API)  [stale since ${iso(T0 - 60_000)}]`), text.out.join('\n'));
    const fresh = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ linux: {}, mac: hubView })).fetchImpl });
    assert.ok(fresh.out.includes('  mac  1 held, 2 waiting (from the Hub API)'));
    const missing = JSON.parse((await s.cli(['status', '--json'], { fetchImpl: fakeApi(statusBody({ linux: {} })).fetchImpl })).out.join('\n'));
    assert.deepEqual(missing.remote_hosts.mac, { state: 'unavailable', reason: 'not-served', view: null, stale: null });
    for (const bad of [{ nope: 1 }, [], 'x', { hosts: [] }, { format: 2, hosts: { mac: {} }, stale: {} }, { format: 1, hosts: {}, stale: [] }]) {
      const answer = JSON.parse((await s.cli(['status', '--json'], { fetchImpl: fakeApi(bad).fetchImpl })).out.join('\n'));
      assert.deepEqual(answer.remote_hosts.mac, { state: 'unavailable', reason: 'bad-answer', view: null, stale: null }, JSON.stringify(bad));
    }
  } finally { s.cleanup(); }
});

test('hub-device status on linux gives up on a /status that never answers: exit 0, the Mac unavailable (api-down)', async () => {
  const s = side();
  try {
    const hung = async (url, init = {}) => {
      if (new URL(url).pathname === '/health') return { status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ ok: true, service: 'mobile-deploy-hub-api', contract: 1 }) };
      return new Promise((_, reject) => { init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
    };
    // The seam stands in for the default 5 s cap: the exchange is aborted by its signal, never waited out.
    const timeout = () => AbortSignal.timeout(20);
    const result = await s.cli(['status', '--json'], { fetchImpl: hung, timeout });
    assert.equal(result.code, 0, result.err.join('\n'));
    assert.deepEqual(JSON.parse(result.out.join('\n')).remote_hosts.mac, { state: 'unavailable', reason: 'api-down', view: null, stale: null });
  } finally { s.cleanup(); }
});

test('hub-device status on linux caps its /status exchange at 5 s by default (no timeout seam): never the client\'s 30 s margin', async () => {
  const s = side();
  const real = AbortSignal.timeout;
  const asked = [];
  // Record every bound the default asks for; hand back a signal that never fires, so the test waits on nothing.
  AbortSignal.timeout = ms => { asked.push(ms); return new AbortController().signal; };
  try {
    const api = fakeApi(statusBody({ linux: hubView }));
    const result = await s.cli(['status', '--json'], { fetchImpl: api.fetchImpl });
    assert.equal(result.code, 0, result.err.join('\n'));
    assert.deepEqual(api.calls.map(call => call.path), ['/health', '/status']);
    assert.equal(asked.length, 2, `${asked}`);
    assert.ok(asked.every(ms => ms > 0 && ms <= 5000), `every exchange is bounded at 5 s or less: ${asked}`);
  } finally { AbortSignal.timeout = real; s.cleanup(); }
});

test('the REMOTE HOSTS counts leave stale Holds and stale tickets out, and a non-object stale marks the host [stale]', async () => {
  const s = side();
  try {
    const view = { ...hubView, locks: [{ lock: 'mac-ios', stale: false }, { lock: 'old', stale: true }], waiters: [{ lock: 'mac-ios' }, { lock: 'mac-ios', stale: true }] };
    const text = await s.cli(['status'], { fetchImpl: fakeApi(statusBody({ linux: {}, mac: view }, { stale: { mac: true } })).fetchImpl });
    assert.ok(text.out.includes('  mac  1 held, 1 waiting (from the Hub API)  [stale]'), text.out.join('\n'));
  } finally { s.cleanup(); }
});

test('a job Hold has an expected_end from the same ETA: live inside its allowance, null when stale', async () => {
  const s = side();
  try {
    const jobEnv = { ...s.env, GITHUB_REPOSITORY: 'delorenj/gruvato', GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'android' };
    const lockOf = name => join(s.env.HUB_LOCK_DIR, `${name}.lock`);
    const own = (name, owner) => { mkdirSync(lockOf(name), { recursive: true }); writeFileSync(join(lockOf(name), 'owner.json'), JSON.stringify(owner)); };
    const owner = started => ({ pid: process.pid, host: hostname(), host_id: null, repo: 'delorenj/gruvato', run: '77', attempt: '1', job: 'android', started_at: iso(started) });
    const started = T0 - 120_000;
    own('adb', owner(started));
    const lock = (await s.view()).locks.find(entry => entry.lock === 'adb');
    assert.equal(lock.kind, 'lock');
    const hi = eta({ owner: { ...owner(started), kind: 'job' }, view: [], file: null }, [], policy(), T0).hi_ms;
    assert.ok(Number.isFinite(hi) && hi > 0, 'the job has a known allowance');
    assert.equal(lock.stale, false);
    assert.equal(lock.expected_end, new Date(T0 + hi).toISOString());
    // A job lock whose process is gone is stale: no end.
    own('adb', { ...owner(started), pid: 2_147_483_000 });
    const gone = (await s.view()).locks.find(entry => entry.lock === 'adb');
    assert.deepEqual([gone.stale, gone.expected_end], [true, null]);
  } finally { s.cleanup(); }
});

test('hub-device status makes no Hub API call and prints no REMOTE HOSTS block when the host key is null or mac', async () => {
  const s = side();
  try {
    for (const hostKey of [() => null, () => 'mac', () => { throw Object.assign(new Error('x'), { code: 'HUB_HOST_UNKNOWN' }); }]) {
      const api = fakeApi(statusBody({ linux: {}, mac: hubView }));
      const json = await s.cli(['status', '--json'], { hostKey, fetchImpl: api.fetchImpl, devicectl: async () => ({ result: { devices: [] } }) });
      assert.equal(json.code, 0, json.err.join('\n'));
      assert.deepEqual(JSON.parse(json.out.join('\n')).remote_hosts, {});
      const text = await s.cli(['status'], { hostKey, fetchImpl: api.fetchImpl, devicectl: async () => ({ result: { devices: [] } }) });
      assert.ok(!text.out.some(line => line.includes('REMOTE HOSTS')));
      assert.deepEqual(api.calls, [], 'no call at all');
    }
  } finally { s.cleanup(); }
});

test('a Hold carries expected_end: the Lease\'s end from the one ETA, never past expires_at, null when stale or unknown', async () => {
  const s = side();
  try {
    await acquireLease('adb', { holder: 'agent-a', why: 'device proof', forMs: 3_600_000, id: 'held', env: s.env, log: () => {}, now: () => T0 });
    const bare = (await s.view()).locks.find(entry => entry.lock === 'adb');
    assert.equal(bare.expected_end, bare.expires_at, 'with no history the stated duration is the answer');
    // A history of agent Leases that used half their time: the end is before the expiry.
    const low = { ...policy(), queue: { ...policy().queue, eta_low_data_min_holds: 1 } };
    const history = side({ settings: low });
    try {
      await acquireLease('adb', { holder: 'agent-a', why: 'device proof', forMs: 3_600_000, id: 'held', env: history.env, log: () => {}, now: () => T0 });
      appendEvent({ event: 'release', hold_kind: 'lease', held_ms: 1_800_000, for_ms: 3_600_000, claimant: { kind: 'agent' } }, { env: history.env, now: () => T0 - 60_000, log: () => {} });
      const lock = (await history.view()).locks.find(entry => entry.lock === 'adb');
      assert.ok(Date.parse(lock.expected_end) < Date.parse(lock.expires_at), `${lock.expected_end} is before ${lock.expires_at}`);
      assert.ok(Date.parse(lock.expected_end) > T0);
    } finally { history.cleanup(); }
    // A broken policy: the ETA fails, the row stays and says null.
    const broken = side({ settings: { queue: {} } });
    try {
      await acquireLease('adb', { holder: 'agent-a', why: 'x', forMs: 3_600_000, id: 'held', env: broken.env, log: () => {}, now: () => T0 });
      assert.equal((await broken.view()).locks.find(entry => entry.lock === 'adb').expected_end, null);
    } finally { broken.cleanup(); }
  } finally { s.cleanup(); }
});

test('an unauthorized s24 lease still exits 75 with HUB_DEVICE_AWAY s24', async () => {
  const s = side({ wire: fakeWire({ listed: [phone(S24, 'unauthorized'), phone(S26)] }) });
  try {
    const adb = { startServer: async () => {}, devices: async () => [{ id: usbId(S24), state: 'unauthorized' }, { id: usbId(S26), state: 'device' }], prop: async () => '', mdnsServices: async () => new Map() };
    const result = await s.cli(['lease', 's24', '--for', '5m', '--why', 'x', '--wait', '0'], { adbFactory: () => adb });
    assert.deepEqual([result.code, result.out], [75, ['HUB_DEVICE_AWAY s24']]);
    assert.match(result.err.join('\n'), /s24 is away: unauthorized/);
    assert.equal(existsSync(join(s.env.HUB_LOCK_DIR, 's24.lock')), false, 'nothing is held');
  } finally { s.cleanup(); }
});

test('hub-device status as a child process reads the hub port over the wire and runs no adb binary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'status-view-child-'));
  let hub = null;
  try {
    const adb = join(root, 'adb');
    writeFileSync(adb, `#!/bin/sh\necho "$*" >> "${root}/calls.log"\nexit 1\n`);
    chmodSync(adb, 0o755);
    hub = await fakeHub({ listed: [phone(S24), phone(S26, 'unauthorized')] });
    const env = { PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_ADB: adb, HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_ADB_SERVER_PORT: String(hub.server.port), ANDROID_ADB_SERVER_PORT: '15170' };
    const child = spawn(process.execPath, [tool, 'status', '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.resume();
    const code = await new Promise(done => child.on('close', status => done(status)));
    assert.equal(code, 0, out);
    const view = JSON.parse(out);
    const phones = Object.fromEntries(view.phones.map(row => [row.device, row]));
    assert.deepEqual([phones.s24.presence, phones.s26.presence], ['reachable', 'unauthorized']);
    assert.ok(view.phones.every(row => row.reachability.stale === true && row.reachability.state === 'unknown'), 'no host key file: nothing is read, nothing is called reachable');
    assert.deepEqual(hub.server.requests, ['host:version', 'host:devices-l']);
    assert.ok(!existsSync(join(root, 'calls.log')), 'no adb client: no start-server, connect or mdns');
  } finally {
    await hub?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseDevicesLong reads host:devices-l, and createAdbWire.devicesLong speaks it to a real socket', async () => {
  const text = [
    `${S26}            device usb:1-1 product:e3qxeea model:SM_S948U device:e3q transport_id:1`,
    '192.168.1.50:41234     device product:p model:SM_S928U device:d transport_id:7',
    'XYZ                    unauthorized usb:1-2 transport_id:3',
    'W                      no permissions (user in plugdev group; are your udev rules wrong?) usb:1-3 transport_id:4',
    '',
  ].join('\n');
  assert.deepEqual(parseDevicesLong(text), [
    { id: S26, state: 'device', model: 'SM_S948U', product: 'e3qxeea', device: 'e3q', transport_id: '1' },
    { id: '192.168.1.50:41234', state: 'device', model: 'SM_S928U', product: 'p', device: 'd', transport_id: '7' },
    { id: 'XYZ', state: 'unauthorized', model: null, product: null, device: null, transport_id: '3' },
    { id: 'W', state: 'no', model: null, product: null, device: null, transport_id: '4' },
  ]);
  assert.deepEqual(parseDevicesLong(''), []);
  const server = await fakeAdbServer({ listed: [phone(S24), phone(S26, 'offline')], serials: { 'x:1': S26 } });
  try {
    const wire = createAdbWire(server.port);
    assert.equal(await wire.version(), '0041');
    assert.deepEqual((await wire.devicesLong()).map(entry => [entry.id, entry.state, entry.model]), [[usbId(S24), 'device', 'SM_S928U'], [usbId(S26), 'offline', null]]);
    assert.equal((await wire.shell('x:1', 'getprop ro.serialno')).trim(), S26);
    assert.deepEqual(server.requests, ['host:version', 'host:devices-l', 'host:transport:x:1', 'shell:getprop ro.serialno']);
  } finally { await server.close(); }
});

// ---- Story 5.5: deploy targets are marked ----

const jobTicket = (s, name, repo, run, n = 1, extra = {}) => {
  mkdirSync(join(s.env.HUB_LOCK_DIR, `${name}.queue`), { recursive: true });
  const job = buildTicket('job', { env: { ...s.env, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'android' }, requested: T0, ...extra });
  writeFileSync(join(s.env.HUB_LOCK_DIR, `${name}.queue`, `${String(T0).padStart(15, '0')}-00000${n}-0000000${n}.json`), JSON.stringify(job));
};

test('every row carries deploy_target from the seed: s26 true, s24 and the emulator Pool false, res-* false, no Resource null', async () => {
  const s = side();
  try {
    await acquireLease('adb', { holder: 'agent-a', why: 'device proof', forMs: 3_600_000, id: 'held', env: s.env, log: () => {}, now: () => T0 });
    jobTicket(s, 'adb', 'delorenj/gruvato', '77');
    reserve('adb', { env: { ...s.env, GITHUB_REPOSITORY: 'delorenj/earshot', GITHUB_RUN_ID: '9' }, now: () => T0, policy: policy(), log: () => {} });
    await acquireLease('emulator', { holder: 'agent-e', why: 'emulator proof', forMs: 3_600_000, id: 'emu', env: s.env, log: () => {}, now: () => T0 });
    mkdirSync(join(s.env.HUB_LOCK_DIR, 'res-foo.queue'), { recursive: true });
    jobTicket(s, 'res-foo', 'delorenj/gruvato', '78', 2);
    const dir = join(s.env.HUB_LOCK_DIR, 's3-index.lock');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname(), repo: 'delorenj/earshot', run: '5', started_at: iso(T0) }));
    const view = await s.view();
    const marks = list => view[list].map(row => [row.resource, row.deploy_target]);
    assert.deepEqual(marks('phones'), [['s24', false], ['s26', true]]);
    assert.deepEqual(view.locks.map(row => [row.lock, row.resource, row.deploy_target]).sort(), [['adb', 's26', true], ['emulator', 'emulator', false], ['s3-index', null, null]]);
    assert.ok(view.waiters.some(row => row.resource === 's26' && row.deploy_target === true));
    assert.deepEqual(view.waiters.filter(row => row.lock === 'res-foo').map(row => [row.resource, row.deploy_target]), [['res-foo', false]]);
    assert.deepEqual(marks('reservations'), [['s26', true]]);
    for (const row of [...view.phones, ...view.locks, ...view.waiters, ...view.reservations]) {
      const keys = Object.keys(row);
      assert.equal(keys.indexOf('deploy_target'), keys.indexOf('resource') + 1);
      assert.equal(keys.indexOf('reachability'), keys.indexOf('deploy_target') + 1);
    }
  } finally { s.cleanup(); }
});

test('an emulator row is not a deploy target', async () => {
  const s = side();
  try {
    const records = join(s.env.HUB_LOCK_DIR, 'emulators');
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, 'e-aaaaaaaaaaaa.json'), JSON.stringify({ lease_id: 'e-aaaaaaaaaaaa', slot: 'emulator-1', profile: 'default', serial: 'emulator-5554', console_port: 5554, adb_server_port: 15170, avd: { name: 'hub-a' }, created_at: iso(T0), pids: [] }));
    assert.deepEqual((await s.view()).emulators.map(row => [row.resource, row.deploy_target]), [['emulator', false]]);
  } finally { s.cleanup(); }
});

test('a mac-ios lock row is ios-lane and a deploy target', async () => {
  const s = side({ inventory: serverDown, devicectl: () => { throw new Error('unreadable'); } });
  try {
    await acquireLease('mac-ios', { holder: 'agent-m', why: 'ipad proof', forMs: 60_000, id: 'ipad', env: s.env, log: () => {}, now: () => T0 });
    const lock = (await s.view('mac')).locks.find(entry => entry.lock === 'mac-ios');
    assert.deepEqual([lock.resource, lock.deploy_target], ['ios-lane', true]);
  } finally { s.cleanup(); }
});

test('local status keeps every value of a dedicated_qa phone; only the service audience redacts it', async () => {
  const s = side();
  try {
    const qa = seed(loadDevices(s.env), { qaDevices: () => [{ name: 'S24', model: 'x', serial: S24, allowed_users: [0] }] });
    const qaIds = dedicatedQaIds(qa);
    assert.deepEqual(qaIds, ['s24']);
    const plain = await s.view('linux', { audience: 'local' });
    const local = await s.view('linux', { audience: 'local', qa_ids: qaIds });
    const service = await s.view('linux', { audience: 'service', qa_ids: qaIds });
    assert.deepEqual(local.phones, plain.phones, 'qa_ids never changes what local shows');
    assert.equal(local.phones.find(row => row.device === 's24').serial, S24);
    assert.equal(service.phones.find(row => row.device === 's24').serial, null);
    assert.equal(service.phones.find(row => row.device === 's24').deploy_target, false, 'a redacted row keeps its mark');
    assert.ok(!JSON.stringify(local).includes('allowed_users'));
  } finally { s.cleanup(); }
});

test('the text status prints one DEPLOY TARGET line between WAITERS and RESERVATIONS for a held, waited-on or reserved deploy target', async () => {
  const s = side();
  try {
    await acquireLease('adb', { holder: 'agent-a', why: 'device proof', forMs: 3_600_000, id: 'held', env: s.env, log: () => {}, now: () => T0 });
    jobTicket(s, 'adb', 'delorenj/gruvato', '77');
    reserve('adb', { env: { ...s.env, GITHUB_REPOSITORY: 'delorenj/earshot', GITHUB_RUN_ID: '9' }, now: () => T0, policy: policy(), log: () => {} });
    const { code, out } = await s.cli(['status']);
    assert.equal(code, 0);
    const lines = out.filter(line => line.startsWith('DEPLOY TARGET'));
    assert.deepEqual(lines, ['DEPLOY TARGET s26 (lock adb)  held by LEASE held holder=agent-a  1 waiting  1 reserved  deploys install here; a lease on it holds deploys back']);
    const at = out.indexOf(lines[0]);
    assert.ok(out.findIndex(line => line === 'WAITERS') < at && at < out.indexOf('RESERVATIONS'));
    assert.ok(out.slice(out.indexOf('WAITERS'), at).every(line => !line.startsWith('INVENTORY')));
  } finally { s.cleanup(); }
});

test('a job lock holding a deploy target says so, free with a waiter says free, and a stale job lock is marked', async () => {
  const s = side();
  try {
    jobTicket(s, 'adb', 'delorenj/gruvato', '77');
    const free = (await s.cli(['status'])).out.filter(line => line.startsWith('DEPLOY TARGET'));
    assert.deepEqual(free, ['DEPLOY TARGET s26 (lock adb)  free  1 waiting  deploys install here; a lease on it holds deploys back']);
    const dir = join(s.env.HUB_LOCK_DIR, 'adb.lock');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 7, host: hostname(), repo: 'delorenj/earshot', run: '5', started_at: iso(T0 - 86_400_000) }));
    assert.equal((await s.view()).locks.find(entry => entry.lock === 'adb').stale, true, 'the job lock is stale');
    const held = (await s.cli(['status'])).out.filter(line => line.startsWith('DEPLOY TARGET'));
    assert.deepEqual(held, ['DEPLOY TARGET s26 (lock adb)  held by JOB LOCK delorenj/earshot run 5  [stale]  1 waiting  deploys install here; a lease on it holds deploys back']);
  } finally { s.cleanup(); }
});

test('an expired Lease on a deploy target is marked [stale] on its DEPLOY TARGET line', async () => {
  const s = side();
  try {
    await acquireLease('adb', { holder: 'agent-a', why: 'old', forMs: 60_000, id: 'old', env: s.env, log: () => {}, now: () => T0 - 3_600_000 });
    assert.equal((await s.view()).locks.find(entry => entry.lock === 'adb').stale, true, 'the lease is stale');
    const lines = (await s.cli(['status'])).out.filter(line => line.startsWith('DEPLOY TARGET'));
    assert.deepEqual(lines, ['DEPLOY TARGET s26 (lock adb)  held by LEASE old holder=agent-a  [stale]  0 waiting  deploys install here; a lease on it holds deploys back']);
  } finally { s.cleanup(); }
});

test('a deploy target whose only waiter and only Reservation are stale prints no DEPLOY TARGET line', async () => {
  const s = side();
  try {
    jobTicket(s, 'adb', 'delorenj/gruvato', '77', 1, { pid: 2 ** 22 + 7 });
    reserve('adb', { env: { ...s.env, GITHUB_REPOSITORY: 'delorenj/earshot', GITHUB_RUN_ID: '9' }, now: () => T0 - 100 * 3_600_000, policy: policy(), log: () => {} });
    const view = await s.view();
    assert.deepEqual(view.waiters.map(row => [row.lock, row.stale]), [['adb', true]], 'the waiter is stale');
    assert.deepEqual(view.reservations.map(row => [row.lock, row.stale]), [['adb', true]], 'the Reservation is expired');
    assert.deepEqual(view.locks, [], 'nothing holds the lock');
    const { code, out } = await s.cli(['status']);
    assert.equal(code, 0);
    assert.ok(out.includes('RESERVATIONS'), 'the stale Reservation is still listed');
    assert.ok(!out.some(line => line.startsWith('DEPLOY TARGET')));
  } finally { s.cleanup(); }
});

test('a lease on s24 only, or nothing held, prints no DEPLOY TARGET line', async () => {
  const s = side();
  try {
    assert.ok(!(await s.cli(['status'])).out.some(line => line.startsWith('DEPLOY TARGET')));
    await acquireLease('s24', { holder: 'agent-a', why: 'qa', forMs: 60_000, id: 'held', env: s.env, log: () => {}, now: () => T0 });
    assert.ok(!(await s.cli(['status'])).out.some(line => line.startsWith('DEPLOY TARGET')));
  } finally { s.cleanup(); }
});

test('fleetOf, statusView and status --json never read the QA file: a sentinel or broken one changes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'status-qa-'));
  const keep = process.env.HUB_QA_DEVICES;
  const s = side();
  try {
    const point = file => { process.env.HUB_QA_DEVICES = file; s.env.HUB_QA_DEVICES = file; };
    const observe = async () => ({
      fleet: JSON.stringify(claims.loadFleet(s.env)),
      view: JSON.stringify(await s.view('linux', { audience: 'local' })),
      cli: await s.cli(['status', '--json']),
    });
    point(keep);
    const base = await observe();
    const sentinel = join(dir, 'sentinel.json');
    writeFileSync(sentinel, JSON.stringify({ schema: 1, devices: [{ name: 'Sentinel', serial: 'SENTINEL9', allowed_users: [3] }, { name: 'S24', serial: S24 }] }));
    point(sentinel);
    assert.ok(seed(loadDevices(s.env), { qaDevices: () => loadQaDevices({ env: s.env }) }).resources.some(resource => resource.id === 'res-sentinel'), 'the sentinel file is a valid QA file');
    const marked = await observe();
    assert.deepEqual(marked, base);
    for (const text of [marked.fleet, marked.view, marked.cli.out.join('\n')]) assert.ok(!/res-sentinel|SENTINEL9|dedicated_qa/.test(text));
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{ not json');
    point(broken);
    const after = await observe();
    assert.equal(after.cli.code, 0);
    assert.deepEqual(after, base);
  } finally {
    if (keep === undefined) delete process.env.HUB_QA_DEVICES; else process.env.HUB_QA_DEVICES = keep;
    s.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

// MOBI-53: a phone on the host's USB that the hub's server does not list names the adb server that holds it. The USB evidence comes
// from sysfs; each other running server is asked over the read-only wire, and only a USB transport (id = serial) that is not
// `detached` makes a holder. A server that does not answer is listed as unread, never as a holder.
test('usb evidence: an attached phone the hub server does not list names the foreign server that holds its USB interface', async () => {
  const listings = {
    5037: [phone(S26)],                                  // the hub's server sees only the S26, over wireless
    5038: [{ id: S24, state: 'device' }],                // a foreign server holds the S24's USB interface
    5039: null,                                          // a server that does not answer
    5040: [{ id: S24, state: 'detached' }, phone(S24)],  // a server that let go (detached) and lists it over wireless only
  };
  const wire = (port, options) => {
    if (listings[port] === null) return fakeWire({ fail: 'devices' })(port, options);
    return fakeWire({ listed: listings[port] })(port, options);
  };
  const servers = [{ port: 5037, pid: 4242 }, { port: 5038, pid: 777 }, { port: 5039, pid: 888 }, { port: 5040, pid: 999 }].map(server => ({ ...server, cwd: null }));
  const s = side({ wire, inventory: () => ({ adb_servers: servers, emulators: [], xvfb: [] }) });
  try {
    const sys = join(s.root, 'sysfs');
    for (const [entry, serial] of [['1-1', S24], ['1-2', ''], ['usb1', 'xhci-hcd']]) { mkdirSync(join(sys, entry), { recursive: true }); if (serial) writeFileSync(join(sys, entry, 'serial'), `${serial}\n`); }
    s.env.HUB_USB_SYSFS = sys;
    const phones = s.rows(await s.view('linux'), 'phones');
    assert.equal(phones.s24.presence, 'absent');
    assert.deepEqual(phones.s24.usb, { attached: true, holders: [{ port: 5038, pid: 777 }], unread: [5039] });
    assert.deepEqual(phones.s26.usb, { attached: false, holders: [], unread: [] }, 'a phone not on USB asks no server');
    assert.equal(claims.usbText(phones.s24.usb), '  on USB, held by the adb server on port 5038 (pid 777)');
    assert.equal(claims.usbText(phones.s26.usb), '');
    assert.equal(claims.usbText({ attached: true, holders: [], unread: [5039] }), '  on USB (could not read the adb server on port 5039)');
    assert.equal(claims.usbText({ attached: true, holders: [], unread: [] }), '  on USB, held by no adb server');
    assert.equal(claims.usbText({ attached: null, holders: [], unread: [] }), '');
    // reachable on the hub's server over wireless while a foreign server holds its USB interface: still named (the two are different
    // transports, so reachability never hides the holder)
    listings[5037] = [phone(S24), phone(S26)];
    const wireless = s.rows(await s.view('linux'), 'phones');
    assert.deepEqual([wireless.s24.presence, wireless.s24.usb.holders], ['reachable', [{ port: 5038, pid: 777 }]]);
    // the hub's own server holds it over USB and the others let go: the holder is the hub's server
    Object.assign(listings, { 5037: [{ id: S24, state: 'device' }, phone(S26)], 5038: [{ id: S24, state: 'detached' }], 5039: [] });
    const own = s.rows(await s.view('linux'), 'phones');
    assert.deepEqual([own.s24.presence, own.s24.usb], ['reachable', { attached: true, holders: [{ port: 5037, pid: 4242 }], unread: [] }]);
  } finally { s.cleanup(); }
});
