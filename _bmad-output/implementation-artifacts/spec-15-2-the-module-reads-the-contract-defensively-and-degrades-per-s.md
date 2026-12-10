---
title: 'Story 15.2: The module reads the contract defensively and degrades per source'
type: 'feature'
created: '2026-12-09'
status: 'done'
baseline_revision: '894b581c364a40ff211967e0d2cc1abefb50e183' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: 'e1c8a753710ffaf62943b50d9d0d684567767364' # holocene main after Story 15.1; the module code lives in ~/code/33GOD/holocene
holocene_landed: 'aaae5b3589d1efd9b532d07e460cbc0a5a15a022' # holocene main carrying this story's module: 43c4287, f85674d, fc268cb (attempt 1); 3561938 (matrix-audit tests) and aaae5b3 (review patch) on attempt 2
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-15-context.md'
  - '{project-root}/docs/hub-api-contract.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Story 15.1's reads pass every hub body through unprojected and have no memory: a hub field rename or addition reaches the page raw, a down hub blanks every panel instead of showing the last good data, an older hub without `/capacity` surfaces as an error, and nothing stops a write against a hub whose contract the module cannot read (AD-62, FR-24, NFR-8). On the hub side, the contract document still calls the module a "non-binding proposal", so nothing tells a hub developer which hub behaviours the module's degrade rules depend on.

**Approach:** Holocene half: extend the one generic read handler in holocene `apps/api/src/mobile-deploy-hub.ts` with a per-shape allowlist projection (Candybar `isRecord`/`str`/`num`/`stamp` pattern), a bounded last-good cache keyed per read and its client inputs, the full Candybar `source` shape, a `predates` list for missing routes and fields, and a `writeGate()` the registration returns for Story 15.3's writes. Hub half: replace the stale "For the v1c module (non-binding)" section of `docs/hub-api-contract.md` with "The Holocene module", naming the routes it mirrors and the hub behaviours its degrade rules read, pinned by `contract.test.mjs`. Belsky level (`belsky-doctrine`): every mirrored read, not just status or capacity, gets the same projection, last good, source state and predates rule from one handler; and every hub reader, not just this module, finds the hub's obligations in the contract.

## Boundaries & Constraints

**Always:**
- Module code lives in `~/code/33GOD/holocene` on main (holocene commits `43c4287`, `f85674d`, `fc268cb`, already on `origin/main`). Re-verify it against this spec; any fix goes in a temporary worktree under `holocene/.worktrees/` off `origin/main`, pushed to holocene main, worktree and branch removed after landing.
- **Contract.** `/health` and `/status` require `contract === 1`; any other number answers 502 `MDH_CONTRACT` reason `unsupported-contract` with `detail` `hub serves contract <n>; this module reads contract 1`, is never served from last good, and deletes that read's last good. A `/health` without a numeric `contract` is `bad-document`.
- **writeGate.** `registerMobileDeployHubRoutes` returns `{ writeGate }`, `writeGate(): Promise<Problem | undefined>`: a fresh `/health` read (read timeout, never the cache) answering `MDH_HUB_DOWN` 502 when the hub cannot be read, `MDH_CONTRACT` 502 (`unsupported-contract` or `bad-document`) when its contract is not 1, else `undefined`.
- **Projection.** Every read except `status` serves an allowlist projection of the contract's field list for its shape (Health, Discovery, ResourceList, PoolList, Capacity, Utilisation, History, Lease): listed fields typed per the contract (`str`, `num`, `bool`, `stamp`, or `null` where allowed), unknown keys dropped, a row missing its required key (`id`/`name`/`slot`/`target.kind`+`target.id`) dropped, a `.*` open object (`identity`, `capabilities`, `env`, `synced_through`) kept with only string/finite-number/boolean/null values. A wrong-typed listed field becomes `null` (nullable) or is omitted. History `events[].event` passes verbatim as an object (the stream's `event` frames carry it verbatim; one page parser reads both).
- **Required containers.** A 2xx body whose container is missing or wrong-typed is `bad-document`: `health.contract` number, `discovery.devices`, `resources.resources`, `pools.pools`, `capacity.targets`, `utilisation.resources`, `history.events` arrays, `lease.lease_id` string; `status` keeps 15.1's checks.
- **Absent stays absent.** `reachability.since`: key absent → omitted; `null` → `null`; a time → the time.
- **Answer shape.** A served read is 200 `{source, <key>, predates}` (`status`: `{source, status}` only, verbatim, AD-61). `source` is `{name: "mobile-deploy-hub/<key>", value, ageSeconds, maxSeconds: 60, down, detail?}`.
- **predates.** From the closed set `route`, `reachability.since`: `route` when the hub answers 404 `HUB_NO_ROUTE` (then 200, payload `null`, `value: "live"`, `down: false`, `detail: "hub predates /<upstream path>"`, that key's last good deleted); `reachability.since` when any `resources[].reachability` lacks the `since` key; `[]` otherwise.
- **Last good.** Each successful projection is stored with its time, keyed by the upstream path plus its validated client inputs (capacity `window`/`pool`/`resource`; utilisation `window`; history's forwarded keys; the lease id in the path), one Map capped at 100 entries (oldest evicted). A failed read — fetch throws or times out, non-JSON or non-object body, hub 5xx, `bad-document` — answers 200 with the last good payload and `source {value: "stale", ageSeconds: round((now − at)/1000), down: true, detail: <cause>}`. Without last good: 502 `MDH_HUB_DOWN`, the hub 5xx problem unchanged, or 502 `MDH_CONTRACT` `bad-document`. A hub 4xx (other than `HUB_NO_ROUTE`) passes through unchanged and deletes that key's last good.
- **Mac.** A status document whose `stale.mac` is old or has a non-null `unreachable` is served live, `down: false`, verbatim; no Mac state sets `down` or a refusal.
- **Hub doc.** The new `## The Holocene module` section (replacing `## For the v1c module (non-binding)`, same position, last in the file) names module id `mobile-deploy-hub`, `MOBILE_DEPLOY_HUB_API_URL` defaulting to `http://127.0.0.1:8794`, the mirrored routes as `METHOD /path` matching the Routes table, and the hub behaviours it reads: numeric `contract` 1 on `/health` and `/status`; 404 `HUB_NO_ROUTE` reason `no-route` as "predates" (405 `method` is not); `since` absent versus `null`; additive-only fields ignored by projection; `Status`/`StreamFrame` verbatim; `stale.mac` never a down hub. No table and no `###` heading in it (the parser reads tables and `###` field lists).
- Tests hermetic: holocene injects `fetchImpl`/`baseUrl`, time via `node:test` `mock.timers`; hub tests read only the document.

**Never:**
- No write routes (15.3), no `X-Forwarded-User`/`ownHolders` logic (15.4), no undici `Agent` dispatchers (15.5); `writeGate` has no route.
- No change to `sse-relay.ts`, `candybar.ts`, `mobile.ts`, the stream route, the web app, Traefik or compose; no new dependency; never restart `holocene-api.service` by hand.
- No hub code, route, shape field or error code change; `contract` stays 1; no `contract-freeze.json` change.
- No projection of `status`; no derived Mac view summary in the module.
- No mention of `/hq` or DeloHQ; no `--no-verify`/`GIT_GUARD_OFF`; never revert anything on holocene main; never write `sprint-status.yaml`.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Projection | `/resources` row with `junk`, `identity.serial`, `identity.nested:{}` | row without `junk`, `identity.nested`; `predates: []` | none |
| Row dropped | `/pools` row without `name` | other rows served | none |
| Since absent | reading without `since` | key omitted; `predates: ["reachability.since"]` | none |
| Since null | reading `since: null` | `since: null`; `predates: []` | none |
| Old hub | `/capacity` → 404 `HUB_NO_ROUTE` | 200 `{source{live, down:false, detail:"hub predates /capacity"}, capacity:null, predates:["route"]}` | last good deleted |
| Last good | `/health` ok, then ECONNREFUSED 30 s later | 200 last health, `source {value:"stale", ageSeconds:30, maxSeconds:60, down:true, detail}` | — |
| Down, nothing cached | first `/pools` throws | 502 `MDH_HUB_DOWN` | problem+json |
| Hub 5xx | `/status` 503 `HUB_API_RESTARTING` after a good status | last good status, `down: true`, detail names the code | without last good: passthrough |
| Bad document | `/discovery` 200 `{devices: 3}` | last good if any, else 502 `MDH_CONTRACT` `bad-document` | — |
| 4xx clears | `leases/l-1` good, then 404 `HUB_LEASE_NOT_FOUND`, then down | 404 passthrough; later failure 502 | — |
| Contract | `/health` `contract: 2` | 502 `MDH_CONTRACT` `unsupported-contract`, never last good | — |
| writeGate | hub contract 1 / 2 / down | `undefined` / `MDH_CONTRACT` 502 / `MDH_HUB_DOWN` 502; one fresh `/health` call each | — |
| Mac asleep | status `stale.mac {since: 10 min ago, unreachable: {...}}` | 200 live, `down: false`, status deep-equal to hub body | — |
| Window keys | `capacity?window=7` good, minute later down | last good for `window=7`; `window=14` → 502 | — |
| Hub doc drift | a mirrored route named in the section is not a `GET` row of the Routes table | `contract.test.mjs` fails naming it | — |

</intent-contract>

## Code Map

- `holocene/apps/api/src/mobile-deploy-hub.ts` (207 lines on fc268cb) -- `SOURCE_MAX_SECONDS` :7; helpers `str/num/bool/stamp/nullable/prims/strings/object/rows` :24-50; per-shape projectors `projections` :81-90; `checkContract`/`checkDocument` :119-132; `READS` table :133-139; registration :141 with `cache` Map :146, `writeGate` :155-161, generic handler :162-199 (cache key :172-173, source/answer :174-175, failure-to-last-good :176-179, no-route :183, 4xx clear :184, contract :187, predates :189, store + cap :191-193); returns `{ writeGate }` :206.
- `holocene/apps/api/src/mobile-deploy-hub.test.ts` (268 lines) -- 11 hermetic tests (fake fetch `fake`, `setup`, `json`; `mock.timers` for Date) covering every matrix row except the hub-doc row.
- `holocene/apps/api/src/candybar.ts` -- the source/last-good pattern copied, not edited. `holocene/apps/web/app/hub/ui.tsx:57` -- the source chip reads `down` and `ageSeconds > maxSeconds`, which is why `maxSeconds` is served.
- `docs/hub-api-contract.md:1031-1033` -- the stale `## For the v1c module (non-binding)` section to replace; Routes table :38-63 (lease read is `GET /leases/{id}`); `HUB_NO_ROUTE` row :804 (`no-route` 404 vs `method` 405); additive rule :33; `since` note :13.
- `tools/hub-api/contract.test.mjs:699-704` -- test `the document gives the base URL and the Holocene proposal`; extend it to the new section. `parseContract` :52 (`contract.routes` are `'GET /health'` strings; `###` headings start a field list, `##` ends one; the first table is the Routes table).

## Tasks & Acceptance

**Execution:**
- `holocene/apps/api/src/mobile-deploy-hub.ts`, `holocene/apps/api/src/mobile-deploy-hub.test.ts` -- re-verify on holocene main against every Always rule and matrix row; fix in a holocene worktree only if a rule is unmet -- the module half of AD-62.
- `docs/hub-api-contract.md` -- replace the last section with `## The Holocene module` as the Hub doc rule says -- tells every hub reader what the module depends on.
- `tools/hub-api/contract.test.mjs` -- rename/extend the Holocene test: the section exists and is the last `##`; it names `mobile-deploy-hub`, `MOBILE_DEPLOY_HUB_API_URL`, `http://127.0.0.1:8794`, `HUB_NO_ROUTE` with `no-route`, `since`, `stale.mac`; every `` `GET /…` `` it names is in `contract.routes`, and it names at least the ten mirrored routes; the old "non-binding"/"proposal" wording is gone -- pins the hub-doc matrix row.

**Acceptance Criteria:**
- Given holocene main, when any mirrored read other than `status` is served, then its body is `{source, <key>, predates}` with `source.maxSeconds === 60` and no key the contract's shape does not list.
- Given a hub that answered once and then fails, when the same read (same client inputs) is repeated, then it is 200 with the earlier payload, `source.down === true`, `value === "stale"`, and `ageSeconds` the seconds since that good read.
- Given `registerMobileDeployHubRoutes`' return value, when `writeGate()` runs against a hub at contract 2 or unreachable, then it resolves the matching 502 problem having called `/health` once; at contract 1 it resolves `undefined`.
- Given holocene main, when CI and Deploy Web/API ran on its landed commit, then both concluded `success`, and `curl -s 127.0.0.1:4000/api/modules/mobile-deploy-hub/resources` on big-chungus answers `{source, resources, predates}` with `source.maxSeconds: 60`.
- Given this repo after the story, when `mise run check` runs, then it passes, and `docs/hub-api-contract.md` has no "non-binding"/"proposal" module section.

## Spec Change Log

## Review Triage Log

### 2026-12-09 — Review pass
- verdicts: 19 findings — high 0, medium 0, low 11, false 8, maybe-false 0 (the 2 verification-gap findings arrive pre-verified and are counted low)
- findings:
  - `[low]` `[patch]` (blind) The doc section said "an unsupported version refuses the read and writes", which reads as every read refused while the module refuses only `/health`/`/status` at another contract — reworded: either read at another contract answers 502 `MDH_CONTRACT` for that read, and every write is refused. Refusing every other read on a contract-2 hub would need cross-read state for a contract that does not exist; not done.
  - `[low]` `[reject]` (blind) Overlapping reads of one key completing out of order can re-cache data a later 4xx cleared — needs two reads of one key to overlap across a state change (one operator viewer, reads bounded 4–10 s), and the fix is per-key generation tracking, more than a direct correction.
  - `[false]` `[reject]` (blind) A hub without `/status` answers `{status: null}` with no predates — every hub since Story 8.1 serves `/status` (the live one is v1.2.76) and the spec fixes status's answer as `{source, status}`; no reachable hub produces it.
  - `[low]` `[patch]` (blind) Route absence did not check `reason: no-route` — fixed in holocene aaae5b3: the predates branch requires 404 + `HUB_NO_ROUTE` + `reason === "no-route"` (sent by every hub since Story 6.4, `9fb21e6`); tests pin 405 `method` and an other-reason 404 passing through.
  - `[false]` `[reject]` (blind) `reachability.received_at` is not re-stamped for a remote hub — the hub listener is loopback-only (epic constraint), so module and hub share a clock; the page re-stamps on receipt (Design Notes).
  - `[low]` `[reject]` (blind) A non-JSON 4xx is treated as a transport failure and may serve last good — the Hub API answers every error as `application/problem+json` on loopback with no proxy between; preserving status through the parse failure adds a branch for a body no hub sends, and the served copy is still labelled `stale`/`down`.
  - `[low]` `[patch]` (blind) The hub doc test checked vocabulary only — fixed: `contract.test.mjs` now matches each rule's sentence (contract 1 on both reads, 404 `no-route` predates vs 405 `method`, `since` absent vs `null`, `Status`/`StreamFrame` verbatim, `stale.mac` never a down hub).
  - `[low]` `[patch]` (edge) 404 `HUB_NO_ROUTE` with another reason marked as predates — same root cause and fix as the blind no-route finding (aaae5b3).
  - `[low]` `[reject]` (edge) Non-JSON 4xx served as stale data — same claim and reason as the blind non-JSON finding.
  - `[low]` `[reject]` (edge) Out-of-order overlapping completion — same claim and reason as the blind concurrency finding.
  - `[low]` `[patch]` (verification-gap) Discovery's `serial` and `state` were never asserted through the projection — fixed in aaae5b3: the valid device carries both and the projected device keeps them.
  - `[low]` `[patch]` (verification-gap) No test showed a 405 `HUB_NO_ROUTE` passes through — fixed in aaae5b3: 405 `{code, reason: "method"}` answers 405 with the body unchanged.
  - `[false]` `[reject]` (intent) Page-visible degradation (panels, hub-down banner, last-good time) is not exercised — Epic 15 is the server-side door and Epic 16 owns the board (epic-15-context Goal and Cross-Story Dependencies); the module serves the data the board reads (`source.down`, `value`, `ageSeconds`, last-good payload).
  - `[false]` `[reject]` (intent) No write route calls `writeGate` — write routes are Story 15.3 by the epic's story list; this story's half is the gate, tested against contract 1/2/missing/down with one fresh `/health` call.
  - `[false]` `[reject]` (intent) The Mac section's "last change <age> ago" wording is not rendered — wording is the page's (Epic 16); `stale.mac` is served verbatim and an old or unreachable Mac never sets `down` (tested, and observed live: `stale.mac.unreachable` set while `source.down: false`).
  - `[false]` `[reject]` (intent) No predates markers for absent `signals` or event `holds` — both ride in documents the page reads through one parser from the snapshot and the stream frames alike; absence is preserved verbatim so the panel detects it, and a module-side marker would exist only on the snapshot.
  - `[false]` `[reject]` (intent) History `events[].event` is a second verbatim exception — the stream delivers the same event lines verbatim in `event` frames; projecting them here would give the page two shapes of one event (the AD-61 defect the status exception exists to prevent).
  - `[false]` `[reject]` (intent) A `/health` with no numeric `contract` is `bad-document`, not "unsupported contract" — the AC's observable is that every write is refused `MDH_CONTRACT` 502, which both reasons give (`writeGate` test); a document lacking the field is malformed, not a hub at another contract, and the visible label is the page's.
  - `[low]` `[patch]` (intent) The hub doc names reason `no-route` while the module checked status and code only — same root cause and fix as the blind no-route finding (aaae5b3); the doc and the module now state the same rule.

## Design Notes

One handler, one pipeline per row: validate query → fetch → classify (`ok` / `no-route` / 4xx / failure) → `checkDocument` → project (others) or verbatim (status) → store last good → answer. Failure falls to last good. `status` has no projector and is stored verbatim; the page's one `parseStatus` (Story 16.1) reads it, snapshot and stream frames alike, which is also why History `events[].event` and `stale.mac` stay verbatim.

Attempt 1 landed the holocene half and was rolled back only because its in-repo diff was the spec alone. Attempt 2 re-runs every gate on holocene main fresh and adds the hub-doc half, which is real hub-side work: the contract is where "Holocene's page and every other client code against this document" (contract :21) learn what they may rely on.

## Verification

**Commands:**
- `cd ~/code/33GOD/holocene && pnpm --filter "./packages/*" build && pnpm --filter @holocene/api typecheck && pnpm lint` -- expected: exit 0
- `cd ~/code/33GOD/holocene/apps/api && node --import tsx --test src/mobile-deploy-hub.test.ts` -- expected: all pass
- `pnpm --filter @holocene/api test` (holocene) -- expected: 0 fail
- `gh run list -R delorenj/holocene --commit fc268cb9f05e9efe7b1c17206bd8f93224c30860` -- expected: CI and Deploy Web/API `success`
- `curl -s 127.0.0.1:4000/api/modules/mobile-deploy-hub/resources | jq '{source, predates}'` -- expected: `maxSeconds: 60`
- `node --test tools/hub-api/contract.test.mjs` then `mise run check` (this repo) -- expected: pass

## Auto Run Result

Status: done

**Summary.** Holocene's `registerMobileDeployHubRoutes` reads the hub defensively and degrades per source. Every mirrored read except `status` serves an allowlist projection of the contract's field list for its shape (unknown keys dropped, rows missing their key dropped, `.*` objects kept primitive-only, `reachability.since` absent/null/time preserved) as `{source, <key>, predates}`; `status` stays `{source, status}` verbatim for the page's one parser. Every answer carries the full Candybar source shape (`maxSeconds: 60`). A failed read (transport, timeout, non-JSON, hub 5xx, bad document) serves the last good payload for the same read and client inputs (bounded Map, 100 keys) as `value: "stale"`, `down: true` with its age; with nothing cached it answers `MDH_HUB_DOWN`, the hub's 5xx problem, or `MDH_CONTRACT bad-document`. A hub 4xx passes through and clears that key. `/health` and `/status` at another contract answer 502 `MDH_CONTRACT unsupported-contract`, never stale. A 404 `HUB_NO_ROUTE` reason `no-route` (an older hub's `/capacity`) answers 200 with a `null` payload and `predates: ["route"]`; a reading without `since` adds `"reachability.since"`. The registration returns `writeGate()`, the fresh `/health` check Story 15.3's writes call first. An old or unreachable Mac view never sets `down`. On the hub side, `docs/hub-api-contract.md`'s stale "non-binding proposal" section is now "The Holocene module": the routes it mirrors and the hub behaviours its degrade rules read, pinned rule by rule in `contract.test.mjs`. Belsky level (`belsky-doctrine`): the projection, last good, source state and predates rules live in the one read handler, so all nine mirrored reads got them; and every hub reader, not just this module, now finds in the contract which hub behaviours a consumer depends on.

**Attempt history.** Attempt 1 landed holocene `43c4287`, `f85674d`, `fc268cb` and was rolled back because its only in-repo change was the spec. Attempt 2 re-verified that code against this spec, re-ran every gate fresh, added the hub-doc half, and landed two holocene commits: `3561938` (matrix audit: a resource row's unknown key, a stale `/status` after a hub 503) and `aaae5b3` (review patch).

**Files changed (holocene, main `aaae5b3`).**
- `apps/api/src/mobile-deploy-hub.ts` — projectors per shape, required-container and contract checks, last-good cache, full source shape, `predates` (no-route now requires `reason: no-route`), `writeGate`.
- `apps/api/src/mobile-deploy-hub.test.ts` — 11 hermetic tests over every I/O matrix row (projection incl. row-level unknown key and discovery `serial`/`state`, last good aging/payload/input isolation, stale status after a 503, eviction, 4xx clearing, contract, no-route vs 405 `method` vs other reason, writeGate, Mac, first-read failures).

**Files changed (mobile-deploy-hub).**
- `docs/hub-api-contract.md` — "For the v1c module (non-binding)" replaced by "The Holocene module" (mirrored routes, contract 1 rule, `no-route` vs `method`, `since` absent vs null, additive-only projections, verbatim `Status`/`StreamFrame`, `stale.mac`).
- `tools/hub-api/contract.test.mjs` — the Holocene test pins the section (last `##`, no table or `###`, each rule's sentence, every named `GET` route in the Routes table, all ten mirrored routes named).
- This spec.

**Review.** 19 findings: low 11, false 8. Patched (5 entries, all low): no-route reason check [blind + edge + intent, one root cause], doc wording on which reads an unsupported contract refuses, doc test pins rules not just vocabulary, discovery `serial`/`state` assertion, 405 pass-through test. Deferred: none. Rejected low: overlapping same-key reads completing out of order (×2; per-key generation tracking for a one-viewer overlap), non-JSON 4xx served stale (×2; the hub always answers problem+json on loopback). False: `/status` missing route (every hub since 8.1 serves it), `received_at` re-stamping (loopback, same clock), and six intent rows the epic assigns to Story 15.3 (write routes) and Epic 16 (the board), plus the verbatim history events and the `bad-document` reading of a missing `contract`, both reasoned in the triage log. Follow-up review: `false` — patched counts high 0, medium 0, low 5 entries.

**Verification (fresh, attempt 2).** Holocene: `pnpm --filter "./packages/*" build`, `pnpm --filter @holocene/api typecheck` exit 0, `pnpm lint` exit 0, `pnpm --filter @holocene/api test` 906 tests, 904 pass, 0 fail, 2 skipped (pre-existing); `node --import tsx --test src/mobile-deploy-hub.test.ts` 11/11. CI and Deploy Web/API `success` on `fc268cb`, `3561938` and `aaae5b3`; `holocene-api.service` restarted by the deploy at 04:22Z. Live on big-chungus after the deploy: `/resources` → `source {value: "live", maxSeconds: 60, down: false}`, `predates: []`, 5 resources; `/capacity?window=7` → 7 projected targets, `predates: []`; `/status` → `source.down: false` while the document carries `stale.mac.unreachable {reason: "timeout"}` (the Mac is asleep). Hub: `node --test tools/hub-api/contract.test.mjs` 39/39; `mise run check` exit 0 (2822 tests, 2820 pass, 0 fail, 2 skipped; timing 2/2). Matrix audit: every I/O row has a passing covering test (the hub-doc row by `contract.test.mjs`).

**Residual risks.** Overlapping reads of one key can store the older answer (rejected above). Board wording ("unsupported contract", "last change <age> ago", hub-down banner with last-good time) and the write refusals themselves are Epic 16's and Story 15.3's; this story supplies their data and `writeGate`. Relay backpressure remains deferred from 15.1. No operator action is owed.
