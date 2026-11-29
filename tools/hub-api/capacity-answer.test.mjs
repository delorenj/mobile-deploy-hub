// Story 12.5 (FR-19, FR-21, AD-55): `GET /capacity`'s answer, hermetic. The Event Log and the Mac's replica are files in a temp dir; the Mac's `/agent/sync` is an
// injected fake transport; the clock is injected. No port is bound and no ssh is run. Every expected number is hand-computed from the fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { HUB_API_CONTRACT } from '../hub-client.mjs';
import { CAPACITY_FLAGS } from '../registry/capacity.mjs';
import { CAPACITY_KEYS, parseCapacityQuery, queryCapacity } from './capacity-answer.mjs';
import { createCapacityFold } from './capacity-fold.mjs';
import { createHistory } from './history.mjs';

hermetic();

const policy = loadPolicy().policy;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.parse('2026-11-29T10:07:31.250Z');
const TO = Date.parse('2026-11-29T10:07:00Z');
const iso = ms => new Date(ms).toISOString();
const AWAY = () => Object.assign(new Error('the mac host did not answer: timeout'), { code: 'HUB_DEVICE_AWAY', api: false, reason: 'host-unreachable', status: 503, exit: 75, detail: 'timeout' });
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const resource = (id, lock, extra = {}) => ({ id, lock, name: id, kind: 'phone', host: 'linux', seeded: true, capabilities: {}, deploy_target: false, created_at: '2026-01-01T00:00:00.000Z', retired_at: null, ...extra });
const registryOf = (extra = []) => () => ({
  rev: 3,
  resources: [
    resource('s24', 's24'), resource('s26', 'adb', { deploy_target: true }), resource('ios-lane', 'mac-ios', { kind: 'ios-lane', host: 'mac' }),
    resource('emulator', 'emulator', { kind: 'emulator-pool' }), ...extra,
  ],
  pools: { phone: { members: ['s24', 's26'], named: true }, emulator: { gate: 'emulator' } },
});

function scratch({ request, registry = registryOf(), now = () => NOW } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hub-api-capacity-answer-'));
  const env = { PATH: process.env.PATH, HOME: root, HUB_EVENT_DIR: join(root, 'events') };
  const cache = createCapacityFold();
  const history = createHistory();
  const out = [];
  const err = [];
  const reads = { registry: 0 };
  const state = { request: request ?? (async args => response({ pushed: true, synced: true, replica: args.body.replica })) };
  const put = (host, ms, event, extra = {}) => {
    const month = iso(ms).slice(0, 7);
    const path = host === 'linux' ? join(env.HUB_EVENT_DIR, `${month}.jsonl`) : join(env.HUB_EVENT_DIR, 'replicas', host, `${month}.jsonl`);
    mkdirSync(join(path, '..'), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ format: 1, ts: iso(ms), host_id: 'HUB', event, ...extra })}\n`);
  };
  const ask = (query = '', more = {}) => queryCapacity({
    query: new URLSearchParams(query), own: 'linux', env, registry: () => { reads.registry += 1; return registry(); }, hostId: 'HUB', now, policy, cache, poolSize: () => 2,
    peers: { gate() {} }, replicas: { exclusive: (_host, fn) => fn(), sizes: () => ({}) }, history, transport: (...call) => state.request(...call),
    log: line => err.push(line), out: line => out.push(line), ...more,
  });
  return { root, env, cache, history, out, err, reads, state, put, ask, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const refusal = async (promise) => {
  try { await promise; } catch (error) { return [error.code, error.status, error.reason]; }
  return null;
};
const usage = reason => ['HUB_USAGE', 400, reason];

// ---- the query ----

test('parseCapacityQuery: defaults, flooring, the later `to` clipped to the receipt time', () => {
  assert.deepEqual([...CAPACITY_KEYS], ['from', 'to', 'pool', 'resource']);
  const none = parseCapacityQuery('', { at: NOW, policy });
  assert.deepEqual(none, { from: TO - 14 * DAY, to: TO, pool: null, resource: null });
  const floored = parseCapacityQuery('from=2026-11-20T09:00:59Z&to=2026-11-20T10:30:45Z', { at: NOW, policy });
  assert.deepEqual([iso(floored.from), iso(floored.to)], ['2026-11-20T09:00:00.000Z', '2026-11-20T10:30:00.000Z']);
  const clipped = parseCapacityQuery('to=2027-01-01T00:00:00Z', { at: NOW, policy });
  assert.equal(clipped.to, TO);
  assert.equal(clipped.from, TO - 14 * DAY);
  assert.deepEqual(parseCapacityQuery('pool=phone', { at: NOW, policy }).pool, 'phone');
  assert.deepEqual(parseCapacityQuery(new URLSearchParams('resource=s24'), { at: NOW, policy }).resource, 's24');
  const day = parseCapacityQuery('from=2026-11-20&to=2026-11-21', { at: NOW, policy });
  assert.equal(day.to - day.from, DAY);
});

test('parseCapacityQuery: the span is bad-window above max_window_days days and passes at exactly it', () => {
  const max = policy.capacity.max_window_days;
  const to = '2026-11-28T10:30:00Z';
  const from = n => iso(Date.parse(to) - n);
  assert.doesNotThrow(() => parseCapacityQuery(`from=${from(max * DAY)}&to=${to}`, { at: NOW, policy }));
  assert.doesNotThrow(() => parseCapacityQuery(`from=${from(max * DAY - 59_000)}&to=${to}`, { at: NOW, policy }), 'the span is of the floored minutes');
  assert.throws(() => parseCapacityQuery(`from=${from(max * DAY + MIN)}&to=${to}`, { at: NOW, policy }), { code: 'HUB_USAGE', status: 400, reason: 'bad-window' });
});

test('parseCapacityQuery: every refusal is HUB_USAGE 400, checked in order', () => {
  const reason = query => { try { parseCapacityQuery(query, { at: NOW, policy }); } catch (error) { assert.equal(error.code, 'HUB_USAGE'); assert.equal(error.status, 400); return error.reason; } return null; };
  assert.equal(reason('x=1'), 'bad-query');
  assert.equal(reason('from=2026-11-01&from=2026-11-02'), 'bad-query');
  assert.equal(reason('pool='), 'bad-query');
  assert.equal(reason(`pool=${'a'.repeat(257)}`), 'bad-query');
  assert.equal(reason(`pool=${'a'.repeat(256)}`), null);
  assert.equal(reason('from=nope'), 'bad-range');
  assert.equal(reason('to=2026-13-45'), 'bad-range');
  assert.equal(reason('from=2026-11-20T10:00:00Z&to=2026-11-20T10:00:00Z'), 'bad-range');
  assert.equal(reason('from=2026-11-20T10:00:10Z&to=2026-11-20T10:00:50Z'), 'bad-range', 'the floored values are the same minute');
  assert.equal(reason('from=2026-11-21&to=2026-11-20'), 'bad-range');
  assert.equal(reason('from=2026-11-29T10:07:30Z&to=2027-01-01'), 'bad-range', 'a `to` clipped to now leaves from at or after it');
  assert.equal(reason('from=2020-01-01'), 'bad-window');
  assert.equal(reason('pool=phone&resource=s24'), 'bad-target');
  // The order: bad-query before bad-range before bad-window before bad-target.
  assert.equal(reason('from=nope&x=1'), 'bad-query');
  assert.equal(reason('from=nope&pool=a&resource=b'), 'bad-range');
  assert.equal(reason('from=2020-01-01&pool=a&resource=b'), 'bad-window');
});

// ---- the answer ----

test('defaults: every Pool and live Resource, the served keys in order, nothing the fold keeps for itself', async () => {
  const s = scratch();
  try {
    const answer = await s.ask();
    assert.deepEqual(Object.keys(answer), ['format', 'contract', 'window', 'checked_at', 'partial', 'synced_through', 'targets']);
    assert.equal(answer.format, 1);
    assert.equal(answer.contract, HUB_API_CONTRACT);
    assert.deepEqual(answer.window, { from: iso(TO - 14 * DAY), to: iso(TO) });
    assert.equal(answer.checked_at, iso(NOW));
    assert.equal(answer.partial, false);
    assert.deepEqual(Object.keys(answer.synced_through), ['linux', 'mac']);
    assert.deepEqual(answer.targets.map(entry => `${entry.target.kind}:${entry.target.id}`), ['pool:phone', 'pool:emulator', 'resource:s24', 'resource:s26', 'resource:ios-lane', 'resource:emulator']);
    for (const never of ['cached', 'positions']) assert.ok(!(never in answer), never);
    for (const entry of answer.targets) {
      assert.deepEqual(Object.keys(entry), ['target', 'members', 'c', 'sample', 'pinned_share', 'low_data', 'method', 'measured', 'replay', 'savings_hours_per_week', 'fidelity', 'flags', 'model', 'series', 'bucket_ms', 'starved', 'pending']);
      for (const never of ['trace', 'lanes', 'excluded', 'notes', 'contention_ms', 'window']) assert.ok(!(never in entry), never);
      assert.equal(entry.bucket_ms, DAY);
      assert.equal(entry.series.length, 15, '14 days from an unaligned minute touch 15 UTC days');
      assert.equal(entry.series[0].start, iso(Math.floor((TO - 14 * DAY) / DAY) * DAY));
      assert.deepEqual(Object.keys(entry.series[0]), ['start', 'arrivals', 'wait_mean_ms', 'wait_p95_ms', 'starved']);
    }
    assert.equal(s.reads.registry, 1, 'the Registry is read once');
  } finally { s.cleanup(); }
});

test('a floored window: an hour-sized series, and `window` serves the floored ISO values', async () => {
  const s = scratch();
  try {
    const answer = await s.ask('from=2026-11-28T09:00:59Z&to=2026-11-28T10:30:45Z&pool=phone');
    assert.deepEqual(answer.window, { from: '2026-11-28T09:00:00.000Z', to: '2026-11-28T10:30:00.000Z' });
    assert.equal(answer.targets[0].bucket_ms, 3_600_000);
    assert.deepEqual(answer.targets[0].series.map(bucket => bucket.start), ['2026-11-28T09:00:00.000Z', '2026-11-28T10:00:00.000Z']);
  } finally { s.cleanup(); }
});

test('one target: a Pool by name, a Resource by id; an emulator target\'s c is its slots and its members the Resource ids', async () => {
  const s = scratch();
  try {
    const phone = await s.ask('pool=phone');
    assert.equal(phone.targets.length, 1);
    assert.deepEqual([phone.targets[0].target.kind, phone.targets[0].target.id, phone.targets[0].members, phone.targets[0].c], ['pool', 'phone', ['s24', 's26'], 2]);
    const one = await s.ask('resource=s24');
    assert.deepEqual([one.targets.length, one.targets[0].target.kind, one.targets[0].c], [1, 'resource', 1]);
    assert.ok(one.targets[0].flags.includes('no-flexible-demand'));
    const emulator = await s.ask('resource=emulator');
    assert.deepEqual([emulator.targets[0].members, emulator.targets[0].c], [['emulator'], 2]);
    const pool = await s.ask('pool=emulator');
    assert.deepEqual([pool.targets[0].members, pool.targets[0].c], [['emulator'], 2]);
  } finally { s.cleanup(); }
});

test('bad-target by name is raised after the Registry is read and before the Event Log is: a ghost, a Resource not yet created or already retired at `to`', async () => {
  const later = resource('res-later', 'res-later', { seeded: false, created_at: '2026-11-25T00:00:00.000Z' });
  const retired = resource('res-gone', 'res-gone', { seeded: false, created_at: '2026-01-02T00:00:00.000Z', retired_at: '2026-11-10T00:00:00.000Z' });
  const s = scratch({ registry: registryOf([later, retired]) });
  try {
    s.put('linux', TO - DAY, 'acquire', { lock: 'adb', claimant: { kind: 'agent', holder: 'h' } });
    for (const query of ['pool=ghost', 'resource=ghost', 'pool=s24', 'resource=phone', 'resource=res-later&to=2026-11-24T00:00:00Z&from=2026-11-20', 'resource=res-gone']) {
      assert.deepEqual(await refusal(s.ask(query)), usage('bad-target'), query);
    }
    assert.equal(s.cache.hosts.size, 0, 'no month was read');
    assert.deepEqual(s.out, []);
    // The same Resources are targets where they were live.
    assert.equal((await s.ask('resource=res-later')).targets[0].target.id, 'res-later');
    assert.equal((await s.ask('resource=res-gone&to=2026-11-09T00:00:00Z&from=2026-11-01')).targets[0].target.id, 'res-gone');
  } finally { s.cleanup(); }
});

test('a query refusal reads nothing and logs nothing', async () => {
  const s = scratch();
  try {
    s.put('linux', TO - DAY, 'acquire', { lock: 'adb', claimant: { kind: 'agent', holder: 'h' } });
    for (const [query, reason] of [['x=1', 'bad-query'], ['from=nope', 'bad-range'], ['from=2020-01-01', 'bad-window'], ['pool=phone&resource=s24', 'bad-target']]) {
      assert.deepEqual(await refusal(s.ask(query)), usage(reason), query);
    }
    assert.equal(s.reads.registry, 0, 'the Registry is not read for a query that fails its own check');
    assert.equal(s.cache.hosts.size, 0);
    assert.equal(s.cache.memo.size, 0);
    assert.deepEqual([s.out, s.err], [[], []]);
  } finally { s.cleanup(); }
});

test('ios-contention-revisit: two contention timeouts 13 days apart raise it on ios-lane; 14 days apart do not', async () => {
  const contention = (s, ms) => s.put('mac', ms, 'timeout', { lock: 'mac-ios', reason: 'ios-lane-contention', claimant: { kind: 'deploy', repo: 'o/app', run: '5', attempt: '1', job: 'ios' }, holds: [] });
  const near = scratch();
  const far = scratch();
  try {
    contention(near, TO - 20 * DAY);
    contention(near, TO - 7 * DAY);
    contention(far, TO - 21 * DAY);
    contention(far, TO - 7 * DAY);
    const query = `resource=ios-lane&from=${iso(TO - 30 * DAY)}`;
    const raised = await near.ask(query);
    assert.ok(raised.targets[0].flags.includes('ios-contention-revisit'), JSON.stringify(raised.targets[0].flags));
    assert.ok(!(await far.ask(query)).targets[0].flags.includes('ios-contention-revisit'));
    // Another target does not see the Mac's lock.
    assert.ok(!(await near.ask(`resource=s24&from=${iso(TO - 30 * DAY)}`)).targets[0].flags.includes('ios-contention-revisit'));
    assert.deepEqual(CAPACITY_FLAGS.filter(flag => raised.targets[0].flags.includes(flag)), raised.targets[0].flags, 'in CAPACITY_FLAGS order');
  } finally { near.cleanup(); far.cleanup(); }
});

test('partial: a peer that cannot be covered flags every target, a cached repeat too, and the memo never holds the flag', async () => {
  const s = scratch({ request: async () => { throw AWAY(); } });
  try {
    const first = await s.ask();
    assert.equal(first.partial, true);
    assert.equal(first.synced_through.mac, null);
    assert.ok(first.targets.length > 0 && first.targets.every(entry => entry.flags.includes('partial')));
    assert.ok(first.targets.every(entry => CAPACITY_FLAGS.filter(flag => entry.flags.includes(flag)).join() === entry.flags.join()));
    assert.match(s.out[0], /cached=false$/);
    const again = await s.ask();
    assert.match(s.out[1], /cached=true$/);
    assert.equal(again.partial, true);
    assert.ok(again.targets.every(entry => entry.flags.includes('partial')));
    for (const memoised of s.cache.memo.values()) for (const entry of memoised) assert.ok(!entry.flags.includes('partial'));
    // The peer catches up: the same memoised answer is no longer partial, and its flags say so.
    s.history.proofs.set('mac', TO + MIN);
    const covered = await s.ask();
    assert.equal(covered.partial, false);
    assert.ok(covered.targets.every(entry => !entry.flags.includes('partial')));
  } finally { s.cleanup(); }
});

test('the HUB_CAPACITY line: target, floored window, whole ms, and cached false then true', async () => {
  let clock = NOW;
  const s = scratch({ now: () => { clock += 3; return clock - 3; } });
  try {
    await s.ask();
    await s.ask('pool=phone');
    await s.ask('resource=s24&from=2026-11-28T09:00:59Z&to=2026-11-28T10:30:45Z');
    await s.ask('resource=s24&from=2026-11-28T09:00:59Z&to=2026-11-28T10:30:45Z');
    assert.equal(s.out.length, 4);
    const shape = /^HUB_CAPACITY target=(all|pool:[^ ]+|resource:[^ ]+) window=(\S+)\/(\S+) ms=(\d+) cached=(true|false)$/;
    for (const line of s.out) assert.match(line, shape, line);
    assert.match(s.out[0], new RegExp(`^HUB_CAPACITY target=all window=${iso(TO - 14 * DAY)}/${iso(TO)} ms=\\d+ cached=false$`));
    assert.match(s.out[1], /target=pool:phone /);
    assert.match(s.out[2], /^HUB_CAPACITY target=resource:s24 window=2026-11-28T09:00:00.000Z\/2026-11-28T10:30:00.000Z ms=\d+ cached=false$/);
    assert.match(s.out[3], /cached=true$/);
    assert.ok(Number(shape.exec(s.out[0])[4]) > 0, 'ms is the clock after the answer less the receipt');
  } finally { s.cleanup(); }
});

test('a broken log seam never changes an answer', async () => {
  const s = scratch();
  try {
    const answer = await s.ask('pool=phone', { out: () => { throw new Error('closed'); } });
    assert.equal(answer.targets.length, 1);
  } finally { s.cleanup(); }
});

test('what the log shows reaches the answer: arrivals, a starving wait and a pending delivery', async () => {
  const s = scratch();
  try {
    const who = { kind: 'agent', holder: 'bot', repo: null, run: null, attempt: null, job: null };
    const base = { hold_kind: 'lease', resource: null, for_ms: null, expires_at: null, deadline_at: null, waited_ms: null, held_ms: null, reason: null, last_alive_at: null };
    const t0 = TO - 2 * DAY;
    s.put('linux', t0, 'request', { ...base, claimant: who, lease_id: 'r1', request: 'r1', pool: 'phone', deadline_at: iso(t0 + 60 * MIN) });
    s.put('linux', t0 + 20 * MIN, 'acquire', { ...base, claimant: who, lease_id: 'r1', request: 'r1', pool: 'phone', lock: 'adb', waited_ms: 20 * MIN, expires_at: iso(t0 + 50 * MIN) });
    s.put('linux', t0 + 40 * MIN, 'release', { ...base, claimant: who, lease_id: 'r1', lock: 'adb', held_ms: 20 * MIN });
    const answer = await s.ask('pool=phone');
    const [phone] = answer.targets;
    assert.equal(phone.sample.arrivals, 1);
    assert.equal(phone.measured.wait_mean_ms, 20 * MIN);
    assert.equal(phone.starved.length, 1, 'a 20 minute wait is past the starvation threshold');
    assert.equal(phone.starved[0].request, 'r1');
    assert.equal(phone.series.reduce((sum, bucket) => sum + bucket.arrivals, 0), 1);
    assert.equal(phone.series.reduce((sum, bucket) => sum + bucket.starved, 0), 1);
  } finally { s.cleanup(); }
});
