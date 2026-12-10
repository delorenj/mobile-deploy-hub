---
title: 'Story 15.3: Page writes are an allowlist built server-side'
type: 'feature'
created: '2026-12-09'
status: 'done'
baseline_revision: '4dc8410964b7d7006dd0d2b530854024fc0c2d9e' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: 'aaae5b3589d1efd9b532d07e460cbc0a5a15a022' # holocene main after Story 15.2; the module code lives in ~/code/33GOD/holocene
holocene_landed: '67c854cb569083e721f6dbf3a10b575884298e57' # holocene main carrying this story: 29ba12b (writes), 0ee37f1 (matrix-audit tests), 67c854c (review patch)
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-15-context.md'
  - '{project-root}/docs/hub-api-contract.md'
warnings: ['oversized']
deferred:
  - summary: >-
      An emulator take's 900 s write class is bounded by undici's default dispatcher, whose 300 s headersTimeout can cut a boot that answers after five minutes.
    evidence: |-
      holocene apps/api/src/mobile-deploy-hub.ts forwards writes with the global undici fetch and AbortSignal.timeout(900_000) but no dispatcher, so undici's default Agent (headersTimeout 300 s) applies; the hub's emulator bound is the 360 s boot budget plus 30 s. Story 15.5's acceptance criteria own the fix (an undici Agent per call class with headersTimeout and bodyTimeout set, and the silent-upstream loopback test); this story's spec excludes dispatchers by that split.
    location: >-
      holocene/apps/api/src/mobile-deploy-hub.ts (write POST handler)
    severity: medium
---

<intent-contract>

## Intent

**Problem:** Holocene's `mobile-deploy-hub` module mirrors only reads, so the page cannot lease, extend, release, force-release, cancel or edit the Registry, and nothing guarantees that a page bug or a crafted request reaches only the hub write routes it should, with bodies the module built itself (AD-64, AD-48, AD-27, FR-25, FR-26). On the hub side the contract's "The Holocene module" section names only reads, so no hub developer learns which write behaviours the page relies on.

**Approach:** Holocene half: add one declarative write table to `apps/api/src/mobile-deploy-hub.ts` — the nine AD-64 routes, each with a body builder that copies only validated fields and adds the fixed ones — served by one POST handler: identity → path and body validation → `writeGate()` → forward → pass the answer through. Hub half: extend `## The Holocene module` in `docs/hub-api-contract.md` with the forwarded `POST` routes and the hub behaviours the writes rely on, pinned in `contract.test.mjs`. Belsky level (`belsky-doctrine`): every page write, not just one action, gets the same identity, gate, allowlist, refusal shape and timeout class from one handler; and every hub client, not just this module, reads the write door's obligations in the contract.

## Boundaries & Constraints

**Always:**
- Module code lands on holocene `main` from a temporary worktree under `~/code/33GOD/holocene/.worktrees/` off `origin/main`; push to main, then remove the worktree and branch. Record holocene commits as `holocene_landed` in this spec.
- **Routes** (all under `/api/modules/mobile-deploy-hub`, `Cache-Control: no-store`), each forwarding to the same hub path:

  | Module POST | Body the module builds (plus `actor` on every one) | Class |
  | --- | --- | --- |
  | `/leases` | `id`, `resource` xor `match`, `for_ms` (default 3 600 000), `why`, `holder`, `claimant_kind: "person"` | `e-` id: `emulatorTake` 900 s, else `write` 25 s |
  | `/leases/:id/extend` | `resource`, `for_ms`, `override: {why}` when given | `write` |
  | `/leases/:id/release` | `resource` | `write` |
  | `/leases/:id/force-release` (`:id` ≠ `emulator-<digits>`) | `resource`, `why` | `write` |
  | `/leases/emulator-<digits>/force-release` | `why` | `slotForceRelease` 210 s |
  | `/reservations/:runKey/force-release` | `name`, `why` | `write` |
  | `/requests/:id/cancel` | `resource`, `pool` when given, `why` when given | `write` |
  | `/registry/resources` | `kind`, `name`, `host`, `identity`/`capabilities`/`if_rev`/`why` when given | `write` |
  | `/registry/resources/:id` | `if_rev`, `name`/`capabilities`/`why` when given | `write` |
  | `/registry/resources/:id/retire` | `if_rev`, `why` when given | `write` |

- **Builders.** A body is a fresh object of validated fields; any other client key (`host`, `holder`, `actor`, `claimant_kind`, `wait_ms`, `require_reachable`, `id`/`lock`/`kind`/`host`/`identity` on an edit, `override.actor`, unknown keys) is dropped, never forwarded and never an error. Validation, else 400 `MDH_USAGE` (reason `bad-body`, `bad-id`, or `bad-<field>`): body a JSON object (absent = `{}`); `resource`, `match`, `pool`, `name` (reservation), `kind`, `name`, `host` (register) non-empty strings; `resource` and `match` exactly one on a lease; `for_ms`, `if_rev` safe integers (`for_ms` > 0, `if_rev` ≥ 0); `why` and `override.why` a string when present (emptiness is the hub's to refuse); `override` an object; `identity` an object of string values; `capabilities` an object of string / finite-number / boolean values (`null` too on an edit). Required: lease `id`, target, `why`; extend `resource`, `for_ms`; release and lease force-release `resource` (+ `why` on force-release); slot and reservation `why`; reservation `name`; cancel `resource`; register `kind`, `name`, `host`; edit and retire `if_rev`.
- **Ids.** Lease body `id` matches `^[le]-[0-9a-f]{12}$` and is forwarded unchanged; `resource: "emulator"` needs an `e-` id. Path ids (lease, request, Resource) match the hub id grammar `^[a-z0-9][a-z0-9-]{0,63}$`; a run key matches `^[A-Za-z0-9._-]{1,128}$`; else 400 `MDH_USAGE` `bad-id`, nothing sent.
- **No `host` on a Hold write.** Only register carries `host`: it is the new Resource's home (contract: required, `linux` or `mac`), not a Hold's routing; the AD-64 "no body carries `host`" rule is about Hold writes, which the Hub API routes itself.
- **Identity and actor.** Writes read `X-Forwarded-User`; absent or blank → 403 `MDH_NO_IDENTITY` (reason `no-identity`), nothing sent, `writeGate` not called. Every forwarded body carries `actor: {holder: <header verbatim>, via: "control-surface"}`; the lease body's `holder` equals `actor.holder`. Reads stay open.
- **Gate then forward.** After validation, `writeGate()` runs; its problem is answered as is. Then one `POST` to `${baseUrl}<hub path>`, `content-type: application/json`, bounded by its class (`AbortSignal.timeout`), never tied to the browser request.
- **Answers.** A hub JSON-object answer passes through with its status and body unchanged (`application/json` for 2xx, `application/problem+json` otherwise), extensions (`rev`, `repo`/`run`/`job`, `holder`, `retry`) included. A fetch that throws with cause code `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH` or `ENETUNREACH` → 502 `MDH_HUB_DOWN`; any other throw, a timeout, or a non-JSON / non-object answer → 504 `MDH_UNKNOWN` reason `unknown`, detail "the write may have applied; …". Module problems use 15.2's `problem()` shape (`type`, `title`, `status`, `detail`, `code`, `exit`, `reason`).
- **Timeout table.** Export one table holding the read classes and `write: 25_000`, `slotForceRelease: 210_000`, `emulatorTake: 900_000`; `READ_TIMEOUT_MS`'s values stay as they are.
- **Hub doc.** `## The Holocene module` stays last, with no table and no `###`. It adds: the forwarded routes as `` `POST /path` `` (the nine of the table above, as written in the Routes table); every forwarded body carries `actor` `{holder, via: "control-surface"}` with `holder` the signed-in person; no Hold body carries `host`; the Reservation cancel names its lock by `name`; `why` is forwarded as given so the hub's own refusal of an empty one reaches the page; hub problems pass through unchanged.
- Tests hermetic: holocene injects `fetchImpl`/`baseUrl`; hub tests read only the document and `lock.mjs`'s `ACTOR_VIA`.

**Never:**
- No `ownHolders` logic or "own" computation (15.4); no undici `Agent`/dispatcher or silent-upstream loopback test (15.5); no queued lease waits; no page/web change, no `sse-relay.ts`/`candybar.ts`/`mobile.ts`/Traefik/compose change; no new dependency.
- No change to the read routes' behaviour or to `writeGate`'s; no hub code, route, shape or error-code change; `contract` stays 1; no `contract-freeze.json` change.
- No module-side holder check, no retry of a write, no mention of `/hq` or DeloHQ; never restart `holocene-api.service` by hand; no `--no-verify`/`GIT_GUARD_OFF`; never write `sprint-status.yaml`.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Lease | user `j@x`, `{resource:"s24", id:"l-0123456789ab", why:"qa", host:"mac", wait_ms:5, holder:"evil", require_reachable:true, junk:1}` | hub gets exactly `{id, resource:"s24", for_ms:3600000, why:"qa", holder:"j@x", claimant_kind:"person", actor:{holder:"j@x", via:"control-surface"}}`; its 200 Lease passes through | — |
| Emulator take | `{resource:"emulator", id:"e-…", why}` / same with `l-` id | forwarded with the 900 s class / 400 `MDH_USAGE` `bad-id`, nothing sent | — |
| Bad lease id | `id:"L-1"`, missing id, `resource` and `match` both | 400 `MDH_USAGE`; no fetch | — |
| No identity | any write without `X-Forwarded-User` (or blank) | 403 `MDH_NO_IDENTITY`; no fetch, no gate | — |
| Gate refuses | hub `/health` contract 2 / down | 502 `MDH_CONTRACT` / `MDH_HUB_DOWN`; the write is not sent | — |
| Refusal | hub 409 `HUB_REGISTRY_CONFLICT` with `rev: 7` on an edit | 409, body deep-equal to the hub's | — |
| Job refusal | hub 409 `HUB_FORCE_RELEASE_JOB` with `repo`, `run`, `job` | passes through unchanged | — |
| Empty why | force-release, reservation cancel, extend override with `why: ""` | forwarded with `why: ""`; hub 400 `HUB_USAGE` `no-why`/`bad-override` passes through | — |
| Slot | `POST leases/emulator-2/force-release {why, resource:"x"}` | hub gets `{why, actor}` only, slot class | — |
| Reservation | `POST reservations/delorenj--app--123/force-release {name:"mac-ios", why}` | hub gets `{name, why, actor}` | — |
| Cancel | `{resource:"phone", pool:"phone", host:"linux"}` | hub gets `{resource, pool, actor}`; no `host` | — |
| Register | `{kind:"phone", name:"pixel", host:"linux", identity:{model:"P8"}, capabilities:{nfc:true}, if_rev:3, rev:9}` | hub gets those five fields + `actor`; `rev` dropped | bad `capabilities` value → 400 |
| Edit / retire | edit `{if_rev:4, name:"p2", kind:"x", identity:{}}`; retire `{}` | edit forwards `{if_rev, name, actor}`; retire without `if_rev` → 400 `MDH_USAGE` | — |
| Lost answer | write fetch times out / ECONNRESET / 200 non-JSON | 504 `MDH_UNKNOWN` | never retried |
| Not sent | write fetch throws ECONNREFUSED | 502 `MDH_HUB_DOWN` | — |
| Hub doc drift | a `POST /…` named in the section is not a Routes row, or one of the nine is missing | `contract.test.mjs` fails naming it | — |

</intent-contract>

## Code Map

- `holocene/apps/api/src/mobile-deploy-hub.ts` (207 lines on aaae5b3) -- `READ_TIMEOUT_MS` :6; `Problem`/`problem()` :15-18, `usage`/`down`/`badDocument` :19-21; `isRecord`/`str`/`num`/`bool` :22-26 (reuse for validation); `Options` :140; registration :141 (`baseUrl`, `fetchImpl`, `void ownHolders` :145 stays for 15.4); `read()` :147-154 (GET only; writes need their own POST call); `writeGate` :155-161 (call before every forward); read loop :162-200, `sendProblem` pattern :165; returns `{ writeGate }` :206 (keep).
- `holocene/apps/api/src/mobile-deploy-hub.test.ts` (279 lines) -- `fake`, `setup`, `json` helpers :9-16; add write tests in the same file (already in the `apps/api/package.json` `test` list).
- `holocene/apps/api/src/sse-relay.ts:27` -- `describeError(err, timeoutMs)` for problem details; read-only.
- `holocene/apps/api/src/candybar.ts:1139-1147` -- the existing POST-route pattern (`no-store`, body must be an object); read-only.
- `holocene/apps/web/app/api/projects/review-proxy.ts:4,34` -- precedent for reading `x-forwarded-user` (it lowercases; this module records verbatim per AD-66).
- `tools/device/claims.mjs` :788, :1231, :1233, :1367, :1464, :1586 -- the hub's body-key sets for lease, extend, release, cancel, force-release, reservation force-release; `tools/registry/changes.mjs:17-20` -- register/edit/retire key sets. Every key the module builds is in its route's set.
- `tools/ci/lib/lock.mjs:203` -- `ACTOR_VIA` already includes `control-surface`; `checkActor` :206 requires exactly `{holder, via}`.
- `docs/hub-api-contract.md` -- Routes table :38-63 (POST rows); Request bodies :668+ (refusal reasons `no-why`, `bad-override`, `bad-host`); `## The Holocene module` :1031-1037 to extend.
- `tools/hub-api/contract.test.mjs:699-720` -- the Holocene section test to extend.

## Tasks & Acceptance

**Execution:**
- `holocene/apps/api/src/mobile-deploy-hub.ts` -- export the timeout table with the three write classes; add the write table, validators/builders and one POST handler per the Always rules -- the module half of AD-64.
- `holocene/apps/api/src/mobile-deploy-hub.test.ts` -- one hermetic test per I/O matrix row (fake fetch recording method, URL, headers, parsed body and `signal`), plus the POST route set -- pins the allowlist and the pass-through.
- `docs/hub-api-contract.md` -- extend `## The Holocene module` per the Hub doc rule -- tells every hub client what the page's writes rely on.
- `tools/hub-api/contract.test.mjs` -- extend the Holocene test: every `` `POST /…` `` named is in `contract.routes`; all nine are named; the section names `control-surface` and `ACTOR_VIA` includes it; it says no Hold body carries `host`, Reservation cancel by `name`, `why` forwarded as given, hub problems pass through unchanged -- pins the hub-doc matrix row.

**Acceptance Criteria:**
- Given holocene main, when the module's routes are listed, then the POST routes are exactly nine — one per hub route of the table, the slot force-release being the force-release path with an `emulator-<digits>` id — and each forwards only to its own hub path (`POST /agent/push` and every other hub route are unreachable).
- Given any write route and a body with extra keys, when it is forwarded, then the hub body's keys are exactly the route's built set plus `actor`, and no Hold-write body has `host`.
- Given holocene main, when CI and Deploy Web/API ran on the landed commit, then both concluded `success`, and on big-chungus `curl -s -XPOST 127.0.0.1:4000/api/modules/mobile-deploy-hub/leases -H 'content-type: application/json' -d '{}'` answers 403 `MDH_NO_IDENTITY`.
- Given this repo after the story, when `mise run check` runs, then it passes.

## Spec Change Log

## Review Triage Log

### 2026-12-09 — Review pass
- verdicts: 16 findings — high 0, medium 2, low 7, false 7, maybe-false 0 (the 2 verification-gap findings arrive pre-verified and are counted low)
- findings:
  - `[low]` `[patch]` (blind) An emulator take by `match` (`profile=…`, `kind=emulator-pool`) with an `l-` id got the 25 s class, and aborting that socket would abort the boot on the hub — fixed in holocene 67c854c: a `match` naming `profile=` or `kind=emulator-pool` needs an `e-` id like `resource: "emulator"` (400 `bad-id` otherwise); tests pin both refusals and a `profile=playstore` take with an `e-` id at 900 s.
  - `[medium]` `[defer]` (blind) undici's default dispatcher (300 s `headersTimeout`) can cut an emulator take before its 900 s class — real (hub boot bound 390 s); Story 15.5's acceptance criteria own the per-class undici `Agent` and its silent-upstream test; recorded in `deferred`.
  - `[low]` `[patch]` (blind) A write could follow a redirect to another path or origin — the loopback hub never redirects a POST, but the fix is one option: holocene 67c854c sends writes with `redirect: "manual"`, and the route test asserts it.
  - `[false]` `[reject]` (blind) A connect-class cause code during the body read is reported as hub-down although the write was sent — `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH` and `ENETUNREACH` arise only while connecting, before any request byte leaves; a failure after headers carries other codes (`ECONNRESET`, `UND_ERR_*`), which answer `MDH_UNKNOWN`.
  - `[false]` `[reject]` (blind) The doc says a contract mismatch on `/status` refuses writes but `writeGate` checks only `/health` — both routes serve the one `CONTRACT_VERSION` constant (`tools/hub-api/routes.mjs:115,276`), so a hub cannot answer different contracts on them; the sentence is 15.2's and accurate.
  - `[low]` `[patch]` (blind) The route test derived its expected deadlines from the same exported table — fixed in 67c854c: the route test expects 25 000 / 210 000 / 900 000 literally and the registration test pins `TIMEOUT_MS` by value.
  - `[false]` `[reject]` (blind) Write tests never run the hub's validators, so a builder could emit a hub-invalid body — every built body's keys are within the hub's own sets (`LEASE_BODY_KEYS` claims.mjs:788, `EXTEND_BODY_KEYS` :1231, `RELEASE_BODY_KEYS` :1233, `CANCEL_BODY_KEYS` :1367, `FORCE_RELEASE_BODY_KEYS` :1464, `RESERVATION_FORCE_RELEASE_BODY_KEYS` :1586, registry `BODY_KEYS`/`EDIT_KEYS`/`RETIRE_KEYS` changes.mjs:17-20), `actor` is `{holder, via: "control-surface"}` with `control-surface` in `ACTOR_VIA`, and override is `{why}`; the tests pin each body exactly.
  - `[medium]` `[defer]` (edge) Emulator take cut by undici's 300 s default `headersTimeout` — same root cause and route as the blind dispatcher finding (Story 15.5).
  - `[low]` `[patch]` (edge) Redirect could forward the write body elsewhere — same root cause and fix as the blind redirect finding (67c854c).
  - `[low]` `[patch]` (verification-gap) Write timeout values not verified independently of the table — same fix as the blind timeout-test finding (67c854c).
  - `[low]` `[patch]` (verification-gap) No successful match-only lease — fixed in 67c854c: a `match: "kind=phone"` case asserts the hub gets `match`, no `resource`, the given `for_ms` and the fixed fields.
  - `[low]` `[patch]` (intent) The empty-why fixture answered `no-why`, while the hub answers `bad-why` for an empty string (`no-why` is a missing one, claims.mjs:1468-1469) — fixture corrected in 67c854c; the module passes either through unchanged. The real hub refusal of an empty `why` is pinned hub-side (`force-release.test.mjs`, `reservation-force-release.test.mjs`, `extend-release.test.mjs`).
  - `[false]` `[reject]` (intent) "No body carries `host`" is narrowed to Hold writes — the AD-64 rule's own reason (the Hub API sets `host` when it forwards a Hold) applies only to Hold writes, and register's `host` is required by the contract (`bad-host` otherwise), so the literal reading would refuse every FR-25 register; the spec records the reading.
  - `[false]` `[reject]` (intent) The module accepts an empty lease `why` and any positive `for_ms` — the hub refuses both (`bad-why`, `bad-for`/cap messages) and the refusal reaches the form unchanged (AD-64 Refusals); the hub owns the bounds.
  - `[false]` `[reject]` (intent) Page-minted ids and "override only when the board shows waiters" are not exercised — both are page behaviour (Epic 16, Story 16.4); the module validates the id shape and forwards an override the page sends.
  - `[false]` `[reject]` (intent) The hub-side test pins the document, not runtime behaviour — that is its purpose (the contract is what every client codes against); runtime is pinned by the holocene tests and the hub's own route tests.

## Design Notes

One table, one handler: each row is `{path, hubPath(params), build(body, params, holder) → {body, timeoutClass} | Problem}`. The handler order — identity, then validation, then `writeGate`, then forward — means a refused request costs no hub call and an unidentified one never reaches validation output. Identity lands here, not in 15.4, because AC 3 of this story (every forwarded write carries `actor.holder`) has no other source; Story 15.4 adds `ownHolders` and re-verifies the header rule. Timeouts use `AbortSignal.timeout` per class from the exported table; Story 15.5 swaps the transport to undici `Agent`s with the same classes. `why` emptiness is left to the hub so its exact refusal (`no-why`, `bad-override`) reaches the form, which AC 3 pins. Success bodies pass verbatim: the board reflects every change through the stream, and the page shows the hub's answer.

## Verification

**Commands:**
- `cd ~/code/33GOD/holocene/apps/api && node --import tsx --test src/mobile-deploy-hub.test.ts` -- expected: all pass
- `cd ~/code/33GOD/holocene && pnpm --filter "./packages/*" build && pnpm --filter @holocene/api typecheck && pnpm lint && pnpm --filter @holocene/api test` -- expected: exit 0, 0 fail
- `gh run list -R delorenj/holocene --commit <landed sha>` -- expected: CI and Deploy Web/API `success`
- `node --test tools/hub-api/contract.test.mjs` then `mise run check` (this repo) -- expected: pass

## Auto Run Result

Status: done

**Summary.** Holocene's `mobile-deploy-hub` module now forwards page writes, and only the AD-64 allowlist. One write table holds the nine hub routes (lease, extend, release, force-release of a Lease or an emulator slot, Reservation cancel, request cancel, register, edit, retire), served by one POST handler in a fixed order: `X-Forwarded-User` identity (403 `MDH_NO_IDENTITY`, nothing sent) → path and body validation (400 `MDH_USAGE`) → `writeGate()` (Story 15.2's fresh contract check, 502 `MDH_HUB_DOWN`/`MDH_CONTRACT`) → one POST to the same hub path. Every body is built fresh from validated fields plus the fixed ones (`actor {holder, via: "control-surface"}`; on a lease `holder`, `claimant_kind: "person"`, `for_ms` default 60 min); any other client key, `host`, `holder`, `wait_ms` and `require_reachable` included, is dropped. Lease ids must be page-minted (`l-`/`e-` + 12 hex), and an emulator take (by `resource: "emulator"`, a `profile=` or a `kind=emulator-pool` match) must use an `e-` id. Hub answers pass through with status and body unchanged (extensions included); a connect failure is `MDH_HUB_DOWN`, any later failure, timeout or unreadable answer `MDH_UNKNOWN` 504 ("the write may have applied"), never retried. Writes are bounded per class from one exported table (`write` 25 s, `slotForceRelease` 210 s, `emulatorTake` 900 s) and never follow redirects. On the hub side, the contract's "The Holocene module" section names the nine forwarded `POST` routes and the behaviours the writes rely on, pinned in `contract.test.mjs`. Belsky level (`belsky-doctrine`): every page write, not one action, gets identity, gate, allowlist, refusal shape and timeout class from one handler; and every hub client, not just this module, reads the write door's obligations in the contract.

**Files changed (holocene, main `67c854c`; commits 29ba12b, 0ee37f1, 67c854c).**
- `apps/api/src/mobile-deploy-hub.ts` — `TIMEOUT_MS` table, `WRITES` route table, `buildWrite` validators/builders, the POST handler (identity hook, JSON-error handler, gate, forward, answer classification).
- `apps/api/src/mobile-deploy-hub.test.ts` — four write tests: the exact built body, URL, method, content type, redirect mode and timeout class for every route (match-only and emulator-match leases included) and the POST route set; identity and validation refusals before any hub call; gate refusals, refusal pass-through (`HUB_REGISTRY_CONFLICT` with `rev`, `HUB_FORCE_RELEASE_JOB`), down vs unknown; an empty `why` forwarded and the hub's `bad-why`/`bad-override` passing through unchanged.

**Files changed (mobile-deploy-hub).**
- `docs/hub-api-contract.md` — "The Holocene module" names the nine forwarded `POST` routes, the `control-surface` actor, no `host` on a Hold body, Reservation cancel by `name`, `why` forwarded as given, problems passed through unchanged.
- `tools/hub-api/contract.test.mjs` — pins those sentences, that every named `POST` is a Routes row and all nine are named, and that `ACTOR_VIA` includes `control-surface`.
- This spec.

**Review.** 16 findings: medium 2, low 7, false 7. Patched (entries: 5, all low): emulator match needs an `e-` id [blind]; `redirect: "manual"` [blind + edge]; timeouts pinned by value [blind + verification-gap]; match-only lease case [verification-gap]; empty-why fixture reason [intent]. Deferred (1 entry, medium): undici's 300 s default `headersTimeout` under the 900 s emulator class [blind + edge] — Story 15.5 owns the per-class undici `Agent`. Rejected false: connect-class codes after send (cannot occur), `/status` contract vs gate (one constant), hub-invalid bodies (every key within the hub's sets), `host` on register (contract requires it), lease `why`/`for_ms` bounds (the hub's to refuse), page-side id minting and override timing (Epic 16), doc test vs runtime (by design). Follow-up review: `false` — patched counts high 0, medium 0, low 5 entries.

**Verification.** Holocene (fresh, on the patched tree): `pnpm --filter "./packages/*" build`, `pnpm --filter @holocene/api typecheck` exit 0, `pnpm lint` exit 0, `pnpm --filter @holocene/api test` 910 tests, 908 pass, 0 fail, 2 skipped (pre-existing); `node --import tsx --test src/mobile-deploy-hub.test.ts` 15/15. CI and Deploy Web/API `success` on 29ba12b, 0ee37f1 and 67c854c; the deploy restarted `holocene-api.service` at 23:50:46 EST. Live on big-chungus: `POST /api/modules/mobile-deploy-hub/leases` with no identity → 403 `MDH_NO_IDENTITY`; with an identity and `match: "profile=playstore"` plus an `l-` id → 400 `MDH_USAGE` `bad-id` (the patched rule, nothing forwarded); `/resources` still `source {value: "live", maxSeconds: 60, down: false}`. Hub: `node --test tools/hub-api/contract.test.mjs` 39/39; `mise run check` exit 0 (2824 tests, 2822 pass, 0 fail, 2 skipped; timing 2/2). Matrix audit: every I/O row has a passing covering test (the hub-doc row by `contract.test.mjs`; the empty-why and verbatim-answer rows by the tests added in 0ee37f1).

**Residual risks.** Until Story 15.5 gives each class its own undici `Agent`, an emulator take whose boot answers after 300 s ends `MDH_UNKNOWN` and the closed socket would abort that boot on the hub (deferred above). Identity reading landed here because this story's actor criterion needs it; Story 15.4 adds `ownHolders` and re-verifies the header rule. A malformed JSON body without identity answers 403 before 400 (identity first, by design). No operator action is owed.
