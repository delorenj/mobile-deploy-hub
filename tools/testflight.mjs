#!/usr/bin/env node
// Operator front door for a failed TestFlight delivery. Never uploads or bumps.
import { recoverTestflight, reviewedExecutor } from './ci/recovery.mjs';

const [repo, runId, attempt, artifactId, reviewedSha, archive, evidenceDir, receiptDir, gateId, gateArchive, planId, planArchive, ...rest] = process.argv.slice(2);
const hasExport = rest[0] === '--ios-receipt';
const [exportId, exportArchive, ...files] = hasExport ? rest.slice(1) : [null, null, ...rest];
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  if (!repo || !runId || !attempt || !artifactId || !reviewedSha || !archive || !evidenceDir || !receiptDir || !gateId || !gateArchive || !planId || !planArchive || (hasExport && (!exportId || !exportArchive)) || !files.length) {
    console.error('usage: node tools/testflight.mjs owner/repo RUN_ID ATTEMPT IOS_OUT_ID REVIEWED_APP_SHA IOS_OUT_ZIP EVIDENCE_DIR RECEIPT_DIR GATE_ID GATE_ZIP PLAN_ID PLAN_ZIP [--ios-receipt EXPORT_ID EXPORT_ZIP] tools/file.mjs [more reviewed files...]');
    process.exitCode = 2;
  } else {
    // Inputs are validated against the authenticated Actions run, accepted
    // caller, installed policy and original receipt before any hook runs.
    // The executor is created lazily after validation so invalid evidence
    // never executes code or creates a checkout.
    let executor;
    const get = () => executor ??= reviewedExecutor({ appDir: process.cwd(), originalSha: sourceSha, reviewedSha, files, evidenceDir });
    let sourceSha;
    recoverTestflight({
      repo, runId, attempt: Number(attempt), artifactId: Number(artifactId), reviewedSha,
      artifactArchive: archive, files, appDir: process.cwd(), evidenceDir, receiptDir,
      evidenceArtifacts: { 'gate-out': { id: Number(gateId), archive: gateArchive }, 'plan-out': { id: Number(planId), archive: planArchive }, ...(hasExport ? { 'ios-receipt': { id: Number(exportId), archive: exportArchive } } : {}) },
      state: args => { sourceSha = args.originalSha; return get().state(args); },
      assign: args => get().assign(args),
    }).then(result => {
      console.log(`HUB_TESTFLIGHT_RECOVERY ${result.outcome} ${result.receipt}`);
      if (result.outcome !== 'assigned') process.exitCode = 1;
    }).catch(error => { console.error(`HUB_TESTFLIGHT_RECOVERY_REFUSED ${error.message}`); process.exitCode = 1; })
      .finally(() => executor?.cleanup());
  }
}
