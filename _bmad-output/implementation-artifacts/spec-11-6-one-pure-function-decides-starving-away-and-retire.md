---
title: 'One pure function decides starving, away and retire'
type: 'feature'
baseline_revision: 'f5a86444685ac726824b067b61cd9f8ddb9bcec3'
created: '2026-11-28'
status: 'done'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** The hub has every input a v1c judgement needs (waiter rows with `claimant_kind`, the pending fold, readings with `since`, `stale.<host>`, the `signals` policy block), but no single function that turns them into who is starving, what is away and what could be retired. Without one owner, the page, the CLI and the probe would each restate the rules and could disagree (AD-50, AD-57, AD-58, AD-59).

**Approach:** `tools/registry/signals.mjs` gains the pure `signals(views, readings, registry, pending, stale, policy)` plus the predicates `isStarving` and `pendingOpen`. The pending open/close rules move from `tools/hub-api/pending.mjs` into `signals.mjs`, so the predicate has one owner and `pending.mjs` imports it. Story 11.7 wires `signals` into the status render; this story does not.

## Boundaries & Constraints

**Always:**
- Pure: no fs, no network, no timer, no `Date.now()`/`new Date()` without an argument, no env read. Thresholds come only from `policy.signals` (read as `policy.signals.starvation_wait_min`, `policy.signals.away_flag_min`, `policy.signals.retire_suggest_absent_days`, never with a `??`/`||` default: `tools/thresholds.test.mjs` polices the spelling). Inputs are never mutated; outputs are fresh objects.
- Inputs:
  - `views`: `{<host key>: statusView}` as `/status.hosts` carries it (own and pushed); null/missing reads as `{}`.
  - `readings`: a `Map` (or plain object) of Resource id → served reading (`serve`/`receive` form: `state`, `source`, `checked_at`, `since`), as `readingsFor` in `routes.mjs` returns it.
  - `registry`: a registry document `{resources: [...]}` or a resources array (stored or served records).
  - `pending`: the pending fold's `list()` entries.
  - `stale`: `/status.stale`, `{<host>: {since, unreachable}}`; null reads as `{}`.
- Result: `{starving, pending, away, retire}`, every time ISO text.
- **Starving.** Exports `STARVING_KINDS = ['deploy', 'agent', 'person']` (frozen), `canStarve(claimant)` (kind in the set), `starvingAt(since, policy)` (ISO `since + starvation_wait_min` minutes, null when `since` is not a time) and `isStarving({claimant, since}, at, policy)` (true when `canStarve` and `at` (ms or ISO) ≥ `starvingAt`). `signals` lists, for each host key in `views` order and each row of that view's `waiters` in order, every row whose `claimantOf(row)` can starve, whose `stale` is not true and whose `since` is a time: `{host, resource, pool, lock, lease_id, request, claimant, since, starving_at}` (missing values null, `since` normalised to ISO). No host gate: an unreachable or stale host's waiters stay listed.
- **Pending.** `opensPending(event)` and `closesPending(entry, event)` move verbatim (behaviour unchanged) into `signals.mjs`; `pending.mjs` imports them and re-exports both names so its importers and tests keep working. New `pendingOpen(entry, events)`: true when no event of the iterable `events` closes `entry`. `signals` passes each `pending` entry through as a copy with keys `{host, event_id, at, lock, resource, repo, run, job, holds, holds_more, blocked_by}` (`holds` array copied), in the order given.
- **Away.** For each live registry record (`retirement(record) === null`, from `match.mjs`) in registry order: skip it when `stale[record.host]?.unreachable` is non-null (never gated on `stale.<host>.since`); take `readings` for `record.id`; list it when `state` is `offline` or `absent`, `source` is not `host` and `since` is a time: `{host, resource, state, since, flag_at, view_at}` with `flag_at = since + away_flag_min` minutes and `view_at` the reading's `checked_at` (null when absent).
- **Retire.** Same records, same unreachable gate and reading; listed only when `record.seeded === false`, `state === 'absent'`, `source` is not `host` and `since` is a time: `{host, resource, absent_since, suggest_at, view_at}` with `suggest_at = absent_since + retire_suggest_absent_days` days.
- Node 24 ESM, `node:` builtins only; tests hermetic (`hermetic()`), one per rule.

**Never:**
- Never wire `signals` into `routes.mjs`, `/status`, the stream, the Host Agent or the CLI, and never touch `docs/hub-api-contract.md`'s `/status` shape (Stories 11.7, 11.8). Never change `pending.mjs`'s fold behaviour, entry shape or exports.
- Never add a clock, timer, cache or threshold literal; never import an I/O module beyond the pure functions `signals.mjs` already reaches (`ticketKind` from `lock.mjs`, `retirement` from `match.mjs`, `isReachability`/`isIsoTime` from `reachability.mjs`).
- Never touch `sprint-status.yaml`, `tools/ci/commands/*.mjs`, `lock.mjs`, or cut a release.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Person, agent, deploy waiters | three live rows on `adb` (linux) since t | three `starving` entries, `starving_at = t + 15 min` | none |
| Catch-up waiter | `kind: hub-job` row | not listed | none |
| Old-pin Lease row | `kind: lease`, no `claimant_kind` (claimant kind null) | not listed | none |
| iOS deploy on `mac-ios` | mac view, `kind: job` row on `mac-ios` | listed under `host: mac` | none |
| Stale Mac view | `stale.mac = {since, unreachable: null}` with a deploy waiter and an absent iPad | waiter listed; iPad in `away` | none |
| Pool request | row with `pool`, `request` | entry carries both | none |
| Dead ticket | row `stale: true` | not listed | none |
| Unparseable `since` | row or reading `since` null/junk | not listed | none |
| Offline phone, probe source | `offline` since t, `source: probe` | `away`, `flag_at = t + 30 min`, `view_at = checked_at` | none |
| Host-derived offline | `source: host` | not away | none |
| Unreachable host | `stale.mac.unreachable` non-null | no mac `away`/`retire`; mac waiters still `starving` | none |
| Absent runtime phone | `seeded: false`, `absent` since t | `away` and `retire` with `suggest_at = t + 14 d` | none |
| Absent seeded phone | `seeded: true`, `absent` | `away` only, never `retire` | none |
| Retired record | `retired_at` set, reading absent | in neither list | none |
| Pending | two fold entries | copied through in order, with `holds` copied | none |
| `pendingOpen` | entry + `[refused same repo]` / `[hub-job acquire]` | false / true | none |
| Missing policy block | `policy.signals` absent | throws `TypeError` | caller's concern |

</intent-contract>

## Code Map

- `tools/registry/signals.mjs` -- today only `claimantOf` and `CLAIMANT_KEYS` (Story 11.2); add everything here. Header comment says 11.6 adds `signals`, `isStarving`, `pendingOpen`: update it.
- `tools/hub-api/pending.mjs:28-49` -- `opensPending`, `closesPending` (move to `signals.mjs`; keep `digits` helper with them). `foldPending:54-79` and `createPending` stay, now calling the imported predicates. Entry shape documented at `:52-53`.
- `tools/hub-api/pending.test.mjs` -- imports the predicates from `pending.mjs`: must still pass unchanged (the re-export).
- `tools/device/claims.mjs:1750-1757` -- waiter row fields: `lock, device, position, lease_id, holder, why, since (enqueued_at), stale, kind, repo, run, job, eta, claimant_kind`, plus `request`, `pool`, `positions` for a Pool request, and later `resource`, `deploy_target`, `reachability` (`:1808-1838`).
- `tools/hub-api/routes.mjs:136-145` -- `readingsFor` returns `Map<id, served reading>`, overlaying `source: 'host'` offline for an unreachable host (read only). `:228-259` `statusDocument`: `hosts`, `registry.resources` (served records), `stale` (read only; 11.7 wires signals here).
- `tools/hub-api/remotes.mjs:95-113` -- `stale[host] = {since, unreachable}`; a host marked unreachable may have `since: null` (read only).
- `tools/registry/reachability.mjs:12-20,172,226-238` -- `REACHABILITY`, `isReachability`, `isIsoTime`, `serve`/`receive` (sources `probe`, `track`, `host`).
- `tools/registry/match.mjs:71` -- `retirement(record)`: null when live.
- `tools/registry/view.mjs:13-15` -- served record keys incl. `host`, `seeded`, `retired_at`, `seed_missing`.
- `tools/registry/changes.mjs:138`, `tools/registry/seed.mjs:25,70` -- runtime records are `seeded: false` (QA imports too), seeded are `seeded: true`.
- `tools/ci/lib/policy.mjs:321-325` -- `signalsKeys`; `tools/ci/policy.json:61` values 15 / 30 / 14 / 30.
- `tools/thresholds.test.mjs` -- raw-text scan: a threshold key in source or comments must be written exactly `signals.<key>` and never followed by `??`/`||`.
- `tools/registry/signals.test.mjs` -- extend with the new rules (keep its 11.2 tests).

## Tasks & Acceptance

**Execution:**
- `tools/registry/signals.mjs` -- move `opensPending`/`closesPending` in; add `STARVING_KINDS`, `canStarve`, `starvingAt`, `isStarving`, `pendingOpen`, `signals`; update the header comment (AD-57..AD-59).
- `tools/hub-api/pending.mjs` -- import `opensPending`, `closesPending` from `../registry/signals.mjs`, `export { opensPending, closesPending }`, delete the local copies; update the header comment to name `signals.mjs` as the predicates' owner.
- `tools/registry/signals.test.mjs` -- one test per matrix row and per predicate, including a fixture pinning every list, each threshold time and each gate (the quiet Mac with a `stale.mac` key omitting nothing), a purity test (inputs deep-frozen and unchanged, two calls deep-equal, no `Date.now` read: stub it to throw), and that the result keys are exactly `starving, pending, away, retire`.

**Acceptance Criteria:**
- Given `tools/registry/signals.mjs`, when it is imported, then it exports `signals`, `isStarving` and `pendingOpen`, and `signals` returns the same deep-equal answer for the same inputs with `Date.now` stubbed to throw.
- Given `tools/hub-api/pending.mjs`, when `node --test tools/hub-api/pending.test.mjs` runs, then it passes unchanged and `pending.mjs` defines no open/close predicate of its own.
- Given the repo source, when `node --test tools/thresholds.test.mjs` runs, then it reports no threshold leak.

## Spec Change Log

## Review Triage Log

### 2026-11-28 — Review pass
- verdicts: 15 findings — high 0, medium 0, low 9, false 6, maybe-false 0
- findings:
  - `[low]` `[patch]` Blind: `pendingEntry` copied `holds` one level deep, so a served hold object was the fold's own — patched: `structuredClone(entry.holds)`, with an identity assertion in the test.
  - `[low]` `[patch]` Blind: `starving_at` restated `starvingAt`'s arithmetic inline, so the two could drift — patched: the loop calls `starvingAt(since, policy)`. The suggested `flagAt`/`suggestAt` exports were not added (new surface no consumer needs; Epic 12 imports only `isStarving`/`pendingOpen`).
  - `[low]` `[patch]` Blind: a pushed view whose `waiters` is a non-array object throws "not iterable" (remotes.mjs `checkPushBody` checks only that `status` is an object) — patched: non-array `waiters` and `registry.resources` read as `[]`, with a test.
  - `[low]` `[reject]` Blind: a present-but-mistyped `signals` block fails lazily with a RangeError — the policy is always parsed strictly by `loadPolicy` (positive numbers, exact keys), and Epic 12 reads it the same way; a type guard would add a branch for a policy no caller can hold.
  - `[low]` `[patch]` Blind: no test pinned that an `offline` runtime record is away but never retire — patched: test added.
  - `[false]` `[reject]` Blind: passing `views` as a Map silently gives an empty `starving` — refuted: `views` is `/status.hosts`, a plain object everywhere it is built (`statusDocument`), and the spec defines it so; no caller passes a Map.
  - `[low]` `[patch]` Blind: `pendingEntry` served `holds_more: null` where the fold serves 0 — patched: a positive integer stays, anything else is 0, mirroring `foldPending`, with a test.
  - `[false]` `[reject]` Blind: `readingOf` walks the prototype chain for an id like `constructor` — refuted: an inherited member has no ISO `since`, so `isIsoTime` drops it and nothing is served; production passes `readingsFor`'s Map.
  - `[low]` `[patch]` Blind: the purity test froze the shared module-level `POLICY` — patched: it freezes and passes a `structuredClone(POLICY)`.
  - `[low]` `[patch]` Blind: the module header did not cite AD-50 while the doc comment and test header do — patched: header cites AD-50.
  - `[low]` `[reject]` Edge: grouped with the Blind mistyped-policy row (same root cause, same reasoning) — rejected.
  - `[false]` `[reject]` Edge: `pendingOpen(entry, null)` throws "not iterable" — refuted as a defect: the contract is an iterable of events, a null is a caller bug and fails loudly; no caller passes one.
  - `[false]` `[reject]` Edge: `isStarving(null, …)` throws on destructuring — refuted as a defect: the default covers an omitted argument; an explicit null is a caller bug that fails loudly, and no caller passes one.
  - `[false]` `[reject]` Edge: `closesPending(null, event)` throws — refuted: the rule moved verbatim (behaviour unchanged by the spec), and its only callers pass fold entries, never null.
  - `[false]` `[reject]` Intent: the frontmatter flip to `in-review` was uncommitted while the code was committed — refuted as a defect: that is the review step's own bookkeeping, committed at finalization; the auditor found the diff implements the story and no human-only action is owed.

## Design Notes

- **Why move the pending predicates.** AD-55/AD-58 name `signals.mjs` as the one owner of `isStarving` and `pendingOpen` for Epic 12's capacity fold. A `pendingOpen` built on `pending.mjs`'s own `closesPending` would make `registry/` import `hub-api/`; restating the rule would make two copies. Moving it and re-exporting keeps one rule and every importer working.
- **Why a dead ticket never starves.** A `stale: true` waiter row is a ticket whose process is gone; it has no ETA and is pruned on the next pass. Nobody waits behind it, so it is not a starving Claimant.
- **Why an entry without a time is omitted.** AD-59: "a state with no event yet has `since: null` and is never flagged". An entry with no threshold time could never be compared with a reader's `now`, so it is left out rather than served with a null time.
- Example: a deploy waiter `since: 2026-11-28T10:00:00.000Z` → `starving_at: 2026-11-28T10:15:00.000Z`; an absent runtime phone `since: 2026-11-01T00:00:00.000Z` → `flag_at: …T00:30:00.000Z`, `suggest_at: 2026-11-15T00:00:00.000Z`.

## Verification

**Commands:**
- `node --test tools/registry/signals.test.mjs tools/hub-api/pending.test.mjs tools/thresholds.test.mjs tools/device/status-view.test.mjs` -- expected: all pass
- `heavy mise run check` -- expected: actionlint clean, full suite green

## Auto Run Result

**Status: done.** No acceptance criterion needs a human outside the repo, so nothing is owed to an operator. Story 11.7 wires `signals` into the status render; Story 11.10 ships the release.

**Summary.** `tools/registry/signals.mjs` is now the one owner of every v1c judgement except capacity (AD-50, AD-57, AD-58, AD-59):
- `signals(views, readings, registry, pending, stale, policy)` returns `{starving, pending, away, retire}`. It is pure: no I/O, no clock, thresholds only from `policy.signals`. Every entry carries its absolute threshold time (`starving_at`, `flag_at`, `suggest_at`) so a reader compares it with its own `now`.
  - Starving: every live `deploy`/`agent`/`person` waiter on every host's view. `hub-job` waiters, old-pin kindless Lease rows and dead (`stale: true`) tickets are left out, and there is no host gate.
  - Pending: fold entries are copied through in order, `holds` deep-copied and `holds_more` normalised.
  - Away: live Resources reading `offline`/`absent` from a device source with a time `since`.
  - Retire: runtime (`seeded: false`) Resources reading `absent`.
  - Away and retire both skip a host whose `stale.<host>.unreachable` is non-null. Time-only staleness omits nothing.
- New predicates: `STARVING_KINDS`, `canStarve`, `starvingAt`, `isStarving({claimant, since}, at, policy)` and `pendingOpen(entry, events)`.
- `opensPending`/`closesPending` moved verbatim from `tools/hub-api/pending.mjs`, which imports and re-exports them, so Epic 12's capacity fold has one predicate and `registry/` never imports `hub-api/`.

**Files changed.**
- `tools/registry/signals.mjs`: `signals`, the starving predicates, `pendingOpen`, and the moved pending open/close rules.
- `tools/hub-api/pending.mjs`: imports and re-exports the moved predicates; fold behaviour unchanged.
- `tools/registry/signals.test.mjs`: one test per matrix row and predicate, the pinned quiet-Mac fixture, the unreachable gate, malformed inputs, and purity (frozen inputs, `Date.now` stubbed to throw).

**Review findings.** 15 findings across 4 layers (the verification-gap layer found none); every row is in the Review Triage Log.
- 7 patched, all low: deep-copied holds; `starving_at` through `starvingAt`; non-array `waiters`/`resources` read as empty; `holds_more` mirrors the fold; an offline-runtime-not-retire test; the purity test freezes a clone; AD-50 cited in the header.
- 0 deferred.
- Rejected: a mistyped policy block failing lazily (2 rows: the policy is always strictly parsed); and 6 false findings: `views` as a Map, prototype lookups in `readingOf`, null args to `pendingOpen`/`isStarving`/`closesPending`, and the uncommitted review-status flip.

**Follow-up review: false.** Patched counts: high 0, medium 0, low 7.

**Verification.**
- `node --test tools/registry/signals.test.mjs tools/hub-api/pending.test.mjs tools/thresholds.test.mjs tools/device/status-view.test.mjs`: 110/110 pass.
- `heavy mise run check`: actionlint clean, full suite 2150/2150 pass.

**Residual risks.**
- Nothing consumes `signals` yet; its input shapes (`/status.hosts`, `readingsFor`'s Map, `stale`) are checked against today's code, and Story 11.7's wiring will be the first end-to-end use.
- A `stale: true` waiter is treated as dead and never starving; if a live waiter could be marked stale, it would be missed (today `stale` means the ticket's process is gone).
