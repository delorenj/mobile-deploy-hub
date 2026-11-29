# TOLT-76 shared-safety source checkpoint

## Decision: landing blocked by the unchanged full gate

This is a bounded source checkpoint, **not completion of TOLT-76**, not a hub
release, and not policy activation. Preserve the merged candidate branch;
do not land it while the required full check is red. No waiver was granted.

- Reviewed source: `65585a192b664e5100d152ac06f1be568954d07e`.
- Independent review: `sa-0-75230535` (session
  `c1c5380b-2147-5810-93bb-01388ba23237`), APPROVED for this bounded source
  checkpoint, contingent on the normal full-suite landing gate. Reported
  evidence: 55 focused checks and 38 adversarial cases green; no blockers.
- Original base: `a4ec0e2e103acfcb7db9782961a85936b3bc0bf4`.
- Current main integrated using `git pull --no-rebase origin main`:
  `0e4fb169e275167f1b2b4b0f80870c4cb056179f`.
- Tested merge: `ff16c5d0802a684d0c186e2c60ab276f948fab38`; clean automatic
  merge, no conflicts or manual source edits. Main's changes to
  `tools/release.mjs` were retained.
- Branch: `tolt-76-shared-safety-20261129`.

## Exact owned source scope

```text
tools/ci/commands/announce.mjs
tools/ci/commands/gate.mjs
tools/ci/commands/ios.mjs
tools/ci/completion.test.mjs
tools/ci/store.test.mjs
tools/ci/testflight.test.mjs
tools/ci/release-completion.test.mjs
tools/ci/lib/completion.mjs
tools/ci/lib/policy.mjs
tools/release.mjs
```

The checkpoint independently derives required completion targets, refuses
required-target narrowing, validates supplied Store identity before upload or
assignment, and binds strict release completion proof to the dispatched run.
It does not enable completion policy or require optional hooks from unready
callers. Integration added no feature code beyond the reviewed checkpoint.

## Actual integrated full-gate receipt

Run once, serially, without parallel review/load launched by this worker:

```text
command: heavy mise run check
started: 2026-11-29T12:12:01.751006+00:00
finished: 2026-11-29T12:14:35.828963+00:00
exit: 1
tests: 2527; passed: 2526; failed: 1; cancelled: 0; skipped: 0
failure: tools/hub-api/capacity-fold-timing.test.mjs:96:1
assertion at :104:12: cold 30,000-request answer took 1065 ms; required <1000 ms
```

The failure is outside the owned paths, but the result is **red**, not an
acceptance pass. No unrelated test was edited or rerun to bypass this gate.

Evidence directory (active `tolt-pm` profile scratch):
`/home/delorenj/.hermes/profiles/tolt-pm/cache/scratch/tolt76-shared-safety-20261129/`

- Full output: `integrated-full-check.log`, SHA-256
  `dc2b6b90924937246f67a9039a7508254e9dee12c3a06c7c1ca2e05044dc377a`.
- Machine receipt: `integrated-full-gate-receipt.json`; includes exact tested
  source Git blob IDs, full command, timestamps, exit and prior-log hashes.
- Worktree was clean after the gate; all ten tested blobs remained unchanged.
  This evidence document is the only subsequent commit change; it does not
  change tested source bytes.

## Prior failures are not waivers

Preserved files in the same evidence directory:

| Probe | Actual result | Evidence |
|---|---|---|
| Earlier candidate attempt | Exit 124, 600 s tool timeout; incomplete, not a suite result | `full-check.log`, `full-check.exit` |
| Reviewed candidate full rerun | Exit 1; 2502/2504 pass; two capacity timing failures (2129 ms vs <1000 ms, 301 ms vs <200 ms) | `full-check-rerun.log`, `full-check-rerun.exit` |
| Isolated candidate timing rerun | Exit 0; 2/2 pass; not a replacement full gate | `timing-candidate.log`, `timing-candidate.exit` |
| Base full probe at `a4ec0e2` | Exit 1; 2492/2496 pass; emulator teardown, fake ADB bind collision, emulator lease GET/extend/release and CLI/POST parity failures | `base-full-check.log`, `base-full-check.exit` |

Earlier summary: `full-gate-verification.json`. The disjoint baseline failures
and isolated timing pass do not establish a green candidate or authorize landing.

## Remaining acceptance gaps and ownership

1. **Source landing:** an unchanged full gate must pass after current-main
   integration. This run failed; main was not merged, pulled or pushed by this
   worker, and the owned worktree/branch are retained. A later observation found
   concurrent primary modifications in `mise.toml` and
   `tools/hub-api/capacity-fold-timing.test.mjs`; neither was touched or absorbed.
2. **Activation:** all four Store manifests still lack preflight/state hooks
   according to the supplied handoff; this run did not re-probe callers.
   MOBI-52 owns activation. This checkpoint supplies no live readiness proof.
3. **Store seam:** Tower/Navi's non-upload Store IPA seam remains unproven;
   no native build, upload, assignment, install or app write occurred here.
4. **Recovery and rollout:** MOBI-11 owns recovery; TOLT-128 owns rollout.
   These are separate from this source checkpoint and remain unverified here.
5. **Full TOLT-76:** remains incomplete. No Plane or other-repo writes, hub
   release, tag movement, policy activation, app version bump, upload, install,
   host installation or release-owner action was performed. Historical
   `ef61df7` lane and the old `c861f906` remote were not changed.
