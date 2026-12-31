# MOBI-12 acceptance

Companion of `SPEC.md`. Every row is checked by the hub's own test suite (`mise run check`).

| Parent AC | What holds | Where | Tests |
|---|---|---|---|
| 1 — supported choice, early refusal | `mise run deploy --play true --track T --play-status S` and a GitHub dispatch of an app's current caller both reach the gate, plan and the upload. A disallowed track, status, combination, or Play without Android is refused in the gate, before a version or a Play request. The gate prints what will be released. | `tools/deploy.mjs`, `templates/deploy.yml`, `.github/workflows/mobile-deploy.yml`, `tools/ci/commands/gate.mjs` (`checkRun`), `tools/ci/commands/plan.mjs`, `playReleaseOf` in `tools/ci/lib/play.mjs` | `tools/ci/v11.test.mjs`, tests named `MOBI-12` |
| 2 — honest receipts | A success receipt carries the real track, status, digests and `availability`: `unverified` on a single track, `confirmed_published` only after Google showed it. A failure receipt says how far Play got. An implicit `completed` that a draft app refuses is retried once as `draft`; an explicit one fails. | `uploadBundle` in `tools/ci/lib/play.mjs`, `play` in `tools/ci/commands/android.mjs`, `guarded` in `tools/ci/commands/common.mjs` | `tools/ci/hub.test.mjs`, `tools/ci/play-evidence.test.mjs`, `tools/ci/mobi-131*.test.mjs` |
| 3 — app, iOS and MOBI-49 boundary | One mechanism for every app; the difference between apps is policy. An iOS run without Play is unaffected, and `play=false` uploads nothing. | same | `tools/ci/v11.test.mjs`, `tools/ci/policy.test.mjs` |
| 4 — review | This spec and the code are reviewed together by an agent that wrote neither. | ticket MOBI-12 | the review is linked on the ticket |

## Known limits

- The caller template's own input description still reads "draft elsewhere". That text is part of the caller hash, so changing it would ask every app to copy the file again. A comment above it (comments are not hashed), the hub workflow's description, the README and the gate's `HUB_PLAY_RELEASE` line carry the full rule. Someone who reads only the dispatch form still sees the short version.
- A single-track deploy is not read back from Google, so its availability stays `unverified`.
