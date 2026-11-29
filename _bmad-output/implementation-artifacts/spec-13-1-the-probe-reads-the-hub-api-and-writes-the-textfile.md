---
title: 'The probe reads the Hub API and writes the textfile'
type: 'feature'
created: '2026-11-29'
status: 'done'
baseline_revision: '0a31fb9744b7aa1d53b56fa9d4a48e26b614160c'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-13-context.md'
  - '{project-root}/docs/hub-api-contract.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** Nothing watches the hub: v1b deferred observability, and AD-68 forbids a scrape listener, a hub timer, a service-written metrics file and an ssh to the Mac. Prometheus needs series it can alert on.

**Approach:** Add `tools/probe/health-probe.mjs`, a one-shot Node CLI that reads `/health` and `/status` through `hub-client.mjs`'s `call()`, turns the answers into a fixed set of gauges, and writes `mobile-deploy-hub.prom` atomically into a node-exporter textfile directory. Belsky level (`belsky-doctrine`): the story names the Mac; the probe serves **every spoke host** (each `HOST_KEYS` entry other than the serving host), so a second spoke host gets its series with no probe change.

## Boundaries & Constraints

**Always:**
- Read only the Hub API, through `call()` from `tools/hub-client.mjs` (it probes `/health`, then GETs `/status`). Inject `policy`, `fetchImpl`, `now`, `fs`, `log` and `dir` as seams; defaults are `loadPolicy().policy`, global `fetch`, `Date.now`, `node:fs`, stdout and `join(homedir(), '.local/state/node-exporter-textfile')`.
- CLI: `node tools/probe/health-probe.mjs [textfile-dir]`, at most one positional arg; more args, or any arg starting with `-`, is a usage error (stderr line, exit 2). Entry detection uses the realpath idiom at the end of `tools/hub-client.mjs` (the installed release is reached through a symlink).
- Write: `mkdirSync(dir, {recursive: true})`, write `<dir>/.mobile-deploy-hub.prom.tmp` (truncating any leftover tmp), `chmodSync(tmp, 0o644)` (umask must not narrow it; node-exporter reads as `nobody`), then `renameSync(tmp, <dir>/mobile-deploy-hub.prom)`. On a failed write or chmod or rename, unlink the tmp (ignore errors), log `HUB_PROBE_FAILED <code or message>` to stderr and exit 1.
- After a successful write, log exactly one stdout line `HUB_PROBE service=hub-api up=<0|1>`; exit 0, whether the API is up or down.
- Exposition text: for each metric family a `# HELP` and `# TYPE <name> gauge` line, then its samples; families in this order: `mobile_deploy_hub_service_up`, `mobile_deploy_hub_probe_timestamp_seconds`, `mobile_deploy_hub_peer_view_age_seconds`, `mobile_deploy_hub_peer_unreachable`, `mobile_deploy_hub_signals`. File ends with a newline. Omit a family's HELP/TYPE when it has no samples.
- `up` is 1 only when `call()` returns a 2xx `/status` body that is an object with `format === 1`; any thrown error or other body is `up 0`.
- `probe_timestamp_seconds` = `now / 1000`, always written.
- Serving host = the first key of `status.hosts`, else `'linux'`. Spoke hosts = `HOST_KEYS` minus the serving host, in `HOST_KEYS` order.
- Per spoke host `h`: no `stale[h]` key → `peer_view_age_seconds{host="h"} 0` and `peer_unreachable{host="h"} 0`. With a key: age = `(now - Date.parse(stale[h].since)) / 1000`, and no age sample when `since` is `null` or does not parse; unreachable = 1 when `stale[h].unreachable` is non-null, else 0.
- Signals: one sample for every host in `HOST_KEYS` × kind in `starving, pending, away, retire` order (zeros included). `starving` counts entries with `Date.parse(starving_at) <= now`, `away` uses `flag_at`, `retire` uses `suggest_at`; an unparseable time is not counted. `pending` counts every entry. An entry whose `host` is not in `HOST_KEYS` (null included) counts under the serving host. A missing or non-array list counts 0.
- Label values are only `hub-api`, `HOST_KEYS` members and the four kinds.

**Never:**
- No ssh, no `request()`/`forward()`, no listener, no timer (`setTimeout`/`setInterval`; `tools/clock.test.mjs` polices this), no Event Log write, no policy threshold key in the source (`tools/thresholds.test.mjs`).
- Never put `lease_id`, `holder`, `run`, `request`, `event_id`, `resource`, `lock` or any other entry value into a label.
- Hub API down: no peer and no signal samples (no fabricated zeros); only `up 0` and the timestamp.
- No Candybar manifest (Story 13.2), no release (13.3), no Prometheus rules (Epic 17), no Python.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Healthy, Mac fresh | `/status` with `hosts.linux`, `stale: {}` | up 1, ts, mac age 0, mac unreachable 0, 8 signal samples | exit 0, `up=1` |
| Mac stale | `stale.mac = {since: now-300s, unreachable: null}` | mac age 300, unreachable 0 | exit 0 |
| Mac marked, never pushed | `stale.mac = {since: null, unreachable: {since, reason:'timeout'}}` | no mac age sample, unreachable 1 | exit 0 |
| Signals mixed | starving at/after now, away due/not due, retire due, pending ×2 (one host null) | only due entries counted; pending all, null host → linux | exit 0 |
| Many distinct ids | 50 starving entries, each a distinct `lease_id`/holder/run/request | one `starving` sample per host, no id in the file | exit 0 |
| Hub API down | `/health` fetch rejects (ECONNREFUSED) | `up 0`, ts, no peer/signal families | exit 0, `up=0` |
| `/status` broken | `/health` OK, `/status` 500 non-problem | `up 0` as above | exit 0, `up=0` |
| Dir unwritable / rename fails | fs seam throws on rename | tmp unlinked, no `.prom` file changed | stderr `HUB_PROBE_FAILED`, exit 1 |
| Bad args | two positionals, or `--x` | nothing written | usage on stderr, exit 2 |

</intent-contract>

## Code Map

- `tools/hub-client.mjs:99` -- `call({path}, {policy, fetchImpl, timeout})`: probes `/health` (2 s) then GETs; throws `HUB_API_DOWN` / `HUB_API_ERROR`; reuse as the only transport. `HOST_KEYS` at :131 (`['linux','mac']`). Entry idiom at :405-410.
- `tools/ci/lib/policy.mjs` -- `loadPolicy().policy` (`policy.api.hub_api_port`, 8794).
- `tools/hub-api/routes.mjs:225-275` -- `statusDocument`: `{format:1, contract, hosts, registry, stale, signals, checked_at}`; `hosts` own first.
- `tools/hub-api/remotes.mjs:95-113` -- how `stale[host] = {since, unreachable}` is built (`since: null` for a marked host that never pushed).
- `tools/registry/signals.mjs:136-206` -- entry shapes: `starving[].{host, starving_at}`, `pending[].host` (may be null), `away[].{host, flag_at}`, `retire[].{host, suggest_at}`. Read-only; the probe never recomputes them.
- `docs/hub-api-contract.md:72-81,171-212` -- Health and Status field definitions.
- `tools/ci/test-fixtures.mjs:75` -- `hermetic()`: call first in the test file; it replaces global `fetch` with a thrower.
- `tools/clock.test.mjs`, `tools/thresholds.test.mjs` -- source scans the new file must pass.
- `README.md` "Hosts and checks" (~line 343) -- where operator-facing tools are described.

## Tasks & Acceptance

**Execution:**
- `tools/probe/health-probe.mjs` -- create: exported pure `metricsText({status, up, now})` (exposition text) and `async function main(argv, seams)` returning the exit code, plus `TEXTFILE_NAME`, `TMP_NAME`, `DEFAULT_DIR`; header comment cites AD-68/AD-26/AD-23 -- the probe.
- `tools/probe/health-probe.test.mjs` -- create, hermetic: fake `fetchImpl` serving `/health` (`{ok:true, service:'mobile-deploy-hub-api', contract:1}`) and `/status` fixtures; temp dir per test; an fs seam wrapping real `node:fs` that records call order; one test per I/O matrix row; assert tmp-then-rename order, tmp name `.mobile-deploy-hub.prom.tmp` (not ending `.prom`), final mode `0o644` under `process.umask(0o077)`, no tmp left, and each file's full text against hand-written expected text -- proves the contract.
- `README.md` -- add one paragraph under "Hosts and checks": what the probe reads, the file and series it writes, that it exits 0 when the API is down, and that Candybar scheduling lands in Story 13.2 -- operator docs.

**Acceptance Criteria:**
- Given a running Hub API, when `node tools/probe/health-probe.mjs <tmpdir>` runs, then `<tmpdir>/mobile-deploy-hub.prom` holds exactly the five families with bounded labels and stdout has `HUB_PROBE service=hub-api up=1`.
- Given the probe source, when the repo's source-scan tests run, then no timer, ssh, listener or threshold-key leak is reported.
- Given `mise run check`, when it runs, then it is green with the new suite included.

## Spec Change Log

## Review Triage Log

### 2026-11-29 — Review pass
- verdicts: 30 findings — high 0, medium 1, low 18, false 11, maybe-false 0
- findings:
  - `[low]` `[reject]` (blind) a dir the probe creates under umask 077 is 0700, so `nobody` cannot traverse it — the default dir already exists (0775) and Candybar runs with a normal umask; a real fix needs a created-or-not branch plus a chmod of a shared dir.
  - `[low]` `[reject]` (blind) fixed tmp name can race between overlapping runs; no fsync before rename — the tmp name is pinned by the story AC; `call()` bounds a run at ~32 s against a 2-minute schedule; an empty file after power loss is negligible for a metrics textfile and fsync adds an fd dance.
  - `[false]` `[reject]` (blind) serving host from `hosts` key order is fragile — the contract documents "its own first" and `statusDocument` builds `{[own]: view, ...remote.hosts}` (`tools/hub-api/routes.mjs:264`).
  - `[low]` `[reject]` (blind) null/unknown-host entries fold into the serving host and unparseable times are dropped silently — deliberate, documented in Design Notes; the producer never serves unparseable times.
  - `[low]` `[reject]` (blind) `up=0` log line carries no reason — the AC pins the exact line `HUB_PROBE service=hub-api up=<0|1>`.
  - `[false]` `[reject]` (blind) never-pushed Mac reads age 0 / negative age from skew — "0 with no `stale.<host>` key" is the AC's own rule; `stale.since` is the Hub API's receipt time on the same host's clock (`tools/hub-api/remotes.mjs:109`), so no cross-host skew.
  - `[false]` `[reject]` (blind) no request timeout — `call()` bounds `/health` at 2 s and the GET at 30 s via `AbortSignal.timeout` (`tools/hub-client.mjs:81,111`).
  - `[low]` `[reject]` (blind) stale-file alerting / scrape config / `absent()` guidance missing — alert rules are Epic 17 by the story's own text; `probe_timestamp_seconds` is the staleness hook.
  - `[low]` `[reject]` (blind) policy-load failure untested, `''` argument accepted, error line lacks the path — operator passes the dir explicitly; `loadPolicy` is the strict parser used everywhere; each fix adds a branch for a case nobody hits.
  - `[false]` `[reject]` (blind) tests exercise hub-client, and "due" wording is wrong for pending — reading through hub-client is the AC; HELP and README both say pending counts every open delivery.
  - `[low]` `[reject]` (edge) dir mode under tight umask — same as the blind dir-mode row.
  - `[low]` `[reject]` (edge) overlapping runs share the tmp — same as the blind race row.
  - `[false]` `[reject]` (edge) never-pushed spoke shows age 0 and reachable — the AC mandates 0 with no stale key.
  - `[false]` `[reject]` (edge) negative age from clock skew — same-host clock (see above).
  - `[false]` `[reject]` (edge) stale key with null `since` drops the age series — the AC mandates "no sample when `since` is `null`".
  - `[low]` `[reject]` (edge) bare catch reports a probe bug as `up 0` — `call()` converts every transport failure to a coded error; a persistent `up 0` triggers the Hub API down alert and investigation; a discriminating rethrow adds a branch and an unhandled-rejection path.
  - `[low]` `[reject]` (edge) policy failure leaves the old file with `up 1` — the probe-timestamp-older-than-10-min alert (Epic 17) exists for exactly this.
  - `[low]` `[reject]` (edge) no fsync — same as the blind fsync row.
  - `[low]` `[reject]` (edge) empty or dash-leading dir argument — operator-only input; no realistic path starts with `-`.
  - `[false]` `[reject]` (edge) null entries in a signals list inflate pending — `signals()` maps every pending fold entry through `pendingEntry` into an object (`tools/registry/signals.mjs:104`); the producer never serves a null entry.
  - `[low]` `[reject]` (edge) `main()` rejection (stdout EPIPE) is unhandled — stdout is Candybar's capture pipe; not met in practice, fix adds a handler path.
  - `[false]` `[reject]` (edge) a stalled `/status` makes runs overlap — bounded at ~32 s against a 120 s schedule.
  - `[low]` `[reject]` (edge, claim) an unknown first `hosts` key falls back to linux, not literally "the first key" — consistent with the spec's own rule that label values are only `HOST_KEYS` members; the service only emits host keys.
  - `[false]` `[reject]` (edge, claim) zeros mean "no information" as often as "current" — the AC defines the value as 0 with no stale key.
  - `[medium]` `[patch]` (verification-gap) probe only tested against hand-written `/status` literals, so a producer rename would read as healthy zeros — added a test building `signals` with the real `signals()` and policy thresholds, asserting non-zero counts in the full `.prom` text (commit 8a9c65a).
  - `[low]` `[reject]` (verification-gap) serving-host order unguarded by a test — the contract states the order; the doc is held to the code by `contract.test.mjs`.
  - `[low]` `[reject]` (verification-gap) a null-host pending entry may misattribute a Mac delivery to linux — the pending fold reads only the serving host's own Event Log, so the serving host is the right attribution.
  - `[low]` `[reject]` (intent) the `dir` seam goes beyond "passed as an argument" — test seam only; the argument still wins.
  - `[low]` `[reject]` (intent) the stdout log line is asserted at the `log` seam, not a real stdout — the default `log` is one `process.stdout.write`; the spawned-CLI test covers the entry path.
  - `[false]` `[reject]` (intent) status handling wider than the AC / no live-surface test — the AC requires hermetic tests; treating a non-format-1 body as down is within the spec.

## Design Notes

Exposition example (healthy, Mac stale 300 s, one due starving waiter on linux):

```
# HELP mobile_deploy_hub_service_up 1 when the Hub API answered /health and /status.
# TYPE mobile_deploy_hub_service_up gauge
mobile_deploy_hub_service_up{service="hub-api"} 1
...
mobile_deploy_hub_peer_view_age_seconds{host="mac"} 300
mobile_deploy_hub_signals{host="linux",kind="starving"} 1
mobile_deploy_hub_signals{host="linux",kind="pending"} 0
```

Unknown-host entries fold into the serving host (the pending fold reads the serving host's own Event Log, and a null host only means its host key could not be read) so totals stay honest while labels stay bounded.

## Verification

**Commands:**
- `node --test tools/probe/health-probe.test.mjs` -- expected: all pass
- `node --test tools/clock.test.mjs tools/thresholds.test.mjs tools/deploy-path.test.mjs` -- expected: all pass
- `mise run check` -- expected: green

## Auto Run Result

Status: done

**Summary:** Added `tools/probe/health-probe.mjs`, a one-shot Node CLI that reads `/health` and `/status` through `hub-client.mjs`'s `call()` (no ssh, no listener, no timer) and atomically writes `mobile-deploy-hub.prom` (`.mobile-deploy-hub.prom.tmp`, chmod 0644, rename) into a node-exporter textfile dir (argument, default `~/.local/state/node-exporter-textfile`). It writes exactly the five gauge families: `service_up{service="hub-api"}`, `probe_timestamp_seconds`, `peer_view_age_seconds{host}` and `peer_unreachable{host}` for every spoke host (Belsky level: every `HOST_KEYS` host other than the serving one, so a second spoke needs no probe change), and `signals{host,kind}` counting due starving/away/retire entries plus every pending entry. Labels are host keys and four kind words only. Hub API down → `up 0` + timestamp, exit 0; write failure → `HUB_PROBE_FAILED`, exit 1; bad args → exit 2. Logs `HUB_PROBE service=hub-api up=<0|1>`.

**Files changed:**
- `tools/probe/health-probe.mjs` — the probe (pure `metricsText`, `main` with seams, CLI entry via realpath).
- `tools/probe/health-probe.test.mjs` — 26 hermetic tests: every I/O matrix row, tmp-then-rename order, 0644 under umask 077, full-text expected exposition, a 50-distinct-id label-bound fixture, a symlinked CLI run, and one test fed by the real `signals()` producer.
- `README.md` — one paragraph under "Hosts and checks" describing the probe.
- `_bmad-output/implementation-artifacts/epic-13-context.md` — compiled epic context (planning).

**Review findings:** 30 findings (high 0, medium 1, low 18, false 11). Patches applied: 1 (medium — added a test that builds `/status.signals` with the real `signals()` so a producer field rename can no longer read as healthy zeros; commit 8a9c65a). Deferred: none. Rejected: 29, each with its reason in the Review Triage Log (low items not met in practice or pinned by the AC — dir mode under tight umask, fixed tmp name, fsync, reason-less log line, null-host attribution, argument edge cases; false items refuted by the AC's own rules, `call()`'s timeouts, same-host clock and the contract's host order).

**Follow-up review recommended:** false — first pass patched one medium and no high.

**Verification:** `node --test tools/probe/health-probe.test.mjs` 26/26 pass; `node --test tools/clock.test.mjs tools/thresholds.test.mjs tools/deploy-path.test.mjs` all pass (47 total with the probe suite after the patch); `mise run check` green before the test-only patch (2458/2458 pass, Node 24). The implementer's earlier full run saw 5 failures in unrelated timing/port-sensitive suites under load; they passed on re-run, and my own full run was clean.

**Residual risks:** The probe is not scheduled until Story 13.2 (Candybar manifest) and not live until the 13.3 release; nothing alerts until Epic 17. A probe-created textfile dir under a tight umask would be 0700 (the real default dir already exists at 0775). No operator action is owed for this story.
