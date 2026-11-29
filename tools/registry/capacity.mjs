// The capacity estimator (Epic 12, Story 12.3; AD-51, AD-53, FR-19): how much waiting one more device would save, replayed from a
// target's logged history. It is pure: it reads no event, file, env or clock, draws no random number, starts no timer and never
// mutates its arguments, so the same input gives a deep-equal answer. Its one input is the target's trace, the records
// the hub API's capacity fold builds (`{host, key, class, member, arrival_ms, deadline_ms, start_ms, end_ms, outcome, hold_ms}`);
// `percentile` comes from the one ETA module, and nothing here is a second fold or percentile.
//
//   replay(trace, {members, window, policy, scenario, extra})  one deterministic walk of one trace under one scenario at c members, or
//                      at c + 1 (`extra`): `{arrivals, total_wait_ms, wait_mean_ms, wait_p95_ms, abandoned, abandoned_share}` over the
//                      window's arrivals.
//   estimation(trace, {target, members, window, policy, notes, excluded})  a generator: it yields once after each trace's runs and
//                      returns the answer, so the caller (the fold's `finish`) can give the loop a turn between traces.
//   estimate(...)      drains `estimation`: `{target, members, c, window, sample, pinned_share, low_data, method, measured,
//                      replay: {c, c_plus_1}, savings_hours_per_week, fidelity, flags, model, series, bucket_ms, starved, pending}`.
//                      Without `turn` it is synchronous; with `turn` (a function) it returns a Promise of the same answer and awaits
//                      `turn()` after each trace's step, so the caller's one async function is the only async thing here.
//   erlangB, erlangC   the closed forms the model uses (Story 12.4, AD-54).
//
// Story 12.4 adds the modelled number: Erlang C times Allen-Cunneen over the flexible demand of the window, and only where the math is
// valid. `model` is null on low data (the one ETA low-data threshold), on a pinned share at or over the policy's cap, on fewer than 3
// flexible arrivals, or when the flexible sample cannot give a number. With offered load at or over c it is an unstable object with
// no figure, and the replay at c is transient. No Erlang A figure is ever computed. The answer's sample, pinned share, method name,
// warm-up and the three remaining flags (`low-data`, `high-abandonment`, `transient`) are raised here too.
//
// Story 12.5 adds what the route serves beside them: `series` (per bucket, the window's arrivals, the measured waits and the starved entries that
// began in it; `bucket_ms` is an hour for a window of a day or less, else a day, buckets aligned to UTC), the fold's `starved` and `pending` side
// products passed through, and the `ios-contention-revisit` flag, raised from the target's own `contention_ms` (never from an id).
//
// The walk takes the pinned and flexible requests that arrived from the policy's warm-up before the window to its end, in arrival order, ties
// broken by host rank, then key, over the c real members and, for c + 1, one hypothetical member with no pinned demand and no blocks.
// Fixed records (Hub jobs, administrative holds, grace spans) are blocks no request is placed across. The figures are ranges: the
// optimistic scenario's minimum and the pessimistic scenario's maximum over the full trace and every leave-one-day-out trace.
import { percentile } from '../ci/lib/eta.mjs';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const HOST_RANK = Object.freeze({ linux: 0, mac: 1 });

// The three scenarios of AD-53. `quantile` imputes the hold of a request that never held in reality; `grace: false` drops the grace
// blocks; `abandon` is what a request does when its replayed start is past its deadline.
export const SCENARIOS = Object.freeze({
  optimistic: Object.freeze({ quantile: 0.25, grace: false, abandon: 'leave' }),
  mid: Object.freeze({ quantile: 0.5, grace: true, abandon: 'leave' }),
  pessimistic: Object.freeze({ quantile: 0.75, grace: true, abandon: 'wait' }),
});

// The closed set of flags an answer can carry, in the order they are listed. This module raises `low-data`, `no-flexible-demand`,
// `high-abandonment`, `model-mismatch`, `transient` and `ios-contention-revisit`; `partial` is the route's, per call (the memo never holds it).
export const CAPACITY_FLAGS = Object.freeze(['low-data', 'no-flexible-demand', 'high-abandonment', 'model-mismatch', 'transient', 'partial', 'ios-contention-revisit']);

// What every answer says about its own method, after the caller's notes.
export const REPLAY_NOTES = Object.freeze([
  'The range is the optimistic scenario\'s minimum and the pessimistic scenario\'s maximum over the full trace and every leave-one-day-out trace; savings are the paired difference of replayed total waiting at c and c + 1, per week.',
  'Measured waits come from logged outcomes: a served request waits to its start, a timeout or a still-waiting request to its deadline (capped at the window end), and a cancelled or pruned request is left out, because the trace records no end for it.',
]);

// What the model says about itself, after REPLAY_NOTES.
export const MODEL_NOTES = Object.freeze([
  'The model\'s ca2 and cs2 are window averages over flexible demand only: the squared variation of the gaps between flexible arrivals and of the served flexible holds.',
  'No Erlang A figure is computed, because the hub\'s patience is the logged deadline, not a fitted distribution.',
]);

// The sample's excluded counts, in the order the fold lists them.
const EXCLUDED_KEYS = Object.freeze(['hub_job', 'internal', 'smoke', 'admin', 'match']);

const finite = Number.isFinite;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const msOf = value => (typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN);
const whole = value => (value === null ? null : Math.round(value) || 0);
const four = value => (value === null ? null : Math.round(value * 1e4) / 1e4 || 0);
const hostRank = host => (Object.hasOwn(HOST_RANK, host) ? HOST_RANK[host] : Object.keys(HOST_RANK).length);
const byValue = (a, b) => a - b;

function windowOf(window) {
  const from = msOf(window?.from);
  const to = msOf(window?.to);
  if (!finite(from) || !finite(to) || to <= from) throw new TypeError('capacity: window must be {from, to} with to after from, in ms or ISO');
  return { from, to };
}

function policyOf(policy) {
  if (!isObject(policy?.capacity)) throw new TypeError('capacity: policy.capacity is required');
  const warmupH = policy.capacity.warmup_h;
  const band = policy.capacity.fidelity_band;
  if (typeof warmupH !== 'number' || !finite(warmupH) || warmupH < 0) throw new TypeError('capacity: policy.capacity.warmup_h must be a non-negative number');
  if (!Array.isArray(band) || band.length !== 2 || !band.every(finite) || band[0] > band[1]) throw new TypeError('capacity: policy.capacity.fidelity_band must be [low, high]');
  return { warmup: warmupH * HOUR_MS, band };
}

// The keys only an estimate reads: the one low-data threshold, the two shares and the contention revisit count and days. A missing or bad
// one throws a TypeError.
function estimationPolicyOf(policy) {
  const minHolds = policy.queue?.eta_low_data_min_holds;
  if (!Number.isInteger(minHolds) || minHolds < 1) throw new TypeError('capacity: policy.queue.eta_low_data_min_holds must be a positive whole number');
  const maxPinned = policy.capacity.model_max_pinned_share;
  const abandonShare = policy.capacity.abandon_flag_share;
  const share = value => typeof value === 'number' && finite(value) && value > 0 && value < 1;
  if (!share(maxPinned)) throw new TypeError('capacity: policy.capacity.model_max_pinned_share must be a number between 0 and 1');
  if (!share(abandonShare)) throw new TypeError('capacity: policy.capacity.abandon_flag_share must be a number between 0 and 1');
  const revisitCount = policy.capacity.contention_revisit_count;
  const revisitDays = policy.capacity.contention_revisit_days;
  if (!Number.isInteger(revisitCount) || revisitCount < 1) throw new TypeError('capacity: policy.capacity.contention_revisit_count must be a positive whole number');
  if (!Number.isInteger(revisitDays) || revisitDays < 1) throw new TypeError('capacity: policy.capacity.contention_revisit_days must be a positive whole number');
  return { minHolds, maxPinned, abandonShare, revisitCount, revisitMs: revisitDays * DAY_MS };
}

function scenarioOf(scenario) {
  const found = typeof scenario === 'string' ? SCENARIOS[scenario] : scenario;
  if (!isObject(found) || !finite(found.quantile) || found.quantile < 0 || found.quantile > 1 || typeof found.grace !== 'boolean' || (found.abandon !== 'leave' && found.abandon !== 'wait')) {
    throw new TypeError('capacity: scenario must be a SCENARIOS key or {quantile, grace, abandon}');
  }
  return found;
}

function membersOf(members) {
  if (!Array.isArray(members)) throw new TypeError('capacity: members must be a list');
  return members;
}

const isDemand = record => record.class === 'pinned' || record.class === 'flexible';
const served = record => finite(record.hold_ms);

// What every trace of one estimate shares: the demand inside the walk's span in walk order, and the blocks per member (with and
// without the grace spans), by start.
function contextOf(trace, members, from, to, warmup) {
  if (!Array.isArray(trace)) throw new TypeError('capacity: trace must be a list of records');
  const index = new Map();
  members.forEach((member, at) => { if (!index.has(member)) index.set(member, at); });
  const spanFrom = from - warmup;
  const demand = [];
  const withGrace = members.map(() => []);
  for (const record of trace) {
    if (!isObject(record)) continue;
    if (record.class === 'fixed') {
      const at = index.get(record.member);
      const start = finite(record.start_ms) ? record.start_ms : record.arrival_ms;
      if (at !== undefined && finite(start) && finite(record.end_ms) && record.end_ms > spanFrom) withGrace[at].push({ start, end: record.end_ms, grace: record.outcome === 'grace' });
    } else if (isDemand(record) && finite(record.arrival_ms) && record.arrival_ms >= spanFrom && record.arrival_ms < to) demand.push(record);
  }
  demand.sort((a, b) => a.arrival_ms - b.arrival_ms || hostRank(a.host) - hostRank(b.host) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const list of withGrace) list.sort((a, b) => a.start - b.start || a.end - b.end);
  return { members, index, from, to, demand, withGrace, withoutGrace: withGrace.map(list => list.filter(block => !block.grace)) };
}

// One trace's walk: the demand with the left-out span removed, as plain items, and the served holds of each class (sorted) that
// impute the hold of a request that never held.
function prepare(context, skipFrom = Infinity, skipTo = Infinity) {
  const items = [];
  const holds = [[], []];
  for (const record of context.demand) {
    if (record.arrival_ms >= skipFrom && record.arrival_ms < skipTo) continue;
    const cls = record.class === 'pinned' ? 0 : 1;
    const own = served(record) ? record.hold_ms : null;
    if (own !== null) holds[cls].push(own);
    items.push({
      cls,
      member: cls === 0 ? (context.index.get(record.member) ?? -1) : -1,
      arrival: record.arrival_ms,
      deadline: finite(record.deadline_ms) ? record.deadline_ms : Infinity,
      held: own,
      counted: record.arrival_ms >= context.from,
    });
  }
  return { items, holds: holds.map(list => Float64Array.from(list).sort()) };
}

// One walk of a prepared trace under a scenario at c members, or at c + 1 with `extra`.
function walk(prepared, context, scenario, extra) {
  const real = context.members.length;
  const count = real + (extra ? 1 : 0);
  const { to } = context;
  const blocks = scenario.grace ? context.withGrace : context.withoutGrace;
  const free = new Float64Array(count);
  const next = new Int32Array(count);
  const imputed = [0, 1].map(cls => percentile(prepared.holds[cls], scenario.quantile) ?? percentile(prepared.holds[1 - cls], scenario.quantile) ?? 0);

  // The earliest start on member k for a hold of h arriving at `arrival`: after the member frees, past every block it would overlap.
  const feasible = (k, arrival, h) => {
    let start = Math.max(arrival, free[k]);
    if (k >= real) return start;
    const list = blocks[k];
    let at = next[k];
    while (at < list.length && list[at].end <= arrival) at += 1;
    next[k] = at;
    for (; at < list.length; at += 1) {
      const block = list[at];
      if (block.start >= start + h) break;
      if (block.end > start) start = block.end;
    }
    return start;
  };

  const waits = [];
  let total = 0;
  let abandoned = 0;
  for (const item of prepared.items) {
    const h = item.held ?? imputed[item.cls];
    let member = -1;
    let start = Infinity;
    if (item.cls === 0) {
      member = item.member;
      if (member < 0) {
        for (let k = 0; k < real; k += 1) if (member < 0 || free[k] < free[member]) member = k;
      }
      if (member >= 0) start = feasible(member, item.arrival, h);
    } else {
      for (let k = 0; k < count; k += 1) {
        const at = feasible(k, item.arrival, h);
        if (at < start) { start = at; member = k; }
      }
    }
    if (member < 0) start = to;
    const gone = start > item.deadline;
    let wait;
    if (gone && scenario.abandon === 'leave') wait = Math.min(item.deadline, to) - item.arrival;
    else {
      wait = Math.min(start, to) - item.arrival;
      if (member >= 0) free[member] = start + h;
    }
    if (!item.counted) continue;
    wait = Math.max(0, wait);
    waits.push(wait);
    total += wait;
    if (gone) abandoned += 1;
  }
  const arrivals = waits.length;
  const sorted = Float64Array.from(waits).sort();
  return {
    arrivals,
    total_wait_ms: total,
    wait_mean_ms: arrivals === 0 ? null : total / arrivals,
    wait_p95_ms: percentile(sorted, 0.95),
    abandoned,
    abandoned_share: arrivals === 0 ? null : abandoned / arrivals,
  };
}

const rounded = figures => ({
  arrivals: figures.arrivals,
  total_wait_ms: whole(figures.total_wait_ms),
  wait_mean_ms: whole(figures.wait_mean_ms),
  wait_p95_ms: whole(figures.wait_p95_ms),
  abandoned: figures.abandoned,
  abandoned_share: four(figures.abandoned_share),
});

// One deterministic walk of one trace under one scenario (a SCENARIOS key or {quantile, grace, abandon}) at c, or at c + 1 with
// `extra`. `window` is {from, to} in ms or ISO; the policy's warm-up sets where the walk starts. The figures cover the
// arrivals inside the window. A bad window or a missing policy key throws a TypeError.
export function replay(trace, { members, window, policy, scenario, extra = false }) {
  const list = membersOf(members);
  const { from, to } = windowOf(window);
  const { warmup } = policyOf(policy);
  const context = contextOf(trace, list, from, to, warmup);
  return rounded(walk(prepare(context), context, scenarioOf(scenario), extra === true));
}

const lowHigh = (lo, hi) => (lo === null || hi === null ? null : lo <= hi ? { lo, hi } : { lo: hi, hi: lo });
const smaller = (a, b) => (a === null ? b : b === null ? a : Math.min(a, b));
const larger = (a, b) => (a === null ? b : b === null ? a : Math.max(a, b));

// The measured wait of one arrival, in ms, or null when the trace records none: a served request waited to its start, a timeout or a still-waiting
// (censored) one to its deadline capped at the window's end, and a cancelled or pruned one left no end. The one rule `measure` and the series share.
function waitOf(record, to) {
  if (record.outcome === 'acquire' && finite(record.start_ms)) return Math.max(0, record.start_ms - record.arrival_ms);
  if (record.outcome === 'timeout' || record.outcome === 'censored') return Math.max(0, Math.min(finite(record.deadline_ms) ? record.deadline_ms : to, to) - record.arrival_ms);
  return null;
}

// The measured figures: logged outcomes of the window's arrivals only, never a replay.
function measure(trace, context, weeks) {
  const { members, index, from, to } = context;
  const length = to - from;
  const arrivals = context.demand.filter(record => record.arrival_ms >= from);
  const holds = arrivals.filter(served).map(record => record.hold_ms);
  const waits = [];
  let timeouts = 0;
  for (const record of arrivals) {
    if (record.outcome === 'timeout') timeouts += 1;
    const wait = waitOf(record, to);
    if (wait !== null) waits.push(wait);
  }
  const mean = list => (list.length === 0 ? null : list.reduce((sum, value) => sum + value, 0) / list.length);
  const holdMean = mean(holds);
  const variance = holds.length < 2 ? null : holds.reduce((sum, value) => sum + (value - holdMean) ** 2, 0) / (holds.length - 1);
  const waitMean = mean(waits);

  const spans = members.map(() => []);
  for (const record of trace) {
    if (!isObject(record)) continue;
    const fixed = record.class === 'fixed';
    if (!fixed && !(isDemand(record) && record.outcome === 'acquire')) continue;
    const at = index.get(record.member);
    const start = fixed && !finite(record.start_ms) ? record.arrival_ms : record.start_ms;
    if (at === undefined || !finite(start) || !finite(record.end_ms)) continue;
    const lo = Math.max(start, from);
    const hi = Math.min(record.end_ms, to);
    if (hi > lo) spans[at].push([lo, hi]);
  }
  let busy = 0;
  for (const list of spans) {
    list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let reach = -Infinity;
    for (const [lo, hi] of list) {
      if (hi > reach) busy += hi - Math.max(lo, reach);
      reach = Math.max(reach, hi);
    }
  }
  return {
    arrivals_per_week: four(arrivals.length / weeks),
    hold_mean_ms: whole(holdMean),
    hold_var_ms2: four(variance),
    wait_mean_ms: whole(waitMean),
    wait_p95_ms: whole(percentile(Float64Array.from(waits).sort(), 0.95)),
    utilisation: members.length === 0 ? null : four(busy / members.length / length),
    abandoned_share: arrivals.length === 0 ? null : four(timeouts / arrivals.length),
  };
}

// Erlang B by the stable recursion B(E, 0) = 1, B(E, j) = E*B / (j + E*B). Null for a load that is not a number at or over 0, or a
// count that is not a whole number at or over 0.
export function erlangB(E, c) {
  if (typeof E !== 'number' || !finite(E) || E < 0 || !Number.isInteger(c) || c < 0) return null;
  let b = 1;
  for (let j = 1; j <= c; j += 1) b = (E * b) / (j + E * b);
  return b;
}

// Erlang C, the chance a request waits: c*B / (c - E*(1 - B)). Null unless 0 <= E < c with c a whole number: an unstable queue has
// no steady state, so it has no figure.
export function erlangC(E, c) {
  if (typeof E !== 'number' || !finite(E) || !Number.isInteger(c) || c < 0 || E < 0 || E >= c) return null;
  const b = erlangB(E, c);
  return (c * b) / (c - E * (1 - b));
}

// The window's arrivals (pinned and flexible, [from, to)) as counts, and the model's flexible inputs.
function sampleOf(context, excluded, minHolds) {
  const { from } = context;
  const arrivals = context.demand.filter(record => record.arrival_ms >= from);
  const flexible = arrivals.filter(record => record.class === 'flexible');
  const holds = arrivals.filter(served).length;
  const pinned = arrivals.length - flexible.length;
  const counted = Object.fromEntries(EXCLUDED_KEYS.map(key => [key, Number.isInteger(excluded[key]) ? excluded[key] : 0]));
  return {
    flexible,
    sample: {
      arrivals: arrivals.length,
      holds,
      flexible: flexible.length,
      pinned,
      censored: arrivals.filter(record => record.outcome === 'censored').length,
      excluded: counted,
    },
    pinnedShare: arrivals.length === 0 ? null : four(pinned / arrivals.length),
    lowData: holds < minHolds,
  };
}

const meanOf = list => list.reduce((sum, value) => sum + value, 0) / list.length;
const varianceOf = (list, mean) => list.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (list.length - 1);

// The modelled point (AD-54) over the flexible arrivals of the window, with the unrounded offered load, or null where the math is
// not valid.
function modelOf(flexible, c, length) {
  if (flexible.length < 3) return null;
  const holds = flexible.filter(served).map(record => record.hold_ms);
  if (holds.length === 0) return null;
  const h = meanOf(holds);
  const E = (flexible.length * h) / length;
  const cMin = Math.floor(E) + 1;
  const name = 'erlang-c-allen-cunneen';
  if (!(E < c)) return { load: E, model: { name, offered_erlangs: four(E), stable: false, c_min: cMin, ca2: null, cs2: null, wq_ms_c: null, wq_ms_c_plus_1: null } };
  if (holds.length < 2 || h === 0) return null;
  const times = flexible.map(record => record.arrival_ms).sort(byValue);
  const gaps = times.slice(1).map((time, at) => time - times[at]);
  const gap = meanOf(gaps);
  if (gap === 0) return null;
  const cs2 = varianceOf(holds, h) / (h * h);
  const ca2 = varianceOf(gaps, gap) / (gap * gap);
  const wq = k => (erlangC(E, k) * h / (k - E)) * ((ca2 + cs2) / 2);
  return { load: E, model: { name, offered_erlangs: four(E), stable: true, c_min: cMin, ca2: four(ca2), cs2: four(cs2), wq_ms_c: whole(wq(c)), wq_ms_c_plus_1: whole(wq(c + 1)) } };
}

// The series of the window (Story 12.5): `bucket_ms` (an hour for a window of a day or less, else a day) and, for each bucket from the one holding
// `from` (UTC-aligned) through the last that starts before `to`, `{start (ms), arrivals, wait_mean_ms, wait_p95_ms, starved}`. `arrivals` and the
// waits are the window's pinned and flexible arrivals by their arrival time, the waits by the one rule `measure` uses (null when a bucket has none);
// `starved` counts the starved entries whose `starving_at` falls in the bucket.
function seriesOf(context, starved) {
  const { from, to } = context;
  const bucket = to - from <= DAY_MS ? HOUR_MS : DAY_MS;
  const first = Math.floor(from / bucket) * bucket;
  const count = Math.ceil((to - first) / bucket);
  const buckets = Array.from({ length: count }, () => ({ arrivals: 0, waits: [], starved: 0 }));
  const at = ms => Math.floor((ms - first) / bucket);
  for (const record of context.demand) {
    if (record.arrival_ms < from) continue;
    const found = buckets[at(record.arrival_ms)];
    if (found === undefined) continue;
    found.arrivals += 1;
    const wait = waitOf(record, to);
    if (wait !== null) found.waits.push(wait);
  }
  for (const entry of starved) {
    const ms = msOf(entry?.starving_at);
    const found = finite(ms) ? buckets[at(ms)] : undefined;
    if (found !== undefined) found.starved += 1;
  }
  const mean = list => (list.length === 0 ? null : list.reduce((sum, value) => sum + value, 0) / list.length);
  return {
    bucket_ms: bucket,
    series: buckets.map((found, index) => ({
      start: first + index * bucket,
      arrivals: found.arrivals,
      wait_mean_ms: whole(mean(found.waits)),
      wait_p95_ms: whole(percentile(Float64Array.from(found.waits).sort(), 0.95)),
      starved: found.starved,
    })),
  };
}

// True when `limits.revisitCount` or more of the contention times (ms) fall within less than `limits.revisitMs` of each other.
function revisitOf(times, limits) {
  const sorted = times.filter(finite).sort(byValue);
  for (let at = 0; at + limits.revisitCount - 1 < sorted.length; at += 1) {
    if (sorted[at + limits.revisitCount - 1] - sorted[at] < limits.revisitMs) return true;
  }
  return false;
}

const listOf = (value, name) => {
  if (!Array.isArray(value)) throw new TypeError(`capacity: ${name} must be a list`);
  return value;
};

// The answer, as a generator that yields once after each trace's runs (the full trace, then each leave-one-day-out trace) and
// returns the answer. The arguments are checked when it is called, not at the first step. `starved` and `pending` are the fold's side
// products (served as they are, copied); `contention_ms` the target's own contention timeouts, which raise `ios-contention-revisit`.
export function estimation(trace, { target, members, window, policy, notes = [], excluded = {}, starved = [], pending = [], contention_ms: contention = [] }) {
  const list = membersOf(members);
  const { from, to } = windowOf(window);
  const { warmup, band } = policyOf(policy);
  const limits = estimationPolicyOf(policy);
  if (!Array.isArray(notes)) throw new TypeError('capacity: notes must be a list');
  if (!isObject(excluded)) throw new TypeError('capacity: excluded must be an object of counts');
  const context = contextOf(trace, list, from, to, warmup);
  return run({ trace, target, list, from, to, band, notes, excluded, limits, policy, context, starved: listOf(starved, 'starved'), pending: listOf(pending, 'pending'), contention: listOf(contention, 'contention_ms') });
}

function* run({ trace, target, list, from, to, band, notes, excluded, limits, policy, context, starved, pending, contention }) {
  const c = list.length;
  const weeks = (to - from) / WEEK_MS;
  const days = Math.ceil((to - from) / DAY_MS);
  const traces = [{ skip: [Infinity, Infinity], weeks }];
  if (to - from >= 2 * DAY_MS) {
    for (let day = 0; day < days; day += 1) {
      const lo = from + day * DAY_MS;
      const hi = Math.min(lo + DAY_MS, to);
      traces.push({ skip: [lo, hi], weeks: (to - from - (hi - lo)) / WEEK_MS });
    }
  }

  // Per figure and member count, the optimistic minimum and the pessimistic maximum over the traces.
  const figures = ['wait_mean_ms', 'wait_p95_ms', 'abandoned_share'];
  const lows = { c: {}, c_plus_1: {} };
  const highs = { c: {}, c_plus_1: {} };
  for (const side of ['c', 'c_plus_1']) for (const name of figures) { lows[side][name] = null; highs[side][name] = null; }
  let saveLo = null;
  let saveHi = null;
  let mid = null;
  for (let at = 0; at < traces.length; at += 1) {
    const prepared = prepare(context, ...traces[at].skip);
    const optimistic = [walk(prepared, context, SCENARIOS.optimistic, false), walk(prepared, context, SCENARIOS.optimistic, true)];
    const pessimistic = [walk(prepared, context, SCENARIOS.pessimistic, false), walk(prepared, context, SCENARIOS.pessimistic, true)];
    if (at === 0) mid = walk(prepared, context, SCENARIOS.mid, false);
    ['c', 'c_plus_1'].forEach((side, k) => {
      for (const name of figures) {
        lows[side][name] = smaller(lows[side][name], optimistic[k][name]);
        highs[side][name] = larger(highs[side][name], pessimistic[k][name]);
      }
    });
    const saved = pair => (pair[0].total_wait_ms - pair[1].total_wait_ms) / traces[at].weeks / HOUR_MS;
    saveLo = smaller(saveLo, saved(optimistic));
    saveHi = larger(saveHi, saved(pessimistic));
    yield at + 1;
  }

  const range = (side, name, digits) => {
    const found = lowHigh(lows[side][name], highs[side][name]);
    return found === null ? null : { lo: digits(found.lo), hi: digits(found.hi) };
  };
  const replayed = (side, transient) => ({ wait_mean_ms: range(side, 'wait_mean_ms', whole), wait_p95_ms: range(side, 'wait_p95_ms', whole), abandoned: range(side, 'abandoned_share', four), transient });
  const savings = lowHigh(saveLo ?? 0, saveHi ?? 0);

  const measured = measure(trace, context, weeks);
  const fidelity = mid.wait_mean_ms === null || !measured.wait_mean_ms ? null : four(mid.wait_mean_ms / measured.wait_mean_ms);
  const { flexible, sample, pinnedShare, lowData } = sampleOf(context, excluded, limits.minHolds);
  const modelled = lowData || (pinnedShare !== null && pinnedShare >= limits.maxPinned) ? null : modelOf(flexible, c, to - from);
  const model = modelled === null ? null : modelled.model;
  const unstable = model !== null && !model.stable;
  const present = new Set();
  if (lowData) present.add('low-data');
  if (flexible.length === 0) present.add('no-flexible-demand');
  if (measured.abandoned_share !== null && measured.abandoned_share > limits.abandonShare) present.add('high-abandonment');
  if (fidelity !== null && (fidelity < band[0] || fidelity > band[1])) present.add('model-mismatch');
  if (unstable) present.add('transient');
  if (revisitOf(contention, limits)) present.add('ios-contention-revisit');
  const { series, bucket_ms: bucketMs } = seriesOf(context, starved);

  // The warm-up field echoes policy.capacity.warmup_h under its own name (AD-55), the one field form the threshold scan allows.
  const method = { name: 'btr', warmup_h: policy.capacity.warmup_h, traces: traces.length, scenarios: 3, notes: [...notes, ...REPLAY_NOTES, ...MODEL_NOTES] };
  return {
    target: structuredClone(target ?? null),
    members: [...list],
    c,
    window: { from, to },
    sample,
    pinned_share: pinnedShare,
    low_data: lowData,
    method,
    measured,
    replay: { c: replayed('c', unstable), c_plus_1: replayed('c_plus_1', unstable && modelled.load >= c + 1) },
    savings_hours_per_week: { lo: four(savings.lo), hi: four(savings.hi) },
    fidelity,
    flags: CAPACITY_FLAGS.filter(flag => present.has(flag)),
    model,
    series,
    bucket_ms: bucketMs,
    starved: structuredClone(starved),
    pending: structuredClone(pending),
  };
}

// The answer of `estimation`, drained: for `estimate(trace, {target, members, window, policy, notes, excluded, starved, pending, contention_ms, turn})`
// see the header. With `turn` (a function) it returns a Promise of the same answer and awaits `turn()` after each trace's step.
export function estimate(trace, options) {
  const turn = options?.turn;
  if (turn === undefined || turn === null) {
    const steps = estimation(trace, options);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }
  return (async () => {
    if (typeof turn !== 'function') throw new TypeError('capacity: turn must be a function');
    const steps = estimation(trace, options);
    let step = steps.next();
    while (!step.done) {
      await turn();
      step = steps.next();
    }
    return step.value;
  })();
}
