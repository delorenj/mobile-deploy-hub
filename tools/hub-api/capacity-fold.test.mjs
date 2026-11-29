// Story 12.1 (FR-19, AD-52): the demand sample, from hand-made entries and a hand-made Registry. Pure, so nothing here touches a disk, a clock or the
// network. Every expected number is hand-computed from the fixtures (minutes after BASE).
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { CAPACITY_NOTES, buildSample, membersAt } from './capacity-fold.mjs';

hermetic();

const policy = loadPolicy().policy;
const BASE = Date.parse('2026-11-20T00:00:00Z');
const MIN = 60_000;
const at = minutes => BASE + minutes * MIN;
const iso = minutes => new Date(at(minutes)).toISOString();
const window = { from: at(0), to: at(600) };

const resource = (id, lock, extra = {}) => ({ id, lock, name: id, kind: 'phone', host: 'linux', seeded: true, capabilities: {}, deploy_target: false, created_at: iso(-100000), retired_at: null, ...extra });
const registry = (extra = []) => ({
  resources: [
    resource('s24', 's24'),
    resource('s26', 'adb', { deploy_target: true }),
    resource('ios-lane', 'mac-ios', { kind: 'ios-lane', host: 'mac' }),
    resource('emulator', 'emulator', { kind: 'emulator-pool' }),
    ...extra,
  ],
  pools: { phone: { members: ['s24', 's26'], named: true }, emulator: { gate: 'emulator' } },
});

// A log, as openReader yields it: entries in one host's order, each at its own offset.
function log(host = 'linux', month = '2026-11') {
  const entries = [];
  const add = (minutes, event, extra = {}) => {
    entries.push({ host, month, offset: entries.length * 100, id: `${entries.length}`, ts: at(minutes), event: { format: 1, ts: iso(minutes), event, ...extra } });
    return entries;
  };
  return Object.assign(entries, { add });
}
const claimant = (kind, extra = {}) => ({ kind, holder: null, repo: null, run: null, attempt: null, job: null, ...extra });
const base = { resource: null, hold_kind: 'lease', lease_id: null, for_ms: null, expires_at: null, deadline_at: null, waited_ms: null, held_ms: null, reason: null, last_alive_at: null };
const job = { ...base, hold_kind: 'job', claimant: claimant('deploy', { repo: 'a/b', run: '7', attempt: '1', job: 'android' }) };
const lease = (id, kind = 'agent', extra = {}) => ({ ...base, lease_id: id, claimant: claimant(kind, { holder: 'holder' }), ...extra });

const sample = (entries, more = {}) => buildSample(entries, { registry: registry(), window, policy, emulatorSize: 2, ...more });
const targetOf = (answer, kind, id) => answer.targets.find(entry => entry.target.kind === kind && entry.target.id === id);
const one = (entries, kind, id, more) => targetOf(sample(entries, more), kind, id);
const KEYS = ['host', 'key', 'class', 'member', 'arrival_ms', 'deadline_ms', 'start_ms', 'end_ms', 'outcome', 'hold_ms'];

test('a job wait joins its terminal by the job tuple; the Hold runs for held_ms', () => {
  const entries = log();
  entries.add(10, 'request', { ...job, lock: 'adb', deadline_at: iso(40) });
  entries.add(20, 'acquire', { ...job, lock: 'adb', waited_ms: 10 * MIN });
  entries.add(50, 'release', { ...job, lock: 'adb', held_ms: 30 * MIN });
  const answer = one(entries, 'resource', 's26');
  assert.equal(answer.trace.length, 1);
  assert.deepEqual(answer.trace[0], {
    host: 'linux', key: '2026-11:000000000000', class: 'pinned', member: 's26', arrival_ms: at(10), deadline_ms: at(40),
    start_ms: at(20), end_ms: at(50), outcome: 'acquire', hold_ms: 30 * MIN,
  });
  assert.deepEqual(answer.excluded, { internal: 0, hub_job: 0, smoke: 0, admin: 0, match: 0 });
  // The same job in the Pool: pinned, member the lane.
  assert.equal(one(entries, 'pool', 'phone').trace[0].class, 'pinned');
});

test('a Pool double-ending is one flexible record: the later timeout of a served id is ignored', () => {
  const entries = log();
  const pooled = { pool: 'phone', request: 'l-1' };
  entries.add(5, 'request', { ...lease('l-1'), lock: null, pool: 'phone', request: 'l-1', deadline_at: iso(65) });
  entries.add(12, 'acquire', { ...lease('l-1'), lock: 's24', ...pooled, deadline_at: iso(65), expires_at: iso(100) });
  entries.add(30, 'release', { ...lease('l-1'), lock: 's24', held_ms: 18 * MIN });
  // a second acquire for the settled id (a pool-duplicate on another member) is no no-wait take
  entries.add(40, 'acquire', { ...lease('l-1', 'agent', { expires_at: iso(100) }), lock: 'adb', ...pooled });
  entries.add(41, 'release', { ...lease('l-1'), lock: 'adb', held_ms: MIN, reason: 'pool-duplicate' });
  entries.add(65, 'timeout', { ...lease('l-1'), lock: null, ...pooled });
  const phone = one(entries, 'pool', 'phone');
  assert.equal(phone.trace.length, 1);
  assert.deepEqual(phone.trace[0], {
    host: 'linux', key: '2026-11:000000000000', class: 'flexible', member: 's24', arrival_ms: at(5), deadline_ms: at(65),
    start_ms: at(12), end_ms: at(30), outcome: 'acquire', hold_ms: 18 * MIN,
  });
  // A Resource target sees a Pool request served on its lock as pinned; the other member sees nothing.
  const s24 = one(entries, 'resource', 's24');
  assert.deepEqual(s24.trace.map(record => [record.class, record.member, record.outcome]), [['pinned', 's24', 'acquire']]);
  assert.deepEqual(one(entries, 'resource', 's26').trace, []);
});

test('a reopened id counts again after it settled', () => {
  const entries = log();
  entries.add(5, 'request', { ...lease('l-1'), lock: 'adb', deadline_at: iso(9) });
  entries.add(9, 'timeout', { ...lease('l-1'), lock: 'adb' });
  entries.add(9.5, 'timeout', { ...lease('l-1'), lock: 'adb' });
  entries.add(20, 'request', { ...lease('l-1'), lock: 'adb', deadline_at: iso(30) });
  const trace = one(entries, 'resource', 's26').trace;
  assert.deepEqual(trace.map(record => [record.arrival_ms, record.outcome]), [[at(5), 'timeout'], [at(20), 'censored']]);
});

test('a no-wait take is an arrival at the acquire with wait 0, whoever holds it', () => {
  const entries = log();
  entries.add(15, 'acquire', { ...lease('l-9', 'person', { for_ms: 60 * MIN, expires_at: iso(75) }), lock: 's24' });
  entries.add(45, 'release', { ...lease('l-9', 'person'), lock: 's24', held_ms: 30 * MIN });
  const [record] = one(entries, 'resource', 's24').trace;
  assert.equal(record.arrival_ms, at(15));
  assert.equal(record.deadline_ms, at(15));
  assert.equal(record.start_ms, at(15));
  assert.equal(record.hold_ms, 30 * MIN);
  assert.equal(record.outcome, 'acquire');
});

test('a request with no terminal before to is censored with no start, end or hold; nothing at or after to is read', () => {
  const entries = log();
  entries.add(100, 'request', { ...lease('l-1'), lock: 's24', deadline_at: iso(800) });
  entries.add(600, 'acquire', { ...lease('l-1'), lock: 's24' });
  entries.add(700, 'release', { ...lease('l-1'), lock: 's24', held_ms: 100 * MIN });
  const [record] = one(entries, 'resource', 's24').trace;
  assert.equal(record.outcome, 'censored');
  assert.equal(record.deadline_ms, at(800));
  assert.deepEqual([record.start_ms, record.end_ms, record.hold_ms], [null, null, null]);
});

test('any timeout, cancel or prune ends a wait with its own outcome', () => {
  const entries = log();
  entries.add(10, 'request', { ...lease('l-1'), lock: 's24', deadline_at: iso(30) });
  entries.add(30, 'timeout', { ...lease('l-1'), lock: 's24', reason: 'deadline' });
  entries.add(40, 'request', { ...lease('l-2'), lock: 's24', deadline_at: iso(70) });
  entries.add(50, 'cancel', { ...lease('l-2'), lock: 's24', reason: 'released' });
  entries.add(60, 'request', { ...lease('l-3'), lock: 's24', deadline_at: iso(90) });
  entries.add(80, 'prune', { ...lease('l-3'), lock: 's24', reason: 'dead' });
  const trace = one(entries, 'resource', 's24').trace;
  assert.deepEqual(trace.map(record => record.outcome), ['timeout', 'cancel', 'prune']);
  assert.ok(trace.every(record => record.start_ms === null && record.hold_ms === null));
});

test('a reclaim cuts the Hold back to last_alive_at; a Hold never closed ends at the next acquire, its expiry or to', () => {
  const entries = log();
  entries.add(10, 'request', { ...job, lock: 'adb', deadline_at: iso(30) });
  entries.add(20, 'acquire', { ...job, lock: 'adb' });
  entries.add(90, 'reclaim', { ...job, lock: 'adb', held_ms: 70 * MIN, last_alive_at: iso(55), reason: 'dead' });
  // never closed: the next acquire on the lock ends it
  entries.add(100, 'acquire', { ...lease('l-1', 'agent', { expires_at: iso(900) }), lock: 'adb' });
  entries.add(130, 'acquire', { ...lease('l-2', 'agent', { expires_at: iso(900) }), lock: 'adb' });
  // never closed, and it expires first
  entries.add(200, 'acquire', { ...lease('l-3', 'agent', { expires_at: iso(240) }), lock: 's24' });
  entries.add(210, 'extend', { ...lease('l-3', 'agent', { expires_at: iso(260) }), lock: 's24' });
  // a force-release ends the Hold at start + held_ms
  entries.add(300, 'acquire', { ...lease('l-5', 'agent', { expires_at: iso(900) }), lock: 's24' });
  entries.add(330, 'force-release', { ...lease('l-5'), lock: 's24', held_ms: 20 * MIN });
  // never closed and open at to
  entries.add(400, 'acquire', { ...lease('l-4', 'agent', { expires_at: iso(2000) }), lock: 'ios-lane' });
  const s26 = one(entries, 'resource', 's26').trace;
  assert.deepEqual(s26.map(record => [record.start_ms, record.end_ms]), [[at(20), at(55)], [at(100), at(130)], [at(130), at(600)]]);
  assert.deepEqual(one(entries, 'resource', 's24').trace.map(record => [record.start_ms, record.end_ms]), [[at(200), at(260)], [at(300), at(320)]]);
});

test('a close older than the open Hold is the previous Hold\'s and never ends the open one', () => {
  const entries = log();
  entries.add(10, 'acquire', { ...lease('l-1', 'agent', { expires_at: iso(900) }), lock: 's24' });
  entries.add(20, 'acquire', { ...lease('l-2', 'agent', { expires_at: iso(900) }), lock: 's24' });
  entries.add(5, 'release', { ...lease('l-1'), lock: 's24', held_ms: 10 * MIN });
  const trace = one(entries, 'resource', 's24').trace;
  assert.deepEqual(trace.map(record => record.end_ms), [at(20), at(600)]);
});

test('exclusions are counted by precedence and never in the trace: internal, hub_job, smoke, admin', () => {
  const entries = log();
  // internal: the emulator gate's request and its Lease
  entries.add(10, 'request', { ...lease('e-1'), lock: 'emulator', deadline_at: iso(60) });
  entries.add(11, 'acquire', { ...lease('e-1'), lock: 'emulator', expires_at: iso(100) });
  // hub_job: a catch-up waits then takes adb
  const hubJob = { ...job, claimant: claimant('hub-job', { repo: 'a/b', run: '9', attempt: '1', job: 'catchup' }) };
  entries.add(20, 'request', { ...hubJob, lock: 'adb', deadline_at: iso(60) });
  entries.add(25, 'acquire', { ...hubJob, lock: 'adb' });
  entries.add(35, 'release', { ...hubJob, lock: 'adb', held_ms: 10 * MIN });
  // smoke: a holder named smoke-*, another hosts:smoke
  entries.add(40, 'acquire', { ...lease('s-1'), claimant: claimant('agent', { holder: 'smoke-run-3' }), lock: 's24' });
  entries.add(41, 'release', { ...lease('s-1'), lock: 's24', held_ms: MIN });
  entries.add(42, 'acquire', { ...lease('s-2'), claimant: claimant('agent', { holder: 'hosts:smoke' }), lock: 's24' });
  entries.add(43, 'release', { ...lease('s-2'), lock: 's24', held_ms: MIN });
  // admin: a Lease asking more than 240 minutes (counted even when it never got served)
  entries.add(50, 'request', { ...lease('a-1'), lock: 's24', for_ms: 241 * MIN, deadline_at: iso(60) });
  entries.add(60, 'timeout', { ...lease('a-1'), lock: 's24', for_ms: 241 * MIN });
  // exactly 240 minutes is not admin
  entries.add(70, 'acquire', { ...lease('a-2', 'agent', { for_ms: 240 * MIN, expires_at: iso(310) }), lock: 's24' });
  entries.add(80, 'release', { ...lease('a-2'), lock: 's24', held_ms: 10 * MIN });
  // admin by hold time: a short ask that ran over 240 minutes
  entries.add(100, 'acquire', { ...lease('a-3', 'agent', { for_ms: 60 * MIN, expires_at: iso(1000) }), lock: 's24' });
  entries.add(400, 'release', { ...lease('a-3'), lock: 's24', held_ms: 300 * MIN });

  const s24 = one(entries, 'resource', 's24');
  assert.deepEqual(s24.excluded, { internal: 0, hub_job: 0, smoke: 2, admin: 2, match: 0 });
  assert.deepEqual(s24.trace.map(record => [record.class, record.outcome]), [['pinned', 'acquire'], ['fixed', 'admin']]);
  assert.equal(s24.trace[0].arrival_ms, at(70));
  assert.deepEqual([s24.trace[1].start_ms, s24.trace[1].end_ms, s24.trace[1].hold_ms], [at(100), at(400), 300 * MIN]);

  const s26 = one(entries, 'resource', 's26');
  assert.deepEqual(s26.excluded, { internal: 0, hub_job: 1, smoke: 0, admin: 0, match: 0 });
  assert.deepEqual(s26.trace.map(record => [record.class, record.outcome, record.start_ms, record.end_ms]), [['fixed', 'hub-job', at(25), at(35)]]);

  const emulator = one(entries, 'resource', 'emulator');
  assert.deepEqual(emulator.excluded, { internal: 1, hub_job: 0, smoke: 0, admin: 0, match: 0 });
  assert.deepEqual(emulator.trace, []);
});

test('excluded counts only arrivals inside [from, to); the trace keeps the warm-up before from', () => {
  const entries = log();
  entries.add(-1500, 'acquire', { ...lease('w-0'), lock: 's24', expires_at: iso(-1490) });
  entries.add(-1000, 'acquire', { ...lease('w-1'), claimant: claimant('agent', { holder: 'smoke-x' }), lock: 's24', expires_at: iso(-990) });
  entries.add(-500, 'acquire', { ...lease('w-2'), lock: 's24', expires_at: iso(-490) });
  entries.add(5, 'acquire', { ...lease('w-3'), claimant: claimant('agent', { holder: 'smoke-y' }), lock: 's24', expires_at: iso(15) });
  const s24 = one(entries, 'resource', 's24');
  assert.deepEqual(s24.trace.map(record => record.arrival_ms), [at(-500)]);
  assert.equal(s24.excluded.smoke, 1);
});

test('fixed blocks: a reservation grace span ends at its grace, the reservation or to', () => {
  const entries = log();
  const reservation = { ...base, hold_kind: 'reservation', claimant: claimant('deploy', { repo: 'a/b', run: '5' }), run_key: 'k', reserved_at: iso(0), grace_ms: 10 * MIN };
  entries.add(100, 'grace', { ...reservation, lock: 'adb', expires_at: iso(300), grace_started_at: iso(100) });
  entries.add(200, 'grace', { ...reservation, lock: 's24', expires_at: iso(204), grace_started_at: iso(200) });
  entries.add(595, 'grace', { ...reservation, lock: 'mac-ios', expires_at: iso(900), grace_started_at: iso(595) });
  assert.deepEqual(one(entries, 'resource', 's26').trace.map(record => [record.class, record.outcome, record.start_ms, record.end_ms, record.hold_ms]), [['fixed', 'grace', at(100), at(110), 10 * MIN]]);
  assert.equal(one(entries, 'resource', 's24').trace[0].end_ms, at(204));
  // the Mac's lane belongs to the Mac only, and to caps at the window's end
  assert.deepEqual(one(entries, 'resource', 'ios-lane').trace, []);
  const mac = log('mac');
  mac.add(595, 'grace', { ...reservation, lock: 'mac-ios', expires_at: iso(900), grace_started_at: iso(595) });
  assert.equal(one(mac, 'resource', 'ios-lane').trace[0].end_ms, at(600));
  assert.deepEqual(one(mac, 'resource', 's26').trace, []);
  // the reservation's own end (same lock and run_key) cuts the span short; another run_key's end does not
  const ended = log();
  ended.add(100, 'grace', { ...reservation, lock: 'adb', expires_at: iso(300), grace_started_at: iso(100) });
  ended.add(103, 'release', { ...reservation, run_key: 'other', lock: 'adb' });
  ended.add(104, 'release', { ...reservation, lock: 'adb' });
  ended.add(200, 'grace', { ...reservation, lock: 's24', expires_at: iso(300), grace_started_at: iso(200) });
  ended.add(202, 'expiry', { ...reservation, lock: 's24' });
  ended.add(300, 'grace', { ...reservation, lock: 'adb', expires_at: iso(500), grace_started_at: iso(300) });
  ended.add(303, 'force-release', { ...reservation, lock: 'adb' });
  assert.deepEqual(one(ended, 'resource', 's26').trace.map(record => [record.start_ms, record.end_ms]), [[at(100), at(104)], [at(300), at(303)]]);
  assert.deepEqual(one(ended, 'resource', 's24').trace.map(record => [record.start_ms, record.end_ms]), [[at(200), at(202)]]);
});

test('an unknown claimant kind is ignored', () => {
  const entries = log();
  entries.add(10, 'acquire', { ...base, claimant: claimant('mystery'), lock: 's24', expires_at: iso(20) });
  entries.add(11, 'acquire', { ...base, claimant: claimant(null), lock: 's24', expires_at: iso(20) });
  assert.deepEqual(one(entries, 'resource', 's24').trace, []);
});

test('membership at to: a runtime phone created after to is absent, one retired after to is present, c counts', () => {
  const later = resource('res-later', 'res-later', { seeded: false, created_at: iso(700) });
  const gone = resource('res-gone', 'res-gone', { seeded: false, created_at: iso(-50), retired_at: iso(700) });
  const early = resource('res-early', 'res-early', { seeded: false, created_at: iso(-50), retired_at: iso(-10) });
  const named = membersAt({ ...registry([later, gone, early]) }, at(600), { policy, emulatorSize: 3 });
  const phone = named.find(entry => entry.target.id === 'phone');
  assert.deepEqual(phone.members, ['s24', 's26', 'res-gone']);
  assert.equal(phone.c, 3);
  assert.equal(phone.target.host, 'linux');
  assert.deepEqual(named.filter(entry => entry.target.kind === 'resource').map(entry => entry.target.id), ['s24', 's26', 'ios-lane', 'emulator', 'res-gone']);
  // after the retirement the phone is gone from the Pool again; before it was created it never was
  assert.deepEqual(membersAt(registry([later, gone, early]), at(800), { policy }).find(entry => entry.target.id === 'phone').members, ['s24', 's26', 'res-later']);
  assert.deepEqual(membersAt(registry([later, gone, early]), at(-100), { policy }).find(entry => entry.target.id === 'phone').members, ['s24', 's26']);
});

test('membership: the first-creation seed counts from the log start, a smoke id is dropped, a gate Pool\'s c is the caller\'s size', () => {
  const seededAt = iso(500);
  const records = [
    resource('s24', 's24', { created_at: seededAt }),
    resource('s26', 'adb', { created_at: seededAt, deploy_target: true }),
    resource('emulator', 'emulator', { kind: 'emulator-pool', created_at: seededAt }),
    resource('res-smoke-1', 'res-smoke-1', { seeded: false, created_at: seededAt }),
    resource('res-phone', 'res-phone', { seeded: false, created_at: iso(520) }),
  ];
  const view = { resources: records, pools: [{ name: 'phone', members: ['s24', 's26'] }, { name: 'emulator', gate: 'emulator' }] };
  const targets = membersAt(view, at(100), { policy, emulatorSize: 4 });
  assert.deepEqual(targets.find(entry => entry.target.id === 'phone').members, ['s24', 's26']);
  const gate = targets.find(entry => entry.target.kind === 'pool' && entry.target.id === 'emulator');
  assert.deepEqual([gate.members, gate.c, gate.lanes], [['emulator'], 4, ['emulator-1', 'emulator-2', 'emulator-3', 'emulator-4']]);
  assert.ok(!targets.some(entry => entry.target.id === 'res-smoke-1'));
  assert.deepEqual(targets.find(entry => entry.target.kind === 'resource' && entry.target.id === 'emulator').c, 4);
});

test('a Pool nothing matches, or one that spans hosts, has no members and c 0', () => {
  const none = { resources: [resource('s24', 's24', { retired_at: iso(-5) })], pools: { phone: { members: ['s24'] } } };
  assert.deepEqual(membersAt(none, at(0), { policy }).map(entry => [entry.target.id, entry.members, entry.c]), [['phone', [], 0]]);
  const cross = { resources: [resource('s24', 's24'), resource('mac-p', 'res-mac', { host: 'mac', seeded: false })], pools: { odd: { members: ['s24', 'mac-p'] } } };
  const odd = membersAt(cross, at(0), { policy }).find(entry => entry.target.kind === 'pool');
  assert.deepEqual([odd.members, odd.c], [[], 0]);
});

test('emulator: a Pool request served on a slot is flexible for the emulator Pool; the gate Lease is internal', () => {
  const entries = log();
  const pooled = { pool: 'emulator', request: 'l-5' };
  entries.add(10, 'request', { ...lease('l-5'), lock: null, ...pooled, deadline_at: iso(70) });
  entries.add(10, 'request', { ...lease('l-5'), lock: 'emulator', deadline_at: iso(70) });
  entries.add(11, 'acquire', { ...lease('l-5', 'agent', { expires_at: iso(100) }), lock: 'emulator' });
  entries.add(12, 'acquire', { ...lease('l-5', 'agent', { expires_at: iso(100) }), lock: 'emulator-2', ...pooled });
  entries.add(40, 'release', { ...lease('l-5'), lock: 'emulator-2', held_ms: 28 * MIN });
  entries.add(41, 'release', { ...lease('l-5'), lock: 'emulator', held_ms: 30 * MIN });
  const answer = one(entries, 'pool', 'emulator');
  assert.deepEqual(answer.trace.map(record => [record.class, record.member, record.start_ms, record.end_ms]), [['flexible', 'emulator-2', at(12), at(40)]]);
  assert.deepEqual(answer.excluded, { internal: 1, hub_job: 0, smoke: 0, admin: 0, match: 0 });
  assert.equal(answer.c, 2);
  assert.ok(answer.notes.some(note => note === CAPACITY_NOTES.emulator));
  assert.deepEqual(answer.lanes, ['emulator-1', 'emulator-2']);
  // the same arrival in the Resource target is pinned, and a gate has no block of its own
  assert.deepEqual(one(entries, 'resource', 'emulator').trace.map(record => [record.class, record.member]), [['pinned', 'emulator-2']]);
});

test('match: a request is flexible only for the Pool whose member set its query equals, and excluded.match for an overlapping other', () => {
  const entries = log();
  entries.add(10, 'request', { ...lease('m-1'), lock: null, pool: 'match:kind=phone', request: 'm-1', deadline_at: iso(30) });
  entries.add(12, 'acquire', { ...lease('m-1', 'agent', { expires_at: iso(60) }), lock: 's24', pool: 'match:kind=phone', request: 'm-1' });
  entries.add(20, 'release', { ...lease('m-1'), lock: 's24', held_ms: 8 * MIN });
  entries.add(30, 'request', { ...lease('m-2'), lock: null, pool: 'match:deploy_target=true', request: 'm-2', deadline_at: iso(50) });
  entries.add(32, 'request', { ...lease('m-3'), lock: null, pool: 'match:kind=ios-lane', request: 'm-3', deadline_at: iso(50) });
  // kind=phone is exactly the phone Pool's set; deploy_target=true is {s26} (overlaps, not equal); kind=ios-lane is {ios-lane} (no overlap)
  const phone = one(entries, 'pool', 'phone');
  assert.deepEqual(phone.trace.map(record => [record.class, record.arrival_ms]), [['flexible', at(10)]]);
  assert.deepEqual(phone.excluded, { internal: 0, hub_job: 0, smoke: 0, admin: 0, match: 1 });
  // the emulator Pool's set is {emulator}: nothing above overlaps it
  assert.deepEqual(one(entries, 'pool', 'emulator').excluded.match, 0);
});

test('every record has exactly the ten keys, a class of the set and the order arrival, host rank, key', () => {
  const linux = log();
  linux.add(10, 'acquire', { ...lease('l-1', 'agent', { expires_at: iso(50) }), lock: 's24' });
  linux.add(10, 'acquire', { ...lease('l-2', 'agent', { expires_at: iso(50) }), lock: 'adb' });
  linux.add(5, 'acquire', { ...lease('l-3', 'person', { expires_at: iso(50) }), lock: 'adb' });
  const mac = log('mac');
  mac.add(10, 'acquire', { ...lease('l-4', 'agent', { expires_at: iso(50) }), lock: 'mac-ios' });
  const answer = sample([...mac, ...linux]);
  for (const entry of answer.targets) for (const record of entry.trace) {
    assert.deepEqual(Object.keys(record), KEYS);
    assert.ok(['pinned', 'flexible', 'fixed'].includes(record.class));
  }
  const pooled = one([...mac, ...linux], 'pool', 'phone');
  assert.deepEqual(pooled.trace.map(record => record.arrival_ms), [at(5), at(10), at(10)]);
  assert.deepEqual(one([...mac, ...linux], 'resource', 'ios-lane').trace.map(record => record.host), ['mac']);
});

test('records sort by host rank and then by key when arrivals tie', () => {
  const linux = log();
  linux.add(10, 'acquire', { ...lease('l-1', 'agent', { expires_at: iso(50) }), lock: 's24' });
  linux.add(10, 'acquire', { ...lease('l-2', 'agent', { expires_at: iso(50) }), lock: 's24' });
  const trace = one(linux, 'resource', 's24').trace;
  assert.deepEqual(trace.map(record => record.key), ['2026-11:000000000000', '2026-11:000000000100']);
});

test('the notes state current attributes and that a no-wait try writes no event; emulator targets add c', () => {
  const answer = sample([]);
  for (const entry of answer.targets) {
    assert.ok(entry.notes.some(note => /current attributes/.test(note)));
    assert.ok(entry.notes.some(note => /no-wait try on a busy lock writes no event/.test(note) && /undercounted/.test(note)));
    assert.equal(entry.notes.some(note => /emulator pool size/.test(note)), entry.members.includes('emulator'));
  }
  assert.deepEqual(targetOf(answer, 'pool', 'phone').notes, [CAPACITY_NOTES.membership, CAPACITY_NOTES.no_wait]);
});

test('buildSample is deterministic and mutates nothing; a target filter narrows the answer', () => {
  const entries = log();
  entries.add(10, 'request', { ...job, lock: 'adb', deadline_at: iso(40) });
  entries.add(20, 'acquire', { ...job, lock: 'adb' });
  entries.add(50, 'release', { ...job, lock: 'adb', held_ms: 30 * MIN });
  const input = { registry: registry(), window, policy, emulatorSize: 2 };
  const before = structuredClone({ entries: [...entries], input });
  const first = buildSample(entries, input);
  const second = buildSample(entries, input);
  assert.deepEqual(first, second);
  assert.deepEqual(structuredClone({ entries: [...entries], input }), before);
  const narrow = buildSample(entries, { ...input, target: { kind: 'resource', id: 's26' } });
  assert.deepEqual(narrow.targets, [targetOf(first, 'resource', 's26')]);
  assert.deepEqual(buildSample(entries, { ...input, target: { kind: 'pool', id: 'none' } }).targets, []);
});
