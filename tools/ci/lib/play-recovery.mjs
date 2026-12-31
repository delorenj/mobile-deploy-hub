// Only a successful same-run Play receipt joined to the retained, digest-checked bundle can skip Play.
import { readdir, readFile, copyFile } from 'node:fs/promises';
import { join, basename, relative, isAbsolute } from 'node:path';
import { sha256File } from './receipt.mjs';
import { digestOf, bundleFileName } from './play.mjs';
import { loadPolicy, requiredPlayTracksOf } from './policy.mjs';

const canonicalId = value => {
  if (typeof value === 'string') return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? value : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return `${value}`;
  return null;
};

export async function recoverPlayIntent({ config, env, manifest, target, tracks }) {
  const attempt = canonicalId(env.GITHUB_RUN_ATTEMPT), run = canonicalId(env.GITHUB_RUN_ID), code = canonicalId(config.androidCode);
  if (!attempt || !run || !code || Number(attempt) < 2) throw new Error('HUB_PLAY_RECOVERY_REFUSED invalid intent identity');
  const root = join(config.out, `recovery-${run}-${attempt}`);
  const entries = await readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const names = entries.filter(e => e.isDirectory() && /^play-intent-[1-9]\d*$/.test(e.name)).map(e => e.name);
  if (!names.length) return null; // Only a fresh Play listing can establish that uploading is safe.
  const name = bundleFileName(manifest.project.slug, config.version, config.androidCode);
  const recovered = [];
  for (const candidate of names) {
    const dir = join(root, candidate);
    let intent, bytes, recorded;
    try {
      intent = JSON.parse(await readFile(join(dir, 'play-intent.json'), 'utf8'));
      bytes = await readFile(join(dir, name));
      recorded = (await readFile(join(dir, `${name}.sha256`), 'utf8')).trim();
    } catch { throw new Error('HUB_PLAY_RECOVERY_REFUSED incomplete transaction intent'); }
    const prior = canonicalId(intent.run_attempt), digest = digestOf(bytes);
    if (intent.schema !== 1 || intent.state !== 'prepared_unknown' || intent.repo !== env.GITHUB_REPOSITORY || canonicalId(intent.run_id) !== run || !prior || Number(prior) >= Number(attempt) || candidate !== `play-intent-${prior}` || intent.dispatch_sha !== env.GITHUB_SHA || !config.buildSha || intent.build_sha !== config.buildSha || intent.version !== config.version || canonicalId(intent.versionCode) !== code || intent.package !== target.package || JSON.stringify(intent.tracks) !== JSON.stringify(tracks) || intent.bundle?.name !== name || intent.bundle.bytes !== digest.bytes || intent.bundle.sha256 !== digest.sha256 || recorded !== `${digest.sha256}  ${name}`) throw new Error('HUB_PLAY_RECOVERY_REFUSED transaction intent does not match this run and bundle');
    recovered.push({ intent, file: join(dir, name), digest, attempt: Number(prior), candidate, directory: dir });
  }
  if (recovered.some(item => item.digest.sha256 !== recovered[0].digest.sha256 || item.digest.bytes !== recovered[0].digest.bytes)) throw new Error('HUB_PLAY_RECOVERY_REFUSED conflicting prior transaction intents');
  return recovered.sort((a, b) => b.attempt - a.attempt)[0];
}

export async function recoverPlay({ config, env, manifest, target }) {
  if (config.dryRun || !config.play || !env.GITHUB_RUN_ID || !env.GITHUB_RUN_ATTEMPT) return null;
  const runId = canonicalId(env.GITHUB_RUN_ID), currentAttempt = canonicalId(env.GITHUB_RUN_ATTEMPT), code = canonicalId(config.androidCode);
  if (!runId || !currentAttempt || !code) throw new Error('HUB_PLAY_RECOVERY_REFUSED invalid run identity or code');
  if (Number(currentAttempt) < 2) return null;
  const root = join(config.out, `recovery-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`);
  const entries = await readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
  const candidates = names.filter(name => /^play-recovery-\d+$/.test(name)).map(name => ({ name, receiptDir: join(root, name), bundleDir: join(root, name) }));
  const required = requiredPlayTracksOf(loadPolicy().policy.apps[env.GITHUB_REPOSITORY]);
  // A failed required-track upload keeps its bundle (play-bundle) with no commit receipt: its transaction intent decides the
  // rerun (priorPlay), so a bare play-bundle there is neither proof of a commit nor a reason to refuse.
  if (!candidates.length && required) return null;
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
    const attemptText = canonicalId(receipt.run_attempt);
    const attempt = attemptText ? Number(attemptText) : null;
    const valid = receipt.lane === 'android-play' && receipt.outcome === 'success' && receipt.dry_run === false
      && receipt.repo === env.GITHUB_REPOSITORY && canonicalId(receipt.run_id) === runId
      && attempt !== null && attempt < Number(currentAttempt)
      && (candidate.name === 'legacy' || candidate.name === `play-recovery-${attemptText}`) && receipt.dispatch_sha === env.GITHUB_SHA
      && receipt.version === config.version && canonicalId(receipt.android_code) === code
      && (!config.buildSha || receipt.sha === config.buildSha)
      && play?.package === target.package && play.track === config.track && canonicalId(play.versionCode) === code
      && play.bundle?.name === name
      && /^[0-9a-f]{64}$/.test(play.bundle.sha256 ?? '') && play.bundle.play_sha256 === play.bundle.sha256;
    if (!valid) throw new Error('HUB_PLAY_RECOVERY_REFUSED prior Play commit receipt does not match this run, attempt, package, track and plan');
    if (play.state === 'reconciled') {
      const prior = canonicalId(play.prior_attempt);
      let intentBytes, intent;
      try { intentBytes = await readFile(join(candidate.receiptDir, 'play-intent.json')); intent = JSON.parse(intentBytes); }
      catch { throw new Error('HUB_PLAY_RECOVERY_REFUSED missing or invalid reconciled intent'); }
      const tracks = play.tracks;
      if (!required || play.uploaded !== false || Object.hasOwn(play, 'edit') || !prior || Number(prior) >= attempt
          || play.intent_sha256 !== digestOf(intentBytes).sha256
          || intent.schema !== 1 || intent.state !== 'prepared_unknown' || intent.repo !== env.GITHUB_REPOSITORY
          || canonicalId(intent.run_id) !== runId || canonicalId(intent.run_attempt) !== prior
          || intent.dispatch_sha !== env.GITHUB_SHA || intent.build_sha !== config.buildSha || intent.version !== config.version
          || canonicalId(intent.versionCode) !== code || intent.package !== target.package
          || JSON.stringify(intent.tracks) !== JSON.stringify(required) || intent.bundle?.name !== name
          || intent.bundle.bytes !== play.bundle.bytes || intent.bundle.sha256 !== play.bundle.sha256
          || play.availability !== 'confirmed_published' || !Array.isArray(tracks) || tracks.length !== required.length
          || tracks.some((item, i) => item.track !== required[i] || canonicalId(item.versionCode) !== code || item.observed_status !== 'completed' || item.lifecycle !== 'RELEASE_LIFECYCLE_STATE_PUBLISHED' || item.availability !== 'confirmed_published')
          || !['release', 'big-chungus'].includes(play.retained?.via) || play.retained.name !== name || play.retained.sha256_file !== `${name}.sha256`) throw new Error('HUB_PLAY_RECOVERY_REFUSED invalid reconciled Play evidence');
    } else {
      const hasPublication = Object.hasOwn(play, 'tracks');
      if (play.state !== undefined || typeof play.edit !== 'string' || !play.edit.length
          || ['uploaded', 'prior_attempt', 'intent_sha256'].some(key => Object.hasOwn(play, key))
          || (required && hasPublication && (play.availability !== 'confirmed_published' || !Array.isArray(play.tracks)
            || play.tracks.length !== required.length || play.tracks.some((item, i) => item.track !== required[i]
              || canonicalId(item.versionCode) !== code || item.observed_status !== 'completed'
              || item.lifecycle !== 'RELEASE_LIFECYCLE_STATE_PUBLISHED' || item.availability !== 'confirmed_published')))) {
        throw new Error('HUB_PLAY_RECOVERY_REFUSED invalid Play commit state');
      }
    }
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

// What an earlier attempt of this run left for its Play upload; the android lane and the play command must agree on it.
// `committed` is a finished upload, reused with its own receipts as they are, so a Release that attempt half published still
// matches byte for byte. A required-track app counts as finished only once every track was confirmed; short of that its
// `intent` sends the play command back to Play (reconcileRequired) before anything is uploaded again.
export async function priorPlay({ config, env, manifest, target, tracks = null }) {
  const committed = await recoverPlay({ config, env, manifest, target });
  if (!tracks) return { committed, intent: null };
  if (committed?.receipt.play.availability === 'confirmed_published') return { committed, intent: null };
  return { committed: null, intent: Number(env.GITHUB_RUN_ATTEMPT || 1) > 1 ? await recoverPlayIntent({ config, env, manifest, target, tracks }) : null };
}

export async function retainedReleaseAssets(recovery, config, env, assets, appReceiptName = null) {
  if (recovery.candidate === 'legacy') throw new Error('HUB_RELEASE_RECOVERY_REFUSED retained device build is unavailable');
  const root = recovery.directory;
  let android;
  try { android = JSON.parse(await readFile(join(root, 'hub-receipt-android.json'), 'utf8')); }
  catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing Android receipt'); }
  if (android.lane !== 'android' || android.outcome !== 'success' || android.dry_run !== false || android.repo !== env.GITHUB_REPOSITORY || canonicalId(android.run_id) !== canonicalId(env.GITHUB_RUN_ID) || canonicalId(android.run_attempt) !== canonicalId(recovery.attempt) || android.sha !== config.buildSha || android.version !== config.version || canonicalId(android.android_code) !== canonicalId(config.androidCode)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED Android receipt does not match Play commit');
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
      if (edition.lane !== `android-edition-${editionName}` || edition.dry_run !== false || edition.repo !== android.repo || !canonicalId(edition.run_id) || canonicalId(edition.run_id) !== canonicalId(android.run_id) || !canonicalId(edition.run_attempt) || canonicalId(edition.run_attempt) !== canonicalId(android.run_attempt) || edition.sha !== android.sha || edition.version !== config.version || canonicalId(edition.android_code) !== canonicalId(config.androidCode) || edition.outcome !== 'success') throw new Error('HUB_RELEASE_RECOVERY_REFUSED unrelated edition receipt');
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
