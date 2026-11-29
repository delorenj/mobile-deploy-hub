// The pending fold (Story 11.4, AD-58, FR-20, FR-30): which `delivery-pending` timeouts are still owed, kept in memory and
// folded from this host's own Event Log. A deploy that times out behind a busy device writes a `timeout` event with
// `reason: delivery-pending`; that opens a pending entry. The entry closes only at a matching `delivered` (the catch-up's,
// or a confirmed person's, install of a build of the same repo whose run is at least the entry's), a same-repo `refused`
// (the device runs something newer: the pending build will never be installed), or a same-repo deploy `acquire` (a new
// deploy of the repo took the device, superseding the old delivery). Nothing else closes one: no `hub-job` acquire, no
// time, no `latest.json` read — "pending" never silently means "forgotten".
//
// The fold reads the own log only, and only through openReader (256 KiB chunks, a setImmediate between two): never a
// replica, never a file write, never `coverPeers` or `/agent/sync`, and it starts no timer. It primes once after the
// service starts, over `signals.pending_lookback_days` of the log up to the change feed's tail position, and then the
// feed's re-read advances it over the same new own-log lines it sends as `event` frames, before the status render
// (changes.mjs). The state lives in memory only; a restart re-primes from the log.
//
// The open/close rules themselves are owned by tools/registry/signals.mjs (Story 11.6, AD-58): one rule for the fold,
// `pendingOpen` and Epic 12's capacity fold, and `registry/` never imports `hub-api/`. This module imports them and
// re-exports both names, so every existing importer keeps working.
import { eventDir } from '../ci/lib/events.mjs';
import { closesPending, opensPending } from '../registry/signals.mjs';
import { openReader } from './history.mjs';

export { closesPending, opensPending };

const DAY_MS = 24 * 3600_000;
const oneLine = value => String(value?.message ?? value).replace(/\s+/g, ' ').trim();
// One open entry per (lock, repo, run); JSON keeps the parts apart, so `o/app1` + `00` is never `o/app` + `100`.
const keyOf = (lock, repo, run) => JSON.stringify([lock, repo, run]);

// Folds one log line (`{id, event}`) into `open` (a Map, mutated), in log order. A second opener with an open key keeps
// the first entry. `host` is the Hub API's host key, or null when it cannot be read; `id` is the opener's event id
// (`<host_id>/<month>/<offset>`). Entry shape (AD-57; Story 11.7 serves it):
// {host, event_id, at, lock, resource, repo, run, job, holds, holds_more, blocked_by}.
export function foldPending(open, { id, event }, { host = null } = {}) {
  if (opensPending(event)) {
    const key = keyOf(event.lock, event.claimant.repo, String(event.claimant.run));
    if (!open.has(key)) {
      open.set(key, {
        host: host ?? null,
        event_id: id ?? null,
        at: typeof event.ts === 'string' ? event.ts : null,
        lock: event.lock,
        resource: event.resource ?? null,
        repo: event.claimant.repo,
        run: String(event.claimant.run),
        job: event.claimant.job ?? null,
        holds: Array.isArray(event.holds) ? event.holds : null,
        holds_more: Number.isInteger(event.holds_more) && event.holds_more > 0 ? event.holds_more : 0,
        blocked_by: typeof event.blocked_by === 'string' ? event.blocked_by : null,
      });
    }
    return;
  }
  for (const [key, entry] of [...open]) {
    if (closesPending(entry, event)) open.delete(key);
  }
}

// The one pending fold of a Hub API service: `{prime, advance, list, primed}`. `prime({until})` reads the own event dir
// from the month of `now - signals.pending_lookback_days` up to (never including) `until`, the change feed's tail start
// position (`{month, offset}`; null reads to the end of the log), and folds only events whose `ts` is at or after that
// instant — the tail folds the rest, so no line is folded twice and none is skipped. Entries handed to `advance` before
// priming ends are buffered and folded after it, in order. A prime failure is one `HUB_API_PENDING_FAILED <why>` line,
// leaves the fold empty and primed, and never stops the feed. `list()` returns copies sorted by `at`, then `event_id`.
export function createPending({ env = process.env, policy, now = Date.now, hostId, host, log = () => {}, chunkBytes } = {}) {
  const open = new Map();
  let buffered = [];
  let done = false;

  // The Hub API's host key, or null when it cannot be read (a host key failure never fails the fold).
  const hostKey = () => {
    try {
      const key = typeof host === 'function' ? host() : host;
      return typeof key === 'string' && key !== '' ? key : null;
    } catch { return null; }
  };
  const foldEntry = entry => foldPending(open, entry, { host: hostKey() });

  async function prime({ until = null } = {}) {
    try {
      const fromMs = now() - policy.signals.pending_lookback_days * DAY_MS;
      const reader = openReader({
        host: 'own', root: eventDir(env), env, fromMonth: new Date(fromMs).toISOString().slice(0, 7), accept: () => true,
        ...(hostId === undefined ? {} : { hostId }), ...(chunkBytes === undefined ? {} : { chunkBytes }), log,
      });
      for (let entry = await reader.peek(); entry !== null; entry = await reader.peek()) {
        // The tail owns [until, …): stop before the first line at or past it.
        if (until !== null && (entry.month > until.month || (entry.month === until.month && entry.offset >= until.offset))) break;
        const { id, event } = reader.take();
        const ts = Date.parse(event.ts);
        if (Number.isFinite(ts) && ts >= fromMs) foldEntry({ id, event });
      }
    } catch (error) {
      open.clear();
      try { log(`HUB_API_PENDING_FAILED ${oneLine(error)}`); } catch { /* a broken log never stops the feed */ }
    }
    done = true;
    const waiting = buffered;
    buffered = [];
    for (const entry of waiting) foldEntry(entry);
  }

  return {
    prime,
    advance(entries) {
      if (!done) { buffered.push(...entries); return; }
      for (const entry of entries) foldEntry(entry);
    },
    list() {
      // A null `at` or `event_id` sorts as '' (first), so the order stays total.
      const cmp = (x, y) => { const [p, q] = [x ?? '', y ?? '']; return p < q ? -1 : p > q ? 1 : 0; };
      return [...open.values()]
        .map(entry => ({ ...entry, holds: Array.isArray(entry.holds) ? [...entry.holds] : entry.holds }))
        .sort((a, b) => cmp(a.at, b.at) || cmp(a.event_id, b.event_id));
    },
    primed: () => done,
  };
}
