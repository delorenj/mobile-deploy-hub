# Hub-only baseline: corrected source inventory, scanner held

Refreshed `2026-11-29T03:56:58.055Z` on Node `v24.15.0`, through the corrected descriptor-anchored capture path. Machine-readable evidence is [baseline-2026-11-29.json](baseline-2026-11-29.json). The previous `fd2bd6d` inventory was rejected by independent review; its Shortwave `native_candidate` classification omitted build configuration and is superseded here, not accepted as scan evidence.

**All ten lanes are `status: unknown`, `reason: license_hold`, with native inventory `uninspected`.** No upstream tool ran. Empty findings mean not scanned, not clear. Account, listing, live store, runtime, device, signer and artifact evidence was not collected. Each receipt retains policy/mapping/upstream hashes, contextual checkout HEAD, captured-byte digest, explicit coverage/gaps, and `execution.isolation: not_started`, `exit_code: null`, `failure: license_hold`.

Capture reads only declared source/export roots and bounded explicit build configurations into private scratch, hashes them and deletes its snapshots. It does not build, export, expand archives, install dependencies, look up secrets or write apps. Per-root filenames are aggregated out of this retained baseline; bounded configuration filenames/hashes remain explicit. The source receipt can be reproduced manually in private scratch. HEAD is context, not a clean-tree/export freshness/artifact identity claim.

| App | Platform | Source files | Native inventory | Gaps |
| --- | --- | ---: | --- | --- |
| Tower | Android | 0 | uninspected | `game/android/build` missing; Android configuration closure not declared |
| Tower | iOS | 0 | uninspected | `artifacts/testflight` missing; tarballs not expanded |
| GIB | Android | 63 | uninspected | nested prune, excluded build properties, unsupported types, configuration closure not declared |
| GIB | iOS | 0 | uninspected | `native/out/ios` missing |
| Gruvato | Android | 58 | uninspected | prune, excluded path/properties, symlink, configuration closure not declared |
| Gruvato | iOS | 11 | uninspected | unsupported source types including Objective-C++; Podfile/workspace now retained |
| Navi | Android | 119 | uninspected | unsupported types, prune, unreadable/multi-linked inputs, excluded paths/properties, configuration closure not declared |
| Navi | iOS | 0 | uninspected | native CNG output missing |
| Earshot | Android | 70 + 5 | uninspected | excluded app path, missing declared version catalog, excluded properties |
| Shortwave | Android | 13 | uninspected | missing declared version catalog, excluded properties; no longer a positive native candidate |

Additional build configuration captured safely:

* Earshot: `app/build.gradle.kts`, `supportkit/build.gradle.kts`, `build.gradle.kts`, `settings.gradle.kts`.
* Shortwave: `app/build.gradle.kts`, `build.gradle.kts`, `settings.gradle.kts`.
* Both declare `gradle/libs.versions.toml`; absence remains `missing_configuration` rather than silently assuming it is unnecessary. `gradle.properties` is not read because it may contain signing secrets; its presence remains `excluded_build_properties`.

Root locations remain explicit in `tools/compliance/targets.json`. Source snapshots preserve their checkout-relative structure beside configuration inputs, not anonymous numbered roots. Other Android mappings currently lack an explicit config closure and remain unknown rather than claiming sufficient SDK/billing inspection.

Contextual source HEADs:

* Tower: `61c6c8933a604f47055e77875b8a302cbef423ff`
* GIB: `742331db999bd37227fc42184e0aba8e9bad394c`
* Gruvato: `1a8f88d3afdee429245a58148998e54bbe1ba8c3`
* Navi: `4f5da1d3bb675cdb9092da211a2a3f7c5f880a56`
* Earshot: `eba761d7f8034cbac43a35313aeb85d38ad7cf34`
* Shortwave: `57a86ee997b7f363f98e02265e14ff77e8d038a0`

Tower advanced independently since the rejected baseline. Nothing was switched, stashed, reset or edited in any app checkout. These captures are not atomic across apps or roots. Descriptor anchoring prevents the reproduced directory-to-symlink redirection, not all hostile same-user inode mutations.

## Remaining acceptance

This is allowed source preparation, **not completed AC5/AC6 or a completed upstream scanner baseline**. The license/owner hold remains. Any eventual scanner execution requires authorization and separate independent exact-revision SPEC and quality/security acceptance. Missing generated/export inputs are not cured with builds merely to scan. Native/source/config omissions, freshness, official applicability and live artifact/account evidence remain unknown until proved.

IntelliForia, Holocene Auto, Reply Player and Tower's alternate TestFlight path remain outside hub scope pending owner disposition. No fleet-wide coverage claim is made.
