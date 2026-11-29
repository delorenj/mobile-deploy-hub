---
title: 'hub-device status shows the Signals section'
type: 'feature'
baseline_revision: '77486a9251fb62f1c6bcfb1b4e1f517c7197d831'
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

**Problem:** Story 11.7 serves `/status.signals` (starving, pending, away, retire), but `hub-device status` on big-chungus never shows it, so an agent must open the page to see who is starving or what delivery is owed (AD-50, AD-17, FR-13).

**Approach:** The Linux host's existing single `GET /status` read (today `remoteHosts`) also yields `signals`. `status --json` gains a top-level `signals` key (the served object verbatim, or `null`), and the text output gains a `SIGNALS (from the Hub API)` block, after `REMOTE HOSTS`, printing each entry whose threshold time is at or before the CLI's own clock, or `unavailable (<why>)`.

## Boundaries & Constraints

**Always:**
- One `GET /status` per `status` run (behind the client's `/health` probe), shared by REMOTE HOSTS and SIGNALS; same client, same 5 s cap, same failure-is-a-reason rule (never an error, exit 0).
- `--json` top-level keys: every existing key in place, then `remote_hosts`, then `signals`. `signals` is the served `{starving, pending, away, retire}` copied unchanged (every entry, due or not) when the answer carries a valid one; else `null`. On a host whose key is not `linux` (null, `mac`, unknown) no call is made, `remote_hosts` stays `{}`, `signals` is `null`, and the text has no SIGNALS block (mirrors REMOTE HOSTS; the Mac has no Hub API).
- Valid served signals: an object whose `starving`, `pending`, `away`, `retire` are all arrays. A status document that is otherwise good but has no valid `signals` (a hub before v1c) → unavailable reason `not-served`; a body that is no status document → `bad-answer`; no answer → `api-down`.
- Due rule (AD-50, the CLI only compares served times with its own `now`, `timing.now()`): `starving` by `starving_at`, `away` by `flag_at`, `retire` by `suggest_at`; an entry is shown when that time parses and is `<=` now. `pending` has no threshold: every served pending entry is shown. Entries not yet due are not printed but counted on one line.
- A pending line names the blocking Holds from `holds` when it is a non-empty array (plus `+N more` when `holds_more > 0`); otherwise (missing/null/empty `holds`, an older pin's event) it shows `blocked_by`, or `-`.
- Text is ASCII-safe single lines in the file's existing style; free text (`why`) is quoted as other blocks do.
- README `hub-device status` docs (usage line ~268 and the status paragraph) and `hub-device.mjs` header usage comment describe the block and the key.
- Node 24 ESM, `node:` builtins; tests hermetic, `fetchImpl` faked (the `fakeApi` pattern in `status-view.test.mjs`).

**Never:**
- Never compute a threshold, duration or signal in the CLI; never read `policy.signals.*` (the `thresholds.test.mjs` conformance scan must stay green).
- Never add a second `/status` call, a timer, a retry, or a write (status stays read-only, FR-13).
- Never change the Hub API, `signals.mjs`, `pending.mjs`, `claims.statusView`, `lock.mjs`, the contract doc's routes, `sprint-status.yaml`; never cut a release (Story 11.10).

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| API down (linux) | connect refused | text `SIGNALS (from the Hub API)` then `  unavailable (the Hub API is not answering)`; `--json` `signals: null`; rest of status unchanged | exit 0 |
| Quiet hub | served four empty lists | `  none`; `--json` `signals` deep-equals served | none |
| Due starving | `starving_at` <= now | one `  STARVING ...` line naming host, resource/lock, claimant kind and holder, `since`, `starving_at` | none |
| Not yet due | `starving_at` > now | no STARVING line; `  1 listed, not yet due (status --json shows them)`; `--json` still carries the entry | none |
| Pending with holds | `holds: [{role: holder, ...}, {role: ahead, place: 1, ...}]`, `holds_more: 2` | `  PENDING ...` names each hold and `+2 more` | none |
| Pending, older pin | `holds: null`, `blocked_by: "host lock adb is held by ..."` | PENDING line shows the `blocked_by` text | none |
| Away / retire due | `flag_at`, `suggest_at` <= now | `  AWAY ...` and `  RETIRE? ...` lines | none |
| Old hub | good status document, no `signals` key | `  unavailable (the Hub API serves no signals: a hub release before v1c)`; REMOTE HOSTS still `available` | exit 0 |
| Bad answer | body not a status document | `unavailable (the Hub API answered something that is not a status document)` | exit 0 |
| Non-linux host | key null / `mac` / unknown | no call, no SIGNALS block, `signals: null` | none |

</intent-contract>

## Code Map

- `tools/device/hub-device.mjs:462-494` -- `REMOTE_WHY`, `isObject`, `remoteHosts(key, context)` (one `call({GET /status})`, `gone(reason)`), `remoteLine`. Refactor into one read returning `{ remote, signals: {state, reason, list} }`; add a `not-served` signals reason text; keep `remoteHosts`' outputs byte-identical.
- `tools/device/hub-device.mjs:496-591` -- `status()`: `nowMs = timing.now()` at :498; JSON at :506 (`{...result, remote_hosts: remote}` → add `signals`); `REMOTE HOSTS` block at :586-589 is the last block — SIGNALS goes right after it, inside the same `key === 'linux'` branch.
- `tools/device/hub-device.mjs:38-41` -- header usage comment for `status`; `age()` at :455 for durations if useful (absolute ISO times preferred, as signals are absolute).
- `tools/registry/signals.mjs:110-122,147-206` -- served entry shapes (read only): starving `{host, resource, pool, lock, lease_id, request, claimant{kind,holder,repo,run}, since, starving_at}`; pending `{host, event_id, at, lock, resource, repo, run, job, holds, holds_more, blocked_by}`; away `{host, resource, state, since, flag_at, view_at}`; retire `{host, resource, absent_since, suggest_at, view_at}`.
- `tools/ci/lib/lock.mjs:488-506` -- hold entry `{role: holder|ahead, place (ahead), kind, holder, lease_id, why, since, until}` (read only).
- `docs/hub-api-contract.md:15,185-200` -- the Story 11.7 note and `signals.*` field list (read only).
- `tools/device/status-view.test.mjs:579-594` -- "text status byte-identical whatever the host key says" slices at `REMOTE HOSTS`: SIGNALS after it keeps it green. `:598-613` `statusBody`/`fakeApi`/`hubView` fixtures; `:615-730` REMOTE HOSTS tests (extend `statusBody` default with a `signals` only where needed; existing assertions must stay).
- `tools/device/claims.test.mjs:433-436` -- destructures `remote_hosts` off the `--json` body and deep-equals the rest to `statusView`: also destructure `signals` and assert `null`.
- `tools/hosts/smoke.mjs` -- reads `status --json` `phones`/`remote_hosts` only (read only; an extra key is harmless).
- `README.md:268` (usage line) and the long `status` paragraph (ends "a failed call never fails `status`") -- document SIGNALS and `--json` `signals`.

## Tasks & Acceptance

**Execution:**
- `tools/device/hub-device.mjs` -- one `/status` read feeding `remote_hosts` and `signals`; `--json` `signals`; text SIGNALS block (due filter, not-yet-due count, `none`, `unavailable (<why>)`), pending holds/`blocked_by` naming; header comment.
- `tools/device/status-signals-cli.test.mjs` (new) -- one test per matrix row using the `side()`-style harness (copy the minimal fixture from `status-view.test.mjs`: `runCli` with `hostKey: () => 'linux'`, fake wire/inventory, `now: () => T0`, `fakeApi`); also assert one `GET /status` call and the lock/event dirs unchanged (read-only).
- `tools/device/claims.test.mjs` -- destructure `signals` (null) beside `remote_hosts`.
- `README.md` -- usage line and status paragraph.

**Acceptance Criteria:**
- Given `hub-device status` on the Linux host with the Hub API answering, when it runs, then the text ends with a `SIGNALS (from the Hub API)` block showing each served entry whose threshold time is at or before the CLI's clock, and `status --json` carries `signals` deep-equal to the served `/status.signals` after `remote_hosts`, every earlier key unchanged.
- Given the Hub API down, when `hub-device status` runs, then the SIGNALS block says `unavailable`, every other block is as before, and exit is 0.
- Given a served entry whose threshold has not crossed, when the text prints, then it is not shown as a flag but is counted as listed and present in `--json`.
- Given a pending entry, when printed, then it names its `holds`, or its `blocked_by` when `holds` is absent.
- Given `mise run check`, when it runs, then it is green (including `thresholds.test.mjs` and the existing status tests).

## Spec Change Log

## Review Triage Log

### 2026-11-28 — Review pass
- verdicts: 23 findings — high 0, medium 0, low 18, false 5, maybe-false 0
- findings:
  - `[low]` `[reject]` Blind: a served threshold time that is missing or unparsable counts as "not yet due" — the producer (`signals.mjs`) never serves an entry without an ISO threshold time (it omits them), so only a broken hub reaches this, and `--json` still carries the entry; a separate "unreadable" branch adds code for a state no hub emits.
  - `[low]` `[reject]` Blind: non-object list members are skipped silently, so text can say `none` while `--json` carries junk — `signals()` builds every entry as a fresh object; only a broken hub emits junk, and a counting branch adds complexity for it.
  - `[false]` `[reject]` Blind: `signals: null` in `--json` hides why — the same single read sets `remote_hosts.<host>.reason` (`api-down`, `bad-answer`), a `not-served` signals with a good document shows as `remote_hosts` `available`, and no call is visible from the host key (`remote_hosts: {}`); a script can tell all four apart.
  - `[low]` `[reject]` Blind: `plain` keeps an embedded `"` inside `why="..."` — the WAITERS and LOCKS blocks print `why="${why}"` the same way; escaping only here would make the blocks disagree, and a quote in a `why` is rare.
  - `[low]` `[reject]` Blind: no length cap on served free text — `holds[].why` is already cut to 120 code points by the hub (Story 11.3) and `blocked_by` is bounded where it is written; the other blocks print free text uncapped too.
  - `[low]` `[reject]` Blind: `nowMs` is read before the up-to-5 s `/status` call — the whole status is rendered as of one instant (LOCKS and RESERVATIONS use the same `nowMs`); a few seconds against 15 min / 30 min / 14 d thresholds is negligible and the next run shows it.
  - `[low]` `[reject]` Blind: `holdText` prints "holder lease L1 holder=agent-a", drops `why`/`until` for `ahead` holds, and reads a missing role as holder — cosmetic, matches the spec's planned example; holds always carry a role (`lock.mjs` `holdsOf`).
  - `[low]` `[patch]` Blind: several branches untested (pool suffix, non-integer `holds_more`, hold without `lease_id`, non-object claimant, helpers copied not shared) — grouped with the verification-gap pool row: patched with an exact-line pool test and a null-resource fallback test; the other branches are defensive reads of states the producer never emits, and `status-view.test.mjs` keeps its harness local too (nothing exported to share).
  - `[low]` `[patch]` Blind: README gives no line templates for STARVING/AWAY/RETIRE?/PENDING — patched: the four templates are spelled out as the code prints them, with the `(<lock>)` omission rule.
  - `[low]` `[reject]` Edge: unparsable threshold time hidden as not-yet-due — same as the first Blind row.
  - `[low]` `[reject]` Edge: non-object entries dropped silently — same as the second Blind row.
  - `[low]` `[reject]` Edge: a non-object hold or an `ahead` hold with no `kind`/`lease_id` prints a stray space — `holdsOf` always writes `kind` and `role`; cosmetic whitespace on a state the producer does not emit.
  - `[low]` `[patch]` Edge: `+N more` was dropped when `holds` is empty but `holds_more > 0` (reachable through the 4 KiB shrink before both keys are deleted) — patched: `pendingText` appends `  +N more` whenever `holds_more` is a positive integer, on the `holds` or the `blocked_by` form; covered by a new test.
  - `[low]` `[reject]` Edge: `plain('')` prints empty and an object prints `[object Object]` — the producer serves `null` (rendered `-`) for missing values and only strings and numbers in printed fields.
  - `[low]` `[reject]` Edge: `claimantText` omits `run` without a `repo` — a deploy Claimant always carries its repo; an agent or person Claimant has neither.
  - `[false]` `[reject]` Edge: clock skew between CLI and hub hides due flags — on big-chungus the CLI and the Hub API share one clock; a Mac waiter's `starving_at` derives from the Mac's `since`, the same skew every other status block already shows.
  - `[false]` `[reject]` Edge: `--json` cannot tell no-call from api-down from not-served — same refutation as the third Blind row.
  - `[low]` `[patch]` Verification gap: the STARVING `pool` segment and the `named()` null-resource fallback were never exercised — patched: a test with `pool: 'phone'` asserts the exact line and one with `resource: null, lock: 'adb'` asserts `adb`.
  - `[low]` `[patch]` Verification gap: producer-to-CLI shapes tied only by hand-built fixtures — patched rather than deferred (test only, no public surface): a round-trip test builds the served object with the real `signals()` and asserts STARVING, AWAY, RETIRE? and PENDING lines.
  - `[low]` `[reject]` Verification gap (other): non-object and NaN-time entries untested — same as the first two Blind rows.
  - `[false]` `[reject]` Intent: on a `mac` or unknown host key no section says `unavailable` (Reading C) — the story's persona is an agent on big-chungus and AD-50's "unavailable otherwise" concerns an asked API; the CLI reaches the Hub API only on the Linux host's loopback, the README already rules that a non-linux key "makes no call and prints no block" for REMOTE HOSTS, and `signals: null` keeps the `--json` shape on every host.
  - `[low]` `[patch]` Intent: no test feeds the CLI the real producer's output — same root cause as the round-trip row; patched there.
  - `[false]` `[reject]` Intent: `not-served` is a reason the story does not name — it is the honest reason for a hub pinned before v1c (a good document with no `signals`), additive, documented in the README and header; a hub mid-rollout (Story 11.10 not yet installed) hits exactly this.

## Design Notes

- **Why linux-only.** The CLI reaches the Hub API only through the same-host client on 127.0.0.1; the Mac and an unknown host already make no call and print no REMOTE HOSTS block (README). SIGNALS follows the same rule so the "byte-identical whatever the host key" test keeps its single difference at the end, and `signals: null` keeps the `--json` shape stable on every host.
- **Example text** (now T0 = 10:20Z):
  ```
  SIGNALS (from the Hub API)
    STARVING  s26 (adb) on linux  agent holder=waiter  waiting since 2026-11-25T10:00:00.000Z  starving since 2026-11-25T10:15:00.000Z
    PENDING  delorenj/gruvato run 77 job android  adb on linux  since 2026-11-25T09:00:00.000Z  blocked by holder lease L1 holder=agent-a why="device proof" until 2026-11-25T11:00:00.000Z; #1 lease L2 holder=agent-b  +2 more
    AWAY  s24 on linux  offline since 2026-11-25T09:40:00.000Z  flagged since 2026-11-25T10:10:00.000Z
    1 listed, not yet due (status --json shows them)
  ```

## Verification

**Commands:**
- `node --test tools/device/status-signals-cli.test.mjs tools/device/status-view.test.mjs tools/device/claims.test.mjs tools/device/hub-device.test.mjs tools/thresholds.test.mjs` -- expected: all pass
- `heavy mise run check` -- expected: actionlint clean, full suite green

## Auto Run Result

**Status: done.** No acceptance criterion needs a human outside the repo, so nothing is owed to an operator. Story 11.10 ships the release that puts this on both hosts.

**Summary.** `hub-device status` on the Linux host now shows a `SIGNALS (from the Hub API)` block after `REMOTE HOSTS`, fed by the same single `GET /status` read (behind the `/health` probe, 5 s cap) that already fed `remote_hosts`. The CLI computes nothing: it compares each served `starving_at`, `flag_at` and `suggest_at` with its own clock and prints `STARVING`, `AWAY` and `RETIRE?` lines for those at or before now. Every `PENDING` delivery prints with the Holds that blocked it (from `holds`, or the event's `blocked_by` for an older pin) and `+N more` when the hub cut the list. Entries not yet due are counted on one line (`N listed, not yet due (status --json shows them)`), a quiet hub prints `none`, and a failure prints `unavailable (<why>)`: `api-down`, `bad-answer`, or `not-served` (a hub before v1c), with every other block unchanged and exit 0. `status --json` gains a top-level `signals` after `remote_hosts`: the served `{starving, pending, away, retire}` copied verbatim (due or not), or `null`. A non-linux host key makes no call, prints no block and carries `signals: null`, as with REMOTE HOSTS. Status stays read-only.

**Files changed.**
- `tools/device/hub-device.mjs`: `remoteHosts` → `hubStatus` (one read for both), `SIGNALS_WHY`/`validSignals`, the Signals renderers and `signalLines`, `--json` `signals`, header usage comment.
- `tools/device/status-signals-cli.test.mjs` (new): 15 hermetic tests, one or more per matrix row, plus one-call, read-only, ASCII, pool and null-resource line shapes, `+N more` without holds, and a round trip through the real `signals()`.
- `tools/device/claims.test.mjs`: the `--json` shape test destructures `signals` (null) beside `remote_hosts`.
- `README.md`: usage line and the status paragraph (block, key, due rule, line templates, reasons).

**Review findings.** 23 findings across 4 layers; every row is in the Review Triage Log.
- 4 patched entries (6 rows, all low): `+N more` kept when `holds` is empty; pool segment and null-resource fallback tested; a producer round-trip test; README line templates.
- 0 deferred.
- Rejected: 12 low (unparsable threshold times and non-object entries, ×3 layers each, are states the producer never emits and a guard would add branches; unescaped quote matches the other blocks; no free-text cap, as elsewhere and `why` is hub-cut; one `nowMs` for the whole render; `holdText` cosmetics; stray whitespace on a kind-less hold; empty-string/object `plain`; `run` without `repo`) and 5 false (`signals: null` reasons are readable from `remote_hosts` and the host key, ×2; CLI and hub share one clock on big-chungus; the linux-only section is the story's big-chungus scope and the REMOTE HOSTS rule; `not-served` is the honest additive reason for a pre-v1c hub).

**Follow-up review: false.** Patched counts: high 0, medium 0, low 4 entries.

**Verification.**
- `node --test tools/device/status-signals-cli.test.mjs tools/device/status-view.test.mjs tools/device/claims.test.mjs tools/device/hub-device.test.mjs tools/thresholds.test.mjs`: 150/150 pass.
- `heavy mise run check`: actionlint clean, full suite 2177/2177 pass.

**Residual risks.**
- A malformed hub entry (no parseable threshold time, or a non-object) is counted as not yet due or skipped in text; `--json` still shows it verbatim.
- Until Story 11.10's `hosts:install`, the installed Hub API serves no `signals`, so the block reads `unavailable (the Hub API serves no signals: a hub release before v1c)`.
