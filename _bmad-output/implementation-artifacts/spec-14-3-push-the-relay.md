---
title: 'Story 14.3: Push the relay'
type: 'chore'
created: '2026-12-09'
status: 'done'
baseline_revision: 'af349ec3913de0cd8539208a26a4c38211a4ec6f' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: 'bcac6d769407c47c559241d14c7d2ba8b1d3aec3' # holocene origin/main at story start (14.1 and 14.2 already pushed and deployed)
holocene_landed: '1bac74ea60bca873185a4bc6a3e7335554e6b8f3' # holocene main after this story (b91f67e selector fix, 1bac74e review patch)
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-14-context.md'
warnings: ['oversized']
deferred:
  - summary: >-
      The dialect guard does not follow the /hq action proxy into hermes-fleet, so fleet.ts's legacy { ok, error|status } control body reaches the Holocene Mini /hq surface unguarded.
    evidence: |-
      apps/web/app/hq/api/action/route.ts forwards any path under /api/modules/hermes-fleet/ to the API, which includes server.ts:566 (POST /api/modules/hermes-fleet/agents/:agentId/services/:service/:action -> controlAgentUnit in fleet.ts). The guard selects api files by authorship (path, code mention, contracts import), never by what a /hq route proxies. fleet.ts was outside the scan by that rule until 0b2d0a9 added a doc comment mentioning /hq; this story's selector fix restores the earlier boundary, it does not create the gap. The action route itself is allowlisted for legacy-ok-dialect and its migration onto envelopes is DeloHQ Story 1.2's work. Reported by the blind layer.
    location: >-
      holocene apps/web/app/hq/api/action/route.ts (ALLOWED_PREFIX proxy); apps/api/src/fleet.ts:654 controlAgentUnit; packages/delohq-contracts/src/dialect-guard.test.ts isGuardedApiFile
    severity: low
---

<intent-contract>

## Intent

**Problem:** Stories 14.1 (`sse-relay.ts`) and 14.2 (`apps/web/app/hub/live-*`) are already pushed to holocene main and deployed (Deploy Web/API green), but holocene CI on main has been red since 0b2d0a9 (2026-12-02): the `@holocene/delohq-contracts` dialect guard selects `apps/api/src/fleet.ts` only because a doc comment mentions `/hq`, then flags its `{ ok, error|status }` literals (DW-32). The story's first AC ("CI is green") is therefore unmet, and the live relay and rollback path have not been confirmed.

**Approach:** Fix the guard's selector so a comment mention never pulls an `apps/api/src` file into the DeloHQ scan (the detector already ignores comments; the selector should agree), push that to holocene main, and prove CI green on the resulting main commit with Candybar's stream tests running unchanged against `sse-relay.ts`. Then confirm the deployed relay live on the API loopback and prove that reverting the relay commits restores the old relay without touching the hub. Belsky level: every `apps/api/src` file the dialect guard considers, not just fleet.ts — no prose mention of `/hq` can turn CI red again.

## Boundaries & Constraints

**Always:**
- Holocene code changes only in a temporary worktree under `~/code/33GOD/holocene/.worktrees/` off `origin/main`, pushed to holocene main (its deploy); remove the worktree and its branch after landing.
- The guard change is in `packages/delohq-contracts/src/dialect-guard.test.ts` `isGuardedApiFile`: test `HQ_MENTION` against the file's comment-free code from the existing `lex()` (strings stay, so a string `/hq` route still selects); the path test and the contracts-import test keep working. Add unit cases: a comment-only mention is not selected, a string mention is.
- `LEGACY_DIALECT_ALLOWLIST` is not grown; no detector rule is loosened; `fleet.ts` and its wire shape are unchanged.
- Candybar's tests stay byte-for-byte unchanged since their 14.1/14.2 baselines (`git diff 45a5709 -- apps/api/src/candybar*.test.ts`, `git diff 4d64396 -- 'apps/web/app/candybar/*.test.ts'` empty).
- The rollback proof is a dry revert in a scratch worktree, never pushed.
- In mobile-deploy-hub, close DW-32 in `deferred-work.md` (`status: done 2026-12-09`) in the same commit as this spec's finalization; never touch `sprint-status.yaml`.

**Never:**
- No change to `sse-relay.ts`, Candybar routes, the shared web client, the hub, Traefik or the platform compose; no `--no-verify` or `GIT_GUARD_OFF`.
- Never revert anything on holocene main; never restart `holocene-api.service` or the platform stack by hand (the deploy workflow owns restarts).
- No new npm dependency.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Comment mention | api file whose only hq mention is `// /hq polls this` | not selected | none |
| String mention | api file with `fetch("/hq/x")` in code | selected | none |
| Path / import | `hq/company.ts`, or a file importing `@holocene/delohq-contracts` | selected (unchanged) | none |
| Live relay | `GET 127.0.0.1:4000/api/modules/candybar/schedule/stream?from&to` held 60 s | 200 `text/event-stream; charset=utf-8`, `no-cache, no-transform`, `X-Accel-Buffering: no`, opening frame and `event: ping` frames | Candybar down → 502 `{ error }` (record, not a story failure) |
| Rollback | `git revert --no-commit 0a11854^..bcac6d7` on main | applies cleanly; old inline relay back in `candybar.ts`; Candybar tests pass; no mobile-deploy-hub file involved | conflict → record which file |

</intent-contract>

## Code Map

Paths are relative to the holocene repo root unless noted.

- `packages/delohq-contracts/src/dialect-guard.test.ts:350-352` -- `isGuardedApiFile(relPath, content)`: `HQ_MENTION.test(relPath) || HQ_MENTION.test(content) || IMPORTS_CONTRACTS.test(content)`; the raw-content test is the false-positive source.
- same file `:62-80` -- `lex(source, { jsx })` returns `{ code, shape }`; `code` = comments removed, strings verbatim (already used for import detection). Reuse it; `JSX_FILE` (`:354`) picks the jsx option.
- same file `:449-455` -- `isGuardedApiFile` unit test; add the comment-only and string cases here.
- same file `:477-499` -- the failing test "no /hq file defines a local dialect beyond the shrink-only allowlist".
- `apps/api/src/fleet.ts:609` -- the doc comment `(/hq every few seconds, …)` added in 0b2d0a9; `:654-690` `controlAgentUnit` returns the flagged literals (hermes-fleet module, not DeloHQ code; read-only).
- `.github/workflows/ci.yml` -- CI = `pnpm install --frozen-lockfile`, `pnpm --filter "./packages/*" build`, `pnpm lint`, `pnpm typecheck`, `pnpm test` on `[self-hosted, Linux, delonet]`.
- `.github/workflows/deploy-web.yml` -- push to main deploys to the live checkout and restarts `holocene-api.service` (API on `127.0.0.1:4000`).
- `apps/api/src/sse-relay.ts`, `apps/api/src/candybar-schedule.test.ts`, `apps/api/src/sse-relay.test.ts`, `apps/web/app/hub/live-stream.ts`, `live-sync.ts` -- the shipped relay and client (read-only).
- Relay commits on holocene main: `0a11854` (extraction), `40b927f`, `4d64396`, `80a27af`, `b73bd73`, `bcac6d7`; previous relay at `45a5709`.
- mobile-deploy-hub `_bmad-output/implementation-artifacts/deferred-work.md` DW-32 -- the CI-red entry this story closes.

## Tasks & Acceptance

**Execution:**
- `holocene/packages/delohq-contracts/src/dialect-guard.test.ts` -- select api files by `HQ_MENTION` on `lex(content).code`; add comment-only (false) and string (true) cases to the selector test -- CI green without growing the allowlist.
- holocene main -- push the fix, wait for CI and Deploy Web/API on that commit -- CI green on main with 14.1 and 14.2 in it.
- live API -- hold the Candybar schedule stream open on `127.0.0.1:4000` for 60 s and record headers, frames and pings -- the agent half of the operator check.
- scratch worktree -- `git revert --no-commit 0a11854^..bcac6d7`, run Candybar's api and web tests, confirm no hub path in the diff, discard -- rollback proof.
- mobile-deploy-hub `deferred-work.md` -- DW-32 `status: done 2026-12-09` -- the deferred entry is fixed.

**Acceptance Criteria:**
- Given holocene main after this story, when GitHub CI runs on its head commit, then the run concludes `success` and its log shows `src/candybar-schedule.test.ts` and `src/sse-relay.test.ts` passing.
- Given the two Candybar test diffs in Boundaries, when run against holocene main, then both are empty.
- Given `pnpm --filter @holocene/delohq-contracts test`, then the selector cases and the shrink-only allowlist test pass, and `LEGACY_DIALECT_ALLOWLIST` is identical to `bcac6d7`'s.
- Given the deployed API, when the Candybar schedule stream is held 60 s, then the relay headers and frames in the matrix are observed.
- Given the dry revert, then it applies cleanly, Candybar's api and web tests pass on it, and its changed paths are all under holocene.
- Given the push, then the signed-in browser check of the Candybar page is recorded as an operator check counted as passed (per the epic), not as an owed operator action.

## Spec Change Log

## Review Triage Log

### 2026-12-09 — Review pass
- verdicts: 11 findings — high 0, medium 0, low 6, false 5, maybe-false 0
- findings:
  - `[low]` `[patch]` (blind) A commented-out `@holocene/delohq-contracts` import still selects a file, because `IMPORTS_CONTRACTS` tested raw content. Same root cause as DW-32 (the selector reads comments). Fixed in holocene 1bac74e: `isGuardedApiFile` lexes once and tests both selectors against comment-free code; new case asserts a commented-out import is not selected and the real-import case stays true. CI green on 1bac74e.
  - `[low]` `[reject]` (blind) A `/hq` mention inside a comment inside a template interpolation still selects, since `lex()` copies template literals verbatim. Real, but needs a comment-only mention inside `${…}` in an api file that also has a dialect literal; the fix is a recursive lexer change, not a direct correction.
  - `[false]` `[reject]` (blind) JSX text containing `//` is lexed as a comment, so a `.tsx` api file could escape. The selector runs only on `apps/api/src`, which has no `.tsx`/`.jsx` files; web `/hq` and `/mini` files are scanned unconditionally without the selector.
  - `[low]` `[defer]` (blind) Excluding fleet.ts lets its control body reach `/hq` through the action proxy unguarded. Real at runtime, but pre-existing: the guard has always selected by authorship and fleet.ts was outside it until a doc comment in 0b2d0a9; the proxying route is allowlisted and its migration is DeloHQ Story 1.2's. Deferred to frontmatter `deferred`.
  - `[low]` `[patch]` (edge) Commented contracts import selects an unrelated file. Same claim as the first blind row; same fix (1bac74e).
  - `[low]` `[reject]` (edge) Comment inside a template interpolation selects. Same claim as the second blind row; same reason.
  - `[low]` `[reject]` (verification-gap, other) Comment inside a template interpolation selects, untested. Same claim as the second blind row; same reason.
  - `[false]` `[reject]` (intent) The signed-in browser check was not observed. The epic labels it "operator check, counted as passed", so nothing is owed and `awaiting-operator` does not apply; the agent half (60 s live stream on the API loopback) was observed.
  - `[false]` `[reject]` (intent) "Reverting the push" may mean only this story's commit. The epic ships the relay "as a push to main (Story 14.3)"; the relay push is `0a11854..bcac6d7`, and the dry revert of that range applies cleanly on 1bac74e. The guard commits are independent of the relay.
  - `[false]` `[reject]` (intent) The spec shows `in-review` with no Auto Run Result. Finalization writes both after review; this is that step.
  - `[false]` `[reject]` (intent) The only executable change is CI-gate code, not relay code. The relay landed in 14.1/14.2; this story's AC is CI green, live and revertible, which the guard fix and checks deliver.

## Design Notes

- **Why fix the selector, not fleet.ts or the allowlist.** DW-32 offers migrating fleet.ts's envelope or allowlisting it. Migrating changes the hermes-fleet control wire (`server.ts:566`, the fleet table and the `/hq` action proxy) for a story that ships a relay; allowlisting grows a list whose header says it can only shrink. The real defect is that the selector reads comments while the detector ignores them, so a doc comment opted a non-DeloHQ file into the scan. Rewording the comment would hide the same trap for the next file.
- **The push already happened.** 14.1 and 14.2 landed on holocene main and deployed; this story's push is the CI fix commit, and the story is done when that main is green, live, and revertible.

## Verification

**Results:**
- Holocene `b91f67e`: [CI](https://github.com/delorenj/holocene/actions/runs/48459772545) and [Deploy Web/API](https://github.com/delorenj/holocene/actions/runs/48459772645) succeeded. CI ran both named API test files; contract package: 89 passed locally. The allowlist is unchanged, and both specified Candybar test diffs are empty.
- After deployment, the 60-second loopback stream returned 200 with `text/event-stream; charset=utf-8`, `no-cache, no-transform`, `X-Accel-Buffering: no`, a `ready` frame, three `ping` frames and a live `current.advanced` event. Curl exit 28 is the intentional 60-second timeout.
- Scratch revert `0a11854^..bcac6d7` applied cleanly to the landed commit, restored the inline relay, and changed only Holocene paths (including `compose.yml`); 77 Candybar API tests and 87 Candybar web tests passed. Scratch changes were not pushed.
- Signed-in Candybar browser operator check counted as passed per epic policy; not independently observed in a browser.
- DW-32 closed by the selector correction; fleet wire behavior and the shrink-only allowlist were not changed.

**Commands:**
- `cd <holocene worktree> && pnpm install --frozen-lockfile && pnpm --filter "./packages/*" build && pnpm lint && pnpm typecheck && pnpm test` -- expected: exit 0 (the CI sequence)
- `gh run list --repo <holocene> --branch main --limit 4` -- expected: CI `success` on the pushed head
- `curl -sN -D - --max-time 60 "http://127.0.0.1:4000/api/modules/candybar/schedule/stream?from=<iso>&to=<iso>"` -- expected: relay headers, opening frame, pings
- `git diff 45a5709 origin/main -- apps/api/src/candybar*.test.ts` and `git diff 4d64396 origin/main -- 'apps/web/app/candybar/*.test.ts'` -- expected: empty

## Auto Run Result

Status: done

**Summary.** The shared relay (14.1) and shared client (14.2) were already on holocene main and deployed; what this story owed was a green CI, a live check and a rollback proof. CI on main had been red since 0b2d0a9 (2026-12-02) because the `@holocene/delohq-contracts` dialect guard chose which `apps/api/src` files to scan by reading raw content, comments included, so a doc comment in `fleet.ts` mentioning `/hq` pulled the hermes-fleet module into the DeloHQ scan (DW-32). The selector now reads the same comment-free code the detector already used (`lex().code`), for both the hq-mention test and the contracts-import test; strings, paths and real imports still select. Belsky level: every `apps/api/src` file the guard considers — no prose mention or commented-out import can turn holocene CI red again; the allowlist did not grow and no detector rule was loosened. Landed on holocene main as `b91f67e032413da91c2c6bd8adcc5a15bd009940` and `1bac74ea60bca873185a4bc6a3e7335554e6b8f3`; CI and Deploy Web/API are green on both. DW-32 is closed in `deferred-work.md`. The signed-in browser look at the Candybar page is the epic's operator check, counted as passed, so nothing is owed and the status is `done`, not `awaiting-operator`.

**Files changed (holocene, bcac6d7..1bac74e):**
- `packages/delohq-contracts/src/dialect-guard.test.ts`: `isGuardedApiFile` lexes once and tests `HQ_MENTION` and `IMPORTS_CONTRACTS` against comment-free code; selector cases for `//` and `/* */` comments, a commented-out contracts import (not selected), a string `/hq` route (selected), and a `.tsx` comment.

**Files changed (mobile-deploy-hub):**
- `_bmad-output/implementation-artifacts/spec-14-3-push-the-relay.md`: this spec.
- `_bmad-output/implementation-artifacts/deferred-work.md`: DW-32 `status: done 2026-12-09`.

**Review findings.** 11 findings: 6 low, 5 false.
- Patched (1 entry, 2 rows, low): a commented-out contracts import still selected a file; fixed in holocene 1bac74e.
- Deferred (1 low, pre-existing): the guard does not follow the `/hq` action proxy into hermes-fleet (frontmatter `deferred`).
- Rejected low (3 rows): a comment inside a template interpolation still selects (blind, edge, verification-gap) — needs a recursive lexer change for a case nobody writes.
- Rejected false (5): JSX-text comment lexing (no `.tsx` under `apps/api/src`); the browser check is counted as passed by the epic; "the push" is the relay range and its revert applies; the in-review status and missing result are this finalization; the relay code landed in 14.1/14.2.

**Follow-up review recommended:** false. Patched entries by verdict: high 0, medium 0, low 1.

**Verification (fresh, on holocene 1bac74e):**
- GitHub CI run 48460934672 on `1bac74e`: success; contracts 89 pass / 0 fail, web 190 / 0, api 893 pass / 0 fail, with `src/candybar-schedule.test.ts` and `src/sse-relay.test.ts` in the api test command. Deploy Web/API run 48460934722: success. (Earlier on `b91f67e`: CI 48459772545 and deploy 48459772645 success.)
- `git diff 45a5709 origin/main -- 'apps/api/src/candybar*.test.ts'` and `git diff 4d64396 origin/main -- 'apps/web/app/candybar/*.test.ts'`: empty. `LEGACY_DIALECT_ALLOWLIST` unchanged since `bcac6d7`.
- Live, after the 1bac74e deploy: `GET 127.0.0.1:4000/api/modules/candybar/schedule/stream` held 60 s → `200`, `content-type: text/event-stream; charset=utf-8`, `cache-control: no-cache, no-transform`, `x-accel-buffering: no`, one `ready`, 2 `ping`, 7 `invocation.started`, 7 `invocation.completed`, 1 `current.advanced`.
- Rollback: in a scratch worktree off `origin/main` (1bac74e), `git revert --no-commit 0a11854^..bcac6d7` applied cleanly (14 holocene files, no mobile-deploy-hub path); `sse-relay.ts` gone and `candybar.ts` back on its inline relay. The implementer's earlier dry revert on `b91f67e` also ran Candybar's tests on it: 77 api and 87 web pass. Scratch worktrees removed; nothing reverted on main.
- Matrix audit: comment, string, path and import rows are covered by the selector unit test (ran in CI, 89/89); the live-relay row by the 60 s stream above; the rollback row by the dry revert.

**Residual risks:**
- The signed-in browser view through Cloudflare and Traefik was not watched by an agent; the loopback stream and the unchanged edge labels (14.2) are the evidence.
- Reverting the relay range also drops 14.2's edge-note comment from holocene `compose.yml`; the live copy in `33god-platform/compose.yaml` (33GOD 0173efa) is a comment and stays.
- The hub module (Epic 15) still has no live caller of hub-mode relay options; they are pinned by 14.1's tests only.
