---
title: 'Story 12.7: Ship the capacity release (pre-release half)'
type: 'chore'
created: '2026-11-29'
status: done
operator_actions:
  - 'Merge this story branch into main and push main to origin; the release refuses a main that is not origin/main.'
  - 'Confirm `git ls-remote origin refs/tags/v1 refs/tags/v1.2.65` shows v1 on v1.2.64 and no v1.2.65 tag; if v1 moved or 1.2.65 is taken, retitle the `## v1.2.65` section of docs/hub-releases.md (and its test in tools/ci/v11.test.mjs) first. From a fresh clean clone of main on big-chungus, run `mise run release -- 1.2.65`; confirm every app strict dry run is green, v1 moved to v1.2.65, and `git show v1.2.65` carries the notes and a `Roll back:` line.'
  - 'After the release runner confirms its runs are finished, run `mise run hosts:install` on big-chungus from a clean checkout at tag v1.2.65 (the Mac must be awake); confirm the Hub API and Host Agent /health readbacks print equal contract and hub_version, and the services agree step passes.'
  - 'Run `mise run hosts:smoke` on big-chungus (the capacity phase is on by default) and confirm HUB_SMOKE_OK v1.2.65 with a `HUB_SMOKE capacity: pool phone over ...: /capacity and hub-device capacity agree (method btr, ...)` line. Then by hand, curl `/capacity?pool=phone` on 127.0.0.1:8794 against `hub-device capacity --pool phone --json` (not `?days=14`, which is a bad-query) and confirm one answer.'
  - 'Run `git unpushed` after the release and land what it lists; a clean report is the definition of done.'
  - 'If the release is red or anything regresses: move v1 back to v1.2.64, then run `mise run hosts:install -- --allow-downgrade` from a clean checkout at v1.2.64. Do not roll an app back past a v1.2.65 deploy that wrote a release-notes.json with a `provenance` key (a first-build or legacy-plan deploy): v1.2.64 refuses that object and its page publish fails, so roll that app forward instead.'
baseline_revision: '1ce3036d0232f208c40098cbe23e8b20f51b64c9'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-12-context.md'
  - '{project-root}/_bmad-output/implementation-artifacts/spec-11-10-ship-the-signals-release.md'
  - '{project-root}/docs/hub-api-contract.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Stories 12.1 to 12.6 are on main (`1ce3036`), and so is MOBI-9's release-notes integrity work (`c9ef1cd`, `0c334e3`). origin `v1` is `v1.2.64` (`5ee44dc`), and there is no `v1.2.65` tag. Nothing ships these changes:
- `docs/hub-releases.md` has no `## v1.2.65` section. The AC needs the method stated in one paragraph, the low-data rule, and the fact that pinned readers ignore the new route.
- The Story 5.1 conformance table (`tools/deploy-path.test.mjs`) does not name the v1c files. It covers them only through the `tools/registry/` and `tools/hub-api/` directory entries, so moving a v1c module elsewhere would go unnoticed.
- The AC's live check (curl `/capacity` against `hub-device capacity`) is typed by hand. Its literal `?days=14` is a `bad-query` (the route takes `from`, `to`, `pool` and `resource` only).

**Approach (`belsky-doctrine`).** "Ship the capacity release" is one release. One level up is every post-install check that a hub-computed answer is served the same through both surfaces.
1. `mise run hosts:smoke` gains a default-on, read-only capacity phase (`capacityCheck`, step 5g; `--no-capacity` skips it). `GET /capacity?pool=phone` and `hub-device capacity --pool phone --days <default_window_days> --json` must give the same answer, with `method.name: "btr"`.
2. A v1c table in the conformance test.
3. The `## v1.2.65` notes and their test, plus the README and `mise.toml` text.
4. `mise run check` green on Node 24 and Node 26.

The release, `hosts:install` on both hosts, the live smoke and `git unpushed` go to the operator.

## Boundaries & Constraints

**Always:**
- Node 24 ESM, `node:` builtins only. Tests are hermetic: a fake `cli`, `fetchImpl`, `now` and `sleep`. Every retry is a bounded `for` loop (AD-19). Add no timer.
- `capacityCheck({ref, cli, api, policy, pool = 'phone', now, sleep, log})` is exported from `tools/hosts/smoke.mjs`.
  - `days` is `policy.capacity.default_window_days`. It must be a positive whole number, else a `TypeError`.
  - It is read-only: nothing is taken, so there is nothing to undo.
- One pair of reads:
  - the API read is `api({method: 'GET', path: '/capacity?pool=<pool>'})`, with the hub's default window;
  - the CLI read is `cli(['capacity', '--pool', pool, '--days', String(days), '--json'])`.
  - Either one failing fails at once:
    - an API answer that is not 200 with `format: 1` and a `targets` array: the message names the status, code and detail (a `404 HUB_NO_ROUTE` means the installed service predates `/capacity`);
    - a CLI exit that is not 0, or a body that is not JSON: the message names `brief(...)`.
- Comparing a pair: `format`, `contract`, `window`, `partial` and `targets` must be deep-equal. `checked_at` and `synced_through` are per call and are never compared.
- At most `CAPACITY_PAIRS = 3` pairs, with no sleep between them. A pair that differs (a minute boundary, or a peer push between the reads) is read again. After the last pair, it fails, naming the first differing key with both values cut to 200 characters.
- Judging the agreed answer:
  - exactly one target, whose `target` is `{kind: 'pool', id: pool}`;
  - `method.name === 'btr'`;
  - `sample.arrivals`, `holds`, `flexible`, `pinned` and `censored` are non-negative integers;
  - `flags` is an array, and each flag is in `CAPACITY_FLAGS` (imported from `tools/registry/capacity.mjs`);
  - `window.to − window.from === days × 86 400 000`.
- It logs `HUB_SMOKE capacity: pool <pool> over <from>/<to>: /capacity and hub-device capacity agree (method btr, c <c>, <arrivals> arrivals: <pinned> pinned, <flexible> flexible, <holds> held; flags <list or none>), pair <n>, in <ms> ms` and resolves `{pool, window, c, sample, flags, pairs, ms}`. Failures throw `HUB_SMOKE_FAILED capacity: ...` with `detail`.
- In `hubSmoke`, `capacity` defaults to `false`, so every existing call list is unchanged. It must be a boolean, else a `TypeError`. It runs as step 5g after 5f, through `stop('capacity', ...)`. `HUB_SMOKE_OK` is unchanged. `parseSmokeArgs` returns `capacity` (true unless `--no-capacity`), and `runEntry` forwards it.
- `tools/deploy-path.test.mjs` exports a frozen `V1C` table. It holds `tools/registry/signals.mjs`, `tools/registry/capacity.mjs`, `tools/hub-api/capacity-fold.mjs`, `tools/hub-api/capacity-answer.mjs` and `tools/hub-api/pending.mjs`. A test asserts:
  - each file exists;
  - each is covered by `FORBIDDEN`;
  - `violations(repoRoot, {forbidden: V1C})` is `[]`.
- The `## v1.2.65` section goes above `## v1.2.64`. It states:
  - Epic 12 on top of v1.2.64, story by story.
  - The method in one paragraph: a bounded trace replay at c and c + 1, measured figures always from logged outcomes, the one-more figure always a `{lo, hi}` range, and the modelled Erlang C × Allen-Cunneen point only where valid.
  - That a low-data answer shows a replayed range and no point number (`model: null`).
  - `GET /capacity` is additive to contract 1, Hub API only, and pinned readers ignore it. `contract` stays 1, and no error code is added.
  - No deploy command imports a v1c module (`tools/deploy-path.test.mjs`, the `V1C` table).
  - MOBI-9's release-notes integrity in this pin.
  - No unit or plist is added.
  - The rollback: move `v1` back to `v1.2.64`, then run `hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.64`.
  - The capacity smoke phase.
  - "Test changes you will see": every suite from `git diff --name-status v1.2.64 HEAD -- '*.test.mjs'`, plus this story's.

**Never:**
- Run `mise run release`, `hosts:install`, `systemctl`, `launchctl`, a real deploy or a live Hub API call.
- Touch ports 8794 or 8795, or either host's lock dir or event dir.
- Move or push a tag, or push main.
- Change a route, a response key, `contract-freeze.json`, `capacity.mjs`, `capacity-fold.mjs`, the Hub API, `hub-device.mjs`, the deploy path, `policy.json`, `AGENTS.md`, `CLAUDE.md` or `sprint-status.yaml`.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| Agree | both read the same answer, `btr`, one pool target | the `HUB_SMOKE capacity:` line, `pairs: 1` | — |
| Minute boundary | pair 1's windows differ, pair 2 agrees | passes with `pairs: 2` | — |
| Never agree | all 3 pairs differ in `targets` | fails naming `targets` and both values | — |
| Per-call keys | `checked_at`/`synced_through` differ | still agrees | — |
| Old service | API 404 `HUB_NO_ROUTE` | fails at once naming status and code | — |
| CLI down | CLI exit 1 `HUB_API_DOWN` | fails at once naming the exit | — |
| Wrong method / target / flag / sample / span | `method.name: 'x'`, two targets, an unknown flag, a negative count, a 7-day span | fails naming it | — |
| `capacity: false` | hubSmoke default | the exact existing call list | — |
| In hubSmoke | `capacity: true` and the API refuses | `HUB_SMOKE_FAILED capacity: ...`, the phone retired | retired |
| Args | `--no-capacity`; default | `capacity: false` / `true` forwarded | — |
| Bad policy | `default_window_days` 0 or missing | `TypeError` | — |

</intent-contract>

## Code Map

- `tools/hosts/smoke.mjs`:
  - the header (L1-42): add step 5g and name capacity in the cleanup sentence.
  - the constants (L53-76): add `CAPACITY_PAIRS`.
  - `apiCaller` (L95): `GET` with no body, never rejects.
  - `historyCheck` (L677) is the read-only pattern: `fail`, the status/code/detail message, `isObject`, and no undo.
  - `signalsCheck` (L778): the `run` wrapper that never rejects, `brief`, and `parseJson`.
  - `hubSmoke` (L918): add the `capacity` option and its check (beside L946), and run 5g after 5f (L1072-1076).
  - `parseSmokeArgs` (L1117) and `runEntry` (L1137): `--no-capacity`, and the usage string.
- `tools/registry/capacity.mjs` L49: `CAPACITY_FLAGS`. Import it; never restate it.
- `docs/hub-api-contract.md` L453-520: the `/capacity` query and answer keys. `target` is `{kind, id, host}`, and the sample keys are listed there.
- `tools/device/hub-device.mjs` (12.6): `capacity --json` prints the served body unchanged. `--days n` sends `to` = the clock floored to the minute, and `from` = `to − n` days. The hub defaults `to` the same way.
- `tools/hosts/smoke.test.mjs`:
  - the `signalsWorld` fake and the `runEntry`/`parseSmokeArgs` exact-object tests. Add `capacity` to each exact object, and add a `capacityWorld` beside them.
- `tools/deploy-path.test.mjs` L13-16 (`DEPLOY_PATH`, `FORBIDDEN`), `forbiddenHit` L33, and `violations` L40: add `V1C` and its test.
- `docs/hub-releases.md` L7: the new section goes above `## v1.2.64`. The v1.2.63 section is the template.
- `tools/ci/v11.test.mjs` L1028: add a `v1.2.65` test above the v1.2.64 one. It asserts each suite by path, and that the section fits `notesMaxBytes`.
- `README.md` L359 (the smoke options) and the long smoke paragraph (L364); `mise.toml` L165 (`hosts:smoke` description): add the capacity phase and `--no-capacity`.
- Live facts (2026-11-29):
  - origin `v1` and `v1.2.64` peel to `5ee44dc`, and there is no `v1.2.65`.
  - origin/main `87fb203` is an ancestor of HEAD.
  - The suites changed since v1.2.64 are `tools/ci/{editions,play-evidence,release-notes,v11,v3}.test.mjs`, `tools/host-agent/server.test.mjs`, `tools/hub-api/{contract,leak}.test.mjs` and `tools/thresholds.test.mjs`.
  - The new suites are `tools/ci/release-notes-integrity.test.mjs`, `tools/ci/release-notes-review-regressions.test.mjs`, `tools/device/capacity-cli.test.mjs`, `tools/hub-api/capacity-{answer,fold-reader,fold-timing,fold}.test.mjs` and `tools/registry/capacity.test.mjs`.
  - No unit or plist was added since v1.2.64.

## Tasks & Acceptance

**Execution:**
- [x] `tools/hosts/smoke.mjs` -- `capacityCheck`, `CAPACITY_PAIRS`, `capacity` in hubSmoke (5g), `--no-capacity`, the header -- the repeatable live capacity parity check.
- [x] `tools/hosts/smoke.test.mjs` -- every matrix row, the `capacity: false` call list, parsing and forwarding.
- [x] `tools/deploy-path.test.mjs` -- the `V1C` table and its test.
- [x] `docs/hub-releases.md`, `tools/ci/v11.test.mjs` -- the `## v1.2.65` section and its test.
- [x] `README.md`, `mise.toml` -- the capacity phase text.
- [x] Verification -- `heavy mise run check`, then `heavy mise run --tool node@26 check`.

**Acceptance Criteria:**
- Given HEAD, when `mise run check` runs on Node 24 and on Node 26, then both are green: the property test, every timing fixture, and the contract and freeze tests listing `/capacity`.
- Given `docs/hub-releases.md`, when `releaseNotes(text, 'v1.2.65')` reads it, then it states:
  - the method in one paragraph;
  - the low-data rule (a replayed range, no point);
  - that pinned readers ignore the new route;
  - the rollback to `v1.2.64`;
  - the smoke phase and the test changes.
- Given the deploy path, when the conformance test runs, then no deploy entry reaches any file in the `V1C` table.
- Given an installed pair, when `mise run hosts:smoke` runs, then it ends `HUB_SMOKE_OK` only after `/capacity` and `hub-device capacity` served the same `btr` answer for the `phone` pool.
- Given the operator-owed half, when this story finishes, then the spec is `awaiting-operator` with each item under `operator_actions`:
  - merge and push;
  - release 1.2.65;
  - `hosts:install` on both hosts with equal readbacks;
  - the smoke and the by-hand curl;
  - `git unpushed`.

## Spec Change Log

## Review Triage Log

### 2026-11-29 — Review pass
- verdicts: 27 findings — high 0, medium 1, low 13, false 13, maybe-false 0
- findings:
  - `[false]` `[reject]` blind: the spec status (`in-review`) contradicts the `awaiting-operator` AC — transitional; finalization writes `awaiting-operator`.
  - `[low]` `[reject]` blind: the agreed answer's `contract` is never compared with `HUB_API_CONTRACT` — the health step already requires `/health` `contract` to equal it, and the route writes `contract` from the same constant. A second guard covers a state that has not been shown.
  - `[low]` `[reject]` blind: the judge skips `{lo, hi}` ranges, `model: null` on low data, and a positive integer `c` — those are pinned by the 12.3/12.4/12.5 suites on the served shape. The smoke's job is parity plus method, and more guards are more than a direct correction.
  - `[false]` `[reject]` blind: the registered smoke phone inflates the `phone` Pool's `c` — the fold drops smoke Resources and holders from membership and arrivals (`capacity-fold.mjs` L52, L310; AD-52 "smoke Resources are dropped").
  - `[low]` `[reject]` blind: a stale answer passes, and deterministic mismatches are retried 3 times — `window` comes from each read's own clock, so a stale window shows up as a parity difference. A cheap retry of a real mismatch still fails.
  - `[low]` `[reject]` blind: the `V1C` table is hand-written, and `forbiddenHit(...) !== null` might never fail — `forbiddenHit` returns `?? null` on no hit (L33), so the assertion can fail. A completeness glob would be new design, and every v1c module since v1.2.62 is listed (`git diff --diff-filter=A v1.2.62 HEAD`).
  - `[medium]` `[patch]` blind: the rollback omits MOBI-9's `provenance` hazard — verified: v1.2.64's `validateNotes` key list has no `provenance` and `keys()` refuses unknown keys, so v1.2.64's `publishPages` throws on a first-build or legacy notes object that v1.2.65 wrote. Fixed: the rollback section names the hazard and says to roll forward. The v1.2.65 test asserts it, and the rollback operator action says it.
  - `[low]` `[patch]` blind: the notes overclaim, including an inaccurate roadmap sentence ("the Candybar module") — fixed: the sentence names Epic 13's probe, then the Holocene relay, module and page (Epics 14 to 16). The hand-typed suite list and the weak negative regex are rejected, as in 11.10's triage: every release test pins its list the same way.
  - `[low]` `[reject]` blind: a non-JSON API body gives a thin message — `apiCaller` maps it to `body: null` and the status is named. A proxy error page on loopback has not been shown.
  - `[low]` `[reject]` blind: `void sleep` is dead, and the minute-boundary sleep spy proves nothing — the spec's signature names `sleep` and requires no sleep between pairs. The spy pins that no sleep is made.
  - `[low]` `[reject]` blind: test gaps (combined phases, a `pool` override, a missing `method`, key order) — each phase is self-contained and read-only. `isDeepStrictEqual` ignores key order, and a missing `method` fails `method.name` already.
  - `[low]` `[patch]` blind: the README's capacity sentence "runs right after it" has no referent — fixed to "runs right after the signals phase". The duplication across the header, README, `mise.toml` and notes follows every phase since 6.12 (rejected part).
  - `[false]` `[reject]` blind: the by-hand check is not equivalent to the automated one — `hub-device capacity --pool phone --json` with no window flag sends `/capacity?pool=phone` (12.6: no key, hub defaults), the same query as the curl.
  - `[low]` `[reject]` edge: transient API or CLI failures are not retried — one restart blip fails the smoke loudly, and the operator reruns it. Retry branches are more than a direct correction.
  - `[low]` `[reject]` edge: `partial: true` passes, and `c` is not checked — `partial: true` is normal while the Mac sleeps (NFR-8). Requiring false would fail every smoke with the lid closed. `c` is as blind's row.
  - `[false]` `[reject]` edge: `differs` names only the last pair's key — the spec asks for the first differing key (in comparison order) after the last pair, and the last pair is the one that failed.
  - `[low]` `[reject]` edge: the CLI body has no format/targets validation of its own — a bad CLI body still fails as a parity difference naming both values.
  - `[low]` `[reject]` edge: the `V1C` table covers only five files — as blind's `V1C` row.
  - `[false]` `[reject]` intent: the live service is never exercised — by design. It needs the installed pair, which is an operator action, and `capacityCheck` is what the operator runs.
  - `[false]` `[reject]` intent: the AC's literal `?days=14` differs from the implemented check — `/capacity` takes only `from`, `to`, `pool` and `resource` (12.5 contract), so `?days=14` is `bad-query`. The notes and the operator action give the working command.
  - `[false]` `[reject]` intent: release and install appear only under `operator_actions` — the invocation's operator clause routes them there.
  - `[false]` `[reject]` intent: the notes are only written, not published — by design. The release reads the section from the tagged commit.
  - `[false]` `[reject]` intent: the Node 24 and 26 check runs are not in the diff — they were run: 2375/2375 on each (Verification below).
  - `[false]` `[reject]` intent: the contract doc and freeze are not touched — 12.5 added them. `contract.test.mjs` L780 and L907 pin `/capacity` in the freeze and doc, and those tests run in `check`.
  - `[false]` `[reject]` intent: the status reads `in-review` — transitional; finalization writes `awaiting-operator`.
  - `[false]` `[reject]` intent: the `V1C` scan adds no new violation and runs no real deploy — that is the AC's named surface ("the Story 5.1 conformance table extended"). The real deploy is the first one after the release.
  - `[false]` `[reject]` intent: the notes regexes test wording, not behavior — the AC is about what the notes state. The behavior is pinned by the 12.1 to 12.6 suites.

## Design Notes

**Why the API read uses the hub's default window and the CLI read uses `--days`.** These are exactly the two commands an operator would type. The hub floors `to` to the receipt minute, and `--days` floors the CLI's clock the same way. On one host they agree except across a minute boundary, so the pair is read again. Both reads use `from`/`to` from a past minute, so events appended between them are outside `[from, to)`. The answer is deterministic apart from the keys computed per call.

```text
HUB_SMOKE capacity: pool phone over 2026-11-15T20:00:00.000Z/2026-11-29T20:00:00.000Z: /capacity and hub-device capacity agree (method btr, c 2, 41 arrivals: 30 pinned, 11 flexible, 38 held; flags low-data), pair 1, in 140 ms
```

## Verification

**Commands:**
- `node --test tools/hosts/smoke.test.mjs tools/deploy-path.test.mjs` -- expected: all pass
- `node --test --test-name-pattern 'v1.2.65' tools/ci/v11.test.mjs` -- expected: pass
- `heavy mise run check` and `heavy mise run --tool node@26 check` -- expected: green

## Auto Run Result

Status: awaiting-operator

**Status: awaiting-operator.** Everything an agent can do is done and committed on the story branch. What is owed needs the real hosts, or comes after the orchestrator's merge:
- merge and push main;
- release 1.2.65 (strict dry runs green, `v1` moved);
- `hosts:install` on both hosts, with equal `contract` and `hub_version` readbacks;
- the live smoke with its capacity phase, plus the by-hand curl against `hub-device capacity`;
- `git unpushed`.

Each one is listed under `operator_actions` in the frontmatter, together with the rollback and its MOBI-9 caveat.

### Summary

- **For this release:**
  - The `## v1.2.65` notes are written and pinned by a test in `tools/ci/v11.test.mjs`. They cover:
    - Epic 12 story by story, on top of v1.2.64;
    - the method in one paragraph: a bounded trace replay at c and c + 1, measured figures always from logged outcomes, the one-more figure always a `{lo, hi}` range, and the Erlang C × Allen-Cunneen point only where valid;
    - the low-data rule: a replayed range and no point number, `model: null`;
    - `GET /capacity` is additive to contract 1, Hub API only, and ignored by pinned readers. `contract` stays 1, and no error code is added;
    - MOBI-9's release-notes integrity, which is also in this pin;
    - no unit or plist is added;
    - the rollback to `v1.2.64`, and its `provenance` hazard;
    - the capacity smoke;
    - every changed and new suite.
  - The Story 5.1 conformance test (`tools/deploy-path.test.mjs`) gains a frozen `V1C` table of the five v1c modules. Each must exist and be covered by `FORBIDDEN`, and no deploy entry may reach any of them.
- **For the level above, every post-install check that a hub-computed answer is served the same through both surfaces (`belsky-doctrine`):**
  - `mise run hosts:smoke` runs `capacityCheck` by default, as step 5g. `--no-capacity` skips it.
  - It compares `GET /capacity?pool=phone` with `hub-device capacity --pool phone --days <default_window_days> --json`. `format`, `contract`, `window`, `partial` and `targets` must be deep-equal, with up to 3 pairs across a minute boundary.
  - The agreed answer must be the single `phone` Pool with `method.name: "btr"`, sample counts that are whole and not negative, flags from the closed set, and a window of the policy's length.
  - The AC's by-hand check becomes one repeatable command. Its literal `?days=14` (a `bad-query`) is replaced by the working form.

### Files changed

- `tools/hosts/smoke.mjs`: `capacityCheck`, `CAPACITY_PAIRS`, the `capacity` option of `hubSmoke` (step 5g), `--no-capacity` (on by default in the CLI), and the header.
- `tools/hosts/smoke.test.mjs`: the `capacityWorld` fake, every matrix row, the `capacity: false` call list, and argument parsing and forwarding. The existing exact-object tests gained `capacity`.
- `tools/deploy-path.test.mjs`: the `V1C` table and its test, which includes a fixture that must trip it.
- `docs/hub-releases.md`, `tools/ci/v11.test.mjs`: the `## v1.2.65` section and its test.
- `README.md`, `mise.toml`: the capacity phase and `--no-capacity`.
- `_bmad-output/implementation-artifacts/spec-12-7-ship-the-capacity-release.md`: this spec.

### Review findings

- **Totals:** 27 findings (blind 13, edge 5, verification-gap 0, intent 9). High 0, medium 1, low 13, false 13, maybe-false 0.
- **Patches applied (3 entries):**
  - medium: the rollback names MOBI-9's `provenance` hazard. v1.2.64 refuses those notes objects, so roll forward instead. The test and the operator action say the same;
  - low: the roadmap sentence names Epics 13 to 16 correctly;
  - low: the README capacity sentence names the signals phase as its referent.
- **Deferred:** none.
- **Rejected, false (13):**
  - the transitional status (two rows);
  - smoke-phone inflation (smoke Resources are dropped from membership);
  - by-hand non-equivalence (the same query);
  - `differs` naming the last pair (the spec's rule);
  - seven intent rows on the operator-owed and pre-tag shape, which were already verified by `check`.
- **Rejected, low (11):**
  - the `contract` constant;
  - the range/model/`c` judgements;
  - stale answers and pointless retries;
  - `V1C` completeness (two rows);
  - non-JSON API diagnostics;
  - the `sleep` seam;
  - test gaps;
  - transient retries;
  - `partial` and `c`;
  - CLI-side shape validation.

  The rejected parts of two patched rows are also low. Each reason is in the Review Triage Log.

### Follow-up review

`followup_review_recommended: false`. This was the first pass. It patched high 0, medium 1 and low 2, so no high and fewer than two medium entries were patched.

### Verification

- After the review patches, run one after the other:
  - `heavy mise run check` on Node 24: 2375/2375, exit 0.
  - `heavy mise run --tool node@26 check` on Node 26.13.0: 2375/2375, exit 0.
  - These include the M/M/c property test, every capacity timing fixture, and the contract and freeze tests that pin `/capacity`.
- Before the patches, Node 24 was also 2375/2375.
- Focused runs:
  - `node --test tools/hosts/smoke.test.mjs tools/deploy-path.test.mjs`: 145/145.
  - `node --test --test-name-pattern v1.2.65 tools/ci/v11.test.mjs`: 1/1.
- Matrix audit: every I/O row has a passing test. The rows are agree, minute boundary (and agreement at the last pair), never agree, per-call keys, old service (plus 503, format 2, no targets), CLI down (plus text and array), the wrong method/target/flag/sample/span rows, `capacity: false`, in hubSmoke (retired on failure), args, and bad policy.
- Live facts (read-only, 2026-11-29):
  - origin `v1` and `v1.2.64` peel to `5ee44dc`, and there is no `v1.2.65`.
  - origin/main `87fb203` is an ancestor of the branch.
  - No unit or plist was added since v1.2.64.

### Residual risks

- The capacity phase has never run live. Its first live run is the operator's `hosts:smoke`. The fake world matches the 12.5 contract and the 12.6 CLI, which the verification-gap layer checked against `capacity-answer.mjs` and `hub-device.mjs`. It is still not the real service.
- Because the phase is on by default, a mismatch between the fake and the real service would fail every smoke until fixed. `--no-capacity` is the escape hatch.
- Rolling back to `v1.2.64` after an app's first-build or legacy-plan deploy on v1.2.65 breaks that app's page publish (MOBI-9's `provenance` key). The notes and the operator action say to roll forward instead.
- Local main (`1ce3036`) is ahead of origin/main (`87fb203`) by Epic 12, so the release must wait for the merge and push.

## Operator Confirmation

Confirmed 2026-11-29: the external actions this story owed were carried out.

- Merge this story branch into main and push main to origin; the release refuses a main that is not origin/main.
- Confirm `git ls-remote origin refs/tags/v1 refs/tags/v1.2.65` shows v1 on v1.2.64 and no v1.2.65 tag; if v1 moved or 1.2.65 is taken, retitle the `## v1.2.65` section of docs/hub-releases.md (and its test in tools/ci/v11.test.mjs) first. From a fresh clean clone of main on big-chungus, run `mise run release -- 1.2.65`; confirm every app strict dry run is green, v1 moved to v1.2.65, and `git show v1.2.65` carries the notes and a `Roll back:` line.
- After the release runner confirms its runs are finished, run `mise run hosts:install` on big-chungus from a clean checkout at tag v1.2.65 (the Mac must be awake); confirm the Hub API and Host Agent /health readbacks print equal contract and hub_version, and the services agree step passes.
- Run `mise run hosts:smoke` on big-chungus (the capacity phase is on by default) and confirm HUB_SMOKE_OK v1.2.65 with a `HUB_SMOKE capacity: pool phone over ...: /capacity and hub-device capacity agree (method btr, ...)` line. Then by hand, curl `/capacity?pool=phone` on 127.0.0.1:8794 against `hub-device capacity --pool phone --json` (not `?days=14`, which is a bad-query) and confirm one answer.
- Run `git unpushed` after the release and land what it lists; a clean report is the definition of done.
- If the release is red or anything regresses: move v1 back to v1.2.64, then run `mise run hosts:install -- --allow-downgrade` from a clean checkout at v1.2.64. Do not roll an app back past a v1.2.65 deploy that wrote a release-notes.json with a `provenance` key (a first-build or legacy-plan deploy): v1.2.64 refuses that object and its page publish fails, so roll that app forward instead.

_Appended by the bmad-loop orchestrator (`bmad-loop confirm`, #335): a human confirmed these external actions out of band, and the story was advanced from `awaiting-operator` to `done`._
