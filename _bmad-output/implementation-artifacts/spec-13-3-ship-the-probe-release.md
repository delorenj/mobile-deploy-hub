---
title: 'Story 13.3: Ship the probe release (pre-release half)'
type: 'chore'
created: '2026-11-29'
status: done
operator_actions:
  - 'Merge this story branch into main and push main to origin; the release refuses a main that is not origin/main.'
  - 'Confirm `git ls-remote origin refs/tags/v1 refs/tags/v1.2.66` shows v1 on v1.2.65 and no v1.2.66 tag; if v1 moved or 1.2.66 is taken, retitle the `## v1.2.66` section of docs/hub-releases.md (and its test in tools/ci/v11.test.mjs) first. From a fresh clean clone of main on big-chungus, run `mise run release -- 1.2.66`; confirm every app strict dry run is green, v1 moved to v1.2.66, and `git show v1.2.66` carries the notes and a `Roll back:` line that names `candybar pause mobile-deploy-hub-health on big-chungus`.'
  - 'After the release runner confirms its runs are finished, run `mise run hosts:install` on big-chungus from a clean checkout at tag v1.2.66 (the Mac must be awake); confirm the Hub API and Host Agent /health readbacks print equal contract and hub_version, and that `~/.local/share/mobile-deploy-hub/current/tools/probe/health-probe.mjs` exists.'
  - 'Resume, read back and prove the job: `candybar resume mobile-deploy-hub-health`, read it back with `candybar show mobile-deploy-hub-health` (enabled, schedule `*/2 * * * *`, the absolute argv), then `candybar run mobile-deploy-hub-health --wait` and confirm a terminal success `HUB_PROBE service=hub-api up=1` in `candybar history`, and that `~/.local/state/node-exporter-textfile/mobile-deploy-hub.prom` is current. Run `uv run candybar doctor --repo . --live --json` from the hub checkout and confirm no finding names the job and no native timer, cron or launchd interval competes with it.'
  - 'Run `mise run hosts:smoke` on big-chungus (the probe phase is on by default; wait for the job to fire once first) and confirm HUB_SMOKE_OK v1.2.66 with a `HUB_SMOKE probe: ... up 1, peer mac unreachable ...` line.'
  - 'Look at node-exporter: confirm the node-exporter container serves the `mobile_deploy_hub_*` series from the textfile directory (the series are visible in its metrics or in Prometheus).'
  - 'Run `git unpushed` after the release and land what it lists; a clean report is the definition of done.'
  - 'If the release is red or anything regresses: `candybar pause mobile-deploy-hub-health` first, then move v1 back to v1.2.65 and run `mise run hosts:install -- --allow-downgrade` from a clean checkout at v1.2.65 (the `Roll back:` line of the release tag says the same).'
baseline_revision: 'cfff4f3a5a5c3f9fee48359754a4b002aaa5555b'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-13-context.md'
  - '{project-root}/_bmad-output/implementation-artifacts/spec-13-2-the-probe-runs-as-a-candybar-job.md'
  - '{project-root}/_bmad-output/implementation-artifacts/spec-12-7-ship-the-capacity-release.md'
warnings: ['oversized']
deferred:
  - summary: >-
      docs/features.md (the feature map) names none of the v1c hub features: the signals judgement, the capacity estimate, the health probe and its Candybar job, and the smoke phases that prove them.
    evidence: |-
      `grep -i 'probe|capacity|signals|smoke' docs/features.md` finds nothing. The drift predates this story, because Epics 11 and 12 are missing too, and updating the map for three epics is more than this release's direct correction.
    location: >-
      docs/features.md
    severity: low
---

<intent-contract>

## Intent

**Problem:** Stories 13.1 (the probe) and 13.2 (its paused Candybar job `mobile-deploy-hub-health`) are on main (`cfff4f3`), and so is MOBI-7's read-only farm snapshot. origin `v1` is `v1.2.65`, and the installed `current` is `releases/v1.2.65`, which has no `tools/probe/`. Nothing ships these changes:
- `docs/hub-releases.md` has no `## v1.2.66` section. The AC needs it to state that the hub opens no port and writes no metrics file itself, that nothing alerts on the Mac (NFR-8), and that the Prometheus rules land with the v1c close-out (Epic 17).
- The AC's proof ("the textfile is present and current", "the series are visible") is a by-hand look.
- The tag's `Roll back:` line names the units and LaunchAgents a release adds, but not a Candybar job. Rolling back to v1.2.65 while `mobile-deploy-hub-health` is resumed leaves it firing at a tree with no probe.

**Approach (`belsky-doctrine`).** The asker gets the v1.2.66 release, ready to cut. One level up is every hub release that adds a Candybar job, and every install that should be writing the health series:
1. `rollbackFor` names `candybar pause <name>` for each project candybar HEAD adds that the rollback target lacks, the same way it names units and LaunchAgents.
2. `mise run hosts:smoke` gains a default-on, read-only probe phase (`probeCheck`, step 5h; `--no-probe` skips it). It checks that the textfile is present, world-readable and current, says `up 1`, and carries only the bounded series.
3. The deploy-path conformance test forbids `tools/probe/`.
4. The `## v1.2.66` notes and their test.
5. `mise run check` green on Node 24 and Node 26.

The release, `hosts:install`, resuming the job and its proven run, the smoke and `git unpushed` happen after the orchestrator's merge. They go to the operator.

## Boundaries & Constraints

**Always:**
- Node 24 ESM, `node:` builtins only. Tests are hermetic: temp dirs, a fake `run`, `now` and `fs`. No timer, and every loop is bounded.
- `pauseCandybarsOf(head, previousCommit, run = git)` in `tools/release.mjs`:
  - It reads `run(['ls-tree', '--name-only', <commit>, '.candybars/'], {allowFail: true})` for each commit.
  - It takes the basenames ending `.candybar.toml`, minus that suffix, sorted. It returns those at `head` that `previousCommit` lacks.
  - It returns `[]` when either lookup fails. Pausing a job the target also runs would silently stop it, because no installer resumes jobs. A job that is not paused fails loudly in `candybar history` instead.
- `rollbackLine` gains `pauseCandybars = []`. Each name becomes a stop `candybar pause <name> on big-chungus`, listed before the systemctl and Mac stops. With `[]` or `undefined` the line is byte-identical to today's. `rollbackFor` passes `pauseCandybarsOf('HEAD', previous.commit, run)` when there is a previous commit.
- `probeCheck({ref, dir = DEFAULT_DIR, fs = node:fs, serving = 'linux', now, log})` is exported from `tools/hosts/smoke.mjs`. It is read-only and takes nothing. It reads `<dir>/<TEXTFILE_NAME>`, using `DEFAULT_DIR`, `TEXTFILE_NAME` and `KINDS` imported from `tools/probe/health-probe.mjs` and `HOST_KEYS` from `tools/hub-client.mjs`. It fails at once, naming the reason:
  - The file is missing or is not a regular file. The message names the path and says to resume the job: `candybar resume mobile-deploy-hub-health`.
  - The mode lacks other-read (`0o004`). node-exporter reads the file as `nobody`.
  - A sample line does not parse, or its family is not one of the five probe families.
  - A sample carries a label other than `service`, `host` or `kind`, a `host` outside `HOST_KEYS`, or a `kind` outside `KINDS`.
  - `mobile_deploy_hub_probe_timestamp_seconds` is missing, not finite, or older than `PROBE_FRESH_MS = 360_000` (three 2-minute fires). It also fails when the timestamp is more than 60 s in the future.
  - `mobile_deploy_hub_service_up{service="hub-api"}` is not `1`. The smoke's health step has just proven the API answers, so the message says the last probe run saw the API down and to rerun after the next fire.
  - A spoke host (`HOST_KEYS` other than `serving`) has no `mobile_deploy_hub_peer_unreachable{host}` sample of 0 or 1.
  - A `mobile_deploy_hub_signals{host,kind}` sample is missing for any pair in `HOST_KEYS` × `KINDS`, or is not a non-negative integer.
  - Comment lines (`#`) and blank lines are skipped.
- On success it logs `HUB_SMOKE probe: <path> written <n> s ago (mode <octal>): up 1, peer <host> unreachable <0|1>[ view age <s> s], signals <total> (starving <a>, pending <b>, away <c>, retire <d>)`. It resolves `{path, ageS, peers, signals}`. Every failure throws `HUB_SMOKE_FAILED probe: ...` with `detail`.
- In `hubSmoke`, `probe` defaults to `false` and must be a boolean, else a `TypeError`. It runs as step 5h after 5g, through `stop('probe', ...)`. `parseSmokeArgs` returns `probe` (true unless `--no-probe`), and `runEntry` forwards it. `HUB_SMOKE_OK` is unchanged.
- `tools/deploy-path.test.mjs`: `FORBIDDEN` gains `tools/probe/`, and `V1C` gains `tools/probe/health-probe.mjs`. The existing tests are updated to these exact lists.
- The `## v1.2.66` section goes above `## v1.2.65` and fits `notesMaxBytes`. It states:
  - Epic 13 (Stories 13.1 and 13.2) and MOBI-7 on top of v1.2.65.
  - The series by name, with labels bounded to host keys and four kinds.
  - The hub opens no port and writes no metrics file itself; the probe is the only writer.
  - Nothing alerts on the Mac (NFR-8).
  - The Prometheus rules land with the v1c close-out (Epic 17, `33GOD/monitoring`).
  - The job is created paused and is resumed after `hosts:install`, then proven by one run.
  - The probe smoke phase and `--no-probe`, and the Candybar pause in the `Roll back:` line.
  - MOBI-7's farm snapshot is a local CLI, not a route. Its `onReadError` diagnostics in the shared readers (`lock.mjs`, `events.mjs`) are optional, and every return shape is unchanged.
  - `contract` stays 1, and no route, unit or plist is added. The Mac needs nothing.
  - Rollback: pause the job first, then the `Roll back:` line (v1 back to `v1.2.65`, then `hosts:install -- --allow-downgrade` from a clean checkout at `v1.2.65`).
  - "Test changes you will see": every suite from `git diff --name-status v1.2.65 HEAD -- '*.test.mjs'`, plus this story's.

**Never:**
- Run `mise run release`, `hosts:install`, `candybar resume`/`run`, `systemctl`, `launchctl`, a deploy, or a live Hub API call.
- Move or push a tag, or push main.
- Change the probe, its manifest, a route, `contract-freeze.json`, `policy.json`, `AGENTS.md`, `CLAUDE.md` or `sprint-status.yaml`.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| Probe current | a `metricsText({up: true})` file at mode 0644, written 30 s ago | the `HUB_SMOKE probe:` line | — |
| No file | the dir is empty | fails naming the path and `candybar resume` | — |
| Mode 0600 | the file is not world-readable | fails naming the mode and `nobody` | — |
| Stale | the timestamp is 400 s old | fails naming the age and the 360 s bound | — |
| Future | the timestamp is 120 s ahead | fails | — |
| API down | an `up 0` file | fails, saying the last run saw the API down | — |
| Unbounded label | a `lease_id` label, `host="pixel"`, or `kind="x"` | fails naming it | — |
| Missing series | no mac `peer_unreachable`, or a missing signals pair | fails naming it | — |
| Foreign family | `mobile_deploy_hub_other 1` | fails naming the family | — |
| `probe: false` | hubSmoke default | the existing call list, exactly | — |
| In hubSmoke | `probe: true` and no file | `HUB_SMOKE_FAILED probe: ...`, the phone retired | retired |
| Args | `--no-probe`; the default | `probe: false` / `true` forwarded | — |
| Rollback adds a job | HEAD has `a.candybar.toml` and `b.candybar.toml`; prev has `b` | `candybar pause a on big-chungus` first in the stops | — |
| Rollback lookup fails | the prev or HEAD ls-tree fails | no pause named | — |
| Rollback, no candybars | `pauseCandybars` `[]` or `undefined` | byte-identical to today | — |

</intent-contract>

## Code Map

- `tools/release.mjs`:
  - L13-18: the header comment on what the rollback names. Add candybars.
  - L65-78: `rollbackLine`, whose `stops` array (L69) is where the pause goes first.
  - L80-85: `rollbackFor`. Add `pauseCandybars`.
  - L90-104: `unitsIn` and `stopUnitsOf`, the pattern to follow. The `git` helper is at L110.
- `tools/ci/v11.test.mjs` L726 (imports), L860-936 (the rollback tests; the `run` fakes key on `args[2]` and return unit listings, which hold no `.candybar.toml`, so the existing assertions stay valid), L1028-1052 (the v1.2.65 notes test, the template for v1.2.66).
- `tools/hosts/smoke.mjs`:
  - L1-50: the header. Add step 5h and the probe to the cleanup sentence.
  - L59-83: the constants. Add `PROBE_FRESH_MS`.
  - L936-1005: `capacityCheck`, the read-only pattern (`fail`, `cut`, `isObject`).
  - L1015-1209: `hubSmoke`. The `capacity` option is at L1035 and 5g at L1167-1173.
  - L1224-1255: `parseSmokeArgs` and `runEntry`.
- `tools/hosts/smoke.test.mjs`: the `capacityWorld` tests, and the exact-object `parseSmokeArgs`/`runEntry` tests that gain `probe`.
- `tools/probe/health-probe.mjs` L20-25 (`TEXTFILE_NAME`, `DEFAULT_DIR`, `KINDS`) and L58-90 (`metricsText`, the exact exposition; use it to build the fixtures).
- `tools/hub-client.mjs` L131: `HOST_KEYS` (`linux`, `mac`).
- `tools/deploy-path.test.mjs` L16 (`FORBIDDEN`), L20 (`V1C`), L64-90 (the tests asserting the exact lists).
- `docs/hub-releases.md` L7: the new section goes above `## v1.2.65`, which is the template.
- `README.md` L354-360 (the smoke option lines), the long smoke paragraph (L365, after the capacity phase), and L380 (the probe paragraph: add the smoke phase and the rollback pause). `mise.toml` L164 (`hosts:smoke` description).
- `.candybars/mobile-deploy-hub-health/README.md`: "Proving a run" should name the smoke phase, and "Rollback" the `Roll back:` line's pause.
- Live facts (read-only, 2026-11-29):
  - origin `v1.2.65` peels to `2e579df`, an ancestor of HEAD. There is no `v1.2.66`.
  - `current` points to `releases/v1.2.65`.
  - The job `01a226f6-…` is paused, with 0 runs.
  - The node-exporter container runs, and `~/.local/state/node-exporter-textfile` already holds other `.prom` files.
  - The changed suites since v1.2.65 are `tools/device/emulator.test.mjs`. The new suites are `tools/candybars.test.mjs`, `tools/device/farm-{lifecycle,read-health,snapshot}.test.mjs` and `tools/probe/health-probe.test.mjs`. No unit or plist was added.

## Tasks & Acceptance

**Execution:**
- `tools/release.mjs` -- `pauseCandybarsOf`, `pauseCandybars` in `rollbackLine`/`rollbackFor`, the header -- every release that adds a job can roll back.
- `tools/ci/v11.test.mjs` -- the rollback matrix rows, a real-repo row (HEAD against `v1.2.65` names `mobile-deploy-hub-health`, skipped when the tag is not fetched), and the `v1.2.66` notes test.
- `tools/hosts/smoke.mjs` -- `probeCheck`, `PROBE_FRESH_MS`, `probe` in hubSmoke (5h), `--no-probe`, the header -- the repeatable proof.
- `tools/hosts/smoke.test.mjs` -- every probe matrix row, the `probe: false` call list, parsing and forwarding.
- `tools/deploy-path.test.mjs` -- `tools/probe/` in `FORBIDDEN`, and the probe in `V1C`.
- `docs/hub-releases.md` -- the `## v1.2.66` section.
- `README.md`, `mise.toml`, `.candybars/mobile-deploy-hub-health/README.md` -- the probe phase, `--no-probe`, the rollback pause.
- Verification -- `heavy mise run check`, then `heavy mise run --tool node@26 check`.

**Acceptance Criteria:**
- Given HEAD, when `mise run check` runs on Node 24 and on Node 26, then both are green.
- Given `docs/hub-releases.md`, when `releaseNotes(text, 'v1.2.66')` reads it, then it states:
  - no port and no metrics file in the hub itself;
  - nothing alerts on the Mac;
  - the Prometheus rules arrive with Epic 17;
  - the paused job and its resume;
  - the probe smoke;
  - the rollback;
  - the test changes.
- Given this repo at HEAD, when `rollbackFor` runs against `v1.2.65`, then its line contains `candybar pause mobile-deploy-hub-health on big-chungus` before `then run mise run hosts:install`.
- Given an installed v1.2.66 with the job resumed, when `mise run hosts:smoke` runs, then it ends `HUB_SMOKE_OK` only after the probe phase found a current, world-readable textfile saying `up 1` with the peer and signal series.
- Given the operator-owed half, when this story finishes, then the spec is `awaiting-operator`, with each step under `operator_actions`:
  - merge and push;
  - release 1.2.66;
  - `hosts:install`;
  - resume, read back and prove the job;
  - the smoke;
  - the node-exporter look;
  - `git unpushed`;
  - the rollback.

## Spec Change Log

## Review Triage Log

### 2026-11-29 — Review pass
- verdicts: 22 findings — high 0, medium 0, low 15, false 7, maybe-false 0
- findings:
  - `[low]` `[reject]` (blind) a `--restart` smoke, or a smoke run right after `hosts:install`, can fail 5h when a probe fire lands in the seconds the Hub API restarts (`up 0` until the next fire) — rejected. The failure is loud, and its message already says to rerun after the next fire. The window is seconds out of a 120 s period, and a fix needs a bounded wait-for-next-fire loop, which is new behaviour, not a direct correction.
  - `[false]` `[reject]` (blind) `serving` is hard-coded to `linux` while the probe derives it from `/status.hosts` — false. `statusDocument` builds `hosts = { [key]: view, ...remote.hosts }` (`tools/hub-api/routes.mjs:262`), so the Hub API on big-chungus always lists `linux` first. The smoke runs only there, so the probe's `servingHost` is `linux`, the same as the default.
  - `[low]` `[reject]` (blind) `up.value !== 1` says "down" for a malformed value such as 2 — rejected. `metricsText` writes only 0 or 1, and splitting the message adds a branch for a state that has not been shown.
  - `[low]` `[reject]` (blind) duplicate samples are accepted (first one wins) — rejected. The probe writes each sample once (`metricsText`, pinned by `health-probe.test.mjs`), so a seen-set is a guard for a state that has not been shown.
  - `[low]` `[reject]` (blind) labels are allow-listed per name, not per family — rejected. The probe never emits a cross-family combination, and the fix needs per-family label tables, which is new design.
  - `[low]` `[reject]` (blind) `peer_view_age_seconds` is not validated — rejected. It is the hub-host clock minus a `since` the same host received, so it is non-negative. It appears in the log only.
  - `[false]` `[reject]` (blind) there is no `--probe-dir` for a non-default textfile dir — false. The job writes only to the literal `argv[2]`, `/home/delorenj/.local/state/node-exporter-textfile`, which `tools/candybars.test.mjs` pins, and that is the default the phase reads. No other directory is configured anywhere.
  - `[low]` `[reject]` (blind) `PROBE_FUTURE_MS` is private while `PROBE_FRESH_MS` is exported — cosmetic. The future bound is pinned in behaviour (a reading 120 s ahead fails, 30 s ahead passes).
  - `[low]` `[reject]` (blind) the live-git rollback row skips when `v1.2.65` is not fetched — rejected. This follows the existing `v1.2.52` row, `mise run release` runs from a full clone with tags, and here it ran (0 skipped in both full checks).
  - `[low]` `[patch]` (blind) the stale-file message names `candybar history` only, though a paused job with a leftover file is the likely cause — the message now also names `candybar resume mobile-deploy-hub-health` (the `resume` const), and the stale test asserts it.
  - `[low]` `[patch]` (blind) the README install/smoke paragraph does not warn that a default smoke fails at 5h until the job has fired once — one clause was added to the probe-phase sentence: resume the job and let it fire once after `hosts:install`, or pass `--no-probe`.
  - `[low]` `[defer]` (blind) `docs/features.md` lacks the probe (and Epics 11 and 12) — pre-existing drift. Recorded in `deferred`.
  - `[low]` `[reject]` (blind) `rollbackLine` mixes `= []` defaults and `?? []` — rejected. It names no harm, `?? []` makes `null` safe like the siblings' `?.length`, and the `undefined` case is tested.
  - `[low]` `[reject]` (blind) `probeSample` rejects lines with a trailing exposition timestamp — rejected. The probe never writes one, and accepting it is a grammar extension for a state that has not been shown.
  - `[low]` `[reject]` (edge) duplicate samples with conflicting values pass — the same as the blind duplicate row, rejected on the same evidence.
  - `[false]` `[reject]` (edge) a non-linux first host key makes the smoke demand the wrong peer — false. It is the same as the blind `serving` row: `routes.mjs:262` puts the own host first.
  - `[low]` `[reject]` (edge) a directory named `<x>.candybar.toml` under `.candybars/` would be named as a job — rejected. No such directory exists or is written by anything, and the fix needs entry-type parsing of `ls-tree`.
  - `[false]` `[reject]` (intent) the diff exercises only the repo surface, and the live release, install and job proof are absent — by design. The invocation's operator clause routes them to `operator_actions`, and all eight are listed.
  - `[false]` `[reject]` (intent) the smoke AC is verified on fixtures, not the live textfile — by design. The live run needs the installed release (operator action 5). The fixtures use the probe's own `metricsText`, so they cannot drift from its output.
  - `[false]` `[reject]` (intent) the rollback AC runs on the real repo only when the tag is fetched — it ran here (0 skipped on Node 24 and Node 26).
  - `[false]` `[reject]` (intent) the working-tree status reads `in-review` while the commit says `awaiting-operator` — this is the review loop's own transition. Finalization writes `awaiting-operator`.
  - `[false]` `[reject]` (intent) the v1.2.66 notes are written but not released — by design. The release reads the section from the tagged commit (operator action 2).

## Design Notes

**Why the smoke reads the textfile and does not run the probe.** The AC proves the Candybar job, not the module, and the module's behaviour is pinned by `health-probe.test.mjs`. A current textfile in node-exporter's directory, saying `up 1`, is the job's own output. It shows that the schedule fires, that the job runs the installed tree and that the mode lets node-exporter read it. Running the probe from the smoke would rewrite the file and could hide a paused job.

```text
HUB_SMOKE probe: /home/delorenj/.local/state/node-exporter-textfile/mobile-deploy-hub.prom written 41 s ago (mode 644): up 1, peer mac unreachable 0 view age 3.2 s, signals 1 (starving 0, pending 1, away 0, retire 0)
```

## Verification

**Commands:**
- `node --test tools/hosts/smoke.test.mjs tools/deploy-path.test.mjs tools/ci/v11.test.mjs` -- expected: all pass
- `heavy mise run check` and `heavy mise run --tool node@26 check` -- expected: green

## Auto Run Result

Status: awaiting-operator

**Status: awaiting-operator.** Everything an agent can do is done and committed on the story branch. What is still owed needs the orchestrator's merge first and then the real host: merge and push main, release 1.2.66, `hosts:install`, then resume, read back and prove the Candybar job. After that come the live smoke, a look at node-exporter and `git unpushed`, plus the rollback path if anything is red. Each step is listed under `operator_actions` in the frontmatter.

### Summary

- **For this release (the asker):** the `## v1.2.66` notes are written and pinned by a test. They cover:
  - Epic 13 and MOBI-7 on top of v1.2.65;
  - the five series, with labels bounded to the host keys and four kinds;
  - the hub opens no port and writes no metrics file itself, and the probe is the only writer;
  - nothing alerts on the Mac (NFR-8);
  - the Prometheus rules land with Epic 17 (`33GOD/monitoring`);
  - the job is created paused, then resumed and proven after install;
  - the probe smoke phase;
  - `contract` stays 1, and no route, unit or plist is added. The Mac needs nothing;
  - the rollback, which pauses the job first;
  - every changed and new suite.

  The deploy path now forbids `tools/probe/`, and the probe is in the `V1C` table.
- **One level up (`belsky-doctrine`):**
  - Every hub release that adds a project candybar now carries its pause in the tag's `Roll back:` line (`pauseCandybarsOf`; the pause comes first in the stops). This release's line names `candybar pause mobile-deploy-hub-health on big-chungus`.
  - Every install's `mise run hosts:smoke` now proves the health series are live with a default-on, read-only step 5h (`probeCheck`; `--no-probe` skips it). The textfile must be present, world-readable and under 360 s old, must say `up 1`, and must carry only the bounded series with the spoke's `peer_unreachable` and every `signals{host,kind}` sample.

### Files changed

- `tools/release.mjs`: `pauseCandybarsOf`, `pauseCandybars` in `rollbackLine`/`rollbackFor`, and the header.
- `tools/ci/v11.test.mjs`: the rollback candybar rows (with a real-repo row against `v1.2.65`) and the v1.2.66 notes test.
- `tools/hosts/smoke.mjs`: `probeCheck`, `PROBE_FRESH_MS`, `probe` (step 5h) with its `probeDir`/`probeFs` seams, `--no-probe`, and the header. Review patch: the stale message names `candybar resume`.
- `tools/hosts/smoke.test.mjs`: every probe matrix row, the `probe: false` call list, and parsing and forwarding. The exact-object tests gained `probe`.
- `tools/deploy-path.test.mjs`: `tools/probe/` added to `FORBIDDEN` and the probe added to `V1C`, with exact lists.
- `docs/hub-releases.md`: the `## v1.2.66` section.
- `README.md`, `mise.toml`, `.candybars/mobile-deploy-hub-health/README.md`: the probe phase, `--no-probe` and the rollback pause. Review patch: the README warns to resume the job and let it fire once before the smoke.
- `_bmad-output/implementation-artifacts/spec-13-3-ship-the-probe-release.md`: this spec.

### Review findings

- **Totals:** 22 findings (blind 14, edge 3, verification-gap 0, intent 5). High 0, medium 0, low 15, false 7, maybe-false 0.
- **Patches applied (2, both low):**
  - the stale-file message names `candybar resume mobile-deploy-hub-health`;
  - the README warns that a default smoke fails at 5h until the job has fired once after `hosts:install`.
- **Deferred (1, low):** `docs/features.md` lacks the v1c features. The drift predates this story, since Epics 11 and 12 are missing too.
- **Rejected, false (7):**
  - `serving` hard-coded (two rows): `routes.mjs:262` lists the own host first;
  - no `--probe-dir`: the job's directory is pinned and is the default;
  - five intent rows on the operator-owed, by-design shape.
- **Rejected, low (12):**
  - the restart-window flake: loud, rerun-guided, and seconds out of 120 s;
  - the malformed-`up` message;
  - duplicate samples (two rows);
  - per-family labels;
  - the view-age check;
  - `PROBE_FUTURE_MS` not exported;
  - the tag-dependent skip;
  - the default styles;
  - trailing exposition timestamps;
  - a `.candybar.toml` directory.

  Each reason is in the Review Triage Log.

### Follow-up review

`followup_review_recommended: false`. This was the first pass, and it patched high 0, medium 0 and low 2.

### Verification

- **Before the review patches:**
  - `heavy mise run check` on Node 24: 2488/2488, 0 skipped, exit 0.
  - `heavy mise run --tool node@26 check` on Node 26.13.0: 2488/2488, 0 skipped, exit 0.
- **After the review patches:**
  - `node --test tools/hosts/smoke.test.mjs`: 156/156.
  - `mise run check` on Node 24: 2488/2488, 0 skipped, exit 0.
  - `mise run --tool node@26 check` on Node 26: 2488/2488, 0 skipped, exit 0.
  - These ran at `nice` because a `heavy` run under load average 17 hit the 10-minute tool timeout with no failure.
- **Matrix audit:** every I/O row has a passing test. The rows are:
  - current;
  - no file, or not a regular file;
  - mode 0600 or 0640;
  - stale, and the bound itself;
  - future;
  - API down;
  - unbounded label, host or kind;
  - missing peer or signals series;
  - foreign family;
  - `probe: false`;
  - in hubSmoke (the phone retired);
  - args and forwarding;
  - rollback adds a job, lookup fails, no candybars.
- **Live facts (read-only, 2026-11-29):**
  - origin `v1.2.65` peels to `2e579df`, an ancestor of HEAD, and there is no `v1.2.66`;
  - `current` points to `releases/v1.2.65`;
  - `mobile-deploy-hub-health` is registered paused with 0 runs;
  - the node-exporter container is up, and its textfile dir exists.

### Residual risks

- The probe phase has never run against the real textfile. Its first live run is operator action 5. Its fixtures come from the probe's own `metricsText`.
- The phase is on by default, so a smoke run before the job's first fire, or within one fire of a Hub API restart, fails loudly. The message says what to do, and `--no-probe` is the escape hatch.
- The release must wait for the orchestrator to merge this branch and push main. The release refuses a main that is not origin/main.

## Operator Confirmation

Confirmed 2026-12-04: the external actions this story owed were carried out.

- Merge this story branch into main and push main to origin; the release refuses a main that is not origin/main.
- Confirm `git ls-remote origin refs/tags/v1 refs/tags/v1.2.66` shows v1 on v1.2.65 and no v1.2.66 tag; if v1 moved or 1.2.66 is taken, retitle the `## v1.2.66` section of docs/hub-releases.md (and its test in tools/ci/v11.test.mjs) first. From a fresh clean clone of main on big-chungus, run `mise run release -- 1.2.66`; confirm every app strict dry run is green, v1 moved to v1.2.66, and `git show v1.2.66` carries the notes and a `Roll back:` line that names `candybar pause mobile-deploy-hub-health on big-chungus`.
- After the release runner confirms its runs are finished, run `mise run hosts:install` on big-chungus from a clean checkout at tag v1.2.66 (the Mac must be awake); confirm the Hub API and Host Agent /health readbacks print equal contract and hub_version, and that `~/.local/share/mobile-deploy-hub/current/tools/probe/health-probe.mjs` exists.
- Resume, read back and prove the job: `candybar resume mobile-deploy-hub-health`, read it back with `candybar show mobile-deploy-hub-health` (enabled, schedule `*/2 * * * *`, the absolute argv), then `candybar run mobile-deploy-hub-health --wait` and confirm a terminal success `HUB_PROBE service=hub-api up=1` in `candybar history`, and that `~/.local/state/node-exporter-textfile/mobile-deploy-hub.prom` is current. Run `uv run candybar doctor --repo . --live --json` from the hub checkout and confirm no finding names the job and no native timer, cron or launchd interval competes with it.
- Run `mise run hosts:smoke` on big-chungus (the probe phase is on by default; wait for the job to fire once first) and confirm HUB_SMOKE_OK v1.2.66 with a `HUB_SMOKE probe: ... up 1, peer mac unreachable ...` line.
- Look at node-exporter: confirm the node-exporter container serves the `mobile_deploy_hub_*` series from the textfile directory (the series are visible in its metrics or in Prometheus).
- Run `git unpushed` after the release and land what it lists; a clean report is the definition of done.
- If the release is red or anything regresses: `candybar pause mobile-deploy-hub-health` first, then move v1 back to v1.2.65 and run `mise run hosts:install -- --allow-downgrade` from a clean checkout at v1.2.65 (the `Roll back:` line of the release tag says the same).

_Appended by the bmad-loop orchestrator (`bmad-loop confirm`, #335): a human confirmed these external actions out of band, and the story was advanced from `awaiting-operator` to `done`._
