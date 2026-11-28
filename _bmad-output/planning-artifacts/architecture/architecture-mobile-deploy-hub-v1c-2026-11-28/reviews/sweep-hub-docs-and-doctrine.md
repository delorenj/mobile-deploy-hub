# Sweep: hub process, docs, open questions and global doctrine that bind v1c

Read-only brownfield sweep for the v1c architecture spine, 2026-11-28. State read: `mobile-deploy-hub` main at `a25faa9`, `33GOD/holocene` main at `ed93743`, live Hub API on big-chungus (`GET /health` answers `{"service":"mobile-deploy-hub-api","contract":1,"hub_version":"v1.2.62",...}`; `~/.local/share/mobile-deploy-hub/current -> releases/v1.2.62`).

## 0. Headline findings

1. **All three v1b Open Questions were decided today, 2026-11-28** (commit `a25faa9`, 15:49 EST, an agent commit "Jarad keeps the v1b spine defaults"): module id `mobile-deploy-hub` + `MOBILE_DEPLOY_HUB_API_URL`; `person` Lease history stays out of Lease ETA history; FR-3 wins and the S24 stays dedicated-QA and first in `phone` (v1b spine `ARCHITECTURE-SPINE.md:430`, `:434`). The contract's v1c note still calls the module id "a proposal ... (open question Q3)" (`docs/hub-api-contract.md:865`), so that note is now stale.
2. **The contract describes `/capacity` differently from the PRD.** `docs/hub-api-contract.md:57` says "the Capacity Estimate (how many Leases a Pool can take now)". FR-19 (`prd.md:313-325`) defines it as wait at c and at c+1, savings per week, and pinned versus flexible demand. The PRD is what binds.
3. **The `monitoring-stack` skill names the wrong stack root, and the real stack cannot reach a loopback-only service.** The skill says `~/docker/stacks/monitoring/` (`SKILL.md:9`). That directory does not exist; the stack lives in `~/code/33GOD/monitoring/`. Prometheus runs in Docker on the `proxy` network and reaches host services only through `host.docker.internal:host-gateway` (`compose.yml:16-17`). The precedents bind `0.0.0.0` (`candybar-executor` `:8701` and `jev-clairic` `:9491`, per `ss -ltnp`). The Hub API binds `127.0.0.1:8794` by AD-26 (v1b spine `:148-150`). Prometheus cannot scrape it unless v1c amends AD-26 or uses another path. Alloy also tails Docker logs only (`alloy/config.alloy:11-44`; `strategy.md:41`), so the Hub API's journald logs never reach Loki.
4. **Nothing in v1c needs a schedule.** Every flag can be derived when the hub is read: away after 30 min, the retire suggestion after 14 days absent, starvation after 15 min, and the capacity numbers. The catch is time-only changes. AD-41 and AD-43 (`:240`, `:266`) say no frame is sent when only time changes something, so the page must re-evaluate against its own clock. Holocene's precedent is a 1 s render tick (`apps/web/app/candybar/candybar-app.tsx:352`). The board also needs an absolute "state since" for Reachability, which no shape carries today (`hub-api-contract.md:90-93`, `:184-186`).
5. **Doctrine.** The Control Surface is a component page in an L4 control surface. It is not a `features.toml` feature. The hub owns the Registry, Holds, Queues, ETA and capacity, and Holocene consumes them (`33god-features/SKILL.md:27-31`, `:67-71`, `:96`). No `[atoms]` entry exists for SSE relay, status UI, alerts or notifications (`features.toml:31-46`). Bloodbank Hold events are explicitly out of v1 (`prd.md:475`).

## 1. Hub docs

### 1.1 Design of record and feature map

- `AGENTS.md:6` (read through the `CLAUDE.md` symlink) names `docs/design-hub-v1.1.md` as the design of record. That file is dated 2026-10-09 and covers only the deploy pipeline (D1-D4, A-H: policy, remote deploys, S3, Quickdrop, catch-up, data budget, Bloodbank, ntfy). It says nothing about the Registry, the Hub API, v1c, the Control Surface, capacity, Holocene or monitoring. The only notification path the hub has today is the deploy Bloodbank event, fed to `bloodbank/services/ntfy-router` (`design-hub-v1.1.md:492-597`). For the Registry and Hub API, the PRD and the v1a/v1b spines are the real design of record. AGENTS.md does not say so.
- `docs/features.md` is stale relative to v1b. Its "Shared phones and emulators" section (`:41-43`) stops at `hub-device` (discover, `--match`, `phone` Pool). It never mentions the Hub API, the Registry, the Host Agent, `/status`, `/stream`, `/history` or `/utilisation`, and "Not built" (`:52-57`) has no v1c entry. A v1c ship story should bring it up to date. The features.md "Not built" list does have one adjacent item, "Catch-up heartbeats, so 'pending' proves the catch-up is actually running" (`:57`), which observability could cover.
- README "Deploy policy" (`README.md:71-100`) holds v1a/v1b tuning in strict blocks: `queue` (with `eta_low_data_min_holds: 20` and `eta_window_days: 30`, `:96`), `registry` and `api`. Its rule (`:85`) is that changing a value is a hub release and no env or input overrides it. The live `policy.json` top-level keys are `schema, bump, event, manifest_schema, apps, shared_bundle_allowlist, callers, runners, devices, delivery, mac, catch_up, queue, registry, api`. Nothing covers capacity, starvation or away.

### 1.2 How a hub release ships (`docs/hub-releases.md`, `tools/release.mjs`, `README.md:327-351`)

- `mise run release -- X.Y.Z` (`tools/release.mjs:1-19`, `mise.toml` `[tasks.release]`) runs these steps in order:
  1. Checks that the tree is clean and equal to `origin/main`, that `mise run check` passes, and that conformance passes.
  2. Flips the workflow's inner `actions/hub@` refs to `vX.Y.Z` in one commit, then tags and pushes.
  3. Force-moves `v1`.
  4. Runs one strict dry run per app with `--dry-handoff true`. The six apps are `delorenj/tower-of-lost-things`, `green-in-between`, `gruvato`, `AutomaticAI-io/navi`, `delorenj/earshot` and `delorenj/shortwave` (policy `apps`).
  5. If any dry run is red, moves `v1` back.
- The tag annotation carries the `## vX.Y.Z` section of `docs/hub-releases.md` (`:1-5`). That section must be committed before the release because the release refuses a dirty tree. The annotation also carries a computed `Roll back:` line (`tools/release.mjs:13-19`, `rollbackLine` `:65-77`). A release that adds a `tools/hosts/units/*.service` adds a `systemctl --user disable --now` step (`:17-19`, `stopUnitsOf` `:98`).
- Every release section ends with "Test changes you will see" (changed suites, new suites), and `tools/ci/v11.test.mjs` pins each release's notes (`hub-releases.md:58`, `:94`).
- **Burned versions are common.** v1.2.47, v1.2.49 and v1.2.50 were rolled back (`tools/release.mjs:15-16`), v1.2.53 was rolled back on a GitHub 500 (`hub-releases.md:178`), and v1.2.60 was rolled back on a YAML error (`hub-releases.md:24`). One open release-policy question is still pending with Jarad: should a release re-run failed jobs once before moving `v1` back? (Hindsight `mobile-deploy-hub` bank, 2026-11-25 and 2026-11-26. It was not resolved by `a25faa9`.)
- **Contract rules.** The contract is additive only, and `contract` rises only on a non-additive change (`hub-api-contract.md:20`). `tools/hub-api/contract-freeze.json` is a floor whose keys are `contract, frozen_at, routes, agent_routes, shapes, codes, extensions` (`hub-api-contract.md:5`). Every route row carries a `Calls` cell that is checked against code (`:49`). `hosts:install` reads `contract` and `hub_version` back from both services and fails if they differ ("services agree", `README.md:349`).
- **`/capacity` today.** The route is reserved and absent from code. The test at `tools/hub-api/contract.test.mjs:833-847` asserts that `/capacity` appears only under `## Reserved`, that no route table has it, that no non-test module under `tools/` contains the string, and that both services answer 404 `HUB_NO_ROUTE`. The live service confirms the 404. **The first v1c story that adds `/capacity` must rewrite that test, move the row out of Reserved, and extend `contract-freeze.json`.**
- **`hosts:install`.** It runs on big-chungus and installs both hosts: catch-up, Hub API, the Mac's catch-up, Host Agent, then the services-agree check. Installs are forward-only (MOBI-51, `HUB_INSTALL_REFUSED` exit 3, `--allow-downgrade`, `README.md:345`). Services switch only at install, and both run from `releases/<ref>` (`:347`, `:349`).
- **`hosts:smoke`.** It is opt-in and separate from install, and each run leaves one retired `smoke-<id>` record (`README.md:338-343`, `:347`). Phases are health, register, lease, holds, stream, `--restart`, `--lanes` and `--history`. Each phase logs `HUB_SMOKE <phase>: ...`, and `HUB_SMOKE_OK` is unchanged. A v1c phase (for example `--capacity` or a page-facing read) should follow that pattern: opt-in, read-only, one line per phase.
- **Rollback.** Move `v1` back, then run `hosts:install` from a clean checkout at the older tag. Add `--allow-downgrade` when the older tag's installer is new enough to have the guard (`hub-releases.md:45`, `:73`).
- **Holocene ships differently.** A push to main touching `apps/**` is the deploy: `.github/workflows/deploy.yml` restarts `holocene-api.service` and recreates `holocene-web` (holocene `AGENTS.md:57-107`, commit `72d6b51`). v1c therefore has **two release trains**. A hub release (six app dry runs plus `hosts:install`) carries `/capacity`, any new fields and the policy. A Holocene push carries the page. The hub has to ship first, or the page has to tolerate an older hub.

### 1.3 What the release notes already promise about v1c

- v1.2.60: "v1c adds `GET /capacity` (the Capacity Estimate) and the Holocene page on top of it. `contract` stays 1" (`hub-releases.md:33`). The Epic 8 and 9 notes call the stream and status "Holocene's future board" (`:77`, `:102`).
- The v1b Deferred list hands v1c three things (v1b spine `:438-443`):
  - the Capacity Estimate and starvation signal, built on `/history` and the `history.mjs` utilisation;
  - the Control Surface, which reads `/status` and `/stream` server-side, forwards narrow writes with `actor.via: control-surface`, and puts the force-release confirmation in the page;
  - "Metrics, Loki, Bloodbank and down alerts for the two services: v1c, under the `monitoring-stack` skill".

## 2. How v1b epics were sliced and shipped (`epics-v1b.md`)

- Numbering continues across releases so sprint keys never collide: v1a used Epics 1-4, v1b uses 5-10 (`epics-v1b.md:135`). **v1c should start at Epic 11.**
- The overview has a "Neighbouring level (belsky-doctrine)" paragraph that names the level in one noun phrase (`:25`). It is followed by an Open Questions table with columns default / where / reversal (`:33-37`) and an assumption A1 on release cadence: one hub release per epic, each epic's last story being its ship story, which can collapse to one release (`:41`).
- Each epic lists FRs covered and Decisions (AD ids) (`:137-171`), with a dependency chain (`:173-179`) and a "File-churn check" (`:181`).
- **The ship story shape** (Stories 5.10, 6.12, 7.9, 8.7, 9.8, 10.5; for example `:840-866`, `:1703-1729`):
  1. Given the epic's stories are on main, `mise run check` is green on Node 24 and Node 26.
  2. `mise run release -- X.Y.Z` passes every app's strict dry run, `v1` moves, and `hosts:install` runs on the named hosts (operator actions).
  3. A live verification step.
  4. The release notes state the named invariants.
  5. `git unpushed` lists nothing (10.5).
- Ship stories are implemented through bmad-loop and confirmed by a `chore(operator): confirm <story>` commit (for example `ee7c6d7`, `71a371e`). Story specs sit at `_bmad-output/implementation-artifacts/spec-<e>-<s>-<slug>.md`, with an `epic-<n>-context.md` per epic.
- `sprint-status.yaml:132` still shows `epic-10: backlog` although every 10.x story is done (`:133-137`). This is cosmetic.
- No v1c epics file exists yet. Following the v1a/v1b naming, it should be `epics-v1c.md`; the v1a epics were named that way precisely so later breakdowns would not overwrite them (Hindsight, 2026-11-24).
- **Two-level BMAD (33god-features `SKILL.md:121-127`).** Each component owns its own epics, stories and execution loop. The Holocene page's stories therefore belong on the Holocene board and loop (HOLOC). The hub's v1c epics should carry the seam ACs (contract shapes, `actor.via`, refusal mapping) and link to them. The PRD puts the page "in the Holocene repo" (`prd.md:371`, `:464`). The ship story of a page epic is a Holocene push-to-main plus a live check, not a hub release.

## 3. v1b Open Questions: decided versus open

| # (spine / epics / contract) | Question | Status | Evidence |
| --- | --- | --- | --- |
| 1 / Q3 / "Q3" | Holocene module id and env var | **Decided 2026-11-28**: module id `mobile-deploy-hub`, env `MOBILE_DEPLOY_HUB_API_URL`, default `http://127.0.0.1:8794` | v1b spine `:430`, `:432`; commit `a25faa9`. `/api/modules/hub` is taken in Holocene (`apps/api/src/server.ts:396-402`, `agent-voices.ts:9-11`) and `HUB_REDIS_URL` exists (`apps/api/src/hub.ts:39`). Holocene has no `mobile-deploy-hub` module, env var or `8794` reference yet (grep of holocene `apps/`). |
| 2 / Q2 | Do person Leases count toward Lease ETA history? | **Decided 2026-11-28**: no, `person` stays separate | v1b spine `:430`, `:433`; `epics-v1b.md:36` (reversal: the kind match in `eta.mjs` only) |
| 3 / Q1 | The S24 is dedicated-QA and first in `phone` | **Decided 2026-11-28**: FR-3 wins (AD-33) | v1b spine `:430`, `:434` |
| (release policy) | Re-run failed dry-run jobs once before rolling `v1` back | **Open** (Hindsight, 2026-11-25 and 2026-11-26) | not in any spine; it touches `tools/release.mjs` and policy |
| (PRD) | Tuning values: 15 min starvation, 30 min / 14 d away and retire, windows 1/7/14/30 d, low-data threshold 20 | **Assumptions**, not questions; to be revisited after 14 days of data | `prd.md:510-523` |

Stale items to fix as dated additive notes:
- `docs/hub-api-contract.md:865` still says the module id is "a proposal ... (open question Q3)".
- The question numbering differs across documents. The spine lists it as Q1, while `epics-v1b.md:37` and the contract list it as Q3.
- The decision commit `a25faa9` was made by an agent recording Jarad's choice. It is consistent with every earlier Hindsight record ("defaults stand until Jarad says otherwise", 2026-11-25 and 2026-11-26), so nothing in it conflicts.

The Holocene Hindsight bank has nothing on the hub page (`hindsight memory recall holocene "mobile-deploy-hub page device leases control surface"` returned only deploy and pin history).

## 4. 33GOD doctrine (`33god-features`, `features.toml`, pillars)

### 4.1 Feature or component?

- F1 (`33god-features/SKILL.md:49-57`): "Single-repo functionality is a component." A capability becomes a feature candidate when it crosses repos **and** becomes hard to maintain or extend, and "a new integration alone does not automatically create a feature" (`:27-31`).
- The Control Surface spans two repos, but they are bound by one versioned, frozen and contract-tested document (`hub-api-contract.md:5-7`). That document is exactly the mechanism that keeps the integration maintainable. **The Control Surface is not a feature candidate: it needs no `features.toml` entry and no formal repo.** It is the hub component plus a page in the L4 control surface.
- `features.toml` has no `mobile-deploy-hub` entry (`:48-179`). An optional catalog move would be to add an atom such as `"device.lease" = { owner = "mobile-deploy-hub", state = "owned", interface = "hub-device + Hub API contract 1" }`. It would stop another 33GOD component (Earshot QA agents, Holocene Pad, PMs) from writing its own device-lease copy, and it fits F2's rule to keep the catalog true. That is a catalog decision, not a v1c requirement.

### 4.2 Layers and owners that bind v1c

| Concern v1c touches | Owner | Rule |
| --- | --- | --- |
| Registry, Holds, Queues, ETA, Capacity Estimate, starvation and away judgements | the hub (component) | Holocene (L4) "consumes ... never owns a primitive" (`SKILL.md:67-71`, `:96`). Thresholds and judgements stay in the hub; the page applies `now`. |
| Clock | Candybar (`features.toml:45`) | None needed (section 7) |
| Event schemas and transport | Bloodbank, L1a (`SKILL.md:91`; ecosystem-map `routes.event_naming`) | Hold events are out of v1 (`prd.md:475`) |
| Project identity (Claimant `repo` to project link) | pjangler (`features.toml:43`) | If the page links a Claimant's repo to a project, it uses Holocene's existing pjangler read (`getRegisteredProjects`, `server.ts:65`). It never derives identity itself. |
| Agent identity and state (Claimant `holder` to agent) | asm, approved (`features.toml:37-41`) | Show the holder as given (NFR-6, `prd.md:431`). Do not parse a holder into a pane or session. |
| SSE relay, status UI, alerts, notifications | **no atom** (`features.toml:31-46`) | Inside Holocene, reuse the Candybar module's relay (`apps/api/src/candybar.ts:1325`, `:1369` streams) rather than copying it. Push notifications go through Bloodbank and then `ntfy-router` (`design-hub-v1.1.md:538`). Alerts go Alertmanager → Telegram (`monitoring/alertmanager/config.yml:4-22`). |
| Direction | `SKILL.md:42-43` | The hub never calls Holocene. Holocene's API calls the Hub API on loopback, and `holocene-api` is a host user unit that can reach it (holocene `AGENTS.md:63`). The browser never calls the Hub API (`prd.md:371`). |

### 4.3 Pillars (`~/.agents/PILLARS.md`; neither repo has a `PILLARS.md`)

- `belsky-doctrine` (`:13-24`): see section 5.
- `it-behaves-like-it-looks` (`:35-40`). FR-24 requires that when the API is unreachable the board says so, shows the last good time and offers no writes (`prd.md:379`). The low-data flag is never hidden (FR-27 `:404`, SM-C3 `:495`). Under low data there is no modelled point number, only the replayed range (FR-19 `:324`). There is no offline or mock board.
- `own-the-stack` (`:42-47`) and the monitoring strategy (`strategy.md:16`): the product surface is a Holocene page reading the Hub API, never a Grafana embed.
- `homelab-is-not-a-nasa-lab` (`:68-73`) agrees with v1b Deferred "Authentication on loopback: none" (spine `:444`) and NFR-6 (Google sign-in at Traefik is the only people gate). It also lowers the cost of a non-loopback, read-only metrics listener (section 6), but AD-26 is a parent invariant, so that is a conflict to surface, not a local override.
- `reversible-beats-cautious` (`:56-60`): ship per epic. The force-release confirmation is the only confirmation step, and it lives in the page (spine `:439`, AD-38 `:222`).
- `zero-dollar-defaults` (`:62-66`): no new metered service. The hub repo is public (`features.md:3`), so `check.yml` runs on hosted runners for free.

## 5. Belsky doctrine as it binds the v1c spine

The rule (`belsky-doctrine/SKILL.md:8-9`, `:37-56`, `:84-91`): go exactly one level up, with the same features and no extras, right the first time. The asker's real use is the acceptance test. Put the level in the plan's first line, and report both halves (what the asker got, and what the whole level got).

Named levels for v1c:
- **Capacity Estimate:** "for Jarad's phone question (UJ-4); built for every Pool and every Resource in the Registry, on every host." FR-19 already says "any Pool, or single Resource" (`prd.md:315`). That covers runtime `res-*` phones, the emulator Pool and the Mac's `ios-lane` from the replica, keyed by host key the way `/utilisation` is (`hub-api-contract.md:343`). Going two levels up would mean capacity planning for non-hub resources (CI runners, GPUs): don't.
- **Starvation signal:** every Claimant kind on every Queued lock and Pool on both hosts, not just S26 deploys. FR-7 says the catch-up's short attempt is "never ... a starved Claimant" (`prd.md:177`).
- **Away and retire flags:** every Resource with a Reachability reading, plus host-level unreachability (`host-reachability` events, `hub-api-contract.md:720`).
- **Page:** the board renders any Resource, Pool or host the contract returns, with no per-device code. Every shape is already keyed by host key (`hub-api-contract.md:19`), so a newly registered phone or a third host appears with no Holocene change. Going two levels up would be a generic "any loopback service" page framework in Holocene: don't.
- **Dogfood:** UJ-3 (register a Pixel from the page; SM-3 under 1 min, `prd.md:486`) and UJ-4 (the 14-day phone Pool panel) are the acceptance tests.
- **Gap to plug:** if v1c adds journald→Loki shipping or a host-service scrape path, the neighbouring level is every systemd user service on big-chungus (candybar-executor, holocene-api, the Hub API). That change belongs in `33GOD/monitoring`, not in the hub. Sizing it as "the hub's two services only" would stay too narrow.

## 6. `monitoring-stack`: what it requires, and the minimal compliant v1c observability

### 6.1 What the skill and strategy require

- **Roles** (`strategy.md:5-16`):
  - Bloodbank/Candystore own immutable 33GOD facts.
  - Prometheus owns numeric series.
  - Loki owns logs.
  - Tempo owns traces, but it is not running (`:45`).
  - Grafana is the operator incident and exploration UI, and it is never an intermediary between Holocene and its data.
  - Holocene is the product control plane and reads stores or owned service APIs directly.
- **Cardinality** (`strategy.md:30-35`, `SKILL.md:20-23`): bounded labels only. Session ids, request ids and prompt identity are never labels. Do not mirror every Bloodbank event into Loki. Live per-session views come from Candystore or a bounded recent-event API.
  - For the hub, these are allowed as labels: `host` (`linux|mac`), Resource id (bounded by the Registry), `pool`, `claimant_kind` (`agent|person|deploy|hub-job`), `route`, `code`.
  - Never labels: `lease_id`, `holder`, `run`, `request`, `event_id`.
- **Alerts** (`alert-rules-guide.md:43-60`, `SKILL.md:100-108`): rules in `prometheus/*.yml` or `prometheus/rules/*.yml`, each with `severity: warning|critical`. Alertmanager routes everything to Telegram, repeating warnings every 4 h and criticals every 1 h (`monitoring/alertmanager/config.yml:4-22`).
- **Stale skill path:** `SKILL.md:9` and `references/architecture.md:9` say `~/docker/stacks/monitoring/`, but the stack is `~/code/33GOD/monitoring/`.

### 6.2 Reality that constrains the hub

- Prometheus scrapes host services through `host.docker.internal` (`monitoring/prometheus/prometheus.yml:35-38`, `:80-86`). The precedents bind `0.0.0.0`, which the Hub API cannot do under AD-26. Uptime Kuma is also containerised (`monitoring/compose.yml:317`).
- node-exporter's textfile collector reads `~/.local/state/node-exporter-textfile/` (`monitoring/compose.yml:248`, `:254`). `srvls.prom` and `ipm-calls.prom` are live precedents. It needs no listener and no hub timer if the file is written on change.
- process-exporter groups by `{{.Comm}}` (`monitoring/process-exporter/config.yml:7-9`), so the Hub API is indistinguishable from other node processes. It cannot provide a "process absent" alert without a config change.
- Alloy has no journald source (`monitoring/alloy/config.alloy`; the `strategy.md:41` gap). The Host Agent's logs are files on the Mac (spine `:278`), out of reach.
- The hub today exports no metrics: no `/metrics` route, no textfile, no exporter.

### 6.3 Where the starvation signal belongs

- **Page flag: yes.** This is the requirement: FR-20 says the signal "shows it on the Control Surface" (`prd.md:329`), and FR-28 says the same (`:406-411`). The pending-by-contention half (a `timeout` event with `reason: delivery-pending`, `README.md:90`) already reaches subscribers as a stream `event` frame within 2 s (AD-43), which satisfies FR-20's 2 s consequence (`prd.md:332`).
- **Bloodbank event: no in v1c.** `prd.md:475` says "Bloodbank events for Holds. The Control Surface uses the Hub API's stream in v1. Revisit when another 33GOD component needs Hold events." The coarse deploy fact is already on the bus: the device status `pending`, public reason `S26 busy`, in `bloodbank.project.deployment.completed` (`README.md:90`; `receipt.mjs` `publicReason`). There is a doctrine tension here: global doctrine says 33GOD facts belong in Bloodbank. The spine should adopt the PRD's deferral explicitly and keep the revisit trigger.
- **Prometheus alert: no.** The PRD asks for no push alert, and adding one would be an extra (Belsky "no extras"). If metrics exist at all, an optional low-cardinality counter such as `mobile_deploy_hub_starved_waits_total{host,resource,claimant_kind}` is acceptable, but not alerted.

### 6.4 Minimal compliant v1c observability (for the spine to decide)

- **Down alert for the Hub API.** This is the one real gap; `hosts:install` readback is the only health check today (spine `:443`). Severity should be `warning`, because deploys never depend on the API (AD-25; "a stopped API only disables Registry writes", `README.md:351`). Options:
  - (a) Additive `GET /metrics` on the existing loopback listener, plus an AD-26 amendment for a second, read-only listener bound to the Docker host-gateway address that serves only `/metrics`. This is the standard Prometheus model, but it is a **conflict with parent AD-26 that must be surfaced**.
  - (b) The Hub API writes `mobile-deploy-hub.prom` atomically into the textfile directory on every snapshot change and at start: `..._boot_timestamp_seconds`, `..._host_last_push_timestamp_seconds{host}`, `..._resources{host,state}`, `..._waiters{host,resource}`. This needs no listener and no timer, so it is compliant with AD-19 and AD-26. It cannot see a crash on its own, because the file goes stale silently.
  - (c) A Candybar `exec` probe in `.candybars/` reads `/health` from both services through `hub-client`, writes `mobile_deploy_hub_service_up{service,host}` plus a probe timestamp to the textfile, and Prometheus alerts on `up == 0` or a stale probe. It is compliant with NFR-3 ("anything recurring is a Candybar job", `prd.md:425`) and AD-26, and it can tell an asleep Mac (ssh-leg failure) from a dead agent. It is one more recurring job.
- **Host Agent:** do not page on "down", because the Mac sleeping is normal (NFR-8, `prd.md:433`). Show it as `stale` or `unreachable` on the page, using the existing `stale.{host}` field (`hub-api-contract.md:166`).
- **Loki:** add a journald source to Alloy for user units on big-chungus, labelled by unit only. This is a `33GOD/monitoring` change at the "every user unit" level. The Mac stays out.
- **Bloodbank:** none in v1c.
- **Grafana:** an optional operator dashboard over the same series. Holocene never embeds Grafana.

## 7. Recurring-work rule: does any v1c behaviour need a schedule?

The rule: Candybar is the single clock. NFR-3 (`prd.md:422-425`) and AD-19 (v1b spine `:71`; `tools/clock.test.mjs:16`, where `CLOCK_FILES` is `lock.mjs`, `hub-api/stream.mjs` and `hub-client.mjs` only) bind it. AGENTS.md `:35` adds: never a `.timer` or a launchd `StartInterval`.

| Behaviour | Needs a schedule? | How it is computed at read time |
| --- | --- | --- |
| Away flag after 30 min `offline`/`absent` (FR-28) | No | `since` (when the state was entered) plus the threshold, compared with `now`. **Gap:** readings carry `checked_at`, `age_ms*` and `received_at`, not `since` (`hub-api-contract.md:90-93`, `:184-186`). The utilisation fold already keeps per-Resource readings (`tools/registry/history.mjs:252` `createTimeline().readings`), and `reachability` events mark each state change (`README.md:351`). Add an additive `reachability.since` from the hub, or a hub-side flag carrying absolute `flag_at` times. The page must not fold `/history` itself (L4 never owns a primitive). |
| Retire suggestion after 14 days `absent` (FR-28) | No | Same `since`. Only `absent` counts, not host-`offline`. Seeded Resources cannot be retired (`hub-releases.md:200`), so suppress the suggestion for them. |
| Starvation flag for a live waiter over 15 min (FR-20) | No | `waiters[].since` exists (`hub-api-contract.md:213`, `:812`). Compare `since + 15 min` with `now`. |
| Starvation in history (FR-20, FR-27 window) | No | `waited_ms` on `acquire`/`timeout` events, plus `timeout reason: delivery-pending`. On request, from the same fold. |
| Capacity Estimate (FR-19) | No | On request, from the `/utilisation` pattern: folded timelines advanced over appended bytes, never a full walk (`hub-api-contract.md:360`). The replay and Erlang maths run in a worker thread (AD-44 `:272`). No refresh timer and no background cache warmer. |
| Time-only flips on an open page | No server clock | AD-41 and AD-43 send no frame for time-only changes, so the page re-evaluates on a client render tick. The precedent is `candybar-app.tsx:352` (`setInterval(() => setNow(Date.now()), 1000)`). That tick is UI rendering, not durable recurring work. Do **not** copy the Candybar list's 15 s poll (`candybar-app.tsx:28`, `:371`). The board must ride the relayed `/stream` (FR-24 requires an update within 2 s, `prd.md:378`). |
| Hub API down detection | Only in option (c) | A Candybar project job; otherwise Prometheus's own scrape. |

## 8. Contradictions and divergence points to surface in the spine

1. **`/capacity` meaning.** The contract's Reserved text is "how many Leases a Pool can take now" (`hub-api-contract.md:57`). FR-19 defines wait at c and c+1, savings and pinned demand. Fix it with a dated additive note when the route lands.
2. **Stale module-id note.** `hub-api-contract.md:865` still says "proposal (Q3)"; it was decided 2026-11-28. The numbering also differs across spine, epics and contract.
3. **Env-var name.** Addendum B.8 tells Holocene to read `HUB_API_URL` (`addendum.md:128`). Decided: `MOBILE_DEPLOY_HUB_API_URL`. Record it as a departure from the addendum, the way v1b did (spine `:415-426`).
4. **Control Surface Leases may be excluded as "administrative".** FR-19 excludes "long administrative holds (for example `--no-connect` holds)" from capacity (`prd.md:325`). FR-26 makes every page Lease "bound to its expiry, like a CLI `--no-connect` Lease" (`:395`). A naive `no-connect` test would drop all of Jarad's page Leases from capacity. Define "administrative" by something else, such as length or an explicit flag.
5. **Person Leases.** They stay out of the Lease ETA match (decided). They are still demand for capacity. The spine must say so, so that no builder reuses the ETA's kind filter for the Capacity Estimate.
6. **Low data has one threshold.** The PRD glossary says "One threshold for both" ETA and capacity (`prd.md:86`; v1c memlog line 13). Capacity must read `queue.eta_low_data_min_holds` (20, `README.md:96`), never a second key.
7. **Pool size changes over the window.** Every `hosts:smoke` run registers a `smoke-<id>` phone that joins `phone` for its lifetime (`hub-releases.md:201`). The live log shows 9 `res-smoke-*` locks with acquires. c, and the per-Resource rows, must use membership over time, or exclude `hosts:smoke` Claimants and smoke Resources, or the phone Pool's c and arrivals are polluted.
8. **Deferred data defects become v1c inputs:**
   - A Pool request that probes can end twice. The fix is due "when Holocene or ETA first reads Pool outcomes" (`deferred-work.md:12-14`), and capacity counts Pool arrivals.
   - DW-12: a force-released forgotten Lease's `held_ms` (up to 48 h) inflates hold time (`deferred-work.md:176-182`).
   - DW-17: a Hub API restart loses pushed Mac views until the next push, so the board shows the Mac unknown (`:216-222`).
   - DW-18: a cached utilisation fold never looks back at an earlier month (`:224-230`). A capacity estimate reusing the fold inherits it.
9. **Mac sleep produces nightly away flags.** While the Mac sleeps, its `ios-lane` reads `offline` (`source: host`), so a naive 30-min away flag fires every night. NFR-8 says to treat Mac data as possibly stale. Separate host-stale from device-away.
10. **Catch-up waits and starvation.** A catch-up wait of up to `catchup_pending_wait_min` (30 min, `README.md:94`) is a `hub-job` wait. FR-7 exempts only the short attempt (`prd.md:177`). Decide whether a contention-pending catch-up wait over 15 min counts as starvation.
11. **Observability versus AD-26.** Standard Prometheus scraping of a host service needs a non-loopback bind (section 6). Any v1c AD that opens a listener weakens AD-26 and must be surfaced as a conflict.
12. **Design of record.** AGENTS.md calls `design-hub-v1.1.md` the design of record. It has no Registry or Hub API content, and `features.md` predates v1b's services.

## 9. Live data that shapes v1c (read-only, 2026-11-28)

- The Event Log started `2026-11-24T02:08:10Z` (first `/history` entry). That is about 4.5 days of big-chungus history, plus a Mac replica (`replicas/mac/2026-11.jsonl`, 3874 lines).
- The 14-day baseline window (`prd.md:481`) fills around 2026-12-08. Expect most per-Resource estimates to carry `low_data` at ship.
- Acquires by lock and kind:

  | Lock | deploy job | hub-job job | agent lease |
  | --- | --- | --- | --- |
  | `adb` (S26) | 305 | 452 | 3 |
  | `s24` | n/a | 35 | 57 |

  Flexible phone demand is mainly agents on the S24. Pinned demand is deploys on the S26. Hub-job attempts dominate the raw counts and must be excluded (FR-19 `prd.md:325`).
- Timeouts:

  | Claimant kind | Reason | Count |
  | --- | --- | --- |
  | hub-job | deadline | 52 |
  | hub-job | catchup-idle | 33 |
  | agent | deadline | 4 |
  | deploy | delivery-pending | 1 |

- The longest recorded `waited_ms` is 11.7 min, so no wait has yet crossed the 15 min starvation threshold.

## 10. Recommendations for the v1c spine

1. Inherit AD-1..AD-49 read-only, starting at AD-50 (v1c memlog line 9). Add a "Departures" row for addendum B.8 `HUB_API_URL`, replaced by `MOBILE_DEPLOY_HUB_API_URL` (module id `mobile-deploy-hub`, [ADOPTED] 2026-11-28).
2. One owner for v1c judgements. A pure `tools/registry/capacity.mjs` (beside `history.mjs`) computes FR-19 from the existing fold. Starvation and away flags are computed by the hub at read time from absolute times plus strict policy thresholds. Holocene applies only `now`. The policy goes in a new strict block (for example `signals`: `starvation_wait_min: 15`, `away_flag_min: 30`, `retire_suggest_absent_days: 14`), parsed like AD-46. Low data reuses `queue.eta_low_data_min_holds`.
3. Additive contract work in one place:
   - `GET /capacity?pool|resource&from&to` (Hub API only, keyed by host, `partial` and `synced_through` as `/utilisation`), with sample size, window, utilisation, method and `low_data` always present (FR-19 `prd.md:323`).
   - An additive `reachability.since`.
   - Fix the Reserved description.
   - Rewrite `contract.test.mjs:833-847`, extend `contract-freeze.json`, add `Calls` cells, and keep `contract` 1.
4. No new clock: state AD-19 and NFR-3 compliance per behaviour (section 7). The page re-evaluates time-derived flags on a client render tick. The board rides the relayed `/stream`, never a poll.
5. Observability: decide between options (a), (b) and (c) in section 6.4 as an explicit AD. Recommended: (c) a Candybar probe writing a textfile gauge for up and down, plus (b) change-written state gauges. Neither touches AD-26. Hub API down is `warning`; Mac agent asleep is not alerted. No Bloodbank Hold or starvation events (PRD §7.2, [ADOPTED]). Hand journald→Loki for every big-chungus user unit to `33GOD/monitoring` as a ticket there, and fix the `monitoring-stack` skill's stack path in `~/code/skillex` (not here).
6. Doctrine: record that the Control Surface is a component page in L4 Holocene with no `features.toml` entry. The hub never calls Holocene. Holocene reuses its Candybar relay helper rather than copying it, uses pjangler for any repo-to-project link, and shows holders as given.
7. Epics: `epics-v1c.md`, starting at Epic 11. The overview carries the Belsky level line, the per-epic FRs and ADs, and the ship-story ACs (check on Node 24 and 26, release with six strict dry runs, `hosts:install`, a live check, notes statements, `git unpushed` clean).
   - Hub-side epics: capacity and starvation, signals, observability.
   - The page epic is ticketed in Holocene (two-level BMAD); its ship is a push-to-main deploy plus a live check.
   - Order: the hub release first, or the page tolerates fields being absent.
   - Consider one hub release for all hub-side v1c work, because each release costs six app dry runs and versions burn often.
8. The v1c ship stories update `docs/features.md` (Hub API, Registry, page) and the stale contract note, and state in the release notes that `contract` stays 1 and the deploy path still never depends on either service.
