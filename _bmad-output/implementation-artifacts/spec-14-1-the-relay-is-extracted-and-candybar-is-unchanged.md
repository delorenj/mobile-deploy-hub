---
title: 'Story 14.1: The relay is extracted, and Candybar is unchanged'
type: 'refactor'
created: '2026-12-09'
status: 'done'
baseline_revision: 'f49397999779f371015e5faa05c6810fb0bf903a' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: '45a5709ee12863a12ec9b94dfe55ae0eb503325e' # holocene main before the extraction; the code lives in ~/code/33GOD/holocene
holocene_landed: '4d64396025889f6c69c89fa31218c7cabe2140a3' # holocene main after this run (0a11854 extraction, 40b927f and 4d64396 this run)
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-14-context.md'
warnings: ['oversized']
deferred:
  - summary: >-
      The relay reads a refused upstream's error body with no deadline or byte cap, so an upstream that sends error headers and then stalls or streams its body holds the viewer's request open.
    evidence: |-
      sse-relay.ts clears the 10 s connect timer once fetch resolves, then awaits upstream.text() on a non-2xx before rendering the error. The old inline Candybar relay at 45a5709 did the same (clearTimeout in finally, then upstream.text()), so the extraction carried it over rather than causing it. With the global fetch only undici's 300 s default bodyTimeout ends it. Fix: race the read against a deadline (abort the controller on expiry) and read a bounded prefix near the 120 characters kept. Reported by the blind and edge-case layers.
    location: >-
      holocene apps/api/src/sse-relay.ts (createSseRelay, the !upstream.ok branch)
    severity: medium
  - summary: >-
      Holocene's CI on main is red from a check unrelated to this story, and Story 14.3 needs that CI green.
    evidence: |-
      The CI runs on 0a11854, 40b927f and 4d64396 fail, as did 45a5709 and earlier main commits before this story. The failing test is @holocene/delohq-contracts dist-test/dialect-guard.test.js "no /hq file defines a local dialect beyond the shrink-only allowlist", which flags apps/api/src/fleet.ts (legacy-ok-dialect `{ ok, error|status }` literal). When turbo aborts that package, the still-running @holocene/api test files show as ✖ at about 1 s; they are cancelled, not failing. Locally the full @holocene/api suite passes (895 tests, 893 pass, 2 skipped, 0 fail). Fix fleet.ts to import its envelope from @holocene/delohq-contracts, or allowlist it with a reason.
    location: >-
      holocene apps/api/src/fleet.ts; packages/delohq-contracts dialect-guard test
    severity: medium
---

<intent-contract>

## Intent

**Problem:** Holocene's only SSE relay lives inline in `candybar.ts` (the `/api/modules/candybar/schedule/stream` route plus `withPings`). The mobile-deploy-hub board (Epic 15) needs the same relay with different keepalive, ping and error behaviour; copying it would fork the stream code (AD-63, AD-43).

**Approach:** One helper, `apps/api/src/sse-relay.ts`, takes per-caller options (`upstreamKeepaliveMs` with an upstream body timeout of three of them, `pingFromKeepalive`, `renderError(reason)`, optional `onReset`). Candybar's schedule stream route calls it with its own options, so its wire behaviour and its existing tests are untouched. An earlier attempt already landed this on holocene main as `0a11854cb821aaee2db34b367804ece7608cf68b`; this run re-verifies that code against this spec from a fresh checkout, fixes any gap it finds, and lands fixes on holocene main.

## Boundaries & Constraints

**Always:**
- All code changes are in `~/code/33GOD/holocene` (repo `holocene`), `apps/api` only, made in a temporary worktree under `holocene/.worktrees/` off `origin/main`, never in the live checkout. Holocene is production-first: its push to main is its deploy.
- Candybar's existing tests (`candybar-schedule.test.ts`, `candybar.test.ts`, `candybar-*.test.ts`) pass byte-for-byte unchanged against the helper; `withPings` stays importable from `./candybar.js` with a compatible signature and behaviour.
- Candybar options: `upstreamKeepaliveMs` 60 000 (180 s upstream body timeout), `pingFromKeepalive` false (its `: keepalive` comments pass through, `withPings` at its injectable `pingMs`, default 15 s, as today), `renderError` gives 502 `{ error: "<baseUrl>: <reason>" }` exactly as today, no server `onReset`.
- The helper sends its own headers only: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`; never an upstream header.
- Resume id: `Last-Event-ID` header first, then `?after`; forwarded upstream only if it matches `^[\w-]{1,64}$`.
- One upstream fetch per viewer through the caller's injected `fetchImpl`; 10 s connect timeout; one `AbortController` per viewer aborted on `reply.raw` `close` and in the app's `preClose`.
- `pnpm --filter @holocene/api typecheck` stays green; tests are hermetic (injected fetch, no live Candybar or hub).

**Never:**
- No change to Holocene's own steward task stream semantics, Candybar's read/write routes, the web app (`apps/web`, Story 14.2), Traefik (14.2) or the hub module `mobile-deploy-hub.ts` (Epic 15).
- No new npm dependency (undici arrives with the Epic 15 module).
- Never edit a Candybar test to make it pass; never pass upstream headers through; never insert a ping inside a half-received frame.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Pipe | upstream 200 with frames | frames byte-identical, relay headers only | none |
| Keepalive, hub mode | upstream `: keepalive\n\n`, `pingFromKeepalive: true` | browser gets `event: ping\ndata: {}\n\n` (no id) instead | none |
| Keepalive, Candybar mode | same, `pingFromKeepalive: false` | comment frame passes through unchanged | none |
| Stall | upstream quiet for `pingMs` between frames | id-less ping between frames only | none |
| Reset frame | upstream frame whose last `event:` field is `reset` | frame forwarded unchanged, then `onReset(frame)` called once | hook throw must not break the stream |
| Upstream silent | no upstream bytes for 3 × `upstreamKeepaliveMs` | browser response ends; upstream aborted | page reconnects (client concern) |
| Connect fails | fetch throws / exceeds 10 s | `renderError(reason)`; reason names the cause (`ECONNREFUSED`, `timed out after 10000ms`) | controller released |
| Upstream refuses | non-2xx or no body | `renderError("HTTP <status>: <first 120 chars>")`, body read before abort | controller released |
| Bad resume id | `after=x\r\nInjected: 1` | no `last-event-id` sent upstream | none |
| Viewer leaves / app closes | `reply.raw` close, or `app.close()` | that viewer's upstream signal aborted; others untouched until close | none |

</intent-contract>

## Code Map

Paths are relative to the holocene repo root.

- `apps/api/src/sse-relay.ts` (landed in 0a11854) -- `describeError`, `STREAM_PING_MS`, `PING_FRAME`, `withPings(source, intervalMs, frameOpts)` (frame-whole forwarding on `\r?\n\r?\n`, keepalive→ping translation, last-`event:` reset hook, upstream silence cut), `createSseRelay(app, options)` returning `relay(request, reply, upstreamUrl)`; types `RelayFetch`, `RelayOptions`, `RelayError`.
- `apps/api/src/candybar.ts:1-8` -- imports `createSseRelay`, `describeError`, `PING_FRAME`, `STREAM_PING_MS`; re-exports `withPings`. `describeError` is still used by `getJson` (one copy, in `sse-relay.ts`).
- `apps/api/src/candybar.ts:~1380-1393` -- the schedule stream route: `parseWindow` → 400, then `relay(request, reply, \`${baseUrl}/schedule/stream?${window}\`)`; Candybar options passed to `createSseRelay`.
- `apps/api/src/candybar.ts` steward task stream (just above the relay) -- uses `PING_FRAME`/`streamHeaders`; behaviour must be unchanged.
- `apps/api/src/event-stream.ts:19-22` -- `streamHeaders(reply)` sets `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`; reused by the helper.
- `apps/api/src/candybar-schedule.test.ts` -- the regression oracle (pipe + headers, Last-Event-ID/`after`/injection, 502 refused/unreachable, `withPings` frame integrity, abort on disconnect and on `app.close()`, refusal reason read before abort). Read-only.
- `apps/api/src/sse-relay.test.ts` (landed) -- hermetic helper tests in hub mode (15 000 keepalive, problem+json `MDH_HUB_DOWN`) and Candybar mode, including 45 s and 180 s deadlines with fake timers.
- `apps/api/package.json` `scripts.test` -- explicit file list; must include `src/sse-relay.test.ts`.
- Hub upstream keepalive bytes are `: keepalive\n\n` and its opening frame may be `event: reset` (`mobile-deploy-hub/tools/hub-api/stream.mjs`).

## Tasks & Acceptance

**Execution:**
- `holocene/apps/api/src/sse-relay.ts` -- verify against every Always/Never rule and matrix row; fix any gap found -- the single relay both modules use.
- `holocene/apps/api/src/candybar.ts` -- verify the schedule stream routes through `createSseRelay` with Candybar's options and that the moved code has exactly one copy -- Candybar is the first caller, wire unchanged.
- `holocene/apps/api/src/sse-relay.test.ts` -- verify each I/O matrix row has a hermetic test in the right mode; add any missing one -- pins the helper's contract for Epic 15.
- `holocene/apps/api/package.json` -- verify `src/sse-relay.test.ts` is in `scripts.test` -- otherwise CI never runs it.

**Acceptance Criteria:**
- Given the extraction on holocene main, when `pnpm --filter @holocene/api test` runs from a fresh checkout, then Candybar's current stream tests pass unchanged against the helper and the relay tests pass.
- Given `git diff 45a5709ee12863a12ec9b94dfe55ae0eb503325e origin/main -- apps/api/src/candybar*.test.ts` in holocene, when it runs, then it is empty.
- Given hub-mode options, when the helper answers, then it uses a 45 s body timeout, translates keepalives to pings, and a failed connect renders 502 `application/problem+json` with `code: "MDH_HUB_DOWN"` and the reason.
- Given Candybar's options, when its schedule stream is opened, then its body timeout is 180 s, keepalive comments pass through, and its error body is `{ error: "<baseUrl>: <reason>" }` as today.
- Given the change, when `pnpm --filter @holocene/api typecheck` runs, then it passes.

## Spec Change Log

## Review Triage Log

### 2026-12-09 — Review pass
- verdicts: 17 findings — high 0, medium 3, low 8, false 6, maybe-false 0
- findings:
  - `[medium]` `[defer]` (blind) Refusal-body read has no deadline. Real, but the inline relay at 45a5709 cleared its connect timer before `upstream.text()` too. Pre-existing; deferred to frontmatter `deferred`.
  - `[low]` `[reject]` (blind) Refusal body is buffered whole before slicing to 120 chars. Already true of the old relay; both upstreams are our own services with short error bodies, and a bounded reader adds a streaming path nobody will hit.
  - `[low]` `[reject]` (blind) `out.write()` backpressure ignored. Already true of the old `withPings`; Candybar and the hub send a few small frames a minute, so a slow viewer never builds a buffer that matters, and a pause/drain path adds complexity.
  - `[low]` `[reject]` (blind) `partial` grows without limit if no frame delimiter ever arrives. Already true; both upstreams delimit every frame, and a frame cap adds a branch and a failure mode.
  - `[low]` `[patch]` (blind) An async `onReset` that rejects escapes the try/catch as an unhandled rejection, breaking the matrix's "hook throw must not break the stream". Fixed in holocene 4d64396: the hook's result goes through `Promise.resolve(...).catch(() => {})`; a test with a rejecting async hook shows every frame delivered.
  - `[low]` `[reject]` (blind) CR-only line endings are not parsed. The old code did not parse them either; Candybar and the hub (`stream.mjs`) write `\n`. Handling CR adds parsing complexity for input neither upstream produces.
  - `[low]` `[reject]` (blind) The connect race does not settle on abort when a `fetchImpl` ignores its signal. Real fetch rejects on abort, and the 10 s race bounds even a non-conforming one; the old code had no bound at all.
  - `[medium]` `[defer]` (edge) Refusal-body read with an endless or stalled body. Same root cause as the first blind row; deferred in the same frontmatter item.
  - `[low]` `[reject]` (edge) CR-only line endings. Same as the blind row above; same reason.
  - `[low]` `[reject]` (edge) Backpressure. Same as the blind row above; same reason.
  - `[medium]` `[patch]` (verification-gap) No test showed the registered Candybar route emits pings at its default 15 s or an injected `pingMs`; a wrong wiring would pass while the page's 45 s watchdog reconnects. Fixed in holocene 4d64396: a fake-timer route test through `registerCandybarRoutes` shows no ping at 2/3 of the interval and one `PING_FRAME` at the interval, for the default and for `pingMs: 30`. No `candybar*.test.ts` touched.
  - `[false]` `[reject]` (intent) Reset semantics are exercised only as a server hook, not page refetch. AC 1 says the hub's reset contract is "wired by its page client" (Story 14.2/Epic 16); Candybar's refetch is client-side and `apps/web` is untouched here.
  - `[false]` `[reject]` (intent) The 45 s `SILENCE_MS` watchdog and browser reconnect are not exercised. `SILENCE_MS` lives in `apps/web/app/candybar/schedule-stream.ts`, which this story does not change; the move and reconnect are Story 14.2.
  - `[false]` `[reject]` (intent) The deployed Next/Cloudflare path is not exercised. That is Story 14.3's operator check, not a 14.1 criterion.
  - `[false]` `[reject]` (intent) The 180 s cut changes "unchanged" Candybar behaviour. AC 1 requires the body timeout of three keepalives (180 s); normal frames, comments, headers and errors are unchanged and its tests pass unmodified.
  - `[false]` `[reject]` (intent) The rolled-back attempt changed `sprint-status.yaml`. The reviewed diff touches only holocene `apps/api`; this run never wrote `sprint-status.yaml`.
  - `[false]` `[reject]` (intent) The patch does not show tests passed fresh. This run ran them fresh: focused 28/28, full `@holocene/api` 895 tests (893 pass, 2 skipped, 0 fail), typecheck exit 0.

## Design Notes

- **Body timeout lives in the helper, not in an undici `Agent`.** AD-65 wants `fetchImpl` typed as undici's fetch with a dispatcher `bodyTimeout`. Changing Candybar's `Fetch` alias now would break typechecking of Candybar's unchanged tests (fakes cast `as typeof fetch`). So the helper takes a structural `RelayFetch` that both the global `fetch` and `undici.fetch` satisfy, and enforces the body timeout itself: a timer refreshed on every upstream chunk that, after 3 × `upstreamKeepaliveMs` of silence, ends the browser response and aborts the upstream. Epic 15 brings undici.
- **`onReset` on the server is a side-effect hook.** Reset handling (Candybar: refetch; hub: the frame's `status` becomes the snapshot, then `/history` is refetched) is page-client behaviour wired in 14.2/Epic 16. The relay always forwards the `reset` frame unchanged and calls the hook once per whole reset frame, swallowing its errors. Candybar passes none.
- `renderError(reason)` returns `{ status, contentType?, body }`, so Candybar keeps `{ error: \`${baseUrl}: ${reason}\` }` and the hub module can return problem+json.

## Verification

**Commands:**
- `cd <holocene worktree>/apps/api && node --import tsx --test src/sse-relay.test.ts src/candybar-schedule.test.ts` -- expected: all pass
- `cd <holocene worktree> && pnpm --filter @holocene/api test` -- expected: 0 fail
- `cd <holocene worktree> && pnpm --filter @holocene/api typecheck` -- expected: exit 0
- `cd <holocene worktree> && git diff 45a5709ee12863a12ec9b94dfe55ae0eb503325e HEAD -- apps/api/src/candybar*.test.ts` -- expected: empty

## Auto Run Result

Status: done

**Summary.** Holocene's only SSE relay lives in one helper, `apps/api/src/sse-relay.ts` (`createSseRelay(app, options)` plus `withPings`, `describeError`, `PING_FRAME`, `STREAM_PING_MS`), and Candybar's `/api/modules/candybar/schedule/stream` is its first caller with its own options: 60 000 ms keepalive (180 s upstream body timeout), keepalive comments passed through, `withPings` at `pingMs`, 502 `{ error: "<baseUrl>: <reason>" }`. Hub-mode options (15 000 ms → 45 s, keepalive→ping, 502 problem+json `MDH_HUB_DOWN`) are pinned by the helper's tests for Epic 15. The extraction itself landed on holocene main as `0a11854cb821aaee2db34b367804ece7608cf68b` in the rolled-back attempt; this run re-verified it from a fresh worktree off `origin/main` against this spec, added the missing coverage and one fix, and pushed them to holocene main (`40b927f4b04884a0b207de75eaacf84c6c05366a`, `4d64396025889f6c69c89fa31218c7cabe2140a3`). Holocene's `Deploy Web/API` succeeded on both. The temporary worktree `holocene/.worktrees/relay-verify-14-1` and its branch were removed after landing. Nothing in this story needs an operator; the signed-in Candybar look is Story 14.3's check.

**Files changed (holocene, since 45a5709):**
- `apps/api/src/sse-relay.ts` (new): the shared relay — own headers, Last-Event-ID then validated `?after`, one upstream per viewer with a 10 s connect timeout and an AbortController aborted on close and `preClose`, `renderError`, whole-frame forwarding, optional keepalive→ping, `onReset` on the frame's last `event:` field (sync throws and async rejections swallowed), stream cut after 3 × keepalive of upstream silence.
- `apps/api/src/candybar.ts`: inline relay, `withPings` and `describeError` removed; `withPings` re-exported; the schedule stream calls `createSseRelay` with Candybar's options.
- `apps/api/src/sse-relay.test.ts` (new): 18 hermetic tests covering every I/O matrix row in hub and Candybar modes, the 45 s and 180 s deadlines, the 120-character refusal reason, a rejecting async reset hook, and route-level Candybar pings at default and injected intervals.
- `apps/api/package.json`: `src/sse-relay.test.ts` added to the `test` script.

**Mobile-deploy-hub files:** this spec and `epic-14-context.md` (compiled fresh this run).

**Review findings.** 17 findings: 3 medium, 8 low, 6 false.
- Patched (2): async `onReset` rejection now swallowed (low); route-level Candybar ping interval pinned (medium).
- Deferred (2 frontmatter items): the refusal-body read has no deadline (medium, pre-existing, blind + edge); Holocene CI on main red from the delohq-contracts dialect guard on `fleet.ts` (medium, pre-existing, found during verification).
- Rejected low (6 rows): whole-body buffering of a refusal, backpressure (×2), unbounded partial frame, CR-only line endings (×2), connect race with a signal-ignoring fetch — all already true of the old relay, unlikely with our own upstreams, and each fix adds complexity.
- Rejected false (6): browser reset/watchdog/reconnect and deployed-path expectations belong to 14.2/14.3; the 180 s cut is required by AC 1; this run never touched `sprint-status.yaml`; tests did run fresh.

**Follow-up review recommended:** false. Patched entries by verdict: high 0, medium 1, low 1.

**Verification (fresh this run, holocene at 4d64396):**
- `node --import tsx --test src/sse-relay.test.ts src/candybar-schedule.test.ts` (from `apps/api`): 28/28 pass.
- `pnpm --filter @holocene/api test`: 895 tests, 893 pass, 2 skipped, 0 fail.
- `pnpm --filter @holocene/api typecheck`: exit 0.
- `git diff 45a5709ee12863a12ec9b94dfe55ae0eb503325e HEAD -- apps/api/src/candybar*.test.ts`: empty.
- Matrix test audit: every row has a covering test that ran and passed.
- Holocene GitHub CI on 4d64396 is red only from the pre-existing dialect-guard failure (deferred); the `@holocene/api` files it shows as ✖ are cancelled by the turbo abort.

**Residual risks:**
- The body timeout is the helper's own timer, not an undici `Agent` `bodyTimeout`; moving Candybar's `Fetch` alias to undici's type waits for Epic 15 because it would break typechecking of Candybar's unchanged tests. The structural `RelayFetch` seam has not been typechecked against `undici.fetch` (undici is not yet a dependency).
- Candybar's live stream now runs through the helper in production; Story 14.3's in-browser check is the live confirmation.
- Story 14.3's "CI is green" needs the deferred dialect-guard fix first.
