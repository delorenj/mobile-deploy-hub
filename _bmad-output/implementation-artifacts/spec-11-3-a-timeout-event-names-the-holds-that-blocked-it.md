---
title: 'A timeout event names the Holds that blocked it'
type: 'feature'
created: '2026-11-28'
status: 'in-progress'
baseline_revision: '27c2870c64dd875bde09a7e2f0bcf8bc1a4bf0a7'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** A `timeout` event that `queuedLock` writes names its blockers only in `blocked_by`. That field is a prose string (`describe(owner)`), and it names the holder alone, never the waiters ahead. So the page, the CLI and Story 11.4's pending entries cannot tell from the event which Holds blocked a delivery (AD-58, FR-20).

**Approach:** Add two additive fields to every `timeout` event `queuedLock` writes. `holds` is `holdsOf(owner, blockers)` cut to its first 8 entries, with each `why` cut to 120 code points plus `…`. `holds_more` is the number of entries cut off, and it is absent when that number is 0. `events.mjs` `fit()` gains a holds step that shrinks `holds` before it cuts any free text or skips the line. The contract doc gets a dated additive note.

## Boundaries & Constraints

**Always:**
- Compute `holdsOf(owner, blockers)` once in `queuedLock`'s `timedOut`. The error's `.holds` gets the uncut array. The event gets a cut copy, built from new objects, so the error's entries are never mutated.
- The cut keeps entry order (the holder first, then the waiters ahead) and every entry key. A `why` that is not a string stays as it is (`null`). A `why` of at most 120 code points is kept whole. A longer one becomes its first 120 code points plus `…`, cut at code points, never at UTF-16 units.
- `holds` is always present on a `queuedLock` timeout, even as `[]` (for example, an unknown holder and no blockers). `holds_more` is a positive integer, or the key is absent.
- `fit()` holds step, run only on a record over `EVENT_MAX_BYTES` that has an array `holds`, and before the existing free-text step. Each sub-step runs only while the line is still over budget:
  1. Set every object entry's `why` to `null`.
  2. Drop trailing entries one at a time, adding each to `holds_more` (starting from the record's own `holds_more`, or 0).
  3. Delete `holds` and `holds_more` together.
  Then continue to the existing free-text step, then skip the line (`null`).
- `blocked_by`, `reason` and every other existing timeout field keep their values. The `HUB_LOCK_TIMEOUT` error's `.holds` and the lane receipts' `contention.blocked_by` (`android.mjs`, `ios.mjs`, built from `error.holds`) stay uncut.
- Use Node 24 ESM with only `node:` builtins. Tests are hermetic: temp `HUB_LOCK_DIR` and `HUB_EVENT_DIR`, an injected clock, fake timers.

**Never:**
- Never add `holds` to the Lease (`acquireLease`) or Pool (`poolRequest` `settle`) timeouts: AD-58 scopes it to `queuedLock`.
- Never change `tools/ci/commands/*.mjs`, `tools/catchup/*.mjs`, the ticket format or `holdsOf`'s output (AD-25, AD-1).
- Never add a hub error code, raise `contract` or edit `contract-freeze.json`.
- Never add `pending.mjs`, `noteDelivered` or the `signals` functions (Stories 11.4 and 11.6). Never touch `sprint-status.yaml` or cut a release.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected event / result |
|----------|---------------|-------------------------|
| Holder only | `adb` held by Lease `agent-a`, no one ahead, the job times out | `holds` = `[{role:'holder', kind:'lease', holder:'agent-a', …}]`, no `holds_more`; `blocked_by` the same string as before |
| Holder + 2 ahead | the Story 2.8 fixture | `holds` has 3 entries (holder, ahead place 1, ahead place 2), whys intact |
| 20 ahead, 2 KiB `why` each | 20 Lease tickets ahead of the job, each with a 2048-character `why` | the line is under 4096 bytes; `holds` has 8 entries, each `why` 120 code points + `…`; `holds_more: 13` (21 − 8); `reason` intact; `error.holds` has 21 entries with full whys |
| Multibyte `why` | a `why` of 200 emoji | cut to 120 emoji + `…`, valid UTF-8, no lone surrogate |
| Unknown holder, no blockers | the lock vanished at the deadline | `holds: []`, no `holds_more` |
| `fit` step 1 suffices | `appendEvent` timeout with 8 holds of 1 KiB `why` | every `why` is `null`, all 8 kept, no `holds_more` |
| `fit` step 2 | 40 holds without `why` but with 200-char holders | trailing entries dropped; `holds_more` = the number dropped (+ any prior value); the line fits |
| `fit` step 3 | holds fine, but the line is still over budget with `holds: []` | `holds` and `holds_more` removed; the free-text step then runs |
| Older pin's event | a `delivery-pending` timeout with no `holds` | `deliveryPendingEvent` still finds it, with `blocked_by` intact |
| Try (`timeoutMs` 0) | a busy lock | no event (unchanged); `error.holds` uncut |

</intent-contract>

## Code Map

- `tools/ci/lib/lock.mjs:486-506` -- `holdsOf(owner, blockers)`, exported. It returns `{role, kind, holder, lease_id, why, since, until}` for the holder and adds `place` for each `ahead` entry. Read only. Reuse it.
- `tools/ci/lib/lock.mjs:1521-1530` -- `queuedLock`'s `timedOut(message, owner, blockers = [])`. It is called at `:1597` (holder only) and `:1605` (with blockers). This is the change site: compute `holds` once, write `...eventHolds(holds)` into the `leave('timeout', …)` fields beside `reason` and `blocked_by`, and give the error the uncut `holds`.
- `tools/ci/lib/lock.mjs:2068-2070` -- `REFUSED_NAMES_MAX`, `clip`, and `installed_by_more` at `:2133`. This is the existing pattern for "first N named, the rest counted". Mirror it with exported `EVENT_HOLDS_MAX = 8` and `EVENT_HOLD_WHY_MAX = 120`, and with a module-private `eventHolds(holds)` placed after `holdsOf`.
- `tools/ci/lib/lock.mjs:1227` (Pool `settle`) and `:1705-1708` (`acquireLease` `timedOut`) -- the other `timeout` writers. Leave them unchanged.
- `tools/ci/lib/lock.mjs:2108-2116` -- `deliveryPendingEvent`, the reader of `delivery-pending` timeouts that older pins have (the catch-up uses it). It matches on `event`, `lock`, `reason` and `claimant`, and ignores other keys. Use it for the AD-2 test.
- `tools/ci/lib/events.mjs:47-68` -- `bytes`, `lineOf`, `fit(record)`, `TRUNCATABLE = ['why','reason']`. Add a `fitHolds(out)` step that runs before the free-text loop and returns `true` once the line fits. Update the `fit` comment.
- `tools/ci/events.test.mjs:97-119` -- the existing 4 KiB tests. Its `blocked_by: [400 objects]` case must still return `false`, because the holds step touches only a `holds` key.
- `tools/ci/deadline.test.mjs:93-101,124-155` -- the fixture (`fixture`, `fakeTimers`, `holder`, `events`, `tickets`), raw ticket writes into `locks/adb.queue/<15-digit>-000000-00000009.json`, and a `withLock('adb', …, {timeoutMs, now, sleep, timers, policy, deadlineSeams})` timeout. Copy this pattern into the new test file.
- `tools/ci/commands/android.mjs:175`, `tools/ci/commands/ios.mjs:237`, `tools/catchup/catchup.mjs:503` -- these read `error.holds` uncut. Read only.
- `docs/hub-api-contract.md:3-7` -- the dated additive notes. Add a 2026-11-28 Story 11.3 note after the 11.2 note.
- `docs/hub-api-contract.md` `### History`, after its field bullets -- add one prose paragraph (not a `- \`field\`` bullet: `parseContract` reads bullets under `###` as shape fields, and `fieldDiff` would fail) that documents `holds` and `holds_more` on `events[].event` and on stream `event.*`.
- `README.md:90` -- the sentence "to the Event Log as a `timeout` event with `reason: delivery-pending`". Add that the event's `holds` names the blocking Holds.

## Tasks & Acceptance

**Execution:**
- `tools/ci/lib/lock.mjs` -- add `EVENT_HOLDS_MAX`, `EVENT_HOLD_WHY_MAX` and `eventHolds(holds)` (pure, never throws; a non-array input gives `{holds: []}`). In `queuedLock`'s `timedOut`, compute `holds` once and spread `eventHolds(holds)` into the timeout fields. Update the comment there to cite Story 11.3 / AD-58.
- `tools/ci/lib/events.mjs` -- add the `fitHolds` step and call it first in `fit` after the early return. Update the header comment of `fit`.
- `tools/ci/timeout-holds.test.mjs` (new) -- a header comment naming Story 11.3, and one test per I/O-matrix row. The real-path rows go through `withLock` on `adb` with raw tickets. The `fit` rows go through `appendEvent` directly. The AD-2 test checks `deliveryPendingEvent` over a new-pin event (with `holds`) and an older-pin event (written by `appendEvent` with no `holds`): both are found, each with `blocked_by` intact. Add a test that a try writes no event.
- `docs/hub-api-contract.md` -- add the dated note: `holds`/`holds_more` are on every `timeout` event `queuedLock` writes; the entry shape `{role, place (ahead only), kind, holder, lease_id, why, since, until}`; the cut limits; the fit order; `contract` stays 1; old readers ignore the fields; an event without `holds` keeps `blocked_by` as its only naming. Add the History prose paragraph.
- `README.md` -- add the one-clause mention.

**Acceptance Criteria:**
- Given a `queuedLock` wait that times out (holder only, or with waiters ahead), when its `timeout` event is appended, then the event has `holds` (at most 8 entries, each `why` ≤ 120 code points plus `…`) and `holds_more` exactly when entries were cut. The thrown `HUB_LOCK_TIMEOUT` error's `.holds` is the full, uncut `holdsOf(owner, blockers)`.
- Given a timeout with 20 blockers of 2 KiB `why`, when it is written, then its Event Log line is under 4096 bytes and still carries `reason`, `blocked_by`, `holds` and `holds_more`.
- Given `appendEvent` with an oversized record that has `holds`, when `fit` runs, then the record shrinks in the order whys, then trailing entries (counted into `holds_more`), then both keys. Only after that is free text cut, and the line is skipped only when nothing fits.
- Given an Event Log with a new-pin timeout (with `holds`) and an older-pin timeout (no `holds`), when `deliveryPendingEvent` reads it, then both are found with `blocked_by` intact.
- Given the contract doc, when `node --test tools/hub-api/contract.test.mjs` runs, then it passes, `contract` is still 1, and the doc carries the dated 2026-11-28 Story 11.3 note.

## Spec Change Log

## Review Triage Log

## Design Notes

The holds step runs before the free-text step on purpose. A `queuedLock` timeout has no top-level `why`, and its `reason` is a machine word (`delivery-pending`, which Story 11.4's pending fold keys on). The existing free-text loop sets a field to `''` when emptying it still does not fit. If that loop ran first, an oversized `holds` would wipe out `reason` before the holds step could save the line.

```js
eventHolds(holdsOf(owner, blockers21))
// { holds: [holder, ahead#1 … ahead#7] /* why ≤ 120 cp + '…' */, holds_more: 13 }
```

## Verification

**Commands:**
- `node --test tools/ci/timeout-holds.test.mjs tools/ci/events.test.mjs tools/ci/deadline.test.mjs tools/hub-api/contract.test.mjs` -- expected: all pass
- `mise run check` -- expected: actionlint is clean and the full suite is green
