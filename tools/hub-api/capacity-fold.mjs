// The demand sample (Story 12.1, FR-19, AD-52): the one definition of demand every Capacity figure reads. It turns Event Log entries (the
// `openReader` entry shape `{host, month, offset, event}`) plus the Registry into, per target (a Pool or a Resource), trace records
//   {host, key, class, member, arrival_ms, deadline_ms, start_ms, end_ms, outcome, hold_ms}
// with the exclusions it left out (counted), the membership as of the window's end and the method notes. `class` is `pinned` (a request for
// one lock), `flexible` (a request any member of the Pool could serve) or `fixed` (a block on a lane that is not demand: a hub-job or
// administrative Hold, or a reservation's grace span). the pure Capacity module of tools/registry (Stories 12.3, 12.4) reads only these records; Story 12.2
// adds the incremental reader, the memo and the side products around this builder, so nothing here reads a file.
//
// Pure: no I/O, no clock, no env, no random. It imports the matcher (AD-33) and the lock-name rule and nothing else. Inputs are never
// mutated, and the same inputs give the same deep-equal answer. Nothing at or after the window's `to` is read (SM-5).
import { resourceOf } from '../ci/lib/lock.mjs';
import { match, parseQuery } from '../registry/match.mjs';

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
export function buildSample(entries, { registry, window, policy, emulatorSize, target } = {}) {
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

  const targets = wanted.map(entry => {
    const members = new Set(entry.members);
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
  });
  return { targets };
}
