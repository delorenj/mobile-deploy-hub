// Stories 12.3 and 12.4 (AD-51, AD-53, AD-54): the capacity estimator, hand-traced. Every row of the spec's I/O matrices, determinism,
// `lo <= hi` over a deterministic sweep, the generator's yields, the measured figures, fidelity, the modelled number and its null
// conditions, closed-form Erlang vectors, a seeded M/M/c property test, a CPU-time fixture and the source scan. Hermetic: no clock, no I/O.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { strip } from '../ci/lib/source-scan.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { CAPACITY_FLAGS, MODEL_NOTES, REPLAY_NOTES, SCENARIOS, erlangB, erlangC, estimate, estimation, replay } from './capacity.mjs';

hermetic();

const MIN = 60_000;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 1);
const policy = { queue: { eta_low_data_min_holds: 20 }, capacity: { warmup_h: 24, fidelity_band: [0.5, 2], model_max_pinned_share: 0.2, abandon_flag_share: 0.1, contention_revisit_count: 2, contention_revisit_days: 14 } };
const window1 = { from: T0, to: T0 + DAY };
const window3 = { from: T0, to: T0 + 3 * DAY };
let serial = 0;

// A demand record: `at` is minutes from T0; `patience` and `hold` are minutes; `start` (minutes from T0) makes it served.
const demand = (cls, at, { member = null, patience = 30, hold = null, start = null, outcome = null, host = 'linux', key = null } = {}) => ({
  host,
  key: key ?? `2026-11:${String(serial++).padStart(6, '0')}`,
  class: cls,
  member,
  arrival_ms: T0 + at * MIN,
  deadline_ms: T0 + (at + patience) * MIN,
  start_ms: start === null ? null : T0 + start * MIN,
  end_ms: start === null || hold === null ? null : T0 + (start + hold) * MIN,
  outcome: outcome ?? (start !== null ? 'acquire' : 'timeout'),
  hold_ms: hold === null ? null : hold * MIN,
});
const block = (member, from, to, outcome = 'hub-job') => ({
  host: 'linux', key: `2026-11:b${String(serial++).padStart(5, '0')}`, class: 'fixed', member, arrival_ms: T0 + from * MIN, deadline_ms: T0 + from * MIN,
  start_ms: T0 + from * MIN, end_ms: T0 + to * MIN, outcome, hold_ms: (to - from) * MIN,
});
const flex = (at, hold, options = {}) => demand('flexible', at, { hold, start: at, ...options });
const ask = (trace, { members = ['a'], window = window1, ...rest } = {}) => estimate(trace, { target: { kind: 'pool', id: 'p' }, members, window, policy, ...rest });
const run = (trace, scenario, { members = ['a'], window = window1, extra = false } = {}) => replay(trace, { members, window, policy, scenario, extra });

test('ties: linux walks before mac and takes the first member', () => {
  const mac = demand('flexible', 10, { host: 'mac', key: '2026-11:000001', hold: 60, start: 10, patience: 600 });
  const linux = demand('flexible', 10, { host: 'linux', key: '2026-11:000009', hold: 60, start: 10, patience: 600 });
  const third = demand('flexible', 10, { host: 'other', key: '2026-11:000000', hold: 60, start: 10, patience: 600 });
  const out = run([mac, linux, third], 'mid', { members: ['a', 'b'] });
  // linux takes a, mac takes b, the third waits an hour on a.
  assert.equal(out.total_wait_ms, 60 * MIN);
  assert.equal(out.arrivals, 3);
  const keyed = run([demand('flexible', 10, { key: '2026-11:000002', hold: 60, start: 10, patience: 600 }), demand('flexible', 10, { key: '2026-11:000010', hold: 60, start: 10, patience: 600 })], 'mid', { members: ['a', 'b'] });
  assert.equal(keyed.total_wait_ms, 0);
});

test('ties are observable: the linux arrival walks first and takes member 1 even when the mac key sorts first', () => {
  // One member: linux holds 60, mac holds 10. Linux first means mac waits 60; mac first would mean linux waits 10.
  const mac = demand('flexible', 10, { host: 'mac', key: '2026-11:000001', hold: 10, start: 10, patience: 600 });
  const linux = demand('flexible', 10, { host: 'linux', key: '2026-11:000009', hold: 60, start: 10, patience: 600 });
  assert.equal(run([mac, linux], 'mid').total_wait_ms, 60 * MIN);
  // Two free members: linux (walked first) takes `a`, so a later pinned request on `a` waits out linux's hour; mac's 10 minutes sit on `b`.
  const pinned = demand('pinned', 20, { member: 'a', hold: 5, start: 20, patience: 600 });
  assert.equal(run([mac, linux, pinned], 'mid', { members: ['a', 'b'] }).total_wait_ms, 50 * MIN);
  // Same host and ms: the lower key (month, then offset) walks first.
  const early = demand('flexible', 10, { key: '2026-10:000500', hold: 60, start: 10, patience: 600 });
  const late = demand('flexible', 10, { key: '2026-11:000001', hold: 10, start: 10, patience: 600 });
  assert.equal(run([late, early], 'mid').total_wait_ms, 60 * MIN);
});

test('a pinned hold is pushed past the fixed block on its member', () => {
  const trace = [block('a', 5, 65), demand('pinned', 0, { member: 'a', hold: 30, start: 0, patience: 600 })];
  const out = run(trace, 'mid');
  assert.equal(out.wait_mean_ms, 65 * MIN);
  assert.equal(out.abandoned, 0);
});

test('a block that ended before the hold would start does not push it', () => {
  const trace = [block('a', 0, 10), demand('pinned', 20, { member: 'a', hold: 30, start: 20, patience: 600 })];
  assert.equal(run(trace, 'mid').total_wait_ms, 0);
});

test('grace blocks count in mid and pessimistic only', () => {
  const trace = [block('a', 5, 65, 'grace'), demand('pinned', 0, { member: 'a', hold: 30, start: 0, patience: 600 })];
  assert.equal(run(trace, 'optimistic').total_wait_ms, 0);
  assert.equal(run(trace, 'mid').total_wait_ms, 65 * MIN);
  assert.equal(run(trace, 'pessimistic').total_wait_ms, 65 * MIN);
});

test('an imputed hold takes the scenario quantile of the served holds of its class', () => {
  const served = [10, 20, 30, 40].map((hold, i) => flex(1000 + i * 100, hold, { patience: 5 }));
  // Both unserved requests impute: the first books the quantile, so the second waits it out less its one minute of arrival.
  const trace = [demand('flexible', 0, { patience: 600 }), demand('flexible', 1, { patience: 600 }), ...served];
  for (const [name, hold] of [['optimistic', 17.5], ['mid', 25], ['pessimistic', 32.5]]) {
    const details = run(trace, name, { window: window3 });
    assert.equal(details.arrivals, 6);
    assert.equal(details.total_wait_ms, (hold - 1) * MIN, name);
  }
});

test('with no served hold in a class the other class imputes, and with none at all the hold is 0', () => {
  const pinned = demand('pinned', 0, { member: 'a', hold: 20, start: 0, patience: 600 });
  const lost = demand('flexible', 20, { patience: 600 });
  const next = demand('flexible', 21, { patience: 600 });
  // the lost one books the pinned class's 20 minutes (p50), so the next waits 19 minutes.
  assert.equal(run([pinned, lost, next], 'mid').total_wait_ms, 19 * MIN);
  assert.equal(run([lost, next], 'mid').total_wait_ms, 0);
});

test('abandonment: leave books nothing and waits the patience, wait is served later and still abandoned', () => {
  const trace = [demand('pinned', 0, { member: 'a', hold: 60, start: 0, patience: 600 }), demand('pinned', 10, { member: 'a', hold: 10, start: 70, patience: 5 }), demand('pinned', 11, { member: 'a', hold: 10, start: 80, patience: 600 })];
  const leave = run(trace, 'optimistic');
  // the second leaves at minute 15 (waits 5), books nothing, so the third starts at minute 60 and waits 49.
  assert.equal(leave.abandoned, 1);
  assert.equal(leave.total_wait_ms, (5 + 49) * MIN);
  const wait = run(trace, 'pessimistic');
  // the second starts at 60 (waits 50) and books 10, so the third starts at 70 and waits 59.
  assert.equal(wait.abandoned, 1);
  assert.equal(wait.total_wait_ms, (50 + 59) * MIN);
  assert.equal(wait.abandoned_share, 0.3333);
});

test('an orphan pinned request takes whichever real member frees first, never the hypothetical one', () => {
  const longA = demand('pinned', 0, { member: 'a', hold: 100, start: 0, patience: 600 });
  const longB = demand('pinned', 0, { member: 'b', hold: 200, start: 0, patience: 600 });
  const orphans = [null, 'unknown'];
  for (const member of orphans) {
    const orphan = demand('pinned', 10, { member, hold: 10, start: 10, patience: 600 });
    const options = { members: ['a', 'b'] };
    // a frees at 100, b is free: the orphan takes b and waits 0.
    assert.equal(run([longA, orphan], 'mid', options).total_wait_ms, 0, String(member));
    // b is busier than a: the orphan takes a (frees at 100) and waits 90.
    assert.equal(run([longA, longB, orphan], 'mid', options).total_wait_ms, 90 * MIN, String(member));
    // both real members busy: the extra member is never used, so the wait does not drop to 0.
    assert.equal(run([longA, longB, orphan], 'mid', { ...options, extra: true }).total_wait_ms, 90 * MIN, String(member));
  }
});

test('a start that never comes is treated as the window end', () => {
  const trace = [demand('pinned', 60, { member: 'gone', patience: 100000 })];
  const out = run(trace, 'mid', { members: [] });
  assert.equal(out.total_wait_ms, 24 * HOUR - 60 * MIN);
  assert.equal(run(trace, 'mid', { members: ['a'] }).total_wait_ms, 0, 'a missing member takes the real one');
});

test('waits are capped at the window end', () => {
  const trace = [demand('pinned', 23 * 60, { member: 'a', hold: 600, start: 23 * 60, patience: 100000 }), demand('pinned', 23 * 60 + 30, { member: 'a', patience: 100000 })];
  assert.equal(run(trace, 'pessimistic').total_wait_ms, 30 * MIN);
});

test('the warm-up books before the window and is not counted', () => {
  const trace = [demand('pinned', -30, { member: 'a', hold: 60, start: -30, patience: 100 }), demand('pinned', 0, { member: 'a', hold: 10, start: 30, patience: 100 })];
  const out = run(trace, 'mid');
  assert.equal(out.arrivals, 1);
  assert.equal(out.total_wait_ms, 30 * MIN);
  const cold = replay(trace, { members: ['a'], window: window1, policy: { capacity: { warmup_h: 0, fidelity_band: [0.5, 2] } }, scenario: 'mid' });
  assert.equal(cold.total_wait_ms, 0);
});

test('paired savings: 2 overlapping flexible arrivals on a 1-member Pool', () => {
  const trace = [flex(0, 60, { patience: 600 }), flex(10, 60, { patience: 600, start: 60 })];
  const answer = ask(trace, { window: { from: T0, to: T0 + 7 * DAY } });
  assert.equal(answer.replay.c_plus_1.wait_mean_ms.hi, 0);
  assert.equal(answer.replay.c.wait_mean_ms.lo, 25 * MIN);
  // Congestion sits on day 1, so the trace that leaves out any other day (6/7 of a week) saves the most; leaving out day 1 saves 0.
  const expected = (50 * MIN) / HOUR / (6 / 7);
  assert.equal(answer.savings_hours_per_week.hi, Math.round(expected * 1e4) / 1e4);
  assert.equal(answer.savings_hours_per_week.lo, 0);
  const full = run(trace, 'mid', { window: { from: T0, to: T0 + 7 * DAY } });
  const fullPlus = run(trace, 'mid', { window: { from: T0, to: T0 + 7 * DAY }, extra: true });
  assert.equal(full.total_wait_ms - fullPlus.total_wait_ms, 50 * MIN);
  assert.equal(answer.flags.includes('no-flexible-demand'), false);
});

test('a single Resource is all pinned: savings 0 and no-flexible-demand', () => {
  const trace = [demand('pinned', 0, { member: 'a', hold: 60, start: 0, patience: 600 }), demand('pinned', 10, { member: 'a', hold: 60, start: 60, patience: 600 })];
  const answer = ask(trace);
  assert.deepEqual(answer.savings_hours_per_week, { lo: 0, hi: 0 });
  assert.deepEqual(answer.flags, ['low-data', 'no-flexible-demand']);
  assert.equal(Object.is(answer.savings_hours_per_week.lo, -0), false);
});

test('a leave-one-day-out trace lowers the range when all congestion is on day 2', () => {
  const trace = [];
  for (let i = 0; i < 8; i += 1) trace.push(flex(DAY / MIN + i * 5, 120, { patience: 6000 }));
  trace.push(flex(10, 5, { patience: 100 }), flex(2 * DAY / MIN + 10, 5, { patience: 100 }));
  const answer = ask(trace, { window: window3 });
  assert.equal(answer.method.traces, 4);
  const full = run(trace, 'optimistic', { window: window3 });
  assert.ok(answer.replay.c.wait_mean_ms.lo < full.wait_mean_ms, `${answer.replay.c.wait_mean_ms.lo} < ${full.wait_mean_ms}`);
  assert.equal(answer.replay.c.wait_mean_ms.lo, 0, 'without day 2 nobody waits');
});

test('a window shorter than 2 days has only the full trace; the last day may be shorter', () => {
  assert.equal(ask([flex(0, 5)]).method.traces, 1);
  assert.equal(ask([flex(0, 5)], { window: { from: T0, to: T0 + 2.5 * DAY } }).method.traces, 4);
  assert.equal(ask([flex(0, 5)], { window: { from: T0, to: T0 + 1.5 * DAY } }).method.traces, 1);
  assert.equal(ask([flex(0, 5)]).method.scenarios, 3);
});

test('a bad window or a missing policy key throws a TypeError', () => {
  const bad = window => () => estimate([], { target: null, members: ['a'], window, policy });
  assert.throws(bad({ from: T0, to: T0 }), TypeError);
  assert.throws(bad({ from: T0 + 1, to: T0 }), TypeError);
  assert.throws(bad({ from: NaN, to: T0 }), TypeError);
  assert.throws(bad({ from: 'nope', to: T0 }), TypeError);
  assert.throws(bad(undefined), TypeError);
  assert.throws(() => estimate([], { target: null, members: ['a'], window: window1, policy: {} }), TypeError);
  assert.throws(() => estimate([], { target: null, members: ['a'], window: window1, policy: { capacity: { fidelity_band: [0.5, 2] } } }), TypeError);
  assert.throws(() => estimate([], { target: null, members: ['a'], window: window1, policy: { capacity: { warmup_h: 24 } } }), TypeError);
  assert.throws(() => estimation([], { target: null, members: ['a'], window: { from: 1, to: 1 }, policy }), TypeError, 'checked at the call');
  assert.throws(() => run([], 'nonsense'), TypeError);
  assert.throws(() => run([], { quantile: 1.5, grace: true, abandon: 'leave' }), TypeError);
  assert.throws(() => run([], { quantile: -0.1, grace: true, abandon: 'leave' }), TypeError);
});

test('window bounds accept ISO strings', () => {
  const iso = ask([flex(0, 5)], { window: { from: new Date(T0).toISOString(), to: new Date(T0 + DAY).toISOString() } });
  assert.deepEqual(iso.window, window1);
});

const sweep = seed => {
  let state = seed;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
  const trace = [];
  const members = ['a', 'b'];
  for (let i = 0; i < 120; i += 1) {
    const at = Math.floor(next() * 3 * 24 * 60) - 300;
    const roll = next();
    const patience = 1 + Math.floor(next() * 90);
    const hold = 1 + Math.floor(next() * 120);
    if (roll < 0.3) trace.push(demand('pinned', at, { member: members[Math.floor(next() * 2)], patience, hold, start: at + Math.floor(next() * 30), key: `k${i}` }));
    else if (roll < 0.8) trace.push(demand('flexible', at, { patience, hold: next() < 0.7 ? hold : null, start: next() < 0.7 ? at : null, key: `k${i}`, outcome: ['acquire', 'timeout', 'cancel', 'censored', 'prune'][Math.floor(next() * 5)] }));
    else trace.push(block(members[Math.floor(next() * 2)], at, at + 1 + Math.floor(next() * 200), next() < 0.5 ? 'grace' : 'hub-job'));
  }
  return { trace, members };
};

test('lo <= hi for every range over a deterministic sweep', () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    const { trace, members } = sweep(seed);
    const answer = estimate(trace, { target: { id: 'p' }, members, window: window3, policy });
    for (const side of [answer.replay.c, answer.replay.c_plus_1]) {
      for (const [name, figure] of Object.entries(side)) if (name !== 'transient' && figure !== null) assert.ok(figure.lo <= figure.hi, `seed ${seed}: ${JSON.stringify(figure)}`);
    }
    assert.ok(answer.savings_hours_per_week.lo <= answer.savings_hours_per_week.hi, `seed ${seed}`);
    assert.deepEqual(answer.flags.filter(flag => !CAPACITY_FLAGS.includes(flag)), []);
  }
});

test('same input, same answer, and the input is untouched', () => {
  const { trace, members } = sweep(7);
  const options = { target: { kind: 'pool', id: 'p' }, members, window: window3, policy, notes: ['n'] };
  const before = structuredClone({ trace, options });
  const first = estimate(trace, options);
  const second = estimate(structuredClone(trace), structuredClone(options));
  assert.deepEqual(first, second);
  assert.deepEqual({ trace, options }, before);
  assert.deepEqual(first.method.notes.slice(0, 1), ['n']);
  assert.deepEqual(first.method.notes, ['n', ...REPLAY_NOTES, ...MODEL_NOTES]);
  assert.equal(first.method.notes.length, 3 + MODEL_NOTES.length);
  assert.notEqual(first.members, members);
});

test('estimation yields once per trace and drains to estimate', () => {
  const { trace, members } = sweep(3);
  const options = { target: { id: 'p' }, members, window: window3, policy };
  const steps = estimation(trace, options);
  const yielded = [];
  let step = steps.next();
  while (!step.done) { yielded.push(step.value); step = steps.next(); }
  assert.deepEqual(yielded, [1, 2, 3, 4]);
  assert.deepEqual(step.value, estimate(trace, options));
  assert.equal(step.value.method.traces, yielded.length);
});

test('measured figures come from logged outcomes', () => {
  const trace = [
    demand('pinned', 0, { member: 'a', hold: 60, start: 10, patience: 600 }), // waits 10, holds 60 (10..70)
    demand('flexible', 30, { member: 'a', hold: 30, start: 60, patience: 600 }), // waits 30, holds 30 (60..90, overlaps the first)
    demand('flexible', 100, { patience: 20 }), // timeout: waits 20
    demand('flexible', 200, { patience: 20, outcome: 'cancel' }), // left out of waits
    demand('flexible', 300, { patience: 20, outcome: 'prune' }), // left out of waits
    demand('flexible', 23 * 60 + 50, { patience: 60, outcome: 'censored' }), // capped at the window end: 10
    block('b', 0, 120),
  ];
  const { measured } = ask(trace, { members: ['a', 'b'], window: window1 });
  assert.equal(measured.arrivals_per_week, 42);
  assert.equal(measured.hold_mean_ms, 45 * MIN);
  assert.equal(measured.hold_var_ms2, 450 * MIN * MIN);
  assert.equal(measured.wait_mean_ms, Math.round(((10 + 30 + 20 + 10) / 4) * MIN));
  assert.equal(measured.wait_p95_ms, Math.round(28.5 * MIN)); // waits 10, 10, 20, 30: p95 at 2.85 = 20 + 0.85 * 10
  // member a is busy 10..90 (80 min), member b 0..120 (120 min): mean 100 / 1440.
  assert.equal(measured.utilisation, Math.round((100 / 1440) * 1e4) / 1e4);
  assert.equal(measured.abandoned_share, Math.round((1 / 6) * 1e4) / 1e4);
});

test('measured variance is null under 2 served holds, utilisation null at c = 0', () => {
  const { measured } = ask([flex(0, 10)], { members: [] });
  assert.equal(measured.hold_var_ms2, null);
  assert.equal(measured.hold_mean_ms, 10 * MIN);
  assert.equal(measured.utilisation, null);
  const none = ask([]);
  assert.equal(none.measured.hold_mean_ms, null);
  assert.equal(none.measured.wait_mean_ms, null);
  assert.equal(none.measured.abandoned_share, null);
  assert.equal(none.replay.c.wait_mean_ms, null);
  assert.equal(none.fidelity, null);
});

test('fidelity is null with no flag on a zero measured wait', () => {
  const answer = ask([flex(0, 10), flex(30, 10)]);
  assert.equal(answer.measured.wait_mean_ms, 0);
  assert.equal(answer.fidelity, null);
  assert.equal(answer.flags.includes('model-mismatch'), false);
});

test('fidelity outside the band raises model-mismatch; inside it does not', () => {
  // Reality: both served instantly on 2 devices (measured wait 0 is excluded), so use waits that the 1-member replay inflates.
  const mismatch = ask([flex(0, 60, { patience: 600 }), flex(10, 60, { patience: 600, start: 10 })]);
  // measured waits 0 and 0 -> null; make the second really wait 5 while replay on one member waits 50.
  assert.equal(mismatch.fidelity, null);
  const trace = [flex(0, 60, { patience: 600 }), flex(10, 60, { patience: 600, start: 15 })];
  const out = ask(trace);
  assert.equal(out.measured.wait_mean_ms, 2.5 * MIN);
  assert.equal(out.fidelity, 10);
  assert.deepEqual(out.flags, ['low-data', 'model-mismatch']);
  const fair = ask([flex(0, 60, { patience: 600 }), flex(10, 60, { patience: 600, start: 60 })]);
  assert.equal(fair.fidelity, 1);
  assert.deepEqual(fair.flags, ['low-data']);
});

test('flags come out in CAPACITY_FLAGS order', () => {
  const trace = [demand('pinned', 0, { member: 'a', hold: 10, start: 40, patience: 600 })];
  const answer = ask(trace);
  assert.deepEqual(answer.flags, ['low-data', 'no-flexible-demand', 'model-mismatch']);
  assert.deepEqual(answer.flags, CAPACITY_FLAGS.filter(flag => answer.flags.includes(flag)));
  assert.equal(CAPACITY_FLAGS.length, 7);
  assert.equal(Object.isFrozen(CAPACITY_FLAGS), true);
  assert.equal(Object.isFrozen(SCENARIOS), true);
  assert.equal(Object.isFrozen(SCENARIOS.mid), true);
});

test('the output has the answer shape', () => {
  const answer = ask([flex(0, 10)]);
  assert.deepEqual(Object.keys(answer), ['target', 'members', 'c', 'window', 'sample', 'pinned_share', 'low_data', 'method', 'measured', 'replay', 'savings_hours_per_week', 'fidelity', 'flags', 'model', 'series', 'bucket_ms', 'starved', 'pending']);
  assert.equal(answer.c, 1);
  assert.deepEqual(Object.keys(answer.replay), ['c', 'c_plus_1']);
  assert.deepEqual(Object.keys(answer.replay.c), ['wait_mean_ms', 'wait_p95_ms', 'abandoned', 'transient']);
  assert.deepEqual(Object.keys(answer.replay.c.wait_mean_ms), ['lo', 'hi']);
  assert.equal(answer.replay.c.transient, false);
  assert.deepEqual(Object.keys(answer.method), ['name', 'warmup_h', 'traces', 'scenarios', 'notes']);
  assert.equal(answer.method.name, 'btr');
  assert.equal(answer.method.warmup_h, 24);
  assert.deepEqual(Object.keys(answer.sample), ['arrivals', 'holds', 'flexible', 'pinned', 'censored', 'excluded']);
  assert.equal(typeof answer.measured.utilisation, 'number');
});

test('source: pure, imports only the ETA percentile', () => {
  const source = strip(readFileSync(new URL('./capacity.mjs', import.meta.url), 'utf8'));
  const raw = readFileSync(new URL('./capacity.mjs', import.meta.url), 'utf8');
  assert.deepEqual([...raw.matchAll(/^import .* from '([^']+)';$/gm)].map(match => match[1]), ['../ci/lib/eta.mjs']);
  for (const word of [/Math\.random/, /Date\.now/, /new Date\(/, /setTimeout/, /setInterval/, /setImmediate/, /node:/, /capacity-fold/, /\brequire\b/, /process\./]) {
    assert.equal(word.test(source), false, String(word));
  }
});

test('smoke: 6 000 requests over 30 days on one target, under 200 ms of CPU', () => {
  let state = 1;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
  const members = ['a', 'b', 'c'];
  const trace = [];
  for (let i = 0; i < 6000; i += 1) {
    const at = Math.floor(next() * 30 * 24 * 60);
    const hold = 5 + Math.floor(next() * 60);
    const waits = Math.floor(next() * 20);
    if (next() < 0.25) trace.push(demand('pinned', at, { member: members[i % 3], hold, start: at + waits, patience: 30, key: `s${i}` }));
    else trace.push(demand('flexible', at, { hold, start: at + waits, patience: 30, key: `s${i}` }));
  }
  for (let i = 0; i < 40; i += 1) trace.push(block(members[i % 3], i * 17 * 60, i * 17 * 60 + 90));
  let best = Infinity;
  let answer;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = process.cpuUsage();
    answer = estimate(trace, { target: { id: 'p' }, members, window: { from: T0, to: T0 + 30 * DAY }, policy });
    const used = process.cpuUsage(before);
    best = Math.min(best, (used.user + used.system) / 1000);
  }
  console.log(`capacity smoke: 6000 requests, ${answer.method.traces} traces in ${best.toFixed(0)} ms of CPU (best of 3)`);
  assert.equal(answer.method.traces, 31);
  assert.ok(answer.savings_hours_per_week.lo <= answer.savings_hours_per_week.hi);
  assert.ok(best < 200, `${best} ms of CPU`);
});

// --- Story 12.4: the modelled number ---

test('Erlang closed forms: E = 1.2 on 2 members and E = 0.5 on 1', () => {
  assert.ok(Math.abs(erlangC(1.2, 2) - 0.45) < 1e-12);
  assert.ok(Math.abs((erlangC(1.2, 2) / (2 - 1.2)) - 0.5625) < 1e-12, 'Wq at factor 1 is 0.5625 h');
  assert.ok(Math.abs(erlangC(0.5, 1) - 0.5) < 1e-12);
  assert.ok(Math.abs(erlangC(0.5, 1) / (1 - 0.5) - 1) < 1e-12, 'Wq is h');
  assert.equal(erlangB(3, 0), 1);
  assert.ok(Math.abs(erlangB(1, 1) - 0.5) < 1e-12);
  assert.equal(erlangC(0, 1), 0);
});

test('Erlang C is null for an unstable queue or a bad count', () => {
  assert.equal(erlangC(2, 2), null);
  assert.equal(erlangC(3, 2), null);
  assert.equal(erlangC(1, 0), null);
  assert.equal(erlangC(-1, 2), null);
  assert.equal(erlangC(1, 1.5), null);
  assert.equal(erlangC(NaN, 2), null);
  assert.equal(erlangC(Infinity, 2), null);
  assert.equal(erlangB(-1, 2), null);
});

// A flexible trace: `n` served arrivals `gap` minutes apart, holds from the list (minutes), cycling.
const stream = (n, gap, holds, options = {}) => Array.from({ length: n }, (_, i) => flex(i * gap, holds[i % holds.length], options));
const flexOnly = (n, gap, holds, extra = {}) => ask(stream(n, gap, holds), extra);

test('low data: 19 served holds under a minimum of 20 gives no model and the flag', () => {
  const answer = flexOnly(19, 30, [10, 20]);
  assert.equal(answer.sample.holds, 19);
  assert.equal(answer.low_data, true);
  assert.equal(answer.model, null);
  assert.ok(answer.flags.includes('low-data'));
  const enough = flexOnly(20, 30, [10, 20]);
  assert.equal(enough.low_data, false);
  assert.notEqual(enough.model, null);
  assert.equal(enough.flags.includes('low-data'), false);
});

test('pinned share at the cap gives no model, under it does', () => {
  const flexible = stream(20, 30, [10, 20]);
  const pinned = n => Array.from({ length: n }, (_, i) => demand('pinned', 700 + i * 30, { member: 'a', hold: 5, start: 700 + i * 30 }));
  const capped = ask([...flexible, ...pinned(5)]);
  assert.equal(capped.sample.arrivals, 25);
  assert.equal(capped.pinned_share, 0.2);
  assert.equal(capped.model, null);
  assert.equal(capped.low_data, false);
  const under = ask([...flexible, ...pinned(4)]);
  assert.equal(under.pinned_share, 0.1667);
  assert.notEqual(under.model, null);
});

test('fewer than 3 flexible arrivals gives no model even with enough holds', () => {
  const pinned = Array.from({ length: 30 }, (_, i) => demand('pinned', i * 30, { member: 'a', hold: 5, start: i * 30 }));
  const answer = ask([...pinned, flex(1, 10), flex(2, 10)], { policy: { ...policy, capacity: { ...policy.capacity, model_max_pinned_share: 0.99 } } });
  assert.equal(answer.sample.flexible, 2);
  assert.equal(answer.low_data, false);
  assert.equal(answer.model, null);
});

test('a stable model carries every number, and the hand values of ca2 and cs2', () => {
  // 20 flexible arrivals over a day, alternating gaps of 30 and 90 minutes; holds alternate 10 and 30 minutes.
  const times = [];
  let at = 0;
  for (let i = 0; i < 20; i += 1) { times.push(at); at += i % 2 === 0 ? 30 : 90; }
  const trace = times.map((time, i) => flex(time, i % 2 === 0 ? 10 : 30, { patience: 600 }));
  const answer = ask(trace, { window: { from: T0, to: T0 + 3 * DAY } });
  const { model } = answer;
  assert.equal(model.name, 'erlang-c-allen-cunneen');
  assert.equal(model.stable, true);
  // h = 20 min; sample variance of 10/30 over 20 values = 100 * 20 / 19; cs2 = that / 400.
  const cs2 = (100 * 20 / 19) / 400;
  // 19 gaps: ten of 30 and nine of 90; mean 58.421...
  const gaps = Array.from({ length: 19 }, (_, i) => (i % 2 === 0 ? 30 : 90));
  const gap = gaps.reduce((a, b) => a + b) / 19;
  const ca2 = gaps.reduce((a, b) => a + (b - gap) ** 2, 0) / 18 / (gap * gap);
  assert.equal(model.cs2, Math.round(cs2 * 1e4) / 1e4);
  assert.equal(model.ca2, Math.round(ca2 * 1e4) / 1e4);
  const E = (20 / (3 * 24 * 60)) * 20;
  assert.equal(model.offered_erlangs, Math.round(E * 1e4) / 1e4);
  assert.equal(model.c_min, 1);
  const wq = (k) => erlangC(E, k) * 20 * MIN / (k - E) * (ca2 + cs2) / 2;
  assert.equal(model.wq_ms_c, Math.round(wq(1)));
  assert.equal(model.wq_ms_c_plus_1, Math.round(wq(2)));
  assert.ok(model.wq_ms_c > model.wq_ms_c_plus_1);
  assert.equal(answer.replay.c.transient, false);
  assert.equal(answer.replay.c_plus_1.transient, false);
  assert.equal(answer.flags.includes('transient'), false);
});

test('an unstable model: E = 2.5 on 2 members', () => {
  // 20 arrivals 30 min apart with 75-min holds over a 600-min window offer E = 2.5 erlangs to 2 members.
  const trace = stream(20, 30, [75], { patience: 5 });
  const answer = ask(trace, { members: ['a', 'b'], window: { from: T0, to: T0 + 600 * MIN } });
  assert.deepEqual(answer.model, { name: 'erlang-c-allen-cunneen', offered_erlangs: 2.5, stable: false, c_min: 3, ca2: null, cs2: null, wq_ms_c: null, wq_ms_c_plus_1: null });
  assert.equal(answer.replay.c.transient, true);
  assert.equal(answer.replay.c_plus_1.transient, false);
  assert.ok(answer.flags.includes('transient'));
  const worse = ask(stream(20, 30, [105], { patience: 5 }), { members: ['a', 'b'], window: { from: T0, to: T0 + 600 * MIN } });
  assert.equal(worse.model.offered_erlangs, 3.5);
  assert.equal(worse.replay.c_plus_1.transient, true);
});

test('the boundaries: E = c is unstable and E = c + 1 is transient on both sides', () => {
  const window = { from: T0, to: T0 + 400 * MIN };
  // 20 arrivals 20 min apart over 400 min with 40-min holds: E = 2 exactly in floating point, on 2 members.
  const atC = ask(stream(20, 20, [40], { patience: 5 }), { members: ['a', 'b'], window });
  assert.equal(atC.model.offered_erlangs, 2);
  assert.equal(atC.model.stable, false);
  assert.equal(atC.model.c_min, 3);
  assert.equal(atC.model.wq_ms_c, null);
  assert.equal(atC.model.wq_ms_c_plus_1, null);
  assert.equal(atC.replay.c.transient, true);
  assert.equal(atC.replay.c_plus_1.transient, false);
  assert.ok(atC.flags.includes('transient'));
  // 60-min holds: E = 3 exactly, so the c + 1 side is transient too.
  const atPlus = ask(stream(20, 20, [60], { patience: 5 }), { members: ['a', 'b'], window });
  assert.equal(atPlus.model.offered_erlangs, 3);
  assert.equal(atPlus.model.stable, false);
  assert.equal(atPlus.model.c_min, 4);
  assert.equal(atPlus.replay.c.transient, true);
  assert.equal(atPlus.replay.c_plus_1.transient, true);
});

test('degenerate flexible samples give no model', () => {
  // no served flexible hold at all
  const none = stream(25, 30, [10]).map(record => ({ ...record, hold_ms: null, start_ms: null, end_ms: null, outcome: 'timeout' }));
  const pad = Array.from({ length: 20 }, (_, i) => demand('pinned', 800 + i, { member: 'a', hold: 1, start: 800 + i }));
  const wide = { policy: { ...policy, capacity: { ...policy.capacity, model_max_pinned_share: 0.99 } } };
  assert.equal(ask([...none, ...pad], wide).model, null);
  // zero mean gap (all flexible arrivals at one instant) with E < c
  const same = Array.from({ length: 25 }, () => flex(10, 1));
  assert.equal(ask(same, { members: ['a', 'b', 'c'] }).model, null);
  // h = 0
  const zero = Array.from({ length: 25 }, (_, i) => flex(i * 10, 0));
  assert.equal(ask(zero).model, null);
});

test('high abandonment: a measured share over the policy raises the flag', () => {
  const trace = [...stream(15, 30, [10]), ...Array.from({ length: 5 }, (_, i) => demand('flexible', 600 + i * 30, { patience: 5 }))];
  const answer = ask(trace, { members: ['a', 'b'] });
  assert.equal(answer.measured.abandoned_share, 0.25);
  assert.ok(answer.flags.includes('high-abandonment'));
  // exactly the policy share (2 of 20 = 0.1) is not over it
  const edge = ask([...stream(18, 30, [10]), ...Array.from({ length: 2 }, (_, i) => demand('flexible', 600 + i * 30, { patience: 5 }))], { members: ['a', 'b'] });
  assert.equal(edge.measured.abandoned_share, 0.1);
  assert.equal(edge.flags.includes('high-abandonment'), false);
  const calm = ask(stream(20, 30, [10]), { members: ['a', 'b'] });
  assert.equal(calm.flags.includes('high-abandonment'), false);
});

test('an empty trace: sample all 0, no pinned share, low data, no model', () => {
  const answer = ask([]);
  assert.deepEqual(answer.sample, { arrivals: 0, holds: 0, flexible: 0, pinned: 0, censored: 0, excluded: { hub_job: 0, internal: 0, smoke: 0, admin: 0, match: 0 } });
  assert.equal(answer.pinned_share, null);
  assert.equal(answer.low_data, true);
  assert.equal(answer.model, null);
  assert.deepEqual(answer.flags, ['low-data', 'no-flexible-demand']);
});

test('sample counts the window only, and censored arrivals are counted', () => {
  const trace = [flex(-60, 10), flex(10, 10), demand('pinned', 20, { member: 'a', hold: 5, start: 20 }), demand('flexible', 23 * 60, { patience: 600, outcome: 'censored' }), demand('flexible', 25 * 60)];
  const { sample, pinned_share } = ask(trace);
  assert.deepEqual({ ...sample, excluded: undefined }, { arrivals: 3, holds: 2, flexible: 2, pinned: 1, censored: 1, excluded: undefined });
  assert.equal(pinned_share, 0.3333);
});

test('excluded passes the fold counts through, and defaults to 0', () => {
  const answer = ask([flex(0, 5)], { excluded: { hub_job: 3, internal: 2, smoke: 1, admin: 4, match: 7, extra: 9 } });
  assert.deepEqual(answer.sample.excluded, { hub_job: 3, internal: 2, smoke: 1, admin: 4, match: 7 });
  assert.deepEqual(Object.keys(answer.sample.excluded), ['hub_job', 'internal', 'smoke', 'admin', 'match']);
  assert.deepEqual(ask([flex(0, 5)], { excluded: { internal: 5, smoke: 'x', match: 1.5 } }).sample.excluded, { hub_job: 0, internal: 5, smoke: 0, admin: 0, match: 0 });
  assert.throws(() => ask([], { excluded: [] }), TypeError);
});

test('estimation policy: a missing or bad key throws from estimate, replay is unaffected', () => {
  const without = (block, key) => ({ ...policy, [block]: Object.fromEntries(Object.entries(policy[block]).filter(([name]) => name !== key)) });
  const bad = changed => () => estimate([], { target: null, members: ['a'], window: window1, policy: changed });
  assert.throws(bad(without('queue', 'eta_low_data_min_holds')), TypeError);
  assert.throws(bad({ ...policy, queue: { eta_low_data_min_holds: 0 } }), TypeError);
  assert.throws(bad({ ...policy, queue: { eta_low_data_min_holds: 2.5 } }), TypeError);
  assert.throws(bad(without('capacity', 'model_max_pinned_share')), TypeError);
  assert.throws(bad(without('capacity', 'abandon_flag_share')), TypeError);
  for (const key of ['model_max_pinned_share', 'abandon_flag_share']) {
    for (const value of [0, 1, -0.1, 1.5, '0.5', NaN]) assert.throws(bad({ ...policy, capacity: { ...policy.capacity, [key]: value } }), TypeError, `${key} ${value}`);
  }
  const minimal = { capacity: { warmup_h: 24, fidelity_band: [0.5, 2] } };
  assert.equal(replay([flex(0, 5)], { members: ['a'], window: window1, policy: minimal, scenario: 'mid' }).arrivals, 1);
});

// mulberry32, seed 1: the one random generator, and it lives here.
const mulberry32 = seed => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test('M/M/c property: the replayed mean wait matches Erlang C within tolerance', () => {
  const H = 10 * MIN;
  for (const [E, c, tolerance] of [[1.2, 2, 0.05], [0.5, 1, 0.05], [2.4, 3, 0.08]]) {
    const random = mulberry32(1);
    const exponential = mean => -mean * Math.log(1 - random());
    const lambda = E / H; // per ms
    const N = 400_000;
    const trace = [];
    let at = 0;
    for (let i = 0; i < N; i += 1) {
      at += exponential(1 / lambda);
      const hold = exponential(H);
      trace.push({ host: 'linux', key: `2026-11:${String(i).padStart(7, '0')}`, class: 'flexible', member: null, arrival_ms: Math.round(at), deadline_ms: null, start_ms: Math.round(at), end_ms: Math.round(at + hold), outcome: 'acquire', hold_ms: Math.round(hold) });
    }
    const members = Array.from({ length: c }, (_, i) => `m${i}`);
    const out = replay(trace, { members, window: { from: 0, to: at + 1 }, policy: { capacity: { warmup_h: 0, fidelity_band: [0.5, 2] } }, scenario: 'mid' });
    const expected = erlangC(E, c) * H / (c - E);
    const error = Math.abs(out.wait_mean_ms - expected) / expected;
    console.log(`M/M/${c} E=${E}: replay ${out.wait_mean_ms} ms, Wq ${expected.toFixed(0)} ms, error ${(error * 100).toFixed(2)} %`);
    assert.equal(out.arrivals, N);
    assert.ok(error < tolerance, `E=${E} c=${c}: error ${error}`);
  }
});

// ---- Story 12.5: the series, the passthrough, the revisit flag and the `turn` mode ----

test('series: hour buckets for a window of a day or less, UTC-aligned, waits by the measure rule, null where a bucket has none', () => {
  const window = { from: T0 + 30 * MIN, to: T0 + 30 * MIN + DAY };
  const trace = [
    demand('pinned', 45, { member: 'a', hold: 10, start: 55 }), // arrives in bucket 0 (T0 + 0h), waits 10 min
    demand('pinned', 50, { member: 'a', hold: 10, start: 80 }), // bucket 0, waits 30 min
    demand('flexible', 125, { patience: 30 }), // bucket 2, a timeout waits its 30 min
    demand('flexible', 130, { patience: 30, outcome: 'cancel' }), // bucket 2, a cancel has no wait
    demand('flexible', 10, { hold: 5, start: 10 }), // before `from`: warm-up, not counted
  ];
  const answer = ask(trace, { window });
  assert.equal(answer.bucket_ms, HOUR);
  assert.equal(answer.series.length, 25, 'the last bucket that starts before `to` is the 25th');
  assert.equal(answer.series[0].start, T0);
  assert.equal(answer.series[24].start, T0 + 24 * HOUR);
  assert.deepEqual(answer.series[0], { start: T0, arrivals: 2, wait_mean_ms: 20 * MIN, wait_p95_ms: 29 * MIN, starved: 0 });
  assert.deepEqual(answer.series[1], { start: T0 + HOUR, arrivals: 0, wait_mean_ms: null, wait_p95_ms: null, starved: 0 });
  assert.deepEqual(answer.series[2], { start: T0 + 2 * HOUR, arrivals: 2, wait_mean_ms: 30 * MIN, wait_p95_ms: 30 * MIN, starved: 0 });
  assert.deepEqual(Object.keys(answer.series[0]), ['start', 'arrivals', 'wait_mean_ms', 'wait_p95_ms', 'starved']);
  assert.equal(answer.series.reduce((sum, bucket) => sum + bucket.arrivals, 0), answer.sample.arrivals);
});

test('series: day buckets from a window over a day, and the one-day edge is hourly', () => {
  assert.equal(ask([], { window: { from: T0, to: T0 + DAY } }).bucket_ms, HOUR);
  const over = ask([], { window: { from: T0, to: T0 + DAY + 1 } });
  assert.equal(over.bucket_ms, DAY);
  assert.equal(over.series.length, 2, 'a bucket that starts before `to` is in');
  const wide = ask([flex(0, 5), flex(DAY / MIN + 5, 5)], { window: { from: T0 + 6 * HOUR, to: T0 + 6 * HOUR + 3 * DAY } });
  assert.equal(wide.bucket_ms, DAY);
  assert.deepEqual(wide.series.map(bucket => bucket.start), [T0, T0 + DAY, T0 + 2 * DAY, T0 + 3 * DAY]);
  assert.deepEqual(wide.series.map(bucket => bucket.arrivals), [0, 1, 0, 0], 'the arrival before `from` is the warm-up, not the window\'s');
});

test('series: a starved entry counts in the bucket of its starving_at, and starved and pending are served as copies', () => {
  const entry = at => ({ host: 'linux', resource: 'a', pool: 'p', lock: 'a', lease_id: 'x', request: 'x', claimant: { kind: 'agent', holder: 'h', repo: null, run: null }, since: new Date(at - 15 * MIN).toISOString(), starving_at: new Date(at).toISOString(), ended_at: null });
  const starved = [entry(T0 + 2 * HOUR + 5 * MIN), entry(T0 + 2 * HOUR + 59 * MIN), entry(T0 + 3 * HOUR), entry(T0 - HOUR), entry(T0 + 5 * DAY)];
  const pending = [{ host: 'linux', event_id: 'e/1', at: '2026-11-01T01:00:00.000Z', lock: 'a', resource: 'a', repo: 'o/app', run: '5', job: 'build', holds: null, holds_more: 0, blocked_by: null, closed_at: null }];
  const before = structuredClone({ starved, pending });
  const answer = ask([], { starved, pending });
  assert.deepEqual(answer.series.map(bucket => bucket.starved).slice(0, 5), [0, 0, 2, 1, 0]);
  assert.equal(answer.series.reduce((sum, bucket) => sum + bucket.starved, 0), 3, 'one before the window and one after it are in no bucket');
  assert.deepEqual(answer.starved, starved);
  assert.deepEqual(answer.pending, pending);
  assert.notEqual(answer.starved, starved);
  assert.notEqual(answer.pending[0], pending[0]);
  assert.deepEqual({ starved, pending }, before, 'the input is untouched');
  assert.deepEqual([ask([]).starved, ask([]).pending], [[], []]);
  assert.throws(() => ask([], { starved: {} }), TypeError);
  assert.throws(() => ask([], { pending: 'x' }), TypeError);
  assert.throws(() => ask([], { contention_ms: 5 }), TypeError);
});

test('ios-contention-revisit: count times inside less than days of each other, never keyed on an id', () => {
  const at = ms => T0 + ms;
  const flags = (times, options = {}) => ask([], { contention_ms: times, ...options }).flags;
  assert.deepEqual(flags([at(0), at(14 * DAY - 1)]), ['low-data', 'no-flexible-demand', 'ios-contention-revisit'], 'just under the days');
  assert.ok(!flags([at(0), at(14 * DAY)]).includes('ios-contention-revisit'), 'exactly the days is not within it');
  assert.ok(!flags([at(0)]).includes('ios-contention-revisit'), 'fewer than the count');
  assert.ok(!flags([]).includes('ios-contention-revisit'));
  assert.ok(flags([at(9 * DAY), at(0), at(13 * DAY)]).includes('ios-contention-revisit'), 'unsorted times are read sorted');
  const three = { policy: { ...policy, capacity: { ...policy.capacity, contention_revisit_count: 3 } } };
  assert.ok(!flags([at(0), at(1), at(14 * DAY)], three).includes('ios-contention-revisit'), 'three needed, only two close');
  assert.ok(flags([at(0), at(1 * DAY), at(2 * DAY)], three).includes('ios-contention-revisit'));
  const named = estimate([], { target: { kind: 'resource', id: 'ios-lane' }, members: ['mac-ios'], window: window1, policy, contention_ms: [] });
  assert.ok(!named.flags.includes('ios-contention-revisit'), 'the id alone raises nothing');
  const other = estimate([], { target: { kind: 'resource', id: 's24' }, members: ['s24'], window: window1, policy, contention_ms: [at(0), at(DAY)] });
  assert.ok(other.flags.includes('ios-contention-revisit'), 'any target with the contention times raises it');
  assert.deepEqual(CAPACITY_FLAGS.filter(flag => other.flags.includes(flag)), other.flags);
});

test('estimation policy: the revisit count and days are positive whole numbers, read literally', () => {
  const bad = changed => () => estimate([], { target: null, members: ['a'], window: window1, policy: changed });
  for (const key of ['contention_revisit_count', 'contention_revisit_days']) {
    assert.throws(bad({ ...policy, capacity: Object.fromEntries(Object.entries(policy.capacity).filter(([name]) => name !== key)) }), TypeError, `${key} missing`);
    for (const value of [0, -1, 1.5, '2', NaN, null]) assert.throws(bad({ ...policy, capacity: { ...policy.capacity, [key]: value } }), TypeError, `${key} ${value}`);
  }
});

test('turn: a Promise of the same answer, awaited once per trace; without it the answer is synchronous', async () => {
  const { trace, members } = sweep(3);
  const options = { target: { id: 'p' }, members, window: window3, policy, starved: [], pending: [], contention_ms: [T0] };
  const plain = estimate(trace, options);
  assert.ok(!(plain instanceof Promise));
  let turns = 0;
  const pending = estimate(trace, { ...options, turn: async () => { turns += 1; } });
  assert.ok(pending instanceof Promise);
  const answer = await pending;
  assert.deepEqual(answer, plain);
  assert.equal(turns, plain.method.traces);
  assert.equal(turns, 4);
  const single = await estimate([], { ...options, window: window1, turn: () => { turns += 1; } });
  assert.equal(single.method.traces, 1);
  assert.equal(turns, 5);
  await assert.rejects(estimate(trace, { ...options, turn: 5 }), TypeError);
  await assert.rejects(estimate(trace, { ...options, window: { from: 1, to: 1 }, turn: () => {} }), TypeError, 'a bad argument rejects in turn mode');
});
