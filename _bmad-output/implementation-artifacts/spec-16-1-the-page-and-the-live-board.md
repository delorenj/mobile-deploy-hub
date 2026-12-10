---
title: 'Story 16.1: The page and the live board'
type: 'feature'
created: '2026-12-10'
status: 'done'
baseline_revision: '80f1c505dd9f9b6c3f783d68e85d492b07038440' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: 'e79f2d7068d85ae093eea5ee030ad601d49f9d19' # holocene origin/main at story start; the code lives in ~/code/33GOD/holocene
holocene_landed: 'a801763aa0ed47f21212788368c9e1f72aaa4fcb' # holocene main after this story (d8cb603 page, c203982 readable + matrix tests, a66afcb review fixes, a801763 follow-up review fixes)
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-16-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** The hub's Control Surface has a server-side module (Epic 15) and a shared snapshot-plus-stream client (Epic 14) in Holocene, but no page: nobody can open `/mobile-deploy-hub` and see every Resource, Pool, Hold and Queue live. The only device page, `/mobile`, polls an older read-only module and is not the v1c board.

**Approach:** Add `apps/web/app/mobile-deploy-hub/` in Holocene: one `parseStatus` for the module snapshot and every `ready`/`status`/`reset` frame, a pure board model (rows per host, freshness, spoke-host view age, pools re-read rule), a binding over `createLiveSync` + `subscribeLiveStream`, and a page inside `HubShell` with Ledger tokens, wired into the System nav. Belsky level: the parser, board model and freshness rules serve every later Epic 16 panel (16.2–16.5) and every spoke host the hub embeds (any pushed host key, the Mac first), not just this board's first render.

## Boundaries & Constraints

**Always:**
- Code in `~/code/33GOD/holocene` only, in a temporary worktree under `holocene/.worktrees/` off `origin/main`; land on holocene `main` (the push is its deploy; watch `deploy-web.yml`); remove the worktree after landing. This repo gets only the spec and `epic-16-context.md`.
- The browser calls only `/api/modules/mobile-deploy-hub/{status,pools,stream}` (no `identity`, no writes in this story).
- One parser: `parseStatus(doc)` takes the hub status document (the snapshot's `status`, a frame's `status`) and is the only code that reads it. It requires an object with `format === 1`, `contract === 1`, a parseable `checked_at`, object `hosts`, object `registry` with numeric `rev` and array `resources`; everything else is read field by field, unknown fields ignored, missing lists treated as empty, an absent `signals` kept as `null` (older hub) and never as four empty lists.
- Live updates ride `subscribeLiveStream` + `createLiveSync` from `app/hub/` with events `ready`, `status`, `reset`, `event`; `status`/`ready` frames replace the status (absolute), `onReset` replaces it from the frame and returns `"ok"` (or `"refetch"` when it fails to parse), `event` frames dedupe by `event_id` and are otherwise ignored; never a poll (no `setInterval` that fetches). A 1 s `setInterval` that only advances `now` for ages is allowed (AD-57's render tick).
- `pools` is read on load and re-read whenever the current status's `registry.rev` differs from the rev the last pools read was asked for; a failed pools read is retried after 5 s (only after a failure).
- Every read shows its `source` (status read, pools read, and the stream as a source like Candybar's) through `SourceStrip` from `app/hub/ui.tsx`.
- Board state: `live` only while the stream is live and the status source is not `down`; `down` (status source `down`, no frame applied since) says the Hub API is unreachable and prints the time and age of the last good data (`checked_at`); `connecting`/`reconnecting` say the board is as of `checked_at`. The model exposes `writable` = state is `live`, for later stories; this page renders no write control.
- Spoke host (every `hosts`/`stale` key other than the first `hosts` key, the hub's own): view age from `stale.<host>.since`, else fresh; unreachable only while `stale.<host>.unreachable` is non-null; an old view on a reachable host reads "last change <age> ago" and never "down".
- `pnpm --filter @holocene/web typecheck` and `pnpm --filter @holocene/web test` green; new test files listed in `apps/web/package.json` `scripts.test`; tests hermetic (no live hub, no network).

**Never:**
- No change to `apps/api`, `app/hub/live-stream.ts`, `app/hub/live-sync.ts`, the `/mobile` page or its module; no new npm dependency.
- No signals strip (16.2), register/edit/retire (16.3), Hold actions or identity read (16.4), history/capacity panel (16.5). The board may keep `signals` on the parsed status but renders nothing from it.
- Never compute queue positions, ETAs or staleness the hub already serves; never label a spoke host "down".

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Live | snapshot `source.value: live`, stream live, linux view with a Lease on the S26, a waiter (position 1, ETA), a Reservation, S24 deploy target free, emulator pool, Mac fresh | every Resource and Pool listed per host with reachability; S26 shows holder, why, since, expected end; queue shows position, claimant, ETA; deploy targets marked; state `live`, `writable` true | none |
| Frame | `status` frame with a changed document | model equals the frame's document (not a merge); state becomes live even after a `down` snapshot | none |
| Rev change | status frame `registry.rev` 7 → 8 | `needsPoolsRead` true once; pools re-read | failed read retried after 5 s |
| Stale | stream `reconnecting` after a live board | board as of `checked_at`, state `reconnecting`, `writable` false | none |
| Hub down | snapshot `source: {value: stale, down: true, ageSeconds: 90, detail}` | state `down`; "Hub API unreachable" with last good time and age; `writable` false | none |
| No data | snapshot read answers problem+json `MDH_HUB_DOWN` (no cache) | unavailable message with `code` and `detail`; snapshot retried after 5 s | sync's failure retry |
| Mac asleep | `stale.mac: {since: 3 h ago, unreachable: null}` | Mac section "last change 3h ago"; no "down", no "unreachable" | none |
| Mac unreachable | `stale.mac.unreachable: {since, reason: timeout}` | Mac section reads unreachable with reason and since; still shows view age (or "no view" when `since` null) | none |
| Older hub | status with no `signals` | parses; `signals` null; board renders unchanged | none |
| Bad document | frame `status` missing `registry` | `parseStatus` fails; apply returns `"refetch"` | snapshot refetched |

</intent-contract>

## Code Map

Paths relative to the holocene repo root unless absolute.

- `apps/web/app/hub/live-sync.ts:18-33` -- `createLiveSync<S, M>(deps)`: `fetchSnapshot`, `getModel`/`setModel`, `fromSnapshot`, `apply` (mutates model, returns `"ok"|"refetch"|"ignored"`), optional `onReset`, `dedupeKey`, `onLoad`, `bump`, `retryMs`, `after`/`cancelAfter`; returns `{read, refetch, event, loaded, dispose}`. Read-only.
- `apps/web/app/hub/live-stream.ts:8-18` -- `subscribeLiveStream({url, events, onEvent(name, data, id), onStatus, createSource?})`, `StreamStatus` = `connecting|live|reconnecting`. Read-only.
- `apps/web/app/hub/candybar-binding.test.ts` -- model for a binding test (fake EventSource via `createSource`, asserts URL and event list).
- `apps/web/app/candybar/schedule-view.tsx:200-262` -- wiring template: `requestAnimationFrame` bump, `fetch(..., {cache: "no-store", signal})`, `SNAPSHOT_RETRY_MS = 5_000`, stream exposed as a source (`down` when reconnecting).
- `apps/web/app/candybar/candybar-app.tsx:516-546` -- page shell template: `.hub-root[data-theme]` → `<HubShell current=…><Brand/><div className="hub-header-end"><SourceStrip/><ThemeToggle/></div></HubShell>` → `.hub-body#hub-content[role=main]`.
- `apps/web/app/candybar/page.tsx` -- page entry template (imports `../hub/hub.css`, own css, `metadata`).
- `apps/web/app/hub/hub-app.tsx:66,126,139` -- `useTheme`, `Brand`, `ThemeToggle`. `apps/web/app/hub/ui.tsx:37-70` -- `sinceSeconds`, `formatDuration`, `Age`, `SourceStrip({sources})`. `apps/web/app/hub/types.ts:5` -- `Source` type.
- `apps/web/app/hub/hub.css:40-148,1591-1613` -- Ledger tokens (`--ground --surface --sunken --line --ink --ink-2 --ink-3 --pop --broken --stuck --working --cleared`, fonts) and `.hub-panel`, `.hub-tag.is-*`, `.hub-chip`, `.hub-error`, `.hub-placeholder`, `.hub-label`, `.hub-lede`, `.hub-statement`.
- `apps/web/app/hub/navigation-model.ts:24-31` -- System group items; `apps/web/app/hub/nav-icons.tsx:2-27` -- `PATHS` (local SVG paths, `IconName`); `apps/web/app/hub/navigation-model.test.ts:6` -- href list.
- `_bmad-output/planning-artifacts/ux-designs/ux-Holocene-2026-11-02/EXPERIENCE.md:16` -- "System contains Candybar, Settings, Mini, Hooks, Legacy." (already missing Mobile).
- `apps/web/app/activity/render.test.tsx:1-12` -- `renderToStaticMarkup` render-test pattern.
- `apps/web/package.json:10,12` -- `typecheck` (`tsc --noEmit`), `test` (explicit glob list).
- `apps/api/src/mobile-deploy-hub.ts:266-309` -- module reads: `{source: {name: "mobile-deploy-hub/<key>", value: live|stale, ageSeconds, maxSeconds: 60, down, detail?}, <key>: value, predates?}` (status: no `predates`, body verbatim); no cache + failure → problem+json `{code, reason, detail, status}` (`MDH_HUB_DOWN` 502, `MDH_CONTRACT`); `/pools` → `pools: {rev, source, pools: [{name, kind, members, gate}]}`; `/stream` relays hub SSE with pings. Read-only.
- Hub document shape (mobile-deploy-hub `docs/hub-api-contract.md:174-319`, builder `tools/hub-api/routes.mjs:231-282`, stale rule `tools/hub-api/remotes.mjs:94-113`, frames `tools/hub-api/stream.mjs:7-15`): `{format: 1, contract: 1, hosts: {<key>: HostView}, registry: {rev, source, resources: [{id, lock, name, kind, host, deploy_target, seeded, seed_missing, visibility, retired_at, …}]}, stale: {<host>: {since: ISO|null, unreachable: null|{since, reason}}}, signals?, checked_at}`. `HostView`: `phones[]` (`resource, deploy_target, reachability{state, checked_at, age_ms, stale}, name, model, held, holder, lease_id, why, expires_at, …`), `locks[]` (`resource, lock, kind lease|lock, stale, lease_id, holder, why, repo, run, started_at, expires_at, expected_end, reachability`), `waiters[]` (`resource, lock, position, holder, why, since, kind, claimant_kind, repo, run, job, eta{lo_ms, hi_ms, low_data}|null, pool?, positions?`), `reservations[]` (`resource, lock, run_key, repo, run, place, blocking, reserved_at, expires_at, stale`), `emulators[]` (`resource, lease_id, slot, profile, serial`), `inventory`. Frames: data `{type, seq, key, at, status}` for `ready|status|reset`, `{…, event_id, event}` for `event`; a pool request appears once in `waiters` with `pool` and per-lock `positions`.
- `apps/web/app/mobile/` -- the older polling `/mobile` page (HOLOC-25); left alone (see Design Notes).

## Tasks & Acceptance

**Execution:**
- `holocene/apps/web/app/mobile-deploy-hub/board-model.ts` -- types (`HubStatus`, `HostView` rows, `Pool`), `parseStatus(doc): {ok: true, status} | {ok: false, error}`, `BoardModel` (`status`, `source`, `checkedAt`), `fromSnapshot`, `applyFrame` (ready/status → replace + mark source live; event → ignored; bad → refetch), `resetFrame`, `eventKey`, `buildBoard(status, pools, now)` (host sections in `hosts` key order then stale/registry-only hosts; per Resource: kind, name, deploy target, retiring, reachability from the first view row naming it, Holds from `locks` + `reservations`, Queue from non-pool `waiters`; per Pool: members and pool `waiters`; rows naming no registered Resource listed under the host so nothing is hidden), `hostView(key, status, now)` (own/fresh/old/unreachable/no-view wording), `boardFreshness({model, stream, now})` → `{state, lastGoodAt, lastGoodAgeSeconds, writable, detail}`, `needsPoolsRead(statusRev, requestedRev)` -- the one parser and the testable board.
- `holocene/apps/web/app/mobile-deploy-hub/board-live.ts` -- `BOARD_STREAM_URL`, `BOARD_EVENTS`, `createBoardSync(deps)` binding over `createLiveSync` (fromSnapshot/apply/onReset/dedupeKey from the model) and `subscribeBoard(opts)` over `subscribeLiveStream` -- one place the page binds the shared client.
- `holocene/apps/web/app/mobile-deploy-hub/board-view.tsx` -- presentational `Board`, `HostSection`, `ResourceRow`, `PoolRow`, `Freshness` taking the built board and `now` as props (no fetch) -- renderable in a static test.
- `holocene/apps/web/app/mobile-deploy-hub/deploy-hub-app.tsx` -- client component: theme, `HubShell current="mobile-deploy-hub"`, `SourceStrip` (status, pools, stream), 1 s `now` tick, snapshot fetch of `/api/modules/mobile-deploy-hub/status` (problem+json → Error with `code: detail`), sync + stream wiring with rAF bump, pools read/re-read/5 s failure retry, renders `Board` or loading/unavailable placeholder.
- `holocene/apps/web/app/mobile-deploy-hub/page.tsx`, `deploy-hub.css` -- entry with `metadata` ("Holocene · Deploy hub"); `mdh-` classes on Ledger tokens only.
- `holocene/apps/web/app/mobile-deploy-hub/fixtures.ts` -- status documents and snapshot answers for live, stale, hub down, Mac asleep, Mac unreachable, older hub (no `signals`), pool request.
- `holocene/apps/web/app/mobile-deploy-hub/board-model.test.ts`, `board-live.test.ts`, `board-view.test.tsx` -- every matrix row; binding URL/events, `onReset`, `event_id` dedupe; static render asserts the Mac wording, "deploy target" marks and the hub-down text.
- `holocene/apps/web/app/hub/navigation-model.ts`, `nav-icons.tsx`, `navigation-model.test.ts` -- System item `{id: "mobile-deploy-hub", label: "Deploy hub", href: "/mobile-deploy-hub", icon: "deploy"}` after Mobile, a new `deploy` icon path, `/mobile-deploy-hub` in the href list.
- `holocene/_bmad-output/planning-artifacts/ux-designs/ux-Holocene-2026-11-02/EXPERIENCE.md` -- "System contains Mobile, Deploy hub, Candybar, Settings, Mini, Hooks, Legacy."
- `holocene/apps/web/package.json` -- add `"app/mobile-deploy-hub/*.test.ts" "app/mobile-deploy-hub/*.test.tsx"` to `scripts.test`.

**Acceptance Criteria:**
- Given holocene main after this story, when `/mobile-deploy-hub` is built, then it is in the System nav group with an icon, renders inside `HubShell` with `hub.css`, and the nav test's href list and EXPERIENCE.md list it.
- Given `apps/web/app/mobile-deploy-hub/`, when searched for reads of the status document, then only `parseStatus` reads it, and the snapshot path and every `ready`/`status`/`reset` frame go through it.
- Given the page source, when searched for a fetch on a timer or `setInterval` other than the `now` tick, then there is none.
- Given `pnpm --filter @holocene/web test` and `typecheck` from a fresh checkout of holocene main, then both pass and the new tests run.
- Given the push to holocene main, when `deploy-web.yml` runs, then it succeeds and `https://holocene.delo.sh/mobile-deploy-hub` answers (signed-out: the sign-in redirect, as other pages).

## Spec Change Log

## Review Triage Log

### 2026-12-10 — Review pass

Reviewed diff: holocene `e79f2d7..c203982` (four layers: blind hunter 9, edge-case hunter 3, verification gap 3, intent alignment 4; duplicates grouped). Verdicts: 10 patch (2 medium, 8 low), 2 reject, 3 false positive (intent), 0 defer. Fixes landed as holocene `a66afcb`.

| Finding | Severity | Verdict | Route / fix | Evidence |
|---|---|---|---|---|
| B6/E2 a pool request whose pool the pools read does not name is hidden | medium | real | patch: `unknownPools(view, pools)` adds a row for every `waiter.pool` not in pools; `buildBoard` lists them | board-model.test "a gate pool sits with its gate's host and an unnamed pool request is never hidden" |
| V1 the page's wiring (snapshot, stream, pools re-read) is untested | medium | real | patch: wiring moved into DOM-free `startBoard(deps)` in board-live.ts; the page only renders from it; test drives it with fake fetch + EventSource | board-live.test "the page's board reads the status snapshot, applies stream frames and re-reads pools on a new rev"; removing `pools.want` or `onEvent` makes it fail |
| B1/E1/V3 a cached pools answer served while the hub is away (200, `source.down`) is never read again | low | real | patch: pools reader schedules the 5 s retry on `source.down` too | board-read.test "a cached pools answer served while the hub is away is shown and read again after 5 s" |
| B4 a reading can look current long after it was taken | low | real | patch: reachability shows "checked <age> ago" from `reachability.checked_at` | board-view.test live render |
| B5 an expired Hold reads as active | low | real | patch: holds past `expires_at` show " · expired" (" · stale" when the hub marks it) | board-view.test live render |
| B7 a gate pool is placed under the wrong host | low | real | patch: pool placement also matches `pool.gate` against a host's Resource lock | board-model.test gate pool |
| B8 a Reservation's place is not shown | low | real | patch: holds show "· place N" | board-view.test live render |
| B9 a claimant's run and job are not shown | low | real | patch: `claimant(r)` prints holder · "repo run N" · "job J" (fallback "unknown claimant") for Queue and Holds | board-view.test live render |
| E3 a stale queue ticket reads as active | low | real | patch: " · stale ticket" | board-view.test live render |
| V2 the stream URL test compares the constant with itself | low | real | patch: literal `/api/modules/mobile-deploy-hub/stream` assertion | board-live.test |
| I3 board content is asserted on the model, not the render | low | real | patch: live render test asserts claimants, places, stale/expired marks and ages | board-view.test |
| B2 a failed refetch after a malformed frame leaves the board live | low | reject | needs a malformed hub frame and a failing read together; the shared `createLiveSync` owns refetch state and a page-local override would fork it | — |
| B3 the stream cannot recover a failing initial snapshot | low | reject | both reads hit the same hub through the same module; `createLiveSync` buffers frames until the snapshot loads by design (AD-57) and retries the snapshot after 5 s | — |
| I1 Holds and reachability per Pool | — | false positive | the contract has no per-Pool Hold; `emulator-pool` is a registry Resource with its own row; members' Holds and reachability sit on their Resource rows | docs/hub-api-contract.md |
| I2 the 2 s update budget is not measured | — | false positive | frames apply on receipt and render on the next animation frame; the public-path latency check is Story 16.6's ship check | spec Design Notes |
| I4 bookkeeping (spec, Auto Run Result) missing from the diff | — | false positive | the spec and Auto Run Result live in mobile-deploy-hub and are written at finalization; the story has no human-only AC | this file |

### 2026-12-10 — Review pass

Follow-up pass. Reviewed diff: holocene `e79f2d7..a66afcb` (blind hunter 9, edge-case hunter 5, verification gap 1, intent alignment 5). Fixes landed as holocene `a801763`.

- verdicts: 20 findings — high 0, medium 3, low 10, false 7, maybe-false 0
- findings:
  - `[low]` `[reject]` blind: a failing status snapshot keeps a healthy stream from populating the board — carried: same claim as B3; `createLiveSync` still buffers frames until a snapshot lands and retries it after 5 s (AD-57)
  - `[low]` `[reject]` blind: a failed refetch after a malformed frame leaves the old board labeled live — carried: same claim as B2; refetch state is owned by the shared `createLiveSync`
  - `[false]` `[reject]` blind: a frame delivered synchronously during `subscribeBoard` is dropped when `read()` clears its buffer — a real EventSource never dispatches during construction, and `sync.read()` clears the buffer synchronously right after subscribing, before any event loop turn
  - `[low]` `[reject]` blind: Resources of a host that has never pushed a view render "No holds" / "Queue empty" — the host header already reads "No view yet"; only reachable before a spoke's first push; the fix adds a no-view branch to every row
  - `[low]` `[patch]` blind: several emulator-slot Holds on one Resource cannot be told apart — board-view.tsx: a Hold on a lock other than its Resource's own reads "lease on <lock>"; board-view.test "each Hold on a pooled Resource names the slot lock it holds"
  - `[false]` `[reject]` blind: a reachability reading looks current forever on a quiet board — each row prints "checked <age> ago" from `reachability.checked_at`, which advances with the 1 s tick (a66afcb, B4)
  - `[low]` `[reject]` blind: a pools answer from a hub that predates `/pools` (`pools: null`, `predates: ["route"]`) shows as an empty pool list — only an older hub than every installed release; pool requests still show via `unknownPools`; surfacing `predates` adds a new display branch
  - `[low]` `[reject]` blind: after a failed pools re-read the previous pool rows show without a "last known" mark — the pools source in the strip turns down; needs a pools failure while the same hub answers status; the fix adds per-row state
  - `[low]` `[patch]` blind: a failed first status read leaves the status source at "loading" — deploy-hub-app.tsx: with no data and a failed load, the strip's status source is down with the read's error; deploy-hub-app.test "a failed first read …" (mutation-checked)
  - `[low]` `[reject]` edge: an unregistered row whose resource id differs from its lock splits into two synthetic rows — needs a resource id the registry no longer lists plus lock-only rows on the same lock; the fix reworks synthetic-row identity
  - `[false]` `[reject]` edge: a quiet spoke can read "current" while other changes keep `checked_at` recent — the hub adds `stale.<host>` once the pushed view is over 60 s old at `checked_at` (remotes.mjs stale rule), so a recent `checked_at` without the key means a recent view
  - `[low]` `[reject]` edge: a failed refetch after an invalid frame leaves the board live — carried: same claim as B2
  - `[low]` `[reject]` edge: a predates pools answer reads as a live empty list — same root and reason as the blind pools-predates row
  - `[false]` `[reject]` edge: a malformed host view is shown as empty holds and queues — the intent requires field-by-field reading with missing lists treated as empty
  - `[medium]` `[patch]` verification gap: no test mounts the page, so a frame could reach `startBoard` without reaching the markup — new deploy-hub-app.test.tsx mounts `DeployHubApp` with fake fetch/EventSource/rAF; a same-rev frame must change the rendered board (fails when the render request stops updating state), a new rev re-reads pools, unmount closes the stream
  - `[medium]` `[patch]` intent: the Frame and Rev-change rows are exercised on the binding, not the opened page — same root as the verification-gap row; covered by the mounted test
  - `[medium]` `[patch]` intent: the No-data row is exercised in separate seams, not through the page — same root; the mounted test drives a 502 `MDH_HUB_DOWN` through the page (placeholder text and down status source); the 5 s retry stays covered by board-live.test
  - `[false]` `[reject]` intent: spoke age without a `stale` entry is approximated from `checked_at` rather than "fresh" — the wording is "last change about <age> ago", never "down", and is true (the view was received within 60 s of `checked_at`); recorded in Design Notes; changing it would only edit this spec
  - `[false]` `[reject]` intent: a frame replaces the status source with a live one — the matrix's Frame row requires the board to turn live after a `down` snapshot, which is this
  - `[false]` `[reject]` intent: worktree, landing and deploy are not evidenced in the diff — verified outside it: holocene main a801763, deploy-web runs succeeded (48492569991 for a801763), follow-up worktree removed

## Design Notes

- **Spoke host age when `stale.<host>` is absent.** The hub omits the key while the pushed view is ≤ 60 s old at `checked_at`, and time alone sends no frame, so a quiet page could say "fresh" for hours. The model shows "current" while `now − checked_at ≤ 60 s`, otherwise "last change about <age of checked_at> ago" (the view was received within 60 s before `checked_at`). With a `stale` entry it is "last change <age of since> ago"; `since: null` reads "no view yet".
- **Hub down vs stream lost.** The module's cached answer is the only `down` signal the page can read (EventSource cannot read the relay's 502 body), so `down` comes from the status read and `reconnecting` from the stream; both print `checked_at` as the board's time and set `writable` false. A frame applied after a `down` snapshot marks the source live.
- **`onReset` and history.** AD-63's hub `onReset` also refetches `/history`; this page has no history view yet, so the binding takes an optional `onHistoryReset` callback that 16.5 wires. Nothing reads `/history` here.
- **`/mobile` stays.** It is HOLOC-25's polling read-only page on another module; retiring it is not in this story's ACs and the nav test pins its href.
- Golden `hostView` outputs: `{kind: "own"}`; `{kind: "fresh"}`; `{kind: "old", sinceAgeS: 10800}` → "last change 3h ago"; `{kind: "unreachable", reason: "timeout", markAgeS, viewAgeS|null}`.

## Verification

**Commands:**
- `cd <holocene worktree>/apps/web && node --require ./app/activity/test-css-loader.cjs --import tsx --test app/mobile-deploy-hub/*.test.ts app/mobile-deploy-hub/*.test.tsx app/hub/navigation-model.test.ts` -- expected: all pass
- `cd <holocene worktree> && pnpm --filter @holocene/web test` -- expected: 0 fail
- `cd <holocene worktree> && pnpm --filter @holocene/web typecheck` -- expected: exit 0
- `gh run watch <deploy-web run> --exit-status` (holocene) -- expected: success
- `curl -sI https://holocene.delo.sh/mobile-deploy-hub` -- expected: the same sign-in redirect `/candybar` gets

## Auto Run Result

**Status:** done

**Summary:** Holocene has a `/mobile-deploy-hub` page in the System nav ("Deploy hub") that shows every Resource, Pool, Hold and Queue per host, live from the module's status snapshot plus its SSE stream. One `parseStatus` reads every hub status document (snapshot and `ready`/`status`/`reset` frames); a pure board model holds the freshness rules (live / reconnecting / hub down with last-good time) and the spoke-host view-age rule ("last change <age> ago", never "down" for a reachable Mac). Pools are re-read when `registry.rev` changes and retried after 5 s on failure or a cached answer. Belsky level: the parser, board model, `startBoard` controller and freshness rules are what 16.2–16.5 build on, and every spoke host key the hub embeds gets the same wording (the Mac first). This follow-up pass added a mounted-page test and two small display fixes.

**Files changed (holocene, main `e79f2d7..a801763`; commits d8cb603, c203982, a66afcb, a801763):**
- `apps/web/app/mobile-deploy-hub/{page.tsx, deploy-hub-app.tsx, board-model.ts, board-live.ts, board-read.ts, board-view.tsx, deploy-hub.css, fixtures.ts}` (new) -- the page, parser/model, live binding, reads and view
- `apps/web/app/mobile-deploy-hub/{board-model,board-live,board-read}.test.ts`, `board-view.test.tsx`, `deploy-hub-app.test.tsx` (new) -- matrix rows, binding, reads, static render, mounted page
- `apps/web/app/hub/{navigation-model.ts, nav-icons.tsx, navigation-model.test.ts}`, `apps/web/package.json`, `_bmad-output/planning-artifacts/ux-designs/ux-Holocene-2026-11-02/EXPERIENCE.md` -- nav entry, icon, test list, UX list
- Follow-up (a801763): `deploy-hub-app.tsx` (a failed first read shows the status source down), `board-view.tsx` (Holds on a slot lock read "on <lock>"), `deploy-hub-app.test.tsx` (new), `board-view.test.tsx` (slot test)

**Files changed (mobile-deploy-hub, story branch):** this spec, `_bmad-output/implementation-artifacts/epic-16-context.md`.

**Review (follow-up pass):** 20 findings (blind 9, edge 5, verification gap 1, intent 5). Patched 2 entries: medium 1 (no mounted-page test; grouped with two intent rows), low 2 (failed first read left the status source at loading; emulator-slot Holds indistinguishable). Rejected: 3 carried (B2 twice, B3), 6 low not worth their added branches (no-view host rows, pools predates ×2, retained pools after a failed re-read, unregistered id≠lock), 7 false (sync dispatch during subscribe, reachability age, quiet spoke, malformed host view, spoke-age approximation, frame source, landing evidence). Deferred 0. First pass (see earlier log): 11 patched, 2 rejected, 3 false positive.

**Follow-up review recommended:** no. Follow-up pass patched no high (medium 1, low 2), so the work has converged. The previous pass's named risk (the React mount untested) is now covered by deploy-hub-app.test.tsx.

**Verification:**
- focused (`app/mobile-deploy-hub/*` + navigation-model): 25/25 pass
- `pnpm --filter @holocene/web test`: 213/213 pass; `pnpm --filter @holocene/web typecheck`: exit 0 (a fresh worktree needs `pnpm --filter @holocene/org-model build` first; its dist is not committed)
- mutation checks: making the page's render request a no-op fails the mounted Frame test; passing `model.source` instead of the failed-read source fails the No-data test
- deploy-web.yml run 48492569991 (a801763): success
- `https://holocene.delo.sh/mobile-deploy-hub`: 307 to sign-in, same as `/candybar`

**Residual risks:**
- No authenticated browser check of the live board against the real hub yet (Story 16.6's ship check).
- The older polling `/mobile` page remains (HOLOC-25); retiring it is out of scope.
- History refetch on `reset` is a hook (`onHistoryReset`) that 16.5 wires.
- When `stale.<host>` is absent, the spoke view age is approximated from `checked_at` ("last change about <age> ago").
- A pools answer from a hub that predates `/pools` reads as an empty pool list (rejected low; every installed hub serves `/pools`).
