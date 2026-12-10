---
title: 'Story 14.2: The shared client stream moves to app/hub'
type: 'refactor'
created: '2026-12-09'
status: 'done'
baseline_revision: '4db64db6ea461402faaa82b0bb25b344d4b90300' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: '4d64396025889f6c69c89fa31218c7cabe2140a3' # holocene origin/main before this story; the code lives in ~/code/33GOD/holocene
holocene_landed: 'bcac6d769407c47c559241d14c7d2ba8b1d3aec3' # holocene main after this story (80a27af move, b73bd73 and bcac6d7 tests)
platform_baseline: '6ea747fc12067e7b2b4b863b43a4ae97b41f10d3' # ~/code/33GOD main (owns 33god-platform/compose.yaml, the live holocene-web router)
platform_landed: '0173efadb6ba24c4df789519f4fede62e1eff528' # ~/code/33GOD main with the edge note
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-14-context.md'
warnings: ['oversized']
deferred:
  - summary: >-
      A Candybar reset heard while a snapshot read is in flight is dropped, so a snapshot generated before the reset becomes current and can miss changes made between it and the new stream's opening frame.
    evidence: |-
      live-sync.ts event(): with no caller onReset, a buffered reset clears the buffer and is itself dropped, on the reasoning that the read in flight is the refetch. But that read may have been answered before the upstream lost the cursor; changes between the snapshot's generation and the new connection's opening reset frame are then in neither. Candybar's moved sync did exactly this (schedule-sync.ts at holocene 4d64396, `if (name === "reset") pending.length = 0`) and its unchanged test "a reset buffered during a read clears the buffer" pins it, so the move carried it over. Rare (needs a cursor loss during a snapshot read) and self-heals on the next absolute row event; fix is to queue one more read (`again = true`) on a buffered reset without onReset. Reported by the edge-case layer.
    location: >-
      holocene apps/web/app/hub/live-sync.ts (createLiveSync, event(), the buffered reset branch)
    severity: low
---

<intent-contract>

## Intent

**Problem:** Holocene's snapshot-plus-stream page client (stream subscription with silence watchdog, backoff and `?after` resume, plus the snapshot/buffer sync) lives only inside `apps/web/app/candybar/` and is hard-wired to Candybar's URL, frame names and reset rule. The mobile-deploy-hub board (Epic 16) needs the same client with hub frames (`ready`, `status`, `event`, `reset`), event-id dedupe and its own reset handling; copying it would fork the client (AD-63).

**Approach:** Move the logic into two generic modules under `apps/web/app/hub/` — a stream subscriber and a snapshot/stream sync — parameterised by URL, frame names, model hooks, an optional caller `onReset` and an optional dedupe key. Candybar's `schedule-stream.ts` and `schedule-sync.ts` become thin bindings over them with today's behaviour, so its tests pass byte-for-byte unchanged. Belsky level: any Holocene page that rides a relayed SSE stream over a snapshot (Candybar first, the board next). Add the edge note to the live `holocene-web` router config.

## Boundaries & Constraints

**Always:**
- Code changes in `~/code/33GOD/holocene` `apps/web` only, made in a temporary worktree under `holocene/.worktrees/` off `origin/main`, then pushed to holocene main (its deploy). Remove the worktree after landing.
- `apps/web/app/candybar/*.test.ts` stay byte-for-byte unchanged (`git diff 4d64396 -- 'apps/web/app/candybar/*.test.ts'` empty) and pass; `subscribeSchedule`, `STREAM_EVENTS`, `StreamStatus`, `ScheduleStreamOptions`, `createScheduleSync`, `SyncDeps`, `SyncLoad`, `ScheduleSync` stay exported from their current Candybar paths with compatible types.
- Candybar's wire is unchanged: URL `/api/modules/candybar/schedule/stream?from=…&to=…[&after=<last id>]`, its event list, `SILENCE_MS` 45 000, backoff 1 s doubling to 30 s reset by a parsed frame, an unreadable frame skipped, late frames from a released source dropped, reset → refetch.
- The shared client never polls: snapshot once, then stream; a read is retried only after a failed read.
- Shared sync rules: frames heard while a snapshot loads are buffered and applied on top of it; `reset` clears the buffer; with no caller `onReset` a reset means refetch (and a buffered reset is dropped because a read is already on its way); with a caller `onReset`, the reset frame stays buffered and goes through `onReset(model, data)` once the snapshot lands, and through it directly when loaded; `onReset` returns `"ok"` or `"refetch"`. Frames whose caller `dedupeKey(name, data, id)` returns a key seen before are dropped (bounded memory, last 1 024 keys).
- Status frames are absolute state: the caller's applier replaces model state from each one; the shared tests prove this with a hub-shaped fixture (`ready`/`status`/`reset` carrying the whole document, `event` carrying `event_id`).
- `pnpm --filter @holocene/web typecheck` and `pnpm --filter @holocene/web test` green; new tests are listed in `apps/web/package.json` `scripts.test`; tests are hermetic (fake EventSource, injected fetch/timers).
- The edge note: a YAML comment beside the `holocene-web` router labels in `~/code/33GOD/33god-platform/compose.yaml` (the live config) and in `holocene/compose.yml` (the component copy), saying the router must never gain Traefik `compress` or `buffering` middleware because SSE streams must flush through the Cloudflare edge and its tunnel. Labels themselves unchanged.

**Never:**
- No change to `apps/api`, the relay (`sse-relay.ts`), Genesis/hooks/task-stream clients, the board page (Epic 16) or the hub module (Epic 15).
- Never edit a Candybar test; never add a poll; never add `compress`/`buffering` middleware; never restart or recreate the platform stack (a comment needs no restart).
- No new npm dependency.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Resume | source errors after frame id `b-9` | reconnect after 1 s with `after=b-9`; next failure 2 s; cap 30 s | status `reconnecting` with retry seconds |
| Silence | no frame or ping for 45 s | source released, reconnect | detail "went silent" |
| Stale source | old source emits after release | ignored | none |
| Buffer | `status` frame during snapshot read | applied on top of the snapshot when it lands | none |
| Absolute status | two `status` frames | model equals the second document, not a merge | none |
| Dedupe | `event` frame with same `event_id` twice (e.g. replay after reconnect) | applied once | none |
| Hub reset, loaded | `reset` with whole status | `onReset` sets status from frame, returns ok; no snapshot refetch | none |
| Hub reset, buffered | `reset` during read, earlier frames buffered | earlier frames dropped; reset applied via `onReset` after snapshot | none |
| Candybar reset | `reset` (no `onReset`) | refetch when loaded; dropped when buffered | none |
| Read fails | fetchSnapshot rejects | `onLoad` error, retry after `retryMs`; dispose cancels | none |

</intent-contract>

## Code Map

Paths are relative to the holocene repo root.

- `apps/web/app/candybar/schedule-stream.ts` -- today's whole stream client (`subscribeSchedule`, `STREAM_EVENTS`, `SILENCE_MS`, backoff, guarded listeners, `open`/`ping`/`error`). Becomes a binding: builds `{from,to}` query + Candybar path and calls the shared subscriber.
- `apps/web/app/candybar/schedule-sync.ts` -- today's whole sync (`createScheduleSync`, `read` with `loading/again/loaded`, `pending`, `refetch`, `event`, `dispose`). Becomes a binding: `fromSnapshot(payload, getModel().archived)` + `applyEvent` from `schedule-model.ts`, no `onReset`, no dedupe.
- `apps/web/app/candybar/schedule-model.ts:97` -- `applyEvent(m, name, data): "ok"|"refetch"|"ignored"`, mutates in place; `reset` already returns `"refetch"`. Read-only.
- `apps/web/app/candybar/schedule-view.tsx:211-240` -- the only production caller (`createScheduleSync`, `subscribeSchedule`, `onEvent: (name, data) => sync.event(name, data)`). May forward the frame id (`(name, data, id) => sync.event(name, data, id)`); otherwise unchanged.
- `apps/web/app/candybar/schedule-stream.test.ts`, `schedule-sync.test.ts` -- regression oracle. Read-only.
- `apps/web/app/hub/` -- shared Holocene shell code (`hub-app.tsx`, `navigation-model.ts`, …); new files go here: `live-stream.ts`, `live-sync.ts`, `live-stream.test.ts`, `live-sync.test.ts`.
- `apps/web/app/genesis/stream.ts` -- an older cursor-less copy of the same pattern; left alone (see Design Notes).
- `apps/web/package.json` `scripts.test` -- explicit glob list; `app/candybar/*.test.ts` covered by glob, `app/hub/*` files listed one by one — add the two new tests.
- `~/code/33GOD/33god-platform/compose.yaml:223-239` -- live `holocene-web` labels (middlewares `google-auth@file` only). `holocene/compose.yml:26-35` -- component copy; holocene `CLAUDE.md` says the platform file owns the live container.
- Hub wire reference: `mobile-deploy-hub/tools/hub-api/stream.mjs` header comment — `status` frame is the whole document, `event` frame carries `event_id` ("a client dedupes on it"), opening frame `ready` or `reset` carries the whole document.

## Tasks & Acceptance

**Execution:**
- `holocene/apps/web/app/hub/live-stream.ts` -- new generic `subscribeLiveStream({ url, events, onEvent(name, data, id), onStatus, createSource? })` with exported `SILENCE_MS`, `StreamStatus`; logic moved from `schedule-stream.ts` -- one stream client for every relayed stream.
- `holocene/apps/web/app/hub/live-sync.ts` -- new generic `createLiveSync<S, M>(deps)` with `fromSnapshot`, `apply`, optional `onReset`, optional `dedupeKey`; logic moved from `schedule-sync.ts` -- one snapshot/stream ordering.
- `holocene/apps/web/app/candybar/schedule-stream.ts`, `schedule-sync.ts` -- reduce to bindings over the shared modules, keeping exports -- Candybar uses the moved copy.
- `holocene/apps/web/app/candybar/schedule-view.tsx` -- forward the frame id to `sync.event` -- harmless for Candybar, matches the shared signature.
- `holocene/apps/web/app/hub/live-stream.test.ts`, `live-sync.test.ts` -- hermetic tests for every matrix row, including a hub-shaped fixture (absolute status, dedupe by `event_id`, `onReset` loaded and buffered) -- pins the contract Epic 16 consumes.
- `holocene/apps/web/package.json` -- add both tests to `scripts.test` -- otherwise CI never runs them.
- `~/code/33GOD/33god-platform/compose.yaml`, `holocene/compose.yml` -- add the edge note comment beside the `holocene-web` router labels; no label change -- the AC's edge rule.

**Acceptance Criteria:**
- Given the move on holocene main, when `pnpm --filter @holocene/web test` runs from a fresh checkout, then Candybar's unchanged tests and the new shared tests pass.
- Given `git diff 4d64396025889f6c69c89fa31218c7cabe2140a3 origin/main -- 'apps/web/app/candybar/*.test.ts'` in holocene, then it is empty.
- Given `apps/web/app/candybar/`, when searched for `new EventSource`, `SILENCE_MS =` or a `pending` buffer, then none remain outside the shared `app/hub/` modules (one copy).
- Given the shared client, when its source is searched for `setInterval` or a periodic fetch, then there is none (no poll).
- Given `pnpm --filter @holocene/web typecheck`, then it passes.
- Given the live platform compose, when the `holocene-web` labels are read, then its middlewares are `google-auth@file` only and the edge note comment sits beside them; the 33GOD commit touches only `33god-platform/compose.yaml`.

## Spec Change Log

## Review Triage Log

### 2026-12-09 — Review pass
- verdicts: 17 findings — high 0, medium 0, low 11, false 6, maybe-false 0
- findings:
  - `[low]` `[reject]` (blind) A status frame buffered during a read may predate the snapshot and roll it back. Real but transient: every hub change emits a status frame, so the frame for the snapshot's newer change arrives after and is applied last; Candybar's moved sync behaved the same. A cursor comparison between snapshot and stream adds a contract neither upstream exposes.
  - `[low]` `[reject]` (blind) Calling the public `read()` on a loaded model leaves frames unbuffered. No caller does: Candybar calls `read()` once at mount, the retry timer and the queued path run with `loaded` false, and `refetch()` is the API for a loaded model. Same API as the moved code.
  - `[false]` `[reject]` (blind) Dedupe keys survive a model replacement and can suppress an event the new snapshot lacks. An event applied on a loaded model arrived before any later read started, so that read's snapshot (generated after) already contains it; a key is recorded only when the frame is applied.
  - `[false]` `[reject]` (blind) A buffered hub reset discards preceding event frames. The hub's `onReset` contract (AD-63) is "the frame's status becomes the snapshot, then `/history` is refetched", and that history read carries those entries; Epic 16 wires it.
  - `[low]` `[reject]` (blind) A source that never opens stays `connecting` forever. The relay's 10 s connect timeout renders a 502 and Next's 30 s rewrite cut ends a stuck request, each of which fires EventSource `error`; the watchdog-on-open behaviour is Candybar's unchanged code.
  - `[low]` `[reject]` (blind) An unreadable frame still advances the resume cursor. Deliberate in the moved code ("the next absolute-state event repairs the row", pinned by Candybar's unchanged test); both upstreams write frames with `JSON.stringify`.
  - `[low]` `[reject]` (blind) Appending `after` by concatenation mishandles a URL with a fragment or its own `after`. No caller passes either (Candybar's binding builds `from`/`to` only; the client owns `after`); guarding it adds URL parsing for input nobody sends.
  - `[false]` `[reject]` (edge) Hub keepalive comments are invisible to EventSource, so an idle hub reconnects every 45 s. The relay (Story 14.1, `pingFromKeepalive: true` for the hub) forwards each `: keepalive` as an id-less `event: ping`, which the client listens for.
  - `[low]` `[reject]` (edge) Hang before open. Same claim as the blind row above; same reason.
  - `[low]` `[reject]` (edge) Invalid JSON event frame advances the cursor. Same claim as the blind row above; same reason.
  - `[low]` `[reject]` (edge) Buffered older status overwrites the snapshot. Same claim as the blind row above; same reason.
  - `[false]` `[reject]` (edge) Buffered reset drops event-log entries. Same claim as the blind row above; same refutation (`onReset` refetches `/history`).
  - `[false]` `[reject]` (edge) Dedupe suppresses a replay the replacement model lacks. Same claim as the blind row above; same refutation.
  - `[low]` `[defer]` (edge) A Candybar reset during an in-flight read is dropped, so an older snapshot becomes current. Real and pre-existing: Candybar's sync at 4d64396 did the same and its unchanged test pins it. Deferred to frontmatter `deferred`.
  - `[low]` `[patch]` (verification-gap) No test asserted the Candybar stream binding's route, `from`/`to` window or delivery of every `STREAM_EVENTS` name. Fixed in holocene bcac6d7: `app/hub/candybar-binding.test.ts` asserts the path, both window params, the exact event list and delivery of each name.
  - `[low]` `[patch]` (verification-gap) No test showed the sync binding carries the archived set across a snapshot read. Fixed in holocene bcac6d7: the same file archives a candybar through the stream, refetches a snapshot still listing it, and asserts its rows stay out; replacing `current.archived` with an empty set makes it fail (mutation-checked).
  - `[false]` `[reject]` (intent) The diff shows no spec-frontmatter change or Auto Run Result. Those are written at finalization in this spec, not in the holocene diff; the story has no human-only action, so `awaiting-operator` does not apply, and `sprint-status.yaml` was never touched.

## Design Notes

- **Why bindings, not re-export shims.** Candybar's tests build `createScheduleSync` without an applier and call `subscribeSchedule({from,to,…})`; those signatures carry Candybar specifics, so the Candybar files keep them as 10–20 line bindings and all logic lives once in `app/hub/`.
- **Buffered reset differs by caller on purpose.** Without `onReset`, reset = refetch, and a reset heard during a read is dropped because a read is already running (Candybar's tested behaviour). With `onReset`, the reset frame carries the whole status (hub `reset` is an opening frame), so it is the newest absolute state and is applied after the snapshot; the hub page's `onReset` also kicks its own `/history` refetch.
- **Dedupe is a caller key, not the SSE id.** Hub SSE ids are `<boot>-<seq>` and change across boots; the stable key is the payload's `event_id`. Candybar passes none, so its `ready` frame (which can repeat the last id on resume) is never dropped.
- **Genesis stays.** `genesis/stream.ts` has no cursor and no watchdog and its page also polls; moving it would change its behaviour, which this story's oracle does not cover. Noted for a follow-up, not done here.

## Verification

**Commands:**
- `cd <holocene worktree>/apps/web && node --require ./app/activity/test-css-loader.cjs --import tsx --test app/hub/live-stream.test.ts app/hub/live-sync.test.ts app/candybar/schedule-stream.test.ts app/candybar/schedule-sync.test.ts` -- expected: all pass
- `cd <holocene worktree> && pnpm --filter @holocene/web test` -- expected: 0 fail
- `cd <holocene worktree> && pnpm --filter @holocene/web typecheck` -- expected: exit 0
- `cd <holocene worktree> && git diff 4d64396025889f6c69c89fa31218c7cabe2140a3 HEAD -- 'apps/web/app/candybar/*.test.ts'` -- expected: empty
- `docker compose -f ~/code/33GOD/33god-platform/compose.yaml config --quiet` -- expected: exit 0 (comment did not break YAML)

## Auto Run Result

Status: done

**Summary.** Holocene's snapshot-plus-stream page client now lives once, under `apps/web/app/hub/`: `live-stream.ts` (`subscribeLiveStream`: one EventSource, `open`/`ping`/named frames, 45 s `SILENCE_MS` watchdog, backoff 1 s doubling to 30 s reset by a readable frame, `?after=<last id>` resume, late frames from a released source dropped, never a poll) and `live-sync.ts` (`createLiveSync`: frames buffered while a snapshot loads and applied on top of it, `reset` clears the buffer and goes through the caller's `onReset` or, by default, refetches; optional `dedupeKey` with the last 1 024 keys; the caller's `apply` owns absolute `status` state). Candybar's `schedule-stream.ts` and `schedule-sync.ts` are now bindings over them with today's URL, frame list and reset rule, and its tests pass byte-for-byte unchanged. Belsky level: any Holocene page that rides a relayed SSE stream over a snapshot; Candybar is the first caller and the mobile-deploy-hub board (Epic 16) the next, with its hub-shaped contract (whole-status `ready`/`status`/`reset`, `event_id` dedupe, `onReset` loaded and buffered) pinned by the shared tests. The edge note sits beside the live `holocene-web` router labels in `~/code/33GOD/33god-platform/compose.yaml` and in holocene's component `compose.yml`; the labels are unchanged (`google-auth@file` only, no `compress` or `buffering`). Landed on holocene main as `80a27afe0447978e34d69691d838a443844f71a5`, `b73bd73546e7956fc5a59b2ef669d7fa5e7ae69d` and `bcac6d769407c47c559241d14c7d2ba8b1d3aec3` (Deploy Web/API succeeded on all three; the public route answers 307 to Google sign-in), and on 33GOD main as `0173efadb6ba24c4df789519f4fede62e1eff528` (a comment, so no container restart). Temporary holocene worktrees were removed. Nothing in this story needs an operator; the signed-in Candybar look is Story 14.3's check.

**Files changed (holocene, since 4d64396):**
- `apps/web/app/hub/live-stream.ts` (new): the shared stream subscriber, moved from Candybar and parameterised by `url` and `events`; `onEvent` also receives the frame id.
- `apps/web/app/hub/live-sync.ts` (new): the shared snapshot/stream sync with `fromSnapshot`, `apply`, optional `onReset` and `dedupeKey`.
- `apps/web/app/candybar/schedule-stream.ts`: reduced to a binding (Candybar route, `from`/`to`, `STREAM_EVENTS`); exports kept.
- `apps/web/app/candybar/schedule-sync.ts`: reduced to a binding (`fromSnapshot(payload, current.archived)`, `applyEvent`, no `onReset`); exports kept.
- `apps/web/app/candybar/schedule-view.tsx`: forwards the frame id to `sync.event`.
- `apps/web/app/hub/live-stream.test.ts`, `live-sync.test.ts` (new): resume, silence, stale source, 30 s backoff cap, buffered status, absolute status, dedupe (buffered and on a resume), hub reset loaded and buffered, failed read retry and dispose.
- `apps/web/app/hub/candybar-binding.test.ts` (new, review): Candybar's route, window and full frame list; archived carry-over across a snapshot read.
- `apps/web/package.json`: the three new test files added to `scripts.test`.
- `compose.yml`: edge note beside the `holocene-web` middlewares label.

**Files changed (33GOD):** `33god-platform/compose.yaml`: the same edge note beside the live router's middlewares label.

**Mobile-deploy-hub files:** this spec and `epic-14-context.md` (taken verbatim from Story 14.1's run; planning artifacts unchanged since it was compiled).

**Review findings.** 17 findings: 11 low, 6 false.
- Patched (2 low): Candybar stream binding's URL/window/frame list and the sync binding's archived carry-over now have tests (holocene bcac6d7, mutation-checked).
- Deferred (1 low, pre-existing): a Candybar reset heard during an in-flight read is dropped, so an older snapshot can become current (frontmatter `deferred`).
- Rejected low (8 rows): buffered status may briefly predate the snapshot (×2, self-heals on the next status frame); public `read()` on a loaded model (no caller); a source that never opens (×2, the relay's 10 s connect cut and Next's 30 s rewrite cut fire `error`); an unreadable frame advances the cursor (×2, deliberate and pinned by Candybar's test); `after` concatenation with fragments (no caller).
- Rejected false (6): dedupe after replacement (×2) and buffered-reset event loss (×2) are refuted by ordering and the hub's `/history` refetch in `onReset`; hub keepalives arrive as `ping` through the 14.1 relay; the spec frontmatter and result are written at finalization.

**Follow-up review recommended:** false. Patched entries by verdict: high 0, medium 0, low 2.

**Verification (fresh worktree off holocene main at bcac6d7):**
- Focused: `node --require ./app/activity/test-css-loader.cjs --import tsx --test app/hub/live-stream.test.ts app/hub/live-sync.test.ts app/candybar/schedule-stream.test.ts app/candybar/schedule-sync.test.ts` — 14/14 pass; `app/hub/candybar-binding.test.ts` — 2/2 pass.
- `pnpm --filter @holocene/web test`: 190 tests, 190 pass, 0 fail.
- `pnpm --filter @holocene/web typecheck`: exit 0.
- `git diff 4d64396025889f6c69c89fa31218c7cabe2140a3 HEAD -- 'apps/web/app/candybar/*.test.ts'`: empty.
- `docker compose -f ~/code/33GOD/33god-platform/compose.yaml config --quiet`: exit 0.
- `apps/web/app/candybar/` has no `new EventSource`, `SILENCE_MS =` or pending buffer; the shared modules have no `setInterval` or periodic fetch.
- Matrix test audit: every row has a covering test that ran and passed (Candybar reset and pings through Candybar's unchanged tests, the rest through the shared tests).
- Holocene GitHub CI on 80a27af and b73bd73 is red only from the pre-existing dialect-guard failure on `apps/api/src/fleet.ts` (DW-32); the web tests pass there.

**Residual risks:**
- The board's real `onReset` (status from the frame, then `/history`) and `dedupeKey` are exercised only by a hub-shaped fixture until Epic 16 wires the page.
- Story 14.3's "CI is green" still needs the DW-32 dialect-guard fix.
- `apps/web/app/genesis/stream.ts` remains an older cursor-less copy of the pattern (no watchdog, page also polls); folding it in would change its behaviour and is left for a follow-up.
