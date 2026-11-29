# MOBI-22: shared advisory preparation

**Status: source preparation, not an installed scanner or store gate.** One Node 24 ESM adapter serves the hub's policy declarations. `upstream.json` keeps a non-overridable source-level `license_hold: true`. No upstream code is vendored here. No upstream scanner, installer, hook or helper was executed for this candidate. No app, deploy workflow, policy, account, device or compliance state was changed.

The neighbouring abstraction is **every hub-policy app/lane**, not every agent install (`belsky-doctrine`, Build LEGO Not Statues). The GoF Adapter boundary is `adapter.mjs`; upstream shell output is not the hub's release contract.

## Manual interface (Node 24)

Run from this checkout, with mise's Node 24 tool selection:

```sh
mise x node@24 -- node tools/compliance/adapter.mjs declarations
mise x node@24 -- node tools/compliance/adapter.mjs verify-upstream /private/scratch/upstream
mise x node@24 -- node tools/compliance/adapter.mjs advisory delorenj/shortwave android /registered/shortwave /private/scratch/upstream
mise x node@24 -- node tools/compliance/baseline.mjs /registered/code-root /private/scratch/upstream
mise x node@24 -- node --test tools/compliance/*.test.mjs
heavy mise run check
```

The adapter returns JSON on stdout, diagnostics on stderr and exit zero even for findings, unknown or invalid invocation. It must never be interpreted as a successful store check from exit zero. There is intentionally **no mise task, caller hook, action or production CI invocation**. Existing `tools/**/*.test.mjs` discovery includes the adapter's hermetic tests; deploys never invoke them. To produce a new evidence document, redirect the manually inspected JSON to private scratch, review it for secrets, then deliberately retain a bounded document under `docs/compliance/`.

## Coverage and source contract

`tools/ci/policy.json` is the authoritative app/lane set: six apps, ten lanes at this candidate. `tools/compliance/targets.json` supplies explicit relative source/export locations, not alternate policy. A new policy app is exposed as unmapped/unknown until a reviewed mapping exists. Paths came from read-only PJangler registry reconciliation and each app's source/build scripts; no build script was run.

* Godot authored projects/presets do not prove native coverage. Tower uses `game/android/build`; its iOS hub export is a tarball written under `artifacts/testflight` by default, with staged Xcode source deleted by `tools/testflight.mjs`. Tarballs are **not** extracted by this tool. GIB uses `native/godot/android/build` and `native/out/ios`. A root named `build` is explicit, but a nested pruned build remains a gap.
* Gruvato's generated roots are `src-tauri/gen/android` and `src-tauri/gen/apple`. Tauri metadata without generated projects is not positive evidence.
* Navi's CNG roots are `android` and `ios`. No `expo prebuild`, dependency install or pod operation is permitted to make a scan possible.
* Earshot uses `app/src/main` and `supportkit/src/main`; Shortwave uses `app/src/main`. Both additionally declare bounded alternative module/root Gradle scripts, settings and `gradle/libs.versions.toml`. Missing config is a gap. Test/debug manifests are not substitutes for these roots. Android mappings without an explicit configuration closure remain `configuration_not_declared`, even if native source exists.

Each lane requires a nonempty platform marker **and platform-specific implementation** (iOS Swift/Objective-C `.m`; Android Kotlin/Java). Headers, Rust/C# shared code, empty files and the other platform's implementation do not qualify. Snapshots conservatively refuse a native candidate if any input is unreadable, omitted, linked, excluded, oversized, bounded out or beneath a pruned directory. `.mm` (including `.MM`), C/C++ and GDScript are explicit unsupported gaps for this pin, not passes. `Podfile`, `app.config.mjs`/`.cjs`, Tauri JSON5 and workspace metadata are included because the pinned guard also reads/detects inputs outside its main extension list. `gradle.properties` may contain signing secrets: its bytes are deliberately not read, and its presence becomes `excluded_build_properties`, not positive coverage. A web-only CLEAR, a manifest with no implementation, an Android scan for a required iOS lane, and an absent native export remain uninspected. `native_candidate` is not inspected or compliant.

Snapshots are private, bounded (2 MiB/file, 32 MiB/root, 4,000 files/root, depth 24), source-type allowlisted copies, not working checkout mounts. Linux capture pins each ancestor/root/child directory with `O_DIRECTORY|O_NOFOLLOW`, and performs one-component lookups relative to live `/proc/self/fd` directory handles. It never resumes traversal using the original path string after a rename. This prevents concurrent directory-to-symlink replacement from redirecting host reads; a missing Linux/proc handle path fails closed. Multi-linked regular files are refused. Destinations live in private newly created scratch, preserve checkout-relative structure, and are never app checkouts. Each captured file is hashed; inventory digests bind captured bytes. `target_revision` records contextual checkout HEAD; it does **not** claim clean worktree, export freshness or identity with a built APK/AAB/IPA. Multi-root captures are not atomic. This bounds symlink traversal, not arbitrary hostile same-user inode mutation, directory relocation, bind mounts or root compromise. Fresh artifact/source joins require a separately reviewed extension before strict use.

## Sandbox and receipts

Environment sanitation is not sandboxing. `sandbox.mjs` uses Linux bwrap with user, network, PID and other namespaces (`--unshare-all`), all capabilities dropped, read-only runtime/tool/snapshot mounts, private scratch, fresh `/tmp`, and empty `/home/scanner`. Host HOME, `/etc`, checkout, sockets and credentials are not mounted; stdin is closed. Only an explicit environment allowlist survives; APP_STORE_GUARD overrides, GH/AWS tokens and runtime injection variables do not. Non-Linux hosts, missing bwrap or a failing sandbox are unknown, never a fallback to unsandboxed execution. Actual OS isolation was exercised with original hub-owned shell probes, **not upstream code**.

Execution has a 30-second default/120-second maximum timeout, process-group kill, and 32 KiB/stream bound. Raw stdout/stderr are consumed in memory only. Each bounded raw-byte prefix is hashed **before** a single fatal UTF-8 decode, independent of chunk boundaries. Raw protocol-looking lines are validated before redaction; malformed findings or Summary/Coverage duplicates retain a secret-free `protocol_invalid` flag. IDs allow the pinned guard's dotted numeric guideline segments. Receipts retain byte counts, hashes, sanitized protocol lines and invalid flags, separately routed for each stream. Prose, source excerpts, file locations and fix text are discarded. `output_limit`, invalid UTF-8, invalid protocol, inconsistent counts, unsupported exit semantics, missing native coverage or tool failure remain unknown. Readiness and official Apple/Google applicability remain unknown even when static analysis has no findings.

The source-level license hold short-circuits upstream execution, including when verified source is supplied. It cannot be lifted by an environment variable, CLI argument or readiness file. The dormant execution path is preparation only and needs independent legal, SPEC, quality/security review before use. Do not infer tested upstream compatibility from the original hub-owned protocol fixtures.

## Authority and next release boundary

Existing APK/AAB/IPA identity, package/bundle, signer, permissions and artifact checks remain authoritative. Live account/store/device/runtime evidence remains authoritative. This advisory does not block device/beta builds, upload, version, attest manual checks, accept stale readiness, or change compliance state.

A future **strict store-upload** mode is a separate reviewed policy change and hub release, after license disposition and official Apple/Google applicability verification. Unknown must remain unknown. Reuse **MOBI-13 preflight** and the hub's submission boundary; do not introduce parallel submission or use submit-command hooks as enforcement. No policy release or deploy is included here.

This is hub-only coverage. **IntelliForia, Holocene Auto, Reply Player and Tower's alternate TestFlight path require owner disposition before any fleet-wide claim.** This candidate does not edit or enroll those paths.

## Evidence and remaining criteria

* [Provenance and licensing](provenance-and-license.md): exact pin/hash recovery and legal hold.
* [Baseline interpretation](baseline.md), [bounded real inventory receipts](baseline-2026-11-29.json): ten unknown/license-held lanes, never fake compliance.
* [Verification](verification.md): real Node 24 test and full-check counts, including OS probes.
* [Independent rejection and corrections](review-corrections.md): rejected `fd2bd6d` evidence and each repair; new exact-revision acceptance remains pending.

AC1–4 adapter/coverage/isolation/advisory **preparation** is implemented. AC5 covers the adapter and original fixtures; upstream hook/guard behavior at the pin has not been executed under this hold. AC6 has a real source-inventory baseline, not the requested completed upstream scanner baseline; independent reviews of the exact commit are still pending. AC7's license hold is preserved. AC8 is a documented separate release boundary, not a rollout. These differences are intentional outstanding criteria, not a claim that all eight ACs are complete.
