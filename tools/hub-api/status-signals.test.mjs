// Story 11.7 (AD-57, AD-41, AD-50, FR-20, FR-28, NFR-3): `/status` carries `signals`, computed once per render at the same instant
// as `stale` and `checked_at`, never cached and never starting a probe. Each matrix row of the spec is one test: the quiet hub, the
// agent waiter, the time-only render, the pending fold, the absent runtime phone, the track-live reading (a real `createReadings`,
// for the `at`/`refresh` options), the marked host, the bare context, the read-only render and the Host Agent (no `signals`). The
// service row starts `startHubApi` with a fake watcher and a mocked `setTimeout`: an agent waiter's `status` frame carries its
// `starving` entry, and the clock moving past `starving_at` with a notify sends no frame. Hermetic: temp lock and event dirs, a fake
// adb wire, injected clocks; no port, no real adb server, no real clock in the shared rows.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDevices } from '../ci/lib/devices.mjs';
import { buildTicket, processStart } from '../ci/lib/lock.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { fakeWire } from '../device/wire-fixtures.mjs';
import { AGENT_ROUTES } from '../host-agent/routes.mjs';
import { createPeers } from './peers.mjs';
import { createReadings } from './readings.mjs';
import { createRemotes } from './remotes.mjs';
import { handle } from './routes.mjs';
import { startHubApi } from './server.mjs';
import { CHANGE_DEBOUNCE_MS } from './stream.mjs';

hermetic();

const policy = loadPolicy().policy;
const T0 = Date.parse('2026-11-25T10:00:00Z');
const MIN = 60_000;
const DAY = 24 * 3600_000;
const iso = ms => new Date(ms).toISOString();
const S24 = 'R5CX31AEJDA';
const S26 = 'R5GL43A7PCH';
const usbId = serial => `adb-${serial}-zz._adb-tls-connect._tcp`;
const listed = [{ id: usbId(S24), state: 'device', model: 'SM_S928U' }, { id: usbId(S26), state: 'device', model: 'SM_S948U' }];
const serverUp = () => ({ adb_servers: [{ port: 5037, pid: 4242, cwd: null }], emulators: [], xvfb: [] });

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'hub-api-signals-'));
  const env = { PATH: process.env.PATH, HOME: root, HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_ADB_SERVER_PORT: '5037' };
  const clock = { t: T0 };
  const now = () => clock.t;
  const ctx = (more = {}) => ({ env, policy, now, hostId: 'test-host', devices: structuredClone(loadDevices({})), qaDevices: () => [], hostKey: () => 'linux', inventory: serverUp, adbWire: fakeWire({ listed }), sleep: () => Promise.resolve(), log: { out: () => {}, err: () => {} }, ...more });
  return {
    root, env, clock, now, ctx,
    status: more => handle({ method: 'GET', url: '/status' }, ctx(more)),
    // An agent Lease ticket of this very process (it is alive, so the waiter is live), queued at T0.
    ticket: (lock, name, fields) => {
      mkdirSync(join(env.HUB_LOCK_DIR, `${lock}.queue`), { recursive: true });
      writeFileSync(join(env.HUB_LOCK_DIR, `${lock}.queue`, `${String(T0).padStart(15, '0')}-${name}.json`), JSON.stringify(buildTicket('lease', { env, requested: T0, holder: 'waiter', why: 'queued', expires_at: iso(T0 + 3_600_000), ...fields })));
    },
    // A runtime phone, registered through the route so the record is the real thing (`seeded: false`).
    register: async (name, serial) => {
      const answer = await handle({ method: 'POST', url: '/registry/resources', body: { kind: 'phone', name, host: 'linux', identity: { serial, model: 'Pixel 8' }, holder: 'test' } }, ctx());
      assert.equal(answer.status, 201, JSON.stringify(answer.body));
      return answer.body.resource.id;
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('a quiet hub serves the four lists, empty, in the contract key order', async () => {
  const s = scratch();
  try {
    const answer = await s.status();
    assert.equal(answer.status, 200);
    assert.deepEqual(Object.keys(answer.body), ['format', 'contract', 'hosts', 'registry', 'stale', 'signals', 'checked_at']);
    assert.deepEqual(answer.body.signals, { starving: [], pending: [], away: [], retire: [] });
    assert.equal(answer.body.contract, 1);
  } finally { s.cleanup(); }
});

test('an agent waiter is a starving entry from the moment it queues, starving_at its since plus 15 minutes', async () => {
  const s = scratch();
  try {
    s.ticket('adb', '000001-00000001', { lease_id: 'w', claimant_kind: 'agent' });
    const { signals } = (await s.status()).body;
    assert.deepEqual(signals.starving, [{
      host: 'linux', resource: 's26', pool: null, lock: 'adb', lease_id: 'w', request: null,
      claimant: { kind: 'agent', holder: 'waiter', repo: null, run: null },
      since: iso(T0), starving_at: iso(T0 + 15 * MIN),
    }]);
    assert.deepEqual([signals.pending, signals.away, signals.retire], [[], [], []]);
  } finally { s.cleanup(); }
});

test('a time-only change moves no byte of signals: the render past starving_at deep-equals the one at T0', async () => {
  const s = scratch();
  try {
    s.ticket('adb', '000001-00000001', { lease_id: 'w', claimant_kind: 'agent' });
    const first = (await s.status()).body.signals;
    s.clock.t = T0 + 20 * MIN;
    const second = (await s.status()).body.signals;
    assert.deepEqual(second, first);
  } finally { s.cleanup(); }
});

test('the pending fold\'s list() is copied into signals.pending, holds included', async () => {
  const s = scratch();
  try {
    const entry = { host: 'linux', event_id: 'test-host/2026-11/0', at: iso(T0 - MIN), lock: 'adb', resource: 's26', repo: 'acme/app', run: '41', job: 'android', holds: [{ role: 'holder', kind: 'lease', holder: 'h', lease_id: 'l', why: 'w', since: iso(T0 - 2 * MIN), until: null }], holds_more: 2, blocked_by: 'h' };
    const { signals } = (await s.status({ pending: { list: () => [entry] } })).body;
    assert.deepEqual(signals.pending, [entry]);
    assert.notEqual(signals.pending[0].holds, entry.holds, 'the served list is a copy, not the fold\'s own array');
  } finally { s.cleanup(); }
});

test('an absent runtime phone is away (flag_at since+30min) and a retire suggestion (suggest_at since+14d), view_at the reading\'s checked_at', async () => {
  const s = scratch();
  try {
    const id = await s.register('away-phone', 'AWAYPHONE1');
    const S = T0 - 3 * DAY;
    const CHECKED = T0 - 10 * MIN;
    const readings = { read: records => new Map(records.filter(record => record.id === id).map(record => [record.id, { state: 'absent', source: 'probe', checked_at: iso(CHECKED), since: iso(S), age_ms_at_receipt: 0, received_at: CHECKED }])) };
    const { signals } = (await s.status({ readings })).body;
    assert.deepEqual(signals.away, [{ host: 'linux', resource: id, state: 'absent', since: iso(S), flag_at: iso(S + 30 * MIN), view_at: iso(CHECKED) }]);
    assert.deepEqual(signals.retire, [{ host: 'linux', resource: id, absent_since: iso(S), suggest_at: iso(S + 14 * DAY), view_at: iso(CHECKED) }]);
  } finally { s.cleanup(); }
});

test('a track-live reading is judged as of the render\'s own at: view_at equals it, and two renders at one at agree', async () => {
  const s = scratch();
  try {
    const readings = createReadings({ env: s.env, policy, now: s.now, hostId: 'test-host', hostKey: () => 'linux', log: () => {}, probe: async () => new Map() });
    // The socket's word at T0-5min (the event's ts is the cache's clock then); the render is at T0.
    s.clock.t = T0 - 5 * MIN;
    readings.track([{ id: 's26', state: 'offline' }], { at: T0 - 5 * MIN });
    s.clock.t = T0;
    const first = (await s.status({ readings })).body.signals;
    const second = (await s.status({ readings })).body.signals;
    assert.deepEqual(first.away, [{ host: 'linux', resource: 's26', state: 'offline', since: iso(T0 - 5 * MIN), flag_at: iso(T0 - 5 * MIN + 30 * MIN), view_at: iso(T0) }]);
    assert.deepEqual(first.retire, [], 'a seeded phone is never a retire suggestion');
    assert.deepEqual(second, first, 'two renders at one at agree');
  } finally { s.cleanup(); }
});

test('the render pins the cache to its own instant: a cache on another clock still serves view_at at the render\'s at', async () => {
  const s = scratch();
  try {
    // The cache's own clock runs an hour ahead of the route ctx's (the render's) clock: only the `at` option can reconcile them.
    const cacheClock = { t: T0 + 3_600_000 };
    const readings = createReadings({ env: s.env, policy, now: () => cacheClock.t, hostId: 'test-host', hostKey: () => 'linux', log: () => {}, probe: async () => new Map() });
    readings.track([{ id: 's26', state: 'offline' }], { at: cacheClock.t });
    // Cache level: a track-live reading is stamped at the read's `at`, whatever the cache's own clock says.
    const own = [{ id: 's26', name: 's26', kind: 'phone', host: 'linux' }];
    const X = T0 + 1234;
    assert.equal(readings.read(own, { at: X }).get('s26').checked_at, iso(X));
    assert.equal(readings.read(own).get('s26').checked_at, iso(cacheClock.t), 'without `at`, the cache\'s own clock stamps');
    // Route level: the render passes its own instant, so view_at is checked_at's, not the cache clock's.
    const body = (await s.status({ readings })).body;
    assert.equal(body.checked_at, iso(T0));
    assert.deepEqual(body.signals.away, [{ host: 'linux', resource: 's26', state: 'offline', since: iso(cacheClock.t), flag_at: iso(cacheClock.t + 30 * MIN), view_at: iso(T0) }]);
  } finally { s.cleanup(); }
});

test('a marked host: no away or retire for its Resources (the overlay is source host), its waiters still starve, stale names the mark', async () => {
  const s = scratch();
  try {
    const peers = createPeers({ env: s.env, now: s.now, hostId: 'test-host', policy, log: () => {} });
    peers.failed('mac', { at: T0 - MIN, reason: 'timeout' });
    const remotes = createRemotes();
    remotes.apply({ host: 'mac', host_id: null, boot: '0123456789ab', seq: 1, sent_at: iso(T0 - MIN), status: { phones: [], locks: [], waiters: [{ lock: 'mac-ios', resource: 'ios-lane', lease_id: 'mac-w', holder: 'agent-m', since: iso(T0 - 2 * MIN), claimant_kind: 'agent', kind: 'lease' }], reservations: [], inventory: { adb_servers: [], emulators: [], xvfb: [] }, emulators: [] }, readings: null, events: null }, { at: T0 - MIN });
    // The lane's cache reading is absent: the mark's overlay (source: host) replaces it, so it is no signal.
    const readings = { read: records => new Map(records.filter(record => record.id === 'ios-lane').map(record => [record.id, { state: 'absent', source: 'probe', checked_at: iso(T0 - 3 * MIN), since: iso(T0 - 3 * DAY), age_ms_at_receipt: 0, received_at: T0 - 3 * MIN }])) };
    const body = (await s.status({ peers, remotes, readings })).body;
    assert.equal(body.stale.mac.unreachable?.reason, 'timeout', 'stale.mac.unreachable is set');
    assert.deepEqual(body.signals.away, []);
    assert.deepEqual(body.signals.retire, []);
    assert.deepEqual(body.signals.starving, [{
      host: 'mac', resource: 'ios-lane', pool: null, lock: 'mac-ios', lease_id: 'mac-w', request: null,
      claimant: { kind: 'agent', holder: 'agent-m', repo: null, run: null },
      since: iso(T0 - 2 * MIN), starving_at: iso(T0 + 13 * MIN),
    }]);
  } finally { s.cleanup(); }
});

test('a bare ctx (no readings cache, no pending fold) serves pending, away and retire empty', async () => {
  const s = scratch();
  try {
    s.ticket('adb', '000001-00000001', { lease_id: 'w', claimant_kind: 'agent' });
    const { signals } = (await s.status()).body;
    assert.equal(signals.starving.length, 1, 'the waiter still starves');
    assert.deepEqual([signals.pending, signals.away, signals.retire], [[], [], []]);
  } finally { s.cleanup(); }
});

test('the render starts no probe: a stale own reading is served as it is, and readings.settled() has nothing to settle', async () => {
  const s = scratch();
  try {
    let probes = 0;
    const readings = createReadings({
      env: s.env, policy, now: s.now, hostId: 'test-host', hostKey: () => 'linux', log: () => {},
      probe: async records => { probes += 1; return new Map(records.map(record => [record.name, 'reachable'])); },
    });
    // An own reading older than reachability_max_age_s: a plain read would start one background probe.
    s.clock.t = T0 - 10 * MIN;
    readings.observe([{ id: 's24', state: 'reachable' }], { at: T0 - 10 * MIN });
    s.clock.t = T0;
    const answer = await s.status({ readings });
    assert.equal(answer.status, 200);
    await readings.settled();
    assert.equal(probes, 0, 'the render started no probe');
    // Control: a read without `refresh: false` starts the one background probe.
    readings.read([{ id: 's24', name: 's24', kind: 'phone', host: 'linux' }]);
    await readings.settled();
    assert.equal(probes, 1);
  } finally { s.cleanup(); }
});

test('the Host Agent\'s /status carries no signals (AD-50)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'host-agent-signals-'));
  try {
    const env = { PATH: process.env.PATH, HOME: root, HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events') };
    const { udid, model } = loadDevices({}).ios;
    const ipad = { result: { devices: [{ identifier: 'IPAD', hardwareProperties: { udid, reality: 'physical', productType: model }, connectionProperties: { pairingState: 'paired', tunnelState: 'connected' }, deviceProperties: { developerModeStatus: 'enabled', bootState: 'booted' } }] } };
    const ctx = { env, policy, routes: AGENT_ROUTES, devices: structuredClone(loadDevices({})), qaDevices: () => [], hostKey: () => 'mac', inventory: () => ({ adb_servers: [], emulators: [], xvfb: [] }), devicectl: () => ipad, log: { out: () => {}, err: () => {} } };
    const answer = await handle({ method: 'GET', url: '/status' }, ctx);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal('signals' in answer.body, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---- the service ----

// One macrotask turn and one real threadpool round trip per round (as changes.test.mjs): the fold's prime reads with async fs.
const flush = async (rounds = 25) => { for (let round = 0; round < rounds; round += 1) { await new Promise(done => setImmediate(done)); await stat(tmpdir()); } };

function fakeWatch() {
  const all = [];
  const watch = (path, options, listener) => {
    const entry = { path, options, listener, closed: false, onError: [] };
    all.push(entry);
    return { close() { entry.closed = true; }, on(name, fn) { if (name === 'error') entry.onError.push(fn); return this; } };
  };
  return { watch, all, fire(path, ...args) { for (const entry of all.filter(item => !item.closed && item.path === path)) entry.listener(...args); } };
}

class FakeSink extends EventEmitter {
  chunks = [];
  ended = false;
  writableFinished = false;
  writableLength = 0;
  head = null;
  writeHead(status, headers) { this.head = { status, headers }; }
  write(text) { this.chunks.push(text); return true; }
  end() { this.ended = true; this.writableFinished = true; this.emit('close'); }
  get text() { return this.chunks.join(''); }
}
const frames = sink => sink.text.split('\n\n').filter(block => block !== '').map(block => {
  const field = name => block.split('\n').find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
  const id = field('id');
  return id === undefined ? { retry: block } : { id, event: field('event'), data: JSON.parse(field('data')) };
}).filter(frame => frame.id);
const live = sink => frames(sink).filter(frame => frame.event === 'status' || frame.event === 'event');

async function boot(s, { watch }) {
  const signals = new EventEmitter();
  let listener;
  class FakeServer extends EventEmitter {
    constructor(handler) { super(); listener = handler; }
    listen(port, host, callback) { process.nextTick(callback); return this; }
    address() { return { port: 1 }; }
    close(callback) { process.nextTick(callback); return this; }
  }
  const real = processStart(process.pid);
  const running = await startHubApi({
    env: s.env, policy, now: s.now, hostId: 'test-host', devices: structuredClone(loadDevices({})), qaDevices: () => [], versions: { node: '24.15.0' }, onPath: () => true, signals, hostKey: () => 'linux', watch,
    log: { out: () => {}, err: () => {} },
    createServer: handler => new FakeServer(handler),
    observe: async () => ({
      inventory: { adb_servers: [{ port: 5037, pid: 4242, managed: true, cwd: null }], emulators: [], xvfb: [] }, adb: { port: 5037, note: null, listed: [], serials: new Map() },
      starts: new Map([[process.pid, real]]), live_starts: new Map(),
    }),
  });
  return { listener, running, stop: async () => { signals.emit('SIGTERM'); await running.stopped; } };
}

test('service: an agent waiter\'s status frame carries its starving entry; the clock past starving_at plus a notify sends no frame', async () => {
  const s = scratch();
  mock.timers.enable({ apis: ['setTimeout'] });
  let svc;
  try {
    const fake = fakeWatch();
    svc = await boot(s, { watch: fake.watch });
    await flush();
    const req = { method: 'GET', url: '/stream', headers: {}, async *[Symbol.asyncIterator]() {} };
    const sink = new FakeSink();
    await svc.listener(req, sink);
    assert.equal(sink.head.status, 200);
    const ready = frames(sink);
    assert.equal(ready[0].event, 'ready');
    assert.deepEqual(ready[0].data.status.signals.starving, [], 'no waiter yet');
    // An agent waiter queues on adb: the one status frame carries its starving entry from the moment it queues.
    s.ticket('adb', '000001-00000001', { lease_id: 'w', claimant_kind: 'agent' });
    fake.fire(s.env.HUB_LOCK_DIR, 'rename', 'x');
    mock.timers.tick(CHANGE_DEBOUNCE_MS);
    await flush();
    assert.equal(live(sink).length, 1, JSON.stringify(live(sink).map(frame => frame.event)));
    assert.deepEqual(live(sink)[0].data.status.signals.starving, [{
      host: 'linux', resource: 's26', pool: null, lock: 'adb', lease_id: 'w', request: null,
      claimant: { kind: 'agent', holder: 'waiter', repo: null, run: null },
      since: iso(T0), starving_at: iso(T0 + 15 * MIN),
    }]);
    // Time crosses starving_at; a notify sends no frame: the document's bytes do not move (AD-41, NFR-3).
    s.clock.t = T0 + 20 * MIN;
    fake.fire(s.env.HUB_LOCK_DIR, 'rename', 'x');
    mock.timers.tick(CHANGE_DEBOUNCE_MS);
    await flush();
    assert.equal(live(sink).length, 1, 'no frame for a time-only change');
  } finally {
    await svc?.stop();
    mock.timers.reset();
    s.cleanup();
  }
});
