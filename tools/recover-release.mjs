#!/usr/bin/env node
// Reconcile the Android Release of one completed deploy from its retained original workflow evidence.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, open } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isEntry } from './ci/lib/entry.mjs';
import { callerHash } from './ci/lib/caller.mjs';
import { parseManifest, editionsOf } from './ci/lib/manifest.mjs';
import { loadPolicy, tagOf, playTargetOf } from './ci/lib/policy.mjs';
import { recoverPlay, retainedReleaseAssets } from './ci/lib/play-recovery.mjs';
import { plannedNotes, notesKey, notesText } from './ci/lib/release-notes.mjs';
import { readObject, writerCredentials } from './ci/lib/s3.mjs';
import { accessFor } from './ci/lib/access.mjs';
import { reconcileRelease } from './ci/lib/github-release.mjs';
import { sha256File } from './ci/lib/receipt.mjs';

const fail = message => { throw new Error(`HUB_RELEASE_RECOVERY_REFUSED ${message}`); };
const id = value => /^[1-9]\d*$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value));
const sha = value => /^[0-9a-f]{40}$/.test(value ?? '');
const digest = value => /^[0-9a-f]{64}$/.test(value ?? '');
const json = text => { try { return JSON.parse(text); } catch { fail('invalid GitHub response or receipt'); } };
const hash = text => createHash('sha256').update(text).digest('hex');

export async function recover({ repo, runId, dryRun = true }, { gh, policyInfo = loadPolicy(), readNotes, reconcile = reconcileRelease, log = console.log, root = tmpdir(), fenceRoot = join(homedir(), '.local/state/mobile-deploy-hub/release-recovery') } = {}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '') || !id(runId) || typeof dryRun !== 'boolean') fail('expected repository owner/name and positive run id');
  const policy = policyInfo.policy, app = policy.apps[repo];
  if (!app?.lanes?.includes('android') || !policy.delivery.release) fail('repository is not an Android Release app in policy');
  const api = endpoint => json(gh(['api', endpoint]));
  const run = api(`repos/${repo}/actions/runs/${runId}`);
  if (String(run.id) !== String(runId) || run.repository?.full_name !== repo || run.head_repository?.full_name !== repo || run.path !== policy.callers.workflow || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' || run.status !== 'completed' || !id(run.run_attempt) || !sha(run.head_sha)) fail('run is not a completed main deploy caller');
  if (api(`repos/${repo}`).private !== true) fail('repository is not private');
  const content = (owner, path, ref) => {
    const doc = api(`repos/${owner}/contents/${path}?ref=${encodeURIComponent(ref)}`);
    if (doc.encoding !== 'base64' || typeof doc.content !== 'string') fail(`cannot read ${path} at committed ref`);
    return Buffer.from(doc.content, 'base64').toString('utf8');
  };
  const caller = content(repo, policy.callers.workflow, run.head_sha);
  if (!policy.callers.accept.includes(callerHash(caller))) fail('original caller is not accepted by policy');
  const listed = api(`repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`);
  if (!Array.isArray(listed.artifacts) || listed.total_count > listed.artifacts.length) fail('incomplete artifact list');
  const getArtifact = async (name, directory) => {
    const matches = listed.artifacts.filter(a => a.name === name);
    if (name === 'plan-out' && matches.length === 0) fail('original plan-out artifact unavailable; private handoff recovery requires the original producer job output with its authenticated identity and digest, which this command cannot retrieve. Preserve all evidence and use a reviewed recovery path; do not infer an attempt from storage or substitute an unverified artifact');
    if (matches.length !== 1 || matches[0].expired || String(matches[0].workflow_run?.id) !== String(runId) || matches[0].workflow_run?.head_sha !== run.head_sha || matches[0].workflow_run?.repository_id !== run.repository.id || matches[0].workflow_run?.head_repository_id !== run.repository.id) fail(`missing, ambiguous or unrelated artifact ${name}`);
    await mkdir(directory, { recursive: true });
    gh(['run', 'download', String(runId), '--repo', repo, '--name', name, '--dir', directory]);
  };
  const scratch = await mkdtemp(join(root, 'hub-release-only-'));
  try {
    const planDir = join(scratch, 'plan'); await getArtifact('plan-out', planDir);
    const plan = json(await readFile(join(planDir, 'hub-receipt-plan.json'), 'utf8'));
    const version = plan.version, code = String(plan.android_code), buildSha = plan.sha, attempt = String(plan.run_attempt);
    if (plan.schema !== 1 || plan.lane !== 'plan' || plan.outcome !== 'success' || plan.dry_run !== false || plan.repo !== repo || String(plan.run_id) !== String(runId) || !id(attempt) || Number(attempt) > Number(run.run_attempt) || plan.dispatch_sha !== run.head_sha || plan.ref !== 'refs/heads/main' || !sha(buildSha) || !/^\d+\.\d+\.\d+$/.test(version ?? '') || !id(code) || !/^v\d+\.\d+\.\d+$/.test(plan.hub_ref ?? '') || !digest(plan.policy) || plan.policy !== policyInfo.sha256 || plan.bump?.committed !== true || plan.bump?.tag !== tagOf(app, version) || plan.bump?.to !== version) fail('original plan identity, tag, or policy mismatch');
    const originalPolicy = content('delorenj/mobile-deploy-hub', 'tools/ci/policy.json', plan.hub_ref);
    if (hash(originalPolicy) !== plan.policy) fail('original policy digest differs from released hub ref');
    const manifest = parseManifest(content(repo, policy.callers.manifest, buildSha));
    if (manifest.project.slug !== app.slug || manifest.android?.package !== app.android?.package || manifest.android?.signer_sha256 !== app.android?.signer_sha256) fail('manifest differs from policy pins');
    if (editionsOf(manifest).length) fail('multi-edition Release evidence is not yet supported');
    const currentAttempt = String(Number(run.run_attempt) + 1);
    const recoveryRoot = join(scratch, `recovery-${runId}-${currentAttempt}`);
    const androidDir = join(recoveryRoot, `release-recovery-${attempt}`);
    await getArtifact(`release-recovery-${attempt}`, androidDir);
    const android = json(await readFile(join(androidDir, 'hub-receipt-android.json'), 'utf8'));
    const matches = r => r.schema === 1 && r.outcome === 'success' && r.dry_run === false && r.repo === repo && String(r.run_id) === String(runId) && String(r.run_attempt) === attempt && r.dispatch_sha === run.head_sha && r.sha === buildSha && r.version === version && String(r.android_code) === code && r.hub_ref === plan.hub_ref && r.policy === plan.policy;
    if (!matches(android) || android.lane !== 'android' || android.signer !== app.android.signer_sha256 || android.release_recovery !== undefined) fail('original Android receipt mismatch');
    const apkName = basename(manifest.android.artifact), apk = join(androidDir, apkName);
    const apkProof = android.artifacts?.filter(x => x.name === apkName) ?? [];
    if (apkProof.length !== 1 || !digest(apkProof[0].sha256) || await sha256File(apk) !== apkProof[0].sha256) fail('original APK digest mismatch');
    const assets = [apk, join(androidDir, 'hub-receipt-android.json')];
    if (manifest.android.receipt) {
      const file = join(androidDir, basename(manifest.android.receipt));
      const receipt = json(await readFile(file, 'utf8'));
      if ((receipt.version && receipt.version !== version) || (receipt.version_code !== undefined && String(receipt.version_code) !== code)) fail('app receipt version mismatch');
      assets.splice(1, 0, file);
    }
    let playNote = '';
    const playFile = join(androidDir, 'hub-receipt-android-play.json');
    let play = null;
    try { play = json(await readFile(playFile, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (play) {
      if (!matches(play) || play.lane !== 'android-play' || !manifest.android.bundle) fail('original Play receipt mismatch');
      const playDir = join(recoveryRoot, `play-recovery-${attempt}`); await getArtifact(`play-recovery-${attempt}`, playDir);
      const savedPlay = await readFile(join(playDir, 'hub-receipt-android-play.json'));
      if (hash(savedPlay) !== hash(await readFile(playFile))) fail('conflicting original Play receipts');
      const config = { out: scratch, dryRun: false, play: true, version, androidCode: code, buildSha, track: play.play?.track };
      const env = { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: String(runId), GITHUB_RUN_ATTEMPT: currentAttempt, GITHUB_SHA: run.head_sha };
      const recovered = await recoverPlay({ config, env, manifest, target: playTargetOf(app, manifest.android.package) });
      if (!recovered || play.play?.retained?.via !== 'release') fail('Play bundle is not proven retained for Release');
      const outputAssets = assets.map(file => join(scratch, 'android', basename(file)));
      await retainedReleaseAssets(recovered, config, env, outputAssets, manifest.android.receipt ? basename(manifest.android.receipt) : null);
      for (const file of assets) {
        if (await sha256File(file) !== await sha256File(join(recovered.directory, basename(file)))) fail('original Release and Play evidence differ');
      }
      const item = play.play.bundle;
      const bundleProof = android.artifacts?.filter(x => x.name === basename(manifest.android.bundle_artifact)) ?? [];
      if (bundleProof.length !== 1 || bundleProof[0].sha256 !== item.sha256) fail('Android and Play bundle digests differ');
      assets.push(recovered.file, `${recovered.file}.sha256`);
      playNote = `\nPlay bundle: ${item.name} sha256 ${item.sha256} (${item.bytes} bytes; Play's sha256 matched at upload).`;
    } else if (android.play || listed.artifacts.some(a => a.name === `play-recovery-${attempt}`)) fail('Play receipt missing');
    if (new Set(assets.map(file => basename(file))).size !== assets.length) fail('duplicate Release asset names');
    const saved = await readNotes(policy, notesKey(app.slug, version));
    if (!saved) fail('canonical versioned release notes missing');
    const canonical = plannedNotes(plan, saved, { current: version, commit: buildSha });
    const page = accessFor(policy, app.slug).pageOpen ? `\nBuild page: https://s3.delo.sh/builds/${app.slug}/index.html` : '';
    const notes = `${notesText(canonical)}\n\nBuild: ${apkName} sha256 ${apkProof[0].sha256}.${playNote}${page}`;
    const tag = tagOf(app, version);
    let fence;
    const fenceFile = join(fenceRoot, `${hash(`${repo}\n${tag}`)}.json`);
    if (!dryRun) {
      await mkdir(fenceRoot, { recursive: true, mode: 0o700 });
      try { fence = await open(fenceFile, 'wx', 0o600); }
      catch (error) { if (error.code === 'EEXIST') fail(`previous or concurrent recovery is fenced at ${fenceFile}; inspect before disposition`); throw error; }
      await fence.writeFile(JSON.stringify({ repo, runId: String(runId), tag, sha: buildSha, created_at: new Date().toISOString() }));
      await fence.sync(); await fence.close();
    }
    const result = await reconcile({ tag, repo, sha: buildSha, title: `Android ${version}`, notes, assets, dryRun, strictAssets: true, stopOnUnknownCreate: true, stopOnUnknownUpload: true });
    if (!dryRun) await rm(fenceFile);
    const summary = { dryRun, repo, runId: String(runId), tag, sha: buildSha, assets: assets.map(file => basename(file)), result };
    log(JSON.stringify(summary)); return summary;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export async function main(argv = process.argv.slice(2)) {
  if (![2, 3].includes(argv.length) || (argv[2] && argv[2] !== '--apply')) throw new Error('usage: node tools/recover-release.mjs owner/repo run-id [--apply]');
  const gh = args => { const result = spawnSync('gh', args, { encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 }); if (result.error || result.status !== 0) throw new Error(`GitHub read failed: ${result.stderr || result.error?.message || result.status}`); return result.stdout; };
  const readNotes = async (policy, key) => readObject(policy, key, { credentials: await writerCredentials() });
  return recover({ repo: argv[0], runId: argv[1], dryRun: argv[2] !== '--apply' }, { gh, readNotes });
}
if (isEntry(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
