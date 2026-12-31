---
id: SPEC-mobi-12-play-controls
companions: [acceptance.md]
sources: []
status: implemented
---

> Re-derived 2026-12-31 from the code on `main` and `tools/ci/policy.json`. The first version of this spec (2026-12-05, against v1.2.73) was a pre-implementation draft on hold for an owner choice. Its history is in `.memlog.md`.

# MOBI-12 — Play testing controls through the shared deploy command

## Why

Play publishing supported a track and a release status inside the hub, but `mise run deploy` and the app caller exposed only `play`. An operator could not pick a testing track or a release state through the supported path.

## Capabilities

- **CAP-1**
  - **intent:** An operator of any hub app with a Play bundle picks an allowed Play track and release status through `mise run deploy` or the app's own workflow dispatch.
  - **success:** `--track` and `--play-status` reach the gate, plan and the Play upload. Left out, neither is sent and the hub's defaults stand.
- **CAP-2**
  - **intent:** The hub refuses a choice the policy does not allow before a version is spent or Play is contacted, whichever way the run was started.
  - **success:** `checkRun` in the gate refuses a track outside `play_tracks`, a status other than `draft` or `completed`, `draft` for an app with `play_required_tracks`, and Play without the Android lane. Plan and the Play step keep their own checks.
- **CAP-3**
  - **intent:** The status an operator did not name is never a surprise.
  - **success:** The gate prints `HUB_PLAY_RELEASE` with the tracks, the status and who decided it. An app with required tracks releases `completed` on all of them; any other app asks for `completed` on internal and `draft` elsewhere, and an internal release falls back to `draft` when Google says the app was never published. The gate's line says so.
- **CAP-4**
  - **intent:** A receipt tells an accepted upload, a release and tester availability apart, on success and on failure.
  - **success:** A failed upload's receipt carries `play.state` (`not_submitted`, `upload_unknown`, `uploaded`, `commit_unknown`, `committed`), and, as far as the upload got, the digests Play answered with and the status asked for per track. An unanswered step is recorded as unknown. No failure and no draft claims a tester can install the build.

## The policy that is live

`tools/ci/policy.json` is the only grant:

| App | `play_tracks` | `play_required_tracks` | Omitted status |
|---|---|---|---|
| Tower of Lost Things | internal, alpha | none | completed on internal, draft on alpha |
| Green In Between | internal, alpha | internal, alpha | completed on both, always |
| every other app | internal | none | completed (draft if the app was never published) |

## Constraints

- A track is allowed only by the hub policy. No caller, manifest, hook or environment variable can grant one.
- Unchanged: keyless publisher, package and upload-signer pins, digest and versionCode checks, edit cleanup, the v1 caller interface, TestFlight completion.
- MOBI-49 owns omitted `--play`/`--testflight` and `auto`. This spec does not change them.

## Non-goals

Production, open testing, staged rollout, custom tracks, Google permissions, proof that a tester installed the build.

## Open questions

None.
