---
title: 'Story 16.4: Act on Holds'
type: 'feature'
created: '2026-12-10'
status: 'done'
baseline_revision: '7cebd3c2ddf892cb891972cf53f534ad9fff6288' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: '39507de4bd115dfb02cd2ba933aa759f6736d3d7' # holocene origin/main at story start; the code lives in ~/code/33GOD/holocene
holocene_landed: '926bb25' # holocene main: CI and Deploy Web/API green
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-16-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** The `/mobile-deploy-hub` board shows every Hold and Queue but cannot act on them: leasing a phone, extending or releasing it, ending someone else's stuck Lease, cancelling a dead run's Reservation or a queued request all still need a shell, although the module already forwards every Hold write (15.3) and answers `identity` (15.4) and `GET leases/<id>`.

**Approach:** In Holocene, add a Lease form to each leasable row and per-Hold / per-waiter actions, all posting through `postWrite` (16.3) and showing results with `ProblemView`; a lost answer is held in progress and resolved from the streamed board only. Belsky level: one hold-action model (target → allowed actions → body → board-resolution predicate → class bound) serves every Hold kind on every host (phones, the iPad lane, emulator slots, Reservations, lock and Pool waiters), and every signed-in holder gets the same rules through the module's `ownHolders`.

## Boundaries & Constraints

**Always:**
- Code in `~/code/33GOD/holocene`, worktree `holocene/.worktrees/mdh-16-4` (branch `mdh-16-4-act-on-holds`, off `origin/main` 39507de); land on holocene `main` (watch `deploy-web.yml` "Deploy Web/API" and `ci.yml`); remove the worktree after landing. This repo gets the spec plus one contract sentence.
- The browser calls only `/api/modules/mobile-deploy-hub/*`. New reads: `identity` once when the board mounts; `leases/<id>` once per unknown Lease take whose row is on the hub's own host (the host whose view is `own`). No poll, no write from a timer or effect.
- **Lease:** offered on every registered, non-retiring Resource row and on every Pool row whose name is not a registered Resource id (the `phone` Pool). Form: minutes (default 60), `why` (required, submit off while blank). Before sending, mint `l-` + 12 lowercase hex from `crypto.getRandomValues`, or `e-` for an emulator take (target Resource kind `emulator-pool`, or id/Pool name `emulator`); store it in `sessionStorage` (key `mdh-lease-ids`, a JSON map id → `{target, host, at, boundMs}`) before the POST; delete it once the outcome is ok, refused or resolved; never send an id twice (a resubmit mints a new one). Body `{id, resource, for_ms, why}`: no `wait_ms`, no `require_reachable`, no `holder`/`host`. Entries left in `sessionStorage` from an earlier load are pending unknowns again on mount and resolve the same way.
- **Row actions** (`holdActions(row, own)`): a Lease (`locks[].kind: lease` with a `lease_id`) whose holder is in `identity.own` → Release (no confirm) and Extend (minutes, default 30; no confirm); any other Lease → "Force-release…" (confirm); a Reservation → "Cancel reservation…" (confirm); a waiter of kind `lease` (or no kind) with a `lease_id` → Cancel (no confirm); a Job Hold (`kind: lock`) or a job / hub-job waiter → no action, a link to `https://github.com/<repo>/actions/runs/<run>` when repo is `owner/name` and run is digits, else the holder only. Until the identity read answers, Lease rows show no action; a failed identity read means `own = []`.
- Extend offers "Extend over waiters…" (confirm, body `override: {why}`) only while the row shows waiters: its lock queue, or a Pool request whose `positions` name the row's lock or the Hold's lock.
- Confirm dialogs (force-release, Reservation cancel, override) are inline `role="dialog"` forms naming the target and holder, with a required `why` (confirm off while blank). The hub still refuses an empty one.
- Bodies (AD-64): extend `{resource, for_ms, override?}`; release `{resource}`; force-release `{resource, why}` on `leases/<lease_id>/force-release`, except a Hold on an emulator slot lock (`emulator-<n>`), which posts `{why}` to `leases/<slot>/force-release`; Reservation cancel `{name: <row lock>, why}` on `reservations/<run_key>/force-release`; request cancel `{resource, pool?, why?}` on `requests/<lease_id>/cancel` (a Pool request: `pool` its Pool, `resource` the Pool word for `phone`/`emulator`, else the row's lock). `resource` is the Hold/waiter row's `resource`, else the board row's Resource id.
- Outcome: `postWrite`. ok → a success line by the row (`Leased <target> as <lease_id> until <expires_at>`, `Extended <id> until <expires_at>`, `Released <id>: <outcome>`, `Force-released <lease_id> (held by <holder>)`, `Cancelled reservation <run_key>`, `Cancelled request <request_id>`) and the form closes; refused → `ProblemView` with every field, the form keeps its values; unknown → the action shows "in progress", is disabled (keyed per target, held above the rows so reopening cannot re-enable it), and resolves from the board.
- Board resolution (`resolveHold`), on every frame and the 1 s tick: take → any host's lock, phone or emulator row with that `lease_id` ("taken"); extend → that Lease's row with `expires_at` later than at submit ("extended"), or no row ("the Lease is gone"); release / force-release → no lock, phone or emulator row with that `lease_id`; Reservation cancel → no Reservation with that `run_key` on that lock; request cancel → no waiter with that `lease_id`. Otherwise, once `now − at ≥ bound + 30 s` (write 25 s, emulator take 900 s, slot force-release 210 s: the module's `TIMEOUT_MS`) → expired ("not taken" for a take, "no change seen" otherwise) and the action re-enables. A take on the own host also reads `leases/<id>` once: a 200 naming the id resolves "taken"; anything else leaves the board to decide.
- Hold actions are enabled only while the board's `writable` is true; otherwise disabled with "Hub API unreachable or stream not live: hold actions are off", and open forms keep their values.
- `pnpm --filter @holocene/web typecheck`, `pnpm --filter @holocene/web test`, `pnpm --filter @holocene/api test` green; tests hermetic (fake fetch / EventSource / sessionStorage / getRandomValues).

**Never:**
- No queued wait from the page; no automatic retry or resend of any write; no id reuse.
- No action on a Job Hold or a deploy-job waiter; no confirm skipped for force-release, Reservation cancel or override.
- No module or hub behaviour change (the module already validates and forwards these bodies and drops `wait_ms`); no change to `app/hub/live-*.ts`, the `/mobile` page, registry forms' behaviour, history/capacity (16.5); no new npm dependency.
- Never map a holder to an agent, pane or project; holders show as given.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Lease ok | live board; s24 row → Lease, why "qa", 60 min | id `l-<12 hex>` stored, POST `leases` `{id, resource:"s24", for_ms:3600000, why:"qa"}`; 200 → "Leased s24 as l-… until …"; id removed from storage | — |
| Emulator take | emulator row (kind `emulator-pool`) → Lease | id `e-<12 hex>`, `resource:"emulator"`; bound 900 s | Next's plain 500 after 30 s → unknown |
| Lost take, linux | POST answers 504 `MDH_UNKNOWN` | "in progress", Lease off; one GET `leases/<id>`; a frame with a lock row carrying the id → "taken"; storage cleared | never resent |
| Lost take, mac | ipad row, network error | no lease read; no row by 55 s → "not taken", Lease re-enabled, storage cleared | — |
| Own Lease | lock row holder `delorenj@big-chungus`, own includes it | Release and Extend, no confirm; Release posts `{resource:"s24"}` | — |
| Other Lease | holder `agent` | only "Force-release…"; confirm needs why; posts `{resource, why}` | refusal `HUB_LEASE_NOT_FOUND` shown, why kept |
| Slot force | Hold on `emulator-2` | posts `{why}` to `leases/emulator-2/force-release`; bound 210 s | — |
| Override | own Lease, row queue has a waiter | "Extend over waiters…" → confirm → `{resource, for_ms, override:{why}}`; with no waiter the button is absent | `HUB_LEASE_EXTEND_REFUSED` shown |
| Reservation | run_key `delorenj--holocene--4850`, lock `adb` | "Cancel reservation…" → confirm → `reservations/<run_key>/force-release` `{name:"adb", why}` | — |
| Waiter | lease waiter `l-…` on s24; Pool request on `phone` | Cancel → `{resource:"s24"}` / `{resource:"phone", pool:"phone"}` | — |
| Job Hold | `kind: lock`, repo `delorenj/holocene`, run `4850` | no button; link `https://github.com/delorenj/holocene/actions/runs/4850`; no run → holder only | — |
| Not writable | stream reconnecting | every hold action disabled with the reason; open forms keep values | — |

</intent-contract>

## Code Map

Paths relative to the holocene repo root unless absolute.

- `apps/web/app/mobile-deploy-hub/board-model.ts:13-41,120-168` -- `Row` and `parseStatus`'s row mapper: add `runKey` (`run_key`) and `request`. `resourceRows` (371-396): holds = locks + reservations matched to the Resource, `queue` = non-Pool waiters; add `waiters` (queue length + Pool requests whose `positions` include the Resource's lock or a held lock). `buildBoard` pool rows carry `queue`. `hostView` "own" = first host key. `boardFreshness().writable` gates writes.
- `apps/web/app/mobile-deploy-hub/board-view.tsx:71-142,163-197,225-260` -- `ResourceRow` holds/queue lists (where per-Hold and per-waiter actions render), `PoolRow`, `HostSection` (knows `host.view.kind`), `Board` (owns `useRegistryActions`; add the hold-action hook beside it; receives `rev`, add `status`).
- `apps/web/app/mobile-deploy-hub/deploy-hub-app.tsx:114-121` -- renders `Board`; pass `status={data}`.
- `apps/web/app/mobile-deploy-hub/write-client.ts` -- `postWrite` (ok / refused / unknown) and path builders; add `HOLD_PATHS` (`lease`, `extend(id)`, `release(id)`, `forceRelease(id)`, `reservation(runKey)`, `cancel(id)`, `leaseRead(id)`, `IDENTITY_URL`).
- `apps/web/app/mobile-deploy-hub/registry-forms.tsx:39-66` -- `ProblemView` (reuse, without `useRev`); `registry-model.ts:184-193` `problemLines`.
- `apps/web/app/mobile-deploy-hub/board-read.ts:4-24` -- `readModule` for the identity and lease reads.
- `apps/web/app/mobile-deploy-hub/fixtures.ts` -- `live` (s26 Lease held by `agent`, job waiter, Pool waiter, Reservation `app:1`); add a holds fixture: own Lease on s24, Job Hold with repo/run, lease waiter, Pool request on `phone`, emulator slot Hold, Mac ipad row.
- `apps/web/app/mobile-deploy-hub/deploy-hub-app.test.tsx:33-74,76-106` -- mounted rig (fake fetch/EventSource/rAF); the first test pins the exact read list — add the one `identity` read. Rig must also fake `window.sessionStorage` and `crypto.getRandomValues` where used.
- `apps/api/src/mobile-deploy-hub.ts:150-192,260-265` -- read-only reference: `buildWrite` fields (lease drops `wait_ms`, defaults `for_ms`, requires `e-` for emulator), `TIMEOUT_MS` (6), identity route. `.test.ts:113` already pins a lease body with `wait_ms` forwarded without it.
- `/home/delorenj/code/mobile-deploy-hub/docs/hub-api-contract.md:558-633,702-772` -- answer shapes (Lease, Release `outcome`, ForceRelease `holder`, ReservationForceRelease `run_key`, Cancel `request_id`) and refusals; `:1031-1045` module section; `tools/hub-api/contract.test.mjs:699-738` its pins.

## Tasks & Acceptance

**Execution:**
- `holocene/apps/web/app/mobile-deploy-hub/board-model.ts` -- `Row.runKey`, `Row.request`; resource rows gain `waiters: number`.
- `holocene/apps/web/app/mobile-deploy-hub/write-client.ts` -- `HOLD_PATHS`, `IDENTITY_URL`.
- `holocene/apps/web/app/mobile-deploy-hub/hold-model.ts` (new, pure) -- `mintLeaseId(kind, used, random?)`, `isEmulatorTarget`, `HOLD_BOUND_MS`, body builders (`leaseBody`, `extendBody`, `releaseBody`, `forceBody`, `reservationBody`, `cancelBody`), `holdActions(hold, own)` / `waiterActions(waiter)`, `runLink(repo, run)`, `resolveHold(pending, status, now)`, `successLine(kind, body)`, `leaseStore` (sessionStorage load/remember/forget, every access in try/catch).
- `holocene/apps/web/app/mobile-deploy-hub/hold-actions.tsx` (new) -- `useHoldActions({writable, now, status})` (identity read on mount, pending + notes per target key, settle effect, lease read), `LeaseControl`, `HoldControls`, `WaiterControls`, `ConfirmDialog`, `HoldNote`.
- `holocene/apps/web/app/mobile-deploy-hub/board-view.tsx`, `deploy-hub-app.tsx`, `deploy-hub.css` -- wire controls into resource rows, holds, queues and Pool rows; pass `status`, `own host`; reason line when not writable.
- `holocene/apps/web/app/mobile-deploy-hub/fixtures.ts` -- holds fixture.
- `holocene/apps/web/app/mobile-deploy-hub/hold-model.test.ts`, `hold-actions.test.tsx`, `deploy-hub-app.test.tsx` -- every matrix row; the mounted page proves identity read once, a Lease submitted from a row (body, storage add/remove, success line, the frame renders it), an unknown take resolved by a frame, and not-writable disabling.
- `/home/delorenj/code/mobile-deploy-hub/docs/hub-api-contract.md`, `tools/hub-api/contract.test.mjs` -- module sentence: "The page never places a queued wait: its Lease body carries no `wait_ms`, and the module drops one if sent, so no Hold depends on a browser tab (AD-37)." pinned.

**Acceptance Criteria:**
- Given the page source, when searched for fetches and writes, then `identity` is read only on board mount, `leases/<id>` only after an unknown take on the own host, and every POST is issued only from a submit or click handler.
- Given a Lease submit, when the request is sent, then the id was minted from `crypto.getRandomValues` and written to `sessionStorage` before the POST, the body has no `wait_ms`, and the id is gone from storage once resolved.
- Given holocene main after this story, when `pnpm --filter @holocene/web test`, `typecheck` and `pnpm --filter @holocene/api test` run, then all pass and the new tests run; `deploy-web.yml` (Deploy Web/API) and `ci.yml` succeed on the landed commit.
- Given this repo, when `node --test tools/hub-api/contract.test.mjs` runs, then the new module pin passes.

## Spec Change Log

## Review Triage Log

### 2026-12-10 — Review pass
- verdicts: 22 findings — high 0, medium 2, low 14, false 6, maybe-false 0
- findings:
  - `[false]` `[reject]` (blind) A stale or missing host view lets absence resolve a release/force/cancel as applied — the hub keeps a pushed view (a copy with rows `offline`) while the spoke is unreachable (contract `GET /status`), so a row leaves the board only on a fresh push; a host never seen shows no row to act on.
  - `[medium]` `[patch]` (blind) A disconnected board expires an unknown take as "not taken" after its bound although nothing was observed — fixed: expiry now needs `writable` (a live board); test holds the id through a not-live tick past 55 s.
  - `[low]` `[reject]` (blind) An emulator take can read "taken" from its slot lock before boot finishes — the story's own AC resolves a take from "a lock or emulator row carrying that lease_id"; the module's 900 s bound already waits out the boot.
  - `[low]` `[patch]` (blind) A request waiting on the Mac offers Cancel, which the hub refuses (`cancel` never reaches another host, claims.mjs) — fixed: `WaiterControls` offers Cancel only for the hub's own host; test added.
  - `[low]` `[patch]` (blind) A Pool known only from a waiter (`match:kind=phone`) offers a Lease that sends the match string as `resource` — fixed: only Pools from the `pools` read (kind known) are leasable; test added.
  - `[false]` `[reject]` (blind) Pool cancel uses the waiter's `lease_id` instead of `request` — the cancel `{id}` is "the Lease id of a waiter" (contract) and a Lease's Pool ticket sets `request: lease_id` (claims.mjs:1363).
  - `[low]` `[reject]` (blind) A slot force-release can end a replacement Lease that took the slot after the confirm opened — the hub's slot force-release takes only `why` (no precondition exists); the race needs the slot to turn over inside one dialog.
  - `[low]` `[reject]` (blind) `HUB_EMULATOR_FAILED` after an applied slot force-release reads as a refusal — rare (a process outliving SIGKILL); the problem's detail is shown and the next frame removes the Hold; a fix adds a special branch.
  - `[low]` `[reject]` (blind) Blocked sessionStorage silently loses reload recovery — rare in supported browsers; the in-memory `sent` set still prevents any resend within the load; refusing to send adds a guard path.
  - `[low]` `[reject]` (blind) A late `leases/<id>` read-back can overwrite a newer attempt's note — the module's read bound is 4 s (`TIMEOUT_MS.read`) against a 55 s expiry, so the read cannot outlive its take.
  - `[low]` `[patch]` (blind) A Pool take's success line names the Pool, not the phone taken — fixed: the line names the answered `resource` and "from <pool>"; model test added.
  - `[false]` `[reject]` (edge) Pooled waiter request and lease ids can differ — same refutation as the blind Pool-cancel row (claims.mjs:1363).
  - `[medium]` `[patch]` (edge) Stale host view or disconnected stream resolves an unobserved write — grouped with the blind expiry row (same fix); the absence half is refuted as in the blind stale-view row.
  - `[low]` `[reject]` (edge) A late lease read overwrites a newer take — same refutation as the blind read-back row (4 s read bound).
  - `[low]` `[patch]` (edge) Unmatched dynamic Pools offer Lease — grouped with the blind Pool-leasable row (same fix).
  - `[low]` `[reject]` (edge) Blocked or full sessionStorage permits another submission after reload — same reasoning as the blind storage row.
  - `[low]` `[reject]` (edge) Minutes whose `* 60000` is not a safe integer are sent — the hub refuses any `for_ms` over 48 h (`HUB_USAGE`), which the page shows; reaching it needs a 12-digit minute count.
  - `[low]` `[patch]` (verification-gap) No rendered test isolates a Pool-only waiter enabling the override — fixed: test with only the Pool request on s24's lock shows the override and loses it when the request goes.
  - `[low]` `[patch]` (verification-gap, other) Synthesized unknown Pool rows offer Lease — grouped with the blind Pool-leasable row (same fix).
  - `[false]` `[reject]` (intent) The module's outgoing `POST /leases` body is not exercised by the new tests — `apps/api/src/mobile-deploy-hub.test.ts:113` pins the forwarded body dropping `wait_ms`, and it ran green in `pnpm --filter @holocene/api test`.
  - `[false]` `[reject]` (intent) Tests do not prove a real Lease survives tab close, shows in `hub-device status`, or that the stream reflects it in 2 s — the take carries no `wait_ms`, and only a wait is connection-bound (contract "Waits"); the holder is set by the module; the 2 s stream path is 16.2's, unchanged here.
  - `[false]` `[reject]` (intent) The patch carries no sprint-status, `operator_actions` or Auto Run Result — run bookkeeping is written at finalize, not in the product diff; no human-only action is owed.

## Design Notes

- **Deploy-job waiters get a run link, not Cancel.** A job ticket's id is `job:…` (the module refuses the shape; the hub answers `HUB_DEVICE_JOB_ID`: "cancel it through GitHub"). FR-11 says a deploy job ends only by cancelling its run, so the waiter is treated like a Job Hold.
- **Resolution keys on ids, not revs.** A Hold write changes no Registry rev, so unlike 16.3 the board predicate is per action (row with/without the `lease_id`, `run_key`). A stale Mac view resolves when its next push lands, or the bound expires.
- **Lease read is a single shot.** `GET /leases/<id>` 404 `unknown` cannot prove "not taken" (a lost answer may still be in flight hub-side), so only a 200 resolves; the bound decides the rest.
- Golden: `mintLeaseId("l", new Set(), fill(0xab))` → `"l-abababababab"`; `forceBody({lock:"emulator-2", leaseId:"e-0123456789ab", resource:"emulator"}, "stuck")` → path `leases/emulator-2/force-release`, body `{why:"stuck"}`; `runLink("delorenj/holocene","48502787598")` → `https://github.com/delorenj/holocene/actions/runs/48502787598`; `runLink("app","1")` → `null`.

## Verification

**Commands:**
- `cd <holocene worktree>/apps/web && node --require ./app/activity/test-css-loader.cjs --import tsx --test app/mobile-deploy-hub/*.test.ts app/mobile-deploy-hub/*.test.tsx` -- expected: all pass
- `cd <holocene worktree> && pnpm --filter @holocene/web test && pnpm --filter @holocene/web typecheck && pnpm --filter @holocene/api test` -- expected: 0 fail, exit 0
- `node --test tools/hub-api/contract.test.mjs` (this repo) -- expected: pass
- `gh run watch <Deploy Web/API and CI runs> --exit-status` (holocene) -- expected: success

## Auto Run Result

status: done

**Summary.** The `/mobile-deploy-hub` page now acts on Holds. Every registered, non-retiring Resource row, and each `pools` Pool that is not itself a Resource, offers Lease. The page mints a fresh `l-`/`e-` + 12 hex id with `crypto.getRandomValues`, stores it in `sessionStorage` before the POST and forgets it once resolved. The body has no `wait_ms`, `for_ms` defaults to 60 min and a `why` is required. An own Lease (the module's `identity` `own`, read once on mount) offers Release and Extend with no confirm. Extend offers "Extend over waiters…" only while the board shows waiters, with a confirm that needs a `why`. Any other Lease offers Force-release… (confirm, `why`), and an emulator slot is force-released by its slot. A Reservation offers Cancel reservation… (confirm, `why`). A queued request on the hub's host offers Cancel, with Pool requests sent with their Pool. A Job Hold or deploy waiter links to `https://github.com/<repo>/actions/runs/<run>`, and a local or catch-up hold shows its holder only. When a write's answer is lost, the action shows as in progress and stays disabled. The outcome is resolved from the board: a row with the id, or the Hold, Reservation or request gone. A take on the hub's host also gets one `GET leases/<id>`. After its class bound plus 30 s on a live board, an unresolved take reads "not taken". Nothing is ever resent. Every answer or refusal is shown beside its control and stays on the row after the frame removes the line it was on. While the board is not writable, every hold action is disabled with the reason.

**Files changed (holocene `926bb25`, on main):**
- `apps/web/app/mobile-deploy-hub/hold-model.ts` (new): pure model with id minting, write builders (paths, bodies, bounds), which actions a row gets, run links, resolving lost answers, success lines and the `sessionStorage` lease store.
- `apps/web/app/mobile-deploy-hub/hold-actions.tsx` (new): `useHoldActions` (identity read, take/act, settle from board or bound), plus `LeaseControl`, `HoldControls`, `WaiterControls`, `ConfirmDialog`, `HoldStatus` and `DepartedNotes`.
- `apps/web/app/mobile-deploy-hub/board-view.tsx`: wires the hold controls into Resource, Pool and host rows and adds the not-writable line.
- `apps/web/app/mobile-deploy-hub/board-model.ts`: rows carry `runKey` and `request`, and a Resource row counts waiters, Pool requests included.
- `apps/web/app/mobile-deploy-hub/write-client.ts`: adds `HOLD_PATHS` and `IDENTITY_URL`.
- `apps/web/app/mobile-deploy-hub/deploy-hub-app.tsx`: passes the parsed status to the board.
- `apps/web/app/mobile-deploy-hub/deploy-hub.css`: hold action, note and run link styles.
- `apps/web/app/mobile-deploy-hub/fixtures.ts`: `holdsStatus`/`holdPools` fixtures.
- `apps/web/app/mobile-deploy-hub/hold-model.test.ts`, `hold-actions.test.tsx` (new), `deploy-hub-app.test.tsx`: model, component and mounted-page tests.

**Files changed (this repo):**
- `docs/hub-api-contract.md`: the module section now says the page never places a queued wait (no `wait_ms`; AD-37).
- `tools/hub-api/contract.test.mjs`: a pin for that sentence.

**Review findings.** 22 findings (high 0, medium 2, low 14, false 6).
- Patched, 5 entries (1 medium, 4 low):
  - Expiry now waits for a live board.
  - A request on the Mac gets no Cancel, because the hub cancels only on its own host.
  - Pools named only by a waiter (`match:`) get no Lease.
  - A Pool take's line names the phone taken.
  - A new test covers a Pool-only waiter enabling the override.
- Deferred: none.
- Rejected, with reasons in the Review Triage Log:
  - The stale-view absence claim: the hub keeps the pushed view.
  - Pool cancel by `lease_id` (×2): `request === lease_id` for Lease tickets.
  - Emulator lock-row resolution: the AC defines it.
  - Slot force-release race: no API precondition exists.
  - `HUB_EMULATOR_FAILED` partial success: rare.
  - Blocked sessionStorage (×2): rare, and the in-memory guard stays.
  - Late read-back (×2): 4 s read bound.
  - Huge minutes: the hub refuses them.
  - The intent auditor's three surface notes: the module body is pinned at `apps/api/src/mobile-deploy-hub.test.ts:113`, and the no-wait Lease is not bound to the connection.

**Follow-up review recommended:** false. One medium entry was patched and no high.

**Verification.**
- Focused page suite: 84/84 pass.
- `pnpm --filter @holocene/web test`: 274/274 pass.
- `pnpm --filter @holocene/web typecheck`: clean.
- `pnpm --filter @holocene/api test`: 942 pass, 0 fail, 2 skipped.
- `node --test tools/hub-api/contract.test.mjs`: 39/39 pass.
- Holocene CI run 48506665419 and Deploy Web/API run 48506665533 on `926bb25`: success.
- The page answers behind google-auth (307).
- Matrix Test Audit: every I/O row is covered by a passing test. Lease ok, Emulator take (plain 500 → unknown, 930 s), lost take on linux and on the Mac, own and other Lease, slot force-release, override, Reservation, waiter, Job Hold and Not writable all have their own tests.

**Residual risks.**
- No live take from a signed-in browser has been made. Story 16.6's operator check covers that.
- Resolving a lost emulator take from its slot lock can read "taken" during a boot that later fails. The AC accepts this.
- A slot force-release cannot guard against the slot changing hands between the confirm and the send.

