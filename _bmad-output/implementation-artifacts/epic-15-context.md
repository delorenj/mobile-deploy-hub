# Epic 15 Context: The Control Surface's server-side door to the hub

<!-- Generated from planning artifacts. Regenerate with compile-epic-context if planning docs change. -->

## Goal

Provide Holocene's Control Surface with a server-side door to the mobile deploy hub: mirror its reads, relay its live stream, and forward only narrowly validated actions under the authenticated person's identity. The hub remains the authority over resources, holds, queues and calculations; the browser never contacts its loopback API directly. The module must remain usable against older or unavailable hubs and support actions whose upstream work outlives a browser connection.

## Stories

- Story 15.1: registerMobileDeployHubRoutes serves the mirrored reads
- Story 15.2: The module reads the contract defensively and degrades per source
- Story 15.3: Page writes are an allowlist built server-side
- Story 15.4: The actor is the authenticated person, recorded as given
- Story 15.5: A page write's upstream leg is bound by the hub, not the browser
- Story 15.6: Push the module

## Requirements & Constraints

- Work in Holocene's API. All hub calls originate server-side; the existing hub listener stays loopback-only, with no new listener. The browser uses only `/api/modules/mobile-deploy-hub/*`.
- Mirror the hub reads needed for health, status, stream, discovery, resources, pools, capacity, utilisation, history and individual leases. Capacity and utilisation accept 1, 7, 14 or 30-day windows; calculate `to` from the module clock floored to a minute and `from` by subtracting the window.
- Require health contract 1; unsupported contracts refuse writes. Validate only consumed fields with allowlist projections and ignore additions, except that status passes through verbatim after contract and top-level checks so the page can parse snapshots and stream frames identically.
- Give reads source state including freshness, age, down status and detail. On read failure serve the last good payload marked down. A missing capacity route or newer optional fields degrades only the affected panel. When the hub is unreachable, the board must make that visible, show last-good time and offer no writes.
- Mac view age and reachability are separate: use `stale.mac.since` for age and report unreachable only while `stale.mac.unreachable` is non-null. An old but reachable view is not down.
- Keep every test hermetic: inject fetch and base URL; never contact the live hub at port 8794. Add module tests to the API's explicit test list. Use an ephemeral loopback server for transport-bound tests.

## Technical Decisions

- Register `registerMobileDeployHubRoutes(app, {fetchImpl, baseUrl, pingMs, ownHolders})` in the API server. Read `MOBILE_DEPLOY_HUB_API_URL` once at registration, defaulting to `http://127.0.0.1:8794`. Use TypeScript and `undici ^8.14.0` as the API's one new dependency.
- Reuse the shared SSE relay, not a second implementation. One upstream connection per viewer uses a 10-second connect bound and aborts when the stream closes. Forward frames, translate the hub's 15-second keepalives into id-less pings, and close on 45 seconds of upstream silence. Supply Holocene's own no-cache/no-transform and no-buffering headers; validate resume IDs from `Last-Event-ID` then `?after` before forwarding.
- Construct write bodies from validated fields rather than forwarding client bodies. Allow only lease, extend, release, force-release of a lease or emulator slot, reservation force-release, request cancel, and registry register/edit/retire. Hold operations carry the resource except slot force-release and reservation cancel, which identify the slot and reservation lock respectively. Never forward `host`, queued lease waits or `require_reachable`; preserve the hub's required reasons and revision checks.
- Preserve hub problem codes, reasons, exits, details and extensions. Module refusals use the same problem shape: `MDH_USAGE` 400, `MDH_NO_IDENTITY` 403, `MDH_HUB_DOWN` and `MDH_CONTRACT` 502, `MDH_UNKNOWN` 504. A sent write that times out is unknown, not a confirmed refusal.
- Trust the Traefik-provided `X-Forwarded-User` at the API boundary, recording it verbatim as `actor.holder` with `via: "control-surface"`; where the body has a holder it must match. Refuse writes without identity; reads remain open. The injectable `ownHolders` configuration only determines which lease actions the page offers, not hub authorization or the recorded actor. Do not infer agent, pane or project identities from holders.
- Accept page-minted lease IDs only in the `l-` or `e-` plus 12 lowercase hexadecimal format and forward them unchanged. Use `undici.fetch` and an undici Agent per call class, with explicit header and body timeouts: ordinary reads 4 s, capacity/utilisation/history 10 s, ordinary writes 25 s, slot force-release 210 s, emulator take 900 s, and stream connect 10 s followed by its 45 s body timeout. Type the injected fetch seam to match undici. Do not abort the upstream write when the browser disconnects.
- The hub computes signals, capacity estimates and thresholds; consumers display its figures and compare supplied absolute times with their own clock, rather than implementing another calculation or policy.

## UX & Interaction Patterns

- Live board updates use the shared snapshot-plus-stream client, not polling. A lost or ambiguous write response remains in progress until resolved from the board, or from the lease read for a Linux resource; never repeat the write. Mac lease outcomes resolve from the board because the lease read does not forward.
- Surface hub refusal details without losing form input. Force-release, reservation cancel and override require a confirmation and reason; Job Holds offer no action. Display holders as given.

## Cross-Story Dependencies

- The shared relay and client stream from Epic 14 underpin the module and the Epic 16 page. Epic 16 consumes this module for its board, forms and actions.
- Hub-side signals, capacity, event additions and reservation forwarding are delivered on the hub release train. The module must degrade gracefully when connected to an older hub. Ship the Holocene module before the page; the page ships after the hub releases it reads.
