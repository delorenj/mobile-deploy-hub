import { checkRun, callerReader } from './gate.mjs';
import { loadPolicy } from '../lib/policy.mjs';
import { inspectApple } from '../lib/store-review.mjs';

// This is inspection only. No journal, verifier, hooks, plan, edit or writer is reachable here.
// No production submission command exists; the state-machine module is a fixture-backed checkpoint.
export async function storeInspect(config, { env = process.env, reader, log = console.log } = {}) {
  const { policy } = loadPolicy();
  if (!config.dryRun || config.play || config.playListing || config.playReadback || config.testflight || config.platform === 'android') throw new Error('HUB_STORE_REVIEW_REFUSED inspect requires dry run, iOS, and no deploy lanes');
  const { app } = checkRun({ policy, config, env, read: callerReader(config, env) });
  if (!app.ios) throw new Error('HUB_STORE_REVIEW_REFUSED app has no iOS policy');
  const bundle = app.ios.store_bundle ?? app.ios.bundle;
  const result = await inspectApple({ bundle, version: config.iosVersion, build: config.iosBuild }, reader ? { reader } : {});
  log(`HUB_STORE_REVIEW_INSPECT ${JSON.stringify(result)}`);
  return result;
}
