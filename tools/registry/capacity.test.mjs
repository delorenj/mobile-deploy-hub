// Story 12.3 (AD-51, AD-53): the capacity estimator, hand-traced. Every row of the spec's I/O matrix, determinism, `lo <= hi` over a
// deterministic sweep, the generator's yields, the measured figures, fidelity, and the source scan. Hermetic: no clock, no I/O.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { strip } from '../ci/lib/source-scan.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { CAPACITY_FLAGS, SCENARIOS, estimate, estimation, replay } from './capacity.mjs';

hermetic();

const MIN = 60_000;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 1);
const policy = { capacity: { warmup_h: 24, fidelity_band: [0.5, 2] } };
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
  assert.deepEqual(answer.flags, ['no-flexible-demand']);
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
      for (const figure of Object.values(side)) if (figure !== null) assert.ok(figure.lo <= figure.hi, `seed ${seed}: ${JSON.stringify(figure)}`);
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
  assert.equal(first.method.notes.length, 3);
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
  assert.deepEqual(out.flags, ['model-mismatch']);
  const fair = ask([flex(0, 60, { patience: 600 }), flex(10, 60, { patience: 600, start: 60 })]);
  assert.equal(fair.fidelity, 1);
  assert.deepEqual(fair.flags, []);
});

test('flags come out in CAPACITY_FLAGS order', () => {
  const trace = [demand('pinned', 0, { member: 'a', hold: 10, start: 40, patience: 600 })];
  const answer = ask(trace);
  assert.deepEqual(answer.flags, ['no-flexible-demand', 'model-mismatch']);
  assert.deepEqual(answer.flags, CAPACITY_FLAGS.filter(flag => answer.flags.includes(flag)));
  assert.equal(CAPACITY_FLAGS.length, 7);
  assert.equal(Object.isFrozen(CAPACITY_FLAGS), true);
  assert.equal(Object.isFrozen(SCENARIOS), true);
  assert.equal(Object.isFrozen(SCENARIOS.mid), true);
});

test('the output has the answer shape', () => {
  const answer = ask([flex(0, 10)]);
  assert.deepEqual(Object.keys(answer), ['target', 'members', 'c', 'window', 'method', 'measured', 'replay', 'savings_hours_per_week', 'fidelity', 'flags']);
  assert.equal(answer.c, 1);
  assert.deepEqual(Object.keys(answer.replay), ['c', 'c_plus_1']);
  assert.deepEqual(Object.keys(answer.replay.c), ['wait_mean_ms', 'wait_p95_ms', 'abandoned']);
  assert.equal(answer.replay.c.wait_mean_ms.transient, false);
});

test('source: pure, imports only the ETA percentile', () => {
  const source = strip(readFileSync(new URL('./capacity.mjs', import.meta.url), 'utf8'));
  const raw = readFileSync(new URL('./capacity.mjs', import.meta.url), 'utf8');
  assert.deepEqual([...raw.matchAll(/^import .* from '([^']+)';$/gm)].map(match => match[1]), ['../ci/lib/eta.mjs']);
  for (const word of [/Math\.random/, /Date\.now/, /new Date\(/, /setTimeout/, /setInterval/, /setImmediate/, /node:/, /capacity-fold/, /\brequire\b/, /process\./]) {
    assert.equal(word.test(source), false, String(word));
  }
});

test('smoke: 6 000 requests over 30 days on one target', () => {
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
  const started = process.hrtime.bigint();
  const answer = estimate(trace, { target: { id: 'p' }, members, window: { from: T0, to: T0 + 30 * DAY }, policy });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  console.log(`capacity smoke: 6000 requests, ${answer.method.traces} traces in ${ms.toFixed(0)} ms`);
  assert.equal(answer.method.traces, 31);
  assert.ok(answer.savings_hours_per_week.lo <= answer.savings_hours_per_week.hi);
});
