---
title: 'Story 12.6: hub-device capacity asks the Hub API'
type: 'feature'
created: '2026-11-29'
status: 'done'
baseline_revision: 'f1e133b8df0cf3919e5c98bff069e39eaf33e119'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-12-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** `GET /capacity` (Story 12.5) serves the Capacity Estimate, but no front door asks for it from the shell. SM-5 can only be checked by hand with curl on loopback (AD-50, AD-17, FR-19).

**Approach:** Add one additive verb, `hub-device capacity [--pool <name>|--resource <id>] [--days n | --from <iso> --to <iso>] [--json]`. It builds the `/capacity` query, sends one `GET` through `tools/hub-client.mjs`'s `call` (the client registry writes use), and prints the served answer: verbatim with `--json`, as a fixed text rendering otherwise. It computes nothing.

## Boundaries & Constraints

**Always:**
- **Query.** Built in this key order, each only when given: `from`, `to`, `pool`, `resource` (`URLSearchParams`). With no key the path is `/capacity`, so the hub's defaults apply.
  - `--days n` takes a whole number of at least 1. It sends `to` = the CLI's clock (`context.now()`) floored to the minute, and `from = to − n × 86 400 000 ms`, both as ISO strings.
  - `--from` and `--to` are sent verbatim. Either may be given alone, and the hub defaults the other.
  - `--pool` and `--resource` are sent verbatim. Giving both is the hub's `bad-target`, not a CLI check.
- **CLI-side refusals** (`HUB_USAGE`, exit 2, nothing sent): a `--days` that is not a whole number ≥ 1, or one whose `from` is not a valid date; `--days` with `--from` or `--to`; any word after `capacity`; any flag outside `pool, resource, days, from, to, json`.
- **Every other judgement is the hub's.** That covers a bad time, a bad window, the max span, an unknown target and both targets given. The hub's problem prints through the existing `report()` API branch: `<CODE> capacity <detail> (reason: <reason>)` on stderr, the problem body on stdout with `--json`, and the problem's own `exit`.
- **API down.** `call` throws `HUB_API_DOWN` (exit 1, from `claims.EXIT_CODES`), with a capacity-specific `down` message: `the Hub API is not answering; the capacity estimate is unavailable, holds still work`. A GET that answers something that is not a problem is `HUB_API_ERROR` (exit 1). Print it as `HUB_API_ERROR <message>`, the line `report()` already uses for `HUB_API_DOWN`.
- **Answer check.** A 2xx body that is not an object with `format === 1`, an object `window` and an array `targets` is `HUB_API_ERROR` (exit 1): `the Hub API answered something that is not a capacity answer`.
- **`--json`** prints `JSON.stringify(answer.body)` as one line, unchanged.
- **Text output** renders served values only:
  - durations in ms as minutes with one decimal (`(ms / 60000).toFixed(1)` + `m`)
  - shares as percent with one decimal
  - hours per week with two decimals
  - every other number as served, with `toFixed(2)` for non-integers
  - `null` as `-`
  - the replay ranges as `lo-hi`, and the flags joined with `,` (or `none`)
  - `method.notes` on one line
  - Never print `series`, the `starved` or `pending` rows, or `method.warmup_h`. Print the counts of `starved` and `pending`.
- Existing commands, exit codes, `--json` shapes and the existing `HUB_API_DOWN` registry message stay unchanged (AD-17).

**Never:**
- A statistic, threshold, window rule or policy read in the CLI. That includes a local `max_window_days` check and naming any `capacity.*` policy key (`tools/thresholds.test.mjs` scans `tools/`).
- An import of `tools/registry/capacity.mjs`, `capacity-fold.mjs` or `capacity-answer.mjs` from `hub-device.mjs`.
- Forwarding to another host. The Hub API is loopback on big-chungus. On the Mac the verb answers `HUB_API_DOWN`, as registry writes do.
- A change to `GET /capacity`, its contract, the freeze, `membersAt` or `registryAt`.
- A new exit code or error code.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Defaults | `capacity` | `GET /capacity` (no query); text rendering of every target; exit 0 | — |
| Days | `capacity --pool phone --days 14`, clock 10:07:31.250Z | `from=<to−14d>&to=…T10:07:00.000Z&pool=phone` | — |
| Window | `capacity --from A --to B --resource s24` | `from=A&to=B&resource=s24` verbatim | — |
| Only to | `capacity --to <created_at>` | `to=<created_at>` alone | — |
| JSON | `capacity --json` | stdout is exactly the served body | — |
| Days + from | `--days 7 --from X` | nothing sent | exit 2 `hub-device: …` |
| Bad days | `--days 0`, `--days 1.5`, `--days x` | nothing sent | exit 2 |
| Extra word / flag | `capacity foo`, `capacity --why x` | nothing sent | exit 2 |
| Hub refusal | `--pool phone --resource s24` | stderr `HUB_USAGE capacity … (reason: bad-target)`; `--json` prints the problem | exit 2 (problem's) |
| API down | health probe refused | stderr `HUB_API_DOWN the Hub API is not answering; the capacity estimate is unavailable, holds still work` | exit 1 |
| Not an answer | 200 `{}` | stderr `HUB_API_ERROR …` | exit 1 |
| SM-5 | a phone registered at T (with ms); `--to T` after T | its target is absent and the answer equals the API's for `to=T` | — |

</intent-contract>

## Code Map

- `tools/device/hub-device.mjs` -- the CLI. Argument parsing and output only (AD-24).
  - `:128` `VALUE_FLAGS`: add `days`, `from`, `to`. `pool` and `resource` exist already.
  - `:155` `USAGE`: append the capacity form.
  - Header comment `:38-81`: add the verb.
  - `:202` `report()`: the API branch handles `HUB_API_DOWN` and `HUB_API_UNKNOWN`. Add `HUB_API_ERROR` to that `||` list. Today it only reaches `hubStatus`, which catches its own errors.
  - `:486` `hubStatus` is the template for a GET through `call` with `context.policy ?? loadPolicy().policy`, `fetchImpl` and `timeout`.
  - `:789` `REGISTRY_FLAGS` and `registryCommand` are the template for a verb's own flag list and extra-word refusal.
  - `:1040` `FLAG_OWNERS`: add `days`, `from` and `to` owned by `['capacity']`, and add `capacity` to `resource`'s owners. `pool` has no owner entry; keep it that way.
  - `:1111` `switch`: add `case 'capacity'`.
  - `main` already takes `now` (`:1073`) and passes it into `createContext`. Read the clock as `context.now`.
- `tools/hub-client.mjs:99` -- `call({method, path}, {policy, fetchImpl, timeout, down})`. A GET failure is `HUB_API_DOWN`, or `HUB_API_ERROR` for a non-problem answer. A problem throws `api: true` with `exit`, `reason` and `problem`.
- `tools/device/claims.mjs:56-108` -- `EXIT_CODES`: `HUB_API_DOWN` is 1 and `HUB_USAGE` is 2. `HUB_API_ERROR` is 1. No change.
- `tools/hub-api/routes.mjs:368` `capacityRoute` and `tools/hub-api/capacity-answer.mjs` -- the route the test's in-process fetch reaches through `handle()`. Read only.
- `tools/hub-api/capacity-fold.mjs:64` `registryAt` -- `created_at ≤ to` counts (AD-52, spine line 170). A created_at with milliseconds floors to a `to` before it, so `--to <created_at>` leaves the Resource out. Read only.
- `tools/device/registry-verbs.test.mjs:26-48` -- the harness to copy: a `fetchImpl` that routes into `handle()` over a temp lock dir, and `run(argv, extra)` through `main`.
- `tools/hub-api/contract.test.mjs:216-221` -- an AWAY `ctx.request` for the Mac, so the hermetic route never runs ssh.
- `docs/hub-api-contract.md:451-555` -- the `Capacity` field list the text rendering reads.
- `README.md:271-282` (Devices command block) and `:111` (the "inert until Epic 12 reads it" line, now stale) -- the docs.
- `tools/thresholds.test.mjs` -- scans `hub-device.mjs`. Do not name `warmup_h` or any `capacity`/`signals` policy key.

## Tasks & Acceptance

**Execution:**
- `tools/device/hub-device.mjs` -- add the flags, the `FLAG_OWNERS` entries, the `USAGE` and header text, `HUB_API_ERROR` in `report()`'s API branch, and an exported pure `capacityQuery(parsed, {now})` that returns the `/capacity` path (or throws `Usage`). Add `capacityCommand` (own flag list, extra-word refusal, `call` with the capacity `down` message, answer check, `--json` or `printCapacity`) and the `switch` case.
- `tools/device/capacity-cli.test.mjs` -- new and hermetic (`hermetic()`). Cover:
  - a fake `fetchImpl` that records the path and query for each flag form (matrix rows Defaults through Only to). It answers `/health` with the hub service and `/capacity` with a canned two-target answer, one `model` object and one `null` model.
  - the printed figures equal the canned answer's values under the documented rendering.
  - `--json` round-trips the body exactly.
  - every CLI refusal sends no request.
  - a hub problem (400 `bad-target`) prints its code and reason and exits 2, with the problem on stdout with `--json`.
  - API down (health rejects with `ECONNREFUSED`): exit 1 and the exact capacity message.
  - not-an-answer: exit 1.
  - end to end through `handle()`: register a phone via `registry add` at a clock with ms, advance the clock, then check that `capacity --json` includes its target, `capacity --json --to <created_at>` does not, and that the latter equals the route's own answer for `to=<created_at>`.
  - AD-17: `registry add` with the API down still prints the registry `HUB_API_DOWN` message and exits 1, and the usage line still starts with `usage: hub-device lease `.
- `README.md` -- add the `hub-device capacity` line to the Devices command block. Replace "inert until Epic 12 reads it" with a sentence saying `GET /capacity` and `hub-device capacity` read the `capacity` block (Story 12.5, 12.6).

**Acceptance Criteria:**
- Given any flag form, when `hub-device capacity` runs, then it sends exactly one `GET /capacity` with the matrix's query, prints the served answer, and exits 0.
- Given the Hub API is down, when `hub-device capacity` runs, then it exits 1 with `HUB_API_DOWN`, the registry writes' code.
- Given `node --test tools/device/*.test.mjs tools/thresholds.test.mjs tools/deploy-path.test.mjs`, when it runs, then every existing test passes unchanged.
- Given `mise run check`, when it runs, then it is green.

## Spec Change Log

## Review Triage Log

### 2026-11-29 — Review pass
- verdicts: 25 findings — high 0, medium 0, low 17, false 8, maybe-false 0
- findings:
  - `[low]` `[patch]` The README says the `capacity` block is read by `hub-device capacity`, but the CLI reads no `capacity.*` key — fixed: the line now says the hub reads it for `GET /capacity` (12.5), and `hub-device capacity` prints the answer (12.6).
  - `[low]` `[reject]` "Any other number as served" while non-integers are rounded, and `arrivals_per_week` goes through `asHours` — this is the spec's rendering rule (served value, `toFixed(2)` for non-integers), which is display rounding and not derivation. Renaming a helper is cosmetic.
  - `[low]` `[reject]` A range with one end served prints `1.0m--` — the estimator computes `lo` and `hi` together, so a one-ended range is not a shape it serves. A fix adds a branch for a case nobody meets.
  - `[low]` `[reject]` Text mode drops `synced_through`, and an empty `targets` list prints only the header — the spec chose a text view whose completeness signal is `partial` (now tested). `--json` carries `synced_through`. Every Registry has Pools and seeded Resources, so `targets` is never empty in practice.
  - `[false]` `[reject]` `HUB_API_UNKNOWN` is wrong for a read and untested — `call()` maps a failed GET to `HUB_API_DOWN` (`unclear()` in `tools/hub-client.mjs:109`). A GET never throws `HUB_API_UNKNOWN`.
  - `[low]` `[reject]` The format check is coarse, `contract` is not checked, and `--json` prints nothing on `HUB_API_ERROR` — `format` and `contract` stay 1 by the freeze (additive only). An empty stdout on a client-side error matches the registry verbs' `HUB_API_DOWN` path under `--json`.
  - `[low]` `[reject]` `--days` above `MAX_SAFE_INTEGER` says "at least 1" — the input is still refused with exit 2. Only the wording is imprecise, for a 16-digit day count nobody types.
  - `[false]` `[reject]` `CAPACITY_FLAGS` and `FLAG_OWNERS` can drift, and `--pool` has no owner — the two lists have different jobs. `FLAG_OWNERS` refuses a flag on other verbs; `CAPACITY_FLAGS` limits capacity's own flags, as `REGISTRY_FLAGS` does. The spec says `pool` keeps no owner entry, and the refusal tests cover both directions.
  - `[low]` `[reject]` A GET slower than the client's 30 s bound reads as `HUB_API_DOWN` — this is the shared client's existing semantics. NFR-7 bounds an unfiltered answer under 1 s, so a 30 s answer is itself a fault.
  - `[low]` `[reject]` A one-ended range is ambiguous (duplicate of the blind-layer finding) — same reason: not a served shape.
  - `[low]` `[reject]` An empty `targets` list prints only the header (duplicate) — same reason: never empty in practice.
  - `[low]` `[reject]` Text mode never shows `synced_through` (duplicate) — same reason: `partial` is the text signal, and `--json` carries the rest.
  - `[false]` `[reject]` A NaN clock gives a misleading `--days` message — the clock is `Date.now` in production. Only an injected test clock could be NaN.
  - `[low]` `[reject]` `capacity` fails on an unreadable `devices.json` or Registry through `loadFleet` — this is `main()`'s existing order for every verb (`registry list` and `status` included). A release ships `devices.json` committed, so it is never broken outside a dev tree.
  - `[low]` `[reject]` A later `format` gives an empty `--json` stdout — the contract stays at format 1 (freeze). A bump is a new contract, and a client should refuse it.
  - `[low]` `[reject]` The Design Notes example shows `ca2 1.00`, but the code prints `ca2 1` — the code follows the spec's rule (integers as served). The fix would edit this build's spec.
  - `[false]` `[reject]` The code reads `context.timing.now()`, not `context.now` — it is the same injected clock (`createContext`), so the behaviour is identical.
  - `[low]` `[patch]` Nothing tested the `  partial` header suffix (pre-verified gap) — fixed: a test serves `partial: true` and asserts the suffix, and asserts its absence on `partial: false`.
  - `[low]` `[patch]` Nothing tested the `unstable` model label (pre-verified gap) — fixed: a test serves `stable: false` with null figures and asserts `unstable`.
  - `[low]` `[reject]` The spec's `ca2 1.00` example disagrees with the test (duplicate) — the fix would edit this build's spec.
  - `[low]` `[patch]` Nothing refused `--to` on a non-capacity verb — fixed: `status --to x` is added to the refusal list.
  - `[false]` `[reject]` Intent audit: AD-17 is asserted only in part — the full suite (`mise run check`, 2359 tests) runs every existing command's tests unchanged and passed.
  - `[false]` `[reject]` Intent audit: the text rendering is a choice the intent does not specify — the AC asks only that the CLI print the answer and that the figures match. The rendering keeps every served figure, and `--json` is verbatim.
  - `[false]` `[reject]` Intent audit: no `awaiting-operator` handling — Story 12.6's ACs hold no human-only action. The live curl check and `hosts:install` are Story 12.7's.
  - `[false]` `[reject]` Intent audit: no live API check — the AC asks for a hermetic suite. The live check is 12.7's operator step.

## Design Notes

**Why `call` and not the relay.** The AC says "with the API down it exits with the CLI's existing Hub API-down code, as registry writes do". Registry writes use `call` on loopback, so capacity does too, and runs where the Hub API runs (big-chungus). 12.7's operator check runs there as well.

**Rendering, not computing.** Turning ms into minutes and a share into a percent is presentation (AD-50 allows a consumer to render). No figure is derived from two served values. The text example for one target:

```
CAPACITY 2026-11-15T10:07:00.000Z to 2026-11-29T10:07:00.000Z  checked 2026-11-29T10:07:31.250Z
pool phone  host linux  c=2  members s24,s26
  sample      arrivals 24  holds 24  flexible 24  pinned 0  censored 0  excluded hub_job=0 internal=0 smoke=0 admin=0 match=0
  method      btr  traces 15  scenarios 2  pinned share 0.0%  low data no
  measured    arrivals/week 12.00  hold mean 12.0m  wait mean 2.8m  wait p95 20.0m  utilisation 4.1%  abandoned 0.0%
  replay c    wait mean 1.0m-3.5m  wait p95 …  abandoned 0.0%-0.0%
  replay c+1  …
  one more device saves 0.50-1.20 h/week  fidelity 0.95
  model       erlang-c-allen-cunneen  offered 0.40 erlangs  stable  c_min 1  ca2 1.00  cs2 0.20  wq c 1.2m  wq c+1 0.3m
  flags       none
  starved 1  pending 1
  notes       <method.notes>
```

## Verification

**Commands:**
- `node --test tools/device/capacity-cli.test.mjs tools/device/registry-verbs.test.mjs tools/thresholds.test.mjs tools/deploy-path.test.mjs` -- expected: all pass
- `mise run check` -- expected: green

## Auto Run Result

Status: done

**Summary.** `hub-device capacity [--pool <name>|--resource <id>] [--days n | --from <iso> --to <iso>] [--json]` is a new, additive verb.
- **Request.** It builds the `/capacity` query (keys in the order `from`, `to`, `pool`, `resource`) and sends one `GET` through `tools/hub-client.mjs`'s `call`, the same client registry writes use.
- **Output.** `--json` prints the served body as one unchanged line. Otherwise it prints a fixed text rendering of the served figures and computes nothing.
- **`--days n`.** It sends `to` as the CLI clock floored to the minute, and `from` n days before it.
- **Who judges.** The hub judges every window, span and target. Its problems print with their code and reason and exit with the problem's own exit.
- **API down.** With the API down the verb exits 1 `HUB_API_DOWN` with a capacity message. The registry message is unchanged.
- **SM-5.** `--to <a Resource's created_at>` leaves that Resource out. The end-to-end test proves it through the Hub API's own `handle()`.

**Files changed**
- `tools/device/hub-device.mjs`: the `days`/`from`/`to` flags and their `FLAG_OWNERS` entries, the usage and header text, `HUB_API_ERROR` in `report()`'s API branch, the pure exported `capacityQuery`, `printCapacity`, `capacityCommand` and the `switch` case.
- `tools/device/capacity-cli.test.mjs`: new, hermetic, 10 tests. They cover the query per flag form, the exact text rendering (including `partial` and `unstable`), `--json` passthrough, CLI refusals that send nothing, a hub 400 problem, API down, an answer that is not a capacity answer, AD-17 registry and usage invariance, and the end-to-end SM-5 check through `handle()`.
- `README.md`: the Devices block gains the `hub-device capacity` line, and the stale "inert until Epic 12 reads it" note is replaced.

**Commits:** `f42be4a` (story), `c155105` (a range with neither end served prints one `-`), `005f8a2` (review patches), and this spec commit.

**Review findings** (25 in total: high 0, medium 0, low 17, false 8):
- **Patched (4, all low):**
  - README wording on who reads the `capacity` block.
  - A test for the `partial` header.
  - A test for the `unstable` model.
  - A `--to` refusal on a non-capacity verb.
- **Deferred:** none.
- **Rejected:** 21 (13 low, 8 false). Each reason is in the Review Triage Log above.

**Follow-up review recommended: false.** This first pass patched 0 high and 0 medium entries (4 low).

**Verification**
- `node --test tools/device/capacity-cli.test.mjs tools/device/registry-verbs.test.mjs tools/thresholds.test.mjs tools/deploy-path.test.mjs`: 41/41 passed after the patches.
- `node --test tools/device/*.test.mjs tools/registry/discover.test.mjs tools/ci/reservation-release.test.mjs`: 428/428 passed before the review patches.
- `mise run check` after the patches: exit 0, 2359/2359 tests passed. Actionlint is included.
- **Matrix audit:** every I/O row has a passing test.
  - Defaults, Days, Window, Only to: the query test.
  - JSON: the `--json` test.
  - Days + from, Bad days, Extra word / flag: the refusals test.
  - Hub refusal: the problem test.
  - API down: the down test.
  - Not an answer: the `HUB_API_ERROR` test.
  - SM-5: the end-to-end test.

**Residual risks**
- The verb asks the loopback Hub API, so it answers only on big-chungus. On the Mac it exits 1 `HUB_API_DOWN`, as registry writes do (Design Notes).
- `registryAt` counts a Resource whose `created_at` equals `to` (AD-52: `created_at ≤ to`). A `created_at` on an exact minute is therefore included at `--to <created_at>`. Real stamps carry milliseconds and floor below themselves, so in practice the Resource is left out.
- A slow hub (over the client's 30 s bound) reads as `HUB_API_DOWN`, which is the shared client's semantics.
- No operator action is owed by this story. The live check (`curl` plus `hub-device capacity --pool phone --days 14`) and `hosts:install` belong to Story 12.7.
