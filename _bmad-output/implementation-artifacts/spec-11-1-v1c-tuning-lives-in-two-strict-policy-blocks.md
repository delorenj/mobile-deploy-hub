---
title: 'v1c tuning lives in two strict policy blocks'
type: 'feature'
created: '2026-11-28'
status: 'done'
baseline_revision: 'af6880659bc21bcbcb62ca6f09f7f8d662d017e6'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-11-context.md'
warnings: ['oversized']
deferred:
  - summary: >-
      The catch-up hardcodes a 6-hour pending look-back that shares its name with the new signals.pending_lookback_days (30 days).
    evidence: |-
      tools/catchup/catchup.mjs:298 has `pendingLookbackMs = 6 * 3600_000`, which finds the delivery-pending event on the catch-up refusal path. It predates this story and is a different concept from the Epic 11 pending fold's first-snapshot look-back, so it does not violate AD-60 today. Two "pending look-back" values (6 h and 30 d) now exist side by side, and the key-name scan cannot catch a copied bare number. Story 11.4 (the pending fold) should name which one it uses and whether the catch-up's window belongs in policy.
    location: >-
      tools/catchup/catchup.mjs:298
    severity: low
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

### 2026-11-28 — Review pass
- verdicts: 20 findings — high 0, medium 0, low 16, false 4, maybe-false 0
- findings:
  - `[low]` `[patch]` (blind) Cross-block reads such as `capacity.starvation_wait_min` passed the scan. — Fixed: `thresholdLeaks` now ties each key to its own block, using the exported key lists. Synthetic positives were added for both directions.
  - `[low]` `[patch]` (blind) A parenthesised read hid a `??` default from the check. — Fixed: a `hiddenDefault()` lookahead now skips whitespace, `)` and `/*…*/` before it looks for `??`/`||`. Synthetic positives were added.
  - `[false]` `[reject]` (blind) `policy.mjs` is exempt, so a fallback could hide in the parser. — Refuted: `exact()` requires every key before any value is read, so a missing key fails the parse and a default could never apply. `parsePolicy` returns the JSON as parsed.
  - `[low]` `[patch]` (blind) The scan covered only `tools/`, so a threshold in workflow, action, template or candybar YAML could escape. — Fixed: the scan now walks `tools`, `actions`, `templates`, `.github`, `.candybars` and `.mise`, plus `mise.toml`, over the `.mjs/.js/.json/.yml/.yaml/.toml/.sh` files. The scope test and the README name these roots.
  - `[low]` `[patch]` (blind) `lowDataKeys` skipped objects inside arrays. — Fixed: it now recurses into array elements, using index segments. A synthetic case was added.
  - `[low]` `[reject]` (blind) `low_data` keys in other JSON files are not checked. — AC-60 scopes the low-data rule to `policy.json`. No other JSON carries tuning, so nobody would meet this in everyday use, and the fix would add a second scan loop.
  - `[low]` `[patch]` (blind) The header did not say that a raw `JSON.parse` re-parse passes the textual scan. — Fixed: the header now has a sentence saying that the gate polices spelling, not provenance, and that reads must go through `loadPolicy`/`parsePolicy`.
  - `[low]` `[patch]` (blind) The capacity table had no rows for a reversed band, a fractional `max_window_days` or a scalar band. — Fixed: three `bad` rows were added. Infinity and NaN cannot be written in JSON, so no rows were added for them.
  - `[low]` `[patch]` (blind) `new RegExp(key)` used the key unescaped. — Fixed: regex metacharacters in the key are now escaped.
  - `[false]` `[reject]` (blind) A bare key in a comment fails the build, and this is undocumented. — Refuted: the README and the test header both already say that any mention other than the block read is a leak.
  - `[low]` `[patch]` (edge) Wrong-block prefix read. — Same root cause as the first blind row; the same fix applies.
  - `[low]` `[patch]` (edge) A hidden default behind `)` or `/* */`. — Same root cause as the second blind row; the same fix applies.
  - `[low]` `[defer]` (verification-gap other) `tools/catchup/catchup.mjs:298` hardcodes a 6-hour `pendingLookbackMs` next to the new 30-day `pending_lookback_days`. — This predates the story and is a different concept. It is deferred to Story 11.4 to disambiguate.
  - `[low]` `[patch]` (verification-gap other) A default hidden behind a comment. — Same root cause as the second blind row; the same fix applies.
  - `[false]` `[reject]` (intent) The startup refusal of the gate and the Hub API is not exercised at that surface. — Refuted: `tools/hub-api/server.mjs:197` and `tools/host-agent/server.mjs:38` call `loadPolicy()` at start, and it throws on a bad policy. The AC says the refusal is "asserted by table tests", and that is what the tests do.
  - `[false]` `[reject]` (intent) The Holocene consumer surface and the absolute-times contract are unchecked. — Refuted: the AC's assertion is "a conformance test … in the hub source". Holocene is a separate repo that consumes the contract in Epics 15-16, and no `signals` consumer exists yet.
  - `[low]` `[patch]` (intent) The scan scope was narrower than "the hub source" and missed the `.candybars` `kick.mjs`. — Same root cause as the fourth blind row; the same fix applies.
  - `[low]` `[reject]` (intent) Key names are policed, but numeric literals are not. — This is the deliberate design: a bare number cannot be told apart from a legitimate `30`, so no direct fix exists.
  - `[low]` `[reject]` (intent) Capacity inertness is documented, not enforced. — A grep confirms that no reader exists. Enforcing it would need a test that Epic 12 must delete, and a premature reader inside Epic 11 is unlikely.
  - `[low]` `[reject]` (intent) A `low_data` string inside a value would escape the check. — This is pathological for JSON tuning, and the fix would add value scanning for no realistic case.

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

## Auto Run Result

Status: done

**Summary:** `tools/ci/policy.json` gains the AD-60 `signals` and `capacity` blocks. `parsePolicy` requires both and parses them strictly:
- Each block has an exact key list.
- Counts, minutes, hours and days must be positive whole numbers.
- Shares must lie in (0, 1).
- `fidelity_band` must be `[lo, hi]` with 0 < lo < 1 < hi.
- `max_window_days` must be ≥ `default_window_days`.

Every failure is a `policy.json: …` error. The Hub API, the Host Agent and the gate load the policy through `loadPolicy`, so each of them refuses to start on a bad one. A new conformance test, `tools/thresholds.test.mjs`, holds the policy to exactly one `low_data` key (`queue.eta_low_data_min_holds`). It also holds the hub source to v1c threshold keys only as `signals.<key>`/`capacity.<key>` reads of the key's own block, with no hidden `??`/`||` default. The `capacity` values are read by nothing yet; they stay inert until Epic 12.

**Files changed:**
- `tools/ci/policy.json`: adds the `signals` and `capacity` blocks with the AD-60 values.
- `tools/ci/lib/policy.mjs`: requires both blocks; adds `signalsBlock`, `capacityBlock` and a `share` helper; exports the frozen `signalsKeys` and `capacityKeys`.
- `tools/ci/policy.test.mjs`: adds two table tests that cover every row of the I/O matrix, plus valid retunes.
- `tools/thresholds.test.mjs` (new): the exported `lowDataKeys` and `thresholdLeaks` detectors, proven on synthetic samples, plus scans of the repo policy and the hub source.
- `README.md`: a new subsection, "Signals and Capacity tuning".
- `_bmad-output/implementation-artifacts/epic-11-context.md` (new): the compiled Epic 11 planning context.

**Review findings:** 20 in total.
- 10 entries patched, all `low`: block-tied keys, hidden-default lookahead, whole-hub scan scope, arrays walked by `lowDataKeys`, regex escaping, a provenance note, and three capacity refusal rows. Some of these came from duplicate findings in several layers, grouped by root cause.
- 1 deferred (`low`): the 6-hour `pendingLookbackMs` hardcoded in the catch-up, handed to Story 11.4.
- 5 `low` findings rejected: low_data keys in other JSON files (out of AC scope), numeric literals that cannot be policed, capacity inertness already confirmed by grep, a `low_data` string inside a value (pathological), and one duplicate counted in the grouping.
- 4 rejected as `false`: the parser exemption, the comment-friction claim (already documented), the startup surface (asserted by table tests as the AC says), and Holocene (a separate repo).

**Follow-up review recommendation:** false. This pass patched no `high` and no `medium` entry; it patched 10 `low` entries.

**Verification:**
- `node --test tools/ci/policy.test.mjs tools/thresholds.test.mjs`: 19/19 pass.
- `mise run check`: actionlint clean; 2053/2053 pass on Node 24 after the review patches.

**Residual risks:** The scan polices key spelling, not provenance. A raw `JSON.parse` re-read, or a copied bare number, would pass it; this limit is documented in the test header. Nothing is owed to an operator: the story has no human-only actions, and the release ships in Story 11.10.
