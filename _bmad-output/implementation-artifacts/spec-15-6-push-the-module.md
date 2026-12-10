---
title: 'Story 15.6: Push the module'
type: 'chore'
created: '2026-12-10'
status: 'done'
baseline_revision: '441fb161de7b03732766f915cc73b00ee0452ff5' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: 'e79f2d7068d85ae093eea5ee030ad601d49f9d19' # holocene origin/main at this attempt's start (the rolled-back attempt had already landed it)
holocene_landed: 'e79f2d7068d85ae093eea5ee030ad601d49f9d19'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-15-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Story 15.6's ACs are "the module is on holocene main with CI green, every module test injecting `fetchImpl` and `baseUrl`, the new test files in the API's explicit test list; the deployed module answers health `contract: 1` and refuses an identity-less write `MDH_NO_IDENTITY`; against a hub predating Epic 12 `/capacity` degrades alone". A first attempt landed the holocene change (`e79f2d7`: hermetic seams on every registration, a test-list guard, two forgotten suites listed) and was then rolled back in this repo, so none of its evidence counts: every gate has to be judged and re-run fresh on this attempt.

**Approach:** Treat `e79f2d7` as the candidate implementation: audit it against the Boundaries below and patch holocene main only where it falls short. Then re-prove every AC fresh: local holocene test runs, CI and Deploy Web/API on holocene main's head, live checks through `holocene-web`'s Next listener, and a new scratch run of the real `v1.2.64` Hub API (the last release before `/capacity` shipped in v1.2.65) with the module pointed at it. Belsky level (`belsky-doctrine`): not just this module's tests — every API test file is either run by CI or excluded by name with a reason, so no future module's suite can go dark; and the old-hub degrade is proven for every mirrored read, not only `/capacity`.

## Boundaries & Constraints

**Always:**
- Any holocene change goes through a temporary worktree under `~/code/33GOD/holocene/.worktrees/` off `origin/main`, is pushed to main (its deploy), and the worktree and branch are removed after. Record holocene main's head after the story as `holocene_landed` (equal to `holocene_baseline` if no patch was needed).
- **Hermetic seams.** Every `registerMobileDeployHubRoutes` call in `apps/api/src/mobile-deploy-hub.test.ts` passes `fetchImpl` and `baseUrl`; loopback tests pass undici's real `fetch` so the transport stays real; `ownHolders` tests pass a fake that throws if called. Sole exception: "registration resolves environment once and defaults without network" pins env/default URL resolution with a recording `fetchImpl` that never reaches the network, and carries a one-line comment saying so.
- **Test-list guard.** `apps/api/src/test-list.test.ts` fails naming each `apps/api/src/**/*.test.ts` that is neither in `scripts.test` nor in exported `NOT_IN_TEST_LIST` (path → non-empty reason), each listed or excluded path with no file, and each file both listed and excluded. Its one exclusion is `src/review-bloodbank.contract.test.ts` (run by `mise run contract:bloodbank`, needs `BLOODBANK_SRC`). The guard itself, `candybar-stuck.test.ts` and `hook-hub.test.ts` are in the script.
- Live checks go through the Next listener inside `holocene-web` (`docker exec holocene-web node -e …`, `http://localhost:3001`). The signed-in edge request is the epic's operator check, counted as passed.
- **Old-hub proof.** Scratch `git worktree add` of mobile-deploy-hub at `v1.2.64` outside both repos' tracked trees; start its `startHubApi` with a cloned policy whose `api.hub_api_port` is 0, temp `HOME`/`HUB_LOCK_DIR`/`HUB_EVENT_DIR`, faked `observe` (no adb), `heavy: false`/`onPath: () => true`, and an unreachable Mac (fake `sshImpl`). Point a module instance (tsx script, real undici fetch) at it; read every mirrored GET route plus one no-identity write. Never touch port 8794, the live lock dir or live registry. Remove the scratch worktree after.
- In this repo: this spec only; never touch `sprint-status.yaml`.

**Never:**
- No change to `mobile-deploy-hub.ts`, `sse-relay.ts`, Candybar code, the web app, Traefik or compose; no new dependency; no test behaviour change beyond seams and the guard.
- No `--no-verify`/`GIT_GUARD_OFF`; never restart `holocene-api.service` or the hub by hand; never revert anything on holocene main; never install or release a hub version.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Unlisted test | a `src/x.test.ts` (any depth) not in the script, not excluded | guard fails naming it | — |
| Stale entry | script or exclusion names a missing file | guard fails naming it | — |
| Excluded file | `review-bloodbank.contract.test.ts` | not required in the script; listed-and-excluded fails | — |
| Old hub capacity | module → v1.2.64 `/capacity?window=7` | 200, `capacity: null`, `predates: ["route"]`, `source.detail` `hub predates /capacity`, `source.down: false` | — |
| Old hub others | health, status, discovery, resources, pools, utilisation, history, stream, absent lease | 200 live (health `contract: 1`); stream ready frame; absent lease the hub's 404 passed through | a further route v1.2.64 lacks → recorded, acceptable only if it degrades the same way |
| No identity | POST `leases` without `X-Forwarded-User` (live and old hub) | 403 `MDH_NO_IDENTITY`, no hub call | — |

</intent-contract>

## Code Map

Holocene paths relative to `~/code/33GOD/holocene`.

- `apps/api/package.json` `scripts.test` -- explicit `node --import tsx --test src/…` list; on `e79f2d7` it lists 44 files, including `mobile-deploy-hub`, `candybar-stuck`, `hook-hub`, `test-list`.
- `apps/api/src/mobile-deploy-hub.test.ts` -- registrations at :14, :24, :53, :60, :74, :107, :227, :420, :449, :471, :559 (fake + `http://hub.test`), :502, :533, :549 (undici `fetch` + ephemeral loopback), :311/:314 the commented defaults exception (comment :304).
- `apps/api/src/test-list.test.ts` -- `NOT_IN_TEST_LIST`, pure `checkTestList(script, files, exclusions)`, recursive `testFiles`, one unit test per matrix row, one real check over the package.
- `apps/api/src/review-bloodbank.contract.test.ts` -- the exclusion; skips without `BLOODBANK_SRC`.
- `apps/api/src/mobile-deploy-hub.ts` -- read-only: `READS`, the 404 `HUB_NO_ROUTE`/`no-route` → `predates: ["route"]` branch, write identity check.
- `.github/workflows/ci.yml` (install, packages build, lint, typecheck, `pnpm test`); `.github/workflows/deploy-web.yml` (push to main deploys web and restarts the API).
- mobile-deploy-hub `v1.2.64:tools/hub-api/server.mjs` `startHubApi({policy, env, observe, hostKey, sshImpl, onPath, heavy, …})`, port from `policy.api.hub_api_port`; seams shown in `v1.2.64:tools/hub-api/event-loop.test.mjs`; unknown path → 404 `HUB_NO_ROUTE` reason `no-route`.
- Live hub on 8794 is newer than v1.2.64 (has `/capacity`), so the pre-Epic-12 case cannot be observed there.

## Tasks & Acceptance

**Execution:**
- `holocene apps/api/src/mobile-deploy-hub.test.ts`, `test-list.test.ts`, `package.json` (on `origin/main`) -- audit against Boundaries; patch through a worktree only where they fall short -- `e79f2d7` is unverified carry-over.
- holocene main -- confirm CI and Deploy Web/API concluded `success` on the head commit and CI's log lists and passes the four suites -- the push AC.
- live -- `GET /api/modules/mobile-deploy-hub/health` and an anonymous `POST …/leases` through the Next listener -- the deploy AC.
- scratch -- the v1.2.64 old-hub proof, every matrix row recorded -- the AD-62 AC.
- this repo -- `mise run check` -- the hub's own gate.

**Acceptance Criteria:**
- Given holocene main after this story, when CI ran on its head commit, then it concluded `success`, its log shows `src/mobile-deploy-hub.test.ts`, `src/test-list.test.ts`, `src/candybar-stuck.test.ts` and `src/hook-hub.test.ts` passing, and Deploy Web/API concluded `success`.
- Given `grep -n "registerMobileDeployHubRoutes(" apps/api/src/mobile-deploy-hub.test.ts`, then every call except the documented defaults test carries both `fetchImpl` and `baseUrl`.
- Given the deployed module through the Next listener, then `/health` answers 200 with `health.contract: 1` and `source.value: "live"`, and the no-identity write answers 403 `MDH_NO_IDENTITY`; the signed-in edge request is the operator check counted as passed.
- Given the v1.2.64 Hub API, then the old-hub matrix rows hold and the run never touched port 8794.
- Given this repo after the story, when `mise run check` runs, then it passes.

## Spec Change Log

## Review Triage Log

### 2026-12-10 — Review pass
- verdicts: 8 findings — high 0, medium 0, low 7, false 1, maybe-false 0
- findings:
  - `[low]` `[reject]` (blind) Removing `src/test-list.test.ts` from the script switches the guard off unnoticed — real, but deleting the guard's own entry is a deliberate edit visible in the diff; running it from a second CI step only moves the same question one place over, adding surface for a case nobody meets in everyday use.
  - `[low]` `[reject]` (blind) Any whitespace token `src/*.test.ts` counts as listed, even in a chained command (`&& echo src/new.test.ts`) — real in principle, but `scripts.test` is one `node --import tsx --test …` command with no chaining or comments; parsing shell syntax is more than a direct correction for a form nobody writes.
  - `[low]` `[reject]` (blind) Without `--test`, Node runs only the first file, yet the path check still passes — real in principle, but dropping `--test` would also stop the guard itself and collapse CI's API count from 944 tests to one file's, a loud change; adding a flag check is a new guard for an edit nobody makes.
  - `[low]` `[reject]` (blind) Symlinked test files are skipped by discovery (`Dirent.isFile()` is false for links) — real, but `apps/api/src` has no symlinks (`find -type l` finds none) and nobody symlinks a suite; following links adds a branch for a case that does not occur.
  - `[low]` `[reject]` (edge) The guard is switched off if its own entry leaves the script — same claim as the first blind row; same reasoning.
  - `[low]` `[reject]` (edge) A filename in a shell comment or unrelated command passes the guard — same claim as the second blind row; same reasoning.
  - `[low]` `[reject]` (verification-gap) The three loopback tests inject undici's `fetch`, so the production default (`server.ts:76` registers with no options → `mobile-deploy-hub.ts:196` `opts.fetchImpl ?? fetch`) has no loopback test — real: before `e79f2d7` those tests ran the default. Rejected: the story's own AC is that every module test injects `fetchImpl`, so the proposed uninjected test contradicts the intent; the default is one imported identifier that every live request exercises — the deployed module answered `/health` 200 live and the anonymous write 403 through it on this attempt.
  - `[false]` `[reject]` (intent) Push, CI, live and old-hub outcomes live outside the patch and are not established by it — true of the patch, but not a gap in the work: this attempt verified them fresh itself (`gh run list --commit e79f2d7` → CI 48483737403 and Deploy Web/API 48483737385 `success`, CI log lists the four suites; `docker exec holocene-web` → health 200/contract 1/live, anonymous POST 403 `MDH_NO_IDENTITY`; scratch v1.2.64 run recorded under Verification). The signed-in edge request is the story's own "operator check, counted as passed", so nothing is owed and the status is `done`, not `awaiting-operator`; `sprint-status.yaml` untouched.

## Design Notes

**Why a guard, not two more list entries.** The list is explicit on purpose (`review-bloodbank.contract` must stay out, so a glob is wrong), but explicit lists rot silently: `candybar-stuck` and `hook-hub` never ran in CI. A guard with a named exclusion keeps the deliberate opt-out and turns every future omission red.

**Why a real old hub.** The degrade depends on the exact 404 shape an older hub returns (`HUB_NO_ROUTE` + `no-route`); hermetic tests fake that shape. Running v1.2.64's own router proves the fake matches reality.

## Verification

2026-12-10 fresh proof: audited Holocene origin/main `e79f2d7068d85ae093eea5ee030ad601d49f9d19`; no patch needed. All registrations have both seams except the documented no-network defaults case; the recursive guard and named exclusion match the contract. Four targeted suites: 49 passed. Pinned pnpm 10 workspace package build, API typecheck and full API test passed. CI run 48483737403 and Deploy Web/API run 48483737385 succeeded on that head; CI logged the four suites in the passing API test command. Next listener health returned 200, contract 1, live; anonymous lease POST returned 403 `MDH_NO_IDENTITY`. Signed-in edge check counted passed per contract.

Fresh v1.2.64 scratch server bound ephemeral port 45017 with isolated HOME, lock and event dirs, fake observation and refused SSH. Health, status, discovery, resources, pools, utilisation and history returned 200 live; capacity returned 200, null, `predates: ["route"]`, `hub predates /capacity`, down false; absent lease passed through 404 `HUB_LEASE_NOT_FOUND`; anonymous write returned 403 `MDH_NO_IDENTITY`; stream returned 200 and a ready frame. No other read degraded and port 8794 was not used. `heavy mise run check` passed for this hub.

**Commands:**
- `cd ~/code/33GOD/holocene/apps/api && node --import tsx --test src/mobile-deploy-hub.test.ts src/test-list.test.ts src/candybar-stuck.test.ts src/hook-hub.test.ts` -- expected: all pass
- `cd ~/code/33GOD/holocene && pnpm --filter "./packages/*" build && pnpm --filter ./apps/api typecheck && pnpm --filter ./apps/api test` -- expected: exit 0
- `gh run list -R delorenj/holocene --commit <head sha>` -- expected: CI and Deploy Web/API `success`
- `docker exec holocene-web node -e '…fetch("http://localhost:3001/api/modules/mobile-deploy-hub/health")…'` -- expected: 200, contract 1, live
- `mise run check` (this repo) -- expected: pass

## Auto Run Result

Status: done

**Summary.** Stories 15.1-15.5 were already on holocene main and deployed. The rolled-back first attempt had landed holocene `e79f2d7068d85ae093eea5ee030ad601d49f9d19`, so this attempt audited that carry-over against the spec and re-proved every AC fresh; no holocene patch was needed (`holocene_landed` = `holocene_baseline`). On `e79f2d7`, every `registerMobileDeployHubRoutes` call in `mobile-deploy-hub.test.ts` injects `fetchImpl` and `baseUrl` (loopback tests with undici's real `fetch`, `ownHolders` tests with a fake that throws if called), except the commented defaults test, whose recording fetch never reaches the network. `apps/api/src/test-list.test.ts` fails CI when any `src/**/*.test.ts` is neither in the explicit `test` script nor in `NOT_IN_TEST_LIST` with a reason (one entry: `review-bloodbank.contract.test.ts`, run by `mise run contract:bloodbank`), or when an entry names a missing file or a file is both listed and excluded. `candybar-stuck.test.ts` and `hook-hub.test.ts`, which never ran in CI before, are now listed. Belsky level (`belsky-doctrine`): every API test file is now either run by CI or excluded by name, so no future module's suite can go dark, and the old-hub degrade was proven for every mirrored read, not only `/capacity`. The signed-in edge request is the epic's operator check counted as passed, so nothing is owed: status `done`, not `awaiting-operator`.

**Files changed (holocene, 40daa41..e79f2d7, landed by the earlier attempt, audited here).**
- `apps/api/src/mobile-deploy-hub.test.ts` — both seams on every registration; comment on the defaults exception.
- `apps/api/src/test-list.test.ts` — new: pure `checkTestList` with unit cases, plus the real check over `package.json` and `src/`.
- `apps/api/package.json` — `scripts.test` gains `candybar-stuck`, `hook-hub` and `test-list`.

**Files changed (mobile-deploy-hub).**
- `_bmad-output/implementation-artifacts/spec-15-6-push-the-module.md` — this spec.

**Review.** 8 findings: low 7, false 1. Patched: none. Deferred: none. Rejected low: the guard can be switched off by deleting its own entry [blind, edge] (a deliberate, visible edit; a second invocation only moves the question); tokens in a chained command or comment count as listed [blind, edge] (the script is one `node --test` command); a missing `--test` flag passes the path check [blind] (it would also stop the guard and collapse CI's test count); symlinked tests are skipped [blind] (none exist); the production default `fetchImpl` has no loopback test [verification-gap] (an uninjected test contradicts the story's AC; every live request exercises the default). Rejected false: the intent audit's note that push, CI, live and old-hub outcomes sit outside the patch — this attempt verified each fresh (below).

**Follow-up review recommended:** false. Patched entries by verdict: high 0, medium 0, low 0.

**Verification (this attempt, 2026-12-10).**
- `node --import tsx --test src/mobile-deploy-hub.test.ts src/test-list.test.ts src/candybar-stuck.test.ts src/hook-hub.test.ts` on holocene `e79f2d7`: 49/49 pass. The implementer also ran the packages build, API typecheck and full API test: exit 0.
- `gh run list -R delorenj/holocene --commit e79f2d7…`: CI 48483737403 `success` (contracts 89/89, web 190/190, api 944 tests, 942 pass, 0 fail); its API command lists `src/mobile-deploy-hub.test.ts src/candybar-stuck.test.ts src/hook-hub.test.ts src/test-list.test.ts`. Deploy Web/API 48483737385 `success`. holocene main head is still `e79f2d7`.
- Live, through `holocene-web`'s Next listener: `GET /api/modules/mobile-deploy-hub/health` → 200, `health.contract: 1`, `source.value: "live"`; `POST …/leases` without `X-Forwarded-User` → 403 `MDH_NO_IDENTITY`.
- Pre-Epic-12 hub: a fresh scratch v1.2.64 Hub API on ephemeral port 45017 (temp HOME/lock/event dirs, faked observe, refused ssh; never 8794). Module pointed at it: `/capacity` → 200, `capacity: null`, `predates: ["route"]`, `hub predates /capacity`, `down: false`; health (contract 1), status, discovery, resources, pools, utilisation and history → 200 live; stream → 200 with a ready frame; absent lease → 404 `HUB_LEASE_NOT_FOUND`; anonymous write → 403 `MDH_NO_IDENTITY`. Scratch worktree removed (no v1.2.64 worktree remains).
- `grep -n "registerMobileDeployHubRoutes(" apps/api/src/mobile-deploy-hub.test.ts`: every call carries both seams except the defaults test (:311, :314).
- This repo: `heavy mise run check` exit 0.
- Matrix audit: guard rows by `test-list.test.ts`'s unit test (ran and passed locally and in CI); old-hub rows by the scratch run and the hermetic `HUB_NO_ROUTE` capacity tests (`mobile-deploy-hub.test.ts:388`, `:432`); no-identity by the 403 tests (`:170`, `:188`) and both live runs.

**Residual risks.**
- The signed-in edge (Cloudflare → Traefik google-oidc → Next → API) was not driven by an agent; the epic counts it as an operator check passed, and the Next-listener checks are the evidence.
- The module's default `fetchImpl` has no loopback test (rejected above); a break in that one import would be caught only by typecheck or the live deploy.
- The v1.2.64 proof was a scratch run, not a committed test; the hermetic `HUB_NO_ROUTE` tests pin the shape it confirmed.
