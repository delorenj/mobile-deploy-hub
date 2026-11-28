---
title: 'Waiter rows carry their Claimant kind'
type: 'feature'
created: '2026-11-28'
status: 'done'
baseline_revision: 'a4adc1bd1aaefe951feaff1d0f02ca489d72e50d'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** A `statusView` waiter row says `kind: lease|job|hub-job` but not whether a Lease waiter is an `agent` or a `person`. Story 11.6 must decide who is starving from the view alone, and must never flag a catch-up (`hub-job`) retry. Without the field, it would have to re-read tickets or guess (AD-57, FR-7).

**Approach:** Add an additive `claimant_kind` field to every `statusView` waiter row, copied from its ticket (`null` when the ticket has none). Add one pure builder, `claimantOf(row)`, in a new `tools/registry/signals.mjs`. It turns any waiter row (own view, pushed view, older pin) into the Claimant object `{kind, holder, repo, run}` using `eventOf`'s rule. Document the field in the contract doc with a dated note.

## Boundaries & Constraints

**Always:**
- `claimantOf` always returns a fresh object with exactly the keys `kind, holder, repo, run`, in that order, never a string.
- `kind` is chosen in this order:
  1. the row's `claimant_kind`, when it is a non-empty string;
  2. else, for a non-Lease row, `eventOf`'s rule on the row's `kind`: `hub-job` → `'hub-job'`, anything else → `'deploy'`;
  3. else (a Lease row with no `claimant_kind`, such as a v1.2.46 ticket or a row from an older pin) → `null`.
- A row is a Lease row when `ticketKind(row)` (imported from `tools/ci/lib/lock.mjs`) is `'lease'`, so a missing, `null` or empty `kind` counts as a Lease. `ticketKind` stays the single owner of that rule.
- The row's `claimant_kind` value is the ticket's value as written, or `null` when the ticket has none. The key is always present on rows this pin builds.
- `holder`, `repo` and `run` come from the row; a missing value becomes `null`.
- Use Node 24 ESM with only `node:` builtins and repo modules. Tests must be hermetic.

**Never:**
- Never change `lock.mjs`, the ticket format or any deploy-path file (AD-25).
- Never fill `claimant_kind` on the row itself from the row's `kind`. The fallback lives only in `claimantOf`.
- Never change the `hub-device status` text output.
- Never edit `contract-freeze.json`, because it is a floor. Never raise `contract`.
- Never add the Story 11.6 `signals`/`isStarving`/`pendingOpen` functions.
- Never touch `sprint-status.yaml`. Never cut a release.

## I/O & Edge-Case Matrix

| Scenario | Row | `claimantOf(row)` |
|----------|-----|-------------------|
| API person Lease waiter | `{kind:'lease', claimant_kind:'person', holder:'jarad', repo:null, run:null}` | `{kind:'person', holder:'jarad', repo:null, run:null}` |
| CLI agent Lease waiter | `kind:'lease', claimant_kind:'agent'` | `kind:'agent'` |
| Deploy job waiter (ticket has `claimant_kind: null`) | `{kind:'job', claimant_kind:null, holder:'delorenj/gruvato#77', repo:'delorenj/gruvato', run:'77'}` | `{kind:'deploy', holder:'delorenj/gruvato#77', repo:'delorenj/gruvato', run:'77'}` |
| Catch-up waiter | `kind:'hub-job', claimant_kind:null` | `kind:'hub-job'` |
| v1.2.46-shape Lease ticket (no field) | the row's `claimant_kind` is `null` | `kind: null` |
| Row from an older pin's view (no `claimant_kind` key) | `kind:'job'` / `'hub-job'` / `'lease'` | `'deploy'` / `'hub-job'` / `null` |
| Row with no `kind` | `{holder:'x'}` | `kind: null` (a missing kind is a Lease) |
| Junk `claimant_kind` | `claimant_kind: 7` or `''`, `kind:'job'` | falls back: `kind:'deploy'` |
| Extra unknown keys | the row plus `future_field: 1` | ignored; still exactly the 4 keys |

</intent-contract>

## Code Map

- `tools/device/claims.mjs:1750-1754` -- `statusView`'s waiter `row` literal (`lock, device, position, lease_id, holder, why, since, stale, kind, repo, run, job, eta`). Add `claimant_kind: waiter.claimant_kind ?? null` right after `eta`, so the v1a key order is unchanged. A Pool row is built from the same literal (line 1760, `Object.assign` at 1766), so it carries the field too.
- `tools/ci/lib/lock.mjs:160-175` -- `eventOf`. Its claimant rule is `lease ? subject.claimant_kind ?? 'agent' : subject.kind === 'hub-job' ? 'hub-job' : 'deploy'`. Read only. The row builder deliberately differs for a Lease that has no `claimant_kind` (`null`, not `'agent'`), as AD-57 states.
- `tools/ci/lib/lock.mjs:618` -- exported `ticketKind`: a missing, `null` or empty kind is `'lease'`. Import it; never restate it.
- `tools/ci/lib/lock.mjs:653-680` -- `buildTicket`. It writes `claimant_kind` on every ticket (`null` default; Lease takes pass `'agent'`/`'person'`). Tickets carry it since v1.2.56; a v1.2.46 ticket has no such key. Read only.
- `tools/ci/lib/lock.mjs:1045-1055` -- `queueView` spreads the whole ticket into each entry, so `waiter.claimant_kind` is already available in `statusView`.
- `tools/registry/` -- the home for pure registry and signal modules. `tools/registry/signals.mjs` is new; the architecture seed names it as "pure: starving, pending, away, retire", and Story 11.6 adds those functions beside `claimantOf`.
- `tools/device/status-view.test.mjs:85-123` -- the key-order test. Its `waiters` list must become `[...v1a, 'claimant_kind']`. Lines 286-310 show how to write a raw ticket into `<lock>.queue/` with `buildTicket` and a padded file name. `s.cli(['status'])` runs the text renderer.
- `tools/device/hub-device.mjs:530-540` -- the text renderer for waiters. It reads `kind`, `repo`, `run`, `job`, `lease_id`, `holder`, `why`, `since`, `eta`, `stale` and `positions`, never `claimant_kind`. This is the reader that predates the field, used for the AD-2 fixture.
- `docs/hub-api-contract.md:215` and `:820` -- the `waiters[].kind` lines under `Status` (`hosts.{host}.waiters[]`) and under `HostView` (`waiters[]`). `contract.test.mjs` `fieldDiff` fails when a field in a sampled response is missing from the doc. Add a `claimant_kind` line after each `kind` line. The dated-note style is in lines 3-5 (`Additive note, <date> (Story x.y): …`).
- `tools/hub-api/contract-freeze.json` -- the floor. Additions pass; never edit it.

## Tasks & Acceptance

**Execution:**
- `tools/device/claims.mjs` -- add `claimant_kind: waiter.claimant_kind ?? null` to the waiter row after `eta`. Update the nearby comment to name Story 11.2 / AD-57.
- `tools/registry/signals.mjs` (new) -- header comment (Story 11.2, AD-57; pure, no I/O; Story 11.6 adds `signals`, `isStarving`, `pendingOpen` here). Export `CLAIMANT_KEYS` (frozen `['kind','holder','repo','run']`) and `claimantOf(row)` per the rule above.
- `tools/registry/signals.test.mjs` (new) -- one test per row of the I/O matrix. Every result passes `typeof result === 'object'` and has `Object.keys(result)` deep-equal to `CLAIMANT_KEYS`. Add an end-to-end row-fixture test: build a real `statusView` (temp lock dir) over four tickets — a Lease ticket with `claimant_kind: 'person'`, a job ticket, a `hub-job` ticket, and a v1.2.46-shape Lease ticket (a `buildTicket` body with the `claimant_kind` key deleted). Map `claimantOf` over `view.waiters` and assert the kinds `person`, `deploy`, `hub-job`, `null`.
- `tools/device/status-view.test.mjs` -- extend the key-order test's `waiters` keys with `claimant_kind`. Add a test that the row's `claimant_kind` is the ticket's value (`'person'`, `null` for a job ticket, `null` for a v1.2.46-shape ticket). Add the AD-2 fixture: `hub-device status` text lines are identical for a Lease waiter whose ticket carries `claimant_kind: 'person'` and for the same ticket rewritten without the key. Also check that `status --json` carries the field.
- `docs/hub-api-contract.md` -- add the `hosts.{host}.waiters[].claimant_kind` and `waiters[].claimant_kind` lines, each saying: `agent` or `person` from a Lease's ticket, `null` for a job or for a ticket written before v1.2.56; readers build the Claimant with `claimantOf` (`tools/registry/signals.mjs`). Add a header note: `Additive note, 2026-11-28 (Story 11.2): …` saying `contract` stays 1 and old readers ignore the field.

**Acceptance Criteria:**
- Given a queue with Lease, job, hub-job and v1.2.46-shape tickets, when `statusView` renders it (and `GET /status` embeds it), then each waiter row has `claimant_kind` equal to its ticket's value or `null`, and the v1a keys keep their order.
- Given any waiter row (this pin's, a pushed view's, or an older pin's without the key), when v1c code builds its Claimant with `claimantOf`, then it gets the object `{kind, holder, repo, run}`, never a string, with `kind` decided as in the matrix.
- Given a waiter row with `claimant_kind`, when the existing `hub-device status` text reader prints it, then the output equals the output for the same row without the field (AD-2).
- Given the contract doc and the response sampled by `contract.test.mjs`, when the suite runs, then `fieldDiff` and `freezeDiff` are both empty, and `contract` is still 1.

## Spec Change Log

## Review Triage Log

### 2026-11-28 — Review pass
- verdicts: 12 findings — high 0, medium 0, low 6, false 6, maybe-false 0
- findings:
  - `[false]` `[reject]` (blind) `claimantOf` passes through any non-empty string, such as `'robot'`. — Refuted as a defect. The spec keeps the recorded value as written, so a future pin's additive kind still reads. Only the API (validated against `CLAIMANT_KINDS`) and the CLI (`agent`) write tickets, so no reachable path writes junk. Story 11.6's `isStarving` covers only `deploy`/`agent`/`person`, so an unknown kind is never starving.
  - `[low]` `[patch]` (blind) The contract doc sent out-of-repo readers (Holocene) to `claimantOf`, a module they cannot import, and stated the fallback rule only in code. — Fixed: the 2026-11-28 additive note now states the rule in prose. `claimantOf` is named as the hub's own implementation of it.
  - `[false]` `[reject]` (blind) The comments overstate "as written", because both a missing key and an explicit `null` become `null`. — Refuted: the code comment and the doc both already say "(`null` when it has none)". `claimantOf` treats both cases the same, which the spec intends.
  - `[low]` `[patch]` (blind) The doc's field lists mirror wire order, but `claimant_kind` sat after `kind` while the row emits it after `eta`. — Fixed: both lines moved to directly after their list's `eta.*` line.
  - `[false]` `[reject]` (blind) The contract test's list of rich-sample fields does not pin `claimant_kind`. — Refuted: that list exists for fields only some rows carry. `claimant_kind` is on every row, and `fieldDiff` runs in both directions, so if the field left the sampled waiters the test would fail with "in the document but not in the response".
  - `[low]` `[reject]` (blind) Two test files build similar queue fixtures by hand. — Drift between test fixtures is not something users or developers hit in everyday use, and the fix adds a shared helper module, so it was rejected.
  - `[low]` `[reject]` (blind) `claimantOf(null)` returns an all-null Claimant, which looks the same as a pre-field Lease row. — Every caller passes a `statusView` row, which is always an object. Telling the two apart would mean adding a guard or a throw, for a caller bug never shown to happen, so it was rejected.
  - `[false]` `[reject]` (blind) The test header claims a "fixed clock" and hermeticity, yet reads the repo policy and fleet. — Refuted: the injected `now` is fixed at `T0`. Reading the repo `policy.json` and `devices.json` through `loadPolicy`/`loadFleet` is the established hermetic pattern; `status-view.test.mjs` does the same. Neither touches the live bucket or host state.
  - `[low]` `[reject]` (edge) The spec's intent says "using `eventOf`'s rule", but a Lease with no `claimant_kind` gets `null`, not `eventOf`'s `'agent'`. — The divergence is deliberate (AD-57: "a row from an older pin … gives `kind: null`"), and both the spec's rule list and the `signals.mjs` comment state it. The only fix would edit this build's spec, so it was rejected.
  - `[low]` `[patch]` (verification-gap) No test asserted that the single folded row of a Pool request carries `claimant_kind`; the contract test's union-flatten hides that path. — Fixed: `status-view.test.mjs` adds "the single folded row of a Pool request carries claimant_kind". It writes Lease tickets in `adb.queue` and `s24.queue` that share `request: req-1` and `pool: phone`, then asserts one row with `claimant_kind: 'person'`.
  - `[false]` `[reject]` (intent) HostView has no test of its own, so the doc's claim for HostView rests on shared provenance. — Refuted: the Host Agent's `GET /status` embeds `statusView` unchanged (`tools/host-agent/routes.mjs`). `contract.test.mjs` "the agent's GET /status is a HostView" checks every live key against the HostView list, and the suite passes with the new field.
  - `[false]` `[reject]` (intent) On a minimal reading of the intent, `signals.mjs` and the doc note are scope growth. — Refuted: the story's ACs require the Claimant object to be built from a row ("When any v1c code builds one from a row"). AD-57 names `tools/registry/signals.mjs` as its home, and Epic 11's closing story requires a dated contract note for `claimant_kind`.

## Design Notes

The rule is split on purpose. The row carries only what its ticket recorded, so the view stays a faithful copy of disk. All interpretation lives in `claimantOf`, which also has to handle rows from pins that never wrote the field. One builder means Story 11.6 (`starving[].claimant`), Story 11.7 and Epic 12 never restate the fallback.

```js
claimantOf({ kind: 'job', claimant_kind: null, holder: 'o/r#7', repo: 'o/r', run: '7' })
// { kind: 'deploy', holder: 'o/r#7', repo: 'o/r', run: '7' }
claimantOf({ kind: 'lease', holder: 'old-agent' })   // a v1.2.46 ticket
// { kind: null, holder: 'old-agent', repo: null, run: null }
```

## Verification

**Commands:**
- `node --test tools/registry/signals.test.mjs tools/device/status-view.test.mjs tools/hub-api/contract.test.mjs tools/thresholds.test.mjs` -- expected: all pass
- `mise run check` -- expected: actionlint clean and the full suite green

## Auto Run Result

Status: done

**Summary:** Every `statusView` waiter row, including the one folded row of a Pool request, now has an additive `claimant_kind` field. It holds the ticket's value as written, or `null` when the ticket has none, as with a v1.2.46 ticket or a job ticket. The new pure module `tools/registry/signals.mjs` exports `CLAIMANT_KEYS` and `claimantOf(row)`. `claimantOf` turns any waiter row (this pin's, a pushed view's, or one from an older pin without the key) into the Claimant object `{kind, holder, repo, run}`, never a string. Its `kind` is chosen in this order:
1. the recorded `claimant_kind`;
2. else `eventOf`'s `hub-job`/`deploy` rule for a non-Lease row;
3. else `null`.

The Lease test is `ticketKind`, imported from `lock.mjs`. `lock.mjs`, the ticket format and the `hub-device status` text output are unchanged. The contract doc gains the field in both waiter lists and a dated additive note that states the rule in prose; `contract` stays 1. Story 11.6 will add `signals`, `isStarving` and `pendingOpen` beside `claimantOf`.

**Files changed:**
- `tools/device/claims.mjs`: the waiter row gains `claimant_kind: waiter.claimant_kind ?? null` after `eta`.
- `tools/registry/signals.mjs` (new): `CLAIMANT_KEYS` and the pure `claimantOf`.
- `tools/registry/signals.test.mjs` (new): one test per I/O-matrix row, plus an end-to-end `statusView` pass over person, job, hub-job and v1.2.46-shape tickets.
- `tools/device/status-view.test.mjs`: four changes:
  - the key-order test now includes `claimant_kind`;
  - a new test checks the field holds the ticket's value as written;
  - a new test checks the folded Pool row carries the field;
  - the AD-2 fixture checks that the text output is identical with and without the field, and that `--json` carries it.
- `docs/hub-api-contract.md`: a `claimant_kind` line in the Status and HostView waiter lists, after `eta`, and the 2026-11-28 additive note with the Claimant rule in prose.

**Review findings:** 12 in total. high 0, medium 0, low 6, false 6.
- 3 patched, all `low`:
  - the doc now states the rule in prose for out-of-repo readers;
  - the doc lines follow wire order;
  - a test now covers the folded Pool row.
- 0 deferred.
- 3 `low` findings rejected:
  - duplicated test fixtures: not an everyday harm, and the fix needs a helper module;
  - `claimantOf(null)`: no caller reaches it, and the fix adds a guard;
  - the null-versus-`'agent'` difference from `eventOf`: deliberate per AD-57, and the only fix would edit the spec.
- 6 rejected as `false`:
  - passing through any string kind;
  - the "as written" wording;
  - pinning the rich-sample field;
  - the clock and hermeticity claim;
  - HostView coverage;
  - scope growth.

**Follow-up review recommendation:** false. This pass patched 0 `high`, 0 `medium` and 3 `low` entries.

**Verification:**
- `node --test tools/registry/signals.test.mjs tools/device/status-view.test.mjs tools/hub-api/contract.test.mjs tools/thresholds.test.mjs`: 93/93 pass.
- `mise run check`: actionlint clean; the full suite passes 2066/2066 after the review patches (2065/2065 before them).
- Matrix audit: every I/O-matrix row has a passing test in `tools/registry/signals.test.mjs`.

**Residual risks:**
- `claimantOf` keeps any non-empty string kind as written, so a hand-edited ticket's kind would show up verbatim. Story 11.6's starving predicate counts only `deploy`/`agent`/`person`.
- Nothing is owed to an operator: the story has no human-only actions, and the release ships in Story 11.10.
