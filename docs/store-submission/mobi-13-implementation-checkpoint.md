# MOBI-13 implementation checkpoint

**Status:** source repair candidate for independent re-review, not an activated implementation or ticket-completion claim. Baseline `fa922f00633ff71c5c4ceb24f75f7276d4517b28`. Accepted specification is `mobi-13-capability-audit-and-spec.md`; the independent reviewer report is copied verbatim as `mobi-13-independent-spec-review.md` (source `runtime/mobi13-spec-review.md`, SHA-256 `7ed2134a958d8cf8e0394be6ce94b0ed67a5bf2bedd1555a3eec3fcdda6d4e56`). Independent quality review **rejected** candidate `a4766d3`; its unaltered report is `mobi-13-independent-quality-review-a4766d3.md` (SHA-256 `ea221281bbc802f1d5f43bac2cae8fb58e77dd982a15ce546cf45e7fd3232c6b`). New repair verdict is pending.

## Source scope and limits

- `hub.mjs store-inspect` takes the existing hub `--manifest`, `--platform ios`, `--ios-version`, `--ios-build` flags, checks the enrolled app/caller and pinned bundle via the normal policy check, then performs ASC GET-only inspection. It does not invoke the plan, create a Play edit or call app hooks. It reports metadata, provenance, authorization and journal readiness as `unknown`; this is not a finding that an app is ready for review. The command is not exposed through the caller template/reusable workflow; workflow/action/rerun entry proof is outstanding. No live ASC inspection was run.
- `lib/store-review.mjs` has a bounded no-redirect inspection transport, a narrow no-retry Apple review JSON:API write transport, and a fixture-injected existing-build state-machine core. The core requires injected policy, authority, build and preflight verifiers and an atomic CAS journal. It marks an intent `*-sending` before each call and freezes an ambiguous call; the test fixture demonstrates create/add/submit/readback, denial, races and timeouts. This is **not a production submission path**: there is no trusted production authorization, provenance verifier, metadata verifier, durable journal, provider reconciliation adapter, or wired submission front door. Exported generic functions are not a security boundary against code running in-process; no CLI or workflow input can inject them. The generic write transport and state machine are not a production-authorized workflow. Do not call submission acceptance criteria satisfied.
- The Play plan and direct Play command refuse `production` before their Play edit/write; existing internal-only `play_tracks` policy is unchanged. The affirmative eligibility adapter, production publisher integration/reconciliation, and a fully exercised pre-bump plan test remain outstanding. The existing normal Play dry-run continues to use a transient Play edit. No account, permission, policy or store setting was changed.
- Apple REST documentation JSON inspected read-only for review submission create, review item relationships and update attributes: app and reviewSubmission relationships are required; item can link appStoreVersion; update supports `submitted`. This establishes schema field names, not live readiness, role, behavior or end-to-end integration.

## Repair after rejected quality review

A CAS-backed, per-bundle/iOS reservation is acquired before provider inspection and maintained across all sends; a retry for the same immutable target refers the original request identity to the authority verifier. Other targets or active owners refuse. This deliberately never auto-recycles a reservation; a crashed observer also freezes it, and safe recovery/retirement is unfinished. Only the in-memory fake exercises this contract; no durable or cross-host journal is established. Provider facts and preflight are checked before and after each sending fence for matching app, platform, version, build, release mode, metadata, submission and item set. No local reservation or last read eliminates an external-console race. Exact inspection checks detail and app/build relationship types and identity; the command rejects unrelated Play modes. A non-production adapter connects the core to the actual narrow transport and validates response types/IDs, including ambiguous-response freeze; tests use fake network only.

Unbuilt source adapters for production authorization, real provider observations/reconciliation, provenance, safe journal and Play eligibility/integration are unfinished implementation work, not an external blocker or a claim that owner permission is needed to write code. No owner decision is needed for this repair. No production front door or real write is enabled.

## Acceptance map

1. **Capability audit:** read-only hub/caller comparison in accepted spec; no live store state claimed.
2. **Apple submission:** partial fixture-tested core; no production authority/journal/provider adapter or enabled live front door. **Outstanding.**
3. **Strict no-store-write/no-bump dry run:** dedicated inspection command reads fixture ASC data; workflow/action/rerun proof and live read-only provider evidence not established. **Partial.**
4. **Same-build uncertain response:** in-memory CAS fixture freezes unknown send and avoids repeat for create/add/submit; durable production journal and provider-based reconciliation not established. **Partial.**
5. **Play production:** unconditional unknown refusal before plan probe and in direct play; affirmative eligibility, verified publisher integration and proof at actual bump seam outstanding. Internal-only policy unchanged. **Partial.**
6. **Actionable refusals:** missing gates named; metadata/permission preflight is incomplete. **Partial.**
7. **Reviews/conformance:** the first independent quality review rejected candidate `a4766d3`; this repair is pending independent review. Read-only conformance result recorded below. No release authorized.
8. **Evidence distinctions:** source checkpoint only; no hub release, submission, approval or public listing.

## Verification

- `mise x -- node --test tools/ci/store-review.test.mjs`: 18 passed, 0 failed.
- `mise run conformance`: exit 0; all seven enrolled repositories `CONFORMANCE_OK`. Remote read-only check, not a deploy or store check.
- `heavy mise run check`: result and bounded totals in `/home/delorenj/code/mobile-deploy-hub/runtime/mobi13-verification/summary.txt`; full logs and individual `.exit` files are in the same directory. These replace earlier `$TMPDIR` log references that were not visible to the parent.
- Node used for tests: mise Node 24.6.0. No release, deploy, submission, rollout, device install, live store operation or branch merge/push.
