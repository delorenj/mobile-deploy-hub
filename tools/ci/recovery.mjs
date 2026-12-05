// Same-build TestFlight recovery: no upload, bump, tag, release or rerun. All
// external reads are explicit and injectable; lack of evidence refuses closed.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, openSync, closeSync, ftruncateSync, writeSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { loadPolicy } from './lib/policy.mjs';
import { callerHash } from './lib/caller.mjs';
import { parseManifest } from './lib/manifest.mjs';
import { parseStoreState } from './commands/ios.mjs';
import { hookScripts } from '../deploy.mjs';

const sha = /^[0-9a-f]{40}$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const hex = /^[0-9a-f]{64}$/;
const validPath = path => typeof path === 'string' && /^(?:[\w.-]+\/)*[\w.-]+$/.test(path) && !path.split('/').includes('..');
const refuse = message => { throw new Error(message); };
const need = (ok, why) => { if (!ok) refuse(why); };
const json = (value, what) => { try { return JSON.parse(value); } catch { refuse(`${what} is not JSON`); } };
const command = (bin, args, options = {}) => {
  const result = spawnSync(bin, args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 2 * 1024 * 1024, ...options });
  need(!result.error && result.status === 0, `${bin} read/command failed`);
  return result.stdout;
};

// The checkout being repaired is *not* the build source. Git objects at the
// exact build SHA and reviewed SHA are read with git show, not from a mutable
// workspace. The reviewed tree may change code, never the manifest or inputs.
export function recoveryReads({ appDir, repo, runId, attempt, artifactId, gh = args => command('gh', args), git = args => command('git', ['-C', appDir, ...args]) }) {
  const api = path => json(gh(['api', path]), path);
  const run = api(`repos/${repo}/actions/runs/${runId}`);
  const artifact = api(`repos/${repo}/actions/artifacts/${artifactId}`);
  need(String(run.id) === String(runId) && run.repository?.full_name === repo && run.status === 'completed' && run.conclusion !== 'success' && run.run_attempt >= attempt, 'original run must be completed and failed in this repository');
  need(run.event === 'workflow_dispatch' && sha.test(run.head_sha ?? '') && Number.isSafeInteger(run.run_attempt) && run.run_attempt === attempt, 'original workflow event, SHA or attempt is not exact');
  need(artifact.id === artifactId && artifact.workflow_run?.id === Number(runId) && artifact.name === 'ios-out' && !artifact.expired, 'ios-out artifact must belong to the original run');
  need(!artifact.digest || /^sha256:[0-9a-f]{64}$/.test(artifact.digest), 'ios-out artifact digest is malformed');
  need(!artifact.workflow_run.head_sha || artifact.workflow_run.head_sha === run.head_sha, 'artifact source SHA does not match original run');
  return { run, artifact, git };
}

function source(git, revision, path) {
  need(sha.test(revision) && validPath(path), 'revision/path is not a bounded git object');
  return git(['show', `${revision}:${path}`]);
}
function unique(list) { return [...new Set(list)].sort(); }

// Evidence from a downloaded *specific* ios-out artifact and the original
// plan/gate receipts. Inputs are filenames, not caller-supplied policy or hook.
// The state adapter must return Apple's exact answer for this version/build.
export async function recoverTestflight({ repo, runId, attempt, artifactId, reviewedSha, files, appDir, evidenceDir, receiptDir, artifactArchive, evidenceArtifacts = {}, gh, git, state, assign, log = console.log }) {
  need(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '') && /^[1-9]\d*$/.test(String(runId)) && Number.isSafeInteger(attempt) && attempt > 0 && Number.isSafeInteger(artifactId) && artifactId > 0, 'invalid original run/attempt/artifact identity');
  need(sha.test(reviewedSha ?? '') && Array.isArray(files) && files.length > 0 && files.length <= 32 && files.every(validPath) && files.length === new Set(files).size, 'reviewed tools revision/dependencies must be bounded');
  need(isAbsolute(appDir ?? '') && isAbsolute(evidenceDir ?? '') && isAbsolute(receiptDir ?? '') && resolve(receiptDir) !== resolve(evidenceDir) && !resolve(receiptDir).startsWith(resolve(evidenceDir) + sep) && resolve(evidenceDir) !== resolve(appDir) && !resolve(evidenceDir).startsWith(resolve(appDir) + sep) && resolve(receiptDir) !== resolve(appDir) && !resolve(receiptDir).startsWith(resolve(appDir) + sep), 'explicit separate absolute app, evidence and receipt directories required');
  // Evidence is read-only; the receipt directory is a separate append-only sink.
  need(!state || typeof state === 'function', 'invalid state adapter');
  need(!assign || typeof assign === 'function', 'invalid assign adapter');
  need(evidenceArtifacts && typeof evidenceArtifacts === 'object' && !Array.isArray(evidenceArtifacts) && Object.keys(evidenceArtifacts).every(name => ['gate-out', 'plan-out', 'ios-receipt'].includes(name)), 'unexpected recovery evidence artifact');
  need(typeof gh === 'function' && typeof git === 'function' || (!gh && !git), 'GitHub and git readers must be injected together');
  const reads = recoveryReads({ repo, runId, attempt, artifactId, appDir, gh, git });
  const { run, artifact } = reads;
  need(isAbsolute(artifactArchive ?? '') && statSync(artifactArchive).isFile(), 'downloaded ios-out archive is required');
  const archiveDigest = digest(readFileSync(artifactArchive));
  need(!artifact.digest || archiveDigest === artifact.digest.slice(7), 'downloaded ios-out archive differs from GitHub artifact digest');
  const artifactArchives = { 'ios-out': artifactArchive };
  const artifactDigests = { 'ios-out': archiveDigest };
  const extraEntries = {};
  for (const name of ['gate-out', 'plan-out', 'ios-receipt']) {
    const supplied = evidenceArtifacts[name];
    if (!supplied) continue;
    need(Number.isSafeInteger(supplied.id) && supplied.id > 0 && isAbsolute(supplied.archive ?? ''), `invalid ${name} artifact identity`);
    const remote = json((gh ?? (args => command('gh', args)))(['api', `repos/${repo}/actions/artifacts/${supplied.id}`]), `${name} artifact`);
    need(remote.id === supplied.id && remote.name === name && remote.workflow_run?.id === Number(runId) && !remote.expired, `${name} does not belong to the original run`);
    const localDigest = digest(readFileSync(supplied.archive));
    need(!remote.digest || /^sha256:[0-9a-f]{64}$/.test(remote.digest) && localDigest === remote.digest.slice(7), `${name} archive digest mismatch`);
    artifactDigests[name] = localDigest;
    artifactArchives[name] = supplied.archive;
    extraEntries[name] = command('unzip', ['-Z1', supplied.archive]).trim().split('\n').filter(Boolean);
    need(extraEntries[name].length > 0 && extraEntries[name].length < 1000 && extraEntries[name].every(validPath), `${name} archive has unsafe entries`);
  }
  const entries = command('unzip', ['-Z1', artifactArchive]).trim().split('\n').filter(Boolean);
  need(entries.length > 0 && entries.length < 1000 && entries.every(path => validPath(path.endsWith('/') ? path.slice(0, -1) : path)) && entries.every(path => !path.endsWith('/') || path.split('/').length <= 5), 'ios-out archive contains unsafe entries');
  const archiveRead = name => {
    need(entries.includes(name), `ios-out archive lacks ${name}`);
    return command('unzip', ['-p', artifactArchive, name]);
  };
  // Gate and plan are distinct workflow artifacts; their receipts still bind
  // dispatch SHA, run, attempt and policy, never the operator's local checkout.
  const read = (name, archive = 'ios-out') => {
    const downloaded = readFileSync(join(evidenceDir, name), 'utf8');
    const names = archive === 'ios-out' ? entries : extraEntries[archive];
    need(names?.includes(name), `${name} is not in the authenticated ${archive} archive`);
    need(downloaded === (archive === 'ios-out' ? archiveRead(name) : command('unzip', ['-p', artifactArchives[archive], name])), `${name} differs from the authenticated ${archive} artifact`);
    return json(downloaded, name);
  };
  const original = read('hub-receipt-ios.json');
  const gate = read('hub-receipt-gate.json', 'gate-out');
  const plan = read('hub-receipt-plan.json', 'plan-out');
  need([original.lane, gate.lane, plan.lane].join(',') === 'ios,gate,plan', 'receipt lanes do not match expected workflow jobs');
  const originalSha = original.sha;
  const attemptIs = receipt => String(receipt?.run_id) === String(runId) && Number(receipt.run_attempt) === attempt && receipt.repo === repo && receipt.dry_run === false && receipt.hub_ref === original.hub_ref && receipt.policy === original.policy;
  need([original, gate, plan].every(attemptIs), 'receipt run/attempt/policy identity mismatch');
  need(sha.test(originalSha ?? '') && originalSha === plan.sha && plan.dispatch_sha === run.head_sha && original.dispatch_sha === run.head_sha && gate.dispatch_sha === run.head_sha, 'original dispatched/build source does not match run and plan');
  need(original.outcome === 'failure' && original.store?.status === 'failed' && original.stage === 'deliver' && /^hook ios\.store\.(upload|assign) failed/.test(original.reason ?? ''), 'original ios attempt must remain failed at a TestFlight upload/assignment');
  need(original.hub_ref && /^v\d+\.\d+\.\d+$/.test(original.hub_ref), 'original hub must be a released version');
  const { policy, sha256: installedDigest } = loadPolicy();
  need(typeof process.env.HUB_REF !== 'string' || process.env.HUB_REF === original.hub_ref, 'recovery must use the original released hub revision');
  need(original.policy === installedDigest, 'the exact pinned hub policy is not installed; recover with the original released hub');
  const app = policy.apps[repo];
  need(app?.ios && policy.callers?.accept, 'app/caller not permitted by pinned hub policy');
  const manifestPath = policy.callers.manifest;
  const callerPath = policy.callers.workflow;
  need(validPath(manifestPath) && validPath(callerPath), 'policy paths are invalid');
  const caller = source(reads.git, run.head_sha, callerPath);
  const callerDigest = callerHash(caller);
  need(policy.callers.accept.includes(callerDigest) && gate.gate?.caller === callerDigest, 'original caller was not accepted at dispatched SHA');
  const manifestText = source(reads.git, originalSha, manifestPath);
  const manifest = parseManifest(manifestText);
  need(manifest.project.slug === app.slug, 'app source does not match pinned policy slug');
  const store = manifest.ios?.store;
  need(store?.state && store?.assign, 'recovery requires both state and assign hooks; upload is never invoked');
  need((store.bundle ?? manifest.ios.bundle) === (app.ios.store_bundle ?? app.ios.bundle), 'store bundle differs from pinned policy');
  const build = String(original.store.build ?? '');
  const version = original.store.version;
  const groups = app.testflight?.groups ?? ['Owner Testing'];
  need(typeof version === 'string' && version.length > 0 && /^[1-9]\d*$/.test(build) && original.store.groups?.join('\0') === groups.join('\0'), 'version/build/groups mismatch with original policy');
  need(groups.every(name => typeof name === 'string' && name.length > 0), 'internal group names are missing');
  need(plan.version === original.version && original.store.uploaded !== 'earlier', 'planned version or original upload provenance is ambiguous');
  need(plan.testflight?.groups?.join('\0') === groups.join('\0'), 'plan did not pin the original TestFlight groups');
  need(original.store.uploaded === 'run' || /ios\.store\.upload/.test(original.reason ?? ''), 'failed upload/assignment is not established');
  // The original ios-out must contain upload-intent evidence written before
  // the hook. A timed-out hook alone is not proof Apple accepted the build.
  need(typeof original.store.receipt_sha256 === 'string' && hex.test(original.store.receipt_sha256), 'original upload evidence digest is missing');
  const uploadEvidence = readFileSync(join(evidenceDir, 'testflight-upload.json'));
  need(uploadEvidence.equals(Buffer.from(archiveRead('testflight-upload.json'))), 'upload evidence differs from authenticated archive');
  need(digest(uploadEvidence) === original.store.receipt_sha256, 'original upload evidence does not match the immutable failed attempt');
  const uploadRecord = json(uploadEvidence.toString('utf8'), 'original upload evidence');
  need(uploadRecord.version === version && String(uploadRecord.build) === build && uploadRecord.bundle === (store.bundle ?? manifest.ios.bundle), 'original upload evidence names a different Apple build');
  // Export-based apps bind the original store Xcode archive; Mac-only apps
  // bind the checked IPA. Apple must independently attest the exact build.
  const exportReceipt = manifest.ios.store.receipt ? read('hub-receipt-ios-export.json', 'ios-receipt') : null;
  if (exportReceipt) need(exportReceipt.lane === 'ios-export', 'ios export receipt has the wrong lane');
  let artifactEvidence = original.store_ipa ?? original.artifacts?.find(item => item.name?.endsWith('.ipa'));
  if (manifest.ios.store.receipt) {
    const exportEvidence = readFileSync(join(evidenceDir, manifest.ios.store.receipt), 'utf8');
    need(exportEvidence === command('unzip', ['-p', artifactArchives['ios-receipt'], manifest.ios.store.receipt]), 'store export evidence differs from authenticated ios-receipt');
    const exportDigest = digest(exportEvidence);
    need(attemptIs(exportReceipt) && exportReceipt.sha === originalSha && exportReceipt.artifacts?.some(item => item.name === manifest.ios.store.receipt && item.sha256 === exportDigest), 'store export receipt is not bound to original run and artifact');
    const exportRecord = json(exportEvidence, 'store export receipt');
    need(exportRecord.version === original.version && (!exportRecord.bundle || exportRecord.bundle === (store.bundle ?? manifest.ios.bundle)), 'store export receipt version/bundle mismatch');
    artifactEvidence = exportReceipt.artifacts.find(item => item.name === store.archive);
  }
  need(artifactEvidence && hex.test(artifactEvidence.sha256 ?? '') && original.store.status === 'failed', 'original signed artifact digest is missing');
  need(manifest.ios.store.receipt ? artifactEvidence.name === store.archive : artifactEvidence.name === store.artifact, 'original artifact identity does not match the app store artifact');
  need(uploadRecord.artifact_sha256 === artifactEvidence.sha256, 'upload evidence is not bound to the original artifact bytes');
  // A failed upload may have succeeded at Apple before the hook timed out. A
  // failed assignment may have succeeded too. Both require a positive Apple
  // read for the *exact* build; never infer an upload from a hook exit status.
  const declared = unique([...hookScripts(store.state), ...hookScripts(store.assign)]);
  need(declared.length > 0 && declared.every(path => files.includes(path)), 'reviewed dependency set omits a state/assign script');
  need(files.every(path => path.startsWith('tools/') || path.startsWith('scripts/')), 'only reviewed tools and scripts may be overlaid');
  // The dependency list is a review boundary, not an environment override.
  const changed = reads.git(['diff', '--name-only', originalSha, reviewedSha]).trim().split('\n').filter(Boolean);
  need(changed.length > 0 && changed.every(path => files.includes(path)), 'reviewed revision changes files outside the bounded dependency set');
  const dependencies = unique(files).map(path => ({ path, original_sha256: digest(source(reads.git, originalSha, path)), reviewed_sha256: digest(source(reads.git, reviewedSha, path)) }));
  need(source(reads.git, reviewedSha, manifestPath) === manifestText, 'reviewed revision changes the manifest/hook contract');
  need(source(reads.git, reviewedSha, callerPath) === caller, 'reviewed revision changes the accepted caller');
  need(files.every(path => path !== manifestPath && path !== callerPath), 'reviewed dependency set cannot include caller or manifest');
  // Require the reviewed revision to descend from the original build: this
  // does not license a different source tree, only the declared tool delta.
  reads.git(['merge-base', '--is-ancestor', originalSha, reviewedSha]);
  need(dependencies.some(item => item.original_sha256 !== item.reviewed_sha256), 'reviewed tools revision contains no repaired dependency');
  const identity = { repo, run_id: String(runId), attempt, artifact_id: artifactId, artifact_digest: archiveDigest, evidence_artifacts: Object.fromEntries(Object.entries(evidenceArtifacts).map(([name, item]) => [name, { id: item.id, sha256: artifactDigests[name] }])), dispatch_sha: run.head_sha, build_sha: originalSha, hub_ref: original.hub_ref, policy_sha256: original.policy, caller_sha256: callerDigest, manifest_sha256: digest(manifestText), tools_sha: reviewedSha, dependencies, version, build, bundle: store.bundle ?? manifest.ios.bundle, groups, original_receipt_sha256: digest(readFileSync(join(evidenceDir, 'hub-receipt-ios.json'))), upload_evidence_sha256: original.store.receipt_sha256, artifact_sha256: artifactEvidence.sha256 };
  mkdirSync(receiptDir, { recursive: true });
  const path = join(receiptDir, `testflight-${runId}-attempt-${attempt}-artifact-${artifactId}-${reviewedSha}.json`);
  const fd = openSync(path, 'wx', 0o600); // a failed recovery is never rewritten into success
  const receipt = { schema: 1, ...identity, original_outcome: 'failure', recovery_outcome: 'failed', state: null, assignment: 'not_attempted' };
  const save = () => { const body = JSON.stringify(receipt, null, 2) + '\n'; writeSync(fd, body, 0, 'utf8'); ftruncateSync(fd, Buffer.byteLength(body)); };
  try {
    save();
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, HUB_VERSION: version, HUB_IOS_VERSION: version, HUB_IOS_BUILD: build, HUB_TESTFLIGHT_GROUPS: groups.join(','), HUB_OUT: evidenceDir, GH_TOKEN: process.env.GH_TOKEN };
    // An adapter can run the reviewed hook in a disposable checkout. Do not
    // invoke the original upload hook under any circumstances.
    const answer = await (state ?? (() => refuse('reviewed state executor not configured')) )({ command: store.state, originalSha, revision: reviewedSha, dependencies, env });
    const known = parseStoreState(answer, { version, build });
    need(known.present, 'Apple does not confirm the original build; no upload is authorized by recovery');
    // A state that names another build never passes parseStoreState. Assignment
    // is a separate, receipt-bearing effect, not a rewrite of Actions status.
    receipt.state = known;
    receipt.assignment = 'started';
    save();
    await (assign ?? (() => refuse('reviewed assign executor not configured')) )({ command: store.assign, revision: reviewedSha, dependencies, env });
    receipt.assignment = 'completed';
    receipt.recovery_outcome = 'assigned';
    // The earlier Actions attempt remains failed. This is a distinct receipt,
    // not a manufactured completion.json or a retroactive green run.
    log(`HUB_TESTFLIGHT_RECOVERED ${repo} ${runId}/${attempt} ${version} (${build}) to ${groups.join(', ')}`);
  } catch (error) {
    receipt.reason = String(error.message).slice(0, 240);
    log(`HUB_TESTFLIGHT_RECOVERY_FAILED ${repo} ${runId}/${attempt}: ${receipt.reason}`);
  } finally { save(); closeSync(fd); }
  return { outcome: receipt.recovery_outcome, receipt: path };
}

// Construct a throwaway tree from the original committed source and replace
// only the reviewed files. State/assign hooks run there, never in a mutable app
// workspace; no upload or version hook is called by this executor.
export function reviewedExecutor({ appDir, originalSha, reviewedSha, files, evidenceDir }) {
  need(sha.test(originalSha ?? '') && sha.test(reviewedSha ?? '') && files.every(validPath), 'invalid reviewed checkout');
  const folder = mkdtempSync(join(tmpdir(), 'hub-tf-recovery-'));
  try {
    // The disposable checkout preserves binary blobs, symlinks and executable
    // modes; the operator's dirty checkout never supplies build or hook code.
    command('git', ['clone', '--quiet', '--shared', '--no-checkout', '--', appDir, folder]);
    command('git', ['-C', folder, 'checkout', '--quiet', '--detach', originalSha]);
    command('git', ['-C', folder, 'restore', `--source=${reviewedSha}`, '--worktree', '--', ...files]);
    const expected = files.filter(path => command('git', ['-C', folder, 'show', `${originalSha}:${path}`]) !== command('git', ['-C', folder, 'show', `${reviewedSha}:${path}`])).sort();
    const observed = command('git', ['-C', folder, 'status', '--porcelain']).trim().split('\n').filter(Boolean).map(line => line.slice(3)).sort();
    need(JSON.stringify(observed) === JSON.stringify(expected), 'reviewed checkout has unexpected changes');
  } catch (error) { rmSync(folder, { recursive: true, force: true }); throw error; }
  const execute = (hookCommand, env, output) => {
    need(typeof hookCommand === 'string' && !/\bupload\b|\bbump\b/.test(hookCommand), 'recovery cannot execute upload or bump commands');
    // The app hook only sees the bounded disposable checkout and the original
    // plan values. No hub policy, version mutation or upload command is run.
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', hookCommand], {
      cwd: folder, env: { ...env, HUB_OUT: evidenceDir }, encoding: 'utf8', timeout: 120_000, maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    need(!result.error && result.status === 0, `reviewed ${output ? 'state' : 'assign'} hook failed (exit ${result.status ?? 'unknown'})`);
    return result.stdout;
  };
  return { state: ({ command: script, env }) => execute(script, env, true), assign: ({ command: script, env }) => execute(script, env, false), cleanup: () => rmSync(folder, { recursive: true, force: true }) };
}
