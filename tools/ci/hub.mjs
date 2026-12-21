#!/usr/bin/env node
// Mobile Deploy Hub tool. The reusable workflow (.github/workflows/mobile-deploy.yml) calls one command per job
// through actions/hub; the same commands run locally from an app checkout. Design: docs/design-hub-v1.1.md.
//
//   gate           Linux, first: the policy (tools/ci/policy.json) on this run, the caller, the Mac's link, the S26,
//                  the build directory's write probe; decides the iPad lane (run, or skipped: offline or metered)
//   preflight-ios  Mac, no checkout: signing, profile, disk; the iPad's version, or unreachable (pending)
//   plan           Linux: the Play access probe (--play runs), the S26 (away is pending), the event contract,
//                  downgrade guards, the bump (real: commit, tag, atomic push to main) and inflight.json
//   android        Linux: build and check the APK, stage it for deliver, Quickdrop (real), install on the S26 or pending
//   play           AAB to Play (real --play runs only); the upload is checked byte for byte against Play's own sha256,
//                  and the exact AAB is retained (the private Release, else a run artifact)
//   play-readback  read-only proof of what Play serves for one versionCode: the bundle listing and the Google-generated
//                  universal APK, downloaded as a run artifact; an edit is opened and deleted again, never committed
//   play-listing   the Play store listing from the repo (store/play/listing.json): images by sha256 and text, a diff on
//                  a dry run, delete + upload + validate + commit on a real one; never touches a track or a bundle
//   release        the private GitHub Release vX.Y.Z (real runs only, after the build checks)
//   ios-export     Linux half (Tower): Godot's Xcode projects, handed to the Mac as a delta
//   ios            Mac: the app's ios.device build, export, IPA checks, outbox, install on the iPad or pending
//   deliver        Linux: the build directory on S3 (versioned objects, manifest.plist, latest.json, pages), retention
//   evidence-retain / evidence-restore  the android job's recovery evidence on big-chungus's disk (lib/run-evidence.mjs)
//   announce       the event (real) or `bb-emit --check` of it (dry run), with statuses and download links
//
// Hooks come from the app's committed manifest and run under bash in the app root. Nothing here reads a hook, a ref
// or a command from an event payload, and no rule comes from an input: the policy is the file at the hub tag. Inside
// a workflow job every command first checks that the run was started by the app's own deploy.yml (checkCallerRef),
// so a second workflow that `uses:` this action or the reusable workflow does nothing.
import { android, play, release, releaseArguments } from './commands/android.mjs';
import { announce } from './commands/announce.mjs';
import { deliver, mergeLatest } from './commands/deliver.mjs';
import { checkManifest, checkRun, gate } from './commands/gate.mjs';
import { ios, iosExport, keepInOutbox, newerOnDevice } from './commands/ios.mjs';
import { plan, preflightIos, sampleEvent } from './commands/plan.mjs';
import { playListing } from './commands/play-listing.mjs';
import { playReadback } from './commands/readback.mjs';
import { storeInspect } from './commands/store-inspect.mjs';
import { checkCallerRef } from './lib/caller.mjs';
import { parseConfig } from './lib/config.mjs';
import { loadPolicy } from './lib/policy.mjs';
import { restore as restoreEvidence, retain as retainEvidence } from './lib/run-evidence.mjs';

import { isEntry } from './lib/entry.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
export { android, announce, checkManifest, checkRun, deliver, gate, ios, iosExport, keepInOutbox, mergeLatest, newerOnDevice, plan, play, playListing, playReadback, preflightIos, release, releaseArguments, sampleEvent };

export async function main(argv = process.argv.slice(2), env = process.env) {
  // Recovery evidence lives on big-chungus (lib/run-evidence.mjs), never in GitHub artifact storage.
  const evidence = { 'evidence-retain': true, 'evidence-restore': true };
  if (evidence[argv[0]]) {
    checkCallerRef({ policy: loadPolicy().policy, env });
    const out = env.HUB_OUT || join(env.RUNNER_TEMP || tmpdir(), 'hub-out');
    if (argv[0] === 'evidence-retain') return retainEvidence({ env, kind: env.HUB_EVIDENCE, from: join(out, 'android') });
    return restoreEvidence({ env, into: join(out, `recovery-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`) });
  }
  const config = parseConfig(argv, env);
  checkCallerRef({ policy: loadPolicy().policy, env });
  const commands = { gate, 'preflight-ios': preflightIos, plan, android, play, release, 'ios-export': iosExport, ios, deliver, announce, 'play-readback': playReadback, 'play-listing': playListing, 'store-inspect': storeInspect };
  return commands[config.command](config, { env });
}

if (isEntry(import.meta.url)) {
  main().catch(error => {
    const [first, ...rest] = error.message.split('\n');
    console.error(`::error::${first}`);
    if (rest.length > 0) console.error(rest.join('\n'));
    process.exitCode = 1;
  });
}
