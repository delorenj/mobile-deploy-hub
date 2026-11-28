---
title: 'v1c tuning lives in two strict policy blocks'
type: 'feature'
created: '2026-11-28'
status: 'in-progress'
baseline_revision: 'af6880659bc21bcbcb62ca6f09f7f8d662d017e6'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** v1c (Epics 11-12) needs thresholds for starving, away, retire, the pending look-back and the Capacity Estimate. Without a home in `policy.json`, they would end up as literals in code, env overrides, a page constant or a second low-data key (AD-60, AD-46, AD-11).

**Approach:** Add two strict blocks, `signals` and `capacity`, to `tools/ci/policy.json`. Parse them in `tools/ci/lib/policy.mjs` with exact key lists and range checks, using the same `policy.json: …` error as every other block. Add table tests for each block. Add a source-scan conformance test that fails on a second `low_data` key in the policy, or on a v1c threshold that is referenced anywhere in hub source except through the parsed policy.

## Boundaries & Constraints

**Always:** Use these values exactly: `signals: {starvation_wait_min: 15, away_flag_min: 30, retire_suggest_absent_days: 14, pending_lookback_days: 30}` and `capacity: {admin_hold_min: 240, default_window_days: 14, max_window_days: 30, warmup_h: 24, model_max_pinned_share: 0.2, abandon_flag_share: 0.1, fidelity_band: [0.5, 2], contention_revisit_count: 2, contention_revisit_days: 14}`. Both blocks are required top-level keys. The range rules are:
- Every count, minute, hour and day is a positive safe integer.
- `max_window_days` ≥ `default_window_days`.
- Every share is a finite number strictly between 0 and 1.
- `fidelity_band` is an array of exactly two finite numbers with 0 < lo < 1 < hi.

Every failure message starts `policy.json: ` and names the block (`signals…` / `capacity…`). The low-data threshold stays `queue.eta_low_data_min_holds` only. Use Node 24 ESM with only `node:` builtins. Tests must be hermetic.

**Never:** Read the `capacity` values anywhere yet (they stay inert until Epic 12). Never add an env, input or default fallback for any threshold. Never write a threshold literal or a `?? n` default outside `policy.json`/`policy.mjs`. Never add a second `*low_data*` key. Never touch `sprint-status.yaml`. Do not cut a release or run `hosts:install` (Story 11.10 ships).

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Repo policy | committed `policy.json` | `loadPolicy().policy.signals`/`.capacity` deep-equal the values above | none |
| Missing block or key | `signals` deleted, or `capacity.warmup_h` deleted | parse throws | `policy.json: … is required` |
| Unknown key | `signals.stale_after_min: 5` / `capacity.low_data_min_holds: 20` | parse throws | `policy.json: … has unknown key` |
| Bad integer | 0, negative, fractional, `"15"`, `true` for any count/minute/hour/day | parse throws | `policy.json: signals.<k>`/`capacity.<k>` message |
| Window order | `max_window_days: 10`, `default_window_days: 14` | parse throws | names both keys |
| Share range | 0, 1, -0.1, 1.5, `"0.2"`, `NaN`-ish non-number | parse throws | `policy.json: capacity.<share> …` |
| Band shape | `[0.5]`, `[0.5,2,3]`, `[1,2]`, `[0.5,1]`, `[0,2]`, `[0.5,"2"]`, `{lo,hi}` | parse throws | `policy.json: capacity.fidelity_band …` |
| Valid retune | `starvation_wait_min: 20`, `max_window_days == default_window_days`, `fidelity_band: [0.25, 4]` | parses | none |

</intent-contract>

## Code Map

- `tools/ci/policy.json` -- the one policy file; add `signals` and `capacity` after `registry` and before `api`, in the same one-line-per-block style.
- `tools/ci/lib/policy.mjs:162` -- `parsePolicy`'s top-level `exact('policy', …)` required list. Add `'signals', 'capacity'`.
- `tools/ci/lib/policy.mjs:262-264` -- the `queueBlock`/`registryBlock`/`apiBlock` calls. Add `signalsBlock(policy.signals)` and `capacityBlock(policy.capacity)` next to them.
- `tools/ci/lib/policy.mjs:307-326` -- the pattern to copy: `registryBlock`/`apiBlock`, each with a header comment naming its story and AD. Reuse `exact`, `positive` and `fail` (lines 10-18).
- `tools/ci/policy.test.mjs:233-294` -- the table-test pattern for the registry and api blocks: a `bad` map of mutators, each asserted to throw `/policy\.json: .*<block>/`, plus one valid retune. Add a `signals` test and a `capacity` test in the same style.
- `tools/clock.test.mjs` -- the pattern for source-scan conformance: walk the non-test `.mjs` under `tools/`, export the detectors and prove them on synthetic samples. The new conformance test copies this shape.
- `tools/ci/lib/source-scan.mjs` -- `strip()`. It is not suitable for the key scan, because it blanks string literals (`policy['signals']` would hide). The new detector scans raw text.
- `README.md:84-101` -- the "Queue tuning (`queue` block)" subsection under "Deploy policy". Add a sibling subsection for `signals` and `capacity`.
- Existing tests that `parsePolicy` a mutated copy of the repo source (v11, v113, editions, access, bundle-split, play-store) pick up the new blocks automatically. No fixture contains a hand-written full policy.

## Tasks & Acceptance

**Execution:**
- `tools/ci/policy.json` -- add the two blocks with the exact values above.
- `tools/ci/lib/policy.mjs` -- require both top-level keys. Add `signalsBlock` and `capacityBlock` with exact key lists, `positive` for integers, a `share` helper, a `fidelity_band` check and the window-order check, plus a header comment (Story 11.1, AD-60, AD-46). Export frozen key lists `signalsKeys` and `capacityKeys` so the conformance test reads them from one place.
- `tools/ci/policy.test.mjs` -- add two table tests (signals, capacity) that cover every row of the I/O matrix, with each refusal matched to `/policy\.json: .*(signals|capacity)/`.
- `tools/thresholds.test.mjs` (new) -- export the conformance detectors, prove them on synthetic samples, then run them on the repo. `lowDataKeys(policy)` returns every key path containing `low_data`, and the repo result must equal `['queue.eta_low_data_min_holds']`. `thresholdLeaks(text, keys)` covers every non-test `.mjs`/`.json` under `tools/` except `tools/ci/policy.json` and `tools/ci/lib/policy.mjs`, and must find nothing.
- `README.md` -- document both blocks, their values and ranges. Say that `capacity` is inert until Epic 12, that the one low-data threshold is `queue.eta_low_data_min_holds`, and that changing a value is a hub release.

**Acceptance Criteria:**
- Given the committed `policy.json`, when `loadPolicy()` runs, then `policy.signals` and `policy.capacity` equal the AD-60 values, and no code outside `policy.mjs` and the tests reads `capacity`.
- Given a policy with a missing, unknown or out-of-range `signals`/`capacity` value, when `parsePolicy` runs, then it throws `policy.json: …`. The gate and the Hub API both load the policy through `loadPolicy` → `parsePolicy`, so either one refuses to start on that policy.
- Given `policy.json` with any key path containing `low_data` other than `queue.eta_low_data_min_holds` (for example `capacity.low_data_min_holds`), when `node --test tools/thresholds.test.mjs` runs on it (proven on a synthetic policy), then the conformance check fails.
- Given hub source (non-test `tools/**/*.mjs|json`, excluding the policy file and its parser), when it mentions a v1c threshold key in any way other than `signals.<key>` / `capacity.<key>` property access, or follows such access with `??`/`||` (a hidden default), or names it in an env-style spelling (`HUB_STARVATION_WAIT_MIN`), then `tools/thresholds.test.mjs` fails (proven on synthetic samples), and on today's repo it passes.

## Spec Change Log

## Review Triage Log

## Design Notes

**Threshold-literal detector.** A bare number cannot be policed: `30` and `14` are legitimate everywhere. The detector therefore polices the keys. For each key in `signalsKeys` and `capacityKeys`, find every case-insensitive occurrence of the key's text in the raw file. An occurrence is allowed only if it is exactly `signals.<key>` or `capacity.<key>` (case-sensitive, with the key not continuing as `[\w]`), and it is not followed by optional whitespace and then `??` or `||`. Anything else is a leak and is reported as `file:line key`. This covers bracket access, env spellings, a copied constant, a JSON config and a page-style default. Comments that write `signals.starvation_wait_min` stay legal.

```js
thresholdLeaks('const t = policy.signals.starvation_wait_min;', keys)        // []
thresholdLeaks('const t = policy.signals.starvation_wait_min ?? 15;', keys)  // [leak]
thresholdLeaks('process.env.HUB_STARVATION_WAIT_MIN', keys)                  // [leak]
thresholdLeaks("p['signals']['away_flag_min']", keys)                        // [leak]
```

`lowDataKeys` walks the parsed policy object recursively, including inside `apps`, and returns dotted paths whose last segment contains `low_data`.

## Verification

**Commands:**
- `node --test tools/ci/policy.test.mjs tools/thresholds.test.mjs` -- expected: all pass
- `mise run check` -- expected: actionlint clean and the full suite green
