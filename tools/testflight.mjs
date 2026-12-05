#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { recoverTestflight } from './ci/recovery.mjs';

// A JSON request is an evidence locator, never a policy, command or credential.
export async function testflightMain(argv, { recover = recoverTestflight, log = console.log, error = console.error, options = {} } = {}) {
  if (argv.length !== 2 || argv[0] !== 'recover') {
    error('usage: node tools/testflight.mjs recover /absolute/recovery-request.json');
    return 2;
  }
  try {
    const request = JSON.parse(readFileSync(argv[1], 'utf8'));
    const allowed = ['repo', 'runId', 'attempt', 'reviewedSha', 'adapter', 'files', 'executorRelease', 'appDir', 'artifacts', 'receiptDir'];
    if (!request || Array.isArray(request) || Object.keys(request).some(k => !allowed.includes(k))) throw new Error('unknown recovery request key');
    const result = await recover(request, options);
    log(`HUB_TESTFLIGHT_RECOVERY ${JSON.stringify(result)}`);
    return ['assigned', 'already_assigned'].includes(result.outcome) ? 0 : 3;
  } catch (cause) {
    error(`HUB_TESTFLIGHT_RECOVERY_REFUSED ${cause.message}`);
    return 1;
  }
}

// Installed front doors are often symlinks; compare real paths, not file:// argv.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await testflightMain(process.argv.slice(2));
