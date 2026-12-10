---
title: "Story 15.5: A page write's upstream leg is bound by the hub, not the browser"
type: 'feature'
created: '2026-12-10'
status: 'done'
baseline_revision: '165d4c906ab1baa411ea58bdfaee785d5abf501f' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: 'de9a5bda7d7223eb190742cfef104034cd03edeb' # holocene main after Story 15.4; the module code lives in ~/code/33GOD/holocene
holocene_landed: '40daa41d1bc430253ba65ac4cb3e92fb4d850b76' # d31befb per-class Agents, relay/Candybar seam, tests; 40daa41 long-class cut test
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-15-context.md'
  - '{project-root}/_bmad-output/planning-artifacts/architecture/architecture-mobile-deploy-hub-v1c-2026-11-28/ARCHITECTURE-SPINE.md' # AD-63 (lines 295-315), AD-65 (lines 344-354)
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Every hub call from Holocene's `mobile-deploy-hub` module goes through undici's default dispatcher (300 s `headersTimeout`/`bodyTimeout`) bounded only by `AbortSignal.timeout`, so an emulator take whose boot answers after 300 s is cut, the hub sees a closed socket mid-boot, and nothing proves any class is cut at its bound (15.3 deferred this, AD-65). `sse-relay.ts` and `candybar.ts` still type their fetch seam as the global `fetch`.

**Approach:** One exported timeout table in `mobile-deploy-hub.ts`; registration builds one undici `Agent` per call class (`headersTimeout` and `bodyTimeout` from the table) and passes it as `init.dispatcher` on every upstream call (reads, `writeGate`, writes, stream). The table is scalable through a registration seam, so a hermetic test against a silent loopback upstream proves the read class is cut at its bound, the emulator take is not cut early, and a browser closing mid-write does not abort the upstream. The relay and Candybar seams move to `typeof import("undici").fetch`. Belsky level (`belsky-doctrine`): not just the emulator take but every call the module makes (and every future one) gets a class-bound Agent from the same table, and both modules that call loopback services share one fetch seam type.

## Boundaries & Constraints

**Always:**
- Module code lands on holocene `main` from a temporary worktree under `~/code/33GOD/holocene/.worktrees/` off `origin/main`; push to main, then remove the worktree and branch. Record holocene commits as `holocene_landed` in this spec.
- **Table.** Export `TIMEOUT_MS = { read: 4_000, history: 10_000, write: 25_000, slotForceRelease: 210_000, emulatorTake: 900_000, streamConnect: 10_000, streamBody: 45_000 }` as the one table (remove `READ_TIMEOUT_MS`; `streamBody` is 3 × the relay's 15 000 `upstreamKeepaliveMs`). Classes: `read`, `history` (`capacity`/`utilisation`/`history`), `write`, `slotForceRelease`, `emulatorTake`, `stream` (headers `streamConnect`, body `streamBody`). Read/write class assignment stays as 15.1/15.3 chose it.
- **Agents.** `registerMobileDeployHubRoutes(app, { timeoutMs?: Partial<typeof TIMEOUT_MS> })` merges the seam over `TIMEOUT_MS` and builds one `new Agent({ headersTimeout, bodyTimeout, connectTimeout: min(headersTimeout, 10_000) })` per class (`Agent` from `undici`). Every upstream `fetchImpl` call passes its class's Agent as `init.dispatcher`; the agents close in an `onClose` hook. Return `{ writeGate, agents }` so tests can check identity.
- **No other bound.** Upstream reads and writes carry no `AbortSignal`: the Agent's timeouts are the bound, so the silent-upstream test proves them. Writes are never tied to the browser request (no signal from `request.raw`).
- **Errors.** `describeError` maps an error, or its `cause`, with code `UND_ERR_HEADERS_TIMEOUT` or `UND_ERR_BODY_TIMEOUT` to `timed out after <class ms>ms`, as it does `TimeoutError`/`AbortError`. A write whose cause is a connect-phase code (the existing list plus `UND_ERR_CONNECT_TIMEOUT`) is 502 `MDH_HUB_DOWN`; any other failure after the request was handed to undici, including a headers or body timeout, is 504 `MDH_UNKNOWN` with `the write may have applied; …`. Reads keep 15.2's down/last-good handling.
- **Id.** The 15.3 rule stays and is re-pinned: lease `id` matches `^[le]-[0-9a-f]{12}$`, an emulator take needs `e-`, any other shape 400 `MDH_USAGE` with no hub call, a valid one forwarded byte-for-byte unchanged.
- **Relay.** `sse-relay.ts`: `RelayFetch = typeof import("undici").fetch`; `RelayOptions` gains optional `dispatcher?: import("undici").Dispatcher`, passed as `init.dispatcher` when set. The hub module passes its `stream` Agent; Candybar passes none (its wire behaviour and tests unchanged apart from fake casts). Drop the module's `as unknown as RelayFetch` cast.
- **Candybar.** `candybar.ts`'s `Fetch` alias becomes `typeof import("undici").fetch` and its default becomes undici's `fetch`; no dispatcher, no other change. Test fakes cast to the new type (`as unknown as …`) where the global-`fetch` cast no longer typechecks.
- **Hub doc.** In `docs/hub-api-contract.md` `## The Holocene module` (stays last, no table, no `###`, no `` `GET /…` `` backtick module routes), add sentences that: each module call class has its own bound and the browser closing never aborts a forwarded write; a write that times out after it was sent answers 504 `MDH_UNKNOWN`, meaning it may have applied (the `HUB_API_UNKNOWN` meaning), and the page resolves it from the board and never repeats it; the page mints a fresh `l-`/`e-` id per submit, so a repeat can never take a second Lease. Pin them in `tools/hub-api/contract.test.mjs`.
- Tests hermetic: inject `fetchImpl`/`baseUrl`; transport tests use `node:http` on `127.0.0.1` port 0 (never 8794) and close it.

**Never:**
- No change to write bodies, the allowlist, identity/`ownHolders`, read projections, last-good serving, the relay's frame/ping/silence/resume logic or Candybar's timings; no new dependency (undici ^8.14.0 is already in `apps/api/package.json`); no global `fetch` given an npm `Agent`; no `setGlobalDispatcher`.
- No hub code, route, shape or error-code change; `contract` stays 1; no page/web change; no Traefik/compose change.
- Never restart `holocene-api.service` by hand; no `--no-verify`/`GIT_GUARD_OFF`; never write `sprint-status.yaml`.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Read cut | silent loopback upstream on `/resources` (never answers), `timeoutMs` `{read: 150}`, no last good | 502 `MDH_HUB_DOWN`, detail `timed out after 150ms`, answered well before the emulator bound | — |
| Take not cut early | `/health` answers contract 1; `POST /leases` answers 200 after ~6× the read bound; `{read: 150, write: 150, emulatorTake: 3000}`; `e-` id with `resource: "emulator"` | 200 with the hub's body | — |
| Plain write cut after send | `POST /leases/l-…/release` silent; `{write: 150}` | 504 `MDH_UNKNOWN`, detail starts `the write may have applied; timed out after 150ms` | never `MDH_HUB_DOWN` |
| Browser leaves mid-write | client destroys its socket after the upstream has the full body; upstream answers 300 ms later | upstream request not aborted (its response `finish`es, no early `close`) | — |
| Connect refused | `baseUrl` at a closed loopback port | write 502 `MDH_HUB_DOWN` | — |
| Dispatcher per class | fake `fetchImpl` capturing `init` | read→`agents.read`, capacity/utilisation/history→`agents.history`, `writeGate`→`agents.read`, write→`agents.write`, `emulator-3` force-release→`agents.slotForceRelease`, `e-` lease→`agents.emulatorTake`, stream→`agents.stream`; no `init.signal` on reads/writes | — |
| Table | import | `TIMEOUT_MS` deep-equals the table above | — |
| Bad id | `id: "l-ABC"`, `"x-0123456789ab"`, `"l-0123456789abc"`, emulator take with `l-` | 400 `MDH_USAGE`, no fetch | — |
| Valid id | `l-0123456789ab` | forwarded body `id` identical | — |
| Hub doc drift | section loses a 15.5 sentence | `contract.test.mjs` fails naming it | — |

</intent-contract>

## Code Map

- `holocene/apps/api/src/mobile-deploy-hub.ts` (308 lines on de9a5bd) -- `READ_TIMEOUT_MS`/`TIMEOUT_MS` :6-7 (merge into one table); `Read.timeout` type :103 (`keyof typeof READ_TIMEOUT_MS` → class name); `BuiltWrite.timeout` :162 and class choice :192 (keep); `Options` :194 (add `timeoutMs`); `fetchImpl` default :197 (undici `fetch`, keep); `read()` :202-209 uses `AbortSignal.timeout` (→ dispatcher by class); `writeGate` :210-216; write fetch :246 (`signal` → `dispatcher`), error mapping :250-254; read loop timeouts :283, :297; relay registration :302-306 (drop cast, pass `dispatcher: agents.stream`); return :307.
- `holocene/apps/api/src/sse-relay.ts` (126 lines) -- `RelayFetch` :9-14 (→ undici fetch type); `RelayOptions` :16-23 (add `dispatcher`); `describeError` :27-34 (undici timeout codes); fetch call :103-105 (add `dispatcher`); `Readable.fromWeb` cast :117 may need adjusting for undici's body type.
- `holocene/apps/api/src/candybar.ts` -- `type Fetch = typeof fetch` :163 (→ undici); defaults `?? fetch` :826, :952, :1089 (→ undici `fetch` import); relay creation passes no dispatcher.
- `holocene/apps/api/src/mobile-deploy-hub.test.ts` (481 lines) -- `fake`/`setup` :9-16; write test mocking `AbortSignal.timeout` and asserting `init.signal` :129-138 (→ assert `init.dispatcher === agents[class]`, no signal); timeout-detail test :288-298; table assertion :314-315; stream tests :410-480.
- `holocene/apps/api/src/sse-relay.test.ts` :12, :75, :201 and `candybar*.test.ts` `as typeof fetch` casts -- adjust only as typecheck requires.
- `holocene/apps/api/package.json` -- `undici ^8.14.0` present (8.14.1 installed); test list already includes both test files. Read-only.
- `node_modules/.pnpm/undici@8.14.1/node_modules/undici/types/client.d.ts:42-50` -- `headersTimeout`, `connectTimeout`, `bodyTimeout` options. Read-only.
- `docs/hub-api-contract.md:1031-1041` -- `## The Holocene module`; extend. `:837` defines `HUB_API_UNKNOWN`.
- `tools/hub-api/contract.test.mjs:699` -- the Holocene section test; extend.

## Tasks & Acceptance

**Execution:**
- `holocene/apps/api/src/sse-relay.ts` -- undici seam type, optional `dispatcher`, undici timeout codes in `describeError`.
- `holocene/apps/api/src/mobile-deploy-hub.ts` -- one table, per-class Agents from the `timeoutMs` seam, dispatcher on every call, no AbortSignals, write error mapping, agents closed on app close, `{writeGate, agents}` returned.
- `holocene/apps/api/src/candybar.ts` -- `Fetch` alias and default to undici `fetch`.
- `holocene/apps/api/src/mobile-deploy-hub.test.ts` -- one hermetic test per I/O row; loopback rows use a real `node:http` server on port 0 with undici's real `fetch` (no fake) and scaled `timeoutMs`; update the dispatcher/table assertions.
- `holocene/apps/api/src/sse-relay.test.ts`, `candybar*.test.ts` -- fake casts only, as typecheck requires.
- `docs/hub-api-contract.md`, `tools/hub-api/contract.test.mjs` -- the Hub doc sentences and their pins.

**Acceptance Criteria:**
- Given holocene main after the push, when CI and Deploy Web/API ran on the landed commit, then both concluded `success`.
- Given the deployed module, when `/api/modules/mobile-deploy-hub/health` and `/status` are requested through the Next listener inside `holocene-web`, then both answer 200 with `source.value: "live"` (reads work through the Agents).
- Given a free Linux Resource on the live hub, when a 60 s lease with a fresh `l-` id is POSTed through the Next listener with `X-Forwarded-User: jaradd@gmail.com` and then released through the module, then both answer 200 (writes work through the Agents).
- Given this repo after the story, when `mise run check` runs, then it passes.

## Spec Change Log

## Review Triage Log

### 2026-12-10 — Review pass
- verdicts: 16 findings — high 0, medium 0, low 12, false 4, maybe-false 0
- findings:
  - `[low]` `[reject]` (blind) `bodyTimeout` is idle time between chunks, so an upstream that drips a byte inside each bound keeps a call open past its class bound — real (reproduced by the verification-gap layer), but the hub writes each answer in one `res.end` after the outcome and the page never places a wait, so a drip never meets everyday use; a total deadline beside the Agent adds a second timer the spec removed on purpose (Design Notes).
  - `[low]` `[reject]` (blind) Connect, header and body phases add, so a write could take ~10 s + 25 s + 25 s — real in principle, but the hub is on loopback (connect is instant or refused, the body follows headers in one write); fixing needs a cross-phase budget, more than a direct correction.
  - `[low]` `[patch]` (blind) The contract's "fresh id per submit, so a repeat can never take a second Lease" is wrong: a fresh id is a new Lease — fixed: the sentence now says the module forwards the page-minted id unchanged, so a repeat of the same id and holder can never take a second Lease (AD-48 wording); `contract.test.mjs` pin updated.
  - `[low]` `[patch]` (blind) The contract states unbuilt page behaviour ("the page resolves it from the board") as fact — fixed in the same paragraph: "a page client must resolve it from the board and never repeat it"; pin updated.
  - `[low]` `[reject]` (blind) Overriding `streamConnect`/`streamBody` larger is cut short by the relay's fixed 10 s connect timer and 3 × 15 s silence — true only through the test-only seam; production values equal the relay's (10 s, 45 s); plumbing them through adds parameters to the shared relay for no live caller.
  - `[low]` `[reject]` (blind) The closed-port test hits `writeGate` first, so it never exercises the write-phase connect mapping — true; the matrix row's outcome (502 `MDH_HUB_DOWN`) holds, and the write-phase mapping (`ECONNREFUSED`, `UND_ERR_CONNECT_TIMEOUT`) is pinned by the fake-transport test; refusing only the second connection needs a stateful server, more than a direct fix.
  - `[false]` `[reject]` (blind) The body-timeout mapping has no real-transport proof — the bad outcome does not occur: a real undici 8.14.1 body stall throws `TypeError: terminated` with `cause.code` `UND_ERR_BODY_TIMEOUT` (checked against a loopback server), exactly the shape the fake injects and `describeError`/the write mapping handle.
  - `[low]` `[reject]` (edge) Dripping chunks avoid the body inactivity timeout — same root cause and reasoning as the first blind row.
  - `[low]` `[reject]` (edge) `streamConnect` above 10 s is cut by the relay's hard-coded timer — same root cause and reasoning as the stream-override blind row.
  - `[low]` `[patch]` (edge) Repeating a timed-out lease with a fresh id can create a second Lease — same root cause as the fresh-id doc row; fixed by the same rewording (the id is minted before the submit and reused, never re-minted for a repeat).
  - `[low]` `[patch]` (verification-gap) Nothing proves the emulator-take and slot force-release classes are cut at their bound — fixed in holocene 40daa41: a silent loopback upstream with `timeoutMs {emulatorTake: 400, slotForceRelease: 400}` answers both an `e-` take and an `emulator-3` force-release 504 `MDH_UNKNOWN` with `timed out after 400ms`.
  - `[low]` `[reject]` (verification-gap, other) Header/body inactivity timeouts are not a total bound — same root cause and reasoning as the first blind row.
  - `[false]` `[reject]` (intent) The bound is enforced by Holocene's proxy, not by the hub — the intended reading is AD-65's: the module keeps the upstream leg open for the hub's own bound (emulator take 900 s, above the hub's 390 s) so the hub ends the call; the browser no longer can. No hub-side deadline was intended.
  - `[low]` `[reject]` (intent) Phase limits, not one end-to-end deadline — same root cause and reasoning as the first blind row.
  - `[false]` `[reject]` (intent) The contract's page sentences are only doc-tested — by design: the page is Epic 16 (Story 16.4 owns the lost-answer handling); the contract text is what every hub client codes against, and its fresh-id wording is fixed above.
  - `[false]` `[reject]` (intent) The `awaiting-operator` condition cannot be assessed from the diff — no acceptance criterion needs a human outside the repo: the live checks ran through the Next listener inside `holocene-web`, so the story finishes `done`.

## Design Notes

The Agent is the bound, not a signal, because the hub writes no header until the outcome: `headersTimeout` is exactly "how long the hub may take", and undici's 300 s default is what cut a 390 s boot. Keeping `AbortSignal.timeout` beside it would let the test pass even if the Agent were wrong, so it goes. `bodyTimeout` is idle time between chunks; the hub sends its JSON in one write, so a total cap adds nothing. Agents are built per registration (not module-level) so the scaled seam yields real Agents and app close frees their sockets.

Loopback test shape (sketch):

```ts
const hub = createServer((req, res) => { if (req.url === "/health") return res.end(JSON.stringify({ contract: 1 })); /* else stay silent or answer late */ });
await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
registerMobileDeployHubRoutes(app, { baseUrl: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`, timeoutMs: { read: 150, write: 150, emulatorTake: 3000 } });
```

## Verification

**Commands:**
- `cd <holocene worktree>/apps/api && node --import tsx --test src/mobile-deploy-hub.test.ts src/sse-relay.test.ts src/candybar.test.ts` -- expected: all pass
- `cd <holocene worktree> && pnpm --filter "./packages/*" build && pnpm --filter @holocene/api typecheck && pnpm lint && pnpm --filter @holocene/api test` -- expected: exit 0, 0 fail
- `gh run list -R delorenj/holocene --commit <landed sha>` -- expected: CI and Deploy Web/API `success`
- `docker exec holocene-web node -e 'fetch("http://localhost:3001/api/modules/mobile-deploy-hub/health").then(r=>r.text()).then(console.log)'` -- expected: 200, `source.value` `live`
- `node --test tools/hub-api/contract.test.mjs` then `mise run check` (this repo) -- expected: pass

## Auto Run Result

Status: done

**Summary.** Every hub call Holocene's `mobile-deploy-hub` module makes is now bounded by its call class, not by undici's 300 s defaults and not by the browser. `mobile-deploy-hub.ts` exports one table, `TIMEOUT_MS` (read 4 s, history 10 s, write 25 s, slot force-release 210 s, emulator take 900 s, stream connect 10 s, stream body 45 s); registration builds one undici `Agent` per class (`headersTimeout`, `bodyTimeout`, `connectTimeout ≤ 10 s`), passes it as `init.dispatcher` on every read, `writeGate`, write and the stream, and closes them with the app. Upstream calls carry no `AbortSignal`, so a forwarded write is never tied to the browser leg; a write cut after it was sent (headers or body timeout) is 504 `MDH_UNKNOWN` "may have applied", a connect-phase failure (now including `UND_ERR_CONNECT_TIMEOUT`) is 502 `MDH_HUB_DOWN`. `sse-relay.ts` and `candybar.ts` take `typeof import("undici").fetch` (Candybar defaults to undici's `fetch`, no dispatcher); the relay takes an optional `dispatcher`, which only the hub module passes. The page-minted `l-`/`e-` id rule from 15.3 is re-pinned with extra bad shapes. Hub side: `## The Holocene module` states the per-class bounds, that the browser closing never aborts a forwarded write, the `MDH_UNKNOWN` meaning, and the forwarded-unchanged id rule, pinned in `contract.test.mjs`. Belsky level (`belsky-doctrine`): not just the emulator take but every module call, and every future one, gets a class-bound Agent from the one table, and both loopback-service modules share one fetch seam type.

**Files changed (holocene, main `40daa41`; commits d31befb, 40daa41).**
- `apps/api/src/mobile-deploy-hub.ts` — one table, `timeoutMs` seam, per-class Agents, dispatcher on every call, write error mapping, `{writeGate, agents}` returned.
- `apps/api/src/sse-relay.ts` — undici seam type, optional `dispatcher`, undici header/body timeout codes in `describeError`.
- `apps/api/src/candybar.ts` — `Fetch` alias and default moved to undici's `fetch`.
- `apps/api/src/mobile-deploy-hub.test.ts` — dispatcher per class, table, bad ids, loopback tests: read cut at its bound, emulator take not cut early, plain write cut → `MDH_UNKNOWN`, browser disconnect leaves the upstream finishing, closed port → `MDH_HUB_DOWN`, long classes cut at their bound.
- `apps/api/src/sse-relay.test.ts`, `candybar*.test.ts` — fake casts only.

**Files changed (mobile-deploy-hub).**
- `docs/hub-api-contract.md` — one paragraph in "The Holocene module" on class bounds, browser disconnect, `MDH_UNKNOWN`, and the id rule.
- `tools/hub-api/contract.test.mjs` — pins those sentences.
- This spec.

**Review.** 16 findings: low 12, false 4. Patched (3 entries, all low): the contract's fresh-id sentence [blind + edge] and its page-behaviour phrasing [blind], both reworded; a loopback test proving the emulator-take and slot force-release classes are cut at their bound [verification-gap] (40daa41). Deferred: none. Rejected low: drip-fed bodies outrun the idle `bodyTimeout` [blind, edge, verification-gap, intent] (the hub answers in one write and the page never waits; a second timer is what the design removed); phases add up [blind] (loopback); stream overrides cut by the relay's fixed timers [blind, edge] (test-only seam, production values equal); closed-port test goes through `writeGate` [blind] (outcome holds; mapping pinned by the fake test). Rejected false: body-timeout transport shape (real undici matches the fake), hub- vs proxy-owned bound (AD-65's reading), doc-only page sentences (Epic 16 owns the page), awaiting-operator (nothing owed). Follow-up review: `false` — patched counts high 0, medium 0, low 3 entries.

**Verification.** Holocene on `40daa41`: `node --import tsx --test src/mobile-deploy-hub.test.ts src/sse-relay.test.ts src/candybar.test.ts` 56/56; `pnpm --filter @holocene/api typecheck` exit 0; full API `pnpm test` 918 tests, 916 pass, 0 fail; CI and Deploy Web/API `success` on both d31befb and 40daa41. Live through the Next listener inside `holocene-web` after the deploy: `/health` and `/status` answer 200 with `source.value: "live"`; a 60 s `s24` lease `l-e993fbc08358` and its release went through the module (hub history 2026-12-10T05:32:59Z, `actor {holder: "jaradd@gmail.com", via: "control-surface"}`). Hub: `node --test tools/hub-api/contract.test.mjs` 39/39; `mise run check` exit 0 (2829 tests, 2827 pass, 0 fail, 2 skipped). Matrix audit: every I/O row has a passing covering test (dispatcher row uses `emulator-2` for the slot class; hub-doc row by `contract.test.mjs`).

**Residual risks.** Class bounds are per phase (connect, headers, body idle), not one wall-clock deadline: a hub that drip-fed a body could hold a call longer (rejected above; the hub never does). The relay keeps its own 10 s connect timer and 3 × keepalive silence, so the `streamConnect`/`streamBody` seam values only reach the Agent. The page's lost-answer handling is Epic 16. No operator action is owed.
