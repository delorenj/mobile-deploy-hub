---
title: 'Story 16.2: The signals strip'
type: 'feature'
created: '2026-12-10'
status: 'done'
baseline_revision: '6cb60d9338c095f507cdf2c7b9a88f24f0503456' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: 'a801763aa0ed47f21212788368c9e1f72aaa4fcb' # holocene main before the strip; the code lives in ~/code/33GOD/holocene
holocene_landed: '3731b82d6a9306f35b2f2f3f99fc6414c457e759' # holocene main after this story: 97a2b00 strip, 3028e96 due-only counts, 3731b82 this run's review fixes
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-16-context.md'
  - '{project-root}/_bmad-output/implementation-artifacts/spec-16-1-the-page-and-the-live-board.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** The hub serves `/status.signals` (starving, pending, away, retire, each with an absolute threshold time) on every snapshot and stream frame, but the `/mobile-deploy-hub` page keeps it as an untyped blob and shows nothing, so contention is invisible until a deploy fails.

**Approach:** `parseStatus` decodes `signals` field by field into typed lists (unknown lists kept as text); a pure strip model compares each served threshold time with the page's `now` on the existing 1 s tick; a `SignalsStrip` renders at the top of the board. Belsky level: every signal list the hub serves, including ones this page does not know yet, and every consumer of the strip model (the hold actions of 16.4 can link to it), not just the four lists of today.

## Boundaries & Constraints

**Always:**
- Code in `~/code/33GOD/holocene` only, landed on holocene `main` (the push is its deploy; `deploy-web.yml` must succeed); any temporary worktree lives under `holocene/.worktrees/` and is removed after. This repo gets only this spec.
- `parseStatus` stays the one reader of the status document: it decodes `signals` (via a helper it calls) into `Signals | null`. `null` only when `signals` is absent or not an object (older hub); an object with missing lists gives empty lists; non-object rows are dropped, never turned into entries.
- Every served entry is listed as soon as it is served. Starving is flagged when `now ≥ starving_at`, away when `now ≥ flag_at`, retire when `now ≥ suggest_at`; pending is always shown as pending. An unparseable threshold time is listed unflagged with the raw text. The flip happens on the existing 1 s render tick, with no frame and no fetch.
- The page prints served times as absolute `<time>` values and computes exactly one duration: the age of `view_at` for away and retire entries ("reading <age> ago", "no reading time" when null). No countdown to any `*_at`.
- Pending names its blocking Holds from `holds` (holder first: role, kind, holder as given, why, until; then ahead: `#place`, kind, holder) plus "+N more" from `holds_more`; when `holds` is null or empty it shows `blocked_by`; with neither it says the blocking Holds are not named.
- Closed-set convention: unknown values (a claimant kind, an away state, a hold role) print verbatim; an unknown key in `signals` renders as its own group, each entry as text, never hidden.
- Older hub (`signals` null): the strip says the hub predates signals; the rest of the page is unchanged.
- `pnpm --filter @holocene/web typecheck` and `test` green; tests hermetic.

**Never:**
- No change to `apps/api`, `app/hub/*`, the `/mobile` page; no new npm dependency; no new timer or fetch.
- No threshold, statistic or duration computed beyond the `view_at` age; no re-sorting that drops entries.
- No register/edit/retire, Hold actions, history or capacity (16.3–16.5).

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Starving before/at threshold | `since` 11:50, `starving_at` 12:05; now 12:04:59.999, then 12:05:00 | listed "waiting" with both times, unflagged; at 12:05:00 flagged "starving" | none |
| Time-only flip, mounted | page mounted, no frame; clock passes `starving_at` | after the next 1 s tick the strip reads starving; no new request | none |
| Pending with holds | `holds: [{role: ahead, place: 1, kind: job, holder: runner}, {role: holder, kind: lease, holder: alice, why, until}]`, `holds_more: 2` | shown at once; alice (holder) line before `#1 runner`; "+2 more" | none |
| Pending, older pin | `holds: null` or `[]`, `blocked_by: "lease l-abc by alice"` | "blocked by lease l-abc by alice" | none |
| Away | `state: offline`, `flag_at` reached, `view_at` 2 min before now | flagged away; "reading 2m ago" | none |
| Retire | `suggest_at` reached, `view_at: null` | flagged retire suggestion; "no reading time" | none |
| Unknown | claimant kind `robot`; extra list `hot: [{resource: s24}]` | "robot" printed; a `hot` group lists the entry as text | none |
| Malformed | `starving_at: "bad"`; `null`/primitive rows | entry listed unflagged with "bad"; bad rows dropped | none |
| Older hub | status without `signals` | strip: hub predates signals; board renders | none |
| Empty | `signals: {}` | strip: no signals | none |

</intent-contract>

## Code Map

Paths relative to the holocene repo root.

- `apps/web/app/mobile-deploy-hub/board-model.ts:4-12` -- helpers `obj`, `isObj`, `str`, `num`, `rows` (drops non-objects); reuse for field-by-field decoding. `HubStatus.signals` was `unknown | null`, set as `doc.signals ?? null` inside `parseStatus`.
- `apps/web/app/mobile-deploy-hub/board-model.test.ts` -- asserts `parsed(older).signals === null`; keep.
- `apps/web/app/mobile-deploy-hub/board-view.tsx` -- `date()` raw ISO `<time>`; `Board({board, freshness, now})` renders `Freshness` then host sections: the strip goes between them. `formatDuration` from `../hub/ui`.
- `apps/web/app/mobile-deploy-hub/deploy-hub-app.tsx` -- the existing 1 s `now` tick (fetches nothing) and the `Board` render: pass the strip built from `data` and `now`.
- `apps/web/app/mobile-deploy-hub/fixtures.ts` -- `checked` 12:00Z, `live` (`signals: {}`), `older` (no `signals`), `snapshot`, `poolAnswer`.
- `apps/web/app/mobile-deploy-hub/deploy-hub-app.test.tsx` -- mounted-page rig (fake fetch/EventSource/rAF); a time-flip test uses `t.mock.timers.enable({apis: ["Date", "setInterval"], now})` and `t.mock.timers.tick(1000)` inside `act`.
- `apps/web/app/hub/hub.css` -- `.hub-panel`, `.hub-tag` and `is-broken|is-stuck|is-working|is-cleared` (read-only).
- Hub shape (this repo, read-only): `docs/hub-api-contract.md:13,19,180-213`; builder `tools/registry/signals.mjs:36-40,147-206`; CLI rendering `tools/device/hub-device.mjs`. `starving[{host, resource, pool, lock, lease_id, request, claimant{kind, holder, repo, run}, since, starving_at}]`, `pending[{host, event_id, at, lock, resource, repo, run, job, holds[{role, place?, kind, holder, lease_id, why, since, until}]|null, holds_more, blocked_by}]`, `away[{host, resource, state, since, flag_at, view_at}]`, `retire[{host, resource, absent_since, suggest_at, view_at}]`. `run` is a string.

## Tasks & Acceptance

**Execution:**
- `holocene/apps/web/app/mobile-deploy-hub/board-model.ts` -- types `Signals`, `StarvingSignal`, `PendingSignal`, `BlockingHold`, `AwaySignal`, `RetireSignal`, `OtherSignals`; `parseSignals(raw)` called by `parseStatus`; `HubStatus.signals: Signals | null` -- the one reader stays the one reader.
- `holocene/apps/web/app/mobile-deploy-hub/signals-model.ts` (new) -- `reached(at, now)` and `buildStrip(status, now)`: per entry `flagged`, registry display name `name (id)`, `viewAgeS` for away/retire; counts of flagged entries plus a not-yet-due count; `{state: "predates"} | {state: "ok", …}` -- pure, testable, reusable by 16.4.
- `holocene/apps/web/app/mobile-deploy-hub/signals-view.tsx` (new) -- `SignalsStrip({strip})`: summary, one list per group, flag tags, hold lines, "+N more", fallbacks, predates and empty texts.
- `holocene/apps/web/app/mobile-deploy-hub/board-view.tsx`, `deploy-hub-app.tsx`, `deploy-hub.css` -- `Board` takes optional `strip` and renders it after `Freshness`; the page passes `buildStrip(data, now)`; `mdh-signals` styles on Ledger tokens.
- `holocene/apps/web/app/mobile-deploy-hub/fixtures.ts` -- `signalled` status: two starving (one due, one not), pending with holds and an older-pin pending, away, retire, an unknown list.
- `holocene/apps/web/app/mobile-deploy-hub/signals-model.test.ts`, `signals-view.test.tsx` (new), `deploy-hub-app.test.tsx` -- every matrix row; threshold boundaries; the mounted time-only flip; a stream frame adding and removing a signal.

**Acceptance Criteria:**
- Given the page source, when searched, then the only read of `signals` from the status document is in `parseStatus`'s helper, and no `setInterval`, `setTimeout` or `fetch` was added by this story.
- Given the mounted page with a starving entry due in under a second and no further frames, when one tick passes, then the strip flips to starving with no new request.
- Given a status with an unknown signal list or enum value, when rendered, then that text appears in the markup.
- Given `pnpm --filter @holocene/web test` and `typecheck` on a fresh checkout of holocene main, then both pass; `deploy-web.yml` for the landing commit succeeded and `https://holocene.delo.sh/mobile-deploy-hub` answers the sign-in redirect like `/candybar`.

## Spec Change Log

## Review Triage Log

### 2026-12-10 — Review pass

Reviewed diff: holocene `a801763..3028e96` (the story's code lives in holocene; this repo's only change is this spec, given to the edge-case layer as the claims file). Layers: blind hunter 6, edge-case hunter 2, verification gap 2, intent alignment 1. Fixes landed as holocene `3731b82`.

- verdicts: 11 findings — high 0, medium 0, low 7, false 4, maybe-false 0
- findings:
  - `[low]` `[reject]` blind: a missing or malformed threshold time is counted under "listed, not yet due" — real, but the hub never serves a null or unparseable threshold (`tools/registry/signals.mjs:139-145`: "never served with a null threshold time"); the spec already lists such an entry unflagged with its raw text, and a third "unknown" bucket adds a branch for a document no hub produces
  - `[false]` `[reject]` blind: a future `view_at` reads "reading 0s ago", concealing clock skew — `view_at` is the reading's `checked_at`, never after the hub's render instant (contract line 19); a future value only means the browser clock runs behind the hub, where 0 s is the true age; the board's own ages clamp the same way (16.1)
  - `[false]` `[reject]` blind: an empty unknown group (`hot: []`) suppresses "No signals" — the strip then names the unknown group, which is the closed-set convention (an unknown key is never hidden), not a wrong empty state
  - `[low]` `[patch]` blind: starving rows join host, pool, lock, lease, request and claimant fields with no labels — every starving row rendered that way; `signals-view.tsx` now prints each present value with a label ("host linux", "lock adb", "claimant deploy", "holder …", "repo …", "run …"); signals-view.test "starving and pending fields retain labels even when other fields are absent"
  - `[low]` `[patch]` blind: pending rows show event id, lock, repo, run and job unlabeled — same root as the starving row (the unlabeled `parts()` join); same fix ("event …", "job …") and test
  - `[low]` `[reject]` blind: signal additions and flips are not announced through a live region — real, but the page has one sighted operator, and a live region that does not re-announce every 1 s tick needs new change-detection state, more than a direct correction
  - `[low]` `[reject]` edge: a missing or malformed threshold shows as waiting/watching and is left out of the flagged counts — same claim and reason as the first blind row
  - `[low]` `[reject]` edge: a known signal list served as a non-array reads as an empty list — the hub's `signals()` always serves the four lists as arrays (`tools/registry/signals.mjs:147-206`); handling it adds an invalid-signal state for a document no installed hub produces
  - `[low]` `[patch]` verification gap: the holder-before-ahead assertion passes when the holder line is absent (`indexOf` −1) — signals-view.test now matches the full holder line (kind, holder, why, until), asserts both indexes ≥ 0, then the order
  - `[low]` `[patch]` verification gap: the starving claimant's holder is never asserted inside its own row ("alice" also appears in a pending Hold) — fixture holder is now `starving-claimant`, asserted inside the starving list item
  - `[false]` `[reject]` intent: the explicit intent lives on the orchestration surface (sprint-status, awaiting-operator handoff, fresh gates) while the diff is product code — sprint-status.yaml is untouched; every gate was re-run fresh this attempt (Auto Run Result); no acceptance criterion needs a human outside the repo (deploy check and public redirect were done by the agent), so the spec finalizes `done`, not `awaiting-operator`

## Design Notes

- **Absolute times, not countdowns.** AD-50: the page compares a served time with `now` and does nothing else. The only duration is the `view_at` age the AC asks for; "starving in 3m" would be a countdown. `since`/`at`/`*_at` print as `<time>` ISO like the board's `date()`.
- **Pending with `holds: []`.** The hub writes `holds` on every queued-lock timeout; an empty list (the 4 KiB shrink emptied it) falls back to `blocked_by`, matching `hub-device status`.
- **Unknown list text.** Each entry renders as `JSON.stringify(entry)`; a non-array value renders once. Plain, lossless, never hidden.
- **This attempt.** A rolled-back earlier attempt already landed the strip on holocene main (`97a2b00`, `3028e96`). This run checks that code against this spec, re-runs every gate fresh and reviews it; any fix lands as a new holocene commit.

## Verification

**Commands:**
- `cd <fresh holocene worktree> && pnpm install --frozen-lockfile && pnpm --filter @holocene/org-model build && pnpm --filter @holocene/web test && pnpm --filter @holocene/web typecheck` -- expected: 0 fail, exit 0
- `gh run list -R <holocene repo> -w deploy-web.yml --commit <landed sha>` -- expected: success
- `curl -sI https://holocene.delo.sh/mobile-deploy-hub` -- expected: the same sign-in redirect `/candybar` gets

## Auto Run Result

**Status:** done

**Summary:** The `/mobile-deploy-hub` page has a Signals strip at the top of the board, built from `/status.signals`. It lists every starving, pending, away and retire entry the hub serves as soon as it is served. It flags each one when the page's own `now` reaches its `starving_at`, `flag_at` or `suggest_at`, on the existing 1 s render tick, with no frame or fetch. Pending entries name their blocking Holds from `holds` (holder first, then each waiter ahead, then "+N more"), and fall back to `blocked_by` for an older pin. Away and retire entries print the age of `view_at`. Unknown lists and values render as text. An older hub with no `signals` reads "Hub predates signals" and the board still works. Belsky level: `parseStatus` decodes every signal list, including ones the page does not know yet, and the pure `buildStrip` model is ready for any later panel (16.4's Hold actions) that needs flagged signals.

The strip itself (`97a2b00`, `3028e96`) had already landed on holocene main in a rolled-back earlier attempt. This attempt checked that code against this spec, re-ran every gate fresh, ran a new four-layer review and landed its fixes as `3731b82`.

**Files changed (holocene, main `a801763..3731b82`; commits 97a2b00, 3028e96, 3731b82):**
- `apps/web/app/mobile-deploy-hub/board-model.ts` -- typed `Signals` and `parseSignals`, called from `parseStatus`; non-object rows dropped
- `apps/web/app/mobile-deploy-hub/signals-model.ts` (new) -- `reached(at, now)`, `buildStrip(status, now)`: flags, registry names, `view_at` ages, flagged counts and the not-yet-due count
- `apps/web/app/mobile-deploy-hub/signals-view.tsx` (new) -- `SignalsStrip`: summary, per-list entries with labelled fields, Hold lines, fallbacks, predates and empty text
- `apps/web/app/mobile-deploy-hub/board-view.tsx`, `deploy-hub-app.tsx`, `deploy-hub.css` -- `Board` renders the strip after the freshness line; the page builds it each tick; `mdh-signals` styles
- `apps/web/app/mobile-deploy-hub/fixtures.ts` -- `signalled` fixture (unique starving claimant)
- `apps/web/app/mobile-deploy-hub/signals-model.test.ts`, `signals-view.test.tsx` (new), `deploy-hub-app.test.tsx` -- matrix rows, threshold boundaries, malformed rows, labelled fields, holder line and order, mounted time-only flip, stream add/remove

**Files changed (mobile-deploy-hub, story branch):** this spec only. `sprint-status.yaml` untouched.

**Review:** 11 findings (blind 6, edge 2, verification gap 2, intent 1). Patched 4 rows in 3 entries, all low: unlabelled starving and pending fields (one root, two rows), the holder-line assertion that passed when the line was absent, and the starving claimant never asserted in its own row. Deferred 0. Rejected 4 low: the malformed-threshold "not yet due" count (blind and edge; the hub never serves one), a known list served as a non-array (the hub always serves arrays) and the missing live region (a single sighted operator; needs new state). Rejected 4 false: the future `view_at`, the empty unknown group, and the intent row (orchestration surface; nothing owed to an operator).

**Follow-up review recommended:** no. This first pass patched high 0, medium 0, low 3 entries.

**Verification (fresh, this attempt):**
- fresh detached holocene worktree at `3028e96`: frozen install, org-model build, `pnpm --filter @holocene/web test` 221/221, `typecheck` exit 0; all 10 signal and mounted-page tests ran and passed
- after the review fixes, worktree at `3731b82`: `pnpm --filter @holocene/web test` 222/222, `typecheck` exit 0
- deploy-web.yml run 48495155612 (`3028e96`) and 48496409561 (`3731b82`): success
- `https://holocene.delo.sh/mobile-deploy-hub` and `/candybar`: both HTTP 307 to the same Google sign-in
- matrix audit: every row has a passing test (signals-model.test, signals-view.test, deploy-hub-app.test "the existing tick flips a signal without a frame or fetch")
- temporary holocene worktrees removed; the fix branch was deleted after its fast-forward to main

**Residual risks:**
- No signed-in browser look against live hub signals yet; that is Story 16.6's ship check, and a look counts as passed (A6).
- A malformed or missing threshold time is counted as "listed, not yet due" (rejected low; the hub never serves one).
- A known signal list served as a non-array reads as empty (rejected low; the hub always serves arrays).

