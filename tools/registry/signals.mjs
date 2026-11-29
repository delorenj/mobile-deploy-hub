// The v1c signals (Epic 11, Stories 11.2 and 11.6; AD-50, AD-57, AD-58, AD-59): the pure half of the hub's judgements, and the one owner of
// every rule a v1c reading needs. No fs, no network, no timer, no clock beyond the `at` a caller hands `isStarving`, and no thresholds
// of its own: every threshold is read from the `policy` argument, as `policy.signals.<key>` with no default, so a policy without the
// block throws a TypeError rather than silently judging by a copied constant. Inputs are never mutated and every output is a fresh
// object; `signals` returns the same deep-equal answer for the same inputs.
//
// What lives here:
//   - `claimantOf` (Story 11.2): the Claimant of any `statusView` waiter row, so a row of this pin, a pushed view or an older pin
//     that never wrote `claimant_kind` all read the same way;
//   - the starving rule (`STARVING_KINDS`, `canStarve`, `starvingAt`, `isStarving`) and the pending open/close rules
//     (`opensPending`, `closesPending`, moved verbatim out of hub-api/pending.mjs so `pendingOpen` and Epic 12's capacity fold never
//     restate them and `registry/` never imports `hub-api/`; pending.mjs re-exports both names);
//   - `signals(views, readings, registry, pending, stale, policy)`: the one function that turns `/status`'s inputs into
//     `{starving, pending, away, retire}` — who is starving, which deliveries are still owed, which devices have been away too long
//     and which runtime Resources have been absent long enough to suggest retiring. Story 11.7 wires it into the status render.
//
// The split is deliberate: the row carries only what its ticket recorded, so the view stays a faithful copy of disk, and every
// fallback lives here, once.
import { ticketKind } from '../ci/lib/lock.mjs';
import { retirement } from './match.mjs';
import { isIsoTime } from './reachability.mjs';

const MIN_MS = 60_000;
const DAY_MS = 24 * 3600_000;

// The keys of every Claimant `claimantOf` returns, in their order.
export const CLAIMANT_KEYS = Object.freeze(['kind', 'holder', 'repo', 'run']);

// The Claimant of a waiter row, as a fresh object `{kind, holder, repo, run}` in that order, never a string. `kind` is:
//   1. the row's `claimant_kind`, when it is a non-empty string (junk — a number, an empty string — is no value);
//   2. else, for a non-Lease row, eventOf's rule on the row's `kind`: 'hub-job' stays 'hub-job', anything else is 'deploy';
//   3. else null — a Lease row with no `claimant_kind` (a v1.2.46 ticket's, or a row from a pin that never wrote the field) says
//      nothing about who waits, and is never guessed 'agent' here.
// A row is a Lease row when `ticketKind(row)` is 'lease' (a missing, null or empty `kind` included): lock.mjs owns that rule.
// `holder`, `repo` and `run` come from the row, a missing value read as null.
export function claimantOf(row) {
  const recorded = typeof row?.claimant_kind === 'string' && row.claimant_kind !== '' ? row.claimant_kind : null;
  const kind = recorded ?? (ticketKind(row) === 'lease' ? null : row.kind === 'hub-job' ? 'hub-job' : 'deploy');
  return { kind, holder: row?.holder ?? null, repo: row?.repo ?? null, run: row?.run ?? null };
}

// ---- starving (AD-57) ----

// The Claimant kinds that can starve: a deploy, an agent or a person waiting. A hub-job never starves (the catch-up's retries are
// the hub's own), and a Claimant of unknown kind (an old-pin Lease row) is never guessed into the set.
export const STARVING_KINDS = Object.freeze(['deploy', 'agent', 'person']);

// Whether a Claimant (`{kind}` as `claimantOf` returns it) can starve.
export const canStarve = claimant => STARVING_KINDS.includes(claimant?.kind);

// When a waiter that has waited `since` (ISO) crosses the starvation threshold: `since + policy.signals.starvation_wait_min`
// minutes, ISO; null when `since` is not a time (AD-59: a state with no event yet has `since: null` and is never flagged).
export function starvingAt(since, policy) {
  if (!isIsoTime(since)) return null;
  return new Date(Date.parse(since) + policy.signals.starvation_wait_min * MIN_MS).toISOString();
}

// Whether `{claimant, since}` is starving at `at` (ms or ISO): it can starve, its `since` is a time, and `at` has reached its
// `starvingAt`. A reader flags a served `starving` entry by comparing its own `now` with `starving_at`; this predicate is the
// same comparison, exported so Epic 12's capacity fold never restates it.
export function isStarving({ claimant, since } = {}, at, policy) {
  if (!canStarve(claimant)) return false;
  const threshold = starvingAt(since, policy);
  if (threshold === null) return false;
  const ms = typeof at === 'number' ? at : Date.parse(at);
  return Number.isFinite(ms) && ms >= Date.parse(threshold);
}

// ---- the pending open/close rules (Story 11.4, AD-58; moved here verbatim from hub-api/pending.mjs, which re-exports them) ----

const digits = value => typeof value === 'string' && /^\d+$/.test(value);

// True when an event opens a pending entry: a `timeout` with `reason: delivery-pending` on a named lock, whose claimant
// names a repo and a digit run (the same keys `deliveryPendingEvent` matches on). An `ios-lane-contention` timeout, a
// `deadline` or `catchup-idle` one, and a Lease's timeout never open one.
export function opensPending(event) {
  return event?.event === 'timeout' && event?.reason === 'delivery-pending'
    && typeof event?.lock === 'string'
    && typeof event?.claimant?.repo === 'string'
    && digits(event?.claimant?.run);
}

// True when an event closes the entry, judged against every open entry on the event's lock by the caller: a `delivered`
// of the same repo whose run (digits, compared as BigInt) is at least the entry's, a `refused` of the same repo, or a
// deploy `acquire` of the same repo. A `hub-job` acquire never closes one.
export function closesPending(entry, event) {
  if (event?.lock !== entry.lock) return false;
  if (event.event === 'delivered') {
    return event.delivery?.repo === entry.repo && digits(event.delivery?.run) && digits(entry.run)
      && BigInt(event.delivery.run) >= BigInt(entry.run);
  }
  if (event.event === 'refused') return event.delivery?.repo === entry.repo;
  if (event.event === 'acquire') return event.claimant?.kind === 'deploy' && event.claimant?.repo === entry.repo;
  return false;
}

// True when no event of the iterable `events` closes `entry` — the fold's open question, asked of events the fold itself did
// not see (Epic 12's capacity fold).
export function pendingOpen(entry, events) {
  for (const event of events) if (closesPending(entry, event)) return false;
  return true;
}

// ---- signals ----

const isoOf = value => new Date(Date.parse(value)).toISOString();

// One pending fold entry as a signal serves it: the fold's own keys, copied (`holds` deep-copied, `holds_more` read as the fold
// writes it: a positive integer, else 0), missing values null.
const pendingEntry = entry => ({
  host: entry?.host ?? null,
  event_id: entry?.event_id ?? null,
  at: entry?.at ?? null,
  lock: entry?.lock ?? null,
  resource: entry?.resource ?? null,
  repo: entry?.repo ?? null,
  run: entry?.run ?? null,
  job: entry?.job ?? null,
  holds: Array.isArray(entry?.holds) ? structuredClone(entry.holds) : entry?.holds ?? null,
  holds_more: Number.isInteger(entry?.holds_more) && entry.holds_more > 0 ? entry.holds_more : 0,
  blocked_by: entry?.blocked_by ?? null,
});

// The reading `readings` holds for a Resource id: `readings` is the served form (`readingsFor`'s Map), or a plain object keyed
// by id. A missing one is null.
const readingOf = (readings, id) => (readings instanceof Map ? readings.get(id) : readings?.[id]) ?? null;

// The one pure judgement (AD-50, AD-57, AD-58, AD-59): `signals(views, readings, registry, pending, stale, policy)` returns
// `{starving, pending, away, retire}`, fresh objects, every time ISO text. A signal is listed as soon as its condition starts
// and carries the absolute time it crosses its threshold; a reader flags when its own `now` reaches that time (no hub timer).
//   - `views`: `{<host key>: statusView}` as `/status.hosts` carries it (own and pushed); null or missing reads as `{}`.
//   - `readings`: a Map (or plain object) of Resource id to a served reading (`{state, source, checked_at, since}`).
//   - `registry`: a registry document `{resources: [...]}` or a resources array (stored or served records).
//   - `pending`: the pending fold's `list()` entries.
//   - `stale`: `/status.stale`, `{<host>: {since, unreachable}}`; null reads as `{}`.
//
// Starving: for each host key in `views` order and each waiter row in order, every row whose Claimant can starve, whose ticket
// is not dead (`stale` true: the process is gone, nobody waits behind it) and whose `since` is a time. No host gate: an
// unreachable or stale host's waiters stay listed under their host.
//
// Away and retire read the same live records (registry order, `retirement(record) === null`), skip a record whose host is
// marked unreachable (`stale.<host>.unreachable` non-null; time-only staleness omits nothing) and judge the record's one
// reading. Away: `offline` or `absent`, a source that is not `host` (host silence is not away) and a `since` that is a time,
// flagged at `since + policy.signals.away_flag_min` minutes. Retire: the same, but only a runtime record (`seeded: false`)
// reading `absent`, suggested at `absent_since + policy.signals.retire_suggest_absent_days` days. A reading with no time is
// omitted from both, never served with a null threshold time.
export function signals(views, readings, registry, pending, stale, policy) {
  // Read up front: a policy without the block throws here, for every input, rather than only when a list is non-empty.
  const awayMin = policy.signals.away_flag_min;
  const retireDays = policy.signals.retire_suggest_absent_days;

  const starving = [];
  for (const [host, view] of Object.entries(views ?? {})) {
    for (const row of Array.isArray(view?.waiters) ? view.waiters : []) {
      if (row?.stale === true) continue;
      const claimant = claimantOf(row);
      if (!canStarve(claimant) || !isIsoTime(row?.since)) continue;
      const since = isoOf(row.since);
      starving.push({
        host,
        resource: row?.resource ?? null,
        pool: row?.pool ?? null,
        lock: row?.lock ?? null,
        lease_id: row?.lease_id ?? null,
        request: row?.request ?? null,
        claimant,
        since,
        starving_at: starvingAt(since, policy),
      });
    }
  }

  const away = [];
  const retire = [];
  const records = Array.isArray(registry) ? registry : (Array.isArray(registry?.resources) ? registry.resources : []);
  for (const record of records) {
    if (retirement(record) !== null) continue;
    const unreachable = stale?.[record?.host]?.unreachable;
    if (unreachable !== null && unreachable !== undefined) continue;
    const reading = readingOf(readings, record?.id);
    if (!isIsoTime(reading?.since) || reading.source === 'host') continue;
    const since = isoOf(reading.since);
    const viewAt = isIsoTime(reading.checked_at) ? isoOf(reading.checked_at) : null;
    if (reading.state === 'offline' || reading.state === 'absent') {
      away.push({
        host: record.host ?? null,
        resource: record.id ?? null,
        state: reading.state,
        since,
        flag_at: new Date(Date.parse(since) + awayMin * MIN_MS).toISOString(),
        view_at: viewAt,
      });
    }
    if (record.seeded === false && reading.state === 'absent') {
      retire.push({
        host: record.host ?? null,
        resource: record.id ?? null,
        absent_since: since,
        suggest_at: new Date(Date.parse(since) + retireDays * DAY_MS).toISOString(),
        view_at: viewAt,
      });
    }
  }

  return { starving, pending: (pending ?? []).map(pendingEntry), away, retire };
}
