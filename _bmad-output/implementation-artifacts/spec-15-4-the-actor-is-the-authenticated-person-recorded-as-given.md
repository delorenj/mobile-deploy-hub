---
title: 'Story 15.4: The actor is the authenticated person, recorded as given'
type: 'feature'
created: '2026-12-09'
status: 'done'
baseline_revision: '0bbd7e8fecaf4ad77822346d7bf328d2052efaf6' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: '67c854cb569083e721f6dbf3a10b575884298e57' # holocene main after Story 15.3; the module code lives in ~/code/33GOD/holocene
holocene_landed: 'de9a5bda7d7223eb190742cfef104034cd03edeb' # d6a4419 identity route and tests; de9a5bd snapshot validated holder mappings
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-15-context.md'
  - '{project-root}/docs/hub-api-contract.md'
warnings: ['oversized']
deferred:
  - summary: >-
      No Epic 16 acceptance criterion names the page's holder rendering as given or its repo link through Holocene's existing pjangler read, so the page could map holders or add a second project lookup.
    evidence: |-
      AD-66 Display and Story 15.4's third AC are page-facing; the module side is pinned here (no read maps a holder, the module adds no project lookup, the existing read is GET /api/modules/projects in holocene apps/api/src/project-identity.ts:84). Epic 16 stories (epics-v1c.md 1018-1190) mention holders only for Job Hold rows ("shows its holder only") and never name the pjangler link.
    location: >-
      holocene apps/web/app (the Epic 16 page)
    severity: low
---

<intent-contract>

## Intent

**Problem:** Story 15.3 made every page write carry `actor.holder` from `X-Forwarded-User`, but the `ownHolders` map is registered and then discarded (`void ownHolders`), so the page has no way to learn which Leases are the signed-in person's own (release/extend) versus someone else's (force-release with a confirm), and nothing pins that the map never touches the recorded actor or hub authority, or that holders are never mapped (AD-66, NFR-6, FR-26).

**Approach:** Holocene half: validate `ownHolders` at registration, export a pure `ownHoldersFor(user, map)`, and serve one module-only read `GET /api/modules/mobile-deploy-hub/identity` → `{holder, own}` that the page (Story 16.4) compares a Lease's `holder` against; re-pin the 15.3 identity rule and that writes ignore the map. Hub half: one sentence block in `## The Holocene module` naming the identity boundary and that "own" is module config, never a hub rule, pinned in `contract.test.mjs`. Belsky level (`belsky-doctrine`): every identity the google-auth edge admits, not just Jarad, gets the same "who am I, which holders are mine" answer from one route, and every Lease row on any page reads "own" from it instead of re-deriving it.

## Boundaries & Constraints

**Always:**
- Module code lands on holocene `main` from a temporary worktree under `~/code/33GOD/holocene/.worktrees/` off `origin/main`; push to main, then remove the worktree and branch. Record holocene commits as `holocene_landed` in this spec.
- **Holder.** Unchanged from 15.3 and re-pinned: writes take `X-Forwarded-User` verbatim (no trim, no case change) as `actor.holder` (and the lease `holder`); absent or blank (`!trim()`) → 403 `MDH_NO_IDENTITY`, no hub call. Reads stay open. The module hardcodes no user anywhere except `DEFAULT_OWN_HOLDERS`.
- **`ownHolders` config.** `registerMobileDeployHubRoutes(app, {ownHolders})`, default the exported `DEFAULT_OWN_HOLDERS` (`{"jaradd@gmail.com": ["delorenj@big-chungus", "delorenj@mommymac.local"]}`, unchanged). At registration it must be a plain object whose values are arrays of non-empty strings, else registration throws a `TypeError` naming `ownHolders`.
- **`ownHoldersFor(user, map): string[]`** (exported, pure): `[]` for a non-string or blank user; otherwise `[user, ...map[user]]` de-duplicated in order, where `map[user]` is read only with `Object.hasOwn` (a user of `constructor`/`__proto__` gets just `[user]`). Exact, case-sensitive key match.
- **Identity route.** `GET /api/modules/mobile-deploy-hub/identity`, `Cache-Control: no-store`, 200 `{holder: <header verbatim> | null, own: ownHoldersFor(header, ownHolders)}`; `holder` is `null` and `own` `[]` without a usable header. It never calls the hub and carries no `source`.
- **Writes ignore the map.** No module holder check: a write on a Lease whose holder is not in `own` is forwarded exactly as 15.3 builds it, and a user mapped to `delorenj@big-chungus` still records the email as `actor.holder`.
- **Display.** No read maps a holder: `status` passes verbatim and projections copy `holder` strings unchanged. The module adds no agent/pane/project lookup; the page's repo link reuses the existing pjangler read `GET /api/modules/projects` (Epic 16).
- **Hub doc.** `## The Holocene module` stays last, no table, no `###`; add sentences that: the actor's `holder` is the `X-Forwarded-User` header the edge's google-auth sets, recorded verbatim; a write without it is refused 403 `MDH_NO_IDENTITY` and never forwarded, reads stay open; which Leases the page offers to release rather than force-release is the module's `ownHolders` config, never a hub rule — the hub has no holder check; a holder is never mapped to an agent, pane or project. Do not write the module route in a `` `GET /…` `` backtick form (the doc test requires those to be hub Routes rows).
- Tests hermetic: holocene injects `fetchImpl`/`baseUrl`/`ownHolders`; hub tests read only the document.

**Never:**
- No undici `Agent`/dispatcher or silent-upstream test (15.5); no page/web change; no `sse-relay.ts`/`candybar.ts`/Traefik/compose change; no new dependency.
- No change to write bodies, write validation, read routes' behaviour or `writeGate`; no annotation of `status`/stream frames with "own"; no hub code, route, shape or error-code change; `contract` stays 1; no `contract-freeze.json` change.
- No lowercasing, trimming or parsing of a holder; no signed hop (HOLOC-70 stays review-only); never restart `holocene-api.service` by hand; no `--no-verify`/`GIT_GUARD_OFF`; never write `sprint-status.yaml`.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Mapped user | `X-Forwarded-User: jaradd@gmail.com`, default map | `{holder:"jaradd@gmail.com", own:["jaradd@gmail.com","delorenj@big-chungus","delorenj@mommymac.local"]}`; no fetch | — |
| Unmapped user | `ops@delo.sh` | `{holder:"ops@delo.sh", own:["ops@delo.sh"]}` | — |
| Verbatim | `User@Example` with map key `user@example` | `holder:"User@Example"`, `own:["User@Example"]` | — |
| No identity | header absent / `"  "` | 200 `{holder:null, own:[]}` | reads stay open |
| Prototype key | `constructor` | `own:["constructor"]` | — |
| Self in map | map `{a:["a","b","b"]}`, user `a` | `own:["a","b"]` | — |
| Injected map | tests pass `{x:["y"]}` | user `x` → `own:["x","y"]`; `jaradd@gmail.com` → just itself | — |
| Bad config | `ownHolders: {a:"b"}` / `{a:[""]}` / `[]` | `registerMobileDeployHubRoutes` throws `TypeError` naming `ownHolders` | — |
| Non-own release | user `ops@delo.sh` releases a Lease held by `delorenj@big-chungus` | forwarded; `actor.holder:"ops@delo.sh"` | no module holder check |
| Mapped actor | user `jaradd@gmail.com` leases | lease `holder` and `actor.holder` are `jaradd@gmail.com`, never a mapped holder | — |
| Write without identity | `POST /leases`, no header | 403 `MDH_NO_IDENTITY`, no fetch | — |
| Holder display | `/leases/:id` with `holder:"delorenj@big-chungus"`; `/status` with a holds row | holder strings unchanged | — |
| Hub doc drift | section loses an identity/own sentence | `contract.test.mjs` fails naming it | — |

</intent-contract>

## Code Map

- `holocene/apps/api/src/mobile-deploy-hub.ts` (291 lines on 67c854c) -- `DEFAULT_OWN_HOLDERS` :9-11 (keep); `Options` :184; registration :185, `ownHolders` :188 and `void ownHolders` :189 (replace with validation + use); write `onRequest` identity :208-215 and handler identity :226-227 (unchanged rule, re-pin); lease builder `holder` :179; `READS` loop :246 (identity route registers beside it, not in `READS`: it has no upstream); `lease` projection `holder: s` :90 (verbatim).
- `holocene/apps/api/src/mobile-deploy-hub.test.ts` (398 lines) -- `fake`/`setup`/`json` :9-16 (extend `setup` or register directly to pass `ownHolders`); GET route-set assertion :147 must gain `identity`; identity refusal test :82; write body test :18 (pattern for actor assertions). Already in `apps/api/package.json` `test` list.
- `holocene/apps/api/src/project-identity.ts:84` -- `GET /api/modules/projects`, the existing pjangler read the page's repo link reuses; read-only.
- `holocene/apps/web/next.config.mjs:29` -- `/api/modules/:path*` rewrite to `apps/api` (headers pass unchanged); read-only.
- `~/docker/core/traefik/traefik-data/plugins-local/.../google-oidc-auth-middleware/oidc.go:226` -- `r.Header.Set("X-Forwarded-User", email)` overwrites any client header: the accepted boundary; read-only.
- `docs/hub-api-contract.md:1031-1039` -- `## The Holocene module`, last section; extend.
- `tools/hub-api/contract.test.mjs:699-735` -- the Holocene section test; extend with the new sentences.

## Tasks & Acceptance

**Execution:**
- `holocene/apps/api/src/mobile-deploy-hub.ts` -- add `ownHoldersFor`, registration-time `ownHolders` validation, and the identity GET route per the Always rules.
- `holocene/apps/api/src/mobile-deploy-hub.test.ts` -- one hermetic test per I/O matrix row (identity route with injected maps, config refusal, writes ignoring the map, verbatim holder through `/leases/:id` and `/status`); update the GET route set.
- `docs/hub-api-contract.md` -- extend `## The Holocene module` per the Hub doc rule.
- `tools/hub-api/contract.test.mjs` -- pin each new sentence (identity header verbatim, `MDH_NO_IDENTITY` without forwarding, reads open, `ownHolders` never a hub rule / no holder check, no mapping to agent/pane/project).

**Acceptance Criteria:**
- Given holocene main after the push, when CI and Deploy Web/API ran on the landed commit, then both concluded `success`.
- Given the deployed module, when `GET /api/modules/mobile-deploy-hub/identity` is requested through the Next listener inside `holocene-web` with `X-Forwarded-User: jaradd@gmail.com`, then it answers the three-holder `own` list (proving the rewrite passes the header unchanged), and a `POST …/leases` through the same listener without the header answers 403 `MDH_NO_IDENTITY`.
- Given a free Linux Resource on the live hub, when a 60 s lease is POSTed through the Next listener with `X-Forwarded-User: jaradd@gmail.com` and a fresh `l-` id, then `hub-device status` shows `jaradd@gmail.com` as its holder, and it is released through the module right after.
- Given this repo after the story, when `mise run check` runs, then it passes.

## Spec Change Log

## Review Triage Log

### 2026-12-10 — Review pass
- verdicts: 9 findings — high 0, medium 0, low 5, false 4, maybe-false 0
- findings:
  - `[low]` `[patch]` (blind) `validateOwnHolders` checks only enumerable values while `ownHoldersFor` reads any own property, so a non-enumerable non-array entry passes registration and can 500 the identity read — fixed in holocene de9a5bd: lookups use a snapshot built from the validated enumerable entries; the registration test defines a non-enumerable `u: 4` and asserts `u` gets `own: ["u"]`.
  - `[low]` `[patch]` (blind) The caller's mutable map and arrays were kept after validation, so a later mutation changes ownership unvalidated — fixed by the same snapshot in de9a5bd (arrays copied); the test mutates, replaces and adds entries after registration and asserts identity is unchanged.
  - `[low]` `[patch]` (blind) The hub doc named `ownHolders` but not where the page reads it — fixed: `## The Holocene module` now names the module's identity read `/api/modules/mobile-deploy-hub/identity` and its `{holder, own}` answer (null/empty without identity, never calling the hub), pinned in `contract.test.mjs`.
  - `[false]` `[reject]` (blind) The non-own release test never establishes who holds `l-1` — the module never reads a Lease's holder on any write path (no holder check; `buildWrite` uses only the header), so no fake hub state can change the outcome; the test pins that a caller whose `own` is just itself is forwarded with its own actor.
  - `[low]` `[patch]` (edge) A non-enumerable `ownHolders` entry bypasses validation — same root cause and fix as the first blind row (de9a5bd).
  - `[false]` `[reject]` (intent) The page's offered actions (release/extend vs force-release) are not exercised — no page exists in Epic 15 (Story 15.6 ships "the module live before the page"); Story 16.4's AC (epics-v1c.md:1120) owns the offering and cites `ownHolders`; this story supplies the data that AC reads.
  - `[low]` `[defer]` (intent) Holder rendering and the pjangler-backed repo link are not exercised — the module side is pinned (no read maps a holder; the module adds no project lookup), but no Epic 16 AC names the pjangler repo link, so the page could miss it; recorded in `deferred` for the page epic.
  - `[false]` `[reject]` (intent) The Traefik → Next → API → hub path and `hub-device status` attribution are not demonstrated — the live checks went through the Next listener inside `holocene-web` (identity answered the three-holder list; a header-less write 403 `MDH_NO_IDENTITY`), and a 60 s `s24` lease plus release through that listener is in the hub's history as `actor {holder: "jaradd@gmail.com", via: "control-surface"}`.
  - `[false]` `[reject]` (intent) The hub-side test matches documentation text, not behaviour — by design: the contract document is what every hub client codes against; runtime behaviour is pinned by the holocene tests and the live checks.

## Design Notes

"Own" cannot ride on the board: `status` and stream frames pass verbatim (AD-62) so the page parses snapshots and frames alike. So the module answers the one thing only it knows — the signed-in holder and the holders mapped to it — and the page compares each row's `holder` to that list. `ownHolders` is validated at registration because it is code config: a bad map is a push-time bug, not a request-time state. `Object.hasOwn` keeps a header like `constructor` from reading `Object.prototype`.

## Verification

**Commands:**
- `cd <holocene worktree>/apps/api && node --import tsx --test src/mobile-deploy-hub.test.ts` -- expected: all pass
- `cd <holocene worktree> && pnpm --filter "./packages/*" build && pnpm --filter @holocene/api typecheck && pnpm lint && pnpm --filter @holocene/api test` -- expected: exit 0, 0 fail
- `gh run list -R delorenj/holocene --commit <landed sha>` -- expected: CI and Deploy Web/API `success`
- `docker exec holocene-web node -e 'fetch("http://localhost:3001/api/modules/mobile-deploy-hub/identity",{headers:{"x-forwarded-user":"jaradd@gmail.com"}}).then(r=>r.text()).then(console.log)'` -- expected: the three-holder `own` list
- `node --test tools/hub-api/contract.test.mjs` then `mise run check` (this repo) -- expected: pass

## Auto Run Result

Status: done

**Summary.** The page can now learn which Leases are the signed-in person's own, and nothing else changed about who is recorded. Holocene's `mobile-deploy-hub` module validates its `ownHolders` config at registration (a plain object of non-empty-string arrays, else a `TypeError` naming `ownHolders`), keeps a snapshot of the validated entries, and serves one module-only read, `GET /api/modules/mobile-deploy-hub/identity` → `{holder, own}`: `holder` is `X-Forwarded-User` verbatim, `own` is that holder plus the holders the map gives it (de-duplicated, own-property lookup only), `null`/`[]` without an identity; it never calls the hub. Story 15.3's identity rule is re-pinned: writes record the header verbatim as `actor.holder` (and the lease `holder`), a write without it is 403 `MDH_NO_IDENTITY` and never forwarded, reads stay open, and the map never changes a write or authorizes one. Holders pass through every read unmapped. On the hub side, `## The Holocene module` names the identity boundary, that "own" is module config and never a hub rule, the identity read, and that holders are never mapped, pinned in `contract.test.mjs`. Belsky level (`belsky-doctrine`): every identity the google-auth edge admits, not only Jarad, gets the same "who am I, which holders are mine" answer from one route, and every Lease row on any page reads "own" from it instead of re-deriving it.

**Files changed (holocene, main `de9a5bd`; commits d6a4419, de9a5bd).**
- `apps/api/src/mobile-deploy-hub.ts` — `ownHoldersFor`, `validateOwnHolders`, the validated snapshot, the identity GET route.
- `apps/api/src/mobile-deploy-hub.test.ts` — identity route across default and injected maps (verbatim, blank, prototype keys, self-mapping, no hub call); registration refusals, non-enumerable and post-registration mutation cases; writes ignoring the map; holders unmapped through `/status` and `/leases/:id`; GET route set gains `identity`.

**Files changed (mobile-deploy-hub).**
- `docs/hub-api-contract.md` — "The Holocene module" names the `X-Forwarded-User` boundary, `MDH_NO_IDENTITY`, `ownHolders` as module config with no hub holder check, the module's identity read, and no holder mapping.
- `tools/hub-api/contract.test.mjs` — pins those five sentences.
- This spec.

**Review.** 9 findings: low 5, false 4. Patched (3 entries, all low): validation vs lookup over non-enumerable entries [blind + edge] and the retained mutable map [blind], both by the validated snapshot (de9a5bd); the hub doc now names the identity read [blind]. Deferred (1, low): no Epic 16 AC names holder rendering as given or the pjangler repo link [intent]. Rejected false: the non-own release test (the module never reads a Lease holder), page offering (Story 16.4's AC), proxy path and attribution (live-checked), doc-text test (by design). Follow-up review: `false` — patched counts high 0, medium 0, low 3 entries.

**Verification.** Holocene on `de9a5bd`: `node --import tsx --test src/mobile-deploy-hub.test.ts` 19/19; `pnpm --filter @holocene/api typecheck` exit 0; the implementer also ran the package build, lint and full API test (exit 0, 0 fail); CI and Deploy Web/API `success` on both d6a4419 and de9a5bd. Live through the Next listener inside `holocene-web`: identity with `X-Forwarded-User: jaradd@gmail.com` answers `own` `["jaradd@gmail.com","delorenj@big-chungus","delorenj@mommymac.local"]`; a header-less `POST …/leases` answers 403 `MDH_NO_IDENTITY`; a 60 s `s24` lease and its release through the module are in the hub's history with `actor {holder: "jaradd@gmail.com", via: "control-surface"}`. Hub: `node --test tools/hub-api/contract.test.mjs` 39/39; `mise run check` exit 0 (2824 tests, 2822 pass, 0 fail, 2 skipped). Matrix audit: every I/O row has a passing covering test (the write-without-identity row by 15.3's identity test, the hub-doc row by `contract.test.mjs`).

**Residual risks.** The identity route trusts `X-Forwarded-User` exactly as the writes do: anything that reaches `apps/api` on port 4000 without Traefik can claim any identity (the accepted AD-66 boundary). "Own" is shown only once the Epic 16 page reads the route. No operator action is owed.
