---
title: 'A timeout event names the Holds that blocked it'
type: 'feature'
created: '2026-11-28'
status: 'done'
baseline_revision: '27c2870c64dd875bde09a7e2f0bcf8bc1a4bf0a7'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
warnings: ['oversized']
deferred:
  - summary: >-
      A Lease holder whose `why` is several KiB makes `blocked_by` (describe(owner), not truncatable) push a queuedLock timeout line over 4 KiB, so the whole event is skipped.
    evidence: |-
      `describe(owner)` (tools/ci/lib/lock.mjs:114) embeds the holder's full `why` in `blocked_by`. `blocked_by` is not in `TRUNCATABLE` (tools/ci/lib/events.mjs:15), and `checkWhy` in tools/device/claims.mjs sets no length limit. With a `why` over ~4 KiB, `fit` returns null even after `fitHolds` deletes `holds`, and `appendEvent` logs HUB_EVENT_LOG_FAILED E2BIG. The same thing happened before this story, because `blocked_by` was already uncut. The spec requires `blocked_by` to keep its value, so the fix (cut `blocked_by` in `fit`, or bound a Lease `why` at take time) is a separate decision. Story 11.4's pending fold would miss such a `delivery-pending` timeout.
    location: >-
      tools/ci/lib/events.mjs:15
    severity: low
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

### 2026-11-28 — Review pass
- verdicts: 11 findings — high 0, medium 0, low 8, false 3, maybe-false 0
- findings:
  - `[low]` `[patch]` (blind) The History paragraph says `holds` is "always present, even empty", but `fit` step 3 deletes both keys. — Fixed: the paragraph now reads "unless the 4 KiB shrink removed it". The additive note already stated the deletion.
  - `[low]` `[defer]` (blind) `blocked_by` is uncut, so a multi-KiB Lease `why` still makes `fit` skip the whole timeout line. — Real, because `checkWhy` sets no length limit and `blocked_by` is not in `TRUNCATABLE`. But it is pre-existing: `blocked_by` was uncut before this story, and the spec requires it to keep its value. Deferred to the frontmatter `deferred` list.
  - `[low]` `[patch]` (blind) The README mentions `holds` only on the `delivery-pending` clause, but the `ios-lane-contention` timeout goes through the same `queuedLock` path (`ios.mjs:234`). — Fixed: the iOS clause now says its `timeout` event's `holds` names the blocking Holds.
  - `[false]` `[reject]` (blind) `fitHolds` step 1 adds `why: null` to entries that have no `why`, and the extra bytes can force more entries to drop. — Refuted for every producer: `holdsOf` always writes a `why` key, holder and ahead alike, so no real entry gains a key. The spec rule is "set every object entry's `why` to `null`".
  - `[false]` `[reject]` (blind) `fitHolds` runs on any record with an array `holds`, not only timeouts. — Refuted: the only writer of an array `holds` is `queuedLock`'s timeout (the verification-gap layer grepped every `appendEvent`/`eventOf` site). The spec scopes the step to "a record … that has an array `holds`" on purpose.
  - `[low]` `[reject]` (blind) `holds_more` is not normalized: a hand-written `0` or `NaN` survives. — Neither `eventHolds` nor any other writer produces such a value. Normalizing would add a guard for an input no caller makes, so it was rejected.
  - `[low]` `[patch]` (blind) No test covers a non-string `why` passing through `eventHolds`. That is the everyday case of a deploy-job holder, whose `why` is `null`. — Fixed: a new real-path test has a raw job owner (`delorenj/other` run 42) hold `adb` while a second job times out. It asserts `holds[0]` is `{role:'holder', kind:'job', holder:'delorenj/other#42', lease_id:null, why:null, …}` on both the event and `error.holds`.
  - `[low]` `[patch]` (blind) The holds-before-free-text order was tested only with an empty `holds`. — Fixed: the "fit step 1" test now carries `reason: 'delivery-pending'` beside 8 oversized holds and asserts it comes back unchanged.
  - `[low]` `[patch]` (verification-gap, other) The doc said a `timeout` without `holds` is "an older pin's", but this pin's Lease and Pool timeouts carry none either. — Fixed: both doc passages now say an event without `holds` is an older pin's, a Lease or Pool timeout, or a line the 4 KiB shrink emptied. In each case `blocked_by` is its only naming.
  - `[low]` `[patch]` (intent) There is tension between "always present" and the step-3 deletion. — Same root cause as the first row, so it was fixed by the same doc qualification.
  - `[false]` `[reject]` (intent) The spec's fit-step-2 row says "200-char holders", but the test uses holders of about 194 characters. — Refuted as a defect: the auditor itself noted that the test exercises the same path (trailing entries drop into `holds_more` until the line fits), and the matrix row's expected outcome is asserted.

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

## Auto Run Result

Status: done

**Summary:** Every `timeout` event that `queuedLock` writes now names the Holds that blocked it. The two new fields are additive:
- `holds` is `holdsOf(owner, blockers)` cut to its first 8 entries (`EVENT_HOLDS_MAX`). The holder comes first, then the waiters ahead with their `place`. Each `why` is cut to 120 code points (`EVENT_HOLD_WHY_MAX`) plus `…`, at code points, never UTF-16 units. The field is present even as `[]`.
- `holds_more` counts the entries cut off. It is absent when none were.

`holdsOf` runs once per timeout. The `HUB_LOCK_TIMEOUT` error's `.holds`, and the lane receipts' `contention.blocked_by` built from it, keep the uncut array. The event gets a cut copy made of new objects.

`events.mjs` `fit()` gains a `fitHolds` step that runs before the free-text cut. Each sub-step runs only while the line is still over 4 KiB:
1. Every entry's `why` becomes `null`.
2. Trailing entries drop one at a time, each counted into `holds_more`.
3. `holds` and `holds_more` are deleted together.

Running this step first keeps a machine word such as `reason: delivery-pending` from being blanked. The step never mutates the caller's record. `blocked_by`, `reason` and the Lease and Pool timeout writers are unchanged. `contract` stays 1, and the contract doc has a dated 2026-11-28 Story 11.3 note plus a History prose paragraph.

**Files changed:**
- `tools/ci/lib/lock.mjs`: adds `EVENT_HOLDS_MAX`, `EVENT_HOLD_WHY_MAX` and the private `eventHolds()`. `queuedLock`'s `timedOut` writes `holds`/`holds_more` on the event and keeps `error.holds` uncut.
- `tools/ci/lib/events.mjs`: `fitHolds()` runs first in `fit()` and copies the array and its entries rather than mutating them.
- `tools/ci/timeout-holds.test.mjs` (new): 13 hermetic tests covering every I/O-matrix row, a deploy-job holder, and checks that the caller's record is not mutated.
- `docs/hub-api-contract.md`: the dated additive note and the History paragraph. They cover the entry shape, the cut limits, the fit order, and what a missing `holds` means.
- `README.md`: the `delivery-pending` and `ios-lane-contention` clauses now say that the event's `holds` names the blocking Holds.

**Review findings:** 11 in total. high 0, medium 0, low 8, false 3, maybe-false 0.
- 5 entries patched, all `low`:
  - the History "always present" carve-out, which also covers the matching intent-auditor row;
  - the README iOS clause;
  - a test for a job holder with a null `why`;
  - a test that `reason` survives the holds-first step;
  - the wording on what a missing `holds` means.
- Before review, the step-03 diff check also caught and fixed `fitHolds` mutating the caller's `holds` (f178cc7).
- 1 deferred (`low`, pre-existing): an uncut multi-KiB Lease `why` inside `blocked_by` can still make `fit` skip the line.
- 1 `low` rejected: normalizing `holds_more`. No writer produces a bad value, and the fix adds a guard.
- 3 rejected as `false`:
  - `why: null` added to entries with no `why`: `holdsOf` always writes the key;
  - `fitHolds` applying to non-timeout records: no other writer has an array `holds`;
  - 200-character versus about 194-character test holders: the same path is exercised.

**Follow-up review recommendation:** false. This pass patched 0 `high`, 0 `medium` and 5 `low` entries.

**Verification:**
- `node --test tools/ci/timeout-holds.test.mjs tools/ci/events.test.mjs tools/ci/deadline.test.mjs tools/hub-api/contract.test.mjs`: 64/64 pass.
- `mise run check`: actionlint clean, and the full suite passes 2078/2078 (exit 0).
- Matrix audit: every I/O-matrix row has a passing test in `tools/ci/timeout-holds.test.mjs`.

**Residual risks:**
- The deferred `blocked_by` size issue. It is rare, because it needs a Lease `why` of about 4 KiB, but such a `delivery-pending` timeout would be missing from the log that Story 11.4 folds.
- Nothing is owed to an operator: the story has no human-only actions, and the release ships in Story 11.10.
