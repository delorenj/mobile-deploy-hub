// Restore only the original APK of an earlier attempt, joined to a GitHub Release and its Android receipt.
// A Release without this evidence is not authority to rebuild over or adopt somebody else's version.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { editionApkName, editionLane } from './editions.mjs';
import { editionsOf } from './manifest.mjs';
import { plannedNotes, notesText } from './release-notes.mjs';
import { accessFor } from './access.mjs';
import { hubRef, policyDigest, sha256File } from './receipt.mjs';

const id = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? value : null;
const sha = value => /^[0-9a-f]{64}$/.test(value ?? '');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function recoverRelease({ config, env, manifest, policy, staging = null, invoke = (args, output) => {
  const fd = output ? openSync(output, 'w', 0o600) : null;
  try { return spawnSync('gh', args, { cwd: config.cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024, ...(fd === null ? {} : { stdio: ['ignore', fd, 'pipe'] }) }); }
  finally { if (fd !== null) closeSync(fd); }
} }) {
  if (config.dryRun || !policy.delivery.release || Number(env.GITHUB_RUN_ATTEMPT || 1) < 2) return null;
  if (!id(env.GITHUB_RUN_ID) || !id(env.GITHUB_RUN_ATTEMPT) || !id(String(config.androidCode)) || !/^[0-9a-f]{40}$/i.test(config.buildSha ?? '') || !/^[0-9a-f]{40}$/i.test(env.GITHUB_SHA ?? '') || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY ?? '') || !env.GH_TOKEN) throw new Error('HUB_RELEASE_RECOVERY_REFUSED invalid run identity, plan or token');
  const repo = env.GITHUB_REPOSITORY;
  const plannedTag = config.releaseTag;
  if (!plannedTag) throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing tag');
  const call = (args, output) => {
    const result = invoke(args, output);
    const text = `${result.stderr ?? ''} ${result.error?.code ?? ''} ${result.error?.message ?? ''}`;
    return { ok: !result.error && result.status === 0, text, stdout: result.stdout ?? '' };
  };
  const json = (endpoint, allow404 = false) => {
    const result = call(['api', endpoint]);
    if (!result.ok) {
      if (allow404 && /\bHTTP\s+404\b/i.test(result.text) && !/\b(?:ETIMEDOUT|ECONNRESET)\b/i.test(result.text)) return null;
      throw new Error(`HUB_RELEASE_RECOVERY_REFUSED GitHub read failed: ${result.text}`);
    }
    try { return JSON.parse(result.stdout); } catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED unreadable GitHub response'); }
  };
  const state = json(`repos/${repo}/releases/tags/${encodeURIComponent(plannedTag)}`, true);
  if (!state) return null;
  if (state.tag_name !== plannedTag || state.name !== `Android ${config.version}` || state.draft !== false || state.prerelease !== false || typeof state.published_at !== 'string' || !state.published_at || typeof state.body !== 'string' || !Array.isArray(state.assets)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED incompatible Release state');
  const planFile = join(config.out, 'receipts', 'plan', 'hub-receipt-plan.json');
  let plan;
  try { plan = JSON.parse(await readFile(planFile, 'utf8')); } catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing original plan receipt'); }
  if (plan.schema !== 1 || plan.lane !== 'plan' || plan.outcome !== 'success' || plan.dry_run !== false || plan.repo !== repo || String(plan.run_id) !== env.GITHUB_RUN_ID || !id(String(plan.run_attempt)) || Number(plan.run_attempt) >= Number(env.GITHUB_RUN_ATTEMPT) || plan.dispatch_sha !== env.GITHUB_SHA || plan.sha !== config.buildSha || plan.version !== config.version || String(plan.android_code) !== String(config.androidCode)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED plan receipt does not match this run');
  // The reusable workflow pins every hub step to the same exact tag, including reruns.
  // A different executing repair version cannot establish the original policy here; refuse it.
  if (!plan.hub_ref || plan.hub_ref !== hubRef(env) || !sha(plan.policy) || plan.policy !== policyDigest()) throw new Error('HUB_RELEASE_RECOVERY_REFUSED original hub or policy differs from executing pinned workflow');
  let object = json(`repos/${repo}/git/ref/tags/${encodeURIComponent(plannedTag)}`)?.object;
  for (let depth = 0; ; depth++) {
    if (depth >= 8 || !object || !/^[0-9a-f]{40}$/i.test(object.sha ?? '')) throw new Error('HUB_RELEASE_RECOVERY_REFUSED invalid tag object');
    if (object.type === 'commit') { if (object.sha.toLowerCase() !== config.buildSha.toLowerCase()) throw new Error('HUB_RELEASE_RECOVERY_REFUSED tag differs from plan'); break; }
    if (object.type !== 'tag') throw new Error('HUB_RELEASE_RECOVERY_REFUSED tag is not a commit');
    object = json(`repos/${repo}/git/tags/${object.sha}`)?.object;
  }
  const assets = new Map();
  for (const asset of state.assets) {
    if (!asset || typeof asset.name !== 'string' || assets.has(asset.name)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED duplicate or invalid asset');
    assets.set(asset.name, asset);
  }
  const root = await mkdtemp(join(config.out, `release-recovery-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}-`));
  const remote = async (name, destination) => {
    const asset = assets.get(name);
    if (!asset || !Number.isSafeInteger(asset.id) || asset.id < 1 || !/^sha256:[0-9a-f]{64}$/.test(asset.digest ?? '') || asset.state !== 'uploaded') throw new Error(`HUB_RELEASE_RECOVERY_REFUSED missing or unverifiable ${name}`);
    await mkdir(dirname(destination), { recursive: true });
    const result = call(['api', `repos/${repo}/releases/assets/${asset.id}`, '-H', 'Accept: application/octet-stream'], destination);
    if (!result.ok) throw new Error(`HUB_RELEASE_RECOVERY_REFUSED cannot download ${name}: ${result.text}`);
    if (`sha256:${await sha256File(destination)}` !== asset.digest) throw new Error(`HUB_RELEASE_RECOVERY_REFUSED downloaded ${name} digest mismatch`);
    return destination;
  };
  const receiptName = 'hub-receipt-android.json';
  const evidenceRoot = join(config.out, `recovery-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`);
  const dirs = await readdir(evidenceRoot, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const candidates = dirs.filter(entry => entry.isDirectory() && /^release-recovery-[1-9]\d*$/.test(entry.name)).map(entry => entry.name);
  let bytes = null, priorDir = null;
  const attachedReceipt = assets.get(receiptName);
  if (attachedReceipt && !assets.has(basename(manifest.android.artifact))) throw new Error('HUB_RELEASE_RECOVERY_REFUSED Android receipt exists but its APK is absent');
  if (attachedReceipt && !/^sha256:[0-9a-f]{64}$/.test(attachedReceipt.digest ?? '')) throw new Error('HUB_RELEASE_RECOVERY_REFUSED unverifiable Android receipt');
  const name = basename(manifest.android.artifact);
  const matches = [];
  for (const directory of [...candidates, ...(attachedReceipt ? ['android-out'] : [])]) {
    let candidate;
    try { candidate = await readFile(join(evidenceRoot, directory, receiptName)); } catch (error) { if (error.code === 'ENOENT' && directory === 'android-out') continue; throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing earlier Android receipt'); }
    if (attachedReceipt && `sha256:${digest(candidate)}` !== attachedReceipt.digest) continue;
    let parsed;
    try { parsed = JSON.parse(candidate); } catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED invalid Android receipt'); }
    const attempt = id(String(parsed.run_attempt));
    if (directory.startsWith('release-recovery-') && directory !== `release-recovery-${attempt}`) throw new Error('HUB_RELEASE_RECOVERY_REFUSED receipt artifact attempt mismatch');
    if (parsed.schema !== 1 || parsed.lane !== 'android' || parsed.outcome !== 'success' || parsed.dry_run !== false || parsed.hub_ref !== plan.hub_ref || parsed.policy !== plan.policy || parsed.repo !== repo || id(String(parsed.run_id)) !== env.GITHUB_RUN_ID || !attempt || Number(attempt) < Number(plan.run_attempt) || Number(attempt) >= Number(env.GITHUB_RUN_ATTEMPT) || parsed.dispatch_sha !== env.GITHUB_SHA || parsed.sha !== config.buildSha || parsed.version !== config.version || id(String(parsed.android_code)) !== String(config.androidCode)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED Android receipt is not this earlier run and plan');
    if (parsed.release_recovery !== undefined) {
      const origin = id(String(parsed.release_recovery?.attempt));
      if (!origin || Number(origin) < Number(plan.run_attempt) || Number(origin) >= Number(attempt) || !sha(parsed.release_recovery?.receipt_sha256)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED invalid recovery chronology');
    }
    const entries = Array.isArray(parsed.artifacts) ? parsed.artifacts.filter(item => item?.name === name) : [];
    if (entries.length !== 1 || !sha(entries[0].sha256)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing APK receipt digest');
    matches.push({ bytes: candidate, directory, receipt: parsed, attempt, apkDigest: entries[0].sha256 });
  }
  if (!matches.length || matches.some(item => item.apkDigest !== matches[0].apkDigest)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing or conflicting earlier Android receipt');
  // Attempts retain fresh delivery outcomes, but publication always uses the earliest proven bytes.
  matches.sort((a, b) => Number(a.attempt) - Number(b.attempt));
  if (!attachedReceipt) {
    const original = matches[0];
    if (original.receipt.release_recovery || matches.slice(1).some(item => item.receipt.release_recovery?.attempt !== original.attempt || item.receipt.release_recovery?.receipt_sha256 !== digest(original.bytes))) throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing or conflicting original recovery chain');
  }
  ({ bytes, directory: priorDir } = matches[0]);
  const { receipt, attempt } = matches[0];
  if (assets.has(receiptName)) {
    const remoteReceipt = await remote(receiptName, join(root, receiptName));
    if (await sha256File(remoteReceipt) !== digest(bytes)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED receipt differs from Release');
  }
  await writeFile(join(root, receiptName), bytes);
  const entries = Array.isArray(receipt.artifacts) ? receipt.artifacts.filter(item => item?.name === name) : [];
  if (entries.length !== 1 || !sha(entries[0].sha256)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing APK receipt digest');
  const restore = async (name, destination, sources, expected) => {
    if (assets.has(name)) return remote(name, destination);
    for (const source of sources.filter(Boolean)) {
      try {
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(source, destination);
        if (await sha256File(destination) === expected) return destination;
        throw new Error('digest mismatch');
      } catch (error) {
        if (error.code !== 'ENOENT') throw new Error(`HUB_RELEASE_RECOVERY_REFUSED original ${name} does not match earlier evidence (${error.message})`);
      }
    }
    throw new Error(`HUB_RELEASE_RECOVERY_REFUSED missing ${name}; original same-run artifact is unavailable or expired`);
  };
  const apk = await restore(name, join(root, name), [join(evidenceRoot, priorDir, name), staging?.apk], entries[0].sha256);
  if (await sha256File(apk) !== entries[0].sha256) throw new Error('HUB_RELEASE_RECOVERY_REFUSED APK differs from earlier run');
  const snapshot = plannedNotes(plan, null, { current: config.version, commit: config.buildSha });
  const page = accessFor(policy, manifest.project.slug).pageOpen ? `\nBuild page: https://s3.delo.sh/builds/${manifest.project.slug}/index.html` : '';
  const expectedNotes = `${notesText(snapshot)}\n\nBuild: ${name} sha256 ${entries[0].sha256}.${page}`;
  if (state.body !== expectedNotes) throw new Error('HUB_RELEASE_RECOVERY_REFUSED original Release notes do not match the plan and APK');
  if (manifest.android.receipt) {
    const receiptFile = basename(manifest.android.receipt);
    let saved;
    try { saved = await readFile(join(evidenceRoot, priorDir, receiptFile)); } catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing original app receipt evidence'); }
    if (assets.has(receiptFile)) {
      const attached = await remote(receiptFile, join(root, receiptFile));
      if (digest(saved) !== await sha256File(attached)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED app receipt differs from earlier attempt');
    } else await writeFile(join(root, receiptFile), saved);
  }
  const expectedNames = new Set([name, 'hub-receipt-android.json', ...(manifest.android.receipt ? [basename(manifest.android.receipt)] : [])]);
  for (const { name: edition } of editionsOf(manifest)) {
    expectedNames.add(editionApkName(manifest.project.slug, edition, config.version, config.androidCode));
    expectedNames.add(`hub-receipt-${editionLane(edition)}.json`);
  }
  if ([...assets.keys()].some(asset => !expectedNames.has(asset))) throw new Error('HUB_RELEASE_RECOVERY_REFUSED unexpected Release asset');
  for (const { name: edition, spec } of editionsOf(manifest)) {
    const file = editionApkName(manifest.project.slug, edition, config.version, config.androidCode);
    const receiptFile = `hub-receipt-${editionLane(edition)}.json`;
    let proofBytes;
    try { proofBytes = await readFile(join(evidenceRoot, priorDir, receiptFile)); } catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing original edition receipt'); }
    const proofPath = join(root, receiptFile);
    if (assets.has(receiptFile)) {
      if (await sha256File(await remote(receiptFile, proofPath)) !== digest(proofBytes)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED edition receipt conflict');
    } else await writeFile(proofPath, proofBytes);
    let proof;
    try { proof = JSON.parse(proofBytes); } catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED invalid edition receipt'); }
    const item = proof.artifacts?.filter(x => x.name === file) ?? [];
    if (proof.schema !== 1 || proof.lane !== editionLane(edition) || proof.outcome !== 'success' || proof.dry_run !== false || proof.hub_ref !== plan.hub_ref || proof.policy !== plan.policy || proof.repo !== repo || String(proof.run_id) !== env.GITHUB_RUN_ID || String(proof.run_attempt) !== attempt || proof.dispatch_sha !== env.GITHUB_SHA || proof.sha !== config.buildSha || proof.version !== config.version || String(proof.android_code) !== String(config.androidCode) || item.length !== 1 || !sha(item[0].sha256)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED unrelated edition receipt');
    const dest = join(root, 'editions', edition, file);
    if (await sha256File(await restore(file, dest, [join(evidenceRoot, priorDir, 'editions', edition, file), staging?.editions?.[edition]], item[0].sha256)) !== item[0].sha256) throw new Error('HUB_RELEASE_RECOVERY_REFUSED edition APK digest mismatch');
    if (proof.app_receipt === undefined && spec.receipt) throw new Error('HUB_RELEASE_RECOVERY_REFUSED legacy edition app receipt presence unknown');
    if (proof.app_receipt !== null && proof.app_receipt !== undefined) {
      if (!spec.receipt || proof.app_receipt.name !== basename(spec.receipt) || !sha(proof.app_receipt.sha256)) throw new Error('HUB_RELEASE_RECOVERY_REFUSED invalid edition app receipt proof');
      const target = join(root, 'editions', edition, proof.app_receipt.name);
      let appBytes;
      try { appBytes = await readFile(join(evidenceRoot, priorDir, 'editions', edition, proof.app_receipt.name)); } catch { throw new Error('HUB_RELEASE_RECOVERY_REFUSED missing edition app receipt evidence'); }
      if (digest(appBytes) !== proof.app_receipt.sha256) throw new Error('HUB_RELEASE_RECOVERY_REFUSED edition app receipt digest mismatch');
      await writeFile(target, appBytes);
    }
  }
  return { directory: root, receipt, state, attempt: Number(attempt), receiptDigest: digest(bytes), candidate: 'release' };
}
