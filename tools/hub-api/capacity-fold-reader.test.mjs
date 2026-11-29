// Story 12.2 (FR-19, AD-56, NFR-7): the fold's reader, memo and side products on temp dirs, hermetic. This host's own log and the Mac's replica are files
// in one event dir; the Mac's `/agent/sync` is an injected fake transport. No port is bound and no ssh is run. Every expected value is hand-computed from
// the fixtures (minutes after BASE).
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { strip } from '../ci/lib/source-scan.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { FOLD_EVENTS, capacitySample, createCapacityFold, refreshMonths, sideProducts } from './capacity-fold.mjs';
import { createHistory } from './history.mjs';

hermetic();

const policy = loadPolicy().policy;
const BASE = Date.parse('2026-11-01T00:00:00Z');
const MIN = 60_000;
const at = minutes => BASE + minutes * MIN;
const iso = minutes => new Date(at(minutes)).toISOString();
const AWAY = () => Object.assign(new Error('the mac host did not answer: timeout'), { code: 'HUB_DEVICE_AWAY', api: false, reason: 'host-unreachable', status: 503, exit: 75, detail: 'timeout' });
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const resource = (id, lock, extra = {}) => ({ id, lock, name: id, kind: 'phone', host: 'linux', seeded: true, capabilities: {}, deploy_target: false, created_at: iso(-100000), retired_at: null, ...extra });
const registry = () => ({
  rev: 3,
  resources: [
    resource('s24', 's24'), resource('s26', 'adb', { deploy_target: true }), resource('ios-lane', 'mac-ios', { kind: 'ios-lane', host: 'mac' }),
    resource('emulator', 'emulator', { kind: 'emulator-pool' }),
  ],
  pools: { phone: { members: ['s24', 's26'], named: true }, emulator: { gate: 'emulator' } },
});
const claimant = (kind, extra = {}) => ({ kind, holder: null, repo: null, run: null, attempt: null, job: null, ...extra });
const base = { resource: null, hold_kind: 'lease', lease_id: null, for_ms: null, expires_at: null, deadline_at: null, waited_ms: null, held_ms: null, reason: null, last_alive_at: null };
const deploy = { ...base, hold_kind: 'job', claimant: claimant('deploy', { repo: 'a/b', run: '7', attempt: '1', job: 'android' }) };
const hubJob = { ...base, hold_kind: 'job', claimant: claimant('hub-job', { repo: 'a/b', run: '8', attempt: '1', job: 'catchup' }) };
const lease = (id, kind = 'agent', extra = {}) => ({ ...base, lease_id: id, claimant: claimant(kind, { holder: 'holder' }), ...extra });

function scratch({ request, poolSize = () => 2 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hub-api-capacity-fold-'));
  const env = { PATH: process.env.PATH, HOME: root, HUB_EVENT_DIR: join(root, 'events') };
  const cache = createCapacityFold();
  const history = createHistory();
  const errors = [];
  const calls = [];
  const state = { request: request ?? (async args => { calls.push(args); return response({ pushed: true, synced: true, replica: args.body.replica }); }) };
  const file = (host, month) => (host === 'linux' ? join(env.HUB_EVENT_DIR, `${month}.jsonl`) : join(env.HUB_EVENT_DIR, 'replicas', host, `${month}.jsonl`));
  const lineOf = (minutes, event, extra) => `${JSON.stringify({ format: 1, ts: iso(minutes), host_id: 'HUB', event, ...extra })}\n`;
  const put = (host, minutes, event, extra = {}) => {
    const path = file(host, new Date(at(minutes)).toISOString().slice(0, 7));
    mkdirSync(join(path, '..'), { recursive: true });
    appendFileSync(path, lineOf(minutes, event, extra));
  };
  const args = (more = {}) => ({
    cache, own: 'linux', env, window: { from: at(0), to: at(600) }, registry, policy, poolSize, hostId: 'HUB', now: () => at(700),
    peers: { gate() {} }, replicas: { exclusive: (_host, fn) => fn(), sizes: () => ({}) }, history, transport: (...call) => state.request(...call),
    log: line => errors.push(line), ...more,
  });
  const sample = (more = {}) => capacitySample(args(more));
  const targetOf = (answer, kind, id) => answer.targets.find(entry => entry.target.kind === kind && entry.target.id === id);
  return { root, env, cache, history, errors, calls, state, file, put, args, sample, targetOf, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('a fresh createCapacityFold does no work: no file read, no timer; the module has no setTimeout, setInterval or worker_threads', () => {
  const cache = createCapacityFold();
  assert.deepEqual([cache.hosts.size, cache.chains.size, cache.memo.size], [0, 0, 0]);
  const source = strip(readFileSync(new URL('./capacity-fold.mjs', import.meta.url), 'utf8'));
  for (const word of ['setTimeout', 'setInterval', 'worker_threads', 'Worker(']) assert.ok(!source.includes(word), word);
  assert.deepEqual([...FOLD_EVENTS], ['request', 'acquire', 'timeout', 'cancel', 'prune', 'release', 'reclaim', 'force-release', 'extend', 'grace', 'expiry', 'delivered', 'refused']);
});

test('memo hit: the same floored window with no appended bytes is cached, deep-equal, and no month is read again', async () => {
  const s = scratch();
  try {
    s.put('linux', 10, 'request', { ...deploy, lock: 'adb', deadline_at: iso(60) });
    s.put('linux', 20, 'acquire', { ...deploy, lock: 'adb', waited_ms: 10 * MIN });
    const first = await s.sample();
    assert.equal(first.cached, false);
    assert.deepEqual(Object.keys(first), ['window', 'checked_at', 'partial', 'synced_through', 'cached', 'positions', 'targets']);
    const held = s.cache.hosts.get('linux').get('2026-11');
    const before = [held, held.entries, held.entries.length, held.entries[0]];
    const second = await s.sample();
    assert.equal(second.cached, true);
    assert.deepEqual({ ...second, cached: false }, first);
    assert.deepEqual([s.cache.hosts.get('linux').get('2026-11'), held.entries, held.entries.length, held.entries[0]], before);
    assert.equal(first.targets.find(entry => entry.target.id === 's26').trace.length, 1);
    // A hit is a copy: changing it never changes the next answer.
    second.targets[0].trace.push('x');
    assert.equal((await s.sample()).targets[0].trace.includes('x'), false);
  } finally { s.cleanup(); }
});

test('the window is floored to the minute and a floored twin hits the same memo entry', async () => {
  const s = scratch();
  try {
    s.put('linux', 10, 'acquire', { ...lease('l-1'), lock: 'adb' });
    const first = await s.sample({ window: { from: at(0) + 12_345, to: at(600) + 59_999 } });
    assert.deepEqual(first.window, { from: iso(0), to: iso(600) });
    assert.equal(first.cached, false);
    assert.equal((await s.sample({ window: { from: iso(0), to: iso(600) } })).cached, true);
  } finally { s.cleanup(); }
});

test('append: a line added between calls is read from the old offset; older entries are not read again', async () => {
  const s = scratch();
  try {
    s.put('linux', 10, 'request', { ...lease('l-1'), lock: 'adb', deadline_at: iso(60) });
    s.put('linux', 20, 'acquire', { ...lease('l-1'), lock: 'adb', waited_ms: 10 * MIN });
    const first = await s.sample({ target: { kind: 'resource', id: 's26' } });
    assert.equal(first.targets[0].trace.length, 1);
    const held = s.cache.hosts.get('linux').get('2026-11');
    const entries = [...held.entries];
    s.put('linux', 30, 'acquire', { ...lease('l-2', 'person'), lock: 'adb' });
    const second = await s.sample({ target: { kind: 'resource', id: 's26' } });
    assert.equal(second.cached, false);
    assert.equal(second.targets[0].trace.length, 2);
    const grown = s.cache.hosts.get('linux').get('2026-11');
    assert.equal(grown.entries, held.entries);
    assert.equal(grown.entries.length, 3);
    entries.forEach((entry, index) => assert.equal(grown.entries[index], entry));
    assert.notDeepEqual(second.positions, first.positions);
  } finally { s.cleanup(); }
});

test('a torn tail is not folded and is read again once it is whole', async () => {
  const s = scratch();
  try {
    s.put('linux', 10, 'acquire', { ...lease('l-1'), lock: 'adb' });
    const whole = s.file('linux', '2026-11');
    const next = s.args().cache;
    const torn = JSON.stringify({ format: 1, ts: iso(20), event: 'acquire', lock: 'adb', hold_kind: 'lease', lease_id: 'l-2', claimant: claimant('agent') });
    appendFileSync(whole, torn.slice(0, 40));
    const first = await s.sample({ target: { kind: 'resource', id: 's26' } });
    assert.equal(first.targets[0].trace.length, 1);
    appendFileSync(whole, `${torn.slice(40)}\n`);
    const second = await s.sample({ target: { kind: 'resource', id: 's26' } });
    assert.equal(second.targets[0].trace.length, 2);
    assert.equal(next.hosts.get('linux').get('2026-11').entries.length, 2);
  } finally { s.cleanup(); }
});

test('an earlier month of a replica that gains a line is read from its old offset and the arrival appears', async () => {
  const s = scratch();
  try {
    // The window starts at BASE, so October 31 is inside the warm-up and its month is read.
    s.put('mac', -60, 'request', { ...lease('m-1'), lock: 'mac-ios', deadline_at: iso(60) });
    s.put('mac', 10, 'acquire', { ...lease('m-1'), lock: 'mac-ios', waited_ms: 70 * MIN });
    s.put('mac', 20, 'release', { ...lease('m-1'), lock: 'mac-ios', held_ms: 10 * MIN });
    const first = await s.sample({ target: { kind: 'resource', id: 'ios-lane' } });
    assert.deepEqual(first.targets[0].trace.map(record => record.arrival_ms), [at(-60)]);
    const held = s.cache.hosts.get('mac').get('2026-10');
    const offset = held.offset;
    s.put('mac', -30, 'acquire', { ...lease('m-2', 'person'), lock: 'mac-ios' });
    s.put('mac', -20, 'release', { ...lease('m-2', 'person'), lock: 'mac-ios', held_ms: 10 * MIN });
    const second = await s.sample({ target: { kind: 'resource', id: 'ios-lane' } });
    assert.equal(second.cached, false);
    assert.deepEqual(second.targets[0].trace.map(record => record.arrival_ms), [at(-60), at(-30)]);
    const grown = s.cache.hosts.get('mac').get('2026-10');
    assert.equal(grown.entries, held.entries);
    assert.ok(grown.offset > offset);
    assert.equal(second.positions.mac['2026-10'], grown.offset);
  } finally { s.cleanup(); }
});

test('a month rewritten shorter is rebuilt from 0; a month that is gone is dropped', async () => {
  const s = scratch();
  try {
    s.put('linux', 10, 'acquire', { ...lease('l-1'), lock: 'adb' });
    s.put('linux', 20, 'acquire', { ...lease('l-2'), lock: 'adb' });
    s.put('linux', -30, 'acquire', { ...lease('l-0'), lock: 'adb' });
    const first = await s.sample({ target: { kind: 'resource', id: 's26' } });
    assert.equal(first.targets[0].trace.length, 3);
    const keep = JSON.stringify({ format: 1, ts: iso(5), event: 'acquire', lock: 'adb', hold_kind: 'lease', lease_id: 'l-9', claimant: claimant('person') });
    writeFileSync(s.file('linux', '2026-11'), `${keep}\n`);
    rmSync(s.file('linux', '2026-10'));
    const second = await s.sample({ target: { kind: 'resource', id: 's26' } });
    assert.deepEqual(second.targets[0].trace.map(record => record.arrival_ms), [at(5)]);
    assert.equal(s.cache.hosts.get('linux').has('2026-10'), false);
    assert.deepEqual(Object.keys(second.positions.linux), ['2026-11']);
  } finally { s.cleanup(); }
});

test('a month whose offset is no longer at a line start is read again from 0', async () => {
  const s = scratch();
  try {
    s.put('linux', 10, 'acquire', { ...lease('l-1'), lock: 'adb' });
    await s.sample();
    const old = s.cache.hosts.get('linux').get('2026-11').offset;
    // Same-or-longer file whose old offset is mid-line: a different history.
    const text = `${JSON.stringify({ format: 1, ts: iso(20), event: 'acquire', lock: 'adb', hold_kind: 'lease', lease_id: 'l-5', claimant: claimant('agent'), pad: 'x'.repeat(old) })}\n`;
    writeFileSync(s.file('linux', '2026-11'), text);
    const answer = await s.sample({ target: { kind: 'resource', id: 's26' } });
    assert.deepEqual(answer.targets[0].trace.map(record => record.arrival_ms), [at(20)]);
  } finally { s.cleanup(); }
});

test('refreshMonths returns {month: offset} and is serialized per host', async () => {
  const s = scratch();
  try {
    s.put('linux', 10, 'acquire', { ...lease('l-1'), lock: 'adb' });
    s.put('linux', 11, 'heartbeat', { lock: 'adb' });
    const options = { cache: s.cache, host: 'linux', root: join(s.env.HUB_EVENT_DIR), env: s.env, hostId: 'HUB', months: ['2026-10', '2026-11'] };
    const first = await refreshMonths(options);
    assert.deepEqual(first, { '2026-11': readFileSync(s.file('linux', '2026-11')).length });
    // Only the kinds the fold needs are kept.
    assert.equal(s.cache.hosts.get('linux').get('2026-11').entries.length, 1);
    // Incremental: with a line appended, two concurrent refreshes still keep each event exactly once.
    s.put('linux', 12, 'acquire', { ...lease('l-2'), lock: 'adb' });
    const [one, two] = await Promise.all([refreshMonths(options), refreshMonths(options)]);
    assert.deepEqual(one, { '2026-11': readFileSync(s.file('linux', '2026-11')).length });
    assert.deepEqual(two, one);
    assert.deepEqual(s.cache.hosts.get('linux').get('2026-11').entries.map(entry => entry.event.lease_id), ['l-1', 'l-2']);
  } finally { s.cleanup(); }
});

test('starving: a deploy that waited 20 min is listed with ended_at; an agent that waited 10 and a hub-job that waited 30 are not', async () => {
  const s = scratch();
  try {
    s.put('linux', 10, 'request', { ...deploy, lock: 'adb', deadline_at: iso(120) });
    s.put('linux', 30, 'acquire', { ...deploy, lock: 'adb', waited_ms: 20 * MIN });
    s.put('linux', 40, 'request', { ...lease('l-2'), lock: 'adb', deadline_at: iso(120) });
    s.put('linux', 50, 'acquire', { ...lease('l-2'), lock: 'adb', waited_ms: 10 * MIN });
    s.put('linux', 60, 'request', { ...hubJob, lock: 'adb', deadline_at: iso(200) });
    s.put('linux', 90, 'acquire', { ...hubJob, lock: 'adb', waited_ms: 30 * MIN });
    const answer = await s.sample({ target: { kind: 'resource', id: 's26' } });
    assert.deepEqual(answer.targets[0].starved, [{
      host: 'linux', resource: 's26', pool: null, lock: 'adb', lease_id: null, request: null,
      claimant: { kind: 'deploy', holder: null, repo: 'a/b', run: '7' }, since: iso(10), starving_at: iso(25), ended_at: iso(30),
    }]);
    // Two arrivals and the hub-job's block: its Hold is a fixed block, not demand.
    assert.deepEqual(answer.targets[0].trace.map(record => record.class), ['pinned', 'pinned', 'fixed']);
  } finally { s.cleanup(); }
});

test('starving: a wait still open at to is listed with ended_at null; one that starved before from is not', async () => {
  const s = scratch();
  try {
    s.put('linux', 100, 'request', { ...lease('l-1', 'person'), lock: 'adb', request: 'r-1', deadline_at: iso(900) });
    s.put('linux', -300, 'request', { ...lease('l-0'), lock: 'adb', request: 'r-0', deadline_at: iso(-100) });
    s.put('linux', -250, 'timeout', { ...lease('l-0'), lock: 'adb', request: 'r-0' });
    const answer = await s.sample({ target: { kind: 'resource', id: 's26' } });
    assert.deepEqual(answer.targets[0].starved.map(row => [row.request, row.ended_at, row.starving_at]), [['r-1', null, iso(115)]]);
    // Moving the window forward to 0..-: the old wait [-285, -250] meets a window that starts at -280.
    const early = await s.sample({ window: { from: at(-280), to: at(-200) }, target: { kind: 'resource', id: 's26' } });
    assert.deepEqual(early.targets[0].starved.map(row => [row.request, row.ended_at]), [['r-0', iso(-250)]]);
  } finally { s.cleanup(); }
});

test('pending: a delivery-pending timeout closed by a newer delivered of the same repo is one entry with closed_at', async () => {
  const s = scratch();
  try {
    const waiter = { ...deploy, claimant: claimant('deploy', { repo: 'o/app', run: '12', attempt: '1', job: 'ios' }) };
    s.put('mac', 100, 'timeout', { ...waiter, lock: 'mac-ios', reason: 'delivery-pending', resource: 'ios-lane' });
    s.put('mac', 110, 'timeout', { ...waiter, lock: 'mac-ios', reason: 'delivery-pending', resource: 'ios-lane' });
    s.put('mac', 200, 'delivered', { lock: 'mac-ios', delivery: { repo: 'o/app', run: '13' } });
    s.put('mac', 300, 'timeout', { ...waiter, lock: 'mac-ios', reason: 'delivery-pending', resource: 'ios-lane' });
    const answer = await s.sample();
    const lane = s.targetOf(answer, 'resource', 'ios-lane');
    assert.deepEqual(lane.pending.map(entry => [entry.host, entry.lock, entry.repo, entry.run, entry.at, entry.closed_at]), [
      ['mac', 'mac-ios', 'o/app', '12', iso(100), iso(200)],
      ['mac', 'mac-ios', 'o/app', '12', iso(300), null],
    ]);
    assert.deepEqual(Object.keys(lane.pending[0]), ['host', 'event_id', 'at', 'lock', 'resource', 'repo', 'run', 'job', 'holds', 'holds_more', 'blocked_by', 'closed_at']);
    assert.deepEqual(s.targetOf(answer, 'resource', 's26').pending, []);
    // An entry opened before from keeps its key open but is not listed; one opened at or after to is ignored.
    const later = await s.sample({ window: { from: at(150), to: at(250) }, target: { kind: 'resource', id: 'ios-lane' } });
    assert.deepEqual(later.targets[0].pending, []);
  } finally { s.cleanup(); }
});

test('contention: ios-lane-contention timeouts in the window are listed on the lane that holds them', async () => {
  const s = scratch();
  try {
    s.put('mac', 100, 'timeout', { ...lease('c-1', 'deploy'), lock: 'mac-ios', reason: 'ios-lane-contention' });
    s.put('mac', 50, 'timeout', { ...lease('c-0', 'deploy'), lock: 'mac-ios', reason: 'ios-lane-contention' });
    s.put('mac', 700, 'timeout', { ...lease('c-9', 'deploy'), lock: 'mac-ios', reason: 'ios-lane-contention' });
    s.put('linux', 60, 'timeout', { ...lease('c-2', 'deploy'), lock: 'adb', reason: 'deadline' });
    const answer = await s.sample();
    assert.deepEqual(s.targetOf(answer, 'resource', 'ios-lane').contention_ms, [at(50), at(100)]);
    assert.deepEqual(s.targetOf(answer, 'resource', 's26').contention_ms, []);
    assert.deepEqual(s.targetOf(answer, 'pool', 'phone').contention_ms, []);
  } finally { s.cleanup(); }
});

test('sideProducts is pure over entries: the same side products without any file', () => {
  const entries = [
    { host: 'linux', month: '2026-11', offset: 0, id: 'a', event: { ts: iso(10), event: 'request', ...deploy, lock: 'adb', deadline_at: iso(60) } },
    { host: 'linux', month: '2026-11', offset: 1, id: 'b', event: { ts: iso(40), event: 'acquire', ...deploy, lock: 'adb' } },
    { host: 'mac', month: '2026-11', offset: 0, id: 'c', event: { ts: iso(5), event: 'timeout', ...lease('c'), lock: 'mac-ios', reason: 'ios-lane-contention' } },
  ];
  const answer = sideProducts(entries, { registry: registry(), window: { from: at(0), to: at(600) }, policy, emulatorSize: 2 });
  const byId = Object.fromEntries(answer.targets.map(entry => [`${entry.target.kind}/${entry.target.id}`, entry]));
  assert.equal(byId['resource/s26'].starved.length, 1);
  assert.equal(byId['pool/phone'].starved.length, 1);
  assert.deepEqual(byId['resource/ios-lane'].contention_ms, [at(5)]);
  assert.deepEqual(Object.keys(byId['resource/s24']), ['target', 'starved', 'pending', 'contention_ms']);
});

test('a pool size that throws is c 0 for the emulator with one HUB_API_CAPACITY_POOL line, and the answer is still served', async () => {
  const s = scratch({ poolSize: () => { throw new Error('registry unreadable\nsecond line'); } });
  try {
    s.put('linux', 10, 'acquire', { ...lease('l-1'), lock: 'adb' });
    const answer = await s.sample();
    assert.equal(s.targetOf(answer, 'resource', 'emulator').c, 0);
    assert.equal(s.targetOf(answer, 'resource', 's26').trace.length, 1);
    assert.deepEqual(s.errors, ['HUB_API_CAPACITY_POOL registry unreadable second line']);
  } finally { s.cleanup(); }
});

test('every target carries the buildSample keys plus starved, pending and contention_ms; a target filter narrows the answer', async () => {
  const s = scratch();
  try {
    const answer = await s.sample();
    assert.deepEqual(answer.targets.map(entry => `${entry.target.kind}/${entry.target.id}`), ['pool/phone', 'pool/emulator', 'resource/s24', 'resource/s26', 'resource/ios-lane', 'resource/emulator']);
    for (const entry of answer.targets) assert.deepEqual(Object.keys(entry), ['target', 'members', 'lanes', 'c', 'trace', 'excluded', 'notes', 'starved', 'pending', 'contention_ms']);
    const one = await s.sample({ target: { kind: 'pool', id: 'phone' } });
    assert.deepEqual(one.targets.map(entry => entry.target.id), ['phone']);
    assert.equal(one.cached, false);
  } finally { s.cleanup(); }
});

test('targets are built one at a time: a setImmediate probe scheduled in one finish runs before the next finish', async () => {
  const s = scratch();
  try {
    let probes = 0;
    const gaps = [];
    let calls = 0;
    await s.sample({
      finish: built => {
        if (calls > 0) gaps.push(probes);
        calls += 1;
        setImmediate(() => { probes += 1; });
        return built;
      },
    });
    assert.equal(calls, 6);
    assert.deepEqual(gaps, [1, 2, 3, 4, 5]);
  } finally { s.cleanup(); }
});

test('finish gets {turn}, may be async, and its output is what the memo keeps: it is not run again on a hit', async () => {
  const s = scratch();
  try {
    let runs = 0;
    const finish = async (built, { turn }) => { runs += 1; await turn(); return { ...built, replay: runs }; };
    const first = await s.sample({ finish });
    assert.deepEqual(first.targets.map(entry => entry.replay), [1, 2, 3, 4, 5, 6]);
    const second = await s.sample({ finish });
    assert.equal(second.cached, true);
    assert.equal(runs, 6);
    assert.deepEqual(second.targets.map(entry => entry.replay), [1, 2, 3, 4, 5, 6]);
  } finally { s.cleanup(); }
});

test('partial and synced_through are computed on every call, never memoized', async () => {
  const s = scratch({ request: async () => { throw AWAY(); } });
  try {
    s.put('linux', 10, 'acquire', { ...lease('l-1'), lock: 'adb' });
    const first = await s.sample();
    assert.equal(first.partial, true);
    assert.equal(first.synced_through.mac, null);
    s.history.proofs.set('mac', at(650));
    const second = await s.sample();
    assert.equal(second.cached, true);
    assert.equal(second.partial, false);
    assert.equal(second.synced_through.mac, iso(650));
    assert.equal(second.checked_at, iso(700));
  } finally { s.cleanup(); }
});

test('the memo is capped at 32 entries, oldest first', async () => {
  const s = scratch();
  try {
    for (let minute = 0; minute < 40; minute += 1) await s.sample({ window: { from: at(0), to: at(600 + minute) }, target: { kind: 'resource', id: 's24' } });
    assert.equal(s.cache.memo.size, 32);
    assert.equal((await s.sample({ window: { from: at(0), to: at(639) }, target: { kind: 'resource', id: 's24' } })).cached, true);
    assert.equal((await s.sample({ window: { from: at(0), to: at(600) }, target: { kind: 'resource', id: 's24' } })).cached, false);
  } finally { s.cleanup(); }
});

test('the memo evicts the least recently used answer: a hit keeps its entry', async () => {
  const s = scratch();
  try {
    const ask = minute => s.sample({ window: { from: at(0), to: at(600 + minute) }, target: { kind: 'resource', id: 's24' } });
    for (let minute = 0; minute < 32; minute += 1) await ask(minute);
    assert.equal((await ask(0)).cached, true);
    await ask(32);
    assert.equal(s.cache.memo.size, 32);
    assert.equal((await ask(0)).cached, true, 'the most recently hit entry survived');
    assert.equal((await ask(1)).cached, false, 'the least recently used one was evicted');
  } finally { s.cleanup(); }
});

test('a changed Registry revision or emulator size is a new answer', async () => {
  const s = scratch();
  try {
    await s.sample();
    assert.equal((await s.sample()).cached, true);
    assert.equal((await s.sample({ registry: () => ({ ...registry(), rev: 4 }) })).cached, false);
    assert.equal((await s.sample({ poolSize: () => 3 })).cached, false);
  } finally { s.cleanup(); }
});

test('an aborted request throws the signal\'s reason and caches nothing', async () => {
  const s = scratch();
  try {
    const controller = new AbortController();
    controller.abort(Object.assign(new Error('gone'), { name: 'AbortError' }));
    await assert.rejects(s.sample({ signal: controller.signal }), { name: 'AbortError' });
    assert.equal(s.cache.memo.size, 0);
  } finally { s.cleanup(); }
});

test('the emulator gate lock is internal: a starvable request on it that waited past the threshold is never starved', async () => {
  const s = scratch();
  try {
    const waited = policy.signals.starvation_wait_min + 5;
    s.put('linux', 10, 'request', { ...lease('g-1', 'agent'), lock: 'emulator', request: 'g-1', deadline_at: iso(200) });
    s.put('linux', 10 + waited, 'acquire', { ...lease('g-1', 'agent'), lock: 'emulator', request: 'g-1', waited_ms: waited * MIN });
    s.put('linux', 10 + waited + 5, 'release', { ...lease('g-1', 'agent'), lock: 'emulator', held_ms: 5 * MIN });
    const answer = await s.sample();
    assert.deepEqual(s.targetOf(answer, 'pool', 'emulator').starved, []);
    assert.deepEqual(s.targetOf(answer, 'resource', 'emulator').starved, []);
  } finally { s.cleanup(); }
});

test('a refresh that fails leaves no half-built month, and the next request succeeds with the right trace', async () => {
  const s = scratch();
  try {
    s.put('linux', 10, 'acquire', { ...lease('l-1'), lock: 'adb' });
    s.put('linux', 20, 'acquire', { ...lease('l-2'), lock: 'adb' });
    const october = s.file('linux', '2026-10');
    // A month path that is a directory: it stats fine and cannot be read.
    mkdirSync(october, { recursive: true });
    await assert.rejects(s.sample({ target: { kind: 'resource', id: 's26' } }));
    assert.equal(s.cache.hosts.get('linux').has('2026-10'), false);
    assert.equal(s.cache.memo.size, 0);
    rmSync(october, { recursive: true });
    const answer = await s.sample({ target: { kind: 'resource', id: 's26' } });
    assert.equal(answer.cached, false);
    assert.deepEqual(answer.targets[0].trace.map(record => record.arrival_ms), [at(10), at(20)]);
    assert.equal(s.cache.hosts.get('linux').get('2026-11').entries.length, 2);
  } finally { s.cleanup(); }
});

test('an abort from inside finish rejects with the signal\'s reason and memoizes nothing', async () => {
  const s = scratch();
  try {
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(s.sample({
      signal: controller.signal,
      finish: built => {
        calls += 1;
        controller.abort(Object.assign(new Error('gone'), { name: 'AbortError' }));
        return built;
      },
    }), { name: 'AbortError' });
    assert.equal(calls, 1);
    assert.equal(s.cache.memo.size, 0);
  } finally { s.cleanup(); }
});

test('a finish output that cannot be cloned rejects and stores no memo entry', async () => {
  const s = scratch();
  try {
    await assert.rejects(s.sample({ finish: built => ({ ...built, bad: () => {} }) }), { name: 'DataCloneError' });
    assert.equal(s.cache.memo.size, 0);
  } finally { s.cleanup(); }
});
