// Immutable compressed exports used to reconstruct a run after the Mac discards its handoff.
import { randomUUID } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { handoffFolder } from './handoff.mjs';
import { sha256File } from './receipt.mjs';

export const recoveryRoot = () => join(userInfo().homedir, '.cache/mobile-deploy-hub/handoff-recovery');
const fileName = /^(?!manifest\.json$)[A-Za-z0-9][A-Za-z0-9._-]*$/;
function identity(env, config, files, receipt) {
  const folder = handoffFolder(env);
  const attempt = Number(receipt?.run_attempt);
  const currentAttempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (!Number.isSafeInteger(attempt) || attempt < 1 || !Number.isSafeInteger(currentAttempt) || currentAttempt < 1 || attempt > currentAttempt) throw new Error('bad recovery producer attempt');
  if (!Array.isArray(files) || files.length === 0 || new Set(files).size !== files.length || files.some(name => !fileName.test(name))) throw new Error('bad recovery file name');
  if (!/^[a-f0-9]{40,64}$/i.test(config.buildSha ?? '') || !/^[a-f0-9]{40,64}$/i.test(env.GITHUB_SHA ?? '') || !/^v\d+\.\d+\.\d+$/.test(env.HUB_REF ?? '') || !config.version) throw new Error('bad recovery identity');
  return { schema: 2, repo: env.GITHUB_REPOSITORY, run: String(env.GITHUB_RUN_ID), attempt, dispatch_sha: env.GITHUB_SHA, build_sha: config.buildSha, hub_ref: env.HUB_REF, version: config.version, dry_run: config.dryRun, testflight: config.testflight, names: [...files].sort(), folder };
}
function realDir(path) {
  const paths = [];
  for (let current = resolve(path); current !== dirname(current); current = dirname(current)) paths.push(current);
  paths.push(parse(resolve(path)).root);
  for (const part of paths.reverse()) {
    const info = lstatSync(part);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`recovery refuses non-directory ${part}`);
  }
}
// The consumer must receive the independently authenticated hub ios-export receipt;
// a manifest stored beside the bytes cannot establish provenance.
function receiptDigests(receipt, id) {
  if (!receipt || receipt.lane !== 'ios-export' || receipt.outcome !== 'success' ||
      receipt.repo !== id.repo || String(receipt.run_id) !== id.run ||
      receipt.dispatch_sha !== id.dispatch_sha || receipt.sha !== id.build_sha ||
      receipt.hub_ref !== id.hub_ref || receipt.version !== id.version ||
      receipt.dry_run !== id.dry_run || !Array.isArray(receipt.artifacts)) {
    throw new Error('recovery export receipt identity conflict');
  }
  const digests = new Map();
  for (const item of receipt.artifacts) {
    if (!item || typeof item.name !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256 ?? '') || digests.has(item.name)) throw new Error('recovery export receipt artifacts invalid');
    digests.set(item.name, item.sha256);
  }
  if (id.names.some(name => !digests.has(name))) throw new Error('recovery export receipt missing artifact');
  return digests;
}

export function recoverySelection({ env, config, files, receipt }) {
  const id = identity(env, config, files, receipt);
  const digests = receiptDigests(receipt, id);
  return { folder: `${id.folder}/${id.attempt}`, names: id.names, digests };
}

export async function readRecovery({ root, env, config, files, receipt }) {
  const id = identity(env, config, files, receipt);
  const digests = receiptDigests(receipt, id);
  const [repo, run] = id.folder.split('/');
  realDir(root); realDir(join(root, repo)); realDir(join(root, repo, run));
  const dir = join(root, repo, run, String(id.attempt)); realDir(dir);
  const marker = join(dir, 'manifest.json');
  if (!lstatSync(marker).isFile()) throw new Error('recovery manifest is not a regular file');
  const record = JSON.parse(readFileSync(marker, 'utf8'));
  if (JSON.stringify(record.identity) !== JSON.stringify(id)) throw new Error('recovery identity conflict');
  if (!Array.isArray(record.files) || record.files.length !== id.names.length) throw new Error('recovery manifest invalid');
  for (const [i, name] of id.names.entries()) {
    const item = record.files[i]; const path = join(dir, name);
    if (item?.name !== name || item.sha256 !== digests.get(name) || !lstatSync(path).isFile() || await sha256File(path) !== item.sha256) throw new Error(`recovery digest mismatch: ${name}`);
  }
  return record;
}
// Copy a verified generation to a private scratch directory for a transport to
// consume. Recheck the copied bytes against the independent receipt: validation
// of the source before copy alone would leave a concurrent-change window. This
// helper does not establish producer provenance or coordinate retention; callers
// must do both before using it in the workflow, and remove the returned directory.
export async function snapshotRecovery({ root, env, config, files, receipt, scratch }) {
  const id = identity(env, config, files, receipt);
  const digests = receiptDigests(receipt, id);
  await readRecovery({ root, env, config, files, receipt });
  realDir(scratch);
  const dir = mkdtempSync(join(scratch, 'hub-handoff-recovery-'));
  try {
    const source = join(root, ...id.folder.split('/'), String(id.attempt));
    for (const name of id.names) {
      const path = join(dir, name);
      copyFileSync(join(source, name), path);
      if (await sha256File(path) !== digests.get(name)) throw new Error(`recovery snapshot digest mismatch: ${name}`);
    }
    return { dir, files: id.names, attempt: id.attempt };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function saveRecovery({ root, env, config, out, files, receipt }) {
  const id = identity(env, config, files, receipt);
  if (id.attempt !== Number(env.GITHUB_RUN_ATTEMPT)) throw new Error('recovery save requires current producer attempt');
  const digests = receiptDigests(receipt, id);
  mkdirSync(root, { recursive: true }); realDir(root);
  const [repo, run] = id.folder.split('/'); const repoDir = join(root, repo);
  mkdirSync(repoDir, { recursive: true }); realDir(repoDir);
  const parent = join(repoDir, run);
  mkdirSync(parent, { recursive: true }); realDir(parent);
  const destination = join(parent, String(id.attempt)); const temp = join(parent, `.incoming-${id.attempt}-${randomUUID()}`);
  mkdirSync(temp);
  try {
    const entries = [];
    for (const name of id.names) {
      const source = join(out, name);
      if (!lstatSync(source).isFile()) throw new Error(`recovery source not a regular file: ${name}`);
      const sha256 = await sha256File(source);
      if (sha256 !== digests.get(name)) throw new Error(`recovery source digest mismatch: ${name}`);
      copyFileSync(source, join(temp, name));
      if (await sha256File(join(temp, name)) !== sha256) throw new Error(`recovery digest changed: ${name}`);
      entries.push({ name, sha256 });
    }
    const record = { identity: id, files: entries };
    writeFileSync(join(temp, 'manifest.json'), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    try { renameSync(temp, destination); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      const existing = await readRecovery({ root, env, config, files, receipt });
      if (JSON.stringify(existing) !== JSON.stringify(record)) throw new Error('recovery content conflict');
      return existing;
    }
    return record;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
