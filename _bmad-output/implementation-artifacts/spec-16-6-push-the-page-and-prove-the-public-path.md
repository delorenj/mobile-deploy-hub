---
title: 'Story 16.6: Push the page and prove the public path'
type: 'chore'
created: '2026-12-10'
status: 'done'
baseline_revision: 'ae1fee2ecdb61a69dca84c78fb54197f067882fb' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: '8ea0a4ea9b47e6c5792e0ddc17f9c8ad7a7b7551' # holocene main before this story (16.1-16.5 pushed, CI 48510491118 + Deploy Web/API 48510490799 green)
holocene_adopted: 'ac6eb8a356a4e2a37e152099b3e31397ef4ad318' # holocene main as found by this attempt: the rolled-back attempt's check (84cdacb, ac6eb8a), re-judged here
holocene_landed: 'c8b74ecfb79bbe0d1c35b85e621020497438e8ee' # holocene main after this attempt (18b12d3 fix, c8b74ec review patch); CI 48518213123 + Deploy Web/API 48518211277 green
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-16-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Stories 16.1-16.5 are on holocene main and deployed, but the epic requires proof that the Control Surface works on the public path (Cloudflare edge → cloudflared → Traefik `google-auth` → Next rewrite → API relay → hub) without buffering: first `ping` ≤ 20 s, a `status` frame ≤ 2 s after a change, not batched, repeatable whenever Traefik, the cloudflared image, Cloudflare settings or Next change. AD-67 (hub epics 11-13 installed on both hosts first), CI green, the operator board look check and rollback independence must be recorded too.

**Approach:** One reusable public-stream check in Holocene (`tools/public-stream/check.mjs`, task `mise run check:public-stream`) drives the signed-in Chrome through Kapture: it opens any `/api/modules/<module>/stream` URL in its own tab, polls the DOM, timestamps each SSE frame on first sight, runs change commands and asserts the bounds. An earlier, rolled-back attempt already landed that check on holocene main (`84cdacb`, `ac6eb8a`); this attempt re-judges that code against this contract, fixes any defect it finds on holocene main, and re-runs every gate fresh: tests, CI, live checks, board look, AD-67 readback, dry rollback. Belsky level: every Holocene module stream (Candybar's included) gets the same public-path proof from one command, and the re-run rule lives where the edge is configured.

## Boundaries & Constraints

**Always:**
- Any Holocene change is made in a temporary worktree `~/code/33GOD/holocene/.worktrees/mdh-16-6b` (branch `mdh-16-6b`, off `origin/main`), landed on holocene main, with `ci.yml` (and Deploy Web/API, dispatched if its path filter skips the change) watched to `success`; the worktree and branch are removed after landing.
- The check stays Node 24 ESM with no npm dependency: Kapture over plain `fetch` (injectable `fetchImpl`), injectable `run` and clock. It opens and always closes its own tab; it never navigates or closes another tab.
- Signed out (the tab leaves the stream's origin, or shows no SSE field lines by the ping deadline, or loses them after showing them) is `PUBLIC_STREAM_SIGNED_OUT`, exit 2, never a timeout.
- Change latency is measured from the change command's exit to the first sight of a matching frame; "from start" is printed too. `--expect <text>` matches a frame of `--event` (default `status`) whose data contains the text, `--gone <text>` one whose data lacks it; only frames first seen after the change began count.
- Live run uses the S24 (absent, not a deploy target): `hub-device lease s24 --no-connect --wait 0 --for 10m --why '…' --holder holocene-public-stream-check --id <fresh l- id> --json`, then `hub-device release <id> --resource s24 --holder holocene-public-stream-check`, with the release as `--cleanup`. The S24 is free afterwards.
- mobile-deploy-hub receives this spec only; `sprint-status.yaml` is never touched.

**Never:**
- No change to the page, the module, the hub, Traefik, cloudflared, Cloudflare settings or `next.config`; `compose.yml` holds a comment only.
- No reading or decrypting of Chrome cookies; no revert pushed to holocene main (the rollback proof is a discarded scratch worktree); no `--no-verify`.
- The board look check is an operator check counted as passed per the epic, never an owed operator action.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Healthy | signed in, `retry: 3000`, `ready`, ping at 15 s | `PUBLIC_STREAM ping first at <s> s` ≤ 20, `PUBLIC_STREAM_OK` exit 0 | — |
| Change seen | lease exits at t, frame with id first seen t+0.4 s | `PUBLIC_STREAM change 1: status frame 0.4 s after exit (… from start)` | — |
| Frame during command | frame seen before the command returns | reported as 0.0 s after exit | — |
| Gone | release exits, next status frame lacks the id | change 2 passes | — |
| Late frame | matching frame not seen within 2 s of exit | `PUBLIC_STREAM_FAILED change 1: …` exit 1 | `--cleanup` runs after any in-flight change settles; tab closed |
| No ping | no `event: ping` within 20 s | `PUBLIC_STREAM_FAILED no ping within 20 s` exit 1 | cleanup, tab closed |
| Signed out | tab ends on `accounts.google.com`, or no SSE lines | `PUBLIC_STREAM_SIGNED_OUT …` exit 2 | tab closed |
| Empty first | `<pre>` empty before the first bytes | keeps polling, not signed out | — |
| Kapture down | `GET /tabs` refused | `PUBLIC_STREAM_FAILED kapture unreachable at <url>` exit 1 | no tab opened |
| Entities | `&amp;`, `&lt;`, `&quot;` in the `<pre>` | decoded before parsing | — |
| Navigate timeout | Kapture navigate answers "Command timeout" | treated as opened | — |
| Bad args | no `--url`, `--change` without `--expect`/`--gone` | `PUBLIC_STREAM_FAILED <reason>` on stderr, exit 1 | — |

</intent-contract>

## Code Map

Holocene paths are relative to `~/code/33GOD/holocene` (main at `ac6eb8a`).

- `tools/public-stream/check.mjs` (223 lines) -- exports `decodeHtml`, `parseFrames` (complete frames only; `retry:` alone is an index-stable frame), `createTimeline` (first-seen per index), `checkPublicStream({url, changes, cleanup, pingWithin, frameWithin, event, pollMs, kapture, fetchImpl, run, clock, log})`, `parseArgs`; CLI guard at the bottom. `kaptureCall` treats a 200 with `error` body as failure and bounds each call at 60 s; commands bounded at 120 s; `finally` awaits `inFlight` before cleanup and closes the tab.
- `tools/public-stream/check.test.mjs` -- `rig()` fake Kapture/run/clock; 16 tests incl. CLI subprocess test (Kapture at `127.0.0.1:9`).
- `tools/public-stream/README.md` -- what it proves, re-run rule, mobile-deploy-hub and Candybar invocations, exit codes, precision.
- `mise.toml:68-70` -- task `check:public-stream` (`node '{{config_root}}/tools/public-stream/check.mjs'`; mise appends task args).
- `.github/workflows/ci.yml:42-43` -- step "Test public stream checker" (`node --test tools/public-stream/*.test.mjs`; Node 24.6 rejects a bare directory).
- `compose.yml:31-32` -- the edge comment beside the `holocene-web` router's `google-auth@file` pointing at the re-run rule.
- `apps/api/src/mobile-deploy-hub.ts` / `apps/api/src/sse-relay.ts` -- the module relay (15 s keepalive → `ping`), read-only. Candybar's stream is `/api/modules/candybar/tasks/stream`.
- Kapture HTTP (`~/.agents/skills/kapture/references/http-api.md`): `GET /tabs`, `POST /tabs {"browser":"chrome"}` → `{tabId}`, `POST /tab/<id>/navigate`, `GET /tab/<id>/dom` → `{url, html}`, `DELETE /tab/<id>`; reachable now with signed-in tabs.
- Evidence sources (this host): `curl 127.0.0.1:8794/health` (`hub_version v1.2.82` now), `~/.local/share/mobile-deploy-hub/current` → `releases/v1.2.82`; the Mac's replicated log `~/.local/state/mobile-deploy-hub/events/replicas/mac/2026-12.jsonl` (last event 2026-12-09T19:10Z, `v1.2.73`; ssh `hub-mac` times out, Mac asleep). Epics 11/12/13 shipped in v1.2.63/v1.2.65/v1.2.66 (specs 11-10, 12-7, 13-3).
- Holocene CI so far: CI 48514541933 and Deploy Web/API 48514786279 `success` on `ac6eb8a` (Deploy's path filter skips `tools/**`, so it was dispatched).
- Rollback range: `e79f2d7` (= `d8cb603^`) `..HEAD` covers all epic-16 holocene commits (16.1-16.5 page/module commits plus this story's).

## Tasks & Acceptance

**Execution:**
- `holocene/tools/public-stream/check.mjs`, `check.test.mjs`, `README.md` -- re-judge against this contract and the matrix; fix any defect found (with a test that fails without the fix) in the `mdh-16-6b` worktree and land it -- the rolled-back attempt's code is unverified.
- `holocene/mise.toml`, `.github/workflows/ci.yml`, `compose.yml` -- confirm the task, CI step and comment are present and correct; change only on a defect.
- Live (no file): run the tests locally; confirm CI + Deploy Web/API `success` on holocene main's head; run `mise run check:public-stream` for mobile-deploy-hub with the S24 lease/release pair and once for Candybar's task stream; run the board look check through Kapture on `https://holocene.delo.sh/mobile-deploy-hub` (lease S24 from the board, observe, release) and read `hub-device status`.
- Rollback (no push): scratch worktree off holocene main, `git revert --no-commit e79f2d7..HEAD`, confirm it applies, `pnpm --filter @holocene/web test` and `pnpm --filter @holocene/api test` pass, every changed path is holocene's; remove the worktree.
- `_bmad-output/implementation-artifacts/spec-16-6-push-the-page-and-prove-the-public-path.md` (this repo) -- record fresh evidence, run ids, check output, rollback result.

**Acceptance Criteria:**
- Given holocene main after this story, when CI and Deploy Web/API run on its head, then both conclude `success` and the CI log shows the public-stream tests passing.
- Given the installed hubs, when this spec's evidence is read, then big-chungus serves a hub ≥ v1.2.66 and the Mac's last recorded `hub_version` is ≥ v1.2.66 (Epics 11-13 inside both).
- Given the signed-in Chrome, when `mise run check:public-stream -- --url https://holocene.delo.sh/api/modules/mobile-deploy-hub/stream --change '<lease s24>' --expect '"<id>"' --change '<release>' --gone '"<id>"' --cleanup '<release>'` runs, then it prints `PUBLIC_STREAM_OK` with first ping ≤ 20 s and each change ≤ 2 s after exit, every tab it opened is closed, and `hub-device status` shows the S24 free afterwards.
- Given the dry revert of the epic-16 range, then it applies cleanly, web and api tests pass on it, and every changed path is under holocene.
- Given the board in the signed-in browser, then the S24 board look check is recorded as an operator check counted as passed, with what the agent observed through Kapture.

## Spec Change Log

## Review Triage Log

### 2026-12-10 — Review pass
- verdicts: 23 findings — high 0, medium 0, low 14, false 9, maybe-false 0
- findings:
  - `[low]` `[reject]` (blind) `--gone` can pass when the text was never present. Real only for a standalone `--gone`; the documented use pairs it after an `--expect` of the same fresh id, and the README states the full-state assumption. Unlikely in use, and the fix adds a presence guard.
  - `[false]` `[reject]` (blind) A pre-change frame in transit can be credited to the command. SSE is ordered: on a full-state stream a frame generated before the lease lacks a fresh random id (cannot match `--expect`), and one generated between lease and release carries the id (cannot match `--gone`); every earlier frame precedes change 1's matched frame and is below `seenBefore`.
  - `[low]` `[reject]` (blind) Blocks with `event` but no `data` are matched though EventSource would not dispatch them. The relay always writes `data:`; never seen; the fix adds a branch.
  - `[low]` `[reject]` (blind) Frame indexes become stale if the tab's stream is replaced. Chrome does not reload a stream document by itself; an ended stream stops growing and fails the bounds; the fix adds replacement detection.
  - `[low]` `[reject]` (blind) A 120 s command timeout can leave a shell descendant running past cleanup. Only after a 120 s timeout of a `--wait 0` lease that answers in under 1 s; the fix adds process-group management.
  - `[low]` `[reject]` (blind) A stalled 60 s Kapture read overruns the 20 s / 2 s deadlines. A stall only delays first-seen times, so it can fail a run late but never pass a slow one; the fix adds per-call remaining-deadline plumbing.
  - `[low]` `[patch]` (blind) README overclaimed "not batched". Patched in holocene c8b74ec: README now says a hop that holds frames longer than the bound fails and shorter buffering passes, within the epic's 2 s bound; Design Notes aligned.
  - `[low]` `[reject]` (blind) The Mac's version is the last replicated event, not a live readback. The Mac is asleep (ssh `hub-mac` timed out twice this attempt); its own Event Log, stamped with its running `hub_version`, is the readback available; the fix would only edit this spec.
  - `[false]` `[reject]` (blind) The checker accepts any URL, so a non-public URL can pass. It reports on the URL it is given by design (any module stream); this story's runs used `https://holocene.delo.sh/...`, which is the public path.
  - `[false]` `[reject]` (edge) An unrelated matching status frame during the command can pass a change. Same refutation as the blind in-transit row: a fresh id cannot appear in an unrelated frame, and ordering keeps pre-release frames carrying the id.
  - `[low]` `[reject]` (edge) A reload reuses frame indexes. Same as the blind replacement row.
  - `[low]` `[reject]` (edge) Event-without-data blocks are matched. Same as the blind row.
  - `[low]` `[reject]` (edge) The failure-path DELETE ignores `closed: false`. Real Kapture answers `closed: true` or an error (probed live); a silent `closed: false` was never seen; the failure path already reports thrown close errors; the fix adds a branch.
  - `[low]` `[patch]` (edge) "Not batched" claim. Same root cause as the blind README row; same patch.
  - `[low]` `[patch]` (verification-gap) The success-path `closed` guard was untested. Patched in c8b74ec: test "an unconfirmed tab close cannot report success" (Kapture answers `{success: true, closed: false}`); deleting the guard fails it (checked).
  - `[false]` `[reject]` (verification-gap, other) A delayed earlier frame can satisfy `--gone` before the release shows. SSE ordering: any frame generated before the lease precedes change 1's matched frame; one generated after the lease carries the id.
  - `[low]` `[reject]` (verification-gap, other) The failure-path DELETE ignores `closed: false`. Same as the edge row.
  - `[false]` `[reject]` (intent) Re-runs after edge or Next changes are a rule, not a trigger. The epic gives the trigger as a rule ("the check is re-run whenever ..."); the edge (Traefik, cloudflared, Cloudflare) is configured outside Holocene, and the rule sits at the compose.yml edge labels, the mise task and the README; a deploy hook would open tabs in the desktop browser on every deploy.
  - `[false]` `[reject]` (intent) The reusable check exercises the stream, not the board. The epic separates them: the stream check is the ship check, and the board is an operator look check, which was run through Kapture and recorded.
  - `[low]` `[patch]` (intent) "Not batched" versus a bounded arrival. Same root cause as the blind README row; same patch.
  - `[false]` `[reject]` (intent) Latency from command exit rather than the change. From-start times are printed and were 0.6 s and 0.4 s live, under 2 s by either reading.
  - `[false]` `[reject]` (intent) Mac historical record and a scratch rollback rather than a deployed one. Mac asleep (see the blind row); the epic asks that reverting the push restores the previous Holocene, which the dry revert proves (reverted tree identical to `e79f2d7`'s, tests green); deploying a revert to production is not asked.
  - `[false]` `[reject]` (intent) Unit tests use fakes, not the real path. By design: the hermetic tests pin the logic; the live runs through holocene.delo.sh are the path evidence.

## Design Notes

- **Why the browser, not curl.** The epic allows Kapture or a reused OIDC cookie. The cookie is HttpOnly in Chrome's encrypted store; extracting it is credential handling the check does not need. Chrome renders an SSE response as growing `<pre>` text, so the signed-in tab is the client, the most faithful stand-in for the page.
- **Exit, not start.** `hub-device lease` takes ~0.3-1 s of CLI start; the change exists only once it returns, so the 2 s bound is measured from exit, with from-start printed.
- **Precision.** First-seen at a poll (100 ms) on `performance.now()`, so a latency over-reports by at most one poll plus one DOM read. A hop that holds frames longer than the ping or change bound fails the check; buffering shorter than the bound passes, which is all the epic's 2 s bound asks.

## Verification

**After review (holocene `c8b74ecfb79bbe0d1c35b85e621020497438e8ee`):** CI 48518213123 (push) `success`, step "Test public stream checker" 18/18; Deploy Web/API 48518211277 `success`; locally 18/18. Live from main again (`--id l-fd1fe0f2fe0f`): ping 15.1 s, change 1 0.5 s after exit (0.6 s from start), change 2 0.3 s after exit (0.4 s from start), `PUBLIC_STREAM_OK` exit 0, S24 free, no stream tab left. Dry revert of `e79f2d7..c8b74ec` (16 commits) applies cleanly, 44 paths, and the reverted tree is identical to `e79f2d7`'s, the same tree the web/api suites passed on below.

**Fresh evidence, 2026-12-10 (this attempt, holocene `18b12d3550c833ec296421915c00810ed824ae71`):**
- Defect found in the adopted check and fixed: a failed Kapture tab close was logged after `PUBLIC_STREAM_OK` with exit 0, so "always closes its own tab" was not enforced. `18b12d3` makes success wait for Kapture's `closed: true` (real Kapture answers `{"success":true,"closed":true}`, probed live) with test "a failed tab close cannot report success". Landed from worktree `mdh-16-6b` (removed, branch deleted).
- CI 48516750015 (push) `success`, step "Test public stream checker" 17/17; Deploy Web/API 48516828815 (dispatched: its path filter skips `tools/**`) `success`. Locally `node --test tools/public-stream/*.test.mjs` 17/17.
- Live from holocene main via the mise task, mobile-deploy-hub (`--id l-f8d29e1059c6`): `PUBLIC_STREAM ping first at 15.1 s`; `change 1: status frame 0.5 s after exit (0.6 s from start)`; `change 2: status frame 0.3 s after exit (0.4 s from start)`; `PUBLIC_STREAM_OK`, exit 0; S24 afterwards `{"held":"free","holder":null,"lease_id":null}`; no holocene stream tab left open. Candybar `/api/modules/candybar/tasks/stream`: ping 15.0 s, `PUBLIC_STREAM_OK`.
- Board look check (operator check, counted as passed), through Kapture on the signed-in `https://holocene.delo.sh/mobile-deploy-hub`: S24 Lease form (10 min, why "story 16.6 board look check attempt 2") submitted; the Hold showed 0.46 s after the click returned as `lease · jaradd@gmail.com · … · expires in 9m` with Release and Extend (own Lease, no force-release); `hub-device status` read `held lease, holder jaradd@gmail.com, lease_id l-91c6120471c5`, expiring 09:53:05Z. Released from the board: gone 0.37 s after the click, S24 free. Event Log: `acquire` and `release` (`by-id`) with claimant `person jaradd@gmail.com`, actor `{holder: jaradd@gmail.com, via: control-surface}`. Tab closed.
- AD-67: big-chungus `/health` `hub_version v1.2.82`, `current` → `releases/v1.2.82`; the Mac's replicated Event Log last event 2026-12-09T19:10:03Z at `hub_version v1.2.73` (ssh `hub-mac` times out: asleep). Epics 11/12/13 shipped in v1.2.63/v1.2.65/v1.2.66, below both.
- Rollback: scratch worktree `/tmp/holo-rollback-166` off `18b12d3`, `git revert --no-commit e79f2d7..HEAD` applied cleanly, 44 paths, all in the holocene repo (apps 37, tools 3, `.github` 1, `compose.yml`, `mise.toml`, the holocene UX `EXPERIENCE.md`); `apps/web/app/mobile-deploy-hub` and `tools/public-stream` gone. After `pnpm install --frozen-lockfile` and building the workspace packages: `pnpm --filter @holocene/web test` 190 pass / 0 fail, `pnpm --filter @holocene/api test` 942 pass / 0 fail / 2 skipped. Worktree removed; nothing pushed.

**Commands:**
- `cd ~/code/33GOD/holocene && node --test tools/public-stream/*.test.mjs` -- expected: all pass
- `gh run list --repo delorenj/holocene --limit 6` -- expected: CI and Deploy Web/API `success` on main's head
- `mise run check:public-stream -- …` (live, as in the AC) -- expected: `PUBLIC_STREAM_OK`
- `hub-device status --json | jq '.phones[] | select(.device=="s24") | .held'` -- expected: `"free"` after the run

## Auto Run Result

Status: done

**Summary.** The Control Surface (Stories 16.1-16.5) is proven on the public path, and the proof is one repeatable command for every Holocene module stream. An earlier, rolled-back attempt had already landed `mise run check:public-stream` on holocene main (`84cdacb`, `ac6eb8a`); this attempt re-judged it against the spec, found one defect (a failed Kapture tab close was logged after `PUBLIC_STREAM_OK` with exit 0) and fixed it in `18b12d3`, then patched review findings in `c8b74ec`. Every gate was re-run fresh on this attempt: holocene CI and Deploy Web/API green on the final head; the mobile-deploy-hub stream through `https://holocene.delo.sh` (Cloudflare edge, cloudflared, Traefik google-auth, Next rewrite, API relay) gives its first ping at 15.1 s and an S24 Lease and release in status frames 0.5 s and 0.3 s after each command (three live runs, all `PUBLIC_STREAM_OK`, S24 free after each); Candybar's task stream pings at 15.0 s. The board look check (operator check, counted as passed) was run through Kapture: the board Lease of the S24 showed 0.46 s after the click as the operator's own (Release and Extend), `hub-device status` attributed it to `jaradd@gmail.com`, the Event Log recorded actor `via: control-surface`, and the board release cleared it in 0.37 s. AD-67 holds: big-chungus runs v1.2.82 and the Mac last reported v1.2.73, both containing Epics 11-13 (v1.2.63/65/66). A dry revert of the whole epic-16 range restores `e79f2d7`'s tree exactly with web (190) and api (942) suites green, touching only holocene. No human-only step remains, so the status is `done`, not `awaiting-operator`. Belsky level: any module stream (`--url .../api/modules/<module>/stream`) gets the same public-path proof, and the re-run rule after Traefik, cloudflared, Cloudflare or Next changes sits at the compose.yml edge labels, the mise task and the README.

**Files changed (holocene, `8ea0a4e..c8b74ec`):**
- `tools/public-stream/check.mjs` (new; `18b12d3`): the check: Kapture driver, SSE parser, first-seen timeline, change runner, CLI; success now requires a confirmed tab close.
- `tools/public-stream/check.test.mjs` (new; `18b12d3`, `c8b74ec`): 18 hermetic tests (fake Kapture, runner, clock) plus a CLI subprocess test; failed and unconfirmed tab close cases.
- `tools/public-stream/README.md` (new; `c8b74ec`): what it proves, when to re-run, invocations, exit codes, precision; the buffering bound stated honestly.
- `.github/workflows/ci.yml`: step "Test public stream checker".
- `mise.toml`: task `check:public-stream`.
- `compose.yml`: comment beside the edge labels pointing at the re-run rule.

**Files changed (mobile-deploy-hub):** this spec.

**Review findings.** 23 findings: 14 low, 9 false. Patched (2 entries, both low): the README's "not batched" overclaim (blind, edge, intent rows) and the untested success-path close guard (verification-gap). Rejected low (10 rows): standalone `--gone` vacuity, data-less event blocks (2), stream replacement (2), command-timeout descendants, stalled Kapture reads, the failure-path `closed: false` (2), and the Mac's replicated version, each unlikely in use with a fix that adds a guard or only edits this spec. Rejected false (9): in-transit and unrelated frames (3, refuted by SSE ordering and fresh ids), the URL scope, the rule-not-trigger, stream-vs-board, exit-based timing, Mac/rollback evidence and fake-Kapture tests. Deferred: none.

**Follow-up review recommended:** false. Patched entries by verdict: high 0, medium 0, low 2.

**Verification.** Checker tests 18/18 locally and in CI 48518213123; Deploy Web/API 48518211277 `success` (dispatched, the path filter skips `tools/**`); earlier on `18b12d3`: CI 48516750015 17/17 and Deploy 48516828815. Live checks, board check, AD-67 readback and the dry revert as listed under Verification. Matrix audit: all twelve rows are covered by tests that ran in CI (healthy, change, frame during command, gone, late frame, no ping, signed out and no-SSE, empty first, Kapture down, entities, navigate timeout, bad args via parseArgs and the CLI subprocess).

**Residual risks.**
- The check needs Chrome open and signed in on big-chungus with Kapture connected; re-runs after edge changes are a written rule, not an automatic trigger.
- Buffering shorter than the 2 s bound would pass, and arrival is quantized to one 100 ms poll plus one DOM read.
- The Mac's live version was not read (asleep twice this attempt); its last pushed record is v1.2.73.

