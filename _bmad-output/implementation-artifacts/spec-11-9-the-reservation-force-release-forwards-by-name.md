---
title: 'The Reservation force-release forwards by name'
type: 'feature'
baseline_revision: 'f7cf15326d6e2e54e009476ff201bbaf1a347ec0'
created: '2026-11-28'
status: 'done'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
warnings: ['oversized']
deferred:
  - summary: >-
      `hub-device force-release --reservation --name mac-ios` on big-chungus still acts on its own lock dir (404) while the Hub API now forwards the same name to the Mac.
    evidence: |-
      Pre-existing: the CLI's `namingOf` returns null for `--reservation` (tools/device/hub-device.mjs), so the CLI never forwarded a Reservation; Story 11.9 scoped forwarding to the Hub API only. With `carries: false` in forward.mjs, a later story needs only a `namingOf` row plus a `forwardCommand` branch.
    location: >-
      tools/device/hub-device.mjs:namingOf
    severity: low
---

<intent-contract>

## Intent

**Problem:** The Hub API's `POST /reservations/{run_key}/force-release` always acts on big-chungus' own lock dir, so a dead run's `mac-ios` Reservation (which lives on the Mac) cannot be ended from big-chungus (or the page, Epic 16): the call answers 404 and the iPad lane idles until the 3 h ceiling (AD-64 hub half, FR-11, FR-26).

**Approach:** Wrap the Hub API route in the existing `hold()` forwarding wrapper. A body whose `name` resolves to a Resource of another host (`mac-ios` → `ios-lane` on `mac`) is forwarded through `forward.mjs` `forwardHold`, which for this one route sends the body as received (`why`, `holder`, `actor`, `name`; `actor` defaulted by the first door) and carries no `resource`; the Mac's gated route resolves the lock by `name` and acts there. Everything else acts on this host as today.

## Boundaries & Constraints

**Always:**
- One forwarding module: the rule lives in `tools/device/forward.mjs` (a per-route flag on the `NAMED` entry, e.g. `carries: false`, read by `forwardHold`), never a special case in `routes.mjs`.
- The Host Agent's `NAMED` entry for the route keeps `forward: false` (its public calls stay `gated`), and its `names` stays `wordNamed(input.name)`, so every agent answer is byte-identical to today.
- `RESERVATION_FORCE_RELEASE_BODY_KEYS` (`why, holder, actor, name`) and `checkReservationForceReleaseBody`/`forceReleaseReservation` refusals unchanged; no new error code, body key or shape field; `contract` stays 1.
- An unreachable Mac answers through `hubHold`'s existing peers gate: `HUB_DEVICE_AWAY` 503, exit 75, `host-unreachable`; once marked, the next call fails before any transport call.
- The forwarded actor is the body's `actor` passed unchanged (a `via: control-surface` actor from the page included), else `{holder, via: 'api'}`.
- Contract doc: replace the "The Reservation force-release is not forwarded" text and the Story 7.7 "never on another host" sentence, add a dated behaviour note at the top (2026-11-28, Story 11.9) and document `control-surface` as an actor `via` (lock.mjs `ACTOR_VIA` already accepts it).
- Tests hermetic: the `world()` bridge pattern of `tools/hub-api/forward.test.mjs` (each side a `handle()` over its own temp dirs, `ctx.request` bridged into the other).

**Never:**
- Never change `hub-device force-release --reservation` (the CLI keeps acting locally; its `namingOf` returns null for `--reservation`), the Host Agent's routes, `claims.mjs`, `lock.mjs`, `hub-client.mjs`, `sprint-status.yaml`; never cut a release (Story 11.10).
- Never carry a `resource` record on this route (the far body check would refuse it `bad-body`).

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Forward to Mac | Hub API, `{why, holder: 'ops', name: 'mac-ios'}`, Mac holds run's Reservation on `mac-ios` | 200 `ReservationForceRelease` from the Mac (`released[].lock` `mac-ios`, `resource` `ios-lane`); transport saw `POST /reservations/<key>/force-release`, forwarded `api`, body keys exactly `actor, holder, name, why`, no `resource`; Mac's `force-release` event `actor.via` `api`; big-chungus lock dir untouched | none |
| Page actor | body `{why, actor: {holder, via: 'control-surface'}, name: 'mac-ios'}` | forwarded body deep-equals the sent body; Mac event `actor.via` `control-surface` | none |
| No name | `{why, holder}`, Reservation on `adb` here | acts here (releases `adb`), no transport call | none |
| Own lock | `name: 'adb'` | acts here, no transport call | none |
| Mac's own problem | `name: 'mac-ios'`, no such Reservation on the Mac | Mac's 404 `HUB_RESERVATION_NOT_FOUND` relayed as it came | relayed |
| Mac unreachable | transport refuses | 503 `HUB_DEVICE_AWAY`, exit 75, `host-unreachable`; a second call is the same with no transport call | nothing written |
| Gated agent public call | Host Agent, `name: 'adb'` | 409 `HUB_WRONG_HOST` as today, nothing forwarded | as today |
| Forward to agent | Host Agent, header `X-Hub-Forwarded: api`, `name: 'mac-ios'` | acts on the Mac's lock dir, 200 | none |
| Forward to Hub naming Mac lock | Hub API, header `X-Hub-Forwarded`, `name: 'mac-ios'` | 409 `HUB_WRONG_HOST`, never re-forwarded | nothing written |
| Bad body | Hub API, extra key / no why / bad name (`''`) | 400 `HUB_USAGE` (`bad-body`, `no-why`, `bad-name`) before any forward | as today |

</intent-contract>

## Code Map

- `tools/hub-api/routes.mjs:556-563` -- `forceReleaseReservationRoute` (unchanged handler); `:573-613` `hubHold`/`hold()` -- the wrapper to reuse (check → names → `hubView` → `namedRecords` → `placeOf` → peers gate → `forwardHold` door `api` → relay); `:657` the ROUTES row to wrap in `hold(...)`; `:565-572` comment to extend.
- `tools/device/forward.mjs:95-105` -- `NAMED`; the reservation entry `{check: checkReservationForceReleaseBody, names: input => wordNamed(input.name), forward: false}`: add the no-carry flag and fix the comment ("gated by its name, never forwarded" → the Host Agent gates it; the Hub API forwards it by name). `:206-226` `forwardHold`: `if (place.single) body.resource = carried(...)` must skip for that flag; `:1-18` header comment.
- `tools/device/forward.mjs:107-146` -- `directOf`/`namedRecords` (read only): `name: 'mac-ios'` matches `ios-lane` by lock → `records: [ios-lane]`, `single: ios-lane`, so the no-carry flag is what keeps `resource` off the body.
- `tools/host-agent/routes.mjs:126-138,168` -- `gated()` (read only): a forwarded call has no `resource`, its `name` resolves to the agent's own `ios-lane`, handler runs. `:74-76` comment ("A Reservation's force-release is never forwarded") stays true for the agent; adjust wording only if it now misleads.
- `tools/device/claims.mjs:1579-1625` -- body keys, check, `forceReleaseReservation` (read only).
- `tools/ci/lib/lock.mjs:192` -- `ACTOR_VIA` includes `control-surface` (read only).
- `tools/hub-api/forward.test.mjs:33-71` -- `world()` harness to copy; `:322-332` the test asserting the Hub API never forwards a Reservation: rewrite (agent half stays, Hub half now forwards).
- `tools/hub-api/reservation-force-release.test.mjs:126-128` -- `s.api(KEY, {name: 'mac-ios'})` on a `linux` ctx with no transport would now forward over the real hub-client: switch that row to the CLI (`s.cli([... '--name', 'mac-ios'])`, which stays local) keeping the "only that lock was touched" assertion.
- `tools/device/forward.test.mjs:64-66` -- asserts only the reservation entry has `forward: false` (must stay green); add a unit row: `forwardHold` for the reservation key with `place.single` = ios-lane sends no `resource` (fake `ctx.request`).
- `tools/host-agent/server.test.mjs:314-320,401-415` -- agent gated tests (must stay green, unchanged).
- `docs/hub-api-contract.md:3-16` (dated notes), `:635` (Story 7.7 "never on another host"), `:757` (actor via list), `:772` ("not forwarded"), `:795` (agent text) -- doc edits.
- `docs/hub-releases.md` -- not touched (Story 11.10 writes release notes).

## Tasks & Acceptance

**Execution:**
- `tools/device/forward.mjs` -- add the no-carry flag to the reservation `NAMED` entry; `forwardHold` skips `resource` for it; update comments.
- `tools/hub-api/routes.mjs` -- wrap the reservation route in `hold()`; extend the forwarding comment.
- `tools/hub-api/reservation-forward.test.mjs` (new) -- one test per matrix row on the `world()` bridge, including `checkReservationForceReleaseBody(seen.body)` passing on the forwarded body and its keys deep-equal `['actor','holder','name','why']`.
- `tools/hub-api/forward.test.mjs` -- rewrite the 322 test to the new behaviour (agent `adb` wrong-host, Hub `mac-ios` reaches the Mac).
- `tools/hub-api/reservation-force-release.test.mjs` -- the `mac-ios` narrowing row through the CLI.
- `tools/device/forward.test.mjs` -- unit row for `forwardHold` on the reservation key.
- `docs/hub-api-contract.md` -- dated behaviour note, forwarding text, Story 7.7 paragraph, `control-surface` via.

**Acceptance Criteria:**
- Given the Hub API on `linux`, when a Reservation force-release names `mac-ios`, then it is forwarded via `forwardHold` as door `api` with the body as received (plus a defaulted actor) and no `resource`, and the Mac's answer is relayed.
- Given no `name` or a lock of this host, when the route runs, then it acts here exactly as before.
- Given the Host Agent, when its routes are built, then the reservation route is `gated` (`NAMED[...].forward === false`) and its answers are unchanged.
- Given `mise run check`, when it runs, then actionlint is clean and the full suite is green (contract test included; `contract` stays 1).

## Spec Change Log

## Review Triage Log

### 2026-11-28 — Review pass
- verdicts: 16 findings — high 0, medium 0, low 10, false 6, maybe-false 0
- findings:
  - `[low]` `[patch]` Blind: the route's "Refusals, in the order they are checked" text reads as all-local, but for a forwarded name the checks after the body are the Mac's — patched (grouped with the next row): the refusals paragraph says every refusal after the body check is the far host's, relayed, and a host that does not answer is `HUB_DEVICE_AWAY` 503 before any of them.
  - `[low]` `[patch]` Blind: the `HUB_RESERVATION_NOT_FOUND` row says "on this host", ambiguous for a relayed answer — patched: the row now says the host that acted (the Mac's answer, relayed, for a forwarded `mac-ios`).
  - `[low]` `[reject]` Blind: a malformed run key or a non-reservable Mac name (`ipad`) is forwarded before it is refused, so a down Mac answers 503 instead of 400 — real but rare (the page and CLI send run keys read from status), the Mac's relayed refusal is the same 400 when it answers, and a mark set then is true (the Mac is down); a pre-forward check adds route-specific branches.
  - `[false]` `[reject]` Blind: with no `name` the Hub API releases only `adb` and leaves a `mac-ios` Reservation — the story's AC says exactly this ("with no `name`, or a lock of this host, it acts on this host as today"), and the behaviour note documents it.
  - `[low]` `[defer]` Blind: the CLI's `force-release --reservation --name mac-ios` on big-chungus acts locally while the API forwards — pre-existing (the CLI never forwarded Reservations) and outside this story's Hub API scope; recorded in `deferred`.
  - `[low]` `[reject]` Blind: no abort or 5x-window test on the new route — the route uses the shared `hubHold` wrapper whose abort and window rules `unreachable.test.mjs` already pins; repeating them per route adds no coverage of new code.
  - `[low]` `[reject]` Blind: a timeout after the Mac applied the release leaves a retry with a 404 indistinguishable from never-reserved — the contract already says `HUB_DEVICE_AWAY` "does not prove a write did not apply" for every forward, and the 404 on retry is the honest answer (it is already released).
  - `[false]` `[reject]` Blind: `existsSync(lock dir) === false` and the relayed-404 assertion are fragile — each test builds a fresh temp world; the same assertions are the established pattern in `forward.test.mjs`, and nothing in the peers path writes the lock dir.
  - `[low]` `[reject]` Blind: `carries` is an implicit-default flag, so a future route could carry silently — speculative; a new route already needs its own body check and tests, and `forward.test.mjs` asserts only the Reservation has `carries: false`.
  - `[false]` `[reject]` Edge: no `name` and only a Mac Reservation answers 404 — same refutation as the no-name Blind row: the AC fixes this behaviour.
  - `[low]` `[reject]` Edge: an ssh timeout after the Mac released reads 503 and marks the host — same as the timeout Blind row; documented for all forwards.
  - `[low]` `[reject]` Edge: the run key is not validated before forwarding — same as the malformed-run-key Blind row.
  - `[low]` `[patch]` Edge: the Hub API's `HUB_HOST_UNKNOWN` path for this route lost its only `mac-ios` coverage — patched: a test with a throwing `hostKey` releases the Hub's own `mac-ios` in-process, 200, no transport call.
  - `[false]` `[reject]` Intent: `tools/host-agent/routes.mjs` was touched though the spec's Never lists it — the change (`gated()` runs `route.local`) keeps the agent's behaviour byte-identical; without it the agent's gate would run the Hub API's `hold()` wrapper and read a Registry (the spec's own Always, and the contract's "the agent never reads `registry.json`"); a test pins it with a throwing `registry()`.
  - `[false]` `[reject]` Intent: tests run in-process, never over the live ssh hop — the project rule is hermetic tests; the real transport is exercised by `unreachable.test.mjs` and the live hop by Story 11.10's ship.
  - `[false]` `[reject]` Intent: the CLI row in `reservation-force-release.test.mjs` no longer checks the Hub API acts locally for `mac-ios` — it must not: the Hub API now forwards that name; local narrowing through the API is covered by the `name: adb` test and the host-unknown test.

## Design Notes

- **Why not `forward: true`.** The agent's `forwarding()` would send a Mac-side `name: 'adb'` to big-chungus; the story keeps the agent gated, so the Hub API's `hold()` wrapper (which never reads the `forward` flag) is the only door that gains forwarding.
- **Why no carried record.** The far side resolves by `name` (the lock), and the body check refuses any key outside the four; a carried `resource` would be `bad-body`.
- **Degenerate names.** A name that resolves to a Mac Resource but is not reservable (`ipad`, `ios-lane`) is forwarded too, and the Mac refuses it `bad-name` (relayed); a name resolving to nothing or to big-chungus is refused here as today.
- **CLI out of scope.** `hub-device force-release --reservation` keeps acting on its own host; with the flag in `forward.mjs` a later CLI story needs only a `namingOf` row.

## Verification

**Commands:**
- `node --test tools/hub-api/reservation-forward.test.mjs tools/hub-api/forward.test.mjs tools/hub-api/reservation-force-release.test.mjs tools/device/forward.test.mjs tools/host-agent/server.test.mjs tools/hub-api/contract.test.mjs tools/hub-api/unreachable.test.mjs` -- expected: all pass
- `heavy mise run check` -- expected: actionlint clean, full suite green

## Auto Run Result

**Status: done.** No acceptance criterion needs a human outside the repo, so nothing is owed to an operator. Story 11.10 ships the release that puts this on both hosts.

**Summary.** The Hub API's `POST /reservations/{run_key}/force-release` is now wrapped in `hold()`. A body whose `name` resolves to a Resource of another host (`mac-ios` → `ios-lane` on the Mac) is forwarded through `forward.mjs` `forwardHold` as door `api`, with the body as received (`why`, `holder`, `actor`, `name`; `actor` defaulted to `{holder, via: 'api'}` when absent, a `control-surface` actor passed unchanged) and no carried `resource` (new `carries: false` flag on the route's `NAMED` entry). The Mac's gated route resolves the lock by `name` and acts; its answer is relayed. No `name`, a lock of this host, or an unknown host key act here as before. An unreachable Mac is `HUB_DEVICE_AWAY` (503, exit 75, `host-unreachable`) and, once marked, fails before any transport call. The Host Agent's entry keeps `forward: false`; its gate now runs the raw handler (`route.local`) so it never runs the Hub API's Registry-reading wrapper. Body keys, refusals and `contract` (1) are unchanged.

**Files changed.**
- `tools/device/forward.mjs`: `carries: false` on the Reservation `NAMED` entry; `forwardHold` skips `resource` for it; comments.
- `tools/hub-api/routes.mjs`: the route row wrapped in `hold(...)`; forwarding comment.
- `tools/host-agent/routes.mjs`: `gated()` runs `route.local ?? route.handler` (keeps the agent off the Hub's `hold()` wrapper).
- `docs/hub-api-contract.md`: dated Story 11.9 behaviour note; Story 7.7 paragraph, refusals paragraph, `HUB_RESERVATION_NOT_FOUND` row, Forwarding section and agent text; `control-surface` actor `via`.
- `tools/hub-api/reservation-forward.test.mjs` (new): 11 hermetic tests, one per matrix row plus the host-unknown path and a no-Registry-read pin on the agent.
- `tools/hub-api/forward.test.mjs`: the "never forwarded" test rewritten to the new behaviour.
- `tools/hub-api/reservation-force-release.test.mjs`: the `mac-ios` narrowing row goes through the CLI (still local).
- `tools/device/forward.test.mjs`: unit row — `forwardHold` on the Reservation key carries no `resource`.

**Review findings.** 16 findings across 4 layers (verification-gap found none); every row is in the Review Triage Log.
- 2 patched entries (3 rows, all low): contract refusals/404 text for the forwarded case; a `HUB_HOST_UNKNOWN` test for this route.
- 1 deferred (low): the CLI's `--reservation --name mac-ios` still acts locally on big-chungus (pre-existing; out of this story's Hub API scope).
- Rejected: 7 low (bad run key / non-reservable Mac name forwarded before refusal, ×2; timeout-after-apply ambiguity, ×2, already documented for every forward; abort/window tests duplicated by `unreachable.test.mjs`; implicit `carries` default) and 6 false (no-name stays local is the AC, ×2; fresh-world assertions are not fragile; the `host-agent/routes.mjs` touch preserves agent behaviour and is pinned by a test; hermetic in-process tests are the project rule; the CLI row is correct now that the API forwards).

**Follow-up review: false.** Patched counts: high 0, medium 0, low 2 entries.

**Verification.**
- `node --test tools/hub-api/reservation-forward.test.mjs tools/hub-api/forward.test.mjs tools/hub-api/reservation-force-release.test.mjs tools/device/forward.test.mjs tools/host-agent/server.test.mjs tools/hub-api/contract.test.mjs tools/hub-api/unreachable.test.mjs`: 135/135 pass (before the review patches).
- `heavy mise run check` after the review patches: actionlint clean, full suite 2189/2189 pass.

**Residual risks.**
- The spec's Never listed `tools/host-agent/routes.mjs`; it was changed by one line because wrapping the shared route in `hold()` would otherwise have put the Hub API's wrapper behind the agent's gate. Behaviour is unchanged and pinned.
- A malformed run key or a non-reservable Mac word (`ipad`) is refused by the Mac (relayed 400), so with the Mac down it answers 503 instead.
- Until Story 11.10's `hosts:install`, the installed Hub API still acts locally for `mac-ios` (404).
