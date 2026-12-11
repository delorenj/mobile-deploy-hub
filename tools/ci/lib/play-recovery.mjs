// Only a successful same-run Play receipt joined to the retained, digest-checked bundle can skip Play.
import { readdir, readFile, copyFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { digestOf, bundleFileName } from './play.mjs';

export async function recoverPlay({ config, env, manifest, target }) {
  if (config.dryRun || !config.play || !env.GITHUB_RUN_ID || !/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT ?? '') || Number(env.GITHUB_RUN_ATTEMPT) < 2) return null;
  if (!/^\d+$/.test(String(env.GITHUB_RUN_ID))) throw new Error('HUB_PLAY_RECOVERY_REFUSED invalid run id');
  const root = join(config.out, `recovery-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`);
  const entries = await readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
  const candidates = names.filter(name => /^play-recovery-\d+$/.test(name)).map(name => ({ name, receiptDir: join(root, name), bundleDir: join(root, name) }));
  if (!candidates.length && (names.includes('android-out') || names.includes('play-bundle'))) candidates.push({ name: 'legacy', receiptDir: join(root, 'android-out'), bundleDir: join(root, 'play-bundle') });
  if (!candidates.length) throw new Error('HUB_PLAY_RECOVERY_REFUSED no prior evidence: cannot establish whether Play already committed');
  const name = bundleFileName(manifest.project.slug, config.version, config.androidCode);
  const recovered = [];
  for (const candidate of candidates) {
    let receipt;
    try { receipt = JSON.parse(await readFile(join(candidate.receiptDir, 'hub-receipt-android-play.json'), 'utf8')); }
    catch { throw new Error('HUB_PLAY_RECOVERY_REFUSED missing or invalid Play commit receipt'); }
    const play = receipt?.play;
    const attempt = Number(receipt.run_attempt);
    const valid = receipt.lane === 'android-play' && receipt.outcome === 'success' && receipt.dry_run === false
      && receipt.repo === env.GITHUB_REPOSITORY && String(receipt.run_id) === String(env.GITHUB_RUN_ID)
      && Number.isSafeInteger(attempt) && attempt > 0 && attempt < Number(env.GITHUB_RUN_ATTEMPT)
      && (candidate.name === 'legacy' || candidate.name === `play-recovery-${attempt}`) && receipt.dispatch_sha === env.GITHUB_SHA
      && receipt.version === config.version && String(receipt.android_code) === String(config.androidCode)
      && (!config.buildSha || receipt.sha === config.buildSha)
      && play?.package === target.package && play.track === config.track && String(play.versionCode) === String(config.androidCode)
      && typeof play.edit === 'string' && play.edit.length > 0 && play.bundle?.name === name
      && /^[0-9a-f]{64}$/.test(play.bundle.sha256 ?? '') && play.bundle.play_sha256 === play.bundle.sha256;
    if (!valid) throw new Error('HUB_PLAY_RECOVERY_REFUSED prior Play commit receipt does not match this run, attempt, package, track and plan');
    let bytes, recorded;
    try { bytes = await readFile(join(candidate.bundleDir, basename(name))); recorded = (await readFile(join(candidate.bundleDir, `${name}.sha256`), 'utf8')).trim(); }
    catch { throw new Error('HUB_PLAY_RECOVERY_REFUSED retained Play bundle or digest is missing'); }
    const digest = digestOf(bytes);
    if (digest.sha256 !== play.bundle.sha256 || digest.bytes !== play.bundle.bytes || recorded !== `${digest.sha256}  ${name}`) throw new Error('HUB_PLAY_RECOVERY_REFUSED retained Play bundle digest or size mismatch');
    recovered.push({ receipt, file: join(candidate.bundleDir, name), digest, attempt });
  }
  if (recovered.some(item => item.digest.sha256 !== recovered[0].digest.sha256)) throw new Error('HUB_PLAY_RECOVERY_REFUSED conflicting prior committed bundles');
  return recovered.sort((a, b) => b.attempt - a.attempt)[0];
}

export async function stageRecoveredPlay(recovery, out, artifact) {
  await copyFile(recovery.file, join(out, basename(artifact)));
}
