// A service's Reachability readings (AD-35): the cache a host's API serves from and the one rule for refreshing it. Generic over the
// host's own probe, so the Hub API passes the adb one (claims.phoneReadings) and the Host Agent (Epic 7) passes its devicectl one and
// gets the same behaviour.
//
// `read(records, {at, refresh})` is synchronous and never waits for a probe: it answers every record from the cache (the served form,
// `serve`) and, when an own-host phone's reading is missing or stale, starts ONE async refresh (at most one in flight). `at` (ms)
// replaces the cache's own `now()` for that read: a live track reading is stamped at it and every served age is computed at it, so a
// caller pinning a render to one instant (Story 11.7's `/status`) reads the cache as of that instant. `refresh: false` serves the
// cache without starting a background probe (the status render is read-only: a probe would write `reachability` events). The only
// thing that starts a refresh is a read: there is no timer here (tools/clock.test.mjs). A refresh stores what the probe said and
// writes one `reachability` event per state that differs from the last this cache logged (the Event Log's one appender is lock.mjs's
// `noteReachability`). A probe or note that throws is one `HUB_API_REACHABILITY_FAILED` line on `log` and never reaches a request.
//
// The track socket (Story 8.3, AD-35) is the second writer of this cache and shares its `logged` map, so the Event Log still has one
// writer per state change. `track(entries, {at})` stores `source: 'track'` readings for the Resources it names and marks them live;
// `read()` serves a live reading as current, stamped at the read's own `now` (the socket pushes every change, so a silent one means the
// state still holds; the stamp is derived when served and never stored), and a live reading never starts a probe. A probe never
// overwrites a live reading. `trackLost({at})` (the socket closed) writes one `reachability` event per live id, `to: 'unknown'`, drops
// those readings and clears the live set, so the next read probes. Nothing here opens a socket or starts a timer.
//
// A pushing host is the third writer (Story 9.5, AD-49): `remote(entries, {at})` stores what a Host Agent's push carried for the Resources
// on its host, each `receive`d on this service's clock (`at`), so a reader's clock and the sender's never decide how old one looks. A pushed
// reading is never probed, never live and never written to the Event Log: only a host's own service logs a `reachability` event.
//
// How long a state has held (Story 11.5, AD-59): every own reading is served with `since`, from `foldSince` (tools/registry/reachability.mjs)
// over this host's own Event Log. `prime()` (memoized, never rejects, started once after the bind) reads the own log from its oldest month
// to the end position fixed when it starts, through `openReader` (256 KiB chunks, the event loop yields between two); each own write this
// cache makes is folded when it succeeds (its `ts` is the instant of the write), and the ones made while priming wait and fold after
// it, in order, so no line is folded twice. An own reading's `since` is null while priming. `own(records, hostKey)` is the seam that chooses
// which records this cache probes and logs (phones on this host by default; the Host Agent passes its lanes), and `probe(records)` takes
// them. `observe(entries, {at})` is the request path's way in: `{id, state}` stored as probe readings, one event per change.
//
// The deploy path never imports this directory (tools/deploy-path.test.mjs).
import { readdirSync } from 'node:fs';
import { eventDir, eventsEnd } from '../ci/lib/events.mjs';
import { noteReachability } from '../ci/lib/lock.mjs';
import { sleep as realSleep } from '../ci/lib/pause.mjs';
import { hostKey as realHostKey, phoneReadings, phonesOf } from '../device/claims.mjs';
import { isAndroidDevice } from '../registry/match.mjs';
import { foldSince, isReachability, present, receive, serve, sinceOf, stamp } from '../registry/reachability.mjs';
import { openReader } from './history.mjs';

const MONTH_FILE = /^(\d{4}-(?:0[1-9]|1[0-2]))\.jsonl$/;
const defaultOwn = (records, key) => records.filter(record => isAndroidDevice(record) && record.host === key);

const oneLine = value => String(value?.message ?? value).replace(/\s+/g, ' ').trim();

// The context the Claims library's read-only device calls take (`phoneReadings`, `discover`), from a service context's seams.
export function deviceCtx(ctx = {}) {
  const env = ctx.env ?? process.env;
  const { adbWire, inventory, devicectl, adbQuery, processStart, liveStart, devices } = ctx;
  const warn = line => { try { ctx.log?.err?.(line); } catch { /* a broken log seam never changes an answer */ } };
  return { env, timing: { sleep: ctx.sleep ?? realSleep, now: ctx.now ?? Date.now }, adbWire, inventory, devicectl, adbQuery, processStart, liveStart, devices, warn };
}

// `log` is a line function, or the service's `{out, err}` pair (its `err` is used).
const lineLog = log => (typeof log === 'function' ? log : typeof log?.err === 'function' ? log.err : () => {});

export function createReadings({ env = process.env, policy, now = Date.now, hostId, log, hostKey, probe, own: ownOf = defaultOwn, chunkBytes, note = noteReachability, ...seams } = {}) {
  const say = lineLog(log);
  const failed = error => { try { say(`HUB_API_REACHABILITY_FAILED ${oneLine(error)}`); } catch { /* the log is best effort */ } };
  const keyOf = () => (typeof hostKey === 'function' ? hostKey : realHostKey)({ env });
  const ask = probe ?? (records => phoneReadings(phonesOf(records), deviceCtx({ env, now, log: { err: say }, ...seams })));
  const stored = new Map();    // Resource id -> stored reading
  const logged = new Map();    // Resource id -> the last state this cache wrote an event for
  const live = new Set();      // Resource ids the track socket is reporting on right now
  let inflight = null;
  let runs = new Map();        // Resource id -> {state, since, gap}: the run fold of this host's own log (foldSince)
  let phase = 'idle';          // idle (never primed), priming, primed
  let buffered = [];           // the events written while priming, folded after it
  let priming = null;

  const hostKeyOrNull = () => { try { return keyOf() ?? null; } catch { return null; } };

  // Writes one `reachability` event when `state` differs from the last this cache logged (the one rule for the probe and the socket;
  // `always` is a loss of the socket, which is written for every live id).
  // `at` (ms) is the instant the reading was taken (`checked_at`). The event's `ts` is the instant of the write, so the own log's `ts` never
  // goes backwards behind a slow probe; the fold takes the same instant.
  function noteChange(id, state, at, reason, { always = false } = {}) {
    if (!always && logged.get(id) === state) return;
    const written = now();
    const noted = note({ resource: id, from: logged.get(id) ?? null, to: state, checked_at: at, reason }, { env, now: () => written, hostId, log: say });
    if (noted !== true) return;
    logged.set(id, state);
    const event = { event: 'reachability', resource: id, from: null, to: state, ts: new Date(written).toISOString() };
    if (phase === 'priming') buffered.push(event);
    else foldSince(runs, event);
  }

  // Reads the own log once into the run fold. Never rejects.
  function prime() {
    if (priming !== null) return priming;
    let until = null;
    let dir;
    try {
      dir = eventDir(env);
      const months = readdirSync(dir).map(name => MONTH_FILE.exec(name)?.[1]).filter(month => month !== undefined).sort();
      const last = months.at(-1);
      if (last !== undefined) until = { month: last, offset: eventsEnd({ env, month: last }) };
    } catch (error) { if (error?.code !== 'ENOENT') failed(error); }
    // Everything this cache wrote before now is before `until` and is read back; what it writes from here on is buffered.
    runs = new Map();
    phase = 'priming';
    priming = (async () => {
      try {
        if (until !== null) {
          const reader = openReader({
            host: 'own', root: dir, env, accept: event => event?.event === 'reachability',
            ...(hostId === undefined ? {} : { hostId }), ...(chunkBytes === undefined ? {} : { chunkBytes }), log: say,
          });
          for (let entry = await reader.peek(); entry !== null; entry = await reader.peek()) {
            if (entry.month > until.month || (entry.month === until.month && entry.offset >= until.offset)) break;
            foldSince(runs, reader.take().event);
          }
        }
      } catch (error) { failed(error); }
      phase = 'primed';
      const waiting = buffered;
      buffered = [];
      for (const event of waiting) foldSince(runs, event);
    })();
    return priming;
  }

  async function refresh(own) {
    // Stamped when adb was asked, not when it answered: a slow probe must not make its reading look fresher than it is.
    const at = now();
    let states;
    try { states = await ask(own); } catch (error) { failed(error); return; }
    for (const record of own) {
      try {
        const state = states?.get?.(record.name) ?? states?.get?.(record.id);
        if (!isReachability(state)) continue;
        if (live.has(record.id)) continue;   // the socket's word is newer than a probe that started before it
        if (stored.get(record.id)?.received_at > at) continue;   // a reading stored after this probe started (`observe`) is newer
        const reading = { ...stamp(state, { checkedAt: at, receivedAt: at }), source: 'probe' };
        stored.set(record.id, reading);
        noteChange(record.id, state, at, 'probe');
      } catch (error) { failed(error); }
    }
  }

  // `refresh` is renamed in the destructure: the probe runner below is the module's own `refresh`.
  function read(records = [], { at = now(), refresh: mayProbe = true } = {}) {
    const maxAgeS = policy?.registry?.reachability_max_age_s;
    const key = hostKeyOrNull();
    const served = new Map();
    let mine = [];
    try { mine = key === null ? [] : ownOf(records, key) ?? []; } catch (error) { failed(error); }
    const ownIds = new Set(mine.map(record => record.id));
    const own = [];
    let needed = false;
    for (const record of records) {
      const isLive = live.has(record.id) && stored.has(record.id);
      // A live reading is as old as this read: the socket would have said otherwise.
      const reading = isLive ? { ...stamp(stored.get(record.id).state, { checkedAt: at, receivedAt: at }), source: 'track' } : stored.get(record.id) ?? null;
      const row = serve(reading, { now: at });
      if (ownIds.has(record.id)) {
        // An own reading's `since` is this host's own fold; null while it is still being read from the log.
        row.since = phase === 'priming' ? null : sinceOf(runs, record.id, row.state);
        served.set(record.id, row);
        own.push(record);
        if (!isLive && present(reading, { now: at, maxAgeS }).stale) needed = true;
      } else served.set(record.id, row);
    }
    if (mayProbe && needed && inflight === null) {
      inflight = refresh(own).catch(failed).finally(() => { inflight = null; });
    }
    return served;
  }

  // The socket's listing, mapped: `entries` are `{id, state}` (a Resource id and its Reachability) for the own-host phones it covers.
  // Ids the socket no longer covers (a retired Resource) stop being live and fall back to the probe.
  function track(entries = [], { at = now() } = {}) {
    const covered = new Set();
    for (const entry of entries) {
      try {
        if (!isReachability(entry?.state)) continue;
        const reading = { ...stamp(entry.state, { checkedAt: at, receivedAt: at }), source: 'track' };
        stored.set(entry.id, reading);
        covered.add(entry.id);
        live.add(entry.id);
        noteChange(entry.id, entry.state, at, 'track');
      } catch (error) { failed(error); }
    }
    for (const id of [...live]) if (!covered.has(id)) { live.delete(id); stored.delete(id); }
  }

  // The request path's way in (Story 11.5): `entries` are `{id, state}` for own Resources whose state was seen on a request. Each is stored as a probe
  // reading taken at `at`, with one event per change; a Resource the track socket reports live is skipped (its word is current).
  function observe(entries = [], { at = now() } = {}) {
    for (const entry of entries) {
      try {
        if (!isReachability(entry?.state) || live.has(entry.id)) continue;
        stored.set(entry.id, { ...stamp(entry.state, { checkedAt: at, receivedAt: at }), source: 'probe' });
        noteChange(entry.id, entry.state, at, 'probe');
      } catch (error) { failed(error); }
    }
  }

  // The socket closed: nobody is watching any more. One event per live id (`to: 'unknown'`), then the readings go and the next read probes.
  function trackLost({ at = now() } = {}) {
    for (const id of [...live]) {
      try { noteChange(id, 'unknown', at, 'track-lost', { always: true }); } catch (error) { failed(error); }
      stored.delete(id);
    }
    live.clear();
  }

  // A pushed host's readings: `entries` are `{id, served}` (a Resource id and its reading in the served form). `receive` re-stamps each one with
  // `at`; a reading nobody could take (`unknown`) drops the stored one, so the row reads as missing again. A Resource this service tracks live
  // is never overwritten (it is on this host: nothing pushes for it).
  function remote(entries = [], { at = now() } = {}) {
    for (const entry of entries) {
      try {
        if (live.has(entry.id)) continue;
        const reading = receive(entry.served, { now: at });
        if (reading === null) stored.delete(entry.id);
        else stored.set(entry.id, reading);
      } catch (error) { failed(error); }
    }
  }

  return { read, track, trackLost, remote, observe, prime, ready: () => priming ?? Promise.resolve(), settled: () => inflight ?? Promise.resolve() };
}
