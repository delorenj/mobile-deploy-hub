// The v1c signals (Epic 11, Story 11.2, AD-57): the pure half of the hub's judgements. No fs, no clock, no network, no thresholds of
// its own. Today it holds only `claimantOf` — the Claimant of any `statusView` waiter row, so a row of this pin, a pushed view or an
// older pin that never wrote `claimant_kind` all read the same way; Story 11.6 adds `signals`, `isStarving` and `pendingOpen` here,
// and Epic 12's capacity fold will import those predicates rather than restate them.
//
// The split is deliberate: the row carries only what its ticket recorded, so the view stays a faithful copy of disk, and every
// fallback lives here, once.
import { ticketKind } from '../ci/lib/lock.mjs';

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
