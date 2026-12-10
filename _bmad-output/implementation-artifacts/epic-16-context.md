# Epic 16 Context: The Control Surface: every device, live, in any browser

<!-- Generated from planning artifacts. Regenerate with compile-epic-context if planning docs change. -->

## Goal

Deliver a Holocene Control Surface that lets a signed-in operator see resources, holds, queues and contention live, manage resources and holds, and inspect hub-computed history and capacity. The page uses the hub's existing authority through Holocene's server-side module, remains useful when parts of the hub are older or unavailable, and ships independently after the hub releases it consumes.

## Stories

- Story 16.1: The page and the live board
- Story 16.2: The signals strip
- Story 16.3: Register, edit and retire from the page
- Story 16.4: Act on Holds
- Story 16.5: The history and capacity panel
- Story 16.6: Push the page and prove the public path

## Requirements & Constraints

- Work in Holocene. The browser calls only `/api/modules/mobile-deploy-hub/*`; the hub remains authoritative for resources, queues, holds, thresholds and capacity calculations. Never introduce a parallel policy or poll for board changes.
- Show every Resource and Pool, reachability, current Hold and Queue, including claimant, reason, timing, position and ETA where available; identify deploy targets. Reflect changes within two seconds over the shared stream.
- Show source freshness and age for reads. If the hub is down, show the last good data's time and offer no writes. Always distinguish the Mac view's age from reachability: an old view of a reachable Mac is not down.
- Gracefully degrade per feature against older hubs: missing signals, reachability history, event holds or the capacity route must not break the rest of the page. Unknown flags remain visible as text.
- Surface hub problem codes and reasons without discarding form input. Registry edits and retirements use revision checks; preserve conflicts and seeded-resource refusals rather than bypassing them.
- Keep page tests hermetic, with fixtures for live, stale, down, sleeping Mac and older hub states; never require a live hub.

## Technical Decisions

- Render `/mobile-deploy-hub` in Holocene's System navigation and `HubShell`, using the existing Ledger styling. Parse the module snapshot and every `ready`, `status` and `reset` frame with one `parseStatus` function. Use the shared snapshot-plus-stream client, including buffering, reset and reconnect behavior. Re-read Pools when the registry revision changes; re-read discovery when registration opens.
- The hub supplies absolute signal thresholds. On a one-second page tick compare them with the page's current time, without a new frame or local policy. Show pending entries immediately and name blocking Holds, falling back to the older `blocked_by` field; show the age of away and retire views.
- Lease with no queued wait, defaulting to 60 minutes. Mint a fresh cryptographically random `l-` or `e-` ID followed by 12 lowercase hex digits before submission; retain it in session storage until resolved, then remove it, and never resend an ID. Leases remain expiry-bound when the tab closes.
- Treat a network error, an unknown result, or a response that is neither a successful module body nor a coded problem as an unresolved write, not a refusal. Disable the action and resolve from streamed board state; Linux leases may also use the module's lease read, but Mac leases resolve from the board alone. Never repeat the write; an unseen lease ID becomes not taken after its operation's bound plus 30 seconds.
- Read capacity and utilisation only when the panel opens, its 1, 7, 14 or 30-day window changes, or the operator refreshes. Render hub-provided figures, samples, windows, methods, flags and wait-series bucket size; do not invent a modelled point or hide low-data and pinned-share qualifications.

## UX & Interaction Patterns

- Registration offers discovered unregistered devices and manual entry. Show the result and keep the form's values on refusal. Resource changes should appear on the live board within two seconds.
- An own Lease offers release and extend; another Lease offers confirmed force-release. Offer an extension override only with waiters. Force-release, Reservation cancellation and override require confirmation and a reason; queued requests can be cancelled. Job Holds have no page action: link to their run when available, otherwise show the holder. Display holders as given.
- Capacity presents measured waits, the replayed range for one additional resource, potential hours saved and pinned demand with method notes. When there is no flexible demand, say so; when data is low, show the replayed range without a point estimate. A missing capacity route leaves utilisation usable.

## Cross-Story Dependencies

- Epic 14 supplies the shared client stream and relay; Epic 15 supplies the server-side module, identity mapping and narrowly validated writes. Hub Epics 11–13 provide the signals, capacity, events and host behavior the page consumes.
- Ship the page after those hub releases are installed on both hosts and the preceding Holocene components are available. Prove the public signed-in path does not buffer: first stream ping within 20 seconds and a status frame within two seconds of a change. Repeat that check after changes to the edge, tunnel, Traefik or Next. The older-hub degradation permits independent rollback of the Holocene and hub trains.
