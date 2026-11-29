# Authored build notes (MOBI-9)

Each app may commit `tools/ci/release-notes.json` in its own repository. The hub reads that file at the build revision; it is **not** a new manifest key or deploy-policy knob, and existing apps without it keep deploying. Example:

```json
{
  "schema": 1,
  "releases": {
    "1.2.0": {
      "kind": "app",
      "whats_new": ["A clearer result screen"],
      "try": ["Finish a match and inspect the result"],
      "limitations": ["Offline results still wait for a connection"]
    },
    "1.2.1": {
      "kind": "maintenance",
      "whats_new": [],
      "try": [],
      "limitations": ["Only server-side maintenance; no player-visible changes"]
    }
  }
}
```

The keys are exact *planned* app versions, not hub versions. Author entries in advance of `mise run ship`; the deploy bump touches only the existing app version authority. Write product language, not commit subjects. `kind: app` is for app-visible work; `kind: maintenance` distinguishes backend/infrastructure-only work and cannot contain `whats_new` or `try`. All three lists are explicit arrays (empty is fine). There is no automatic claim that the authored entries describe every source change.

The plan captures entries strictly after the prior **published app version** and through this build's version, plus the previous published revision and this build revision. This includes changes skipped by earlier failed/unpublished runs. The plan receipt carries the snapshot to the Release and delivery; the Release freezes `builds/<slug>/<version>/release-notes.json` before publication, and delivery creates it when the platform does not have a Release lane (such as iOS), before publishing build bytes or pointers. A missing plan artifact is a transport failure, not permission to invent missing notes: Release and delivery refuse it unless a valid saved snapshot for the exact build revision already exists. An older plan receipt without a notes field is explicitly marked legacy, with unknown previous provenance rather than a claimed first build. Subsequent platforms and failed-job reruns reuse the saved record byte-for-byte, rather than rewrite it from current main. Delivery validates the snapshot for the delivered platform version even when the other platform already moved ahead. The app page renders notes for every currently offered platform version (including a metered iPad build with no retained APK), and older retained APK history stays expandable; old releases without a note object say so honestly. Current snapshots must match the offered build revision. The notification's Builds button points to that same page. The notification's operational summary stays operational because its existing event contract caps it at 200 characters.

**Policy isolation:** MOBI-9 does not change `tools/ci/policy.json`, bucket access, version ownership, TestFlight completion policy, APK/IPA retention limits, or signing rules. A policy change would need its own hub release. Canonical `release-notes.json` objects are excluded from binary pruning: a Release may have frozen one while delivery is pending or failed, and deleting it would permit contradictory words on a retry. No other objects in that version folder gain retention.

**Historical provenance:** saved schema-1 snapshots with a previous version but no previous revision remain readable and say “previous revision unknown”. Old null/null endpoints without a proven `first` marker say “previous published build unknown”. Rendering never rewrites these immutable objects. Newly generated plans require exact previous endpoints when a prior build is known; only an absent `release_notes` property in a legacy receipt permits the legacy missing-notes fallback. A present null, false, or malformed value is refused.

**Public editions:** every newly published edition page references the exact app/version's validated canonical notes object and full current revision, including edition-only delivery when the device pointer stays on a newer version. That reference requires the app's existing permissions: no private note strings are copied into an anonymous edition page, no signed grant is embedded, and private notes/APKs remain private. Old edition pages without snapshots state the absence rather than invent notes. This does not add an edition-specific authoring format or a second snapshot store.

**Migration:** add the tracked JSON to an app when ready, starting with its next planned version; no backfill or caller-template edit required. A missing file or all-missing range yields “No author-written release notes were supplied”, not generated prose or a failed routine deploy. If the range has earlier authored entries but no entry for the current build, those entries remain visible with an explicit warning that the current version has no author-written notes. A malformed present file fails early in plan rather than publishing misleading words. Old versions that lack the immutable object display an honest absence. Release from hub main only after review via the existing `mise run release` procedure, which moves `v1` after conformance and dry-run proofs. No release or S3 publication is part of this branch.

**Known scope:** the private Release carries the authored snapshot from plan; it can be created before S3 delivery completes, so its build-page link may become available later. Historical notes are shown for the retained APK history, not all purged versions. No retrospective notes are fabricated from git subjects. This change does not modify version ownership, gates, or the caller template.
