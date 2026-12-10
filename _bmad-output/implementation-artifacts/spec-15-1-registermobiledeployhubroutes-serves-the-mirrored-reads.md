---
title: 'Story 15.1: registerMobileDeployHubRoutes serves the mirrored reads'
type: 'feature'
created: '2026-12-09'
status: 'done'
baseline_revision: '04e78601ff505057aa0785dadda0b08257019b0e' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: '1bac74ea60bca873185a4bc6a3e7335554e6b8f3' # holocene origin/main at story start; the code lives in ~/code/33GOD/holocene
holocene_landed: 'e1c8a753710ffaf62943b50d9d0d684567767364' # holocene main after this story (64a6565 module, tests, server.ts, undici; e1c8a75 review patches); CI and Deploy Web/API green on both
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-15-context.md'
  - '{project-root}/docs/hub-api-contract.md'
warnings: ['oversized']
deferred:
  - summary: >-
      The shared SSE relay ignores write backpressure, so a browser that reads the hub stream slower than the hub sends buffers without bound in the Holocene API and the hub's own 8 MiB slow-client cut never fires.
    evidence: |-
      sse-relay.ts withPings() calls out.write(frame) on every upstream "data" event and never pauses the source when write() returns false, so the relay drains the hub at full speed while the PassThrough grows. The hub disconnects a client only when more than 8 MiB is buffered on its own socket, which the relay never lets happen. Pre-existing in the relay (Candybar's schedule stream behaves the same since 14.1); Story 15.1 reuses it unchanged as its spec requires. Real exposure is small (one operator viewer, status frames of a few KiB, one frame per change). Fix in sse-relay.ts: pause the source on a false write and resume on "drain", or end the viewer past a byte bound. Reported by the blind and edge-case layers.
    location: >-
      holocene apps/api/src/sse-relay.ts withPings() (source "data" handler)
    severity: low
---

<intent-contract>

## Intent

**Problem:** The Control Surface page (Epic 16) must read the hub, but the Hub API listens on big-chungus loopback only and the Holocene web container cannot reach it; nothing in Holocene's API mirrors the hub's v1 reads today (`mobile.ts` only shells out to the old snapshot CLI).

**Approach:** Add one Holocene API module, `apps/api/src/mobile-deploy-hub.ts`, exporting `registerMobileDeployHubRoutes(app, {fetchImpl, baseUrl, pingMs, ownHolders})`. It mirrors the hub GET routes the page uses through a declarative read table (one row per mirrored read: module path, upstream path, timeout class, query builder, payload key), relays `/stream` through the shared `createSseRelay`, and is registered in `server.ts`. Belsky level: every hub read the page needs is one table row — a later read (or Story 15.2's projections and degrade) is a row change, not a new handler.

## Boundaries & Constraints

**Always:**
- Code in `~/code/33GOD/holocene` only, made in a temporary worktree under `holocene/.worktrees/` off `origin/main`, pushed to holocene main (its deploy, which restarts `holocene-api.service`). Remove the worktree and its branch after landing.
- Routes are exactly `GET /api/modules/mobile-deploy-hub/{health,status,stream,discovery,resources,pools,capacity,utilisation,history,leases/:id}`; the module registers nothing outside that prefix.
- The upstream base is `opts.baseUrl ?? process.env.MOBILE_DEPLOY_HUB_API_URL ?? "http://127.0.0.1:8794"`, resolved once at registration (trailing `/` trimmed); a later env change has no effect.
- `fetchImpl` is typed `typeof import("undici").fetch` and defaults to undici's `fetch`; `apps/api/package.json` gains `"undici": "^8.14.0"` as its only new dependency, with `pnpm-lock.yaml` updated by `pnpm install`.
- A successful read answers 200 `{source, <key>}` with `Cache-Control: no-store`, where `source` is the Candybar source shape `{name: "mobile-deploy-hub/<key>", value: "live", ageSeconds: 0, down: false}`. Keys: `health`, `status`, `discovery`, `resources`, `pools`, `capacity`, `utilisation`, `history`, `lease`. The hub body (a JSON object) is carried unchanged for every key.
- `status` is the hub document verbatim, after two checks: `contract === 1`, and the top-level keys `format` (=== 1), `checked_at` (string), `hosts` (object) and `registry` (object) present. A failed check is 502 `MDH_CONTRACT` (reason `unsupported-contract` or `bad-document`). Unknown top-level keys pass through.
- `capacity` and `utilisation` take `window` ∈ {1, 7, 14, 30} (days, required) and send `to` = the module clock floored to the minute (ISO) and `from` = `to − window` days. `capacity` also forwards one of `pool` or `resource` when given (single string, 1–64 chars); nothing else.
- `history` forwards only `resource, pool, claimant, repo, from, to, cursor, limit`, each a single non-empty string; other keys are dropped; a repeated allowlisted key is 400 `MDH_USAGE` (reason `bad-query`).
- `leases/:id` takes only the hub's lease-id shape `^[a-z0-9][a-z0-9-]{0,63}$` (else 400 `MDH_USAGE`, reason `bad-id`) and forwards it URI-encoded.
- Errors are problem+json `{type: "urn:holocene:mobile-deploy-hub:problem:<code>", title, status, detail, code, exit, reason}`. A hub problem (non-2xx with a JSON object body) passes through with its own status and body unchanged. A hub that throws, times out, or answers non-JSON or a non-object is 502 `MDH_HUB_DOWN` (exit 1, reason `hub-down`) with the cause in `detail`. A module refusal never calls the hub.
- Read timeouts per class, exported as `READ_TIMEOUT_MS = {read: 4000, history: 10000}` (`capacity`, `utilisation`, `history` use `history`), applied with `AbortSignal.timeout` (Story 15.5 moves them to undici Agents).
- `/stream` uses `createSseRelay` with `upstreamKeepaliveMs: 15_000` (so 45 s of upstream silence closes it), `pingFromKeepalive: true`, `pingMs`, and `renderError` answering 502 `MDH_HUB_DOWN` as problem+json. The relay already forwards `Last-Event-ID`/`?after`.
- `ownHolders` is accepted and defaults to the exported `DEFAULT_OWN_HOLDERS = {"jaradd@gmail.com": ["delorenj@big-chungus", "delorenj@mommymac.local"]}`; no read uses it yet (Story 15.4).
- Tests are hermetic: every test injects `fetchImpl` and `baseUrl` (the default-URL test injects a fake fetch and only inspects the URL string), never opens 127.0.0.1:8794, and `src/mobile-deploy-hub.test.ts` is added to `apps/api/package.json` `scripts.test`. Stream tests use an ephemeral loopback Fastify listener for the module only.
- `pnpm --filter @holocene/api typecheck`, `pnpm --filter @holocene/api test`, and the repo's `pnpm lint` and full CI green; CI and Deploy Web/API green on the pushed main commit.

**Never:**
- No writes (Story 15.3), no last-good/degrade/`down` serving or field projections (Story 15.2), no identity handling (Story 15.4), no undici `Agent` dispatchers or timeout seam (Story 15.5).
- No change to `sse-relay.ts`, `candybar.ts`, `mobile.ts`, the web app, the hub, Traefik or the platform compose. Never restart `holocene-api.service` by hand.
- No mention of `/hq` or DeloHQ in the new files (the dialect guard would select them).
- No `--no-verify` or `GIT_GUARD_OFF`; never revert anything on holocene main.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Status | hub `/status` `{format:1, contract:1, checked_at, hosts, registry, signals, extra}` | 200 `{source, status}`, `status` deep-equal to the hub body (extra kept) | none |
| Old contract | hub `/status` `contract: 2` | 502 `MDH_CONTRACT` reason `unsupported-contract` | problem+json |
| Bad document | hub `/status` without `hosts` | 502 `MDH_CONTRACT` reason `bad-document` | problem+json |
| Window | `capacity?window=7&pool=phone` at 12:34:56.789Z | upstream `/capacity?from=<to−7d>&to=<12:34:00.000Z>&pool=phone` | none |
| Bad window | `utilisation?window=3` or missing | 400 `MDH_USAGE` reason `bad-window` | hub never called |
| History | `history?resource=s26&junk=1` | upstream `/history?resource=s26` | repeated key → 400 `bad-query` |
| Lease read | `leases/l-0123456789ab` → hub 404 `HUB_LEASE_NOT_FOUND` | 404 with the hub's problem body unchanged | passthrough |
| Bad lease id | `leases/BAD%20ID` | 400 `MDH_USAGE` reason `bad-id` | hub never called |
| Hub down | fetch throws ECONNREFUSED / times out / non-JSON | 502 `MDH_HUB_DOWN` | detail names the cause |
| Stream | upstream frames + `: keepalive` | frames forwarded byte-for-byte, keepalive becomes `event: ping`, `Last-Event-ID` forwarded | upstream refused → 502 `MDH_HUB_DOWN` |
| Env once | env set to A, register, env set to B, read | upstream URL starts with A | none |

</intent-contract>

## Code Map

- `holocene/apps/api/src/sse-relay.ts` -- `createSseRelay(app, {fetchImpl: RelayFetch, upstreamKeepaliveMs, pingFromKeepalive, renderError, pingMs})` returns `(request, reply, upstreamUrl)`; validates `Last-Event-ID` then `?after` (`^[\w-]{1,64}$`, hub ids `<12hex>-<seq>` pass); 10 s connect bound; silence = 3× keepalive. Reuse as-is; adapt the undici fetch to `RelayFetch` with a cast at the call site.
- `holocene/apps/api/src/candybar.ts` -- the template: `CandybarSource` type (line ~143), `getJson` (~166, problem-aware text-then-JSON read), `isRecord/str/num/stamp` (~189), `registerCandybarRoutes` (~1088) and its relay wiring (~1385). Do not edit; copy patterns.
- `holocene/apps/api/src/event-stream.ts` -- `streamHeaders(reply)` (used by the relay).
- `holocene/apps/api/src/server.ts:67-73` -- route registration block; add `registerMobileDeployHubRoutes(app);` beside `registerMobileRoutes` with a one-line comment.
- `holocene/apps/api/src/mobile.ts` -- the older HOLOC-25 snapshot reader at `/api/modules/mobile/devices`; unrelated, untouched.
- `holocene/apps/api/package.json` -- `scripts.test` explicit file list; `dependencies`.
- `holocene/apps/api/src/candybar-schedule.test.ts:40-60,170-210` -- fake fetch helper and ephemeral-listener stream test pattern to copy.
- `holocene/apps/web/next.config.mjs:29` -- `/api/modules/:path*` already rewrites to the API; no web change needed.
- `holocene/.github/workflows/ci.yml`, `deploy-web.yml` -- CI (`pnpm install --frozen-lockfile`, build packages, lint, typecheck, test on self-hosted) and the deploy that restarts the API on push to main.
- mobile-deploy-hub `docs/hub-api-contract.md` -- routes table, Health/Status/StreamFrame/History/Utilisation/Capacity/Lease/Problem shapes, the non-binding "For the v1c module" note (module id `mobile-deploy-hub`, env `MOBILE_DEPLOY_HUB_API_URL`).
- mobile-deploy-hub `tools/device/emulator.mjs:358` -- `LEASE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/`, the id shape `leases/:id` accepts.

## Tasks & Acceptance

**Execution:**
- `holocene/apps/api/src/mobile-deploy-hub.ts` -- new: `READ_TIMEOUT_MS`, `DEFAULT_OWN_HOLDERS`, `windowRange(windowDays, nowMs)` (pure, exported), the read table, `registerMobileDeployHubRoutes`, problem helper, status checks, stream relay -- the module.
- `holocene/apps/api/src/mobile-deploy-hub.test.ts` -- new: hermetic tests for every I/O matrix row, the prefix-only route set (Fastify `onRoute` hook), `windowRange`, the default base URL, and the stream relay on an ephemeral listener -- pins the contract.
- `holocene/apps/api/src/server.ts` -- import and register -- the live API serves the module.
- `holocene/apps/api/package.json` + `pnpm-lock.yaml` -- add `undici ^8.14.0`; append `src/mobile-deploy-hub.test.ts` to `scripts.test` -- dependency and explicit test list.

**Acceptance Criteria:**
- Given the API built from holocene main after this story, when `registerMobileDeployHubRoutes` is registered in `server.ts`, then every route it adds starts with `/api/modules/mobile-deploy-hub/` and its upstream is `MOBILE_DEPLOY_HUB_API_URL` (default `http://127.0.0.1:8794`) read once at registration.
- Given `apps/api/package.json`, when diffed against `holocene_baseline`, then `undici ^8.14.0` is the only new dependency and `src/mobile-deploy-hub.test.ts` is in `scripts.test`.
- Given every module test, when it runs, then it injects `fetchImpl` and `baseUrl` and no request reaches 127.0.0.1:8794.
- Given holocene main after the push, when CI and Deploy Web/API run on that commit, then both conclude `success`, and `curl -s 127.0.0.1:4000/api/modules/mobile-deploy-hub/health` on big-chungus answers `{source, health}` with `health.contract === 1`.

## Spec Change Log

## Review Triage Log

### 2026-12-09 — Review pass
- verdicts: 17 findings — high 0, medium 2, low 9, false 6, maybe-false 0
- findings:
  - `[false]` `[reject]` (blind) The lockfile is missing from the diff, so CI's frozen install fails — the review diff excluded `pnpm-lock.yaml` on purpose; holocene 64a6565 commits it (9 lines) and CI's `pnpm install --frozen-lockfile` passed on that commit.
  - `[low]` `[defer]` (blind) The relay ignores backpressure, so a slow stream viewer buffers without bound and the hub's 8 MiB cut never fires — real in `sse-relay.ts` `withPings`, pre-existing (Candybar shares it), relay changes are out of this story; deferred with evidence.
  - `[low]` `[reject]` (blind) A hub error status with a stalled body hangs the stream request — the relay's `upstream.text()` has no deadline after headers, but a viewer closing aborts it through `ctl`, and the hub writes whole problem bodies; unlikely, and the fix adds a timer to the shared relay.
  - `[low]` `[reject]` (blind) A malformed `Last-Event-ID` is dropped, so the client gets `ready` instead of `reset` — the relay's `^[\w-]{1,64}$` accepts every id the hub mints (`<12hex>-<seq>`), so only a client sending an id it never received meets this, and `ready` still carries the whole absolute document; changing the shared relay is more than a direct correction.
  - `[low]` `[reject]` (blind) A browser abandoning a read does not cancel the upstream fetch — true, but every read is bounded at 4 s or 10 s and the hub reads are side-effect free; combining signals adds surface for negligible gain (Story 15.5 reworks the transport).
  - `[medium]` `[patch]` (blind) The route test does not verify each upstream path — fixed in holocene e1c8a75: the test now asserts the exact pathname of all nine reads, lease id included.
  - `[low]` `[reject]` (edge) Malformed `Last-Event-ID` yields `ready`, not `reset` — same claim and refutation as the blind finding above.
  - `[low]` `[defer]` (edge) Slow SSE client buffers without bound — same root cause as the deferred blind finding; shares its deferred entry.
  - `[low]` `[patch]` (edge) `undici ^8.14.0` needs Node >=22.19.0 but `apps/api` declares `>=22.13.0` — fixed in e1c8a75: `engines.node` is `>=22.19.0`.
  - `[medium]` `[patch]` (verification-gap) Mirrored route tests do not verify their upstream paths — same root cause as the blind path finding; fixed by the same e1c8a75 assertion.
  - `[low]` `[patch]` (verification-gap) Nothing pins which timeout class each read uses — fixed in e1c8a75: a new test asserts `timed out after 4000ms` for health and `10000ms` for capacity, utilisation and history (the detail is derived from the same `READ_TIMEOUT_MS[row.timeout]` the signal uses; the real abort-on-silence test is Story 15.5's).
  - `[low]` `[reject]` (verification-gap) No test exercises the registration in production `server.ts` — `server.ts` has top-level side effects and is not importable in a unit test; the registration was verified live (`curl 127.0.0.1:4000/api/modules/mobile-deploy-hub/{health,status,capacity,stream}` after Deploy Web/API), and a deploy-workflow probe is Story 15.6's operator check, more than a direct correction here.
  - `[low]` `[reject]` (intent) Tests use a standalone Fastify, not the production server, and fake upstreams — same as the registration finding above; the live curl covers the end-to-end path.
  - `[false]` `[reject]` (intent) The status check is stricter than a presence-only key check — the spec's Always rule defines exactly these checks (`format === 1`, `checked_at` string, `hosts`/`registry` objects) and the epic context requires a top-level check; not a defect.
  - `[false]` `[reject]` (intent) The env/default test omits `baseUrl`, contrary to "every test injects baseUrl" — it must omit it to test the env and default resolution; it injects a fake `fetchImpl`, so nothing reaches 127.0.0.1:8794, which is the requirement's purpose.
  - `[false]` `[reject]` (intent) Upstream paths are not asserted — duplicate of the patched path finding (logged there); no separate defect.
  - `[false]` `[reject]` (intent) The patch carries no spec/sprint bookkeeping — those live in mobile-deploy-hub, not the holocene diff, and are written at finalize.

## Design Notes

The read table keeps the module one level up from "a status proxy": each row is `{path, upstream, key, timeout, query?(q, now) → URLSearchParams | problem}`, and one generic handler runs a row (validate query → fetch with its timeout → problem passthrough or `MDH_HUB_DOWN` → optional row `check` (status's contract/top-level check) → `{source, [key]: body}`). Story 15.2 adds per-row projection and last-good to that one handler.

```ts
const READS: Read[] = [
  { path: "health", upstream: () => "/health", key: "health", timeout: "read" },
  { path: "status", upstream: () => "/status", key: "status", timeout: "read", check: checkStatus },
  { path: "capacity", upstream: () => "/capacity", key: "capacity", timeout: "history", query: capacityQuery },
  ...
];
```

## Verification

**Commands:**
- `pnpm --filter @holocene/api typecheck` -- expected: exit 0
- `pnpm --filter @holocene/api test` -- expected: all pass, including `src/mobile-deploy-hub.test.ts`
- `pnpm lint && pnpm typecheck && pnpm test` (repo root, in the worktree) -- expected: exit 0
- `gh run list -R delorenj/holocene --commit <landed sha>` -- expected: CI and Deploy Web/API `success`
- `curl -s 127.0.0.1:4000/api/modules/mobile-deploy-hub/health` -- expected: `{"source":{...,"value":"live"},"health":{..."contract":1...}}`

## Auto Run Result

Status: done

**Summary.** Holocene's API now carries `registerMobileDeployHubRoutes(app, {fetchImpl, baseUrl, pingMs, ownHolders})` in `apps/api/src/mobile-deploy-hub.ts`, registered in `server.ts`. It mirrors the hub's GET routes the page uses under `/api/modules/mobile-deploy-hub/` (`health`, `status`, `stream`, `discovery`, `resources`, `pools`, `capacity`, `utilisation`, `history`, `leases/:id`) from one declarative read table, answering `{source, <key>}`. `status` passes the hub document verbatim after the contract and top-level checks (`MDH_CONTRACT` 502 otherwise); `capacity`/`utilisation` take `window` 1/7/14/30 with a minute-floored `to`; `history` forwards only its allowlisted keys; `leases/:id` takes only the hub's lease-id shape; hub problems pass through unchanged and an unreachable hub is `MDH_HUB_DOWN` 502; `/stream` rides the shared `createSseRelay` (15 s keepalive → ping, 45 s silence cut). The upstream is `MOBILE_DEPLOY_HUB_API_URL`, default `http://127.0.0.1:8794`, read once. Belsky level (`belsky-doctrine`): every hub read the page needs is one table row, so Story 15.2's projections and last-good serving land in one handler, not ten.

**Landed (holocene main).** `64a6565` feat: mirror mobile deploy hub reads; `e1c8a75` test: pin hub read paths and timeout classes. CI and Deploy Web/API `success` on both. Temporary worktree and branch removed.

**Files changed (holocene).**
- `apps/api/src/mobile-deploy-hub.ts` — new module: read table, query validation, problem shape, status checks, stream relay, `READ_TIMEOUT_MS`, `DEFAULT_OWN_HOLDERS`, `windowRange`.
- `apps/api/src/mobile-deploy-hub.test.ts` — new hermetic tests (6): route set + exact upstream paths + bodies, window/query validation, contract/problem/down cases, timeout classes, env-once/default URL, stream relay on an ephemeral listener.
- `apps/api/src/server.ts` — registers the module.
- `apps/api/package.json` + `pnpm-lock.yaml` — `undici ^8.14.0` (the one new dependency), test file in `scripts.test`, `engines.node >=22.19.0`.

**Files changed (mobile-deploy-hub).** This spec; `epic-15-context.md` (compiled epic context).

**Review.** 17 findings: 3 patched (upstream-path assertions [medium, two layers], timeout-class assertions [low], Node engines floor [low]); 1 deferred (relay backpressure, pre-existing in `sse-relay.ts`, two layers); 7 low rejected (stalled error body, malformed resume id ×2, read not cancelled on browser close, production-registration test ×2 — reasons in the triage log); 6 false. Follow-up review: `false` — patched counts high 0, medium 1 (one root cause), low 2.

**Verification.** `pnpm --filter @holocene/api typecheck` exit 0; `node --import tsx --test src/mobile-deploy-hub.test.ts` 6/6 pass (with `sse-relay.test.ts` and `candybar-schedule.test.ts`, 33/33 before the patch); full repo lint/typecheck/test green in CI on 64a6565 and e1c8a75. Live on big-chungus after deploy: `/api/modules/mobile-deploy-hub/health` → `source.value: "live"`, `health.contract: 1`, `hub_version: v1.2.73`; `/status` → `{source, status}` with the hub document; `/capacity?window=7` → minute-floored window; `/stream` → `text/event-stream`, `no-cache, no-transform`, `x-accel-buffering: no`, `retry: 3000` and hub frame ids.

**Residual risks.** Reads carry the hub body unprojected and have no last-good serving until Story 15.2. Read timeouts use `AbortSignal.timeout`; undici `Agent` header/body timeouts and the silent-upstream test are Story 15.5. Relay backpressure is deferred (above). No operator action is owed.
