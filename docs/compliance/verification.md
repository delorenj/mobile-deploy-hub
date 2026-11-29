# Candidate verification

## Scope

Source preparation only. No upstream scanner/helper execution, vendoring, installer, license acceptance, hook installation, deploy workflow/policy change, app writes, Plane writes, publishing, upload, version or rollout.

## Adapter checks

`mise x node@24 -- node --test tools/compliance/adapter.test.mjs` ran on Node **v24.15.0** with actual exit **0**, **15 pass, 0 fail, 0 cancelled, 0 skipped**, duration **312.668267 ms**.

The 15 original hub-owned tests cover policy enumeration and all ten nonblocking lane receipts; web/Godot/Tauri/Expo false native coverage; pruned builds, missing iOS and omitted `.mm`; unreadable/oversized/symlink/excluded inputs; native critical and advisory protocol findings; missing/fail/stale unrelated readiness remaining unknown; malformed/duplicate/inconsistent/failed output; missing/changed upstream helpers and hashes; override sanitation and source-level license hold; stdout/stderr routing; no hook/mise/action trigger; real OS isolation; unavailable dependencies; timeout and output limit.

The bwrap tests used a separately successful minimal availability probe and then real original fixture processes. They verified an empty HOME, absent GH/AWS/runtime overrides, no host credential paths, no host-network connection to a listening loopback server, blocked snapshot writes, unchanged host source hash, separate stream routing, actual kill on timeout and bounded output. They **did not skip** on this host. These are adapter/sandbox proofs, **not** upstream guard executions or an upstream test-suite pass.

## Hub check

Final source/test tree: `heavy mise run check` ran on Node **v24.15.0** with actual exit **0**, actionlint completed, **2165 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**, duration **152849.406601 ms**. The complete log includes all 15 adapter regressions and the real OS probes. The actual exit file was read as `0`, then the log's summary counts were read independently; no wrapper notification was used as gate proof.

Reproducible wrapper (replace `SCRATCH` with a private scratch path): `export TMPDIR="$SCRATCH"; heavy mise run check > "$SCRATCH/mobi22-exact-check.log" 2>&1; gate_exit=$?; printf '%s\n' "$gate_exit" > "$SCRATCH/mobi22-exact-check.exit"; exit "$gate_exit"`. Runtime logs remain outside the repository; only this bounded verification document is retained. Final documentation additions do not change the tested source tree. The full log's SHA-256 is `da9b644eba741eabf6c32f007faef942a85cef404455d5490b1595060be8b56a`.

## Provenance and baseline

`verify-upstream` returned `status: verified` for all nine selected files against immutable Git blob hashes at `ad76746e6304a7f623ecd50dbf9da91117a7d6f7`. No new dependency or Python source was added to the hub.

`baseline.mjs` was actually exercised against the registered real app/source roots, with Node 24 and the verified scratch upstream checkout. Ten receipts are retained in `baseline-2026-11-29.json`, all **unknown/license_hold**, nine uninspected and one native candidate (Shortwave). The scanner and readiness/store applicability remain uninspected/unknown. Missing exports were not fabricated or generated.

## Review and integration handoff

The worker inspected its entire owned code diff, checked whitespace, and confined changes to `tools/compliance/` and `docs/compliance/`; no test-discovery or mise edit was necessary. Independent SPEC plus quality/security review must refer to the exact local candidate SHA supplied with this handoff. These reviews are **pending**, not claimed passed. Do not land, push, release, deploy, distribute upstream, or lift the license hold from this verification document.
