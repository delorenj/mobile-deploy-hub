// Story 11.5 (AD-59, AD-35, AD-49, NFR-8): every Reachability reading says how long its state has held. The readings cache primes its run fold
// (`foldSince`) from the host's own Event Log and keeps it from its own writes; a pushed reading keeps the `since` it arrived with. Hermetic: a
// temp HUB_EVENT_DIR per test, an injected clock, a probe the test answers and `hermetic()`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEvents } from '../ci/lib/events.mjs';
import { noteReachability } from '../ci/lib/lock.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { createReadings } from './readings.mjs';
import { checkPushBody } from './remotes.mjs';

hermetic();

const policy = loadPolicy().policy;
const HOST = 'machine-1';
const T0 = Date.parse('2026-11-25T10:00:00.000Z');
const MIN = 60_000;
const iso = ms => new Date(ms).toISOString();
const PHONE = { id: 'res-p1', name: 'p1', kind: 'phone', host: 'linux' };
const LANE = { id: 'ios-lane', name: 'ipad', kind: 'ios-lane', host: 'mac' };

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'readings-since-'));
  const env = { PATH: process.env.PATH, HOME: root, HUB_EVENT_DIR: join(root, 'events'), HUB_LOCK_DIR: join(root, 'locks') };
  const lines = [];
  const clock = { t: T0 };
  return { root, env, lines, clock, now: () => clock.t, log: line => lines.push(line), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// A line in the own log, at its own ts, the way the cache writes it.
const logEvent = (s, resource, to, at, { from = null, reason = 'probe' } = {}) => {
  assert.equal(noteReachability({ resource, from, to, checked_at: at, reason }, { env: s.env, now: () => at, hostId: HOST, log: s.log }), true);
};

const cacheOf = (s, extra = {}) => createReadings({
  env: s.env, policy, now: s.now, hostId: HOST, log: s.log, hostKey: () => 'linux', probe: async records => new Map(records.map(record => [record.name, 'reachable'])), ...extra,
});
const sinceOfRead = (cache, record = PHONE) => cache.read([record]).get(record.id).since;

test('fresh run: the first event is the run\'s start, and a restart that reads the same state continues it', async () => {
  const s = scratch();
  try {
    logEvent(s, PHONE.id, 'absent', T0);
    const first = cacheOf(s, { probe: async () => new Map([[PHONE.name, 'absent']]) });
    await first.prime();
    first.read([PHONE]);
    await first.settled();
    s.clock.t = T0 + 5 * MIN;
    assert.equal(first.read([PHONE]).get(PHONE.id).since, iso(T0));
    // The restarted service: a new cache, the old log. Its first reading (`from: null`) is the same state, so no new event begins a run.
    s.clock.t = T0 + 10 * MIN;
    const second = cacheOf(s, { probe: async () => new Map([[PHONE.name, 'absent']]) });
    await second.prime();
    second.read([PHONE]);
    await second.settled();
    const row = second.read([PHONE]).get(PHONE.id);
    assert.equal(row.state, 'absent');
    assert.equal(row.since, iso(T0), 'the restart is not the start of the run');
    const events = [...readEvents({ env: s.env })].filter(event => event.event === 'reachability');
    assert.deepEqual(events.map(event => [event.from, event.to, event.ts]), [[null, 'absent', iso(T0)], [null, 'absent', iso(T0)], [null, 'absent', iso(T0 + 10 * MIN)]]);
  } finally { s.cleanup(); }
});

test('a track-lost gap of the same state keeps the run; another state after the gap starts one; a current unknown reads the gap\'s start', async () => {
  const s = scratch();
  try {
    logEvent(s, PHONE.id, 'reachable', T0);
    logEvent(s, PHONE.id, 'unknown', T0 + MIN, { reason: 'track-lost' });
    logEvent(s, PHONE.id, 'reachable', T0 + 2 * MIN, { from: 'unknown' });
    logEvent(s, 'res-p2', 'reachable', T0);
    logEvent(s, 'res-p2', 'unknown', T0 + MIN, { reason: 'track-lost' });
    logEvent(s, 'res-p2', 'offline', T0 + 2 * MIN, { from: 'unknown' });
    logEvent(s, 'res-p3', 'reachable', T0);
    logEvent(s, 'res-p3', 'unknown', T0 + MIN, { reason: 'track-lost' });
    logEvent(s, 'res-p3', 'unknown', T0 + 2 * MIN, { reason: 'track-lost' });
    const p2 = { ...PHONE, id: 'res-p2', name: 'p2' };
    const p3 = { ...PHONE, id: 'res-p3', name: 'p3' };
    const answers = { p1: 'reachable', p2: 'offline', p3: 'unknown' };
    const cache = cacheOf(s, { probe: async records => new Map(records.map(record => [record.name, answers[record.name]])) });
    await cache.prime();
    cache.read([PHONE, p2, p3]);
    await cache.settled();
    const rows = cache.read([PHONE, p2, p3]);
    assert.deepEqual([rows.get(PHONE.id).since, rows.get(p2.id).since, rows.get(p3.id).since], [iso(T0), iso(T0 + 2 * MIN), iso(T0 + MIN)]);
  } finally { s.cleanup(); }
});

test('no event yet, a failed write and the priming window all read null', async () => {
  const s = scratch();
  try {
    // A write that fails leaves no event, so the state has no run.
    const failing = cacheOf(s, { note: () => false });
    await failing.prime();
    failing.read([PHONE]);
    await failing.settled();
    assert.equal(failing.read([PHONE]).get(PHONE.id).state, 'reachable');
    assert.equal(sinceOfRead(failing), null);
    // A log that holds events while the prime is not finished: every own reading is null, the first prime turn included.
    logEvent(s, PHONE.id, 'reachable', T0 - MIN);
    const cache = cacheOf(s);
    cache.read([PHONE]);
    await cache.settled();
    const priming = cache.prime();
    assert.equal(sinceOfRead(cache), null, 'while priming');
    await priming;
    assert.equal(sinceOfRead(cache), iso(T0 - MIN));
    assert.equal(cache.prime(), priming, 'the prime is memoized');
    assert.equal(await cache.ready(), undefined);
  } finally { s.cleanup(); }
});

test('ready() resolves when the cache was never primed', async () => {
  const s = scratch();
  try { assert.equal(await cacheOf(s).ready(), undefined); } finally { s.cleanup(); }
});

test('primed then written: a change the cache writes after the prime starts a new run at its own instant', async () => {
  const s = scratch();
  try {
    logEvent(s, PHONE.id, 'absent', T0 - 10 * MIN);
    const answers = { state: 'absent' };
    const cache = cacheOf(s, { probe: async records => new Map(records.map(record => [record.name, answers.state])) });
    await cache.prime();
    cache.read([PHONE]);
    await cache.settled();
    assert.equal(sinceOfRead(cache), iso(T0 - 10 * MIN));
    answers.state = 'reachable';
    s.clock.t = T0 + 2 * MIN;
    cache.read([PHONE]);
    await cache.settled();
    s.clock.t += 1;
    const row = cache.read([PHONE]).get(PHONE.id);
    assert.equal(row.state, 'reachable');
    assert.equal(row.since, iso(T0 + 2 * MIN));
    const last = [...readEvents({ env: s.env })].filter(event => event.event === 'reachability').at(-1);
    assert.equal(last.ts, iso(T0 + 2 * MIN), 'the event\'s ts is the instant of the write');
  } finally { s.cleanup(); }
});

test('writes made while priming are buffered and folded after it, in order, once', async () => {
  const s = scratch();
  try {
    logEvent(s, PHONE.id, 'absent', T0 - 10 * MIN);
    const cache = cacheOf(s);
    const priming = cache.prime();
    // The cache writes while the prime is still reading: its event is after the fixed end position and waits.
    s.clock.t = T0;
    cache.observe([{ id: PHONE.id, state: 'reachable' }], { at: T0 });
    s.clock.t = T0 + MIN;
    cache.observe([{ id: PHONE.id, state: 'offline' }], { at: T0 + MIN });
    assert.equal(sinceOfRead(cache), null);
    await priming;
    s.clock.t = T0 + 2 * MIN;
    const row = cache.read([PHONE]).get(PHONE.id);
    assert.equal(row.state, 'offline');
    assert.equal(row.since, iso(T0 + MIN), 'the buffered events folded after the log, in order');
  } finally { s.cleanup(); }
});

test('the prime reads every month and every chunk, and yields between chunks', async () => {
  const s = scratch();
  try {
    const month = Date.parse('2026-10-01T00:00:00.000Z');
    logEvent(s, PHONE.id, 'absent', month);   // a run that began in an older month
    for (let n = 0; n < 60; n += 1) logEvent(s, 'res-other', n % 2 === 0 ? 'reachable' : 'offline', T0 + n * 1000);
    for (let n = 0; n < 40; n += 1) logEvent(s, PHONE.id, 'absent', T0 + n * 1000);   // the same state again (restarts), after many chunks
    const cache = cacheOf(s, { chunkBytes: 4096, probe: async () => new Map([[PHONE.name, 'absent']]) });
    let turns = 0;
    let done = false;
    const spin = (async () => { while (!done) { await new Promise(resolve => setImmediate(resolve)); turns += 1; } })();
    await cache.prime();
    done = true;
    await spin;
    cache.read([PHONE]);
    await cache.settled();
    assert.equal(sinceOfRead(cache), iso(month), 'the run is as old as the oldest month\'s event');
    assert.ok(turns >= 5, `the event loop ran between chunks (${turns} turns)`);
  } finally { s.cleanup(); }
});

test('a prime failure is one HUB_API_REACHABILITY_FAILED line, leaves the fold as read and never rejects', async () => {
  const s = scratch();
  try {
    logEvent(s, PHONE.id, 'absent', T0 - MIN);
    // A month file the reader cannot read (a directory) fails the prime, not the service.
    mkdirSync(join(s.env.HUB_EVENT_DIR, '2099-01.jsonl'));
    const cache = cacheOf(s);
    await cache.prime();
    assert.equal(await cache.ready(), undefined);
    assert.equal(s.lines.filter(line => line.startsWith('HUB_API_REACHABILITY_FAILED')).length, 1, s.lines.join('\n'));
    cache.read([PHONE]);
    await cache.settled();
    assert.equal(cache.read([PHONE]).get(PHONE.id).state, 'reachable', 'the cache still answers');
  } finally { s.cleanup(); }
});

test('observe: stores probe readings, writes one event per change, skips a live id and says nothing for a bad state', async () => {
  const s = scratch();
  try {
    const cache = cacheOf(s);
    await cache.prime();
    cache.observe([{ id: PHONE.id, state: 'reachable' }, { id: 'res-bad', state: 'nope' }], { at: T0 });
    s.clock.t = T0 + MIN;
    cache.observe([{ id: PHONE.id, state: 'reachable' }], { at: T0 + MIN });
    s.clock.t = T0 + 2 * MIN;
    cache.observe([{ id: PHONE.id, state: 'offline' }], { at: T0 + 2 * MIN });
    const row = cache.read([PHONE]).get(PHONE.id);
    assert.deepEqual([row.state, row.source, row.since, row.checked_at], ['offline', 'probe', iso(T0 + 2 * MIN), iso(T0 + 2 * MIN)]);
    const events = [...readEvents({ env: s.env })].filter(event => event.event === 'reachability');
    assert.deepEqual(events.map(event => [event.from, event.to, event.ts]), [[null, 'reachable', iso(T0)], ['reachable', 'offline', iso(T0 + 2 * MIN)]]);
    // A live id is the socket's: observe leaves it alone.
    cache.track([{ id: PHONE.id, state: 'absent' }], { at: T0 + 3 * MIN });
    cache.observe([{ id: PHONE.id, state: 'reachable' }], { at: T0 + 4 * MIN });
    assert.equal([...readEvents({ env: s.env })].filter(event => event.event === 'reachability').at(-1).to, 'absent');
  } finally { s.cleanup(); }
});

test('the own seam chooses which records are probed and logged: lanes of the Mac, and the probe is given them', async () => {
  const s = scratch();
  try {
    const seen = [];
    const cache = createReadings({
      env: s.env, policy, now: s.now, hostId: HOST, log: s.log, hostKey: () => 'mac',
      own: (records, key) => records.filter(record => record.kind === 'ios-lane' && record.host === key),
      probe: async records => { seen.push(records.map(record => record.id)); return new Map(records.map(record => [record.id, 'reachable'])); },
    });
    await cache.prime();
    cache.read([PHONE, LANE]);
    await cache.settled();
    assert.deepEqual(seen, [['ios-lane']]);
    const rows = cache.read([PHONE, LANE]);
    assert.equal(rows.get(LANE.id).since, iso(T0));
    assert.equal(rows.get(PHONE.id).state, 'unknown');
    assert.equal(rows.get(PHONE.id).since, null);
  } finally { s.cleanup(); }
});

test('a pushed reading keeps its since, across a Hub API restart; a push with no since is accepted and reads null; a bad since reads null', async () => {
  const s = scratch();
  try {
    const lane = { ...LANE };
    const served = { resource: 'ios-lane', state: 'absent', checked_at: iso(T0), age_ms_at_receipt: 0, received_at: T0, source: 'probe', since: iso(T0 - 3 * 3600_000) };
    for (const body of [{ ...served }, (({ since, ...rest }) => rest)(served), { ...served, since: null }]) {
      const pushed = { format: 1, host: 'mac', host_id: null, boot: 'a1b2c3d4e5f6', seq: 1, sent_at: iso(T0), status: null, readings: [body], events: null };
      assert.doesNotThrow(() => checkPushBody(pushed, { own: 'linux' }));
    }
    assert.throws(() => checkPushBody({ format: 1, host: 'mac', host_id: null, boot: 'a1b2c3d4e5f6', seq: 1, sent_at: iso(T0), status: null, readings: [{ ...served, since: 'yesterday' }], events: null }, { own: 'linux' }), /bad-readings|readings/);
    for (const round of [1, 2]) {
      // The restart is a new cache; the Hub API writes no event for a pushed reading and holds none from before.
      const cache = cacheOf(s);
      await cache.prime();
      cache.remote([{ id: lane.id, served }], { at: T0 + round * MIN });
      assert.equal(cache.read([lane]).get(lane.id).since, served.since, `push ${round}`);
    }
    const cache = cacheOf(s);
    cache.remote([{ id: lane.id, served: (({ since, ...rest }) => rest)(served) }], { at: T0 });
    assert.equal(cache.read([lane]).get(lane.id).since, null);
    cache.remote([{ id: lane.id, served: { ...served, since: 'not a time' } }], { at: T0 });
    assert.equal(cache.read([lane]).get(lane.id).since, null);
    assert.deepEqual([...readEvents({ env: s.env })].filter(event => event.event === 'reachability'), [], 'a pushed reading never writes an event on the Hub API');
  } finally { s.cleanup(); }
});

test('a probe that started before an observe does not overwrite the newer reading or write an event', async () => {
  const s = scratch();
  try {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const cache = cacheOf(s, { probe: async () => { await held; return new Map([[PHONE.name, 'absent']]); } });
    await cache.prime();
    cache.read([PHONE]);   // the refresh starts at T0 and waits for its probe
    s.clock.t = T0 + MIN;
    cache.observe([{ id: PHONE.id, state: 'reachable' }], { at: T0 + MIN });
    release();
    await cache.settled();
    const row = cache.read([PHONE]).get(PHONE.id);
    assert.deepEqual([row.state, row.since], ['reachable', iso(T0 + MIN)]);
    const events = [...readEvents({ env: s.env })].filter(event => event.event === 'reachability');
    assert.deepEqual(events.map(event => event.to), ['reachable'], 'no bogus change event');
  } finally { s.cleanup(); }
});

test('an own phone with no reading after trackLost reads the gap\'s start as its since', async () => {
  const s = scratch();
  try {
    const cache = cacheOf(s, { probe: async () => new Promise(() => {}) });
    await cache.prime();
    s.clock.t = T0;
    cache.track([{ id: PHONE.id, state: 'reachable' }], { at: T0 });
    s.clock.t = T0 + MIN;
    cache.trackLost({ at: T0 + MIN });
    const row = cache.read([PHONE]).get(PHONE.id);
    assert.deepEqual([row.state, row.since], ['unknown', iso(T0 + MIN)]);
    // A restart reads the same gap from the log.
    const again = cacheOf(s, { probe: async () => new Promise(() => {}) });
    await again.prime();
    assert.equal(again.read([PHONE]).get(PHONE.id).since, iso(T0 + MIN));
  } finally { s.cleanup(); }
});
