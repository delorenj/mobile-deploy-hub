# Independent rejection and source-preparation corrections

## Rejected revision

Both independent reviews returned **REQUEST_CHANGES** for **`fd2bd6d3c59252a208c8edbcfd39dae65acc32c5`**. The earlier full-suite green result did not cover these defects and was not independent acceptance. The parent supplied the exact findings and bounded reviewer probes; the worker read those probes before changing code and reproduced the failures on that revision using only dummy data and original fixture processes.

Read-only probe sources were under private profile scratch:

* `mobi22-security-review.btRpSQ/{probes.mjs,race-advisory.mjs,input-probes.mjs,protocol-probes.mjs}`
* `mobi22-spec.A0pPix/probes.mjs`

Worker reproduction on Node **v24.15.0** returned:

* **SEC-1 P1:** outside dummy bytes materialized by snapshot on attempt **6**, and outside dummy bytes hashed by the license-held advisory on attempt **3**. A second snapshot probe reproduced on attempt **5**. The license hold prevented upstream execution but did not protect host-side capture.
* **QUALITY-2 P2:** both `APPLE-5.1.1-MISSING-USAGE-DESCRIPTION` and `APPLE-2.3-AGE-RATING-2026` were dropped and parsed as unknown/inconsistent, while the undotted control survived.
* **QUALITY-3 P2:** malformed duplicate Summary, malformed duplicate Coverage and malformed finding each incorrectly became **`no_findings`** after redaction.
* **QUALITY-5 P3:** raw stdout byte `ff` and byte `fe` produced the same decoded-string hash, not their distinct raw-byte hashes.
* **SPEC-1 / QUALITY-4 P2:** Shortwave targetSdk=28/Billing=5 build config was outside the captured root while coverage was `native_candidate`.
* **SPEC-2 P2:** Podfile and `app.config.mjs` were omitted without a gap.
* **SPEC-3 P2:** iOS Info.plist plus Kotlin-only implementation incorrectly became a native candidate. Empty marker/implementation files also qualified in the rejected revision.

These are reproduced adapter failures, not upstream code execution or real compliance findings. No real credential was used.

## Repairs and deterministic regression evidence

`tools/compliance/review-regressions.test.mjs` adds **10 original tests** alongside the existing 15 adapter tests:

| Finding | Correction | Regression |
| --- | --- | --- |
| SEC-1 | Pin every directory ancestor/root/child using `O_DIRECTORY|O_NOFOLLOW`; enumerate via `/proc/self/fd/<live-fd>` and open exactly one component after the pinned parent. Final files also use `O_NOFOLLOW`, regular-file/read/size/link-count checks, and metadata stability checks. No traversal returns to the original path string after a rename. | Force a directory replacement after enumeration but before opening; force replacement of an already pinned root and nested ancestor; force the real held advisory's source-root replacement. Outside dummy bytes are neither read into receipts nor copied. Initial symlinks and multi-linked files are refused. |
| QUALITY-2 | Bounded uppercase ID grammar allows separated dot/hyphen segments used at the exact pin. | Original shell fixtures emit the two actual pinned IDs through real bwrap capture; both remain findings. |
| QUALITY-3 | Validate bounded raw protocol-looking lines **before** redaction; retain only `protocol_invalid` plus sanitized tokens. | Real isolated processes emit malformed duplicate Summary/Coverage and invalid finding lines; all remain unknown after redaction, with no dummy secret/prose retained. |
| QUALITY-5 | Hash bounded Buffer bytes before one fatal UTF-8 decode per stream; decoding is chunk-independent. | `ff`/`fe` hashes match exact raw bytes and differ; a multibyte character split across process writes retains its correct byte hash and valid protocol. |
| SPEC-1 / QUALITY-4 | Explicit bounded Earshot/Shortwave module/root Gradle scripts, settings and catalog alternatives; preserve project-relative layout. Missing config is unknown. Properties that may contain signing secrets are deliberately excluded with a gap. Other Android mappings without a config closure remain uninspected. | targetSdk=28/Billing=5 file is captured beside the native source in its original layout; missing config and excluded properties are explicit gaps. |
| SPEC-2 | Capture extensionless Podfile, `app.config.mjs`/`.cjs`, Tauri JSON5, workspace metadata and reviewed lock/framework markers, in addition to the existing bounded source list. | Podfile/Expo bytes survive capture; uppercase `.MM` remains an unsupported gap rather than disappearing. |
| SPEC-3 | Require nonempty platform marker and iOS `.swift`/`.m` or Android `.kt`/`.java` implementation. Headers/shared Rust/C# cannot stand in for a platform. | Cross-platform, shared-only and empty-input negatives remain uninspected. |

The synchronous `onDirectory` test seam executes a precisely forced rename/symlink interleaving at the vulnerable boundary; it is not probabilistic timing and is not exposed by CLI or environment. It provides no handles to the test callback. Linux/proc absence fails capture closed. The contract does not claim protection from root/mount compromise, arbitrary same-user file-content replacement or insertion/relocation of ordinary inodes; the actual reproduced symlink host-read boundary is addressed.

Pinned input comparison was read-only at `ad76746e6304a7f623ecd50dbf9da91117a7d6f7`: main file enumeration (688–694), Expo direct inputs (855), Podfile direct reads (951–954 and 1014), Tauri/framework markers (661–671), and workspace direct reads (1584–1586). No source was vendored. The input closure remains deliberately conservative: unsupported generated/shared inputs or excluded config keep coverage unknown.

## Baseline and scope

The baseline was refreshed using actual registered app roots through the corrected capture path. All ten lanes remain **unknown/license_hold and uninspected**. Earshot/Shortwave now include build scripts; absent catalogs and excluded properties remain visible gaps. The previous Shortwave native candidate is superseded, not defended.

`license_hold: true` and the exact upstream pin/hashes are unchanged. No upstream scanner/helper, installer, hook, acceptance action, deploy, release, rollout, upload, app write, distribution or vendoring occurred. Full AC5 upstream behavioral verification and AC6 real scanner baseline remain unmet. This correction is a **source-only preparation candidate**, not completion of MOBI-22.

## Verification and next review

See [verification.md](verification.md) for actual targeted and heavy full-check exits/counts. The parent also reported that the original independent SPEC run first hit an existing emulator fake-adb fixture failure, then passed its standalone 20-test rerun and full 2165-test rerun. That historical recovery is not presented as this worker's corrected-candidate check.

New independent SPEC and quality/security acceptance must identify the **new exact commit SHA**. Until then this branch is local only: do not push, merge, roll out or lift the license hold.
