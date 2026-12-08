# Corrected source-preparation candidate verification

## Scope and independent status

Both independent reviews **REQUEST_CHANGES** on `fd2bd6d3c59252a208c8edbcfd39dae65acc32c5`; see [review-corrections.md](review-corrections.md) for reproduced defects and corrections. The checks below cover the repaired source/test tree, not the rejected revision. New independent acceptance of the new exact commit remains **pending**.

Source preparation only. `license_hold: true` and upstream pin/hashes are unchanged. No upstream scanner/helper execution, vendoring, installer, acceptance, hook installation, deploy workflow/policy change, app writes, Plane writes, publishing, upload, version or rollout.

## Node 24 targeted checks

`mise x node@24 -- node --test tools/compliance/*.test.mjs` ran on **v24.15.0** with actual exit **0**, **25 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**, duration **375.270177 ms**.

This includes the existing 15 original adapter tests and 10 new review regressions: deterministic pre-open/pinned-root/pinned-ancestor directory swaps including the held advisory entrypoint, initial symlink/multi-link refusal, captured Gradle SDK/billing and project layout, missing/excluded config, Podfile/Expo capture, platform-specific nonempty implementations, actual pinned dotted IDs through bwrap, malformed raw protocol before redaction, raw binary hash distinction, and chunk-safe UTF-8 decoding. Existing OS probes also passed without skips: empty HOME, absent credential/override variables, no host network, read-only source mounts, separate streams, real timeout and bounded output. These are original hub-owned fixture/sandbox proofs, **not upstream guard executions or an upstream-suite pass**.

Targeted log SHA-256: `ae82a8ce17e9020870b8228876b119bd6477039d73e402e64c1de682bcb385f9`.

## Heavy full hub check

`heavy mise run check` ran on **v24.15.0** with actual exit **0**; actionlint completed; **2175 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**, duration **152916.355723 ms**. All corrected sources/tests were unchanged during this gate. Only documentation/evidence edits followed.

The worker separately read `mobi22-repair-check.exit` as `0` and the log's complete test summary. A wrapper completion notification was not used as proof. No test failure or cancellation occurred in this worker's repaired-candidate full run. The parent's report of a prior independent emulator-fixture failure and successful reruns concerns the rejected candidate, not this gate.

Reproduce: `export TMPDIR="$SCRATCH"; heavy mise run check > "$SCRATCH/mobi22-repair-check.log" 2>&1; gate_exit=$?; printf '%s\n' "$gate_exit" > "$SCRATCH/mobi22-repair-check.exit"; exit "$gate_exit"`, where `SCRATCH` is private profile scratch.

Full log SHA-256: `3c0c7f914c0f8ba4d0cfaf920d2dbd09fa484dcad967b884a119a5bd1a5621c6`. Runtime logs remain outside the repository; this bounded document retains the evidence.

## Provenance and refreshed real baseline

`verify-upstream` again returned **verified** for all nine selected files at immutable revision `ad76746e6304a7f623ecd50dbf9da91117a7d6f7`; the guard/helper was not run. No dependency or Python source was added.

`baseline.mjs` was exercised against real registered sources through corrected descriptor-anchored capture. `baseline-2026-11-29.json` now retains ten **unknown/license_hold and uninspected** lanes, with contextual source revisions and matching mapping/policy/upstream manifest hashes. The baseline invariant probe verified all ten joins. Earshot/Shortwave build scripts are included; missing catalogs and excluded build properties remain explicit. Shortwave's previous positive candidate is superseded. Missing exports were not fabricated, generated or unpacked.

## Delivery boundary

The worker inspected owned source/test and documentation diffs, checked whitespace, and confined repository edits to `tools/compliance/` and `docs/compliance/`. No discovery, mise, policy or workflow change was necessary. The local repair commit is supplied to the parent for new exact-revision SPEC and quality/security review. No push/merge is authorized before that acceptance.

Full AC5 upstream behavioral verification and AC6 real scanner baseline remain unmet under the unchanged license hold. Green preparation tests do not complete MOBI-22, establish legal eligibility, prove store applicability or authorize a rollout.
