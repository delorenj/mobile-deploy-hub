// Earlier successful Play receipts and retained bytes are downloaded by the Android job into recovery/<artifact>/.
// A retained file without the matching successful receipt is never evidence of a committed edit.
import { readdir, readFile, copyFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { digestOf, bundleFileName } from './play.mjs';

export async function recoverPlay({ config, env, manifest, target }) {
  if (config.dryRun || !config.play || !env.GITHUB_RUN_ID || !/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT ?? '') || Number(env.GITHUB_RUN_ATTEMPT) < 2) return null;
  const root = join(config.out, 'recovery');
  const entries = await readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const candidates = entries.filter(entry => entry.isDirectory() && /^play-recovery-\d+$/.test(entry.name));
  if (!candidates.length) return null;
  if (candidates.length !== 1) throw new Error('HUB_PLAY_RECOVERY_REFUSED ambiguous prior recovery artifacts');
  const directory = join(root, candidates[0].name);
  let receipt;
  try { receipt = JSON.parse(await readFile(join(directory, 'hub-receipt-android-play.json'), 'utf8')); }
  catch { throw new Error('HUB_PLAY_RECOVERY_REFUSED missing or invalid Play commit receipt'); }
  const play = receipt?.play;
  const attempt = Number(receipt.run_attempt);
  const name = bundleFileName(manifest.project.slug, config.version, config.androidCode);
  const valid = receipt.lane === 'android-play' && receipt.outcome === 'success' && receipt.dry_run === false
    && receipt.repo === env.GITHUB_REPOSITORY && String(receipt.run_id) === String(env.GITHUB_RUN_ID)
    && Number.isSafeInteger(attempt) && attempt > 0 && attempt < Number(env.GITHUB_RUN_ATTEMPT)
    && candidates[0].name === `play-recovery-${attempt}` && receipt.dispatch_sha === env.GITHUB_SHA
    && receipt.version === config.version && String(receipt.android_code) === String(config.androidCode)
    && play?.package === target.package && play.track === config.track && String(play.versionCode) === String(config.androidCode)
    && typeof play.edit === 'string' && play.edit.length > 0 && play.bundle?.name === name
    && /^[0-9a-f]{64}$/.test(play.bundle.sha256 ?? '') && play.bundle.play_sha256 === play.bundle.sha256;
  if (!valid) throw new Error('HUB_PLAY_RECOVERY_REFUSED prior Play commit receipt does not match this run, attempt, package, track and plan');
  let bytes, recorded;
  try { bytes = await readFile(join(directory, basename(name))); recorded = (await readFile(join(directory, `${name}.sha256`), 'utf8')).trim(); }
  catch { throw new Error('HUB_PLAY_RECOVERY_REFUSED retained Play bundle or digest is missing'); }
  const digest = digestOf(bytes);
  if (digest.sha256 !== play.bundle.sha256 || digest.bytes !== play.bundle.bytes || recorded !== `${digest.sha256}  ${name}`) throw new Error('HUB_PLAY_RECOVERY_REFUSED retained Play bundle digest or size mismatch');
  return { receipt, file: join(directory, name), digest };
}

export async function stageRecoveredPlay(recovery, out, artifact) {
  await copyFile(recovery.file, join(out, basename(artifact)));
}
