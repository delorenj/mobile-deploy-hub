// `GET /capacity`'s answer (Story 12.5, FR-19, FR-21, AD-55): how much waiting one more device would save, for every Pool and Resource or for one. This
// file is the glue and nothing more: the checked query (`parseCapacityQuery`, pure), the capacity fold (`capacitySample`, tools/hub-api/capacity-fold.mjs:
// the Event Log read, the cache, the memo) with the estimator (`estimate`, tools/registry/capacity.mjs) as its `finish`, and the one flag the route adds
// itself, `partial`, which is per call and so never in the memo. Every statistic and every threshold is the estimator's or policy.json's.
//
// The query is checked first (400 HUB_USAGE, nothing read): `bad-query` (an unknown, repeated, empty or over-long value), `bad-range`, `bad-window`,
// `bad-target` (both a pool and a resource); a name that is no target of the Registry as of `to` is `bad-target` too, after the Registry is read and
// before any Event Log byte is. A served answer logs one `HUB_CAPACITY` line; a refusal logs nothing.
import { HUB_API_CONTRACT } from '../hub-client.mjs';
import { CAPACITY_FLAGS, estimate } from '../registry/capacity.mjs';
import { timeOf } from '../registry/history.mjs';
import { capacitySample, membersAt } from './capacity-fold.mjs';

export const CAPACITY_KEYS = Object.freeze(['from', 'to', 'pool', 'resource']);
// The longest value a request may carry, as for `/history`.
const VALUE_MAX = 256;
const MIN_MS = 60_000;
const DAY_MS = 24 * 3600_000;

const usage = (reason, message) => Object.assign(new Error(message), { code: 'HUB_USAGE', status: 400, reason });
const floorMinute = ms => Math.floor(ms / MIN_MS) * MIN_MS;
const iso = ms => new Date(ms).toISOString();

// The checked query of `GET /capacity`: `{from, to, pool, resource}` (`from` and `to` in ms, floored to the minute; `pool` and `resource` a name or null).
// `params` is a URLSearchParams (or its text); `at` is the request's receipt time in ms. The refusals, in this order: `bad-query`, `bad-range` (a time
// that is not ISO, or `from` not before the effective `to`), `bad-window` (the span is over `capacity.max_window_days` days; a span equal to it
// passes), `bad-target` (both `pool` and `resource`). `to` defaults to, and is clipped to, `at` floored to the minute; `from` defaults to `to` less
// `capacity.default_window_days` days.
export function parseCapacityQuery(params, { at, policy } = {}) {
  const given = params instanceof URLSearchParams ? params : new URLSearchParams(String(params ?? ''));
  const seen = new Map();
  for (const [key, value] of given.entries()) {
    if (!CAPACITY_KEYS.includes(key)) throw usage('bad-query', `"${key}" is not a query key (${CAPACITY_KEYS.join(', ')})`);
    if (seen.has(key)) throw usage('bad-query', `"${key}" is given twice`);
    if (value === '') throw usage('bad-query', `"${key}" is empty`);
    if (value.length > VALUE_MAX) throw usage('bad-query', `"${key}" is over ${VALUE_MAX} characters`);
    seen.set(key, value);
  }
  const receipt = floorMinute(at);
  const asked = seen.has('to') ? floorMinute(timeOf(seen.get('to'), 'to')) : receipt;
  const supplied = seen.has('from') ? floorMinute(timeOf(seen.get('from'), 'from')) : null;
  const to = Math.min(asked, receipt);
  const from = supplied === null ? to - policy.capacity.default_window_days * DAY_MS : supplied;
  if (!(from < to)) throw usage('bad-range', 'from must be before to (and before now)');
  if (to - from > policy.capacity.max_window_days * DAY_MS) throw usage('bad-window', "the window is longer than the policy's capacity.max_window_days days");
  const pool = seen.get('pool') ?? null;
  const resource = seen.get('resource') ?? null;
  if (pool !== null && resource !== null) throw usage('bad-target', 'give a pool or a resource, not both');
  return { from, to, pool, resource };
}

// The target a checked query names, `{kind, id}`, or null for every target. A name the Registry as of `to` has no such target for is `bad-target`: a Pool
// by name, a Resource by id (one that did not exist yet, or was retired, at `to` is unknown).
function targetOf(query, records, policy) {
  const kind = query.pool !== null ? 'pool' : query.resource !== null ? 'resource' : null;
  if (kind === null) return null;
  const id = query.pool ?? query.resource;
  if (!membersAt(records, query.to, { policy, emulatorSize: 0 }).some(entry => entry.target.kind === kind && entry.target.id === id)) {
    throw usage('bad-target', `"${id}" is not a ${kind} of the Registry`);
  }
  return { kind, id };
}

// A target as served: the estimate's keys in the document's order, with the fold's Resource ids as `members` (the estimate's are its lanes: an emulator's
// slots), no per-target `window`, and each series bucket's `start` as an ISO time.
function served(answer, built) {
  return {
    target: answer.target,
    members: [...built.members],
    c: answer.c,
    sample: answer.sample,
    pinned_share: answer.pinned_share,
    low_data: answer.low_data,
    method: answer.method,
    measured: answer.measured,
    replay: answer.replay,
    savings_hours_per_week: answer.savings_hours_per_week,
    fidelity: answer.fidelity,
    flags: answer.flags,
    model: answer.model,
    series: answer.series.map(bucket => ({ ...bucket, start: iso(bucket.start) })),
    bucket_ms: answer.bucket_ms,
    starved: answer.starved,
    pending: answer.pending,
  };
}

// The whole of `GET /capacity`: the checked query, the Registry (read once, after the check), the fold with the estimator as its `finish` (a turn of the
// event loop between two traces), and `partial` merged into each target's flags. `log` takes the fold's diagnostic lines (the stderr seam); `out` the one
// `HUB_CAPACITY` info line. Answers `Capacity`.
export async function queryCapacity({
  query: params, own, env = process.env, registry, hostId, now = Date.now, signal, peers, replicas, history, transport, contact = () => {}, failure = () => {},
  log = () => {}, out = () => {}, policy, cache, poolSize,
}) {
  const began = now();
  const query = parseCapacityQuery(params, { at: began, policy });
  const records = typeof registry === 'function' ? registry() : registry;
  const target = targetOf(query, records, policy);
  const window = { from: query.from, to: query.to };

  const sampled = await capacitySample({
    cache, own, env, window, target: target ?? undefined, registry: records, policy, hostId, now, signal, peers, replicas, history, transport, contact, failure, log,
    ...(poolSize === undefined ? {} : { poolSize }),
    finish: async (built, { turn }) => served(await estimate(built.trace, {
      target: built.target, members: built.lanes, window, policy, notes: built.notes, excluded: built.excluded,
      starved: built.starved, pending: built.pending, contention_ms: built.contention_ms, turn,
    }), built),
  });

  const answer = {
    format: 1,
    contract: HUB_API_CONTRACT,
    window: sampled.window,
    checked_at: sampled.checked_at,
    partial: sampled.partial,
    synced_through: sampled.synced_through,
    targets: sampled.targets.map(entry => ({ ...entry, flags: CAPACITY_FLAGS.filter(flag => entry.flags.includes(flag) || (sampled.partial === true && flag === 'partial')) })),
  };
  const label = target === null ? 'all' : `${target.kind}:${target.id}`;
  try { out(`HUB_CAPACITY target=${label} window=${answer.window.from}/${answer.window.to} ms=${Math.max(0, Math.round(now() - began))} cached=${sampled.cached}`); } catch { /* a broken log never changes an answer */ }
  return answer;
}
