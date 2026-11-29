---
title: 'Story 11.10: Ship the signals release (pre-release half)'
type: 'chore'
created: '2026-11-28'
status: done
operator_actions:
  - 'Merge this story branch into main and push main to origin; the release refuses a main that is not origin/main.'
  - 'Confirm `git ls-remote origin refs/tags/v1 refs/tags/v1.2.63` shows v1 on v1.2.62 and no v1.2.63 tag; if v1 moved or 1.2.63 is taken, retitle the `## v1.2.63` section of docs/hub-releases.md (and its test in tools/ci/v11.test.mjs) first.'
  - 'From a fresh clean clone of main on big-chungus, run `mise run release -- 1.2.63`; confirm every app strict dry run is green, v1 moved to v1.2.63, and `git show v1.2.63` carries the notes and a `Roll back:` line.'
  - 'After the release runner confirms its runs are finished, run `mise run hosts:install` on big-chungus from a clean checkout at tag v1.2.63 (the Mac must be awake); confirm the Hub API and Host Agent /health readbacks print equal contract and hub_version, and the services agree step passes.'
  - 'Run `mise run hosts:smoke` on big-chungus (the signals phase is on by default; add `--lanes --history` when no iOS deploy holds or waits on mac-ios) and confirm HUB_SMOKE_OK v1.2.63 with a `HUB_SMOKE signals: ... listed under signals.starving by /status and hub-device status ... cleared <m> ms after the release` line.'
  - 'Check the Mac Reservation force-release by name once by hand (Story 11.9): reserve `mac-ios` on the Mac, run `POST /reservations/{run_key}/force-release` against big-chungus with the Reservation''s `name`, and confirm the Mac released it (and that a closed lid answers HUB_DEVICE_AWAY, exit 75).'
  - 'Run `git unpushed` after the release and land what it lists; a clean report is the definition of done.'
  - 'If the release is red or anything regresses: move v1 back to v1.2.62, then run `mise run hosts:install -- --allow-downgrade` from a clean checkout at v1.2.62.'
baseline_revision: 'a99f0563f60a6a29468fee9f9e18f625edd8e502'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
  - '{project-root}/_bmad-output/implementation-artifacts/spec-10-5-ship-v1b.md'
  - '{project-root}/docs/hub-api-contract.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Stories 11.1 to 11.9 are on local main (`a99f056`). origin/main `ff83023` is an ancestor. `v1` is on `v1.2.62`, and there is no `v1.2.63` tag. Nothing ships them:
- `docs/hub-releases.md` has no `## v1.2.63` section, so the tag would carry no notes. The AC needs notes saying every new field is additive to contract 1 and ignored by pinned readers, when a pending delivery closes, and how to roll back.
- No fixture asserts that the readers an older pin has give the same answers when the log carries v1c's additions (`delivered` events, `holds`/`holds_more` on a timeout). The v1b twin in `tools/ci/event-vocabulary.test.mjs` covers only the v1b names.
- No test pins that the contract doc keeps a dated note for every additive field Epic 11 ships.
- The AC's live starving check is a hand-typed sequence: take a Lease, start a waiter, curl `/status`, run `hub-device status`, release, check the entry clears. Every later release that touches queues, tickets or signals would have to repeat it.

**Approach (`belsky-doctrine`).** "Ship the signals release" is one release. One level up is every post-install check that the hub's judgements are served live through both surfaces.
1. `mise run hosts:smoke` gains a default-on signals phase (`signalsCheck`, step 5f, `--no-signals` skips it) on the test phone. A waiter queued behind a Lease must show under `signals.starving` in both `GET /status` and `hub-device status --json`, with the same entry, the policy's `starving_at`, and it must clear after the release.
2. The v1c pinned-reader fixture, plus a contract-doc dated-note test.
3. The `## v1.2.63` notes and their test, plus the README and `mise.toml` text.
4. `mise run check` green on Node 24 and on Node 26.

The release, `hosts:install` on both hosts, the live smoke, the Mac force-release check and `git unpushed` after the release go to the operator. The release refuses a `main` that is not `origin/main`, and the orchestrator merges this branch.

## Boundaries & Constraints

**Always:**
- Node 24 ESM, `node:` builtins only. Tests are hermetic: a fake `cli`, `fetchImpl`, `now` and `sleep`. Every wait is a bounded `for` loop (AD-19) using the injected `sleep`. Add no `setInterval` or `setTimeout`.
- `signalsCheck({target, tag, ref, cli, api, policy, now, sleep, log})` is exported from `tools/hosts/smoke.mjs`.
  - `api` is `apiCaller(fetchImpl, policy)`. `policy.signals.starvation_wait_min` must be a positive finite number, else a `TypeError`.
  - Ids are `<tag>-a-sig` (the holder) and `<tag>-b-sig` (the waiter). The holder is `hosts:smoke` and the why is `hosts:smoke <ref> signals`.
- The sequence:
  1. Read `hub-device status --json`. The target must be listed, free, with nobody waiting, else fail and take nothing.
  2. Take A through `POST /leases` (`for_ms: HOLD_FOR_MS`).
  3. Start B through `POST /leases` with `wait_ms: HOLD_WAIT_MS`. B's call stays pending.
  4. Poll one pair of reads per `WAITER_POLL_MS`, for at most `SIGNALS_SHOW_WITHIN_MS = 10_000`: `GET /status` (`body.signals.starving`) and `status --json` (`signals.starving`). It passes when both list an entry with `lease_id === B`. Then judge it at once:
     - the two entries must be deep-equal;
     - `claimant.kind` is `agent` and `claimant.holder` is `hosts:smoke`;
     - `since` is ISO;
     - `starving_at === new Date(Date.parse(since) + starvation_wait_min * 60_000).toISOString()`;
     - no entry has `lease_id === A`.
  5. Release A through `POST /leases/A/release`. Await B, which must be granted.
  6. Poll the same pair until neither lists A or B, within 10 s of the release.
  7. Release B.
- Failures:
  - B's wait ends before step 4 passes: fail.
  - A `/status` answer that is not 200, or has no `signals.starving` array, fails at once: `the Hub API serves no signals ...`.
  - A `status --json` whose `signals` is null or has no `starving` array fails at once, naming the CLI.
  - Every failure releases each live id through `hub-device release` (newest first, each one logged), then awaits the pending wait, then throws `HUB_SMOKE_FAILED signals: ...`.
- Log one line: `HUB_SMOKE signals: <B> waiting on <target> listed under signals.starving by /status and hub-device status (host <host>, since <since>, starving_at <starving_at>, +<min> min), in <n> ms; cleared <m> ms after the release`. It resolves `{target, id, host, since, starvingAt, shownMs, clearedMs}`.
- In `hubSmoke`, `signals` defaults to `false`, so every existing call list is unchanged. It must be a boolean, else a `TypeError`. It runs as step 5f after 5e, on the test phone, through `stop('signals', ...)`. `HUB_SMOKE_OK` is unchanged.
- On the CLI the phase is on by default and `--no-signals` turns it off. `parseSmokeArgs` returns `signals`, and `runEntry` forwards it.
- The pinned-reader fixture is a new test in `tools/ci/event-vocabulary.test.mjs`. It compares a base log with the same log plus v1c additions:
  - the additions: `noteDelivered` events (the real function) for the pending repo/run and for another repo, and the same `delivery-pending` timeout carrying `holds` (one entry) and `holds_more: 2`;
  - `eta` and `leaseHoldersSince` must be deep-equal across the two logs;
  - `deliveryPendingEvent` must find the same event once `holds`/`holds_more` are removed.
- The contract note test (in `tools/hub-api/contract.test.mjs`): `docs/hub-api-contract.md` has a `2026-11-28` note naming each of `claimant_kind`, `holds`, `holds_more`, `since`, `delivered`, `signals`, and the Story 11.9 forward by `name`.
- The `## v1.2.63` section goes above `## v1.2.62`. It must state:
  - Epic 11 on top of v1.2.62, and what each story added: the `signals` and `capacity` policy blocks; `claimant_kind`; `holds`/`holds_more`; `delivered` and the pending fold; reading `since`; `signals.mjs`; `/status.signals` in every frame; the CLI Signals section; the Reservation forward by name.
  - Every new field is additive to contract 1 and ignored by pinned readers. `contract` stays 1, and v1c adds no hub error code.
  - A pending delivery now closes only at a `delivered`, a same-repo `refused` or a same-repo deploy `acquire`. It never closes on time, or on a `hub-job` acquire.
  - The deploy path's only touches go through `lock.mjs` (`holds` on timeouts, `noteDelivered`). No deploy command imports a v1c module (`tools/deploy-path.test.mjs`).
  - No unit or plist is added.
  - Rolling back is `hosts:install` of the previous tag: move `v1` back, then `mise run hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.62`. `delivered` events stay in the log and are ignored.
  - The signals smoke phase.
  - "Test changes you will see": every suite from `git diff --name-status v1.2.62 HEAD -- '*.test.mjs'`, by path, including this story's.

**Never:**
- Run `mise run release`, `hosts:install`, `systemctl`, `launchctl`, a real deploy, a live Lease or a live `/status` call.
- Touch ports 8794 or 8795, or either host's lock dir or event dir.
- Move or push a tag, or push main.
- Change a route, a response key, `contract-freeze.json`, `lock.mjs`, `claims.mjs`, `signals.mjs`, the Hub API, the Host Agent, the deploy path, `policy.json`, `AGENTS.md`, `CLAUDE.md` or `sprint-status.yaml`.
- Run the smoke from `hosts:install`.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| Signals happy | B listed in both with equal entries, `starving_at = since + 15 min`; cleared after the release | the `HUB_SMOKE signals:` line, then retire and the unchanged OK | — |
| `signals: false` | hubSmoke default | the exact existing call list (no extra `/status` or `/leases`) | — |
| Shows late | the first reads lack B, a later read has it | passes; `shownMs` is the time to the passing read | — |
| Never listed | B never in `starving` within 10 s (fake clock) | fails `... not listed under signals.starving within 10 s`; no read after the deadline | A and B released, phone retired |
| Surfaces disagree | the CLI entry differs from the API entry | fails at once, naming both | released, retired |
| Wrong threshold | `starving_at` is not `since + starvation_wait_min` | fails at once, naming both times | released, retired |
| Wrong claimant / holder listed | `claimant.kind` is not `agent`, or A is listed | fails at once | released, retired |
| No signals served | `/status` without `signals`, or CLI `signals: null` | fails at once (`serves no signals`) | released, retired |
| Never cleared | B still listed 10 s after the release | fails `... still listed ... after the release` | B released, retired |
| Target busy | the phone is held or has a waiter | fails, nothing taken | retired |
| B ends early | B's wait answers before it is listed | fails naming the answer | released, retired |
| Args | `--no-signals`; default | `signals: false` / `true` forwarded | — |

</intent-contract>

## Code Map

- `tools/hosts/smoke.mjs`:
  - the header (L1-36): add step 5f.
  - the constants (L43-62): add `SIGNALS_SHOW_WITHIN_MS`.
  - `apiCaller` (L81): `GET` with no body, never rejects.
  - `holdParity` (L132-302): the pattern for doors, `readStatus`, the bounded wait poll (L198-210), the `live`/`pending` `undo`, and `brief`/`parseJson`. `isObject` and `isoTime` are existing helpers.
  - `hubSmoke` (L748): add the `signals` option and its type check (beside L783). Run 5f after 5e (L897), inside the same `try`/`stop`.
  - `parseSmokeArgs` (L942) and `runEntry` (L962): `--no-signals`.
- `tools/device/hub-device.mjs` L571-572: `status --json` carries `signals: signals.list`, the served `{starving,...}` verbatim (null when unavailable). `hubStatus` (L487) reads `/status` only for host key `linux`.
- `tools/registry/signals.mjs` L147-171: the starving entry is `{host, resource, pool, lock, lease_id, request, claimant:{kind,holder,repo,run}, since, starving_at}`. A Lease waiter's `claimant_kind` defaults to `agent` (`claims.mjs` L803).
- `tools/hosts/smoke.test.mjs`:
  - `holdsWorld` (L265) is the fake for the Hold routes plus `status --json`. Extend it, or add a `signalsWorld` beside it, with a `/status` GET route and `signals` in the CLI JSON, driven by knobs.
  - The arg tests are at L549-597 and L912-930.
  - `runEntry` forwarding asserts exact objects: add `signals`.
- `tools/ci/event-vocabulary.test.mjs` L551-597: the v1b old-readers twin is the pattern. `noteDelivered`/`noteRefused` are at `lock.mjs` L2149/L2174 and `deliveryPendingEvent` at L2136. Use `lockModule.noteDelivered` (already imported as `lockModule`).
- `tools/hub-api/contract.test.mjs`: add the dated-note test near L657. The notes themselves are `docs/hub-api-contract.md` L5-17.
- `docs/hub-releases.md` L7: the new section goes above `## v1.2.62`. Sources: the 11.x spec Auto Run Results and the contract L5-17.
- `tools/ci/v11.test.mjs` L1027: the v1.2.60 test is the pattern. Add a `v1.2.63` test above it. Assert each suite by path, and that the section fits `notesMaxBytes`.
- `README.md` L349-353 and the smoke paragraph; `mise.toml` L164 (`hosts:smoke` description): add the signals phase and `--no-signals`.
- Live facts (2026-11-28):
  - `v1` and `v1.2.62` peel to `320f42f`, and there is no `v1.2.63`.
  - origin/main `ff83023` is an ancestor of HEAD.
  - `git diff --name-only v1.2.62 HEAD` adds no hub unit or plist; `agents/hermes/pm/.scripts/70-systemd.sh` is the PM scaffold.
  - The non-epic code changes since v1.2.62 are comment-only (DeLoSecrets wording, `491d055`, `46cc78b`).
  - v1.2.62's `hosts.mjs` has `--allow-downgrade`.

## Tasks & Acceptance

**Execution:**
- [x] `tools/hosts/smoke.mjs` -- `signalsCheck`, the constant, `signals` in hubSmoke (5f), `--no-signals`, the header -- the repeatable live starving check.
- [x] `tools/hosts/smoke.test.mjs` -- every matrix row, the `signals: false` call list, parsing and forwarding.
- [x] `tools/ci/event-vocabulary.test.mjs` -- the v1c pinned-reader fixture.
- [x] `tools/hub-api/contract.test.mjs` -- the dated-note test.
- [x] `docs/hub-releases.md`, `tools/ci/v11.test.mjs` -- the `## v1.2.63` section and its test.
- [x] `README.md`, `mise.toml` -- the signals phase text.
- [x] Verification -- `heavy mise run check`, then `heavy mise run --tool node@26 check`, one after the other.

**Acceptance Criteria:**
- Given HEAD, when `mise run check` runs on Node 24 and on Node 26, then both are green, including the contract test and the dated-note test.
- Given `docs/hub-releases.md`, when `releaseNotes(text, 'v1.2.63')` reads it, then it states:
  - that every new field is additive to contract 1 and ignored by pinned readers;
  - the pending-close rule;
  - the rollback as `hosts:install` of `v1.2.62`;
  - the smoke phase and the test changes.
- Given a log with v1c additions, when an older pin's readers run, then their answers equal those on the log without them.
- Given an installed pair, when `mise run hosts:smoke` runs on big-chungus, then it ends `HUB_SMOKE_OK` only after the waiter was listed under `signals.starving` identically by `/status` and `hub-device status`, with the policy's `starving_at`, and was cleared by the release.
- Given the operator-owed half, when this story finishes, then the spec is `awaiting-operator` with each item under `operator_actions`:
  - merge and push;
  - release 1.2.63;
  - `hosts:install` on both hosts with equal readbacks;
  - the smoke;
  - the Mac Reservation force-release check;
  - `git unpushed`.

## Spec Change Log

## Review Triage Log

### 2026-11-28 — Review pass
- verdicts: 26 findings — high 0, medium 0, low 13, false 13, maybe-false 0
- findings:
  - `[false]` `[reject]` blind: `undo` releases B (still queued) before A, so B may be granted and keep the phone — a release of a waiter is a cancel (`claims.mjs` L1143 answers `cancelled`), so B is withdrawn before A is released; `holdParity` uses the same newest-first undo.
  - `[low]` `[reject]` blind: no test for a cleanup release that fails — the failure is logged and the outer `stop` still retires the phone, as in `holdParity`; a state not shown.
  - `[false]` `[reject]` blind: default-on phase never run live; time-varying fields could break `isDeepStrictEqual` — a starving entry has no time-varying field (`signals.mjs` L157-167: host, resource, pool, lock, lease_id, request, claimant, since, starving_at); the first live run is the operator's smoke, which is what the smoke is for.
  - `[false]` `[reject]` blind: the frontmatter is `in-review`, not `awaiting-operator` — transitional; finalization writes `awaiting-operator`.
  - `[low]` `[reject]` blind: the smoke operator action omits `--restart` — the fix edits this build's spec.
  - `[low]` `[reject]` blind: the Mac force-release operator check has no lane-free precondition — the fix edits this build's spec.
  - `[false]` `[reject]` blind: the pinned-reader fixture runs HEAD's readers, not v1.2.62's — checked: `tools/ci/lib/eta.mjs` is unchanged since v1.2.62, and `lock.mjs`'s and `events.mjs`'s hunks since v1.2.62 touch only `holdsOf`, `queuedLock`, `noteDelivered`, `fit` and `followEvents.position`, so `eta`, `leaseHoldersSince`, `deliveryPendingEvent` and `readEvents` are byte-identical to v1.2.62's.
  - `[low]` `[reject]` blind: the notes' test-changes list is hand-typed and not checked against git — every release test since v1.2.58 pins its list the same way; a git-derived check needs tags in CI clones.
  - `[low]` `[reject]` blind: several notes regexes are weak — release notes are prose; the behaviour they name is pinned by its own suites.
  - `[low]` `[reject]` blind: the smoke checks only `signals.starving` — the AC's live check is starving only, and the `/status` key set including `signals` is pinned by `contract.test.mjs` L483.
  - `[low]` `[reject]` blind: no `hubSmoke` test with every phase on — grouped with the verification-gap row; each phase cleans its own ids and the release < signals < retire order is asserted; a combined fake world is more than a direct correction.
  - `[low]` `[patch]` blind: the header's cleanup sentence names only the holds and stream phases — fixed: it now names holds, stream, lanes and signals. The README placement and the long `mise.toml` line follow the existing style of every phase since 6.12 (rejected parts).
  - `[false]` `[reject]` edge: a policy without `signals` is caught only at 5f — `loadPolicy` is strict and requires the `signals` block (`policy.mjs` L162, L264), so the real path cannot lack it; a test policy without it is a `TypeError` at 5f.
  - `[low]` `[reject]` edge: the clear poll's deadline starts before `await waited` — the poll stays bounded by `tries`, and the grant is handed to the waiting connection at the release; a slow grant fails loudly.
  - `[false]` `[reject]` edge: `undo` order leaves B held — as blind's first row.
  - `[low]` `[reject]` edge: a `status --json` with no `waiters` array reads as nobody waiting — `status --json` always carries `waiters` (the same read `holdParity` makes); a guard for a state not shown.
  - `[false]` `[reject]` edge: an entry without `host` logs `host undefined` — every starving entry carries `host` (`signals.mjs` L157).
  - `[false]` `[reject]` edge: an offset-form `since` would fail the string compare — the served `since` is always `toISOString()` (`isoOf`, `signals.mjs` L156), the form the expectation is rebuilt in.
  - `[false]` `[reject]` edge: the fixture runs HEAD's readers — as blind's fixture row.
  - `[low]` `[reject]` edge: no fixture for pinned readers of `signals`, `claimant_kind`, `since` — those are JSON keys on `/status` and views; a reader that never names a key cannot change on it, and the reverse direction (rows from older pins without them) is pinned by 11.2's and 11.5's suites.
  - `[low]` `[reject]` verification-gap: the signals phase's order among the phases is not pinned with every phase on — as blind's combined-phase row.
  - `[false]` `[reject]` intent: the frontmatter reads `in-review` while the result says awaiting-operator — transitional; finalization writes `awaiting-operator`.
  - `[false]` `[reject]` intent: the live signals check is built but never run — by design: it needs the installed pair, an operator action.
  - `[false]` `[reject]` intent: several ACs are satisfied only as hand-off items — the invocation's operator clause routes release, install and live checks to `operator_actions`.
  - `[false]` `[reject]` intent: the notes describe a tag that does not exist yet — by design: `docs/hub-releases.md` requires the section before the release, which reads it from the tagged commit.
  - `[low]` `[reject]` intent: the test-changes list can go stale, and the Epic 12 claim is forward-looking — the list is as blind's row; the Epic 12 sentence is the epics-v1c plan.

## Design Notes

**Why the waiter is the smoke's own agent Lease, not a deploy.** A deploy-shaped wait needs a real deploy job. Starving treats `deploy`, `agent` and `person` alike (`STARVING_KINDS`). A Lease waiter proves the whole served path on the test phone and touches no real device: the ticket, `statusView`, `signals()`, `/status`, and the CLI's verbatim copy. The 15-minute flag itself is a reader's own `now >= starving_at` comparison, pinned by 11.6/11.8's tests. The smoke checks the served time exactly.

**Why default on.** It runs on the test phone like the holds phase does, so every release's smoke checks signals.

```text
HUB_SMOKE signals: smoke-x-b-sig waiting on smoke-x listed under signals.starving by /status and hub-device status (host linux, since 2026-11-28T20:00:00.400Z, starving_at 2026-11-28T20:15:00.400Z, +15 min), in 520 ms; cleared 480 ms after the release
```

## Verification

**Commands:**
- `node --test tools/hosts/smoke.test.mjs tools/ci/event-vocabulary.test.mjs tools/hub-api/contract.test.mjs tools/deploy-path.test.mjs` -- expected: all pass
- `node --test --test-name-pattern 'v1.2.63' tools/ci/v11.test.mjs` -- expected: pass
- `heavy mise run check` and `heavy mise run --tool node@26 check` -- expected: green

## Auto Run Result

Status: awaiting-operator

**Status: awaiting-operator.** Everything an agent can do is done and committed on the story branch. What is owed needs the real hosts, or comes after the orchestrator's merge: the merge and push, the release of 1.2.63 (strict dry runs, `v1` moved), `hosts:install` on both hosts with equal `contract` and `hub_version` readbacks, the live smoke (with its signals phase), the Mac Reservation force-release check and `git unpushed`. Each one is listed under `operator_actions` in the frontmatter. The two live checks the AC counts as passed (the starving flag on the S26, the Mac force-release) are listed there too.

### Summary

- **For this release:**
  - The `## v1.2.63` notes are written and pinned by a test (`tools/ci/v11.test.mjs`). They cover Epic 11 on top of v1.2.62, story by story.
  - They state that every new field is additive to contract 1 and ignored by pinned readers, that `contract` stays 1, and that no hub error code is added.
  - They give the pending-close rule (`delivered`, same-repo `refused`, same-repo deploy `acquire`; never on time or a `hub-job` acquire), and the deploy path's only touches through `lock.mjs`.
  - They state that no unit or plist is added, give the rollback (`hosts:install -- --allow-downgrade` of `v1.2.62`), the signals smoke, and every changed and new suite by path.
  - A v1c pinned-reader fixture (`tools/ci/event-vocabulary.test.mjs`) shows that `eta`, `leaseHoldersSince` and `deliveryPendingEvent` answer the same with `delivered` events and `holds`/`holds_more` in the log. These readers are byte-identical to v1.2.62's.
  - A contract test (`tools/hub-api/contract.test.mjs`) pins a `2026-11-28` note for each of `claimant_kind`, `holds`, `holds_more`, `since`, `delivered` and `signals`, and for the 11.9 forward by `name`.
- **For the level above, every post-install check that the hub's judgements are served live through both surfaces (`belsky-doctrine`):**
  - `mise run hosts:smoke` runs `signalsCheck` by default, as step 5f on the test phone. `--no-signals` skips it.
  - A waiter queued behind a Lease must show in `GET /status` and in `hub-device status --json` as one deep-equal entry: claimant `agent` `hosts:smoke`, an ISO `since`, and `starving_at` equal to `since` plus the policy's `signals.starvation_wait_min`. The holder must not be listed.
  - The release must then clear both lists within 10 s.
  - Every later release that touches queues, tickets or signals gets this check without a hand-typed sequence.

### Files changed

- `tools/hosts/smoke.mjs`: `signalsCheck`, `SIGNALS_SHOW_WITHIN_MS`, the `signals` option of `hubSmoke` (step 5f), `--no-signals` (on by default in the CLI), and the header, whose cleanup sentence now names every phase.
- `tools/hosts/smoke.test.mjs`: a `signalsWorld` fake, every matrix row, the `signals: false` call list, argument parsing and forwarding. The existing exact-object tests gained `signals`.
- `tools/ci/event-vocabulary.test.mjs`: the v1c pinned-reader fixture.
- `tools/hub-api/contract.test.mjs`: the dated-note test.
- `docs/hub-releases.md`, `tools/ci/v11.test.mjs`: the `## v1.2.63` section and its test.
- `README.md`, `mise.toml`: the signals phase and `--no-signals`.
- `_bmad-output/implementation-artifacts/spec-11-10-ship-the-signals-release.md`: this spec.

### Review findings

- **Totals:** 26 findings (blind 12, edge 8, verification-gap 1, intent 5). High 0, medium 0, low 13, false 13, maybe-false 0.
- **Patches applied (low, 1 entry):** the header's cleanup sentence names every phase.
- **Deferred:** none.
- **Rejected, false (13):**
  - the undo order (two rows): a waiter's release is a cancel;
  - time-varying fields in the entry (there are none);
  - the transitional status (two rows);
  - the fixture running HEAD's readers (two rows): they are byte-identical to v1.2.62's;
  - a policy without `signals` (strict parsing requires it);
  - a missing `host`;
  - an offset-form `since`;
  - three intent rows on the operator-owed and pre-tag shape.
- **Rejected, low (12):**
  - a failed cleanup release untested;
  - two operator-action edits (fixes edit this spec);
  - the hand-typed suite list (two rows);
  - weak notes regexes;
  - starving-only smoke;
  - the combined-phase `hubSmoke` test (two rows);
  - the clear-poll deadline start;
  - a missing `waiters` array;
  - pinned readers of JSON-only keys.

  Each reason is in the Review Triage Log.

### Follow-up review

`followup_review_recommended: false`. This was the first pass, and it patched high 0, medium 0, low 1 entry.

### Verification

- After the review patch, run one after the other:
  - `heavy mise run check` on Node 24: 2212/2212, exit 0.
  - `heavy mise run --tool node@26 check` on Node 26.13.0: 2212/2212, exit 0.
- Before the patch, both were also green: 2212/2212 each.
- Focused runs:
  - `node --test tools/hosts/smoke.test.mjs tools/ci/event-vocabulary.test.mjs tools/hub-api/contract.test.mjs tools/deploy-path.test.mjs`: 184/184.
  - `node --test --test-name-pattern v1.2.63 tools/ci/v11.test.mjs`: 1/1.
- Matrix audit: every I/O row has a passing test. The rows are signals happy, `signals: false`, shows late, never listed (plus one surface only, and a frozen clock), surfaces disagree, wrong threshold, wrong claimant, A listed, no signals served (three forms), never cleared, target busy, B ends early, and args.
- Live facts (read-only, 2026-11-28):
  - `v1` and `v1.2.62` peel to `320f42f`, and there is no `v1.2.63`.
  - origin/main `ff83023` is an ancestor of the branch.
  - `git diff --name-only v1.2.62 HEAD` adds no hub unit or plist.
  - v1.2.62's `hosts.mjs` has `--allow-downgrade`.

### Residual risks

- The signals phase has never run live. Its first live run is the operator's `hosts:smoke`. The fake world matches the entry shape of `tools/registry/signals.mjs`, but it is not the real service.
- Because the phase is on by default, a mismatch between the fake and the real `/status` or `status --json` would fail every smoke until fixed. `--no-signals` is the escape hatch.
- Local main (`a99f056`) is ahead of origin/main (`ff83023`) by the whole of Epic 11, so the release must wait for the merge and push.

## Operator Confirmation

Confirmed 2026-11-29: the external actions this story owed were carried out.

- Merge this story branch into main and push main to origin; the release refuses a main that is not origin/main.
- Confirm `git ls-remote origin refs/tags/v1 refs/tags/v1.2.63` shows v1 on v1.2.62 and no v1.2.63 tag; if v1 moved or 1.2.63 is taken, retitle the `## v1.2.63` section of docs/hub-releases.md (and its test in tools/ci/v11.test.mjs) first.
- From a fresh clean clone of main on big-chungus, run `mise run release -- 1.2.63`; confirm every app strict dry run is green, v1 moved to v1.2.63, and `git show v1.2.63` carries the notes and a `Roll back:` line.
- After the release runner confirms its runs are finished, run `mise run hosts:install` on big-chungus from a clean checkout at tag v1.2.63 (the Mac must be awake); confirm the Hub API and Host Agent /health readbacks print equal contract and hub_version, and the services agree step passes.
- Run `mise run hosts:smoke` on big-chungus (the signals phase is on by default; add `--lanes --history` when no iOS deploy holds or waits on mac-ios) and confirm HUB_SMOKE_OK v1.2.63 with a `HUB_SMOKE signals: ... listed under signals.starving by /status and hub-device status ... cleared <m> ms after the release` line.
- Check the Mac Reservation force-release by name once by hand (Story 11.9): reserve `mac-ios` on the Mac, run `POST /reservations/{run_key}/force-release` against big-chungus with the Reservation's `name`, and confirm the Mac released it (and that a closed lid answers HUB_DEVICE_AWAY, exit 75).
- Run `git unpushed` after the release and land what it lists; a clean report is the definition of done.
- If the release is red or anything regresses: move v1 back to v1.2.62, then run `mise run hosts:install -- --allow-downgrade` from a clean checkout at v1.2.62.

_Appended by the bmad-loop orchestrator (`bmad-loop confirm`, #335): a human confirmed these external actions out of band, and the story was advanced from `awaiting-operator` to `done`._
