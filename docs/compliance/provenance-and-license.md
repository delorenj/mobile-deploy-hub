# Pinned provenance and unresolved license

## Recovered, not reconstructed

The original ticket evaluation scratch assessment was unavailable. It has **not** been recreated or represented as recovered evidence. Instead, preparation fetched the public upstream repository read-only into private scratch and compared the selected working bytes with `git show` blobs at the ticket's exact revision:

* Repository: <https://github.com/mjmirza/app-store-compliance>
* Revision: `ad76746e6304a7f623ecd50dbf9da91117a7d6f7`
* `VERSION` bytes report `2.5.1`. No exact Git tag was present at this commit in the fetched repository; the immutable revision, not the label, is authoritative.
* Complete selected execution closure and SHA-256 values: `tools/compliance/upstream.json` (guard, Python privacy-manifest helper, VERSION, four data files, LICENSE, NOTICE). `verify-upstream` returned `status: verified` for every recorded hash on 2026-11-29.

No installer, hook, acceptance script, Python helper or upstream scanner was executed. The only upstream operations were read-only Git/network fetch and bounded source/data inspection. Nothing from upstream is vendored/distributed by this candidate: the manifest contains identifiers/hashes, not code/data.

Reproduce in an operator-selected **private scratch** directory, with existing preparation authority only:

```sh
git clone --no-checkout --filter=blob:none https://github.com/mjmirza/app-store-compliance.git "$SCRATCH/upstream"
git -C "$SCRATCH/upstream" checkout --detach ad76746e6304a7f623ecd50dbf9da91117a7d6f7
git -C "$SCRATCH/upstream" rev-parse HEAD
# For each path in upstream.json, hash the immutable git-show bytes and compare with its file bytes.
git -C "$SCRATCH/upstream" show ad76746e6304a7f623ecd50dbf9da91117a7d6f7:agent-os/hooks/app-store-compliance-guard.sh | sha256sum
mise x node@24 -- node tools/compliance/adapter.mjs verify-upstream "$SCRATCH/upstream"
```

Runtime verification checks all selected bytes against committed hashes, not Git metadata or user-supplied expected hashes. If the hold is eventually lifted by reviewed source change, only those reverified files are copied into the sandbox; unreviewed upstream extras and checkout hooks are not mounted. This hash closure is a preparation selection, not a declaration that the upstream project or all its rules are correct.

## Different-pin linked evaluation

The live linked report was fetched with `curl`:

<https://s3.delo.sh/projects/33god/2026-11-25/mobile-compliance-evaluation/REPORT.md>

Fetched SHA-256: `40686e9b0a9373f2e63eea16f60ec903c376154807507a1661ea16cfdde7a11f`.

That report explicitly evaluates **`672b03b32aafb5587ebb3a409456027dd6cb0bda`**, not the MOBI-22 pin. It reports synthetic critical-iOS, web-only, managed Expo, Objective-C++ omission and stale/unrelated readiness behavior. It used sanitized env/empty HOME, with **no OS-sandbox claim**. Those findings are historical fixture observations, not scanner execution by this candidate, not real app compliance, not proof at the selected older pin, and not authority to upgrade it. The Node 26 evaluation environment is not this adapter's Node 24 verification.

Bounded source inspection at `ad76746` independently identifies: standalone directory invocation; summary and platform-coverage lines; omission of `.mm` from its file enumeration; native scan pruning of `build`; helper lookup at `scripts/validate-privacy-manifest.py`; readiness parsing embedded in the guard; hook mode's unchecked fail-open and submit-command matching. Source inspection is not a reproduced runtime outcome. The hub fixtures exercise conservative adapter handling of these classes without importing upstream implementation.

## OpenRoots ORA 2.3 — legal/owner disposition required

Attribution: **App Store Compliance Playbook, Copyright (c) 2026 Mirza Iqbal (mjmirza)**. LICENSE/NOTICE identify `LicenseRef-OpenRoots-ORA-2.3` and state that one license covers code, documentation, data, agent skill and hook. **It is not MIT**, and there is no separate MIT grant for these selected bytes.

Canonical operative text: <https://openroots.org/licenses/ora/2.3/legalcode.txt>.
Read-only fetched SHA-256: `57d4c3b8ac2f3c6fcea0d02bb2e507a3775beeb2301c585be3ad119720642deb`.
This note neither accepts those terms nor determines eligibility or legal effect. Legal/owner must assess at least:

* **Revenue tiers:** sections 1–3 define Root/Canopy and legal-entity/common-control revenue. The published base threshold is USD 20 million with schedule/inflation provisions; section 5 provides a 0.5% royalty on attributable revenue exceeding the applicable threshold, capped at USD 250,000/year, and quarterly reports. Do not infer the applicable tier from this summary or assert that AutomaticAI qualifies.
* **Competing Offering:** section 4 requires a separate written agreement for offering the Work/derivative as a competing offering. A wrapper or package does not itself establish substantial independent functionality or an exemption.
* **AI Training Use:** section 1.10 expressly includes training, fine-tuning, distillation, reinforcement, retrieval augmentation, embedding generation **and evaluation**. Section 6 reserves that use to a separate Compute license regardless of Root/Canopy tier. No entitlement, statutory exception or permission is claimed here.
* **Attribution/disclosure:** section 8 requires retained copyright/license reference and manifest attribution on copies, runtime/protocol/model validation disclosure for distributed modifications, no implied endorsement, and disclosure of AI assistance on upstream contributions. This candidate is an independent hub adapter preparation, not an upstream submission or bundled Work. Any future distribution needs a reviewed attribution manifest and disposition first.
* **No sunset/fallback:** section 7 does not convert these bytes to MIT/Apache by time passing. Earlier releases' different licenses do not apply to this pin.

Pending resolution: **no vendoring, upstream distribution, new license acceptance, installer/hook installation, production CI rollout or store release**. This stage retains only adapter/fixture preparation and real read-only source-inventory evidence. The hold remains hard-coded in the source manifest; passing fixtures or source hashes cannot remove it.
