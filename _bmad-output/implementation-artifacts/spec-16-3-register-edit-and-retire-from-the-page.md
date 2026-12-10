---
title: 'Story 16.3: Register, edit and retire from the page'
type: 'feature'
created: '2026-12-10'
status: 'done'
baseline_revision: '6cb60d9338c095f507cdf2c7b9a88f24f0503456' # mobile-deploy-hub HEAD at story start (the orchestrator's baseline)
holocene_baseline: '3731b82d6a9306f35b2f2f3f99fc6414c457e759' # holocene origin/main at story start; the code lives in ~/code/33GOD/holocene
holocene_landed: '39507de4bd115dfb02cd2ba933aa759f6736d3d7' # holocene main after this story (0fe8716 forms + module, 68244d7 review fixes, 39507de follow-up review fixes)
review_loop_iteration: 0
followup_review_recommended: false
context:
  - '{project-root}/_bmad-output/implementation-artifacts/epic-16-context.md'
warnings: ['oversized']
deferred: []
---

<intent-contract>

## Intent

**Problem:** The `/mobile-deploy-hub` board (16.1, signals 16.2) is read-only: registering a freshly paired phone, renaming one or retiring one still needs a shell (`hub-device registry …`), although the module already forwards `POST /registry/resources[/<id>[/retire]]` (15.3).

**Approach:** In Holocene, add a register form (discovered devices from a fresh `discovery` read, or by hand) and per-row edit and retire forms on the board, all posting through the module, sending `if_rev` for edit and retire, and showing every refusal's problem verbatim while keeping what was typed. Belsky level: one page write client (`postWrite` → ok / refused / unknown) and one problem view serve every page write — these three and 16.4's Hold actions; and every Registry Resource, seeded or runtime, on any host key, gets the same forms, the hub deciding what is refused.

## Boundaries & Constraints

**Always:**
- Code in `~/code/33GOD/holocene`, in a temporary worktree under `holocene/.worktrees/` off `origin/main`; land on holocene `main` (watch `deploy-web.yml` "Deploy Web/API" and `ci.yml`); remove the worktree after landing. This repo gets the spec plus the contract sentence below.
- The browser calls only `/api/modules/mobile-deploy-hub/*`: reads `status`, `pools`, `stream`, `discovery`; writes `registry/resources`, `registry/resources/<id>`, `registry/resources/<id>/retire`. No poll: discovery is read when the register form opens and on an explicit "Read again".
- `parseStatus` stays the only reader of the status document; it now also keeps each Registry Resource's `seeded`, `seed_missing`, `identity`, `capabilities`, `retired_at`. Forms prefill from that; the base `if_rev` is `registry.rev` when the form opened.
- Register body: `kind`, `name`, `host`, `identity` (non-empty fields of `serial`, `model`, `udid`, `profile`; omitted when none), `capabilities` (when any), `why` (when non-empty); no `if_rev`. Edit body: `if_rev` (base rev), `name` only if changed, `capabilities` as a merge patch (changed or new keys set, removed keys `null`) only if any, `identity` (the edited object) only if any identity field changed, `why` when non-empty. Retire body: `if_rev`, `why` when non-empty. Capabilities are typed one `key=value` per line, parsed like the CLI's `parseCap` (`true`/`false` booleans, a number only when it reads back as the same text, else a string); a malformed line is reported inline and nothing is sent.
- The page never pre-judges a write the hub decides: seeded Resources get Edit (name, Capabilities, identity) and Retire like any other, and the hub's `HUB_REGISTRY_SEEDED` shows. A seeded row is tagged "seeded" with the note that a hub release changes its name, identity and retirement.
- Outcome of every write (`postWrite`): 2xx with a JSON object → ok; a non-2xx JSON object with a string `code` other than `MDH_UNKNOWN` → refused (the problem object kept whole); anything else (network error, non-JSON body, `MDH_UNKNOWN`) → unknown. A refusal shows `code`, `reason`, `detail`, `exit` and every extension key (`rev`, `holder`, …) as given, and the form keeps every typed value. A `HUB_REGISTRY_CONFLICT` additionally offers "Use rev <rev>", which only moves the form's base rev (no resend). An unknown outcome says the write may have applied, disables that form's submit, and resolves from the board: when `registry.rev` differs from the rev at submit ("the Registry changed; check the board") or 55 s after submit (25 s write bound + 30 s; then submit re-enables). Never an automatic retry.
- Writes are offered only while the board's `writable` (16.1 `boardFreshness`) is true; otherwise the controls are disabled with "Hub API unreachable or stream not live: registry writes are off", and an open form keeps its values.
- Success: register shows "Registered <name> as <id> (rev N)" and closes the form; edit "Saved <id> (rev N)"; retire "Retired <id>: <visibility>". The board itself changes only from the stream.
- The module's edit body also forwards `identity` (validated as today: an object of strings), so the hub's refusal of an identity edit reaches the page; `id`, `lock`, `kind`, `host` stay dropped.
- `pnpm --filter @holocene/web typecheck`, `pnpm --filter @holocene/web test`, `pnpm --filter @holocene/api test` green; tests hermetic (fake fetch / EventSource, no live hub).

**Never:**
- No Hold actions or identity read (16.4), no history/capacity panel (16.5), no new npm dependency, no change to `app/hub/live-*.ts`, the `/mobile` page or its module.
- Never hide or disable Edit/Retire because a Resource is seeded; never bypass `if_rev`; never resend a write on its own; never clear form fields on a refusal or an unknown outcome.
- No Edit/Retire on a retiring row or a synthetic (unregistered lock-only) row.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Open register | live board; click "Register a resource" | GET `…/discovery` once; lists each device's model, serial, state; "Use this device" prefills kind `phone`, host = discovery `host`, model, serial, a slug name from the model | discovery down/stale: shown with its source; `predates` route: "hub predates discovery"; manual entry always available |
| Register ok | kind phone, name pixel-9, host linux, model "Pixel 9", caps `nfc=true` | POST body `{kind, name, host, identity:{model}, capabilities:{nfc:true}}`; 201 → "Registered pixel-9 as res-pixel-9 (rev 8)"; a later status frame with the Resource renders it | — |
| Refusal | 409 `HUB_REGISTRY_DUPLICATE` reason serial, `holder: s26` | form shows code, reason, detail, `holder: s26`; every field keeps its value | — |
| Bad caps | caps text `nfc` | inline "line 1: say it as key=value"; no request | — |
| Edit ok | runtime res-pixel, base rev 8, name → pixel-10, cap `nfc` removed | body `{if_rev:8, name:"pixel-10", capabilities:{nfc:null}}` | — |
| Conflict | edit answer 409 `HUB_REGISTRY_CONFLICT` `rev: 9` | problem shown unchanged with `rev: 9`; values kept; "Use rev 9" sets base rev 9; next submit sends `if_rev: 9` | — |
| Seeded | retire s26, or edit its model | POST sent; 409 `HUB_REGISTRY_SEEDED` reason `retire` / `identity` shown | — |
| Unknown | network error or 504 `MDH_UNKNOWN` or 500 text | "may have applied"; submit disabled; re-enabled when rev moves or after 55 s | never retried |
| Not writable | board `down` or stream reconnecting | Register/Edit/Retire disabled with the reason; open form keeps values | — |

</intent-contract>

## Code Map

Paths relative to the holocene repo root unless absolute.

- `apps/web/app/mobile-deploy-hub/board-model.ts:49-57,99-204` -- `Resource` type and `parseStatus` (the one status reader; Registry resources mapped at 190-198). `buildBoard`/`resourceRows`/`unregisteredRows` (343-352 synthetic rows) and `boardFreshness` (`writable`, 295-312).
- `apps/web/app/mobile-deploy-hub/board-view.tsx:65-127,208-228` -- `ResourceRow` and `Board`; `HostSection` passes rows. Action props thread through `Board` → `HostSection` → `ResourceRow`.
- `apps/web/app/mobile-deploy-hub/deploy-hub-app.tsx` -- page: `startBoard` controller, `now` 1 s tick, `boardFreshness`, renders `Board`. The register/edit/retire state lives here (or in a child it renders).
- `apps/web/app/mobile-deploy-hub/board-read.ts:4-24` -- `readModule(url, signal, fetchImpl)` for GETs (problem → `Error("CODE: detail")`); reuse for discovery.
- `apps/web/app/mobile-deploy-hub/fixtures.ts` -- `live` status (registry rev 7, s26 seeded), `snapshot`, `down`; extend with Registry fields and a runtime Resource.
- `apps/web/app/mobile-deploy-hub/deploy-hub-app.test.tsx:1-80` -- mounted-page rig (react-test-renderer, fake fetch/EventSource/rAF, `settle`); the template for the forms' interaction tests (drive `props.onChange`/`onClick`/`onSubmit`).
- `apps/web/app/hub/hub.css:368-380,436-460,1098` -- `.hub-error`, `.hub-btn`, `.is-ghost`, `.is-primary`; `deploy-hub.css` holds `mdh-` classes on Ledger tokens only.
- `apps/api/src/mobile-deploy-hub.ts:150-192` -- `WRITES` and `buildWrite`; edit `fields` list at 168 (`["if_rev","name","capabilities","why"]`). Module discovery read projects `{format, host, via, port, note, devices:[{id, serial, model, state}]}` (93) as `{source, discovery, predates}`; `predates:["route"]` with `discovery: null` on an older hub.
- `apps/api/src/mobile-deploy-hub.test.ts:120-121` -- pinned forwarded register/edit bodies (edit row drops identity today).
- Hub answers (`/home/delorenj/code/mobile-deploy-hub/docs/hub-api-contract.md:117-139,670-700`): register 201 `{rev, source, resource}`; edit 200 same; retire 200 `{rev, source, id, retired_at, visibility}`. Register: `kind` `phone|ios-lane`, `host` `linux|mac`, `identity` keys `serial|model|udid|profile`, a phone needs `model`. Edit refuses `identity` always (seeded `HUB_REGISTRY_SEEDED` reason `identity`, runtime `HUB_USAGE` `immutable`); seeded name change `HUB_REGISTRY_SEEDED` `name`; retire of seeded `HUB_REGISTRY_SEEDED` `retire`; conflicts `HUB_REGISTRY_CONFLICT` with `rev`; duplicate `HUB_REGISTRY_DUPLICATE` with `holder`.
- `/home/delorenj/code/mobile-deploy-hub/tools/device/hub-device.mjs:802-812` -- CLI `parseCap` rule to mirror.
- `/home/delorenj/code/mobile-deploy-hub/docs/hub-api-contract.md:1039` and `tools/hub-api/contract.test.mjs:~725-738` -- the module section and its pins.

## Tasks & Acceptance

**Execution:**
- `holocene/apps/web/app/mobile-deploy-hub/board-model.ts` -- `Resource` gains `registered: true|false` (false for synthetic rows), `seeded`, `seedMissing`, `identity: Record<string,string>|null`, `capabilities: Record<string,string|number|boolean>`, `retiredAt`; `parseStatus` reads them field by field.
- `holocene/apps/web/app/mobile-deploy-hub/write-client.ts` -- `postWrite(path, body, fetchImpl?) → {kind:"ok", status, body} | {kind:"refused", problem} | {kind:"unknown", detail}` per the outcome rule; `REGISTRY_PATHS` builders.
- `holocene/apps/web/app/mobile-deploy-hub/registry-model.ts` -- pure: `parseCapabilities(text)`, `formatCapabilities(caps)`, `capabilityPatch(original, edited)`, `registerBody(form)`, `editBody(resource, form, baseRev)`, `retireBody(form, baseRev)`, `parseDiscovery(answer)`, `prefillFromDevice(device, host)` (slug name from model), `unresolved(pending, currentRev, now)` → `"waiting"|"changed"|"expired"`, `problemLines(problem)`.
- `holocene/apps/web/app/mobile-deploy-hub/registry-forms.tsx` -- `RegisterPanel` (button, discovery list with source, manual form), `EditForm`, `RetireForm`, `ProblemView`, `OutcomeView`; controlled inputs whose state survives refusals and unknown outcomes.
- `holocene/apps/web/app/mobile-deploy-hub/board-view.tsx`, `deploy-hub-app.tsx`, `deploy-hub.css` -- row Edit/Retire buttons (registered, not retiring) and "seeded" tag + note; open form under its row; register panel above the hosts; writes gated on `writable`; `now` and current `registry.rev` passed to forms.
- `holocene/apps/web/app/mobile-deploy-hub/fixtures.ts` -- Registry fields, a runtime Resource, discovery answers.
- `holocene/apps/web/app/mobile-deploy-hub/registry-model.test.ts`, `write-client.test.ts`, `registry-forms.test.tsx` -- every matrix row; the mounted page (fake fetch/EventSource) proves discovery read on open, register → frame renders the Resource, refusal keeps values, conflict "Use rev", seeded refusal shown, unknown disables then resolves, not-writable disables.
- `holocene/apps/api/src/mobile-deploy-hub.ts`, `.test.ts` -- edit forwards validated `identity`; pinned edit row expects it.
- `/home/delorenj/code/mobile-deploy-hub/docs/hub-api-contract.md`, `tools/hub-api/contract.test.mjs` -- module section sentence: "An edit forwards `name`, `capabilities` and `identity`, so the hub's refusal of an identity edit reaches the page; `id`, `lock`, `kind` and `host` are dropped." pinned by an assertion.

**Acceptance Criteria:**
- Given the page source, when searched for fetches, then discovery is fetched only from the register form's open and "Read again" handlers, and no write is issued from a timer or effect.
- Given a seeded Resource on the board, when its row renders, then Edit and Retire are offered (enabled while writable) and the hub's `HUB_REGISTRY_SEEDED` refusal is what the operator sees on submit.
- Given holocene main after this story, when `pnpm --filter @holocene/web test`, `typecheck` and `pnpm --filter @holocene/api test` run, then all pass and the new tests run; `deploy-web.yml` (Deploy Web/API) and `ci.yml` succeed on the landed commit.
- Given this repo, when `node --test tools/hub-api/contract.test.mjs` runs, then the new module-section pin passes.

## Spec Change Log

## Review Triage Log

### 2026-12-10 — Review pass
- verdicts: 20 findings — high 0, medium 2, low 9, false 9, maybe-false 0
- findings:
  - `[low]` `[patch]` blind: closing a form while its write is in flight lets a reopened form send it again (`busy` was per form; the pending entry was set only after the answer) — registry-forms.tsx: the target's pending entry is set `inFlight` before the POST and replaced by the outcome; a reopened form reads it and stays off; registry-forms.test "a write in flight stays off in a reopened form until its answer arrives" (fails with the line removed)
  - `[false]` `[reject]` blind: an unknown edit does not block a retire of the same Resource — both carry `if_rev`; if the first applied, the Registry rev moved and the second is `HUB_REGISTRY_CONFLICT`, so no blind double action reaches the Registry
  - `[low]` `[reject]` blind: an unrelated Registry change resolves the unknown guard — the spec's chosen rule; a resubmitted edit/retire still carries its base `if_rev` (conflict if anything committed) and a repeated register meets `HUB_REGISTRY_NAME taken`; correlating the change to the write adds matching logic for a rare case
  - `[low]` `[reject]` blind: a page reload forgets an unknown write — same guards (`if_rev`, name taken) stop a double apply; persisting it adds storage plumbing AD-65 asks only for Lease ids
  - `[medium]` `[patch]` blind: an untouched Capabilities line changes a stored string `"true"`/`"2"` into a boolean/number on any edit — registry-model.ts `capabilityPatch` compares as typed text (`String(a) !== String(b)`), as the CLI's `--cap` cannot tell them apart either; registry-model.test pins `{flag:"true", n:"2"}` → `{}`
  - `[low]` `[reject]` blind: an empty-string or multi-line Capability cannot round-trip through the textarea — neither the CLI nor this form can create one; the form reports the bad line inline and keeps it, so nothing is silently lost; escaping adds a format
  - `[low]` `[reject]` blind: "Use this device" replaces a manual draft — picking a device is the form's first step; carrying the draft across needs the form state lifted out of the form
  - `[low]` `[reject]` blind: after "Use rev" a patch can overwrite a concurrent change — only keys the operator changed are sent (patch from the opened Resource), and moving the base rev is the operator's explicit choice after seeing the conflict
  - `[low]` `[reject]` blind: overlapping discovery reads can land out of order — needs Read again pressed during an in-flight read and the replies reversed; a generation guard for a read-only list the operator can re-read
  - `[low]` `[patch]` edge: in-flight duplicate after close/reopen — same root as the first blind row; same fix
  - `[medium]` `[patch]` edge: Capability strings that read as booleans/numbers change type (empty and newline values too) — type part same root and fix as the blind Capability row; the empty/newline part rejected with that row's reason
  - `[low]` `[reject]` edge: out-of-order discovery reads — same as the blind discovery row
  - `[low]` `[reject]` edge: an unrelated Registry change resolves an in-flight write — the in-flight hold (patched above) now covers the time before the answer; after an unknown answer, same reason as the blind unrelated-change row
  - `[medium]` `[patch]` verification gap: no mounted test proves the board's rows wire Edit and Retire — deploy-hub-app.test "each registered row on the mounted board offers Edit and Retire for its own Resource" (fails with `actions` dropped from `ResourceRow`)
  - `[medium]` `[patch]` verification gap (other): Capability string type round-trip — same root as the blind Capability row
  - `[low]` `[patch]` verification gap (other): in-flight duplicate — same root as the first blind row
  - `[false]` `[reject]` intent: the 2 s / under-1-minute live check is not exercised — the story's own AC places it in the ship story (16.6) as an operator check counted as passed; this story's tests are hermetic by the epic's rule
  - `[false]` `[reject]` intent: refusals are mocked, not the real hub's — verified live after landing through the deployed module: identity edit of seeded `s24` → `HUB_REGISTRY_SEEDED identity`, retire → `HUB_REGISTRY_SEEDED retire`, stale `if_rev` → `HUB_REGISTRY_CONFLICT` with `rev: 28` (nothing committed)
  - `[false]` `[reject]` intent: the page does not filter discovery to unregistered devices — the hub's `GET /discovery` lists only devices no live Resource names (contract, Discovery); the page shows them as served
  - `[false]` `[reject]` intent: FR-1 equivalence is not shown — the page posts through the module to the same `POST /registry/resources` the CLI uses; the module test pins the forwarded body, and the hub owns the entry it writes

### 2026-12-10 — Review pass (follow-up)
- verdicts: 23 findings — high 0, medium 2, low 17, false 4, maybe-false 0
- findings:
  - `[low]` `[reject]` blind: an unrelated Registry change unlocks an unknown write — carried: the spec's chosen rule; a resubmitted edit/retire still carries its base `if_rev` and a repeated register meets `HUB_REGISTRY_NAME taken`
  - `[low]` `[reject]` blind: a reload loses the unknown-outcome hold — carried: same `if_rev`/name guards stop a double apply; persisting adds storage plumbing
  - `[low]` `[reject]` blind: "Use rev" can overwrite a concurrent Capability change — carried: only keys the operator changed are sent, and moving the base rev is the operator's explicit choice after seeing the conflict
  - `[low]` `[reject]` blind: a late success closes a different form opened after Cancel (`onClose` is the row's `setMode(null)`) — real (registry-forms.tsx:233, ResourceActions onClose), but needs Cancel on an in-flight write (≤25 s) and opening the other form before the answer; the fix adds a per-instance guard; the reopened same-target form is already held off by the in-flight entry
  - `[low]` `[reject]` blind: "Use this device" discards what was typed — carried: picking a device is the form's first step; carrying a draft across needs the form state lifted out of the form
  - `[low]` `[reject]` blind: an empty-string or multi-line Capability cannot round-trip, so any edit of such a Resource stops at the inline line error — carried: neither the CLI (`parseCap` refuses `key=`) nor this form can create one, and `tools/ci/devices.json` seeds no Capabilities
  - `[low]` `[reject]` blind: the form cannot change a stored string `"2"`/`"true"` into a number/boolean or register a string `"2"` — the intent fixes the parse rule as the CLI's `parseCap`, which has the same limit; a type syntax adds a format
  - `[low]` `[reject]` blind: Save with nothing changed sends only `if_rev` and meets `HUB_USAGE no-change` — real (contract: an edit must name `name`, `capabilities` or a refused key); the hub's refusal shows as given and nothing is lost, which is the intent's "never pre-judge a write the hub decides"
  - `[low]` `[reject]` blind: the board row does not show Capabilities to reconcile an unknown edit — reopening Edit prefills from the current streamed Resource (`formForResource`), which shows whether the patch applied once the rev moved; adding Capabilities to rows is new board surface
  - `[low]` `[patch]` blind: the register panel keeps the last chosen device's prefill after Cancel or success, so reopening starts from that device — registry-forms.tsx: `onClose` also resets `prefill` to `emptyForm()`; registry-forms.test "closing the register panel forgets the chosen device; reopening starts a fresh form" (fails with the reset removed)
  - `[low]` `[reject]` edge: an unrelated Registry change resolves an unknown write — carried, same as the blind row
  - `[low]` `[reject]` edge: a coded 500 after a committed write reads as a refusal — registry writes are not forwarded across hosts (routes.mjs `writeThrough` is local); a coded 500 after commit needs a hub handler bug (`HUB_API_ERROR`); the intent fixes "coded non-2xx → refused", and the resubmit meets `if_rev` conflict or name taken
  - `[low]` `[reject]` edge: a late success closes a reopened form — same root and reason as the blind late-success row
  - `[low]` `[reject]` edge: "Use this device" remounts and discards typed values — carried, same as the blind row
  - `[low]` `[reject]` edge: overlapping discovery reads can land out of order — carried: needs Read again during an in-flight read with replies reversed; read-only list the operator can re-read
  - `[low]` `[reject]` edge: "Use rev" after a concurrent change can overwrite it — carried, same as the blind row
  - `[medium]` `[patch]` verification gap: writable gating is not proven through the mounted page — deploy-hub-app.test "a stream that stops being live turns registry writes off on the mounted page; an open form keeps its values" (Register/Edit/Retire/Save off, reason shown, typed name kept, submit sends nothing); fails with `Board` passing `writable: true`
  - `[medium]` `[patch]` verification gap: unknown-outcome resolution is not proven against mounted-page rev updates — deploy-hub-app.test "an unknown edit on the mounted page holds Save until a stream frame moves the Registry rev; never resent" (504 `MDH_UNKNOWN` → held; status frame rev 9 → "The Registry changed", Save on, value kept, one POST); fails with the page passing a frozen `rev`
  - `[low]` `[patch]` intent: the matrix's journeys are exercised on the forms harness rather than submitted through the mounted board — same root as the mounted unknown-resolution gap; the new mounted test submits an edit through the board's own row
  - `[false]` `[reject]` intent: page → module → real hub refusals are not exercised together — carried: verified live after landing (seeded identity edit → `HUB_REGISTRY_SEEDED identity`, retire → `retire`, stale `if_rev` → `HUB_REGISTRY_CONFLICT`); tests are hermetic by the epic's rule
  - `[false]` `[reject]` intent: manual register offers only hosts `linux`/`mac`, not any host key — the hub's register accepts only `linux|mac` (contract, register); "any host key" applies to existing rows, and `ResourceActions` never checks the host
  - `[false]` `[reject]` intent: clicking "Register a resource" again while open re-reads discovery — each read is an explicit operator click opening the form; the intent forbids a poll, and none exists
  - `[false]` `[reject]` intent: `ProblemView`'s reuse by Hold actions is not demonstrated — the intent forbids Hold actions in this story (16.4); `postWrite` and `ProblemView` are exported for it

## Design Notes

- **Why the module now forwards `identity` on edit.** 15.3 dropped it silently, so an operator's identity edit would either be lost or need a page-side block — the page would then pre-judge what FR-2 makes the hub's call, and the AC "a seeded Resource's … identity edit shows the hub's refusal" could never hold. The hub refuses `identity` on every edit by presence (seeded `HUB_REGISTRY_SEEDED`, runtime `HUB_USAGE immutable`), so forwarding it can never change a Registry; it only surfaces the hub's answer. `kind`/`host` stay dropped: the form never offers them.
- **No `if_rev` on register.** The AC names edit and retire; the hub checks name and identity collisions at commit, and the CLI sends none by default.
- **Unknown outcome bound.** Registry writes are in the `write` class (25 s); AD-65's "bound plus 30 s" gives 55 s. A registry rev change is the board-side signal that something committed; the operator reads the board, the page does not guess which write it was.
- Golden: `parseCapabilities("nfc=true\nslots=2\nlabel=0123")` → `{nfc:true, slots:2, label:"0123"}`; `capabilityPatch({nfc:true, a:"x"}, {a:"y", b:1})` → `{nfc:null, a:"y", b:1}`; `prefillFromDevice({id:"192.168.1.9:5555", serial:"3A1", model:"Pixel 9", state:"device"}, "linux")` → `{kind:"phone", host:"linux", name:"pixel-9", model:"Pixel 9", serial:"3A1"}`.

## Verification

**Commands:**
- `cd <holocene worktree>/apps/web && node --require ./app/activity/test-css-loader.cjs --import tsx --test app/mobile-deploy-hub/*.test.ts app/mobile-deploy-hub/*.test.tsx` -- expected: all pass
- `cd <holocene worktree> && pnpm --filter @holocene/web test && pnpm --filter @holocene/web typecheck && pnpm --filter @holocene/api test` -- expected: 0 fail, exit 0
- `node --test tools/hub-api/contract.test.mjs` (this repo) -- expected: pass
- `gh run watch <Deploy Web/API and CI runs> --exit-status` (holocene) -- expected: success

## Auto Run Result

**Status:** done

**Summary:** The Holocene `/mobile-deploy-hub` board registers, edits and retires Resources. "Register a resource" re-reads `discovery` through the module when it opens (and on "Read again"), lists each unregistered device with model, serial and state, and offers "Use this device" (kind phone, the discovery host, model, serial, a slug name) or manual entry with kind, name, host, identity and Capabilities. Each registered row offers Edit (name, Capabilities as a merge patch, identity) and Retire, both sending `if_rev` from the rev the form opened at. Every refusal shows its problem fields as given and the form keeps what was typed; a `HUB_REGISTRY_CONFLICT` offers "Use rev N". A write in flight or with an unknown outcome is held above the forms until its answer, a Registry change, or 55 s. Writes are offered only while the board is writable. The module's edit body forwards `identity`, so a seeded Resource's identity edit shows the hub's `HUB_REGISTRY_SEEDED`. Belsky level: `postWrite` (ok / refused / unknown) and `ProblemView` serve every page write (16.4's Hold actions next), and every Registry Resource on any host key gets the same forms, seeded ones included, with the hub deciding refusals.

**Follow-up pass (this run):** independent four-layer review of holocene `3731b82..68244d7` plus this repo's contract change. Fixed in holocene `39507de`: the register panel forgets the chosen device on close; mounted-page tests now prove write gating on a stream leaving live and unknown-outcome resolution from a stream frame.

**Files changed (holocene, main `3731b82..39507de`; commits 0fe8716, 68244d7, 39507de):**
- `apps/web/app/mobile-deploy-hub/write-client.ts` (new) -- `postWrite` outcome classifier and `REGISTRY_PATHS`
- `apps/web/app/mobile-deploy-hub/registry-model.ts` (new) -- Capabilities parse/format/patch, register/edit/retire bodies, discovery parse, device prefill, unknown-outcome bound, problem lines
- `apps/web/app/mobile-deploy-hub/registry-forms.tsx` (new) -- `RegisterPanel` (prefill reset on close, 39507de), `EditForm`, `RetireForm`, `ResourceActions`, `ProblemView`, `useRegistryActions`
- `apps/web/app/mobile-deploy-hub/board-model.ts` -- Registry Resources keep `registered`, `seeded`, `seedMissing`, `identity`, `capabilities`, `retiredAt`
- `apps/web/app/mobile-deploy-hub/board-view.tsx`, `deploy-hub-app.tsx`, `deploy-hub.css` -- row actions and seeded note, register panel, success message, `rev` passed in
- `apps/web/app/mobile-deploy-hub/fixtures.ts`, `write-client.test.ts`, `registry-model.test.ts`, `registry-forms.test.tsx`, `deploy-hub-app.test.tsx` -- matrix rows; mounted register, row wiring, write gating and unknown resolution
- `apps/api/src/mobile-deploy-hub.ts`, `.test.ts` -- edit forwards validated `identity`

**Files changed (mobile-deploy-hub, story branch):** `docs/hub-api-contract.md` (module section: an edit forwards `name`, `capabilities` and `identity`), `tools/hub-api/contract.test.mjs` (pin), this spec.

**Review (follow-up pass):** 23 findings (blind 10, edge 6, verification gap 2, intent 5). Patched 3 entries: medium 2 (mounted-page proof of write gating; mounted-page proof of unknown-outcome resolution, with the intent layer's isolated-harness row grouped into it), low 1 (register prefill survived close). Deferred 0. Rejected 13 low — 9 carried from the first pass with unchanged reasons (unrelated rev change ×2, reload, Use rev overlap ×2, device prefill replacing a draft ×2, empty/multi-line Capabilities, discovery read order) and 4 new: a late success closing a form opened after Cancel (×2 rows; rare, needs an instance guard), string/number Capability types (the intent's CLI parse rule), a no-change Save meeting `HUB_USAGE no-change` (the hub's refusal shows; never pre-judged), Capabilities not shown on rows (Edit prefills from the streamed Resource); and a coded 500 after a committed write reading as refused (needs a hub handler bug; intent's classification; `if_rev`/name guards). Rejected 4 false (live refusals verified on the first pass; hub register accepts only linux/mac; re-reading discovery is an explicit click, not a poll; Hold reuse is 16.4).

**Follow-up review recommended:** no. This is a follow-up pass and it patched no `high` (patched entries by verdict: high 0, medium 2, low 1); the work has converged.

**Verification (follow-up pass):**
- focused `app/mobile-deploy-hub/*`: 55/55 pass; `pnpm --filter @holocene/web test`: 245/245 pass; `pnpm --filter @holocene/web typecheck`: exit 0; `pnpm --filter @holocene/api test`: 942 pass, 0 fail (2 skipped) — in a fresh holocene worktree after building the workspace packages
- mutation checks: `Board` passing `writable: true` fails the mounted gating test; a frozen `rev={8}` fails the mounted unknown-resolution test; dropping the prefill reset fails the register reopen test
- holocene CI and Deploy Web/API on 39507de: success (48501897982, 48501897980)
- `node --test tools/hub-api/contract.test.mjs` (this repo): 39/39 pass
- first pass (unchanged): live module refusals verified (seeded `s24` identity edit → `HUB_REGISTRY_SEEDED identity`; retire → `retire`; stale `if_rev` → `HUB_REGISTRY_CONFLICT`)

**Residual risks:**
- No signed-in browser run of the forms yet; the 2 s board update and the under-1-minute register-to-leasable check are Story 16.6's operator check.
- A late success after Cancel can close a different form opened on the same row (rejected low; rare).
- An unknown-outcome hold lives in page state: a reload forgets it (repeats are still stopped by `if_rev` and name checks).
- Capabilities whose string value is empty or spans lines cannot be edited through the textarea (none can be created by the CLI or this form).
