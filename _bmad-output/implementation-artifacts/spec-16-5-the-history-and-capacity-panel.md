---
title: 'Story 16.5: The history and capacity panel'
type: 'feature'
created: '2026-12-10'
status: 'done'
baseline_revision: '765a37295d9f8fb3f57cb0a5d8258305ea06fef4' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: '926bb25c306778b7165e402c0f99501e939c530b' # holocene origin/main at story start; the code lives in ~/code/33GOD/holocene
holocene_landed: '8ea0a4ea9b47e6c5792e0ddc17f9c8ad7a7b7551' # holocene main, CI + Deploy Web/API green
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-16-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** The `/mobile-deploy-hub` page shows the live board but none of the hub's history: per-Resource utilisation, the wait history and the Capacity Estimate (FR-19, FR-27) are served by the hub and mirrored by the module (`capacity`, `utilisation`), yet the only way to answer UJ-4 ("is another phone worth buying?") is `hub-device capacity` in a shell.

**Approach:** In Holocene, add a collapsible "History and capacity" panel below the board that reads the module's `capacity` and `utilisation` (window 1/7/14/30 days, default 14) only when it opens, its window changes or Jarad presses Refresh, and renders the hub's figures as served. Belsky level: one windowed-read model (`createWindowReads`: triggers, abort, per-half degrade, `predates`) serves both halves, so any later windowed read (history) gets the same rules, and every capacity target (each Pool, each Resource, any new one) renders through one target view with no per-device code.

## Boundaries & Constraints

**Always:**
- Code in `~/code/33GOD/holocene`, worktree `holocene/.worktrees/mdh-16-5` (branch `mdh-16-5-history-capacity`, off `origin/main` 926bb25); land on holocene `main` (watch `ci.yml` and `deploy-web.yml` "Deploy Web/API"); remove the worktree after landing. This repo gets the spec plus one contract sentence.
- Reads: `GET /api/modules/mobile-deploy-hub/capacity?window=<d>` and `.../utilisation?window=<d>`, both together, issued only from the open click, the window change handler (while open) and the Refresh click; never from an effect, a timer, a stream frame or the 1 s tick. No `pool`/`resource` filter: the all-targets answer lists every Pool then every Resource. A new trigger aborts the previous pair (`AbortController`) and a late answer of an older generation is dropped. Closing aborts in flight; reopening reads again.
- Each half degrades alone: a module answer `{capacity: null, predates: ["route"]}` → "The hub predates the capacity estimate (no `/capacity` route)." while utilisation renders; the same for utilisation; a thrown read (`readModule`'s `code: detail`) shows in that half only; `source.down` (the module's cached copy) shows "Stale copy from <age> ago: <detail>" beside the figures.
- Capacity, per target in the hub's order: heading `<kind> <id>` with host, members and `c`; a headline; a figure table where each row carries its value(s), and in the same row the target's `low_data` (`low data` / `enough data`) and `pinned_share` (`pinned <pct>` or `pinned n/a`) — never hidden or collapsed. Figures: arrivals/week (and /hour), hold mean, measured wait mean and p95, utilisation, abandoned share, replayed wait mean / p95 / abandoned at `c` and `c+1` as `lo–hi` ranges (with `transient` noted), savings `lo–hi` h/week, fidelity, and the modelled `wq_ms_c` / `wq_ms_c_plus_1` only when `model` is non-null, `stable` is true, the value non-null and `low_data` false. An unstable model reads "Model: no steady state at c=<c> (offered <E> erlangs, needs ≥ <c_min>)" with no figure. Sample line: arrivals, holds, flexible, pinned, censored, each `excluded.*` count; window `from`–`to`; method `name`, `warmup_h`, `traces`, `scenarios`, and `notes` as visible text. Flags: every entry as a tag, known ones with a label, unknown ones as their raw text.
- Headline: `sample.flexible === 0` or flag `no-flexible-demand` → "No flexible demand: every arrival named one device, so another device saves no waiting."; else `low_data` → "Low data: replayed range only, no point estimate. Saves <lo–hi> h/week"; else "One more device saves <lo–hi> hours of waiting per week".
- Pinned line (UJ-4): "Pinned demand: <pinned> of <arrivals> arrivals (<pct>) named one device and cannot move to a new one."
- Wait history: inline SVG bar chart of `series` (bar = `wait_mean_ms`, tick = `wait_p95_ms`, `<title>` per bucket with start, arrivals, mean, p95, starved), captioned with the bucket size from `bucket_ms` ("buckets of 1 h" / "1 d" / else formatted). Then `starved[]` (claimant, lock/pool, `since`, `starving_at`, `ended_at` or "still waiting") and `pending[]` (repo, run, job, lock, `at`, `closed_at` or "open", blocking holds or `blocked_by`) lists with `<time>` elements.
- Utilisation: window `from`–`to`, then a table per Resource (name, kind, host, and held / idle while reserved / idle / away / unknown as percent of `span_ms` and as durations), slots listed under their Resource. Both halves show `partial: true` as "Partial: a peer's log may not cover the window" with `synced_through` per host.
- `pnpm --filter @holocene/web typecheck`, `pnpm --filter @holocene/web test`, `pnpm --filter @holocene/api test` green; tests hermetic (fake fetch, fixtures).

**Never:**
- No client-side estimate: never compute, interpolate or round a figure into a different claim (formatting units is fine); never show a modelled point the hub did not serve; no Erlang A.
- No read on a frame or tick, no poll, no `pool`/`resource` query; no module or hub behaviour change; no change to the board, hold or registry code beyond mounting the panel; no new npm dependency.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Open | panel closed, click "History and capacity" | reads `capacity?window=14` and `utilisation?window=14` once each | — |
| Window | open, select 7 | one more pair with `window=7`; earlier pair aborted | late window=14 answer ignored |
| Refresh | open, click Refresh | one more pair, same window | — |
| Frame / tick | open, stream frames + 1 s ticks | no read | — |
| Phone Pool 14 d | target pool `phone`, c 2, 212 holds, flags [] , model stable | headline saves `3.5–4.4` h/week; measured mean wait, replay c+1 range, modelled point, pinned line, method notes visible | — |
| Low data | `low_data: true`, `model: null`, flags `["low-data"]` | "Low data" headline, replay ranges, no modelled row; every row says "low data" | — |
| No flexible | resource `s26`, flexible 0, flags `["no-flexible-demand"]` | "No flexible demand" headline | — |
| Unstable | `model.stable: false`, replay `transient` | "no steady state" line, no figure; ranges marked transient | — |
| Unknown flag | flags `["low-data","new-flag"]` | tag text `new-flag` rendered | — |
| Older hub | capacity answer `{capacity:null, predates:["route"]}` | "predates the capacity estimate"; utilisation table renders | — |
| Half down | utilisation read 502 `MDH_HUB_DOWN` | utilisation shows `MDH_HUB_DOWN: …`; capacity renders | — |
| Stale | `source.down: true, ageSeconds: 90` | "Stale copy from 1m 30s ago" | — |

</intent-contract>

## Code Map

Paths relative to the holocene repo root unless absolute.

- `apps/api/src/mobile-deploy-hub.ts:21-24,72-90,96-97,103-117,276-298` -- read-only: `windowRange`, the `capacityTarget` / `utilResource` / `utilSlot` projections (the exact fields the page gets), `rangeQuery` (`window` ∈ 1/7/14/30), answer `{source, capacity|utilisation, predates}`; 404 `HUB_NO_ROUTE` → `{capacity: null, predates: ["route"]}` with `source.value: "live"`; 4xx → problem body; failure with cache → stale copy (`source.down`), else 502 problem.
- `apps/web/app/mobile-deploy-hub/board-read.ts:4-24` -- `readModule(url, signal, fetchImpl)`: returns the body or throws `code: detail`; reuse for both reads.
- `apps/web/app/mobile-deploy-hub/deploy-hub-app.tsx:106-126` -- mount `<CapacityPanel />` after the board/placeholder inside `<main>` (renders even while the board loads); it takes no `status`/`now` props.
- `apps/web/app/hub/ui.tsx:35` (`formatDuration` from `hub/inspector-model.ts:19`, seconds in) -- durations; `apps/web/app/activity/density-chart.tsx` -- inline SVG chart precedent (viewBox, `role="img"`, `aria-label`, `<title>`).
- `apps/web/app/mobile-deploy-hub/deploy-hub.css` -- add `.mdh-capacity*` rules using `--line`, `--ink`, `--ink-2`, `--sunken`; tags via existing `hub-tag` (`is-stuck`, `is-broken`, `is-cleared`).
- `apps/web/app/mobile-deploy-hub/fixtures.ts` -- add `capacityAnswer` (phone Pool stable model + s26 no-flexible + a low-data resource + unstable target + unknown flag), `utilisationAnswer`, `capacityPredates`.
- `apps/web/app/mobile-deploy-hub/deploy-hub-app.test.tsx:76-110` -- the first test pins the exact read list on mount (status, pools, identity): it must stay unchanged (panel closed reads nothing); the rig's `answer(url)` routes by URL.
- `/home/delorenj/code/mobile-deploy-hub/docs/hub-api-contract.md:393-556` -- Utilisation and Capacity field meanings; `:1031-1045` module section; `tools/hub-api/contract.test.mjs:699-738` its pins.

## Tasks & Acceptance

**Execution:**
- `holocene/apps/web/app/mobile-deploy-hub/capacity-model.ts` (new, pure) -- `WINDOWS = [1,7,14,30]`, `DEFAULT_WINDOW = 14`, `windowUrls(d)`; `parseCapacity(answer)` / `parseUtilisation(answer)` → `{state: "ok", source, value}` | `{state: "predates"}` (defensive: missing arrays read as empty, non-numbers as null); `headline(target)`, `figureRows(target)` (each row with `qualifiers`), `modelLine(target)`, `flagLabel(flag)`, `bucketLabel(ms)`, `pct`, `range`; `createWindowReads({read, onCapacity, onUtilisation})` → `{open(d), setWindow(d), refresh(), close()}` with generation + abort.
- `holocene/apps/web/app/mobile-deploy-hub/capacity-panel.tsx` (new) -- `CapacityPanel({fetchImpl?})`: toggle button (`aria-expanded`), window `<select>` (1/7/14/30), Refresh, per-half loading/error/predates/stale states, `CapacityTarget`, `WaitChart`, `StarvedList`, `PendingList`, `UtilisationTable`.
- `holocene/apps/web/app/mobile-deploy-hub/deploy-hub-app.tsx`, `deploy-hub.css` -- mount the panel; styles.
- `holocene/apps/web/app/mobile-deploy-hub/fixtures.ts` -- capacity/utilisation fixtures.
- `holocene/apps/web/app/mobile-deploy-hub/capacity-model.test.ts`, `capacity-panel.test.tsx`, `deploy-hub-app.test.tsx` -- every matrix row; the mounted page proves no read before open, one pair per open/window/refresh, none on frames or ticks, and the older-hub half-degrade.
- `/home/delorenj/code/mobile-deploy-hub/docs/hub-api-contract.md`, `tools/hub-api/contract.test.mjs` -- module sentence pinned: "The page reads `capacity` and `utilisation` only when its panel opens, its window (1, 7, 14 or 30 days) changes or the operator refreshes, never on a stream frame, and renders the hub's figures as served (AD-54, AD-61)."

**Acceptance Criteria:**
- Given the page source, when searched for `capacity`/`utilisation` reads, then they are issued only from the open, window-change and refresh handlers.
- Given the mounted page with the panel open, when stream frames arrive and the tick advances 5 s, then the fetch log gains no capacity or utilisation read.
- Given holocene main after this story, when `pnpm --filter @holocene/web test`, `typecheck` and `pnpm --filter @holocene/api test` run, then all pass and the new tests run; `ci.yml` and `deploy-web.yml` succeed on the landed commit.
- Given this repo, when `node --test tools/hub-api/contract.test.mjs` runs, then the new module pin passes.

## Spec Change Log

## Review Triage Log

### 2026-12-10 — iteration 0 (blind 10, edge 4, verification-gap 2, intent 6; 22 total)

| # | Finding | Severity | Decision |
|---|---------|----------|----------|
| B1/E1 | Zero arrivals read as "No flexible demand" wording that implies demand exists | low | patch: arrivals === 0 gets its own headline |
| B2/E2/I4 | `trim` rounded to 2 decimals, flattening small rates | medium | patch: 4 significant digits |
| B3/VG2 | Waits of 1 min or more dropped their seconds | low | patch: `duration()` ("1m 30s", "2h 05m", "3d 04h") |
| B4 | Utilisation durations printed as raw "10d" | low | patch: `duration()` |
| B5 | Cached predates answer loses its source | false | reject: the module deletes the cache on HUB_NO_ROUTE and never caches predates |
| B6/E4 | Stale age frozen, no answer time shown | low | patch: "the hub answered at <checked_at>" beside the window |
| B7 | Transient replay not called out in the headline | low | patch: transient suffix |
| B8 | Chart values only in SVG `<title>` | low | patch: `<details>` "Bucket values" table |
| B9 | Chart has no axis or scale | low | patch: figcaption with time range, top of scale, dot legend |
| B10 | Starved entries omit resource, lease, request | low | patch: all holder fields listed |
| E3 | ok response without its document rendered an empty window | low | patch: error state "the module's answer has no <key> document" |
| VG1 | `low_data`/`pinned_share` not asserted through the API projection | low | patch: api projection test asserts both |
| I1 | Hold variance missing (FR-19) | low | patch: Hold variance row in min² |
| I2 | Qualifiers only in table rows | low | patch: qualifiers beside headline, model line and chart caption |
| I3 | Pinned demand not attributed per member (S26) | low | patch: by-member line from each member's own target |
| I5 | Live surface not verified | false | reject: landing, CI and deploy run at finalize; the signed-in live check is Story 16.6 |
| I6 | Bookkeeping (landed sha, result) absent | false | reject: written at finalize |

Counts: high 0, medium 1, low 18, false 3. Every patch applied and re-verified (page suite 101/101). Follow-up review not recommended: no high finding, one medium patched with tests.

## Design Notes

- **Handlers, not effects.** Reads start from the three handlers, so a re-render (each frame, each 1 s tick) structurally cannot read; the panel holds no `status` or `now`.
- **Pinned to the S26.** The hub serves `pinned_share` per target, not per member; the phone Pool's pinned line answers UJ-4's "cannot move", and the `s26` Resource target (all pinned, `no-flexible-demand`) shows the S26's own waits beside it. The page never splits the share itself.
- **Qualifiers per row.** `low_data` and `pinned_share` are target-level values repeated in every figure row's qualifier cell, so no figure can be read, copied or screenshotted without them (SM-C3).
- Golden: `bucketLabel(3_600_000)` → `"1 h"`, `bucketLabel(86_400_000)` → `"1 d"`; `range({lo: 0.5, hi: 1.25}, "h")` → `"0.5–1.25 h"`; `headline({sample:{flexible:0}, flags:[], low_data:false})` → starts `"No flexible demand"`.

## Verification

**Commands:**
- `cd <holocene worktree>/apps/web && node --require ./app/activity/test-css-loader.cjs --import tsx --test app/mobile-deploy-hub/*.test.ts app/mobile-deploy-hub/*.test.tsx` -- expected: all pass
- `cd <holocene worktree> && pnpm --filter @holocene/web test && pnpm --filter @holocene/web typecheck && pnpm --filter @holocene/api test` -- expected: 0 fail, exit 0
- `node --test tools/hub-api/contract.test.mjs` (this repo) -- expected: pass
- `gh run watch <CI and Deploy Web/API runs> --exit-status` (holocene) -- expected: success

## Auto Run Result

status: done

**Summary.** Holocene's mobile-deploy-hub page now has a "History and capacity" panel. It reads the module's `capacity` and `utilisation` mirrors only when the panel opens, its window (1, 7, 14 or 30 days) changes or the operator presses Refresh, never on a stream frame or tick (AD-61). One windowed-read model (`createWindowReads`) serves both halves, and one target view renders every Pool and Resource the hub serves: the headline (including no-flexible-demand and zero-arrival wording), pinned share with a by-member line, flags (unknown flags shown as broken), the figure table with `low_data` and pinned share beside every figure, the modelled point only where valid (AD-54), the wait chart with an accessible values table, and the starved and pending lists. Each half degrades on its own (AD-62): older hubs show "predates", failures with a cache show "Stale copy from <age> ago".

**Files changed.**
- holocene `8ea0a4e` (on main, rebased on `926bb25`): `apps/web/app/mobile-deploy-hub/capacity-model.ts` (new), `capacity-panel.tsx` (new), `capacity-model.test.ts` (new), `capacity-panel.test.tsx` (new), `deploy-hub-app.tsx`, `deploy-hub-app.test.tsx`, `deploy-hub.css`, `fixtures.ts`, `apps/api/src/mobile-deploy-hub.test.ts`.
- this repo: `docs/hub-api-contract.md` (module reads capacity/utilisation only on open, window change or refresh), `tools/hub-api/contract.test.mjs` (pins that sentence), this spec.

**Review.** 22 findings: 18 low and 1 medium patched, 3 rejected as false (see the Review Triage Log). Follow-up review: not recommended.

**Verification.** Page suite 101/101; `pnpm --filter @holocene/web test` 291/291; web typecheck clean; `pnpm --filter @holocene/api test` 942 pass, 0 fail, 2 skipped; `node --test tools/hub-api/contract.test.mjs` 39/39. Holocene CI run 48510491118 and Deploy Web/API run 48510490799 succeeded on `8ea0a4e`; `https://holocene.delo.sh/mobile-deploy-hub` answers (307 to sign-in). All 12 I/O matrix rows are covered by passing tests.

**Residual risks.** No signed-in browser check of the live panel (Story 16.6 owns it). The figures shown depend on the installed hub release serving `capacity`/`utilisation`; an older hub shows "predates". Displayed figures round to 4 significant digits.
