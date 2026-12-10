# Epic 14 Context: One stream relay in Holocene

<!-- Generated from planning artifacts. Regenerate with compile-epic-context if planning docs change. -->

## Goal

Extract Holocene's existing Candybar SSE relay and client into shared infrastructure for Candybar and the mobile-deploy-hub Control Surface. The board gains a live, change-driven stream without a second implementation, while Candybar's existing stream behaviour remains unchanged. This work is confined to the Holocene repository and can be rolled back independently of the hub.

## Stories

- Story 14.1: The relay is extracted, and Candybar is unchanged
- Story 14.2: The shared client stream moves to app/hub
- Story 14.3: Push the relay

## Requirements & Constraints

- Preserve Candybar's existing wire behaviour, 45-second silence watchdog, and stream tests; run its current tests unchanged against the extracted helper. CI must pass before the relay is shipped.
- Support a change-driven board that reflects changes within two seconds; neither the relay nor the client substitutes polling for the stream.
- Use hermetic tests with injected fetch and base URL; tests must not reach the live loopback hub.
- Keep the public streaming path unbuffered: do not add Traefik compression or buffering to the Holocene web router; streams must flush through the Cloudflare edge and tunnel.

## Technical Decisions

- Extract one server relay into `apps/api/src/sse-relay.ts` and share client stream and sync code under `apps/web/app/hub/`. Callers configure their own keepalive interval, ping translation and error rendering; the shared client accepts a caller-specific reset handler.
- Hub upstream keepalives are 15 seconds with a 45-second body timeout; Candybar uses 60 seconds and a 180-second body timeout. The hub translates upstream keepalive comments into id-less ping events; Candybar retains its existing ping behaviour. End the downstream response on upstream body timeout so the page reconnects. A live upstream's keepalives, not artificial downstream pings, are the hub liveness path.
- Generate relay headers locally: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, and `X-Accel-Buffering: no`. Do not forward upstream headers. Prefer `Last-Event-ID` over `?after` and forward a resume ID only if it matches `^[\w-]{1,64}$`.
- Open one injected upstream fetch per viewer with a 10-second connect timeout. Abort it on downstream close and server pre-close; render connection errors in the caller's existing format. Otherwise pass frames through unchanged apart from the configured keepalive translation.
- The hub stream sends absolute `status` frames and individual `event` frames. `ready` and `reset` carry full status; an unresumable cursor yields `reset`. Use one status parser for the snapshot and streamed status documents. On hub reset, take the frame's status as the snapshot and refetch history; preserve Candybar's existing reset refetch.
- Buffer frames while the initial snapshot loads, replace state from each status frame, and deduplicate event frames by event ID. The page owns reconnect with 1–30 second backoff and `?after=<last id>`; its 45-second silence watchdog detects stalled streams.

## Cross-Story Dependencies

- The extraction and shared client precede the independently revertible Holocene push. Candybar is the regression oracle throughout; its signed-in live stream check is an operator check counted as passed.
- This epic needs no new hub work. The subsequent Holocene module consumes the relay, and the Control Surface page consumes both the module and shared client. The page ships after the hub releases it reads; a relay rollback does not require a hub rollback.
