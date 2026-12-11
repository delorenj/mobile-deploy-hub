# MOBI-13 implementation checkpoint

**Status:** source checkpoint for independent code review, not an activated implementation or ticket-completion claim. Baseline `fa922f00633ff71c5c4ceb24f75f7276d4517b28`. Accepted specification is `mobi-13-capability-audit-and-spec.md`; the independent reviewer report is copied verbatim as `mobi-13-independent-spec-review.md` (source `runtime/mobi13-spec-review.md`, SHA-256 `7ed2134a958d8cf8e0394be6ce94b0ed67a5bf2bedd1555a3eec3fcdda6d4e56`). That report is a **specification** verdict, not quality approval of this code.

## Source scope and limits

- `hub.mjs store-inspect` takes the existing hub `--manifest`, `--platform ios`, `--ios-version`, `--ios-build` flags, checks the enrolled app/caller and pinned bundle via the normal policy check, then performs ASC GET-only inspection. It does not invoke the plan, create a Play edit or call app hooks. It reports metadata, provenance, authorization and journal readiness as `unknown`; this is not a finding that an app is ready for review. The command is not exposed through the caller template/reusable workflow; workflow/action/rerun entry proof is outstanding. No live ASC inspection was run.
- `lib/store-review.mjs` has a bounded no-redirect inspection transport, a narrow no-retry Apple review JSON:API write transport, and a fixture-injected existing-build state-machine core. The core requires injected policy, authority, build and preflight verifiers and an atomic CAS journal. It marks an intent `*-sending` before each call and freezes an ambiguous call; the test fixture demonstrates create/add/submit/readback, denial, races and timeouts. This is **not a production submission path**: there is no trusted production authorization, provenance verifier, metadata verifier, durable journal, provider reconciliation adapter, or wired submission front door. Exported generic functions are not a security boundary against code running in-process; no CLI or workflow input can inject them. The generic write transport and state machine are not a production-authorized workflow. Do not call submission acceptance criteria satisfied.
- The Play plan and direct Play command refuse `production` before their Play edit/write; existing internal-only `play_tracks` policy is unchanged. The affirmative eligibility adapter, production publisher integration/reconciliation, and a fully exercised pre-bump plan test remain outstanding. The existing normal Play dry-run continues to use a transient Play edit. No account, permission, policy or store setting was changed.
- Apple REST documentation JSON inspected read-only for review submission create, review item relationships and update attributes: app and reviewSubmission relationships are required; item can link appStoreVersion; update supports `submitted`. This establishes schema field names, not live readiness, role, behavior or end-to-end integration.

## Acceptance map

1. **Capability audit:** read-only hub/caller comparison in accepted spec; no live store state claimed.
2. **Apple submission:** partial fixture-tested core; no production authority/journal/provider adapter or enabled live front door. **Outstanding.**
3. **Strict no-store-write/no-bump dry run:** dedicated inspection command reads fixture ASC data; workflow/action/rerun proof and live read-only provider evidence not established. **Partial.**
4. **Same-build uncertain response:** in-memory CAS fixture freezes unknown send and avoids repeat for create/add/submit; durable production journal and provider-based reconciliation not established. **Partial.**
5. **Play production:** unconditional unknown refusal before plan probe and in direct play; affirmative eligibility, verified publisher integration and proof at actual bump seam outstanding. Internal-only policy unchanged. **Partial.**
6. **Actionable refusals:** missing gates named; metadata/permission preflight is incomplete. **Partial.**
7. **Reviews/conformance:** independent spec report included; independent code/quality review is pending. Read-only conformance result recorded below. No release authorized.
8. **Evidence distinctions:** source checkpoint only; no hub release, submission, approval or public listing.

## Verification

- `mise x -- node --test tools/ci/store-review.test.mjs`: 11 passed, 0 failed; log `$TMPDIR/mobi13-focused-final.log`.
- `mise run conformance`: exit 0; all seven enrolled repositories `CONFORMANCE_OK`. Log `$TMPDIR/mobi13-conformance.log`; remote read-only check, not a deploy or store check.
- `heavy mise run check`: authoritative rerun exit 0: 3,066 passed, 2 skipped; timing tests 2 passed. Log `$TMPDIR/mobi13-check-rerun.log`. An earlier run exited 1 because a test incorrectly used `assert.rejects` for a synchronous invalid-ID throw; fixed to `assert.throws`.
- Node used for tests: mise Node 24.6.0. No release, deploy, submission, rollout, device install, live store operation or branch merge/push.
