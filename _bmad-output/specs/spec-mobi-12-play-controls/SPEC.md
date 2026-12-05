---
id: SPEC-mobi-12-play-controls
companions: [acceptance.md]
sources: []
---

> **Independently reviewed, blocked on owner choice.** Read `acceptance.md` with this kernel. Derived from `.memlog.md` and the cited released source; the independent read-only review confirmed no approved non-internal track/status or per-app grant in released policy. Jarad must resolve the question below before implementation.

# MOBI-12 — Play testing controls through the shared deploy command

## Why

Play publishing already supports track/status inside the hub, but the approved app caller and `mise run deploy` front door expose only `play`. Operators cannot select a testing track or release state through that supported path. Allowing arbitrary strings at the inner API would silently elevate publication; treating an accepted bundle or draft as available would mislead testers.

## Capabilities

- **CAP-1**
  - **intent:** An operator of any policy-enabled hub app with a Play bundle can select an approved Play testing track and release status through its supported deploy command and caller.
  - **success:** A hermetic command→caller→gate→Play test shows the approved choice reaches the committed release; omitted choices preserve `internal` / implicit `completed` (and draft-app fallback), with Play still opt-in.
- **CAP-2**
  - **intent:** The hub refuses unapproved Play choices before a version is spent or any Play edit or upload is attempted.
  - **success:** Invalid track/status, forbidden combinations and inappropriate platform/Play intent fail at the common gate for both command and direct approved-caller dispatch; no bump or Play request follows.
- **CAP-3**
  - **intent:** Operators can tell an accepted Play upload and a committed draft release apart from confirmed tester availability.
  - **success:** Success and failure receipts explicitly record the observed stage and actual committed track/status; draft is never marked available, and no status-only inference asserts tester availability.

## Constraints

- Keep policy in the strict hub-owned `tools/ci/policy.json`, enforced before the plan; do not infer approved tracks from regex-valid strings or from the Play API. Preserve the released internal-testing default and implicitly selected draft-app retry. Implement one shared mechanism with only explicit per-app grants for any Jarad-approved closed track; see `acceptance.md` for the proposed safe boundary and source mapping.
- Preserve keyless publisher authority, Play package/upload signing pins, exact AAB digest and versionCode checks, edit cleanup, the v1 caller interface, iOS-only work and existing TestFlight completion policy.
- MOBI-49 separately owns manifest-resolved omitted Play/TestFlight and `auto|true|false`; do not reinterpret omitted or explicit `false` in this slice.
- This is a source-only candidate: no app changes, live activation, release/tag/pin move, store write, credentials/permissions change or deploy dispatch; source delivery does not imply released availability.

## Non-goals

- Production rollout, staged rollout, arbitrary custom tracks, new Google permissions, app-specific uploader/signing, MOBI-19 package work, TestFlight controls, MOBI-49 auto behavior or proof of tester installation.

## Success signal

- On reviewed source, an approved testing choice survives the supported command and policy gate to the correct Play release receipt, while a disallowed choice is refused before version/store work. Draft and upload-only outcomes remain explicitly unavailable/unverified. Full hermetic check, conformance and independent quality review pass before any separately authorized hub release.

## Assumptions

- The released policy's lack of any Play track/status authorization means the first allowlist must be restrictive: `internal` with `completed`/`draft` preserves existing opt-in behavior; any additional closed-testing grant must be exact and per app after Jarad answers the question below. This does not authorize a release.

## Open Questions

- Jarad: For which specific policy-listed app(s), which exact non-internal closed-testing Play track name(s), and which of `draft`/`completed` on each track do you authorize for MOBI-12's first release? Is internal-only intended instead? Independent review confirmed the released policy has no such approved list or per-app grant. Answer before implementation; production, staged rollout and `inProgress`/`halted` are excluded.
