---
status: final
release: v1c
stepsCompleted: [step-01-validate-prerequisites, step-02-design-epics, step-03-create-stories, step-04-final-validation]
inputDocuments:
  - _bmad-output/planning-artifacts/prds/prd-mobile-deploy-hub-2026-11-21/prd.md
  - _bmad-output/planning-artifacts/prds/prd-mobile-deploy-hub-2026-11-21/addendum.md
  - _bmad-output/planning-artifacts/prds/prd-mobile-deploy-hub-2026-11-21/.memlog.md
  - _bmad-output/planning-artifacts/architecture/architecture-mobile-deploy-hub-v1c-2026-11-28/ARCHITECTURE-SPINE.md
  - _bmad-output/planning-artifacts/architecture/architecture-mobile-deploy-hub-v1c-2026-11-28/.memlog.md
  - _bmad-output/planning-artifacts/architecture/architecture-mobile-deploy-hub-v1a-2026-11-23/ARCHITECTURE-SPINE.md
  - _bmad-output/planning-artifacts/architecture/architecture-mobile-deploy-hub-v1b-2026-11-24/ARCHITECTURE-SPINE.md
  - _bmad-output/planning-artifacts/epics-v1a.md
  - _bmad-output/planning-artifacts/epics-v1b.md
created: '2026-11-28'
updated: '2026-11-28'
---

# Mobile Deploy Hub: Epic Breakdown, Hub Resource Registry v1c

## Overview

This document breaks the **v1c** release of the Hub Resource Registry into epics and stories (PRD §7.1, "the Control Surface and the numbers"). It covers FR-19 (Capacity Estimate), FR-20 (starvation signal) and FR-24 to FR-28 (the Control Surface), plus what the v1c spine binds: the additive hub-side seams (`/status.signals`, `since` on readings, `holds` on timeout events, the `delivered` event, the Reservation force-release forward), the strict policy blocks, the observability probe, and the Holocene module, relay and page. v1a (AD-1 to AD-22) and v1b (AD-23 to AD-49) are settled and shipped; the v1c spine (AD-50 to AD-68) is binding. A story that seems to need something the spine forbids is a spine change, not a local workaround. Every story cites the `AD-n` that governs it.

**Neighbouring level (belsky-doctrine).** The asks behind v1c are "should I buy another phone?" and "let me see and act on my devices from a browser". Each is built for every Resource, Pool and Claimant, one level up: any Pool or Resource gets the same Capacity Estimate by the same bounded trace replay, and any registered Resource gets the same board, actions and signals through one Holocene module whose only authority is the hub's own contract. Jarad's real use (the UJ-4 capacity panel on the phone Pool, registering a Pixel from the couch) is the acceptance test. Nothing here adds a threshold to the page, a second estimator, or a listener the spine forbids.

v1c is the first slice with a user interface. There is no separate UX document: the design contract is the v1c spine itself (AD-61 to AD-66) plus Holocene's Candybar page and module templates, which the spine adopts verbatim. The UX-derived requirements are listed under UX Design Requirements.

Two repos besides this one receive code: the Control Surface module, relay and page land in `~/code/33GOD/holocene`, and the Prometheus rules land in `~/code/33GOD/monitoring`. Every story that touches one names it.

## Assumptions and open questions carried into this breakdown

The v1c spine has no open questions (its OQ1 was closed by Jarad on 2026-11-28 with the `ownHolders` map, AD-66). These assumptions are made by this breakdown, not the spine; each is reversible.

- **A1. Release cadence.** The spine's roll-out says "one or more hub releases" (AD-67). Following v1b's assumption A1, every v1c hub change is additive to contract 1 (pinned readers ignore `signals`, `since`, `holds`, the `delivered` event and `/capacity`), so this breakdown ships one hub release per hub epic (`mise run release -- X.Y.Z`, then `mise run hosts:install` on both hosts), each ship story being the last of its epic. To collapse to fewer releases, run only Story 12.7 and 13.3's release steps; no story's acceptance depends on an earlier release having been cut.
- **A2. Epic numbering.** v1a shipped Epics 1 to 4, v1b Epics 5 to 10. v1c continues at Epic 11 so sprint keys never collide.
- **A3. The Holocene train is three pushes, not one.** AD-67 says "the page ships as a Holocene push to main, after the hub release it reads". The relay extraction (Epic 14) and the module (Epic 15) are invisible until the page consumes them, and each is independently revertible, so each Holocene epic ships as its own push to main; the page's push (Epic 16) is the one AD-67's public ship check gates. To ship one push instead, land the stories of Epics 14 to 16 on one branch and push once; no acceptance criterion changes.
- **A4. The Prometheus rules land last.** The spine's roll-out order is: hub releases plus the Candybar job, then the Holocene push plus the public ship check, then the `33GOD/monitoring` rules. The rules story therefore sits in the closing Epic 17, after the page ships, even though its content depends only on Epic 13's probe series.
- **A5. UX requirements are derived from the spine.** No bmad-ux run exists for v1c. The UX Design Requirements below are extracted from AD-57, AD-61 to AD-66 and the Candybar template the spine adopts; each cites its AD.
- **A6. Live checks are operator checks.** Live device, Mac sleep/lid, look and taste checks are never acceptance blockers and never questions for Jarad: they are written into the ship stories as checks the operator performs and counts as passed.
- **A7. The Release-policy question (should `mise run release` re-run failed dry-run jobs once before moving `v1` back) is out of v1c scope.** It stays open with Jarad from 2026-11-25, carried by the spine's Deferred list; no v1c story depends on it.

## Requirements Inventory

### Functional Requirements

Requirements in v1c scope (PRD §4, §7.1). Everything else shipped in v1a or v1b and is untouched.

- **FR-19: Capacity Estimate.** For any Pool or single Resource, over a chosen window, the hub reports: arrival rate, mean and variance of hold time, measured mean and p95 wait; the mean wait with one more Resource as a range, and the waiting saved per week in hours; and how much of the demand names a single Resource and cannot move. The estimate always reports sample size, window, utilisation and method. With low data it shows no modelled point number and gives the one-more-Resource wait as a range from replaying the logged arrivals and holds. Hub-job attempts, internal locks and long administrative holds are excluded and listed separately.
- **FR-20: Starvation signal.** The hub flags any Claimant that waited longer than 15 minutes, and any deploy delivery that went pending because of a Hold, and shows it on the Control Surface. A pending-by-contention delivery appears on the Control Surface within 2 seconds, with the Holds that blocked it.
- **FR-24: Resource board.** The Control Surface shows every Resource and Pool with its Reachability, current Hold (Claimant, why, since, expected end) and Queue (position, Claimant, ETA), updating live, and marks the deploy targets. The board updates within 2 seconds of a change. When the Hub API is unreachable, the board says so, shows the time of the last good data, and offers no write actions. Mac data is marked stale while the Mac is unreachable.
- **FR-25: Register and edit from the Control Surface.** Jarad can register a discovered device, register one by hand, edit it and retire it. Registering from the Control Surface produces the same Registry entry as FR-1 through the Hub API, and the Resource appears on the board within 2 seconds. Every FR-1 and FR-2 refusal is shown with its reason, and the form keeps what Jarad typed.
- **FR-26: Act on Holds.** Jarad can lease a Resource for himself, release his own Leases, cancel Reservations, override FR-31, and force-release with confirmation (FR-11). A Lease taken from the Control Surface is bound to its expiry, like a CLI `--no-connect` Lease, and survives closing the tab. It shows as Jarad's on `hub-device status`. Each action shows its result or its refusal, and the board reflects it within 2 seconds.
- **FR-27: History and capacity panel.** The Control Surface shows per-Resource utilisation and wait history over a chosen window, and the Capacity Estimate for each Pool. The window can be set to 1, 7, 14 or 30 days. The panel shows every FR-19 figure with its sample size, method and "low data" flag, and never hides the flag.
- **FR-28: Starvation and away alerts on the Control Surface.** The Control Surface surfaces FR-20 starvation signals and Resources that have been `offline` or `absent` too long. A Resource whose last readings have been `offline` or `absent` for more than 30 minutes is flagged; after 14 days `absent` the Control Surface suggests retiring it.

Supporting requirements the v1c work leans on but does not reopen: FR-7 (hub-job waiters are never starving), FR-11 (the confirmation step is the page's; a Job Hold can never be force-released), FR-14 (the stream the page rides), FR-21 (the contract the module codes against), FR-22 (page actions equal CLI actions through the same library), AD-22's revisit trigger (the `ios-contention-revisit` flag on `/capacity`), SM-3 (time to register under 1 minute) and SM-5 (Capacity Estimate credibility).

### NonFunctional Requirements

- **NFR-3: No new clock.** Nothing in v1c adds a hub timer; expiry, grace and time-only flag changes are judged by the reader from absolute times. The one recurring job (the health probe) is a Candybar manifest.
- **NFR-4: Node only.** All new hub code is Node 24 ESM with `node:` builtins and no dependencies. Holocene code is TypeScript (the hub's `.mjs` rule binds hub code only), with undici ^8.14.0 as `apps/api`'s one new dependency.
- **NFR-5: Hermetic tests.** Hub: `node --test` with `hermetic()`, fixtures for every AD rule, the closed-form vectors, the 400 000-arrival property trace, hand traces and the timing fixtures. Holocene: `node --import tsx --test` with injected `fetchImpl` and `baseUrl` in every test; no test reaches 127.0.0.1:8794, because CI runs on big-chungus beside the live hub.
- **NFR-6: Reach and access.** v1c opens no listener. The Hub API stays loopback-only; Holocene reaches it server-side; Holocene's Google sign-in at Traefik is the only gate for people, and `X-Forwarded-User` is the accepted identity boundary. Claimant and holder names are recorded as given.
- **NFR-7: Latency.** A one-target `/capacity` answer meets AD-44's 200 ms at the realistic size (about 6 000 requests per 30 days across all locks), and the 30 000-request stress fixture answers under 1 s of wall time with yields, so the event loop never blocks.
- **NFR-8: The Mac is a laptop.** Away comes from device readings only; host silence is not away. The Mac section always shows its view's age and reads unreachable only while `stale.mac.unreachable` is non-null. The probe never ssh-es the Mac, and nothing alerts on it: a sleeping Mac is normal.

### Additional Requirements

From the v1c spine. There is no starter template; this is brownfield work on the v1b substrate (`tools/hub-api/*`, `tools/registry/*`, `tools/device/*`, `tools/host-agent/*`, `tools/ci/lib/*`), plus new hub directories `tools/probe/`, new Holocene files, and rules in `33GOD/monitoring`.

- **One owner for every judgement (AD-50):** the hub computes the Capacity Estimate and every signal and serves them as figures and absolute times. A consumer compares a served time with its own `now` and does nothing else: the page renders, sorts and filters, and never computes a statistic, a threshold or a duration from raw events. Thresholds exist only in `policy.json`. Only the Hub API computes `signals`; a Host Agent view carries none.
- **Capacity math (AD-51 to AD-54):** one pure deterministic `estimate` plus `replay` in `tools/registry/capacity.mjs`, reusing `percentile` from `eta.mjs`; the demand sample defined once by `capacity-fold.mjs` (arrivals, outcomes, exclusions with counts, fixed blocks, membership as of `to`); the always-on method a bounded trace replay at c and c+1 with an optimistic and a pessimistic scenario over the full and leave-one-day-out traces and no random generator; savings the paired difference of replayed waiting; the modelled Erlang C × Allen-Cunneen point only where valid (enough holds, low pinned share, flexible arrivals, E < c); never an Erlang A number.
- **`GET /capacity` and its fold (AD-55, AD-56):** one additive route of contract 1, Hub API only, served from a fold that advances on request over appended bytes (256 KiB chunks, `setImmediate` yields, per-host month positions, memo by `(target, from, to, positions)`), never blocking the event loop, never on a timer.
- **Signals (AD-57 to AD-59):** `/status` gains additive `signals` computed in the status-document render at the same `at` as `stale`, never cached; starving covers every waiter except `hub-job`; pending opens at the Android `delivery-pending` timeout and closes only at a `delivered`, a same-repo `refused`, or a same-repo deploy `acquire`; away comes from device readings with `since`, host silence is not away; retire suggestions name runtime Resources only.
- **Event additions (AD-58, AD-59, AD-57):** `timeout` events gain `holds`/`holds_more` (cut, with `fit()` shortening before it would skip a line); the catch-up writes one `delivered` event per installed build through `lock.mjs`'s `noteDelivered`; readings carry `since` through `stamp`, `serve` and `receive`, with the Host Agent as the Mac's reachability appender; `statusView` waiter rows carry `claimant_kind`.
- **Strict policy blocks (AD-60):** `signals` and `capacity` blocks parsed with exact key lists and range checks like AD-46; the low-data threshold stays `queue.eta_low_data_min_holds` (20) with no second key; changing a value is a hub release.
- **The Holocene boundary (AD-61, AD-62):** module id `mobile-deploy-hub` under `/api/modules/mobile-deploy-hub/*`, upstream `MOBILE_DEPLOY_HUB_API_URL` default `http://127.0.0.1:8794`, every hub call from `apps/api`; the module requires `/health.contract === 1`, validates only the fields it uses, degrades per source and per panel, and offers no write when the hub is down.
- **One SSE relay (AD-63):** `sse-relay.ts` extracted from `candybar.ts` with per-caller options, Holocene's own headers, `Last-Event-ID` then `?after` validation, one upstream connection per viewer with abort, keepalive-to-ping translation as the hub module's liveness path, and the shared client stream in `apps/web/app/hub/` with the snapshot-plus-stream pattern, 45 s silence watchdog and page-owned reconnect.
- **Page writes (AD-64, AD-65, AD-66):** a server-side allowlist with bodies built from validated fields; page-minted Lease ids (`l-`/`e-` plus 12 lowercase hex) kept in `sessionStorage` until resolved; every write's upstream leg bound by the hub through the exported per-class timeout table (read 4 s; history 10 s; write 25 s; slot force-release 210 s; emulator take 900 s; stream 10 s then three keepalives); the actor is the `X-Forwarded-User` email recorded verbatim with `via: "control-surface"`, and "own" follows the `ownHolders` module config; a lost answer resolves from the board and the write is never repeated.
- **The Reservation force-release forward (AD-64 hub half):** the Hub API wraps the route in `hold()` and forwards by `name` with no carried `resource` when the name is another host's reservable lock; the Host Agent's public route stays gated; body keys and refusals unchanged.
- **Two release trains, hub first (AD-67):** hub-side v1c ships as hub releases with `hosts:install` on both hosts; the page ships as a Holocene push to main after the hub release it reads, degrading on any older hub; the public ship check proves the stream through `https://holocene.delo.sh`; rollbacks are per train and need each other never.
- **Observability without a listener (AD-68):** a Candybar `exec` job runs `health-probe.mjs` every 2 minutes against the Hub API only and writes the node-exporter textfile atomically with bounded labels; Prometheus rules in `33GOD/monitoring` alert warning on the Hub API down or the probe stale, never on the Mac; the hub service writes no metrics file and opens no port; no Bloodbank events.
- **Contract conventions:** every v1c field is additive to contract 1 and documented in `docs/hub-api-contract.md` with a dated note; removing or renaming one is a new contract version. v1c adds no hub error code (`/capacity` reuses `HUB_USAGE` and `HUB_NO_ROUTE`); the module's own refusals are problem+json (`MDH_USAGE`, `MDH_NO_IDENTITY`, `MDH_HUB_DOWN`, `MDH_CONTRACT`, `MDH_UNKNOWN`). Capacity flags are the closed set `low-data`, `no-flexible-demand`, `high-abandonment`, `model-mismatch`, `transient`, `partial`, `ios-contention-revisit`; the page renders unknown flags as text and never hides one. Log markers: `HUB_CAPACITY`, `HUB_PROBE`.

### UX Design Requirements

No bmad-ux document exists for v1c. These requirements are extracted from the v1c spine's page decisions (AD-61 to AD-66), the signals rules (AD-57) and the Candybar template the spine adopts. Each is specific enough to generate testable acceptance criteria; all land in the Holocene repo.

- **UX-DR1 (AD-61):** The page is `apps/web/app/mobile-deploy-hub/` at `/mobile-deploy-hub` in the System nav group, with a nav icon, the nav test's href list and the EXPERIENCE.md "System contains…" line, rendering inside `HubShell` with the Ledger tokens in `hub.css`.
- **UX-DR2 (AD-63, FR-24):** The board updates live within 2 seconds through the snapshot-plus-stream pattern (one `parseStatus` for the snapshot and every `ready`, `status` and `reset` frame), never a poll; the page owns reconnect with backoff from 1 s to 30 s and `?after=<last id>`.
- **UX-DR3 (AD-62):** Every read carries the Candybar `source` shape (`name`, `value` live|stale, `ageSeconds`, `maxSeconds`, `down`, `detail`); when the Hub API is unreachable the board says so, shows the time of the last good data and offers no write action.
- **UX-DR4 (AD-62, NFR-8):** The Mac section always shows its view's age from `stale.mac.since` and reads unreachable only while `stale.mac.unreachable` is non-null; an old view on a reachable Mac reads "last change <age> ago", never "down".
- **UX-DR5 (AD-62):** A 404 `HUB_NO_ROUTE` on `/capacity`, or an absent `signals`, `reachability.since` or event `holds`, makes that one panel say the hub predates it; the rest of the page works.
- **UX-DR6 (AD-64, FR-11):** Force-release, Reservation cancel and override need a page confirm dialog with a required `why`; the hub still refuses an empty one.
- **UX-DR7 (AD-64, FR-25):** Every refusal reaches the page with its problem `code`, `reason`, `exit`, `detail` and any extension intact; the page shows the reason and keeps everything typed in the form.
- **UX-DR8 (AD-57, FR-28):** Signals entries are listed as soon as their condition starts, carrying the absolute time at which they cross their threshold; the page re-evaluates on its 1 s render tick, shows the flag when `now ≥` that time, shows a pending entry at once, and prints the age of `view_at` beside an away or retire flag.
- **UX-DR9 (AD-54, FR-27):** The capacity panel offers windows of 1, 7, 14 and 30 days, reads on open, on a window change and on an explicit refresh (never on a frame), shows every figure with its sample size, method, `low_data` and `pinned_share` beside it and never hides a flag, and makes `no-flexible-demand` the headline when flexible arrivals are 0.
- **UX-DR10 (AD-65, FR-26):** A write answer that is neither a 2xx module body nor problem+json with a `code`, and any network error, is unknown: the row shows the action in progress, the action is disabled, the outcome is resolved from the board (or `GET /leases/<id>` for a `linux` Resource), and the page never repeats the write; an id the board has not shown by its class bound plus 30 s reads "not taken".
- **UX-DR11 (AD-64, FR-11):** A Job Hold row offers no action and links to `https://github.com/<repo>/actions/runs/<run>` from the row's repo and run; a local run or the catch-up (no run) shows its holder only.
- **UX-DR12 (AD-61, SM-3):** The register form re-reads `discovery` when it opens, and the page re-reads `pools` when a `status` frame's `registry.rev` changes.

### FR Coverage Map

| Requirement | Epic | Stories |
| --- | --- | --- |
| FR-20 (starvation signal) | Epic 11, Epic 16 | 11.2, 11.4, 11.6, 11.7, 11.8; 16.2 |
| FR-28 (away and retire alerts) | Epic 11, Epic 15, Epic 16 | 11.5, 11.6, 11.7; 15.2; 16.2 |
| FR-19 (Capacity Estimate) | Epic 12, Epic 16 | 12.1 to 12.6; 16.5 |
| FR-27 (history and capacity panel) | Epic 12, Epic 15, Epic 16 | 12.5; 15.1; 16.5 |
| FR-24 (Resource board) | Epic 14, Epic 15, Epic 16 | 14.1, 14.2; 15.1, 15.2; 16.1 |
| FR-25 (register and edit from the page) | Epic 15, Epic 16 | 15.3; 16.3 |
| FR-26 (act on Holds) | Epic 11, Epic 15, Epic 16 | 11.9; 15.3, 15.4, 15.5; 16.4 |
| FR-14 (the stream the page rides) | Epic 14, Epic 15, Epic 16 | 14.1, 14.2; 15.1; 16.1 |
| FR-11 (page confirmation; a Job Hold is never force-released) | Epic 15, Epic 16 | 15.3; 16.4 |
| FR-7 (hub-job waiters are never starving) | Epic 11 | 11.6 |
| SM-3 (time to register) | Epic 16 | 16.3 |
| SM-5 (Capacity Estimate credibility) | Epic 12 | 12.1, 12.5, 12.6 |
| NFR-3 (no new clock) | Epic 11, Epic 12, Epic 13 | 11.4, 11.7; 12.2; 13.2 |
| NFR-4 (Node only) | Epic 11, Epic 12, Epic 13 | every hub story |
| NFR-5 (hermetic tests) | all | every story |
| NFR-6 (reach and access) | Epic 15, Epic 16 | 15.4; 16.6 |
| NFR-7 (latency) | Epic 12 | 12.2, 12.4, 12.5 |
| NFR-8 (the Mac is a laptop) | Epic 11, Epic 15, Epic 16, Epic 17 | 11.5, 11.6; 15.2; 16.1; 17.1 |

Out of v1c by the PRD's own split: FR-1 to FR-18, FR-21 to FR-23 and FR-29 to FR-31 shipped in v1a and v1b. Remote waiting, priority classes, fencing tokens and Bloodbank Hold events stay in PRD §7.2; the spine's Deferred list (a `try-busy` event, Erlang A, the iOS build/lane split, queued waits from the page, a Grafana dashboard, journald-to-Loki, DW-17/DW-18, the `features.toml` atom, and the Holocene and edge chores) is untouched by every story.

## Epic List

Numbering starts at 11 so sprint keys never collide with v1a's Epics 1 to 4 and v1b's Epics 5 to 10. Hub epics ship as hub releases (assumption A1); Holocene epics ship as pushes to main (assumption A3). AD-67 orders the trains: every hub epic ships before the Holocene page, and the monitoring rules land last (assumption A4).

### Epic 11: See who is starving, what went pending, and what has been away too long

The hub computes every v1c judgement except capacity, once, and serves it as absolute times: `/status.signals` lists starving waiters, pending deliveries, away Resources and retire suggestions; every timeout event names the Holds that blocked it; every Reachability reading says how long its state has held; and `hub-device status` shows the same Signals section. Repo: `mobile-deploy-hub`.
**FRs covered:** FR-7 (hub-job never starving), FR-20, FR-28 (hub half), FR-26 (the hub half of the Reservation forward)
**Decisions:** AD-1, AD-2, AD-9, AD-22, AD-31, AD-35, AD-41, AD-49, AD-50, AD-57, AD-58, AD-59, AD-60, AD-64 (hub half)

### Epic 12: Ask how much waiting one more device would save

For any Pool or Resource and any window, the hub answers with measured figures always, a replayed range at one more Resource always, a modelled point only where it is valid, and its sample size, method and flags on every answer — served over `GET /capacity` and printed by `hub-device capacity`. Repo: `mobile-deploy-hub`.
**FRs covered:** FR-19, FR-27 (the `/capacity` half), SM-5
**Decisions:** AD-44, AD-46, AD-50, AD-51, AD-52, AD-53, AD-54, AD-55, AD-56, AD-60, AD-62's revisit flag (AD-58)

### Epic 13: The hub is watched without opening a port

A Candybar `exec` job probes the Hub API every two minutes and writes the node-exporter textfile with bounded labels, so Prometheus can watch the service, the Mac's view age and the signal counts with no new listener and no ssh to the Mac. Repo: `mobile-deploy-hub` (the Candybar manifest lives here too).
**FRs covered:** none directly (observability deferred from v1b; supports FR-20, FR-24)
**Decisions:** AD-19, AD-23, AD-26, AD-68, NFR-8

### Epic 14: One stream relay in Holocene

The SSE relay moves out of `candybar.ts` into one helper both modules use, with the shared client stream in `apps/web/app/hub/` — and Candybar's page behaves byte-for-byte as before. This is the substrate the board rides. Repo: `~/code/33GOD/holocene`.
**FRs covered:** FR-14 (the page's half), FR-24 (substrate)
**Decisions:** AD-43, AD-63

### Epic 15: The Control Surface's server-side door to the hub

One Holocene API module mirrors the hub's reads, forwards exactly the allowlisted writes with validated bodies and per-class upstream bounds, records the authenticated person as the actor, and degrades per source when the hub is old or down. The browser never calls the Hub API. Repo: `~/code/33GOD/holocene`.
**FRs covered:** FR-24, FR-25, FR-26, FR-27, FR-28 (the server-side half of each), FR-11 (the refusal half)
**Decisions:** AD-26, AD-27, AD-36, AD-37, AD-38, AD-46, AD-48, AD-61, AD-62, AD-64, AD-65, AD-66

### Epic 16: The Control Surface: every device, live, in any browser

Jarad opens `/mobile-deploy-hub` in the System group and sees every Resource, Hold, Queue and signal update within two seconds; registers, edits and retires devices; leases, extends, releases, cancels and force-releases with confirmations; and reads the capacity panel with its flags always showing. The page ships as a Holocene push after the hub releases it reads, proved through the public edge. Repo: `~/code/33GOD/holocene`.
**FRs covered:** FR-24, FR-25, FR-26, FR-27, FR-28, SM-3
**Decisions:** AD-50, AD-54, AD-57, AD-61, AD-62, AD-63, AD-64, AD-65, AD-66, AD-67

### Epic 17: Close out v1c

Prometheus alerts on the Hub API down or the probe stale (never on the Mac), the hub's docs of record name the Registry, Hub API and Control Surface, and every repo v1c touched is clean and pushed. Repos: `~/code/33GOD/monitoring` (rules), `mobile-deploy-hub` (docs).
**FRs covered:** none directly (close-out; supports FR-20, FR-24)
**Decisions:** AD-67 (roll-out order), AD-68 (alerts), the spine's Deferred (docs of record)

**Dependencies:** each epic builds on the ones before it and works without the ones after it.
- Epic 12 uses Epic 11's `signals.mjs` (`isStarving`, `pendingOpen` are the one predicate) and the policy blocks of Story 11.1.
- Epic 13 reads Epic 11's `/status.signals`; it needs nothing from Epic 12 and tolerates its absence (zero signal counts).
- Epic 14 depends on no hub work; it must not regress Candybar, which is its acceptance.
- Epic 15 uses Epic 14's `sse-relay.ts` and reads the contract Epics 11 and 12 serve; it degrades on an older hub (AD-62), so an earlier push is safe, but the page it feeds must ship after the hub releases (AD-67).
- Epic 16 uses Epic 15's module and Epic 14's client stream.
- Epic 17 uses Epic 13's probe series and, by AD-67's roll-out, runs after Epic 16's push.

**File-churn check.** `routes.mjs` is touched by Epics 11 and 12, `readings.mjs`/`reachability.mjs` by Epic 11 only, `candybar.ts` by Epics 14 and 15, and the `apps/web/app/hub/` shared client by Epics 14 and 16. This is meaningful overlap on the hub's front door and Holocene's stream path, and the split is kept for risk and train-order reasons, not file isolation: Epic 11 ships the judgements with no consumer yet (rollback is `hosts:install` of the previous tag), Epic 12 ships the only heavy compute on its own release so its timing fixtures gate it alone, Epic 14 isolates the regression risk to the already-shipped Candybar page in one small revertible push, and AD-67 forbids the page shipping before the hub releases it reads. Each ship in between is real value (signals in the CLI, a capacity answer, an alive-check, an unchanged Candybar, a working module).

---

## Epic 11: See who is starving, what went pending, and what has been away too long

Everything in this epic runs inside the hub (`mobile-deploy-hub` repo); the page consumes it in Epic 16. The deploy path's only touches go through `lock.mjs`'s own event path (AD-1, AD-9, AD-25). It ships as its own hub release (Story 11.10).

### Story 11.1: v1c tuning lives in two strict policy blocks

As the hub maintainer,
I want every v1c threshold in `policy.json` parsed as strictly as every other block,
So that no threshold hides in the page, an env var or a second key, and changing one is a hub release (AD-60, AD-46, AD-11).

**Acceptance Criteria:**

**Given** `policy.json`
**When** this story lands
**Then** it gains `signals: {starvation_wait_min: 15, away_flag_min: 30, retire_suggest_absent_days: 14, pending_lookback_days: 30}` and `capacity: {admin_hold_min: 240, default_window_days: 14, max_window_days: 30, warmup_h: 24, model_max_pinned_share: 0.2, abandon_flag_share: 0.1, fidelity_band: [0.5, 2], contention_revisit_count: 2, contention_revisit_days: 14}`
**And** the `capacity` block's values are inert until Epic 12 reads them.

**Given** `policy.mjs`
**When** it parses either block
**Then** it applies AD-46's exact key lists and range checks: every count, minute, hour and day is a positive integer; `max_window_days` ≥ `default_window_days`; every share is in (0, 1); `fidelity_band` is `[lo, hi]` with 0 < lo < 1 < hi
**And** a missing, unknown or out-of-range value fails the parse with the existing `policy.json: …` error, so the gate and the Hub API refuse to start on it, asserted by table tests.

**Given** the low-data threshold
**When** any v1c code needs it
**Then** it reads `queue.eta_low_data_min_holds` (20) and no second key exists, asserted by a conformance test that fails if another key whose name contains `low_data` appears in `policy.json`.

**Given** Holocene
**When** it needs a threshold
**Then** it reads none: every threshold lives in `policy.json` and reaches every consumer only as hub-computed absolute times (AD-50), asserted by a conformance test that finds no threshold literal outside `policy.json` and `policy.mjs` in the hub source.

### Story 11.2: Waiter rows carry their Claimant kind

As the signals builder,
I want every waiter row in a status view to say what kind of Claimant waits,
So that starving is computed from the view alone and a catch-up retry is never flagged (AD-57, FR-7).

**Acceptance Criteria:**

**Given** `claims.mjs` `statusView`
**When** a waiter row is rendered
**Then** it gains the additive `claimant_kind` from its ticket, and a row whose ticket predates the field builds its Claimant with `kind: null`
**And** a row with no `claimant_kind` falls back to `hub-job` or `deploy` from the row's `kind` by `eventOf`'s rule.

**Given** the Claimant object
**When** any v1c code builds one from a row
**Then** it is `{kind, holder, repo, run}`, never a string, asserted by row fixtures including a v1.2.46-shape ticket with no `claimant_kind`.

**Given** an old pinned reader
**When** it reads a waiter row with `claimant_kind`
**Then** it ignores the field (AD-2), asserted by a fixture.

### Story 11.3: A timeout event names the Holds that blocked it

As Jarad reading a red job,
I want the timeout event to name the Holds that blocked the delivery,
So that the page and the CLI can show what blocked it from the event alone (AD-58, FR-20).

**Acceptance Criteria:**

**Given** `queuedLock` writing a `timeout` event
**When** the event is appended
**Then** it gains additive `holds` = `holdsOf(owner, blockers)` cut to its first 8 entries, each `why` cut to 120 code points with an ellipsis, and `holds_more` with the count cut off, absent when 0
**And** the `HUB_LOCK_TIMEOUT` error's `.holds` and the receipt's `contention.blocked_by` stay uncut.

**Given** `events.mjs` `fit()`
**When** a timeout line would exceed its budget
**Then** a holds step runs before any line is skipped: drop every `why` inside `holds`, then trailing entries adding each to `holds_more`, then `holds` and `holds_more` together
**And** a test writes a timeout with 20 blockers of 2 KiB `why` and asserts the line is written under 4096 bytes.

**Given** an old pinned reader
**When** it reads a timeout event with `holds` and `holds_more`
**Then** it ignores the fields (AD-2), and an event from an older pin with no `holds` still reads, its `blocked_by` string intact.

**Given** the contract doc
**When** this story lands
**Then** the additive `holds` and `holds_more` fields are documented with a dated note and the contract test passes.

### Story 11.4: The catch-up writes delivered, and the pending fold keeps the ledger

As Jarad,
I want a delivery that went pending to stay on the books until something actually installs or supersedes it,
So that "pending" never silently means "forgotten" (AD-58, FR-20, FR-30, AD-22).

**Acceptance Criteria:**

**Given** `lock.mjs`
**When** this story lands
**Then** it exports `noteDelivered` beside `noteRefused`, and stays the only `appendEvent` caller (AD-9), asserted by the conformance test.

**Given** the catch-up installing pending builds
**When** one pass installs them
**Then** it writes one additive `delivered` event per build through `noteDelivered`, because one pass installs every pending build of its platform under one `acquire` that names only one delivery
**And** each event carries the build's `delivery.repo` and `delivery.run`, and a write failure is logged and never fails the install (AD-9).

**Given** `tools/hub-api/pending.mjs`
**When** it folds the own log
**Then** a pending opens at a `timeout` event with `reason: delivery-pending` — which only the Android lane writes, in the own log — and an `ios-lane-contention` timeout never enters `pending` (AD-22: iOS contention is red, not pending)
**And** it closes at the first of: a `delivered` event on the same lock whose `delivery.repo` is the pending's repo and whose `delivery.run` is the pending's run or newer; a `refused` event whose `delivery.repo` is the pending's repo; or a later `acquire` on the same lock by a `deploy` Claimant whose `claimant.repo` is the pending's repo.

**Given** a `hub-job` acquire alone
**When** it happens on the pending's lock
**Then** the pending stays open — the catch-up may take the S26 and install nothing while it is away — a pending never expires on time, and `latest.json`'s `device.status` stays the record of what is installed (`pending.mjs` reads events only).

**Given** `changes.mjs`
**When** its re-read runs
**Then** the pending fold advances over the same new own-log lines the re-read sends as `event` frames, before the status document is rendered, and the first snapshot after a start reads back `signals.pending_lookback_days` of the own log in 256 KiB chunks with `setImmediate` yields
**And** the fold never calls `coverPeers` or `/agent/sync` and starts no timer (NFR-3).

**Given** the hermetic suite
**When** it runs
**Then** it covers open, each close path, the hub-job non-close, a restart rebuilding from the lookback, and an `ios-lane-contention` timeout left out.

### Story 11.5: Every Reachability reading says how long its state has held

As the away signal,
I want every reading to carry `since` from its host's own log,
So that a Hub API restart never resets an away clock and the Mac owns its own readings (AD-59, AD-35, AD-49, NFR-8).

**Acceptance Criteria:**

**Given** `reachability.mjs`
**When** `stamp`, `serve` and `receive` handle a reading
**Then** each carries the additive `since`: the `ts` of the first `reachability` event of the current unbroken run of the same `to` state in that host's own log, where a `from: null` reading logged after a service start, and any run of `to: unknown` events whatever their reason between two events of the same state, do not break the run
**And** a state with no event yet has `since: null` and is never flagged.

**Given** `tools/hub-api/readings.mjs`
**When** the Hub API starts
**Then** `createReadings` computes each own reading's `since` from its own log and keeps it as readings change, and its new `own(records, hostKey)` seam defaults to the host's phones.

**Given** the Mac's Host Agent
**When** it starts and when a lane's Reachability changes
**Then** it passes its lanes (`isLane`) with `laneReachability` as the probe through the `own` seam, keeps the readings cache, and calls `noteReachability` on each change, so the Mac's own log holds its `reachability` events (AD-35's assignment)
**And** `push.mjs` `laneReadings` serves from that cache, and the pushed readings carry `since` through `stamp`, `serve` and `receive` (AD-49's one push message).

**Given** the hermetic suite
**When** it runs
**Then** it covers a restart mid-run, a `track-lost` gap returning to the same state, a state with no event (`since: null`, never flagged), and a pushed reading keeping the `since` its own host recorded across a Hub API restart.

### Story 11.6: One pure function decides starving, away and retire

As the hub maintainer,
I want every signal computed by one pure function,
So that the page, the CLI and the probe can never disagree about who is starving (AD-50, AD-57, AD-58, AD-59).

**Acceptance Criteria:**

**Given** `tools/registry/signals.mjs`
**When** it is imported
**Then** it exports `signals(views, readings, registry, pending, stale, policy)`, `isStarving` and `pendingOpen`, all pure: no I/O, no clock beyond the `at` it is given, no thresholds beyond the `policy` argument.

**Given** `starving`
**When** it is computed
**Then** it covers every waiter on every Queued lock and Pool on both hosts of kind `deploy`, `agent` or `person`, read from each host's view (a stale Mac view's waiters stay listed under that host), an iOS deploy waiting on `mac-ios` included, and `hub-job` waiters never — the catch-up's attempts and pending waits are the hub's own retries (FR-7)
**And** each entry is `{host, resource, pool, lock, lease_id, request, claimant, since, starving_at}` with `claimant` the Story 11.2 object and `starving_at = since + signals.starvation_wait_min`.

**Given** `away`
**When** it is computed
**Then** it lists Resources reading `offline` or `absent` from a device source; a reading derived from its host being unreachable (`source: host`) is never away; and every Resource of a host whose `stale.<host>.unreachable` is non-null is omitted — gated only on `unreachable`, never on time-only staleness
**And** each entry is `{host, resource, state, since, flag_at, view_at}` with `flag_at = since + signals.away_flag_min` and `view_at` the time of the host reading the entry was judged from.

**Given** `retire`
**When** it is computed
**Then** it lists only runtime Resources (`seeded: false`) reading `absent`, each `{host, resource, absent_since, suggest_at, view_at}` with `suggest_at = absent_since + signals.retire_suggest_absent_days`, and the same `unreachable` gate as `away` — a seeded Resource is never suggested (AD-31).

**Given** the entries
**When** any list is rendered
**Then** each entry appears as soon as its condition starts, carrying the absolute time at which it crosses its threshold, so a reader shows the flag when its own `now ≥` that time and no timer is ever needed (AD-41, NFR-3)
**And** the fixtures pin each list, each threshold time and each gate, including the quiet Mac with a `stale.mac` key omitting nothing.

### Story 11.7: /status carries signals, computed once per render

As Holocene's author,
I want `/status` and every status frame to carry the signals,
So that the page never needs its own fold to know who is starving (AD-57, AD-41, FR-20, FR-28).

**Acceptance Criteria:**

**Given** the status-document render in `routes.mjs`
**When** it builds a document
**Then** it computes `signals` inside the render — the same function that derives `stale`, at the same `at` — from the views, the Hub API readings cache as `GET /resources` serves it (own and pushed, each with `since`), the pending fold, the registry and the policy
**And** signals are never cached across renders, so every `/status` answer and every `status`, `ready` and `reset` frame carries signals consistent with its `stale` and its instant.

**Given** a change that only time causes (a waiter crossing `starving_at`)
**When** it happens
**Then** no frame is sent because of it; every reader applies its own `now` (AD-41).

**Given** a host's reachability
**When** signals are computed
**Then** it is never a signal: `stale.<host>` is its one source.

**Given** the Host Agent's `/status`
**When** it answers
**Then** it carries no `signals` — only the Hub API computes them (AD-50).

**Given** the `/status` top-level key test and the contract doc
**When** this story lands
**Then** the test grows by `signals`, the doc gains the key and each entry shape with a dated note, and `contract` stays 1.

### Story 11.8: hub-device status shows the Signals section

As an agent on big-chungus,
I want `hub-device status` to show who is starving and what is pending,
So that I see the same answer the page shows without opening a browser (AD-50, AD-17, FR-13).

**Acceptance Criteria:**

**Given** `hub-device status`
**When** the Hub API answers
**Then** it adds a Signals section from `/status.signals`, showing each entry whose `*_at` is at or before its own clock, and `status --json` gains the same additive `signals` key
**And** when the API does not answer, the section says `unavailable` and every other part of status works as before (FR-13).

**Given** a pending entry
**When** it is printed
**Then** it names the blocking Holds from the event's `holds`, and an event from an older pin with no `holds` shows its `blocked_by` string.

**Given** the hermetic suite
**When** it runs
**Then** it covers the section with the API up and down, an entry whose threshold has not crossed hidden from the flags but listed, and the `--json` key additive to the existing shape.

### Story 11.9: The Reservation force-release forwards by name

As Jarad on the page (Epic 16),
I want to end a dead run's Reservation on the Mac's lane from big-chungus,
So that a stuck `mac-ios` Reservation does not idle the iOS lane until its ceiling (AD-64 hub half, FR-11, FR-26).

**Acceptance Criteria:**

**Given** the Hub API's `POST /reservations/{run_key}/force-release`
**When** it is wrapped in `hold()`
**Then** a body whose `name` is a reservable lock of another host (`mac-ios`) is forwarded through `forward.mjs`; for this route `forwardHold` sends the body as received (`why`, `holder`, `actor`, `name`) and carries no `resource`, and the far side resolves the lock by `name`
**And** with no `name`, or a lock of this host, it acts on this host as today.

**Given** the Host Agent's `NAMED` entry
**When** it is checked
**Then** it stays `forward: false`, so its public calls stay `gated`, and a forwarded call (`X-Hub-Forwarded`) naming its own lock acts there.

**Given** `RESERVATION_FORCE_RELEASE_BODY_KEYS` and the refusal set
**When** this story lands
**Then** both are unchanged, and a test forwards `name: mac-ios` through a fake transport and asserts the far side's body check passes with exactly those keys.

**Given** the contract doc
**When** this story lands
**Then** its forwarding text is updated with a dated note (a behaviour note: no new body field, no new refusal), the `control-surface` actor `via` is documented, and `contract` stays 1.

**Given** the hermetic suite
**When** it runs
**Then** it covers a forward to the Mac, a local release with no `name`, a gated public call on the agent refused as today, and an unreachable Mac answered `HUB_DEVICE_AWAY` (exit 75) at once.

### Story 11.10: Ship the signals release

As Jarad,
I want the signals live on both hosts,
So that the CLI, the stream and later the page all read the same judgements (FR-20, NFR-2).

**Acceptance Criteria:**

**Given** stories 11.1 to 11.9 are on main
**When** `mise run check` runs on Node 24 and Node 26
**Then** it is green, the contract doc lists every additive field this epic ships with dated notes, and the contract test passes.

**Given** `mise run release -- X.Y.Z`
**When** it completes
**Then** every app's strict dry run is green, `v1` has moved, and `mise run hosts:install` has run from a clean checkout at the tag on big-chungus and on the Mac (operator actions), with both services' `/health` reporting equal `contract` and `hub_version`.

**Given** the live pair
**When** an operator takes a Lease on the S26, starts a deploy-shaped wait behind it, and runs `curl 127.0.0.1:8794/status` and `hub-device status`
**Then** both list the waiter under `signals.starving` with its `starving_at`, the flag appears when the threshold passes with no action taken, and releasing the Lease clears the entry (operator check, counted as passed).

**Given** the live Mac
**When** an operator force-releases a test Reservation on `mac-ios` from big-chungus through the API
**Then** the far side resolves it by `name`, and the event shows in the Mac's log and, after the next push, in the replica (operator check, counted as passed).

**Given** the first real deploy after this release
**When** it runs on any pin
**Then** it behaves as before (AD-25), and pinned readers ignore every new field, asserted by fixtures.

**Given** the release notes
**When** they are published
**Then** they state that every new field is additive to contract 1 and ignored by pinned readers, that a pending delivery now closes only at a `delivered`, a same-repo `refused` or a same-repo deploy `acquire`, and that rolling back is `hosts:install` of the previous tag.

---

## Epic 12: Ask how much waiting one more device would save

The only heavy compute in v1c (`mobile-deploy-hub` repo). Every number is computed in the hub from the Event Log and served as figures with their method; the page in Epic 16 only renders. It ships as its own hub release (Story 12.7).

### Story 12.1: The demand sample is defined once

As the hub maintainer,
I want one builder to turn events into trace records,
So that every capacity figure comes from the same definition of demand (AD-52, FR-19).

**Acceptance Criteria:**

**Given** `tools/hub-api/capacity-fold.mjs`
**When** it builds the sample
**Then** an arrival is one Hold request by a `deploy`, `agent` or `person` Claimant: its arrival time is the `request` event's `ts` (for a Pool request too; the in-memory `since` is never read), its patience is `deadline_at − arrival`, and its outcome is the first terminal event for its request id or `lease_id` (`acquire`, `timeout`, `cancel`, `prune`; later duplicates are ignored, which settles the Pool double-ending for capacity)
**And** a job wait, which carries no id, joins its terminal event by `(host, lock, claimant.repo, claimant.run, claimant.attempt, claimant.job)`; a `timeout` of any reason (a pending delivery, an `ios-lane-contention`) is abandonment; and a request still waiting at the window's end is censored, counting its wait so far capped at its `deadline_at`.

**Given** an `acquire` with no earlier `request` for its id (every page and API Lease, because `acquireLease` writes `request` only when it waits)
**When** it is folded
**Then** it is an arrival at the acquire's `ts` with wait 0 and patience 0, counted as demand and as served, and `person` Leases are demand — capacity does not reuse the ETA's claimant-kind filter (AD-18).

**Given** the trace record
**When** it is written
**Then** it is `{host, key, class: pinned|flexible|fixed, member, arrival_ms, deadline_ms, start_ms, end_ms, outcome, hold_ms}` with `start_ms`, `end_ms` and `hold_ms` `null` when nothing was held, built only by `capacity-fold.mjs`, and `capacity.mjs` reads only these records, never an event
**And** pinned demand names one Resource (every deploy, and every request by Resource name or id), flexible demand is a Pool request, and a `reclaim` hold time is cut back to `last_alive_at`.

**Given** the exclusions
**When** they are applied
**Then** `hub-job` Claimants, internal locks, smoke runs (a Claimant holder or Resource id containing `smoke-`, such as `res-smoke-*`, or the holder `hosts:smoke`), `match:` requests whose served-from set is not a target Pool's member set (`excluded.match`), and administrative Holds (`held_ms` or `for_ms` over `capacity.admin_hold_min`, never judged by `--no-connect` or lock-only, because every page and API Lease is lock-only, AD-36) are excluded from arrivals and listed separately with counts
**And** excluded Holds still occupy their device: hub-job, internal and administrative Holds and `idle_while_reserved` grace spans become fixed blocks at their logged times.

**Given** Pool membership for a window
**When** it is derived
**Then** it is `match()` (AD-33, the one matcher) applied to the current `registry.json` records registered and not retired at `to` (`created_at` ≤ `to`, and `retired_at` null or after `to`), with their current attributes and the current Pool list, never the current `/pools`; a Resource in the rev 0 seed counts as registered from the start of the log; smoke Resources are dropped; `c` is the count; the emulator Pool's `c` is `hostPool` at `to`
**And** the method notes say membership uses current attributes, because a `registry-*` event names only the keys that changed (AD-39), never their values.

**Given** a `match:` request and a Resource target
**When** they are classed
**Then** a `match:` request whose served-from set equals a Pool's member set is that Pool's flexible demand; a Resource target counts every arrival whose outcome was on its lock, Pool requests included, classed all pinned, so its `sample.flexible` is 0 and `GET /capacity?to=<a Resource's created_at>` reproduces the estimate shown before it was added (SM-5).

**Given** the method notes
**When** any answer is built
**Then** they state that a no-wait try that found the lock busy writes no event (AD-6), so arrivals are undercounted while busy.

**Given** the hermetic suite
**When** it runs
**Then** hand fixtures pin each rule: the Pool double-ending, the job-wait join, the no-wait take, each exclusion, the fixed blocks, the membership at `to`, and the Resource target's all-pinned classing.

### Story 12.2: The fold advances on request and never blocks the loop

As an agent waiting on a Lease,
I want `/capacity` to answer without stalling `/status`,
So that the board stays live while the numbers are computed (AD-56, AD-44, NFR-3, NFR-7).

**Acceptance Criteria:**

**Given** the fold
**When** a `/capacity` request arrives
**Then** it reads only the bytes appended since its per-host `{month: size}` positions, in the own log and each replica, through `openReader` in 256 KiB chunks with `setImmediate` yields, re-reading every month whose size grew from its last position so an append to an earlier month is caught, and calls `coverPeers` for the window like `/utilisation`
**And** nothing recomputes on a timer or at start (NFR-3), and the work runs on the main thread, because a worker spawn costs about 15 ms — it moves to a worker only if this epic's timing fixtures fail.

**Given** the memo
**When** repeated calls arrive within a minute with no new bytes
**Then** they hit the memo keyed by `(target, from, to, positions)` with the floored `from` and `to` (AD-55).

**Given** the replay inside an answer
**When** it runs
**Then** it yields with `setImmediate` between traces and between targets, so no synchronous slice is longer than one trace of one target.

**Given** the fold's side products
**When** it reads events
**Then** it builds each target's `starved` and `pending` entries, the `sample.excluded` counts and the `ios-lane-contention` timeout times beside the trace records, importing `isStarving` and `pendingOpen` from `signals.mjs` — one predicate, never restated (AD-55, AD-58)
**And** `hub-job` waiters are never in `starved`.

**Given** the timing fixtures
**When** they run
**Then** a 30 000-request one-target fixture answers in under 1 s of wall time and an unfiltered answer over the realistic fixture (about 6 000 requests per 30 days across all locks, every target) in under 1 s, both with the yields, and a one-target answer at the realistic size meets AD-44's 200 ms (NFR-7).

### Story 12.3: The replay is bounded, deterministic and honest about its range

As Jarad,
I want the one-more-device figure to come from replaying my actual history,
So that it cannot change with a random seed and always states its basis (AD-53, AD-51, FR-19).

**Acceptance Criteria:**

**Given** `tools/registry/capacity.mjs`
**When** `estimate(trace, {target, members, window, policy})` is called
**Then** it is pure — no I/O, no clock, no random generator, the `eta.mjs` style, reusing `percentile` from `eta.mjs` with no second percentile, fold or event reader written — the same input always gives the same output, and `replay` is exported beside it for the property test.

**Given** the replay
**When** it walks a trace
**Then** requests are walked in arrival order with a `capacity.warmup_h` warm-up before the window; ties go by host key rank (`linux`, then `mac`), then month, then byte offset; a pinned request takes its own member; a flexible one takes the member that frees first, ties in member order; a start is pushed past any fixed block it would overlap; a request whose start is after its deadline abandons and books nothing; a request served in the replay that never held in reality gets an imputed hold at the scenario's quantile of served holds of the same class
**And** the c + 1 replay appends one hypothetical member last, with no pinned demand and no blocks.

**Given** the range
**When** figures for c and c + 1 are reported
**Then** each is `{lo, hi}`: the minimum over the traces of the optimistic scenario (imputed holds at p25, grace blocks dropped, abandoners leave at their deadline) to the maximum over the pessimistic scenario (p75, grace blocks kept, abandoners wait until served), the traces being the full trace plus every leave-one-day-out trace of the window, with no random generator
**And** every range has `lo ≤ hi`.

**Given** savings
**When** `savings_hours_per_week` is computed
**Then** it is the paired difference of replayed total waiting at c and at c + 1 (same trace, same scenario) divided by the window in weeks, reported as `{lo, hi}` — never the addendum's `(Wq(c) − Wq(c+1)) × arrivals` formula, which double-counts mixed and abandoned demand (Departure, AD-53).

**Given** the measured figures
**When** any answer is built
**Then** they always come from the logged outcomes: arrivals per week, mean and variance of hold, mean and p95 wait, utilisation (a Pool's is the mean over its members of logged busy time — the trace records' `start_ms` to `end_ms` spans plus the fixed blocks — over window time, never a replayed span), and abandoned share.

**Given** fidelity
**When** it is computed
**Then** it is `replay(c, full trace, mid scenario) / measured mean wait` — the mid scenario with imputed holds at p50, grace blocks kept and abandoners leaving at their deadline — it is `null` when the measured mean wait is 0 and raises no flag then, and outside `capacity.fidelity_band` it raises `model-mismatch`.

**Given** the hand traces
**When** the suite runs
**Then** they pin ties, fixed blocks, imputed holds, abandonment, the leave-one-day-out range and the paired savings.

### Story 12.4: The modelled number appears only where it is valid

As Jarad,
I want a point estimate only when the math supports one,
So that I am never shown a confident number on thin or pinned demand (AD-54, AD-51, SM-C3).

**Acceptance Criteria:**

**Given** the modelled point
**When** it is computed
**Then** it is Erlang C times the Allen-Cunneen factor `(Ca² + Cs²)/2` on flexible demand only, with Erlang B by the stable recursion `B(E,0)=1; B(E,j)=E·B/(j+E·B)`, Erlang C as `P_w = c·B/(c − E·(1 − B))` valid only for `E < c`, and `Wq = P_w·h/(c − E)`
**And** the closed-form vectors are pinned by test: E = 1.2, c = 2 gives `P_w = 0.45` and `Wq = 0.5625·h`; E = 0.5, c = 1 gives `Wq = h`.

**Given** `cs2` and `ca2`
**When** they are computed
**Then** `cs2` is the sample variance (n − 1) of flexible holds over their mean squared, and `ca2` the same for the gaps between consecutive flexible arrivals in the window — both window averages, and the method notes say so.

**Given** `model`
**When** the conditions are checked
**Then** it is `null` when holds < `queue.eta_low_data_min_holds` (one low-data threshold for the ETA and capacity), when `pinned_share` ≥ `capacity.model_max_pinned_share`, or when there are fewer than 3 flexible arrivals; with `E ≥ c` it is `{name, offered_erlangs, stable: false, c_min: floor(E) + 1, ca2: null, cs2: null, wq_ms_c: null, wq_ms_c_plus_1: null}` and the replay figures are marked `transient`
**And** no Erlang A number is ever computed, because hub patience is the logged deadline, not exponential, and an abandoned share above `capacity.abandon_flag_share` raises `high-abandonment`.

**Given** the property test
**When** it runs
**Then** a synthetic M/M/c trace of 400 000 arrivals (infinite patience, no blocks, exponential holds), drawn by a mulberry32 generator with seed 1 that lives inside the test file, replays a mean wait within 5 % of `Wq` at E = 1.2, c = 2 and at E = 0.5, c = 1, and within 8 % at E = 2.4, c = 3
**And** a 6 000-request, 30-day, one-target fixture finishes in under 200 ms of CPU, and UJ-4's figures appear in no test oracle (AD-51).

**Given** the flags
**When** any answer is built
**Then** `low_data`, `method`, the sample size, the window, utilisation and `pinned_share` are present in every answer, and every flag comes from the closed set `low-data`, `no-flexible-demand`, `high-abandonment`, `model-mismatch`, `transient`, `partial`, `ios-contention-revisit`.

### Story 12.5: GET /capacity is one additive route of contract 1

As Holocene's author,
I want one documented capacity route with one refusal set,
So that the page codes against a stable shape (AD-55, AD-42, FR-19, FR-21).

**Acceptance Criteria:**

**Given** `GET /capacity?from&to[&pool=<name>|&resource=<id>]`
**When** it is called
**Then** it is served by the Hub API only — the Host Agent answers 404 `HUB_NO_ROUTE`, and `/capacity` joins the Hub-only exclusion list in `contract.test.mjs` — and with no filter it returns every Pool and every non-retired Resource in one answer
**And** a supplied `from` or `to` is floored to the minute before anything is read, `window` shows the floored values, `to` defaults to the receipt time floored to the minute, and `from` to `to` minus `capacity.default_window_days`; front doors send `to` as their own clock floored to the minute and `from = to − window`, so the span is exactly the window.

**Given** the refusals
**When** they are checked
**Then** all are `HUB_USAGE` 400 raised before anything is read: `bad-query` (an unknown, repeated or empty key), `bad-range` (a bad time, or `from` not before the effective `to`, as `/utilisation`), `bad-window` (a floored span over `capacity.max_window_days`; a span equal to it passes), and `bad-target` (both `pool` and `resource`, or an unknown name).

**Given** the answer
**When** it is rendered
**Then** it is `{format, contract, window: {from, to}, checked_at, partial, synced_through, targets: [...]}` with `partial` and `synced_through` exactly as `/utilisation`, and each target carries `target: {kind, id, host}`, `members` (Resource ids), `c`, `sample: {arrivals, holds, flexible, pinned, censored, excluded: {hub_job, internal, smoke, admin, match}}` with integer counts, `pinned_share`, `low_data`, `method: {name: "btr", warmup_h, traces, scenarios, notes}`, `measured`, `replay: {c, c_plus_1}` each `{wait_mean_ms: {lo, hi}, wait_p95_ms: {lo, hi}, abandoned: {lo, hi}, transient}`, `savings_hours_per_week: {lo, hi}`, `fidelity`, `flags`, `model`, and `series: [{start, arrivals, wait_mean_ms, wait_p95_ms, starved}]` with `bucket_ms` (1 h when `to − from` ≤ 1 day, else 1 day, buckets UTC-aligned, `starved` a count)
**And** each target also carries `starved` (the window's AD-57 `starving` entries that crossed `starving_at`, each plus `ended_at`) and `pending` (the window's opened `pending` entries, each plus `closed_at`, `null` while open).

**Given** the `ios-lane` target
**When** `capacity.contention_revisit_count` or more `ios-lane-contention` timeouts fall in any `capacity.contention_revisit_days` of the window
**Then** the answer raises `ios-contention-revisit` — AD-22's revisit trigger, made visible (AD-58).

**Given** the contract doc and freeze
**When** this story lands
**Then** the `/capacity` row moves out of `## Reserved` with its description rewritten to FR-19's meaning, `capacity` (`tools/registry/capacity.mjs`) joins the `Calls` module list so the cell reads `capacity.estimate`, the reserved-route test is replaced by the route's contract test (GET sample, every refusal, the `Calls` cell), `contract-freeze.json` is extended, and `contract` stays 1.

**Given** `HUB_CAPACITY`
**When** an answer is served
**Then** the log line carries `target`, `window`, `ms` and `cached` as `key=value`.

### Story 12.6: hub-device capacity asks the Hub API

As Jarad,
I want the capacity answer from the shell,
So that I can check it from anywhere the CLI runs (AD-50, AD-17).

**Acceptance Criteria:**

**Given** `hub-device capacity [--pool <name>|--resource <id>] [--days n | --from <iso> --to <iso>] [--json]`
**When** it runs
**Then** it asks the Hub API and prints its answer; `--days` sends `to` as its clock floored to the minute and `from = to − n days`; and `--to <a Resource's created_at>` reproduces the estimate shown before that Resource was added, which is how SM-5 is checked
**And** with the API down it exits with the CLI's existing Hub API-down code, as registry writes do.

**Given** the hermetic suite
**When** it runs
**Then** a fake `fetchImpl` pins the query the CLI sends for each flag form, the printed figures match the API answer, and the existing commands, exit codes and `--json` shapes are unchanged (AD-17).

### Story 12.7: Ship the capacity release

As Jarad,
I want the Capacity Estimate live,
So that the next device decision has numbers and the page has its data (FR-19, NFR-2).

**Acceptance Criteria:**

**Given** stories 12.1 to 12.6 are on main
**When** `mise run check` runs on Node 24 and Node 26
**Then** it is green, the property test and every timing fixture pass, and the contract doc and freeze list `/capacity`.

**Given** `mise run release -- X.Y.Z`
**When** it completes
**Then** every app's strict dry run is green, `v1` has moved, and `mise run hosts:install` has run from a clean checkout at the tag on big-chungus and on the Mac (operator actions), with both services' `/health` reporting equal `contract` and `hub_version`.

**Given** the live service
**When** an operator runs `curl '127.0.0.1:8794/capacity?days=14'` and `hub-device capacity --pool phone --days 14`
**Then** both print the same answer with `method.name: "btr"`, the sample counts, and every flag (operator check, counted as passed).

**Given** the first real deploy after this release
**When** it runs on any pin
**Then** it behaves as before (AD-25): nothing in the deploy path imports a v1c module, asserted by the Story 5.1 conformance table extended with the v1c files.

**Given** the release notes
**When** they are published
**Then** they state the method in one paragraph (bounded trace replay; measured figures always; the modelled point only where valid), that a low-data answer shows a replayed range and no point number, and that pinned readers ignore the new route.

---

## Epic 13: The hub is watched without opening a port

The observability v1b deferred, shipped the AD-68 way (`mobile-deploy-hub` repo): no listener, no hub timer, no ssh to the Mac. It ships as its own hub release plus the Candybar registration (Story 13.3). The Prometheus rules land in Epic 17 by the roll-out order (assumption A4).

### Story 13.1: The probe reads the Hub API and writes the textfile

As Jarad,
I want a probe that turns the Hub API's own answers into metrics,
So that Prometheus watches the hub with no new port (AD-68, AD-26, AD-23).

**Acceptance Criteria:**

**Given** `tools/probe/health-probe.mjs`
**When** it runs
**Then** it reads only the Hub API (`/health`, `/status`) through `hub-client.mjs` — never ssh-ing the Mac — and writes `mobile-deploy-hub.prom` atomically into the textfile directory passed as an argument (default `~/.local/state/node-exporter-textfile`; a test passes a temp dir): a tmp file named `.mobile-deploy-hub.prom.tmp` (never ending in `.prom`), mode 0644 because node-exporter reads as `nobody`, then a rename
**And** it logs `HUB_PROBE service=hub-api up=<0|1>`.

**Given** the series
**When** the file is written
**Then** it carries exactly: `mobile_deploy_hub_service_up{service="hub-api"}`; `mobile_deploy_hub_probe_timestamp_seconds`; `mobile_deploy_hub_peer_view_age_seconds`, label `host`, for every spoke host — 0 with no `stale.<host>` key, the probe's clock minus `stale.<host>.since` with one, and no sample when `since` is `null`; `mobile_deploy_hub_peer_unreachable`, label `host`, 1 while `stale.<host>.unreachable` is non-null, else 0; and `mobile_deploy_hub_signals{host, kind}` (`starving`, `pending`, `away`, `retire`), counting the entries `/status.signals` serves whose `*_at` is at or before the probe's own clock, plus every `pending` entry
**And** labels are bounded (`host` is a host key): `lease_id`, `holder`, `run`, `request` and event ids never become labels, asserted by a fixture with many distinct ids.

**Given** the Hub API down
**When** the probe runs
**Then** it writes `up 0` and no signal samples, and exits 0 — the alerting decision is Prometheus's, made in the close-out epic (Epic 17).

**Given** the hermetic suite
**When** it runs
**Then** a fake `fetchImpl` serves the `/health` and `/status` fixtures, a temp dir receives the file, and tests assert the tmp-then-rename sequence, the mode, and each series against hand-computed fixtures.

### Story 13.2: The probe runs as a Candybar job

As Jarad,
I want the probe on the one clock,
So that no second scheduler appears (AD-19, AD-68, NFR-3).

**Acceptance Criteria:**

**Given** `.candybars/mobile-deploy-hub-health.candybar.toml` and its desk directory `.candybars/mobile-deploy-hub-health/`
**When** they land
**Then** the manifest declares a Candybar `exec` job whose `argv` runs the mise `node/24` path against `tools/probe/health-probe.mjs` in the installed release tree that `hosts:install` maintains — never a working checkout — with `schedule = "*/2 * * * *"` and a `timeout_s`, sitting beside its desk directory like the iPad catch-up's
**And** a probe change therefore ships only with a hub release.

**Given** registration
**When** the job is installed
**Then** it is registered and read back through the Candybar API, with one proven terminal invocation whose textfile write is verified, before it counts as installed, and no competing native clock (systemd timer, cron, launchd `StartInterval`) is created
**And** `uv run candybar doctor --repo . --live --json` reports no policy finding on the manifest.

### Story 13.3: Ship the probe release

As Jarad,
I want the probe running from the installed release,
So that the v1c close-out has series to alert on (AD-68, NFR-2).

**Acceptance Criteria:**

**Given** stories 13.1 and 13.2 are on main
**When** `mise run check` runs on Node 24 and Node 26
**Then** it is green.

**Given** `mise run release -- X.Y.Z`
**When** it completes
**Then** every app's strict dry run is green, `v1` has moved, `mise run hosts:install` has run from a clean checkout at the tag on big-chungus (operator action; the Mac needs nothing from this release), and the Candybar job is registered, read back through the API, and proven by one run whose textfile is present and current.

**Given** node-exporter
**When** it next scrapes
**Then** `mobile_deploy_hub_service_up` and the peer and signal series are visible (operator check, counted as passed).

**Given** the release notes
**When** they are published
**Then** they state that the hub opens no port and writes no metrics file itself, that nothing alerts on the Mac (NFR-8), and that the Prometheus rules land with the v1c close-out (Epic 17).

---

## Epic 14: One stream relay in Holocene

This epic changes `~/code/33GOD/holocene` only. It is the refactor the board stands on; Candybar's current behaviour is the regression oracle. It ships as a push to main (Story 14.3).

### Story 14.1: The relay is extracted, and Candybar is unchanged

As the Holocene maintainer,
I want one SSE relay helper both modules use,
So that the Control Surface never forks the stream code (AD-63, AD-43).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** `apps/api/src/sse-relay.ts`
**When** it is extracted from `candybar.ts`
**Then** each caller passes its own options: `upstreamKeepaliveMs` (hub module 15 000, Candybar 60 000) with the upstream `bodyTimeout` three of them (45 s, 180 s); `pingFromKeepalive` (hub module true, Candybar false, keeping `withPings` as today); `renderError(reason)` (hub module 502 `MDH_HUB_DOWN` problem+json, Candybar its `error` JSON body as today); and `onReset` (a caller hook for a `reset` frame: Candybar's refetch, as today; the hub module's contract — the frame's `status` becomes the snapshot, then `/history` is refetched — is pinned here and wired by its page client)
**And** the extraction's first acceptance test runs Candybar's current stream tests unchanged against the helper, with Candybar's 45 s `SILENCE_MS` watchdog and wire behaviour untouched.

**Given** the helper's response
**When** it answers
**Then** it sends its own headers — `text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform` (the `no-transform` turns off Next's compression) and `X-Accel-Buffering: no` — and never passes the hub's headers through
**And** it takes `Last-Event-ID` from the header, then from `?after`, and forwards it only when it matches `^[\w-]{1,64}$`.

**Given** a viewer connection
**When** it opens
**Then** the relay opens one upstream fetch per viewer through the caller's injected `fetchImpl`, with a 10 s connect timeout and an `AbortController` aborted on `reply.raw` `close` and in `preClose`, and a failed connect answers through `renderError` with the reason
**And** it pipes the upstream's frames unchanged, and with `pingFromKeepalive` each upstream `: keepalive` comment is forwarded as an id-less `event: ping` — the hub module's liveness path, a ping every 15 s from a live hub, with `withPings` covering only an upstream stall.

**Given** the upstream `bodyTimeout`
**When** it fires
**Then** the relay ends the browser response and the page reconnects; the hub's 15 s keepalive (AD-43) is what keeps undici, Next's 30 s rewrite `proxyTimeout` and Cloudflare's 125 s proxy read timeout from closing a live stream.

### Story 14.2: The shared client stream moves to app/hub

As the Holocene maintainer,
I want the stream client and sync shared under `apps/web/app/hub/`,
So that the board and Candybar use one client (AD-63).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** the client stream and sync
**When** they move to `apps/web/app/hub/`
**Then** they are shared code taking `onReset` from the caller, Candybar uses the moved copy, and the client follows the Schedule tab's snapshot-plus-stream pattern, never a poll: it buffers frames while the snapshot loads, treats every `status` frame as absolute state, applies its `onReset` to a `reset` frame, and dedupes `event` frames by event id
**And** its silence watchdog is 45 s (`SILENCE_MS`), and the page owns reconnect, with backoff from 1 s to 30 s and `?after=<last id>`, because EventSource gives up for good on a non-200.

**Given** the Candybar page
**When** the move lands
**Then** its tests pass unchanged, and its live stream behaves as before (the ship story's operator check).

**Given** the edge
**When** this story lands
**Then** the `holocene-web` router gains no Traefik `compress` or `buffering` middleware, and the note in the Traefik config says streams must flush through the Cloudflare edge and its tunnel.

### Story 14.3: Push the relay

As Jarad,
I want the shared relay live with Candybar untouched,
So that the board's substrate is in production before the module lands (AD-63, AD-67).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** stories 14.1 and 14.2 are on main
**When** CI runs
**Then** it is green, with Candybar's stream tests running unchanged against `sse-relay.ts`.

**Given** the push to main
**When** it deploys
**Then** an operator opens the Candybar page in the signed-in browser, watches the stream for a minute, and sees pings and updates as before (operator check, counted as passed).

**Given** a rollback need
**When** it arises
**Then** reverting the push restores the previous relay with no hub involvement.

---

## Epic 15: The Control Surface's server-side door to the hub

This epic changes `~/code/33GOD/holocene` only. Every Hub API call is made from `apps/api` on big-chungus (`holocene-api.service`); the web container cannot reach host loopback, and the page fetches only the module's routes. It ships as a push to main (Story 15.6).

### Story 15.1: registerMobileDeployHubRoutes serves the mirrored reads

As the page (Epic 16),
I want one module that mirrors the hub's reads,
So that the browser never calls the Hub API (AD-61, NFR-6).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** `apps/api/src/mobile-deploy-hub.ts`
**When** it is registered in `server.ts`
**Then** it is `registerMobileDeployHubRoutes(app, {fetchImpl, baseUrl, pingMs, ownHolders})` serving only `/api/modules/mobile-deploy-hub/*`, and its upstream is `MOBILE_DEPLOY_HUB_API_URL`, default `http://127.0.0.1:8794`, read once at registration
**And** `apps/api/package.json` gains `undici ^8.14.0` as its one new dependency.

**Given** the reads
**When** they are called
**Then** they mirror the hub's GET routes the page uses: `health`, `status`, `stream`, `discovery`, `resources`, `pools`, `capacity`, `utilisation`, `history` and `leases/<id>`; the `status` read answers `{source, status}` with `status` the hub document verbatim apart from the contract check and a top-level key check; and the `capacity` and `utilisation` reads take `window` = 1, 7, 14 or 30 and send `to` as the module's clock floored to the minute and `from = to − window` (AD-55).

**Given** every module test
**When** it runs
**Then** it injects `fetchImpl` and `baseUrl` and never reaches 127.0.0.1:8794, because CI runs on big-chungus beside the live hub (NFR-5), and the new test files are added to the API's explicit test list.

### Story 15.2: The module reads the contract defensively and degrades per source

As Jarad,
I want the page to keep working when the hub is older or down,
So that a hub release never breaks the board (AD-62, FR-24, NFR-8).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** the contract check
**When** the module reads `/health`
**Then** it requires `contract === 1`; any other value is shown as "unsupported contract", and the module refuses every write `MDH_CONTRACT` (502).

**Given** validation
**When** a payload arrives
**Then** the module validates only the fields it uses, field by field with allowlist projections (the Candybar `isRecord`/`str`/`num`/`stamp` pattern), and ignores every unknown field — with the `status` document the one exception: it passes verbatim to the page's one parser, so the snapshot and the frames are read by the same code.

**Given** a missing route or field
**When** `/capacity` answers 404 `HUB_NO_ROUTE`, or `signals`, `reachability.since` or event `holds` is absent
**Then** that one panel reports the hub predates it, and the rest of the page works.

**Given** the source state
**When** any read is served
**Then** it carries the Candybar `source` shape (`name`; `value` live|stale; `ageSeconds`; `maxSeconds`; `down`; `detail`); a failed read serves the last good payload with `down` set; and when the Hub API is unreachable the board says so, shows the time of the last good data, and offers no write action (FR-24).

**Given** the Mac section's data
**When** it is served
**Then** it always carries the view's age from `stale.mac.since`, reads unreachable only while `stale.mac.unreachable` is non-null, and an old view on a reachable Mac reads "last change <age> ago", never "down" (NFR-8, UX-DR4).

### Story 15.3: Page writes are an allowlist built server-side

As Jarad,
I want the page able to do exactly the safe writes and no more,
So that no page bug or crafted request reaches a hub route it should not (AD-64, AD-48, FR-25, FR-26).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** the write routes
**When** they are checked
**Then** the module forwards exactly the AD-64 allowlist, each body built from validated fields, never passed through, and no body carrying `host`:
| Page action | Hub route | Fixed fields |
| --- | --- | --- |
| Lease | `POST /leases` | page-minted `id`; `holder`; non-empty `why`; `claimant_kind: person`; `for_ms` within the hub's bounds (default 60 min); no `wait_ms`, no `require_reachable` |
| Extend, with override and `why` | `POST /leases/<id>/extend` | `resource`; `for_ms`; an `override` carrying `why` only when the board shows waiters |
| Release own | `POST /leases/<id>/release` | `resource` |
| Force-release a Lease | `POST /leases/<id>/force-release` | `resource`; `why` |
| Force-release an emulator slot | `POST /leases/emulator-<n>/force-release` | `why` |
| Cancel a Reservation | `POST /reservations/<run_key>/force-release` | `name` (the Reservation's lock, `adb` or `mac-ios`, from the board row); `why` |
| Cancel a queued request | `POST /requests/<id>/cancel` | `resource`; `pool` for a Pool request; `why` when given |
| Register | `POST /registry/resources` | |
| Edit | `POST /registry/resources/<id>` | `if_rev` |
| Retire | `POST /registry/resources/<id>/retire` | `if_rev` |
**And** a test pins that any body field outside the allowlist is dropped before forwarding.

**Given** a hub refusal
**When** it comes back
**Then** it reaches the caller with its problem `code`, `reason`, `exit`, `detail` and any extension (`rev`, `{repo, run, job}`) intact — a `HUB_REGISTRY_CONFLICT` reaches the form unchanged (AD-27) — and the module's own refusals use the same problem shape: `MDH_USAGE` 400 (a body or id the allowlist refuses), `MDH_NO_IDENTITY` 403, `MDH_HUB_DOWN` 502, `MDH_CONTRACT` 502, `MDH_UNKNOWN` 504.

**Given** every forwarded write
**When** it is sent
**Then** it carries `actor: {holder, via: "control-surface"}`, with `holder` equal to `actor.holder` where the body has one (AD-66), and the hub still refuses an empty `why` on force-release, Reservation cancel and override (the page's confirm step is Story 16.4's; the refusal is pinned here).

### Story 15.4: The actor is the authenticated person, recorded as given

As Jarad,
I want my page actions recorded as me,
So that `hub-device status` attributes them, and nobody invents an actor (AD-66, NFR-6, FR-26).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** a write request
**When** it arrives at the module
**Then** the module takes `holder` from the `X-Forwarded-User` header that Traefik's google-oidc middleware sets, read in `apps/api` where the Next rewrite passes it unchanged — the Traefik path is the accepted identity boundary — and records it verbatim
**And** a write with no such header is refused 403 `MDH_NO_IDENTITY` and never forwarded; reads stay open; and any identity the google-auth middleware admits can be a holder — the module hardcodes no user.

**Given** the `ownHolders` map
**When** the module is registered
**Then** it is module config, passed through registration so tests supply their own, with default `{"jaradd@gmail.com": ["delorenj@big-chungus", "delorenj@mommymac.local"]}`, and changing it is a Holocene push
**And** a Lease is "own" when its `holder` equals the request's `X-Forwarded-User` or is one of the mapped holders; the map changes only what the page offers — release and extend for an own Lease, force-release with a confirm for any other — because the hub has no holder check, and every write still records the email as `actor.holder`.

**Given** a holder string
**When** it is displayed or linked
**Then** holders are shown as given, with no mapping to agents, panes or projects, and a repo link uses Holocene's existing pjangler read.

### Story 15.5: A page write's upstream leg is bound by the hub, not the browser

As Jarad taking an emulator from the page,
I want my action to survive my tab closing,
So that a slow boot never loses the answer (AD-65, AD-37, FR-26).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** the Lease id
**When** a write is submitted
**Then** the module accepts only the page-minted shapes (`l-` plus 12 lowercase hex, or `e-` plus 12 for an emulator take, the `newLeaseId` convention), refuses any other shape 400 `MDH_USAGE`, and forwards a valid one unchanged, so a repeat of the same id and holder can never take a second Lease (AD-48).

**Given** the transport
**When** any upstream call is made
**Then** it uses `undici.fetch` (undici ^8.14.0) with an `Agent` from the same package, passed as `init.dispatcher`, whose `headersTimeout` and `bodyTimeout` are set for its call class — never undici's 300 s defaults — and the `fetchImpl` seam is typed `typeof import("undici").fetch`, never the global `typeof fetch`
**And** `sse-relay.ts` takes the same type, `candybar.ts`'s `Fetch` alias moves to it, and the global `fetch` is never given an npm `Agent`.

**Given** the timeout table
**When** it is exported from `mobile-deploy-hub.ts`
**Then** it carries one class per call: read 4 s; history read (`capacity`, `utilisation`, `history`, which may wait on `coverPeers`' 5 s ssh connect) 10 s; write 25 s, so its `MDH_UNKNOWN` reaches the page before Next's 30 s rewrite cut; emulator slot force-release 210 s (up to 120 s waiting on `emulator-reaper` plus up to 45 s of teardown grace, with margin); emulator take 900 s (a ceiling above the hub's own bound, so the hub always ends the call); stream connect 10 s, then the AD-63 `bodyTimeout`
**And** a hermetic test serves a silent upstream on an ephemeral loopback port (never 8794), with the table scaled down through a seam, and asserts that the read class is cut at its bound and the emulator-take class is not cut early.

**Given** the browser leg closing mid-write
**When** it happens
**Then** the upstream call is not aborted, and a write that times out after it was sent is `MDH_UNKNOWN` ("may have applied", the `HUB_API_UNKNOWN` meaning) — the page resolves the outcome from the board and never repeats the write.

### Story 15.6: Push the module

As Jarad,
I want the module live before the page,
So that the page's push has a running door to land on (AD-67).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** stories 15.1 to 15.5 are on main
**When** CI runs
**Then** it is green, every module test injects `fetchImpl` and `baseUrl`, and the new test files are in the API's explicit test list.

**Given** the push to main
**When** it deploys
**Then** an operator requests `/api/modules/mobile-deploy-hub/health` through the signed-in edge and gets the hub's health with `contract: 1`, and a write attempt with no `X-Forwarded-User` is refused `MDH_NO_IDENTITY` (operator check, counted as passed).

**Given** a live hub predating Epic 12
**When** the module reads `/capacity`
**Then** it reports the degrade for that route and nothing else breaks (AD-62).

---

## Epic 16: The Control Surface: every device, live, in any browser

This epic changes `~/code/33GOD/holocene` only. The page itself, built on Epic 14's client and Epic 15's module. It ships as a Holocene push to main after the hub releases it reads (AD-67), degrading on any older hub (AD-62). Live look and taste checks are operator checks the ship story performs and counts as passed (assumption A6).

### Story 16.1: The page and the live board

As Jarad,
I want to open `/mobile-deploy-hub` and see every Resource, Hold and Queue update live,
So that I know the state of my devices from any browser where I am signed in (FR-24, AD-61, AD-63, UX-DR1, UX-DR2, UX-DR3).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** `apps/web/app/mobile-deploy-hub/`
**When** it lands
**Then** the page is at `/mobile-deploy-hub` in the System nav group with a nav icon, the nav test's href list and the EXPERIENCE.md "System contains…" line updated, rendering inside `HubShell` with the Ledger tokens in `hub.css` (UX-DR1)
**And** it has one parser, `parseStatus`, applied to the module's snapshot and to every `ready`, `status` and `reset` frame (UX-DR2).

**Given** the board
**When** it renders
**Then** it shows every Resource and Pool with its Reachability, current Hold (Claimant, why, since, expected end) and Queue (position, Claimant, ETA), marks the deploy targets, and updates within 2 seconds of a change through Epic 14's shared client stream, never a poll (FR-24).

**Given** the page's bookkeeping
**When** a `status` frame's `registry.rev` changes
**Then** the page re-reads `pools` (UX-DR12), every read shows its `source` state (live or stale, its age, `down`), and the hub-down state shows the time of the last good data and offers no write action (AD-62, FR-24, UX-DR3).

**Given** the Mac section
**When** it renders
**Then** it always shows its view's age from `stale.mac.since`, reads unreachable only while `stale.mac.unreachable` is non-null, and an old view on a reachable Mac reads "last change <age> ago", never "down" (NFR-8, UX-DR4).

**Given** the page tests
**When** they run
**Then** they drive `parseStatus` and the board model with fixtures for each state — live, stale, hub down, Mac asleep, an older hub without `signals` — with no live hub (NFR-5).

**Given** any holder or repo the page renders, on every surface (board, Hold actions, the signals strip and the history and capacity panel)
**When** it renders
**Then** each holder is shown exactly as the hub gave it, with no mapping to an agent, pane, project or the signed-in person's email, and the page reads only its own module, plus at most Holocene's existing pjangler read `GET /api/modules/projects` for a repo link, never a second project lookup (AD-66 Display, NFR-6)
**And** because that read carries no repo identity and a project is never guessed from a repo name (HOLOC-70), a repo renders as given and links only to its own run (UX-DR11); a mounted-page test with holders shaped like panes, project ids and own-mapped hosts, and a source pin over every page module, hold this (added for DW-37 after the epic shipped; Holocene 64178c9, `display-contract.test.ts` and the mounted-page test in `deploy-hub-app.test.tsx`).

### Story 16.2: The signals strip

As Jarad,
I want to see who is starving, what went pending and what has been away too long at the top of the page,
So that I notice contention before it costs a deploy (FR-28, FR-20, AD-57, AD-58, UX-DR8).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** the signals strip
**When** it renders from `/status.signals`
**Then** it lists the `starving`, `pending`, `away` and `retire` entries, each shown as soon as its condition starts and flagged when the page's own `now ≥` its `starving_at`, `flag_at` or `suggest_at`, re-evaluated on the page's 1 s render tick — with no frame needed for a time-only flip (AD-57, UX-DR8)
**And** an away or retire entry prints the age of its `view_at` beside the flag, a pending entry shows at once, and the hub renders no countdown from any `*_at` — the page compares times with its own `now` and does nothing else (AD-50).

**Given** a pending entry
**When** it is shown
**Then** it names the Holds that blocked the delivery from the event's `holds`, and an event from an older pin with no `holds` shows its `blocked_by` string (AD-58).

**Given** a flag the page does not know
**When** one arrives
**Then** it renders as text and is never hidden (the closed-set convention), and on an older hub with no `signals` the strip says the hub predates it while the rest of the page works (UX-DR5).

### Story 16.3: Register, edit and retire from the page

As Jarad,
I want to register a freshly paired Pixel from the couch,
So that adding hardware never needs a shell or a hub release (FR-25, SM-3, UJ-3, UX-DR7, UX-DR12).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** the register form
**When** it opens
**Then** it re-reads `discovery` through the module (SM-3, UX-DR12), lists the discovered unregistered devices with model and serial, and offers registering one of them or registering by hand with kind, name, host, identity and Capabilities
**And** registering produces the same Registry entry as FR-1 through the Hub API, and the Resource appears on the board within 2 seconds from the stream.

**Given** an edit or a retire
**When** it is submitted
**Then** it sends `if_rev`; a `HUB_REGISTRY_CONFLICT` reaches the form unchanged with the current `rev`; and a seeded Resource's retire or identity edit shows the hub's refusal, because a hub release changes those (FR-2).

**Given** any refusal
**When** it arrives
**Then** the form shows the problem `code` and `reason` and keeps everything Jarad typed (FR-25, UX-DR7).

**Given** the end-to-end check
**When** the ship story runs it
**Then** an operator registers a test Resource by hand, sees it on the board within 2 seconds, and retires it — measuring under 1 minute from form open to leasable, the SM-3 check (operator check, counted as passed).

### Story 16.4: Act on Holds

As Jarad,
I want to lease a phone for myself, extend, release, cancel and force-release from the page,
So that I can unstick contention from any browser (FR-26, FR-11, AD-64, AD-65, AD-66, UX-DR6, UX-DR10, UX-DR11).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** the Lease action
**When** Jarad submits it
**Then** the page mints a fresh id (`l-` plus 12 lowercase hex, `e-` plus 12 for an emulator take) from `crypto.getRandomValues` before it sends anything, keeps the id in `sessionStorage` until the outcome is resolved, then deletes it, and never sends one id twice
**And** the Lease is taken with no wait and `for_ms` defaulting to 60 min, is bound to its expiry like a CLI `--no-connect` Lease, survives closing the tab, and shows as Jarad's on `hub-device status` (FR-26).

**Given** the actions on a row
**When** they render
**Then** an own Lease (AD-66's `ownHolders`) offers release and extend without a confirm; any other Lease offers force-release with a confirm; extend offers the override with `why` only when the board shows waiters; a Reservation offers cancel with a confirm; a queued request offers cancel; and a Job Hold row offers no action, linking to `https://github.com/<repo>/actions/runs/<run>` from the row's repo and run — a local run or the catch-up (no run) shows its holder only (FR-11, UX-DR11)
**And** force-release, Reservation cancel and the override open a confirm dialog with a required `why` (UX-DR6).

**Given** a lost answer
**When** a write's answer is neither a 2xx module body nor problem+json with a `code`, or a network error occurs
**Then** the row shows the action in progress with the action disabled; the outcome is resolved from the board — a lock or emulator row carrying that `lease_id`, or the Hold gone for a force-release — or, for a Resource on `linux`, through `GET /leases/<id>`, which never forwards, so a Mac Lease is resolved from the board alone; the page never repeats the write; and an id the board has not shown by its class bound plus 30 s reads "not taken" (AD-65, UX-DR10).

**Given** any result or refusal
**When** it arrives
**Then** it is shown, and the board reflects the change from the stream within 2 seconds (FR-26).

**Given** the page
**When** any wait would be queued
**Then** it never is: the page leases with no wait, so AD-37's connection binding never depends on a browser tab, asserted by the module's `POST /leases` body containing no `wait_ms`.

### Story 16.5: The history and capacity panel

As Jarad,
I want per-Resource utilisation, wait history and the Capacity Estimate over a window I choose,
So that I can decide with numbers whether another device is worth adding (FR-27, FR-19, UJ-4, AD-54, AD-61, UX-DR9).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** the panel
**When** it opens, the window changes, or Jarad asks for a refresh
**Then** it reads `/capacity` and `/utilisation` through the module — on those three occasions only, never on a frame — with the window settable to 1, 7, 14 or 30 days (AD-61, UX-DR9).

**Given** a target's figures
**When** they render
**Then** the panel shows every FR-19 figure with its sample size, window, utilisation, method and flags; `low_data` and `pinned_share` sit beside every figure and are never hidden (SM-C3); `no-flexible-demand` is the headline when flexible arrivals are 0; the modelled point appears only when the hub serves one; and on low data the replayed range shows with no point number (AD-54, UX-DR9)
**And** the wait-history `series` is plotted with its `bucket_ms`, the window's `starved` and `pending` entries list with their times, and an unknown flag renders as text, never hidden.

**Given** the phone Pool
**When** Jarad asks for 14 days
**Then** the panel answers the UJ-4 question — the measured waits, the replayed range at one more phone, the savings in hours per week, and how much of the demand is pinned to the S26 and cannot move — with the method notes visible (UJ-4; the PRD's figures are illustration, never an oracle, AD-51).

**Given** an older hub
**When** `/capacity` is a 404 `HUB_NO_ROUTE`
**Then** the panel says the hub predates it, and the utilisation half still renders (UX-DR5).

### Story 16.6: Push the page and prove the public path

As Jarad,
I want the Control Surface live on `holocene.delo.sh`,
So that I can use it from any browser where I am signed in (AD-67, FR-24, NFR-6).

**Repo:** `~/code/33GOD/holocene`.

**Acceptance Criteria:**

**Given** stories 16.1 to 16.5 are on main
**When** CI runs
**Then** it is green, and every hub epic of this breakdown (11, 12 and 13) has shipped and been installed on both hosts — AD-67: the page ships after the hub release it reads.

**Given** the push to main
**When** it deploys
**Then** the ship check runs through `https://holocene.delo.sh` on the public path (Cloudflare's edge, the cloudflared tunnel to Traefik, then Next), in the signed-in browser through Kapture or reusing that session's OIDC cookie with `curl --resolve holocene.delo.sh:443:<a Cloudflare address>`: it opens `/api/modules/mobile-deploy-hub/stream` and asserts the first `ping` within 20 s and a `status` frame within 2 s of a change, not batched
**And** the check is re-run whenever Traefik, the cloudflared image, Cloudflare settings or Next change.

**Given** the board in the signed-in browser
**When** an operator leases the S24 for 10 minutes, watches the board, and releases it
**Then** each state appears within 2 s, the Lease reads as the operator's own, and `hub-device status` attributes it to the operator's holder (operator look check, counted as passed; FR-26).

**Given** a rollback need
**When** it arises
**Then** reverting the push restores the previous Holocene, and because the page degrades on an older hub (AD-62), neither train's rollback needs the other.

---

## Epic 17: Close out v1c

The last two items of the roll-out, in AD-67's order: the rules in `~/code/33GOD/monitoring`, then the docs of record in `mobile-deploy-hub`. Each story carries its own install and readback; there is no separate ship story beyond them.

### Story 17.1: Prometheus watches the probe

As Jarad,
I want to be paged when the Hub API dies,
So that a dead hub never silently strands the deploy queue (AD-68).

**Repo:** `~/code/33GOD/monitoring`.

**Acceptance Criteria:**

**Given** `prometheus/rules/mobile-deploy-hub.yml`
**When** it lands
**Then** it alerts `warning` when the Hub API has been down for 10 minutes or the probe timestamp is over 10 minutes old, and a promtool test in `monitoring/prometheus/tests` covers both rules
**And** nothing alerts on the Mac — a sleeping Mac is normal (NFR-8); the peer series carry its state for dashboards instead.

**Given** the roll-out
**When** the rule is installed
**Then** the file is added to `rule_files` in the mounted `prometheus/prometheus.yml` (not the unmounted copy at the repo root), Prometheus is reloaded with `POST http://127.0.0.1:9472/-/reload`, and the rule is read back from `/api/v1/rules` before it counts as installed.

**Given** a drill
**When** the operator stops the Hub API briefly and starts it again
**Then** the warning fires within the rule's window and clears on restart (operator check, counted as passed).

### Story 17.2: Docs of record, and every repo clean

As Jarad,
I want the docs to name what v1c shipped and every repo pushed,
So that the next release starts from the truth (the spine's Deferred; AD-67).

**Repo:** `mobile-deploy-hub` (docs), with the cleanliness check spanning all three repos.

**Acceptance Criteria:**

**Given** `docs/features.md` and the hub `AGENTS.md` design-of-record line
**When** this story lands
**Then** they gain the Registry, the Hub API and the Control Surface, matching what shipped — the spine's Deferred item, landed here as it directs.

**Given** `docs/hub-api-contract.md`
**When** v1c closes
**Then** every v1c additive field and route carries its dated note — `/status.signals`, `since` on every reading, `holds` and `holds_more` on every `timeout` event `queuedLock` writes, `claimant_kind` on `/status` waiter rows, the `delivered` event, the `/capacity` route, the Reservation force-release forward behaviour note, and the `control-surface` actor — and the contract test and freeze pass on main.

**Given** the v1c release notes and the Holocene pushes
**When** they are reviewed
**Then** they state the two trains and their order, and each train's rollback: the hub train rolls back with the release tag's `Roll back:` line after the probe's Candybar job is disabled (the Prometheus rule stays), and the Holocene train by reverting the push to main (AD-67).

**Given** `git unpushed`
**When** it runs after every push of Epics 11 to 17
**Then** it lists nothing in `mobile-deploy-hub`, `~/code/33GOD/holocene` or `~/code/33GOD/monitoring`.




