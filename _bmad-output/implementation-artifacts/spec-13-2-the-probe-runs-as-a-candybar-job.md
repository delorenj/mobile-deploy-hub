---
title: 'The probe runs as a Candybar job'
type: 'feature'
created: '2026-11-29'
status: 'done'
baseline_revision: '9933a3b2e45bec2f18b65453f705408de4812ca9'
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-13-context.md'
warnings: ['oversized']
deferred:
  - summary: >-
      The proven terminal invocation of mobile-deploy-hub-health (one run whose textfile write is verified) has not happened; the job is registered paused.
    evidence: |-
      The installed tree (~/.local/share/mobile-deploy-hub/current -> releases/v1.2.65) predates tools/probe/, so any run now fails with module-not-found. Story 13.3's AC owns "the Candybar job is registered, read back through the API, and proven by one run whose textfile is present and current" after the release and hosts:install; at that point run `candybar resume mobile-deploy-hub-health`, then `candybar run mobile-deploy-hub-health --wait` and check ~/.local/state/node-exporter-textfile/mobile-deploy-hub.prom.
    location: >-
      .candybars/mobile-deploy-hub-health.candybar.toml
    severity: medium
  - summary: >-
      The AGENTS.md recurring-work pitfall bullet now carries the health job's operational detail and may drift from the desk README.
    evidence: |-
      AGENTS.md:35 restates "runs the installed release and is resumed only after a release containing the probe is installed", which the desk README owns; trimming it to a pointer edits an agent-context file, so it is deferred rather than patched.
    location: >-
      AGENTS.md:35
    severity: low
---

<intent-contract>

## Intent

**Problem:** The health probe (`tools/probe/health-probe.mjs`, Story 13.1) exists but nothing fires it, and AD-19/AD-68 allow only one clock: Candybar. The job must run the installed release, never a checkout, so a probe change reaches production only with a hub release.

**Approach:** Add the project candybar `.candybars/mobile-deploy-hub-health.candybar.toml` (exec, every 2 minutes, created paused) plus its desk `.candybars/mobile-deploy-hub-health/README.md`, register it disabled and read it back through the Candybar API. Belsky level (`belsky-doctrine`): the story names one manifest; a conformance test holds **every** hub candybar manifest to the shared shape (Node 24 argv, a `timeout_s`, created paused, a desk with a README), so the next hub job inherits the rules.

## Boundaries & Constraints

**Always:**
- Manifest keys exactly: `[candybar]` `description`, `tags = ["mobile-deploy-hub", "linux"]`, `schedule = "*/2 * * * *"`, `timezone = "America/New_York"`, `enabled = false`; `[candybar.runner]` `kind = "exec"`, `argv = ["/home/delorenj/.local/share/mise/installs/node/24/bin/node", "/home/delorenj/.local/share/mobile-deploy-hub/current/tools/probe/health-probe.mjs", "/home/delorenj/.local/state/node-exporter-textfile"]`, `workdir = "/home/delorenj/.local/share/mobile-deploy-hub/current"`, `timeout_s = 90`. All paths absolute, so registering from any checkout or worktree yields the same row (relative paths resolve against the registering repo root).
- `timeout_s` 90 is above `call()`'s worst case (~32 s) and below the 120 s period.
- Desk README states: what it fires and why the installed tree (`hosts:install` maintains `current`), that it is created paused and is resumed only after a release that contains the probe is installed, the `candybar history` reading (success = `HUB_PROBE … up=<0|1>`, fail = `HUB_PROBE_FAILED`/exit 1 or missing probe), how to prove a run (`candybar run mobile-deploy-hub-health --wait` is side-effect-free; then the textfile's mtime/`probe_timestamp_seconds`), and rollback (pause first, then the release tag's `Roll back:` line).
- Conformance test over every `.candybars/*.candybar.toml`: 5-field `schedule`, `kind = "exec"`, `argv[0]` is the mise node/24 path, positive integer `timeout_s`, `enabled = false`, a sibling desk dir `<stem>/README.md`. Plus health-specific: argv[1] and `workdir` under `/home/delorenj/.local/share/mobile-deploy-hub/current/`, no relative path, schedule `*/2 * * * *`, and argv[1] names a file that exists in the repo at `tools/probe/health-probe.mjs`.
- Live: `candybar register -n mobile-deploy-hub-health` (disabled), `candybar show mobile-deploy-hub-health` read-back, `candybar doctor --repo <hub> --live --json` with no finding on this manifest. Record outputs in the Auto Run Result.

**Never:**
- No `.timer`, cron, launchd `StartInterval`, `setInterval`; no Python; no `candybar resume` before the installed release contains the probe (it would fail every 2 minutes); no `--prune`; never write `project:` tags; no release (13.3), no Prometheus rules (Epic 17).
- Never point argv at a working checkout or worktree.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Manifest lands | repo with both hub manifests | conformance test passes for both | — |
| Relative argv | a manifest with `argv[1] = "tools/probe/…"` | health test fails | names the field |
| Missing desk | a manifest with no `<stem>/README.md` | conformance test fails | names the manifest |
| Not paused | `enabled = true` in a manifest | conformance test fails | names the manifest |
| Installed tree predates the probe | `current` → v1.2.65 | job stays paused; proof owed to the 13.3 release run | documented in desk README |

</intent-contract>

## Code Map

- `.candybars/mobile-deploy-hub-ios-catchup.candybar.toml` -- the sibling manifest; template for keys and comments.
- `.candybars/mobile-deploy-hub-ios-catchup/README.md` -- desk README template (fire table, hand checks, register, rollback).
- `tools/catchup/ios-kick.test.mjs:55-62` -- existing regex-style manifest test (hubRoot idiom at :11); the new conformance test follows it.
- `tools/catchup/units/mobile-deploy-hub-catchup.service` -- proof the installed tree is `~/.local/share/mobile-deploy-hub/current/` and node is `~/.local/share/mise/installs/node/24/bin/node`.
- `tools/probe/health-probe.mjs:23,101` -- `DEFAULT_DIR` and the positional textfile-dir argument; `loadPolicy()` reads the policy file next to the module, so the installed tree uses its own release's policy.
- `tools/thresholds.test.mjs:29` -- scans `.candybars/`; the new files must not mention a threshold key.
- `README.md:380` -- probe paragraph ending "Candybar scheduling of the probe lands in Story 13.2" — update.
- `AGENTS.md:35` -- names recurring hub work; add the health job.
- Candybar README "Project candybars" (`~/code/33GOD/candybar/README.md:99-160`) -- relative paths resolve against the registering repo root; exec without `workdir` starts there; `enabled` is creation-time only.

## Tasks & Acceptance

**Execution:**
- `.candybars/mobile-deploy-hub-health.candybar.toml` -- create with the exact keys above and a header comment (AD-19/AD-68, desk pointer, why paused) -- the job.
- `.candybars/mobile-deploy-hub-health/README.md` -- create the desk README per Always -- operator doc.
- `tools/candybars.test.mjs` -- create: hermetic (reads repo files only) conformance test per Always, with synthetic-sample tests proving each detector fails on a bad manifest -- Belsky level.
- `README.md` -- replace the "lands in Story 13.2" sentence with the job's name, schedule, installed-tree argv and paused-until-release note -- docs.
- `AGENTS.md` -- extend the recurring-work pitfall to name `.candybars/mobile-deploy-hub-health/` -- docs.

**Acceptance Criteria:**
- Given the repo, when `node --test tools/candybars.test.mjs tools/catchup/ios-kick.test.mjs tools/thresholds.test.mjs tools/clock.test.mjs` runs, then all pass.
- Given the manifest, when `candybar register -n mobile-deploy-hub-health` then `candybar show mobile-deploy-hub-health` run, then the API returns the row with schedule `*/2 * * * *`, the absolute argv, `enabled: false`.
- Given `candybar doctor --repo <hub> --live --json`, when it runs, then it reports no finding naming `mobile-deploy-hub-health`.
- Given `mise run check`, when it runs, then it is green.

## Spec Change Log

## Review Triage Log

### 2026-11-29 — Review pass
- verdicts: 19 findings — high 0, medium 2, low 10, false 7, maybe-false 0
- findings:
  - `[low]` `[patch]` (blind) `parseManifest` misparses a trailing inline comment and the parse test hides it — quoted values take only the quoted content, unquoted values strip `\s+#.*`, argv accepts a trailing comment; the test now asserts `enabled === false`, argv and `timeout_s` with comments (commit 7807412).
  - `[medium]` `[patch]` (blind) the test does not pin argv[2] / argv length (timezone, tags, description unpinned too) — grouped with the verification-gap argv[2] row: argv length 3 and argv[2] pinned (7807412). Timezone/tags/description stay unpinned: a wrong value there is cosmetic for a `*/2` job and Candybar's loader validates the keys.
  - `[false]` `[reject]` (blind) spec AC vs Verification mismatch and live outputs not recorded — the fix edits this build's spec; the live register/show/doctor outputs are recorded in the Auto Run Result below.
  - `[low]` `[patch]` (blind) desk README calls the run "side-effect-free" while it rewrites the textfile — reworded to "no effect beyond rewriting the probe's own textfile" (7807412).
  - `[low]` `[patch]` (blind) `workdir` check is prefix-lenient — now exact `…/current` with a synthetic `current/tools` failure (7807412).
  - `[low]` `[patch]` (blind) the `timeout_s < 120` bound is not a detector proven on samples — moved into `healthProblems` with a `timeout_s: 120` bad sample (7807412).
  - `[low]` `[defer]` (blind) AGENTS.md bullet grew into a run-on that restates the desk README — fix edits an agent-context file; deferred.
  - `[low]` `[patch]` (blind) README's shared-shape list omits the 5-field schedule — added (7807412).
  - `[low]` `[patch]` (edge) inline comments misparse — same root cause as the first blind row; fixed there.
  - `[low]` `[patch]` (edge) `..` in argv[1]/workdir escapes the installed tree — exact-equality checks remove it; a `current/../x/...` sample now fails (7807412).
  - `[false]` `[reject]` (edge) non-array argv crashes `healthProblems` — `parseManifest` only ever yields an array or null, and `?? []` covers null.
  - `[low]` `[reject]` (edge) runner keys under `[candybar]` instead of `[candybar.runner]` pass — Candybar's loader rejects unknown keys at register/doctor time, so it fails loudly there; section tracking adds parser complexity for a case nobody writes.
  - `[medium]` `[patch]` (verification-gap) argv[2] textfile dir unpinned, a typo ships green and the probe writes to a dir node-exporter never reads — pinned to the literal `/home/delorenj/.local/state/node-exporter-textfile` (not `DEFAULT_DIR`, which depends on HOME) with a wrong-dir sample (7807412).
  - `[low]` `[patch]` (verification-gap, other) inline comments misparse — same root cause as the first blind row.
  - `[medium]` `[defer]` (intent) the proven terminal invocation is absent — the installed tree (v1.2.65) has no probe; Story 13.3's AC owns the proven run after the release; recorded in `deferred`.
  - `[false]` `[reject]` (intent) register/read-back/doctor asserted, not demonstrated — done live: `candybar register -n mobile-deploy-hub-health` created id `01a226f6-8aa7-7986-927d-5188fb49db25`, `candybar show` read it back paused with the exact argv/workdir/timeout, doctor repo check pass with 0 findings.
  - `[false]` `[reject]` (intent) status should be awaiting-operator — no step is human-only: release, `hosts:install` and resume are agent-doable and belong to Story 13.3.
  - `[low]` `[patch]` (intent) flat parser false-flags inline comments — same root cause as the first blind row.
  - `[false]` `[reject]` (intent) the shared-shape check retroactively binds the iPad catch-up manifest — that is the intended Belsky one-level-up rule, and the catch-up manifest already satisfies it.

## Design Notes

The terminal-invocation proof cannot run in this story: the installed `current` (v1.2.65) predates the probe, and the Story 13.3 release AC already owns "registered, read back, and proven by one run whose textfile is present and current". This story lands everything up to that run and leaves the job paused, so no failing fires accrue.

## Verification

**Commands:**
- `node --test tools/candybars.test.mjs` -- expected: all pass
- `candybar register --dry-run -n mobile-deploy-hub-health` -- expected: one create, disabled
- `mise run check` -- expected: green

## Auto Run Result

Status: done

**Summary:** The health probe now has its clock. The project candybar `mobile-deploy-hub-health` (`.candybars/mobile-deploy-hub-health.candybar.toml`) is an exec job, `*/2 * * * *` America/New_York, created paused. Its argv is the mise `node/24` binary plus `~/.local/share/mobile-deploy-hub/current/tools/probe/health-probe.mjs` and the node-exporter textfile dir, with `workdir` `current` and `timeout_s` 90. Every path is absolute, so it runs the installed release (never a checkout) and registers the same row from any checkout or worktree. A desk README documents it. Belsky level (`belsky-doctrine`): `tools/candybars.test.mjs` holds every hub candybar manifest to the shared shape: a 5-field schedule, exec, mise Node 24 `argv[0]`, a positive `timeout_s`, created paused and a desk README. The next hub job inherits those rules, and the iPad catch-up already passes them.

**Files changed:**
- `.candybars/mobile-deploy-hub-health.candybar.toml`: the job manifest.
- `.candybars/mobile-deploy-hub-health/README.md`: the desk, covering why the installed tree, created paused, the `candybar history` reading, proving a run and rollback.
- `tools/candybars.test.mjs`: the hermetic conformance test, with health-specific exact pins and synthetic bad samples for every detector.
- `README.md`: the probe paragraph now names the job, its schedule, argv and the paused-until-release rule.
- `AGENTS.md`: the recurring-work pitfall names the health desk.

**Live (agent-run, 2026-11-29):**
- **Register:** `candybar register -n mobile-deploy-hub-health` created id `01a226f6-8aa7-7986-927d-5188fb49db25` with tags `mobile-deploy-hub, linux, project:mobile-deploy-hub`.
- **Read-back:** `candybar show` returns state `paused`, schedule `*/2 * * * *` (America/New_York) and the runner `{"argv": [node/24, …/current/tools/probe/health-probe.mjs, …/node-exporter-textfile], "kind": "exec", "workdir": "…/current", "timeout_s": 90}`. A later `register --dry-run` reports `unchanged`.
- **Doctor:** `uv run candybar doctor --repo <hub worktree> --live --json` gives the repo check `pass` with 0 findings and no mention of `mobile-deploy-hub-health`. The machine check is `unknown` with 0 findings (exit 2 reflects that unknown, not a policy finding).
- **No native clock:** no `.timer`, cron or launchd interval was created.

**Review findings:** 19 (high 0, medium 2, low 10, false 7).
- **Patched (commit 7807412):** one medium entry (argv[2] pinned, grouped with the blind argv-length row), plus low entries: the inline-comment parser (4 rows, one root cause), exact `argv[1]`/`workdir` (blind prefix row and edge `..` row), `timeout_s` bound as a detector, the README wording and the README shape list.
- **Deferred (2):** the proven terminal run (medium, owned by Story 13.3) and the AGENTS.md run-on (low, agent-context file).
- **Rejected (8):** see the Review Triage Log. Four are false: the spec-edit row, non-array argv, register/show "not demonstrated" (it was done), and the awaiting-operator reading. The low row on runner keys in the wrong section was rejected because Candybar's loader rejects it. The false row on retroactively binding the catch-up is the intended Belsky rule.

**Follow-up review recommended:** false. The first pass patched one medium entry and no high.

**Verification:**
- `node --test tools/candybars.test.mjs tools/catchup/ios-kick.test.mjs tools/thresholds.test.mjs tools/clock.test.mjs`: 25/25 pass.
- `mise run check` (after the patch): 2465/2465 pass, exit 0.
- `candybar register --dry-run -n mobile-deploy-hub-health`: unchanged (already created, disabled).

**Residual risks:**
- The job stays paused and has never fired. The installed `current` (v1.2.65) has no `tools/probe/`, so the first proven run (`candybar resume`, then `candybar run mobile-deploy-hub-health --wait` and a check of the textfile) belongs to the Story 13.3 release after `hosts:install`.
- Paths are pinned to `/home/delorenj`, the same as the sibling manifest and the catch-up unit.
- `mobile-deploy-hub-ios-catchup` shows `drift:runner` when listed from a worktree, because its relative argv resolves against the registering root. It is pre-existing and was left untouched.
- No operator action is owed: nothing in this story is human-only.
