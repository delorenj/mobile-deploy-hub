# First hub-only baseline: source inventory, scanner held

Captured `2026-11-29T02:59:13.004Z` on Node `v24.15.0`. Machine-readable bounded evidence is [baseline-2026-11-29.json](baseline-2026-11-29.json). Each lane includes policy and mapping hashes, checkout HEAD, captured-source digest, aggregate file counts, explicit native coverage/gaps, verified upstream closure and `execution.isolation: not_started` / `exit_code: null` / `failure: license_hold`.

**All ten lanes are `status: unknown`, `reason: license_hold`.** No upstream tool ran. No findings were manufactured. Empty findings mean **not scanned**, not clear. `native_candidate` is an inventory classification, not a completed native scan or store readiness. Account, listing, live store, runtime, device, signer and artifact evidence was not collected here.

Read-only registered source roots were discovered through PJangler, deduplicating the Tower app checkout under TOLT. `baseline.mjs` captured only source-type files under explicit roots into private scratch, hashed them, then deleted its snapshots; no builds, exports, archive expansion, dependency installs, secrets lookup or app writes occurred. This retained document deliberately aggregates source filenames out of receipts; only root paths, counts, digests and categorical gaps remain. The adapter's full per-file hash receipts can be reproduced manually in private scratch. HEAD is context, **not** a clean-tree or export-to-artifact identity claim.

| App | Platform | Explicit root(s) | Captured files | Native inventory | Gaps |
| --- | --- | --- | ---: | --- | --- |
| Tower | Android | `game/android/build` | 0 | uninspected | missing root |
| Tower | iOS | `artifacts/testflight` | 0 | uninspected | missing root; existing hub tarball is not expanded |
| GIB | Android | `native/godot/android/build` | 63 | uninspected | nested pruned directory, unsupported source types |
| GIB | iOS | `native/out/ios` | 0 | uninspected | missing root |
| Gruvato | Android | `src-tauri/gen/android` | 58 | uninspected | pruned directory, excluded path, symlink |
| Gruvato | iOS | `src-tauri/gen/apple` | 9 | uninspected | unsupported source types (including Objective-C++) |
| Navi | Android | `android` | 127 | uninspected | unsupported source types, pruned directory, excluded path |
| Navi | iOS | `ios` | 0 | uninspected | absent CNG output |
| Earshot | Android | `app/src/main`, `supportkit/src/main` | 70 + 5 | uninspected | excluded path in app root |
| Shortwave | Android | `app/src/main` | 13 | native_candidate | none in selected root; scanner still held |

Contextual source HEADs:

* Tower: `9007f2432537c607fb553fec187d22737e4036f3`
* GIB: `742331db999bd37227fc42184e0aba8e9bad394c`
* Gruvato: `1a8f88d3afdee429245a58148998e54bbe1ba8c3`
* Navi: `4f5da1d3bb675cdb9092da211a2a3f7c5f880a56`
* Earshot: `eba761d7f8034cbac43a35313aeb85d38ad7cf34`
* Shortwave: `57a86ee997b7f363f98e02265e14ff77e8d038a0`

GIB advanced independently between the initial read-only inventory and this final capture; the receipt records the final observed HEAD, not the earlier `bd436531...`. Nothing was switched, stashed, reset or edited in the app checkout. These captures are not an atomic fleet snapshot.

## Remaining baseline acceptance

License/owner disposition must precede executing the pinned guard on real app snapshots. Then independent SPEC and quality/security review must verify the **exact** candidate revision and its actual guard/helper behavior. Missing generated/export inputs cannot be cured with builds simply for this scan. Source type omissions, native coverage gaps and export freshness must be resolved or kept uninspected. No strict store claim can be made without current official applicability and artifact/live evidence joins.

The original full scanner baseline AC is therefore **not met** by this preparation; this is the allowed honest, reproducible `license_hold` baseline instead. No non-hub/fleet-wide claim is made. IntelliForia, Holocene Auto, Reply Player and Tower's alternate TestFlight path remain outside scope pending owner disposition.
