// Only a successful same-run Play receipt joined to the retained, digest-checked bundle can skip Play.
import { readdir, readFile, copyFile } from 'node:fs/promises';
import { join, basename, relative, isAbsolute } from 'node:path';
import { sha256File } from './receipt.mjs';
import { digestOf, bundleFileName } from './play.mjs';

export async function recoverPlay({ config, env, manifest, target }) {
  if (config.dryRun || !config.play || !env.GITHUB_RUN_ID || !/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT ?? '') || Number(env.GITHUB_RUN_ATTEMPT) < 2) return null;
  if (!/^\d+$/.test(String(env.GITHUB_RUN_ID))) throw new Error('HUB_PLAY_RECOVERY_REFUSED invalid run id');
  const root = join(config.out, `recovery-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`);
  const entries = await readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
  const candidates = names.filter(name => /^play-recovery-\d+$/.test(name)).map(name => ({ name, receiptDir: join(root, name), bundleDir: join(root, name) }));
  if (!candidates.length && names.includes('android-out') && !names.includes('play-bundle')) {
    let legacy;
    try { legacy = JSON.parse(await readFile(join(root, 'android-out', 'hub-receipt-android-play.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('HUB_PLAY_RECOVERY_REFUSED invalid prior Play receipt'); }
    if (!legacy || legacy.outcome === 'failure') return null;
    throw new Error('HUB_PLAY_RECOVERY_REFUSED retained Play bundle is missing');
  }
  if (!candidates.length && (names.includes('android-out') || names.includes('play-bundle'))) candidates.push({ name: 'legacy', receiptDir: join(root, 'android-out'), bundleDir: join(root, 'play-bundle') });
  if (!candidates.length) return null; // No commit proof: normal Play code-block protection remains authoritative.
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
    recovered.push({ receipt, file: join(candidate.bundleDir, name), digest, attempt, candidate: candidate.name, directory: candidate.receiptDir });
  }
  if (recovered.some(item => item.digest.sha256 !== recovered[0].digest.sha256)) throw new Error('HUB_PLAY_RECOVERY_REFUSED conflicting prior committed bundles');
  return recovered.sort((a, b) => b.attempt - a.attempt)[0];
}

export async function retainedReleaseAssets(recovery, config, env, assets, appReceiptName = null) {
  // Only new attempt-bound artifacts retain the prior Android outputs. Legacy bundles can still
  // recover Play, but cannot prove device-asset custody after a partial Release.
  if (recovery.candidate === 'legacy') return assets;
  const root = recovery.directory;
  let android;
  try { android = JSON.parse(await readFile(join(root, 'hub-receipt-android.json'), 'utf8')); }
  catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing Android receipt'); }
  if (android.lane !== 'android' || android.outcome !== 'success' || android.dry_run !== false || android.repo !== env.GITHUB_REPOSITORY || String(android.run_id) !== String(env.GITHUB_RUN_ID) || String(android.run_attempt) !== String(recovery.attempt) || android.sha !== config.buildSha || android.version !== config.version || String(android.android_code) !== String(config.androidCode)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED Android receipt does not match Play commit');
  const result = [];
  for (const asset of assets) {
    const rel = relative(join(config.out, 'android'), asset);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED invalid asset path');
    const prior = join(root, rel);
    const expected = android.artifacts?.find(item => item.name === basename(asset));
    if (rel === appReceiptName) {
      let appReceipt;
      try { appReceipt = JSON.parse(await readFile(prior, 'utf8')); } catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED invalid app receipt'); }
      if ((appReceipt.version && appReceipt.version !== config.version) || (appReceipt.version_code !== undefined && String(appReceipt.version_code) !== String(config.androidCode))) throw new Error('HUB_RELEASE_RECOVERY_REFUSED app receipt version mismatch');
    } else if (/\.apk$/i.test(asset) && !expected) {
      // Edition APKs carry their own receipt, whose artifact name and digest bind the bytes.
      const editionName = rel.split('/')[1];
      let edition;
      try { edition = JSON.parse(await readFile(join(root, `hub-receipt-android-edition-${editionName}.json`), 'utf8')); } catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing edition receipt'); }
      if (edition.repo !== android.repo || String(edition.run_id) !== String(android.run_id) || String(edition.run_attempt) !== String(android.run_attempt) || edition.sha !== android.sha || edition.outcome !== 'success') throw new Error('HUB_RELEASE_RECOVERY_REFUSED unrelated edition receipt');
      const proof = edition.artifacts?.find(item => item.name === basename(asset));
      if (!proof || await sha256File(prior) !== proof.sha256) throw new Error('HUB_RELEASE_RECOVERY_REFUSED edition digest mismatch');
    } else if (/\.apk$/i.test(asset) && await sha256File(prior) !== expected.sha256) throw new Error('HUB_RELEASE_RECOVERY_REFUSED APK digest mismatch');
    else if (!/\.apk$/i.test(asset)) await readFile(prior); // retain exact receipt bytes from this attempt
    result.push(prior);
  }
  return result;
}

export async function stageRecoveredPlay(recovery, out, artifact) {
  await copyFile(recovery.file, join(out, basename(artifact)));
}
