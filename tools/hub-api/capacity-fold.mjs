// The demand sample (Stories 12.1 and 12.2, FR-19, AD-52, AD-56): the one definition of demand every Capacity figure reads. It turns Event Log entries (the
// `openReader` entry shape `{host, month, offset, event}`) plus the Registry into, per target (a Pool or a Resource), trace records
//   {host, key, class, member, arrival_ms, deadline_ms, start_ms, end_ms, outcome, hold_ms}
// with the exclusions it left out (counted), the membership as of the window's end and the method notes. `class` is `pinned` (a request for
// one lock), `flexible` (a request any member of the Pool could serve) or `fixed` (a block on a lane that is not demand: a hub-job or
// administrative Hold, or a reservation's grace span). The pure Capacity module of tools/registry (Stories 12.3, 12.4) reads only these records and
// the side products (`starved`, `pending`, `contention_ms`) built beside them.
//
// Two halves. The builders (`membersAt`, `prepareSample`, `buildSample`, `sideProducts`) are pure: no I/O, no clock, no env, no random; inputs are
// never mutated, the same inputs give the same deep-equal answer, and nothing at or after the window's `to` is read (SM-5). The reader
// (`createCapacityFold`, `refreshMonths`, `capacitySample`, Story 12.2) copies utilisation.mjs: an in-memory cache only (never on disk, never a
// timer, no work until a request asks), `{month: offset}` per host so a request reads only the bytes appended since the last one, one refresh chain
// per host, a memo of finished answers, and a `setImmediate` turn between two targets so a long build never stalls `/status`. Nothing here writes an
// event file, a replica or the Registry.
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { eventDir } from '../ci/lib/events.mjs';
import { resourceOf } from '../ci/lib/lock.mjs';
import { emulatorPool } from '../device/claims.mjs';
import { HOST_KEYS } from '../hub-client.mjs';
import { match, parseQuery } from '../registry/match.mjs';
import { CLAIMANT_KEYS, isStarving, opensPending, pendingOpen, starvingAt } from '../registry/signals.mjs';
import { abortError, coverPeers, openReader } from './history.mjs';
import { foldPending } from './pending.mjs';
import { replicaDir } from './replica.mjs';

// The method notes every answer carries (the `emulator` one only for an emulator target).
export const CAPACITY_NOTES = Object.freeze({
  membership: 'Pool membership uses the Registry\'s current attributes (a registry-* event names only the keys that changed), not the attributes each device had when its events were logged.',
  no_wait: 'A no-wait try on a busy lock writes no event, so arrivals are undercounted while the device is busy.',
  emulator: 'For an emulator target c is the host\'s emulator pool size (its slots), not a count of Resources.',
});

export const EXCLUDED_KEYS = Object.freeze(['internal', 'hub_job', 'smoke', 'admin', 'match']);

const GATE = 'emulator';
const ARRIVAL_KINDS = ['deploy', 'agent', 'person'];
const HOLD_KINDS = ['lease', 'job'];
const HOLD_ENDS = ['release', 'reclaim', 'force-release'];
const TERMINALS = ['acquire', 'timeout', 'cancel', 'prune'];
const RESERVATION_ENDS = ['release', 'expiry', 'force-release'];
const HOST_RANK = { linux: 0, mac: 1 };
const MIN_MS = 60_000;
const HOUR_MS = 3600_000;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = value => Number.isFinite(value);
const msOf = value => (typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN);
const text = value => (typeof value === 'string' && value !== '' ? value : null);
const hostRank = host => HOST_RANK[host] ?? Object.keys(HOST_RANK).length;
const isSlot = lock => /^emulator-\d+$/.test(lock);
const smokeText = value => typeof value === 'string' && value.includes('smoke-');

// ---- membership ----

const poolsByName = pools => {
  if (Array.isArray(pools)) return Object.fromEntries(pools.filter(pool => isObject(pool) && typeof pool.name === 'string').map(({ name, ...rest }) => [name, rest]));
  return isObject(pools) ? pools : {};
};

// The Registry as it stood at `to`: records created by `to` and not retired by it, smoke ids dropped, the current Pool list. A record with no
// `created_at`, or stamped with the earliest `created_at` of the seeded records (the first creation stamps the whole seed with one time, which
// says when the Registry began and not when the device did), counts from the log's start. A record retired after `to` was live at `to`, so its mark is cleared before `match()` reads it.
function registryAt(registry, to) {
  const records = Array.isArray(registry?.resources) ? registry.resources : [];
  const stamps = records.filter(record => record?.seeded === true).map(record => msOf(record.created_at)).filter(finite);
  const earliest = stamps.length > 0 ? Math.min(...stamps) : null;
  const kept = [];
  for (const record of records) {
    if (!isObject(record) || typeof record.id !== 'string' || smokeText(record.id) || smokeText(record.lock)) continue;
    const created = msOf(record.created_at);
    if (finite(created) && created !== earliest && created > to) continue;
    if (record.retired_at !== null && record.retired_at !== undefined && record.retired_at !== '') {
      const retired = msOf(record.retired_at);
      if (!(finite(retired) && retired > to)) continue;
      kept.push({ ...record, retired_at: null });
    } else kept.push(record);
  }
  return { resources: kept, pools: poolsByName(registry?.pools) };
}

const matched = (view, request, policy) => {
  try { return match(view, request, policy); } catch (error) {
    if (error?.code === 'HUB_NO_MATCH' || error?.code === 'HUB_POOL_CROSS_HOST' || error?.code === 'HUB_USAGE') return null;
    throw error;
  }
};

const slotsOf = size => Array.from({ length: Number.isSafeInteger(size) && size > 0 ? size : 0 }, (_, index) => `emulator-${index + 1}`);

// Every target of the Registry as of `to`: each Pool (the current list), then each Resource. `{target: {kind, id, host}, members, lanes, c, locks}`:
// `members` the Resource ids, `lanes` what a record's `member` refers to (the ids, or `emulator-1..c` for the emulator), `c` the number of lanes
// and `locks` the lock names of them. A named Pool with no match, or one that spans hosts, has `members: []` and `c: 0`. A gate Pool's member is
// its gate Resource and its `c` is `emulatorSize`, the host's emulator pool size (the caller's, as `hostPool` reads it).
export function membersAt(registry, to, { policy, emulatorSize } = {}) {
  const view = registryAt(registry, msOf(to));
  const byId = new Map(view.resources.map(record => [record.id, record]));
  const targets = [];
  const lockOf = record => text(record.lock) ?? record.id;
  for (const [name, pool] of Object.entries(view.pools)) {
    if (Array.isArray(pool?.members)) {
      const found = matched(view, { pool: name }, policy);
      const members = found === null ? [] : found.members.map(record => record.id);
      targets.push({
        target: { kind: 'pool', id: name, host: found === null ? null : found.host }, members, lanes: [...members], c: members.length,
        locks: members.map(id => lockOf(byId.get(id))),
      });
    } else if (typeof pool?.gate === 'string') {
      const id = resourceOf(pool.gate);
      const record = id === null ? undefined : byId.get(id);
      const slots = record === undefined ? [] : slotsOf(emulatorSize);
      targets.push({
        target: { kind: 'pool', id: name, host: record?.host ?? null }, members: record === undefined ? [] : [id], lanes: slots, c: slots.length,
        locks: record === undefined ? [] : [pool.gate, ...slots],
      });
    }
  }
  for (const record of view.resources) {
    if (record.id === GATE) {
      const slots = slotsOf(emulatorSize);
      targets.push({ target: { kind: 'resource', id: record.id, host: record.host ?? null }, members: [record.id], lanes: slots, c: slots.length, locks: [lockOf(record), ...slots] });
    } else {
      targets.push({ target: { kind: 'resource', id: record.id, host: record.host ?? null }, members: [record.id], lanes: [record.id], c: 1, locks: [lockOf(record)] });
    }
  }
  return targets;
}

// ---- the fold of events ----

const positionOf = entry => `${entry.month ?? ''}:${String(entry.offset ?? 0).padStart(12, '0')}`;

// What one pass over the entries finds: `arrivals` (every Hold request and no-wait take, with its terminal and the Hold it became), `holds` (every
// Hold, closed or still open at `to`, with its end) and `graces` (reservation grace spans). Per host, in log order; state is keyed by host, so the
// order across hosts does not matter.
function foldEntries(entries, { to }) {
  const arrivals = [];
  const holds = [];
  const graces = [];
  const open = new Map();
  const settled = new Set();
  const openHolds = new Map();
  const openGraces = new Map();

  const finish = (hold, end) => {
    hold.end = Math.max(hold.start, finite(end) ? end : hold.start);
    holds.push(hold);
    if (hold.arrival !== null) hold.arrival.hold = hold;
  };

  for (const entry of entries ?? []) {
    const event = entry?.event;
    if (!isObject(event)) continue;
    const ts = Date.parse(event.ts);
    if (!finite(ts) || ts >= to) continue;
    const host = entry.host;
    const kind = event.event;
    const key = positionOf(entry);

    // A grace span runs from grace_started_at for grace_ms, cut short by the reservation's own end (a release, expiry or force-release of the same
    // lock and run_key), its expires_at or the window's end.
    if (event.hold_kind === 'reservation') {
      const lock = text(event.lock);
      const graceKey = `${host}\0${lock}\0${event.run_key}`;
      if (kind === 'grace' && lock !== null) {
        const started = msOf(event.grace_started_at);
        const span = event.grace_ms;
        if (finite(started) && finite(span) && !openGraces.has(graceKey)) {
          const expires = msOf(event.expires_at);
          openGraces.set(graceKey, { host, key, lock, start: started, end: Math.min(started + span, finite(expires) ? expires : Infinity, to) });
        }
      } else if (RESERVATION_ENDS.includes(kind) && openGraces.has(graceKey)) {
        const grace = openGraces.get(graceKey);
        openGraces.delete(graceKey);
        grace.end = Math.min(grace.end, ts);
        if (grace.end > grace.start) graces.push(grace);
      }
      continue;
    }

    const claimant = isObject(event.claimant) ? event.claimant : {};
    const holdable = text(event.lock) !== null && event.lock !== GATE;
    const lockKey = `${host}\0${event.lock}`;

    // The Holds. One open Hold per lock; a close older than the open Hold is the previous Hold's, which the next acquire already ended.
    if (holdable) {
      const current = openHolds.get(lockKey);
      if (kind === 'extend') {
        const expires = msOf(event.expires_at);
        if (current !== undefined && finite(expires)) current.expires = expires;
      } else if (HOLD_ENDS.includes(kind) && (HOLD_KINDS.includes(event.hold_kind) || event.hold_kind === null || event.hold_kind === undefined)) {
        if (current !== undefined && ts >= current.start) {
          let end = Number.isFinite(event.held_ms) && event.held_ms >= 0 ? Math.min(ts, current.start + event.held_ms) : ts;
          const alive = msOf(event.last_alive_at);
          if (kind === 'reclaim' && finite(alive)) end = Math.min(end, alive);
          finish(current, end);
          openHolds.delete(lockKey);
        }
      }
    }

    const claimantKind = claimant.kind;
    if (!TERMINALS.includes(kind) && kind !== 'request') continue;
    if (!ARRIVAL_KINDS.includes(claimantKind) && claimantKind !== 'hub-job') continue;

    const id = text(event.request) ?? text(event.lease_id);
    const arrivalKey = id !== null
      ? `${host}\0${event.lock === GATE ? 'gate\0' : ''}id\0${id}`
      : `${host}\0job\0${event.lock}\0${claimant.repo}\0${claimant.run}\0${claimant.attempt}\0${claimant.job}`;
    const forMs = finite(event.for_ms) ? event.for_ms : null;
    const holder = text(claimant.holder);

    const begin = (nowait) => {
      const deadline = msOf(event.deadline_at);
      const arrival = {
        host, key, arrival_ms: ts, deadline_ms: nowait || !finite(deadline) ? ts : deadline, pool: text(event.pool), lock: text(event.lock),
        kind: claimantKind, holders: holder === null ? [] : [holder], for_ms: forMs, terminal: null, hold: null,
        claimant, lease_id: text(event.lease_id), request: text(event.request), waited: !nowait,
      };
      arrivals.push(arrival);
      return arrival;
    };

    if (kind === 'request') {
      if (open.has(arrivalKey)) continue;
      settled.delete(arrivalKey);
      open.set(arrivalKey, begin(false));
      continue;
    }

    let arrival = open.get(arrivalKey) ?? null;
    if (arrival !== null) {
      open.delete(arrivalKey);
      settled.add(arrivalKey);
      arrival.terminal = { kind, ts, lock: text(event.lock) };
      if (holder !== null && !arrival.holders.includes(holder)) arrival.holders.push(holder);
      if (arrival.for_ms === null) arrival.for_ms = forMs;
    } else if (kind === 'acquire' && !settled.has(arrivalKey)) {
      arrival = begin(true);
      arrival.terminal = { kind, ts, lock: text(event.lock) };
      if (id !== null) settled.add(arrivalKey);
    }

    if (kind === 'acquire' && holdable && HOLD_KINDS.includes(event.hold_kind)) {
      const previous = openHolds.get(lockKey);
      if (previous !== undefined) finish(previous, Math.min(ts, previous.expires));
      const expires = msOf(event.expires_at);
      openHolds.set(lockKey, {
        host, key, lock: event.lock, start: ts, end: null, expires: finite(expires) ? expires : Infinity, kind: claimantKind, holder, for_ms: forMs,
        arrival: arrival !== null && arrival.terminal?.kind === 'acquire' && arrival.terminal.ts === ts && arrival.hold === null ? arrival : null,
      });
    }
  }
  for (const hold of openHolds.values()) finish(hold, Math.min(hold.expires, to));
  for (const grace of openGraces.values()) if (grace.end > grace.start) graces.push(grace);
  return { arrivals, holds, graces };
}

// ---- the sample ----

const zeros = () => Object.fromEntries(EXCLUDED_KEYS.map(name => [name, 0]));

// The answer for `entries` (the entries of every host's log up to `to`, as `openReader` yields them), the Registry and the window `{from, to}`
// (ms, or ISO text): `{targets: [{target, members, lanes, c, trace, excluded, notes}]}`, one per Pool and Resource of `membersAt`, or only the one
// `target` ({kind, id}) names. `policy` is the parsed policy (its `capacity` block gives the admin-Hold limit and the warm-up); `emulatorSize` is the host's emulator pool size.
//   trace     the records, sorted by arrival_ms, host rank (linux, mac) and key. Arrivals from the window start less the warm-up on, and blocks that overlap that span.
//   excluded  how many arrivals inside `[from, to)` the sample left out: internal (the emulator gate lock), hub_job, smoke, admin, match.
export function buildSample(entries, options) {
  const prepared = prepareSample(entries, options);
  return { targets: prepared.wanted.map(entry => prepared.build(entry)) };
}

// `buildSample` split so the async layer can build one target per turn: `{wanted, build(entry), classed(entry), side(entry)}`. `wanted` is the list of
// `membersAt` entries; `build(entry)` the target's `buildSample` object; `side(entry)` its side products `{starved, pending, contention_ms}` (see
// `sideProducts`). One fold of the entries serves every target; `classed` is each target's arrivals as the last `build(entry)` saw them.
export function prepareSample(entries, { registry, window, policy, emulatorSize, target } = {}) {
  const from = msOf(window?.from);
  const to = msOf(window?.to);
  if (!finite(from) || !finite(to)) throw new TypeError('buildSample needs a window {from, to}');
  const adminMs = policy.capacity.admin_hold_min * MIN_MS;
  const spanFrom = from - policy.capacity.warmup_h * HOUR_MS;

  const view = registryAt(registry, to);
  const locks = new Map();
  for (const record of Array.isArray(registry?.resources) ? registry.resources : []) {
    if (isObject(record) && typeof record.lock === 'string' && typeof record.id === 'string') locks.set(record.lock, record.id);
  }
  const resourceOfLock = lock => (lock === null ? null : locks.get(lock) ?? resourceOf(lock));
  const laneOf = lock => {
    const resource = resourceOfLock(lock);
    return resource === GATE && isSlot(lock) ? lock : resource ?? lock;
  };

  const wanted = membersAt(registry, to, { policy, emulatorSize })
    .filter(entry => target === undefined || target === null || (entry.target.kind === target.kind && entry.target.id === target.id));
  const { arrivals, holds, graces } = foldEntries(entries, { to });

  const queries = new Map();
  const queryMembers = tag => {
    if (!queries.has(tag)) {
      let found = null;
      try { found = matched(view, { query: parseQuery(tag.slice('match:'.length)) }, policy); } catch (error) { if (error?.code !== 'HUB_USAGE') throw error; }
      queries.set(tag, found === null ? null : new Set(found.members.map(record => record.id)));
    }
    return queries.get(tag);
  };

  const arrivalLock = arrival => arrival.lock ?? arrival.terminal?.lock ?? null;
  const holdTime = hold => (hold === null ? 0 : hold.end - hold.start);
  const smoked = (holders, lock) => holders.some(holder => holder.includes('smoke-') || holder === 'hosts:smoke') || smokeText(lock) || smokeText(resourceOfLock(lock));
  const adminOf = (forMs, hold) => (finite(forMs) && forMs > adminMs) || holdTime(hold) > adminMs;
  // Why an arrival is left out of every sample, by precedence, or null.
  const reasonOf = arrival => {
    const lock = arrivalLock(arrival);
    if (lock === GATE) return 'internal';
    if (arrival.kind === 'hub-job') return 'hub_job';
    if (smoked(arrival.holders, lock)) return 'smoke';
    return adminOf(arrival.for_ms, arrival.hold) ? 'admin' : null;
  };
  const blockOf = hold => {
    if (hold.kind === 'hub-job') return 'hub-job';
    if (smoked(hold.holder === null ? [] : [hold.holder], hold.lock)) return null;
    return adminOf(hold.for_ms, hold) ? 'admin' : null;
  };

  const classedBy = new Map();
  const build = entry => {
    const members = new Set(entry.members);
    const classed = [];
    classedBy.set(entry, classed);
    const pool = entry.target.kind === 'pool' ? entry.target.id : null;
    const onHost = host => entry.target.host === null || host === entry.target.host;
    const trace = [];
    const excluded = zeros();

    for (const arrival of arrivals) {
      if (!onHost(arrival.host)) continue;
      const lock = arrivalLock(arrival);
      const resource = resourceOfLock(lock);
      let cls = null;
      let overlap = false;
      if (pool === null) {
        if (resource !== null && members.has(resource)) cls = 'pinned';
      } else if (arrival.pool === pool) cls = 'flexible';
      else if (arrival.pool !== null && arrival.pool.startsWith('match:')) {
        const found = queryMembers(arrival.pool);
        if (found !== null) {
          if (found.size === members.size && [...found].every(id => members.has(id))) cls = 'flexible';
          else overlap = [...found].some(id => members.has(id));
        }
      } else if (arrival.pool === null && resource !== null && members.has(resource)) cls = 'pinned';
      if (cls === null && !overlap) continue;
      if (cls !== null) classed.push(arrival);

      const reason = reasonOf(arrival);
      const inside = arrival.arrival_ms >= from && arrival.arrival_ms < to;
      if (reason !== null || overlap) {
        if (inside) excluded[reason ?? 'match'] += 1;
        continue;
      }
      if (arrival.arrival_ms < spanFrom) continue;
      const served = arrival.terminal?.kind === 'acquire' && arrival.hold !== null;
      trace.push({
        host: arrival.host,
        key: arrival.key,
        class: cls,
        member: served ? laneOf(arrival.terminal.lock) : cls === 'pinned' && arrival.lock !== null ? laneOf(arrival.lock) : null,
        arrival_ms: arrival.arrival_ms,
        deadline_ms: arrival.deadline_ms,
        start_ms: served ? arrival.hold.start : null,
        end_ms: served ? arrival.hold.end : null,
        outcome: arrival.terminal === null ? 'censored' : arrival.terminal.kind,
        hold_ms: served ? holdTime(arrival.hold) : null,
      });
    }

    const block = (host, key, lock, start, end, outcome) => {
      if (!onHost(host) || end <= spanFrom) return;
      const resource = resourceOfLock(lock);
      if (resource === null || !members.has(resource)) return;
      trace.push({ host, key, class: 'fixed', member: laneOf(lock), arrival_ms: start, deadline_ms: start, start_ms: start, end_ms: end, outcome, hold_ms: end - start });
    };
    for (const hold of holds) {
      const outcome = blockOf(hold);
      if (outcome !== null) block(hold.host, hold.key, hold.lock, hold.start, hold.end, outcome);
    }
    for (const grace of graces) block(grace.host, grace.key, grace.lock, grace.start, grace.end, 'grace');

    trace.sort((a, b) => a.arrival_ms - b.arrival_ms || hostRank(a.host) - hostRank(b.host) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const notes = [CAPACITY_NOTES.membership, CAPACITY_NOTES.no_wait, ...(members.has(GATE) ? [CAPACITY_NOTES.emulator] : [])];
    return { target: entry.target, members: entry.members, lanes: entry.lanes, c: entry.c, trace, excluded, notes };
  };

  // ---- the side products ----

  let shared = null;
  const side = entry => {
    shared ??= { pending: pendingOf(entries, { from, to }), contention: contentionOf(entries, { from, to }) };
    const classed = classedBy.get(entry) ?? (build(entry), classedBy.get(entry));
    const locks = new Set(entry.locks);
    const onHost = host => entry.target.host === null || host === entry.target.host;

    const starved = [];
    for (const arrival of classed) {
      if (!arrival.waited || arrivalLock(arrival) === GATE) continue;
      const claimant = Object.fromEntries(CLAIMANT_KEYS.map(name => [name, arrival.claimant?.[name] ?? null]));
      const since = new Date(arrival.arrival_ms).toISOString();
      const ended = arrival.terminal === null ? null : arrival.terminal.ts;
      const through = ended ?? to;
      if (!isStarving({ claimant, since }, through, policy)) continue;
      const startsAt = starvingAt(since, policy);
      if (!(Date.parse(startsAt) < to && through >= from)) continue;
      starved.push({
        arrival,
        row: {
          host: arrival.host, resource: resourceOfLock(arrivalLock(arrival)), pool: arrival.pool, lock: arrival.lock, lease_id: arrival.lease_id, request: arrival.request,
          claimant, since, starving_at: startsAt, ended_at: ended === null ? null : new Date(ended).toISOString(),
        },
      });
    }
    starved.sort((a, b) => a.arrival.arrival_ms - b.arrival.arrival_ms || hostRank(a.arrival.host) - hostRank(b.arrival.host) || (a.arrival.key < b.arrival.key ? -1 : a.arrival.key > b.arrival.key ? 1 : 0));

    return {
      starved: starved.map(item => item.row),
      pending: shared.pending.filter(record => onHost(record.host) && locks.has(record.lock)).map(({ ts, ...record }) => record),
      contention_ms: shared.contention.filter(item => onHost(item.host) && locks.has(item.lock)).map(item => item.ts),
    };
  };

  return { wanted, build, side };
}

// Every pending entry the entries open with `ts` in `[from, to)`, in log order, as `foldPending` shapes it plus `closed_at` (ISO, or null while open at
// `to`): one per open `(host, lock, repo, run)`, the first opener kept while it is open (an opener before `from` keeps its key open but is not listed).
// `closed_at` is the `ts` of the first later event the shared close rule (`pendingOpen`) says closes it.
function pendingOf(entries, { from, to }) {
  const out = [];
  const open = new Map();
  for (const entry of entries ?? []) {
    const event = entry?.event;
    if (!isObject(event)) continue;
    const ts = Date.parse(event.ts);
    if (!finite(ts) || ts >= to) continue;
    const host = entry.host;
    let held = open.get(host);
    if (held === undefined) open.set(host, held = new Map());
    if (opensPending(event)) {
      const key = JSON.stringify([event.lock, event.claimant.repo, String(event.claimant.run)]);
      if (held.has(key)) continue;
      const scratch = new Map();
      foldPending(scratch, { id: entry.id ?? null, event }, { host });
      const [made] = scratch.values();
      const record = ts >= from ? { ...made, closed_at: null, ts } : null;
      if (record !== null) out.push(record);
      held.set(key, { entry: made, record });
      continue;
    }
    for (const [key, item] of held) {
      if (pendingOpen(item.entry, [event])) continue;
      held.delete(key);
      if (item.record !== null) item.record.closed_at = new Date(ts).toISOString();
    }
  }
  out.sort((a, b) => a.ts - b.ts || hostRank(a.host) - hostRank(b.host));
  return out;
}

// The `ios-lane-contention` timeouts with `ts` in `[from, to)` as `{host, lock, ts}`, sorted by `ts`.
function contentionOf(entries, { from, to }) {
  const out = [];
  for (const entry of entries ?? []) {
    const event = entry?.event;
    if (event?.event !== 'timeout' || event.reason !== 'ios-lane-contention' || typeof event.lock !== 'string') continue;
    const ts = Date.parse(event.ts);
    if (finite(ts) && ts >= from && ts < to) out.push({ host: entry.host, lock: event.lock, ts });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

// The side products of every target `buildSample` would list, for the same arguments: `{targets: [{target, starved, pending, contention_ms}]}`.
//   starved        the target's arrivals that waited (a `request`, never on the gate lock, never a hub-job) and starved by the one rule
//                  (`isStarving` at the end of the wait, or at `to` while still waiting) with `[starving_at, ended_at ?? to]` meeting `[from, to)`:
//                  `{host, resource, pool, lock, lease_id, request, claimant, since, starving_at, ended_at}`, by `since`, host rank and key.
//   pending        `{host, event_id, at, lock, resource, repo, run, job, holds, holds_more, blocked_by, closed_at}`, the entries opened in the window on the
//                  target's locks (and host).
//   contention_ms  the sorted ms of the `ios-lane-contention` timeouts in the window on the target's locks.
export function sideProducts(entries, options) {
  const prepared = prepareSample(entries, options);
  return { targets: prepared.wanted.map(entry => ({ target: entry.target, ...prepared.side(entry) })) };
}

// ---- the reader (Story 12.2, AD-56) ----

// The event kinds the fold reads; the reader keeps no other.
export const FOLD_EVENTS = Object.freeze(['request', 'acquire', 'timeout', 'cancel', 'prune', 'release', 'reclaim', 'force-release', 'extend', 'grace', 'expiry', 'delivered', 'refused']);
const FOLD_SET = new Set(FOLD_EVENTS);
const MEMO_MAX = 32;

const oneLine = value => String(value?.message ?? value).replace(/\s+/g, ' ').trim();
const iso = ms => new Date(ms).toISOString();
const monthOf = ms => new Date(ms).toISOString().slice(0, 7);
const turn = () => new Promise(resolve => setImmediate(resolve));
const floorMinute = ms => Math.floor(ms / MIN_MS) * MIN_MS;
const vanished = error => error?.reason === 'bad-cursor' || error?.code === 'HUB_EVENT_OFFSET';

// The state the capacity answer keeps for as long as the service runs: `hosts` maps a host key to a Map of month to `{offset, entries}` (where the read has
// reached and the kept entries of it), `chains` a host key to the promise of its last refresh, `memo` a request's key to its finished targets.
// Creating one does no work, and nothing of it is on disk.
export const createCapacityFold = () => ({ hosts: new Map(), chains: new Map(), memo: new Map() });

// The months a window can need, `YYYY-MM` ascending: from the month before the one holding `from` less the warm-up (a Hold acquired late the month
// before) through the one holding `to`.
function monthsFor({ from, to, warmupMs }) {
  const first = new Date(from - warmupMs);
  const out = [];
  for (let at = Date.UTC(first.getUTCFullYear(), first.getUTCMonth() - 1, 1); ; ) {
    const month = monthOf(at);
    if (month > monthOf(to)) break;
    out.push(month);
    const next = new Date(at);
    at = Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1);
  }
  return out;
}

// Reads `month` of one host from `held.offset` (or from 0 when `held` is undefined) to the end of the last whole line: the new `{offset, entries}`,
// which shares `held.entries` (appended to). Nothing is stored until the whole read succeeded, so a throw leaves the cache as it was.
async function readMonth({ host, root, env, hostId, month, held, log, chunkBytes }) {
  const reader = openReader({
    host, root, env, start: held === undefined ? null : { month, offset: held.offset }, fromMonth: month, toMonth: month, accept: event => FOLD_SET.has(event.event), log,
    ...(hostId === undefined ? {} : { hostId }), ...(chunkBytes === undefined ? {} : { chunkBytes }),
  });
  const fresh = [];
  for (let entry = await reader.peek(); entry !== null; entry = await reader.peek()) fresh.push(reader.take());
  const at = reader.position();
  if (at === null) return null;
  const entries = held === undefined ? fresh : held.entries;
  if (held !== undefined) for (const entry of fresh) entries.push(entry);
  return { offset: at.offset, entries };
}

async function advanceMonths({ cache, host, root, env, hostId, months, log, chunkBytes }) {
  let state = cache.hosts.get(host);
  if (state === undefined) cache.hosts.set(host, state = new Map());
  const positions = {};
  const parts = [];
  for (const month of months) {
    let size;
    try { size = (await stat(join(root, `${month}.jsonl`))).size; } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') { state.delete(month); continue; }
      throw error;
    }
    let held = state.get(month);
    if (held !== undefined && size < held.offset) { state.delete(month); held = undefined; }
    if (held === undefined || size > held.offset) {
      let next;
      for (;;) {
        try {
          next = await readMonth({ host, root, env, hostId, month, held, log, chunkBytes });
          break;
        } catch (error) {
          // The stored position is gone: read that month again from the start. Anything else leaves the month unread, so the next request rebuilds it.
          state.delete(month);
          if (held !== undefined && vanished(error)) { held = undefined; continue; }
          throw error;
        }
      }
      if (next === null) { state.delete(month); continue; }
      state.set(month, next);
      held = next;
    }
    positions[month] = held.offset;
    parts.push({ month, list: held.entries, count: held.entries.length });
  }
  return { positions, parts };
}

// One host's months advanced to the end of their logs as of now: `{positions: {month: offset}, parts}` (`parts` the kept entries to read, as of the
// end of this refresh). Serialized per host: a refresh starts when the previous one is done, so two requests never read the same bytes twice.
function refresh({ cache, host, root, env = process.env, hostId, months, log = () => {}, chunkBytes }) {
  const previous = cache.chains.get(host) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(() => advanceMonths({ cache, host, root, env, hostId, months, log, chunkBytes }));
  cache.chains.set(host, run);
  return run;
}

// `{month: offset}` for the months asked, after reading only what each one gained since the last call. A month that grew is read from its offset; one
// that is shorter than its offset, or whose offset is no longer a line start, is read again from 0; one that is gone is dropped. The new offset is the
// reader's `position()`, so a torn last line is read again once it is whole.
export async function refreshMonths(options) {
  return (await refresh(options)).positions;
}

// The answer for one window: `{window: {from, to}, checked_at, partial, synced_through, cached, positions, targets}`, `targets` as `buildSample` lists
// them with `starved`, `pending` and `contention_ms` added (see `sideProducts`). Times are ISO text; `window` is floored to the minute.
//   window   `{from, to}` (ms or ISO)                target   `{kind, id}` or none (every Pool and Resource)
//   registry the Registry document, or a function of it (read once the window is known)
//   poolSize the emulator Pool's size on this host (a throw is the size 0, with one `HUB_API_CAPACITY_POOL` line)
//   finish   `finish(target, {turn})` -> the target the memo keeps (default: the target). It is the seam the replay plugs into: it may be async and
//            may `await turn()` between its own traces.
// The window's peers are covered first (the same step `/history` takes), each host's months are advanced, then the targets are built one at a time with
// a turn of the event loop before each. The finished targets are memoized by `(target, from, to, the positions read, registry.rev, emulator size)`, so
// an unchanged log answers `cached: true` without reading a month again. `partial` and `synced_through` are never memoized.
export async function capacitySample({
  cache, own, env = process.env, window, target, registry, policy, poolSize = () => emulatorPool(env, { service: true }), hostId, now = Date.now, signal,
  peers, replicas, history, transport, contact = () => {}, failure = () => {}, log = () => {}, chunkBytes, finish = built => built,
}) {
  const from = floorMinute(msOf(window?.from));
  const to = floorMinute(msOf(window?.to));
  if (!finite(from) || !finite(to)) throw new TypeError('capacitySample needs a window {from, to}');
  const at = now();
  const records = typeof registry === 'function' ? registry() : registry;
  const { through, partial } = await coverPeers({ own, env, windowEnd: to, at, peers, replicas, history, transport, now, signal, contact, failure, log });
  if (signal?.aborted === true) throw abortError(signal);

  const months = monthsFor({ from, to, warmupMs: policy.capacity.warmup_h * HOUR_MS });
  const refreshed = await Promise.all(HOST_KEYS.map(host => refresh({
    cache, host, root: host === own ? eventDir(env) : replicaDir(env, host), env, hostId: host === own ? hostId : undefined, months, log, chunkBytes,
  })));
  if (signal?.aborted === true) throw abortError(signal);
  const positions = Object.fromEntries(HOST_KEYS.map((host, index) => [host, refreshed[index].positions]));

  let size = 0;
  try { size = poolSize(); } catch (error) {
    try { log(`HUB_API_CAPACITY_POOL ${oneLine(error)}`); } catch { /* a broken log never changes an answer */ }
  }
  const emulatorSize = Number.isSafeInteger(size) && size > 0 ? size : 0;

  const key = JSON.stringify([target === undefined || target === null ? 'all' : `${target.kind}/${target.id}`, from, to, positions, records?.rev ?? null, emulatorSize]);
  const served = {
    window: { from: iso(from), to: iso(to) },
    checked_at: iso(at),
    partial,
    synced_through: Object.fromEntries(HOST_KEYS.map(host => [host, through[host] === null || through[host] === undefined ? null : iso(through[host])])),
  };
  const memoized = cache.memo.get(key);
  if (memoized !== undefined) {
    // A hit is the most recent use: the memo evicts the least recently used answer.
    cache.memo.delete(key);
    cache.memo.set(key, memoized);
    return structuredClone({ ...served, cached: true, positions, targets: memoized });
  }

  const entries = [];
  for (const { parts } of refreshed) for (const { list, count } of parts) for (let index = 0; index < count; index += 1) entries.push(list[index]);
  const prepared = prepareSample(entries, { registry: records, window: { from, to }, policy, emulatorSize, target });
  const targets = [];
  for (const entry of prepared.wanted) {
    await turn();
    if (signal?.aborted === true) throw abortError(signal);
    const built = { ...prepared.build(entry), ...prepared.side(entry) };
    targets.push(await finish(built, { turn }));
  }
  // Cloned first: a `finish` output that cannot be cloned throws here and stores nothing.
  const answer = structuredClone({ ...served, cached: false, positions, targets });
  cache.memo.set(key, targets);
  while (cache.memo.size > MEMO_MAX) cache.memo.delete(cache.memo.keys().next().value);
  return answer;
}
