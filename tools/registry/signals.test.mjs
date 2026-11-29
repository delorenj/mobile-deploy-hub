// Story 11.2 (AD-57): `claimantOf` turns any waiter row — this pin's, a pushed view's or an older pin's without the field — into the
// Claimant object {kind, holder, repo, run}, one test per row of the spec's I/O matrix, plus an end-to-end pass over a real
// `statusView` of a temp lock dir. Story 11.6 (AD-50, AD-57..59): `signals` and its predicates (`STARVING_KINDS`, `canStarve`,
// `starvingAt`, `isStarving`, `opensPending`, `closesPending`, `pendingOpen`), one test per matrix row, a pinned fixture over every
// list and gate, and a purity test. Hermetic: temp dirs, an injected adb wire and inventory, a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTicket } from '../ci/lib/lock.mjs';
import { loadPolicy } from '../ci/lib/policy.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import * as claims from '../device/claims.mjs';
import { fakeWire } from '../device/wire-fixtures.mjs';
import { CLAIMANT_KEYS, claimantOf, STARVING_KINDS, canStarve, starvingAt, isStarving, opensPending, closesPending, pendingOpen, signals } from './signals.mjs';

hermetic();

// Every answer is an object with exactly CLAIMANT_KEYS, in order.
const claim = row => {
  const result = claimantOf(row);
  assert.equal(typeof result === 'object' && result !== null, true, 'an object, never a string');
  assert.deepEqual(Object.keys(result), [...CLAIMANT_KEYS]);
  return result;
};

test('an API person Lease waiter keeps its recorded kind', () => {
  assert.deepEqual(claim({ kind: 'lease', claimant_kind: 'person', holder: 'jarad', repo: null, run: null }),
    { kind: 'person', holder: 'jarad', repo: null, run: null });
});

test('a CLI agent Lease waiter keeps its recorded kind', () => {
  assert.deepEqual(claim({ kind: 'lease', claimant_kind: 'agent' }).kind, 'agent');
});

test('a deploy job waiter (ticket has claimant_kind: null) is a deploy', () => {
  assert.deepEqual(claim({ kind: 'job', claimant_kind: null, holder: 'delorenj/gruvato#77', repo: 'delorenj/gruvato', run: '77' }),
    { kind: 'deploy', holder: 'delorenj/gruvato#77', repo: 'delorenj/gruvato', run: '77' });
});

test('a catch-up waiter is a hub-job', () => {
  assert.equal(claim({ kind: 'hub-job', claimant_kind: null }).kind, 'hub-job');
});

test('a v1.2.46-shape Lease ticket (no claimant_kind) says nothing: kind null', () => {
  assert.deepEqual(claim({ kind: 'lease', claimant_kind: null, holder: 'old-agent' }),
    { kind: null, holder: 'old-agent', repo: null, run: null });
});

test('a row from an older pin\'s view (no claimant_kind key) falls back on its kind', () => {
  assert.equal(claim({ kind: 'job' }).kind, 'deploy');
  assert.equal(claim({ kind: 'hub-job' }).kind, 'hub-job');
  assert.equal(claim({ kind: 'lease' }).kind, null);
});

test('a row with no kind is a Lease (ticketKind owns the rule): kind null', () => {
  assert.deepEqual(claim({ holder: 'x' }), { kind: null, holder: 'x', repo: null, run: null });
  assert.equal(claim({ kind: null }).kind, null);
  assert.equal(claim({ kind: '' }).kind, null);
});

test('a junk claimant_kind is no value and the fallback applies', () => {
  assert.equal(claim({ claimant_kind: 7, kind: 'job' }).kind, 'deploy');
  assert.equal(claim({ claimant_kind: '', kind: 'job' }).kind, 'deploy');
});

test('extra unknown keys are ignored; the answer is exactly the four keys, fresh each call', () => {
  const row = { kind: 'job', claimant_kind: null, holder: 'h', future_field: 1 };
  const first = claimantOf(row);
  const second = claimantOf(row);
  assert.deepEqual(Object.keys(first), ['kind', 'holder', 'repo', 'run']);
  assert.notEqual(first, second, 'a fresh object every call');
});

// A real statusView over four tickets in one queue: a Lease with claimant_kind 'person', a job, a hub-job and a v1.2.46-shape Lease
// (a buildTicket body with the claimant_kind key deleted).
test('statusView rows map to person, deploy, hub-job and null claimants', async () => {
  const T0 = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'signals-view-'));
  try {
    const env = { PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_DEVICE_POLL_MS: '5', HUB_ADB_SERVER_PORT: '5037' };
    const ctx = claims.createContext({
      env, now: () => T0, fleet: claims.loadFleet(env), policy: loadPolicy().policy,
      adbWire: fakeWire({ listed: [] }), inventory: () => ({ adb_servers: [], emulators: [], xvfb: [] }),
      adbFactory: () => { throw new Error('status must never build an adb client'); },
    });
    const queue = join(env.HUB_LOCK_DIR, 'adb.queue');
    mkdirSync(queue, { recursive: true });
    const file = n => `${String(T0).padStart(15, '0')}-00000${n}-00000001.json`;
    const lease = id => buildTicket('lease', { env, requested: T0, lease_id: id, holder: 'jarad', why: 'queued', expires_at: new Date(T0 + 3_600_000).toISOString() });
    writeFileSync(join(queue, file(1)), JSON.stringify({ ...lease('w-person'), claimant_kind: 'person' }));
    writeFileSync(join(queue, file(2)), JSON.stringify(buildTicket('job', { env: { ...env, GITHUB_REPOSITORY: 'delorenj/gruvato', GITHUB_RUN_ID: '77' }, requested: T0 })));
    writeFileSync(join(queue, file(3)), JSON.stringify(buildTicket('hub-job', { env, requested: T0 })));
    const old = lease('w-old');
    delete old.claimant_kind;
    writeFileSync(join(queue, file(4)), JSON.stringify(old));
    const view = await claims.statusView('linux', { audience: 'local' }, ctx);
    assert.equal(view.waiters.length, 4);
    assert.deepEqual(view.waiters.map(row => claimantOf(row).kind), ['person', 'deploy', 'hub-job', null]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---- Story 11.6 (AD-50, AD-57, AD-58, AD-59): the starving/away/retire judgements, one test per matrix row and per predicate ----

const T0 = Date.parse('2026-11-28T10:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 3600_000;
const iso = ms => new Date(ms).toISOString();
const POLICY = { signals: { starvation_wait_min: 15, away_flag_min: 30, retire_suggest_absent_days: 14, pending_lookback_days: 30 } };

const empty = () => ({ starving: [], pending: [], away: [], retire: [] });

test('the result keys are exactly starving, pending, away, retire', () => {
  const result = signals({}, new Map(), { resources: [] }, [], {}, POLICY);
  assert.deepEqual(Object.keys(result), ['starving', 'pending', 'away', 'retire']);
  assert.deepEqual(result, empty());
});

test('STARVING_KINDS is the frozen deploy/agent/person set, and canStarve reads a Claimant', () => {
  assert.deepEqual([...STARVING_KINDS], ['deploy', 'agent', 'person']);
  assert.throws(() => { STARVING_KINDS.push('hub-job'); }, TypeError);
  assert.equal(canStarve({ kind: 'deploy' }), true);
  assert.equal(canStarve({ kind: 'agent' }), true);
  assert.equal(canStarve({ kind: 'person' }), true);
  assert.equal(canStarve({ kind: 'hub-job' }), false);
  assert.equal(canStarve({ kind: null }), false);
  assert.equal(canStarve(null), false);
  assert.equal(canStarve(undefined), false);
});

test('starvingAt is since + 15 min, ISO, and null when since is not a time', () => {
  assert.equal(starvingAt('2026-11-28T10:00:00.000Z', POLICY), '2026-11-28T10:15:00.000Z');
  assert.equal(starvingAt(null, POLICY), null);
  assert.equal(starvingAt('not a time', POLICY), null);
  assert.equal(starvingAt(1700000000000, POLICY), null, 'a number is not ISO text');
});

test('isStarving is true at and past starving_at, with at in ms or ISO; false before, for a hub-job and for no time', () => {
  const waiter = { claimant: { kind: 'deploy', holder: 'o/app#7', repo: 'o/app', run: '7' }, since: iso(T0) };
  assert.equal(isStarving(waiter, T0 + 15 * MIN, POLICY), true, 'exactly at the threshold');
  assert.equal(isStarving(waiter, iso(T0 + 16 * MIN), POLICY), true, 'an ISO at');
  assert.equal(isStarving(waiter, T0 + 14 * MIN, POLICY), false, 'a minute early');
  assert.equal(isStarving({ claimant: { kind: 'hub-job' }, since: iso(T0) }, T0 + 60 * MIN, POLICY), false);
  assert.equal(isStarving({ claimant: { kind: 'deploy' }, since: null }, T0 + 60 * MIN, POLICY), false);
  assert.equal(isStarving(waiter, 'junk', POLICY), false, 'an unparseable at');
});

test('person, agent and deploy waiters on adb are all listed, starving_at = since + 15 min', () => {
  const view = {
    waiters: [
      { kind: 'lease', claimant_kind: 'person', holder: 'jarad', lock: 'adb', resource: 's26', lease_id: 'l-1', since: iso(T0) },
      { kind: 'lease', claimant_kind: 'agent', holder: 'bot', lock: 'adb', resource: 's26', lease_id: 'l-2', since: iso(T0) },
      { kind: 'job', claimant_kind: null, holder: 'o/app#7', lock: 'adb', resource: 's26', repo: 'o/app', run: '7', since: iso(T0) },
    ],
  };
  const { starving } = signals({ linux: view }, new Map(), [], [], {}, POLICY);
  assert.deepEqual(starving.map(entry => entry.claimant.kind), ['person', 'agent', 'deploy']);
  assert.ok(starving.every(entry => entry.starving_at === iso(T0 + 15 * MIN)));
  assert.ok(starving.every(entry => entry.since === iso(T0)), 'since is normalised to ISO');
});

test('a catch-up (hub-job) waiter is never starving', () => {
  const view = { waiters: [{ kind: 'hub-job', claimant_kind: null, holder: 'catch-up', lock: 'adb', resource: 's26', since: iso(T0) }] };
  assert.deepEqual(signals({ linux: view }, new Map(), [], [], {}, POLICY), empty());
});

test('an old-pin Lease row (no claimant_kind, kind null) is never starving', () => {
  const view = { waiters: [{ kind: 'lease', holder: 'old-agent', lock: 'adb', resource: 's26', lease_id: 'w-old', since: iso(T0) }] };
  assert.deepEqual(signals({ linux: view }, new Map(), [], [], {}, POLICY), empty());
});

test('an iOS deploy waiting on mac-ios is listed under host mac', () => {
  const view = { waiters: [{ kind: 'job', claimant_kind: null, holder: 'o/app#9', lock: 'mac-ios', resource: 'ipad-1', repo: 'o/app', run: '9', since: iso(T0) }] };
  const { starving } = signals({ mac: view }, new Map(), [], [], {}, POLICY);
  assert.equal(starving.length, 1);
  assert.equal(starving[0].host, 'mac');
  assert.equal(starving[0].lock, 'mac-ios');
  assert.equal(starving[0].starving_at, iso(T0 + 15 * MIN));
});

test('a Pool request row carries its pool and request', () => {
  const view = { waiters: [{ kind: 'job', claimant_kind: null, holder: 'o/app#7', lock: 'adb', resource: 's26', repo: 'o/app', run: '7', pool: 'phone', request: 'req-1', since: iso(T0) }] };
  const { starving } = signals({ linux: view }, new Map(), [], [], {}, POLICY);
  assert.equal(starving.length, 1);
  assert.equal(starving[0].pool, 'phone');
  assert.equal(starving[0].request, 'req-1');
});

test('a dead ticket (stale: true) never starves', () => {
  const view = { waiters: [{ kind: 'job', claimant_kind: null, lock: 'adb', resource: 's26', repo: 'o/app', run: '7', since: iso(T0), stale: true }] };
  assert.deepEqual(signals({ linux: view }, new Map(), [], [], {}, POLICY), empty());
});

test('a waiter row whose since is null or junk is not listed', () => {
  const view = {
    waiters: [
      { kind: 'job', claimant_kind: null, lock: 'adb', repo: 'o/app', run: '7', since: null },
      { kind: 'job', claimant_kind: null, lock: 'adb', repo: 'o/app', run: '8', since: 'not a time' },
    ],
  };
  assert.deepEqual(signals({ linux: view }, new Map(), [], [], {}, POLICY), empty());
});

test('an offline phone read by the probe is away: flag_at = since + 30 min, view_at = checked_at', () => {
  const registry = { resources: [{ id: 's26', host: 'linux', seeded: true, retired_at: null }] };
  const readings = new Map([['s26', { state: 'offline', source: 'probe', checked_at: iso(T0 + 5 * MIN), since: iso(T0) }]]);
  const { away } = signals({}, readings, registry, [], {}, POLICY);
  assert.deepEqual(away, [
    { host: 'linux', resource: 's26', state: 'offline', since: iso(T0), flag_at: iso(T0 + 30 * MIN), view_at: iso(T0 + 5 * MIN) },
  ]);
});

test('a host-derived offline reading (source: host) is never away', () => {
  const registry = { resources: [{ id: 's26', host: 'linux', seeded: true, retired_at: null }] };
  const readings = new Map([['s26', { state: 'offline', source: 'host', checked_at: iso(T0), since: iso(T0) }]]);
  assert.deepEqual(signals({}, readings, registry, [], {}, POLICY), empty());
});

test('an absent runtime phone (seeded: false) is away and retire, suggest_at = since + 14 days', () => {
  const registry = { resources: [{ id: 'qa-1', host: 'linux', seeded: false, retired_at: null }] };
  const readings = new Map([['qa-1', { state: 'absent', source: 'track', checked_at: iso(T0 + MIN), since: iso(T0) }]]);
  const { away, retire } = signals({}, readings, registry, [], {}, POLICY);
  assert.deepEqual(away, [
    { host: 'linux', resource: 'qa-1', state: 'absent', since: iso(T0), flag_at: iso(T0 + 30 * MIN), view_at: iso(T0 + MIN) },
  ]);
  assert.deepEqual(retire, [
    { host: 'linux', resource: 'qa-1', absent_since: iso(T0), suggest_at: iso(T0 + 14 * DAY), view_at: iso(T0 + MIN) },
  ]);
});

test('an absent seeded phone is away only, never retire', () => {
  const registry = { resources: [{ id: 's26', host: 'linux', seeded: true, retired_at: null }] };
  const readings = new Map([['s26', { state: 'absent', source: 'probe', checked_at: iso(T0), since: iso(T0) }]]);
  const { away, retire } = signals({}, readings, registry, [], {}, POLICY);
  assert.equal(away.length, 1);
  assert.deepEqual(retire, []);
});

test('a retired record with an absent reading is in neither list', () => {
  const registry = { resources: [{ id: 'gone', host: 'linux', seeded: false, retired_at: iso(T0 - DAY) }] };
  const readings = new Map([['gone', { state: 'absent', source: 'probe', checked_at: iso(T0), since: iso(T0) }]]);
  assert.deepEqual(signals({}, readings, registry, [], {}, POLICY), empty());
});

test('a seeded false record reading offline is away but never retire (retire needs absent)', () => {
  const registry = { resources: [{ id: 'qa-1', host: 'linux', seeded: false, retired_at: null }] };
  const readings = new Map([['qa-1', { state: 'offline', source: 'probe', checked_at: iso(T0), since: iso(T0) }]]);
  const { away, retire } = signals({}, readings, registry, [], {}, POLICY);
  assert.equal(away.length, 1);
  assert.deepEqual(retire, []);
});

test('a reading whose since is null or junk flags nothing', () => {
  const registry = { resources: [
    { id: 'a', host: 'linux', seeded: false, retired_at: null },
    { id: 'b', host: 'linux', seeded: false, retired_at: null },
  ] };
  const readings = new Map([
    ['a', { state: 'absent', source: 'probe', checked_at: iso(T0), since: null }],
    ['b', { state: 'offline', source: 'probe', checked_at: iso(T0), since: 'junk' }],
  ]);
  assert.deepEqual(signals({}, readings, registry, [], {}, POLICY), empty());
});

test('pending entries pass through in the fold\'s order, holds copied', () => {
  const holds = [{ role: 'holder', kind: 'agent', holder: 'agent-a' }];
  const entries = [
    { host: 'linux', event_id: 'm1/2026-11/9', at: iso(T0), lock: 'adb', resource: 's26', repo: 'o/app', run: '101', job: null, holds, holds_more: 0, blocked_by: null },
    { host: 'linux', event_id: 'm1/2026-11/1', at: iso(T0 - MIN), lock: 'adb', resource: null, repo: 'o/app', run: '100', job: 'android', holds: null, holds_more: 3, blocked_by: 'agent-a (the QA lease)' },
  ];
  const { pending } = signals({}, new Map(), [], entries, {}, POLICY);
  assert.deepEqual(pending.map(entry => entry.event_id), ['m1/2026-11/9', 'm1/2026-11/1'], 'the fold\'s order, never re-sorted');
  assert.deepEqual(pending, entries.map(entry => ({ ...entry })));
  assert.notEqual(pending[0].holds, holds, 'the holds array is copied');
  assert.notEqual(pending[0].holds[0], holds[0], 'a served hold is not the fold\'s own object');
});

test('a missing holds_more serves 0, as the fold writes it', () => {
  const entries = [{ host: 'linux', event_id: 'm1/2026-11/0', at: iso(T0), lock: 'adb', resource: 's26', repo: 'o/app', run: '100', job: null, holds: null, blocked_by: null }];
  const { pending } = signals({}, new Map(), [], entries, {}, POLICY);
  assert.equal(pending[0].holds_more, 0);
});

test('opensPending and closesPending live here with their rules unchanged', () => {
  const opener = { event: 'timeout', reason: 'delivery-pending', lock: 'adb', claimant: { kind: 'deploy', repo: 'o/app', run: '100' } };
  assert.equal(opensPending(opener), true);
  assert.equal(opensPending({ ...opener, reason: 'ios-lane-contention', lock: 'mac-ios' }), false);
  assert.equal(opensPending({ ...opener, claimant: { kind: 'deploy', repo: 'o/app', run: 'abc' } }), false);
  const entry = { lock: 'adb', repo: 'o/app', run: '100' };
  assert.equal(closesPending(entry, { event: 'delivered', lock: 'adb', delivery: { repo: 'o/app', run: '100' } }), true);
  assert.equal(closesPending(entry, { event: 'delivered', lock: 'adb', delivery: { repo: 'o/app', run: '99' } }), false);
  assert.equal(closesPending(entry, { event: 'refused', lock: 'adb', delivery: { repo: 'o/app', run: '7' } }), true);
  assert.equal(closesPending(entry, { event: 'acquire', lock: 'adb', claimant: { kind: 'hub-job', repo: 'o/app' } }), false);
});

test('pendingOpen: false when any event closes the entry (a same-repo refused), true when none does (a hub-job acquire)', () => {
  const entry = { lock: 'adb', repo: 'o/app', run: '100' };
  assert.equal(pendingOpen(entry, [{ event: 'refused', lock: 'adb', delivery: { repo: 'o/app', run: '77', version: '9.9.9' } }]), false);
  assert.equal(pendingOpen(entry, [{ event: 'acquire', lock: 'adb', claimant: { kind: 'hub-job', repo: 'o/app', run: null } }]), true);
  assert.equal(pendingOpen(entry, []), true);
});

test('a policy without the signals block throws a TypeError', () => {
  assert.throws(() => signals({}, new Map(), [], [], {}, {}), TypeError);
  assert.throws(() => signals(null, null, null, null, null, { signals: null }), TypeError);
  assert.throws(() => starvingAt(iso(T0), {}), TypeError);
});

// The pinned fixture: every list, each threshold time and each gate in one answer. The Mac is quiet — its view is stale
// only in time (`stale.mac` is `{since, unreachable: null}`, omitting nothing) — so its deploy waiter is starving and its
// absent runtime iPad is away and retire-suggested; the linux hub-job waiter, the seeded s26 (away but never retire) and
// the retired record are each gated out of exactly the lists their rule excludes them from.
function fixture() {
  return {
    views: {
      linux: {
        waiters: [
          { kind: 'job', claimant_kind: null, holder: 'o/app#7', lock: 'adb', resource: 's26', repo: 'o/app', run: '7', since: iso(T0) },
          { kind: 'hub-job', claimant_kind: null, holder: 'catch-up', lock: 'adb', resource: 's26', since: iso(T0) },
        ],
      },
      mac: {
        waiters: [
          { kind: 'job', claimant_kind: null, holder: 'o/app#9', lock: 'mac-ios', resource: 'ipad-1', repo: 'o/app', run: '9', since: iso(T0 + MIN) },
        ],
      },
    },
    readings: new Map([
      ['s26', { state: 'offline', source: 'probe', checked_at: iso(T0 + 2 * MIN), since: iso(T0) }],
      ['s24', { state: 'absent', source: 'probe', checked_at: iso(T0 + 2 * MIN), since: iso(T0 - 20 * DAY) }],
      ['ipad-1', { state: 'absent', source: 'track', checked_at: iso(T0 + 3 * MIN), since: iso(T0 - 20 * DAY) }],
      ['gone', { state: 'absent', source: 'probe', checked_at: iso(T0 + MIN), since: iso(T0 - 30 * DAY) }],
    ]),
    registry: {
      resources: [
        { id: 's26', host: 'linux', seeded: true, retired_at: null, seed_missing: false },
        { id: 's24', host: 'linux', seeded: false, retired_at: null, seed_missing: false },
        { id: 'ipad-1', host: 'mac', seeded: false, retired_at: null, seed_missing: false },
        { id: 'gone', host: 'linux', seeded: false, retired_at: iso(T0 - DAY), seed_missing: false },
      ],
    },
    pending: [
      { host: 'linux', event_id: 'm1/2026-11/0', at: iso(T0 - MIN), lock: 'adb', resource: 's26', repo: 'o/app', run: '100', job: 'android', holds: [{ role: 'holder', holder: 'agent-a' }], holds_more: 2, blocked_by: 'agent-a (the QA lease)' },
    ],
    stale: { mac: { since: iso(T0 - 10 * MIN), unreachable: null } },
  };
}

test('the fixture pins every list, each threshold time and each gate (the quiet Mac with a stale.mac key omitting nothing)', () => {
  const { views, readings, registry, pending, stale } = fixture();
  assert.deepEqual(signals(views, readings, registry, pending, stale, POLICY), {
    starving: [
      {
        host: 'linux', resource: 's26', pool: null, lock: 'adb', lease_id: null, request: null,
        claimant: { kind: 'deploy', holder: 'o/app#7', repo: 'o/app', run: '7' },
        since: iso(T0), starving_at: iso(T0 + 15 * MIN),
      },
      {
        host: 'mac', resource: 'ipad-1', pool: null, lock: 'mac-ios', lease_id: null, request: null,
        claimant: { kind: 'deploy', holder: 'o/app#9', repo: 'o/app', run: '9' },
        since: iso(T0 + MIN), starving_at: iso(T0 + 16 * MIN),
      },
    ],
    pending: [
      {
        host: 'linux', event_id: 'm1/2026-11/0', at: iso(T0 - MIN), lock: 'adb', resource: 's26',
        repo: 'o/app', run: '100', job: 'android', holds: [{ role: 'holder', holder: 'agent-a' }], holds_more: 2,
        blocked_by: 'agent-a (the QA lease)',
      },
    ],
    away: [
      { host: 'linux', resource: 's26', state: 'offline', since: iso(T0), flag_at: iso(T0 + 30 * MIN), view_at: iso(T0 + 2 * MIN) },
      { host: 'linux', resource: 's24', state: 'absent', since: iso(T0 - 20 * DAY), flag_at: iso(T0 - 20 * DAY + 30 * MIN), view_at: iso(T0 + 2 * MIN) },
      { host: 'mac', resource: 'ipad-1', state: 'absent', since: iso(T0 - 20 * DAY), flag_at: iso(T0 - 20 * DAY + 30 * MIN), view_at: iso(T0 + 3 * MIN) },
    ],
    retire: [
      { host: 'linux', resource: 's24', absent_since: iso(T0 - 20 * DAY), suggest_at: iso(T0 - 6 * DAY), view_at: iso(T0 + 2 * MIN) },
      { host: 'mac', resource: 'ipad-1', absent_since: iso(T0 - 20 * DAY), suggest_at: iso(T0 - 6 * DAY), view_at: iso(T0 + 3 * MIN) },
    ],
  });
});

test('a host marked unreachable keeps its starving waiters but is omitted from away and retire', () => {
  const { views, readings, registry } = fixture();
  const stale = { mac: { since: iso(T0 - 10 * MIN), unreachable: { since: iso(T0 - 10 * MIN), reason: 'ssh: connect failed' } } };
  const result = signals(views, readings, registry, [], stale, POLICY);
  assert.deepEqual(result.starving.map(entry => entry.host), ['linux', 'mac'], 'waiters are never host-gated');
  assert.deepEqual(result.away.map(entry => entry.resource), ['s26', 's24'], 'no reading of the Mac\'s Resources is judged');
  assert.deepEqual(result.retire.map(entry => entry.resource), ['s24']);
});

test('null views, pending and stale read as empty; readings may be a plain object and registry a bare array', () => {
  const readings = { s26: { state: 'offline', source: 'probe', checked_at: iso(T0), since: iso(T0) } };
  const result = signals(null, readings, [{ id: 's26', host: 'linux', seeded: true, retired_at: null }], null, null, POLICY);
  assert.deepEqual(result.starving, []);
  assert.deepEqual(result.pending, []);
  assert.equal(result.away.length, 1);
  assert.equal(result.away[0].resource, 's26');
});

test('a non-array waiters or registry.resources is read as empty, never throws', () => {
  const views = { linux: { waiters: {} }, mac: { waiters: null } };
  assert.deepEqual(signals(views, new Map(), { resources: {} }, [], {}, POLICY), empty());
  assert.deepEqual(signals(views, new Map(), { resources: null }, [], {}, POLICY), empty());
});

test('signals is pure: frozen inputs are unchanged, two calls are deep-equal, and Date.now is never read', () => {
  const { views, readings, registry, pending, stale } = fixture();
  const before = JSON.stringify({ views, readings: [...readings], registry, pending, stale });
  const deepFreeze = value => {
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) deepFreeze(child);
      Object.freeze(value);
    }
    return value;
  };
  deepFreeze(views);
  deepFreeze(registry);
  deepFreeze(pending);
  deepFreeze(stale);
  for (const reading of readings.values()) deepFreeze(reading);
  const policy = deepFreeze(structuredClone(POLICY));
  const realNow = Date.now;
  Date.now = () => { throw new Error('signals must never read a clock'); };
  try {
    const first = signals(views, readings, registry, pending, stale, policy);
    const second = signals(views, readings, registry, pending, stale, policy);
    assert.deepEqual(second, first, 'the same inputs give the same answer');
  } finally { Date.now = realNow; }
  assert.equal(JSON.stringify({ views, readings: [...readings], registry, pending, stale }), before, 'inputs unchanged');
});
