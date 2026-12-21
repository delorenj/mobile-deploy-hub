// Run evidence on big-chungus, never in GitHub artifact storage (Jarad, 2026-12-21: "never use that! Use big-chungus").
// The android job's recovery evidence (play-recovery-N, release-recovery-N, play-bundle) used to go up as run artifacts
// and come back with download-artifact on a rerun. The account's artifact quota filled on 2026-12-20 and stopped every
// hub app's deploy (MOBI-119). Every Linux hub job runs on a self-hosted runner on big-chungus as the same user, so a
// rerun of the same run reads the evidence back from this host's disk.
//
// Layout: <root>/<owner>/<repo>/<run_id>/<name>/<files>, the same tree download-artifact produced under
// recovery-<run>-<attempt>/, so recoverPlay and the release recovery read it unchanged.
// Root: HUB_RUN_EVIDENCE_ROOT, else ~/.local/state/mobile-deploy-hub/run-evidence.
// Retention: retain removes this repo's run directories older than RETAIN_DAYS. Only a rerun of the same run reads them.
import { cpSync, existsSync, globSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';

export const RETAIN_DAYS = 14;
const NAME = /^(play-recovery-[1-9]\d*|release-recovery-[1-9]\d*|play-bundle)$/;
const OWNER_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUN = /^[1-9]\d*$/;

export const evidenceRoot = env => env.HUB_RUN_EVIDENCE_ROOT || join(homedir(), '.local/state/mobile-deploy-hub/run-evidence');

function runDir(env) {
  const repo = env.GITHUB_REPOSITORY, run = env.GITHUB_RUN_ID;
  if (!OWNER_REPO.test(repo ?? '') || repo.split('/').some(part => part === '.' || part === '..')) throw new Error('HUB_EVIDENCE_REFUSED invalid GITHUB_REPOSITORY');
  if (!RUN.test(run ?? '')) throw new Error('HUB_EVIDENCE_REFUSED invalid GITHUB_RUN_ID');
  return join(evidenceRoot(env), repo, run);
}

// What one evidence name holds, relative to hub-out/android.
export function selection(kind, attempt) {
  if (!RUN.test(String(attempt ?? ''))) throw new Error('HUB_EVIDENCE_REFUSED invalid GITHUB_RUN_ATTEMPT');
  if (kind === 'play-recovery') return { name: `play-recovery-${attempt}`, patterns: ['**/*'], overwrite: false };
  if (kind === 'release-recovery') return { name: `release-recovery-${attempt}`, patterns: ['*.json', '*.apk', 'editions/**/*.json', 'editions/**/*.apk'], overwrite: false };
  const bundle = /^play-bundle:([^/\\]+)$/.exec(kind ?? '');
  if (bundle && bundle[1] !== '.' && bundle[1] !== '..') return { name: 'play-bundle', patterns: [bundle[1], `${bundle[1]}.sha256`], overwrite: true };
  throw new Error(`HUB_EVIDENCE_REFUSED unknown evidence ${JSON.stringify(kind)} (play-recovery, release-recovery, play-bundle:<file>)`);
}

// retain: copy the selected files under from/ into this run's store. Like upload-artifact with if-no-files-found: error,
// an empty selection fails. A per-attempt name is never overwritten; play-bundle is (overwrite: true before).
export function retain({ env, kind, from, now = Date.now() }) {
  const { name, patterns, overwrite } = selection(kind, env.GITHUB_RUN_ATTEMPT);
  const files = [...new Set(patterns.flatMap(pattern => globSync(pattern, { cwd: from })))]
    .filter(file => statSync(join(from, file)).isFile()).sort();
  if (!files.length) throw new Error(`HUB_EVIDENCE_REFUSED no files for ${name} under ${from}`);
  const dir = runDir(env), target = join(dir, name);
  if (existsSync(target) && !overwrite) throw new Error(`HUB_EVIDENCE_REFUSED ${name} is already retained for this run`);
  mkdirSync(dir, { recursive: true });
  const staging = join(dir, `.${name}.${process.pid}.tmp`);
  rmSync(staging, { recursive: true, force: true });
  for (const file of files) {
    mkdirSync(join(staging, file, '..'), { recursive: true });
    cpSync(join(from, file), join(staging, file), { dereference: true });
  }
  if (existsSync(target)) rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
  prune(env, now);
  console.log(`HUB_EVIDENCE_RETAINED ${name} ${files.length} file(s) at ${target} (big-chungus)`);
  return { name, target, files };
}

// restore: copy every retained name of this run into into/ (the recovery-<run>-<attempt> directory). Nothing retained
// is not an error: the recovery readers decide what a missing receipt means.
export function restore({ env, into }) {
  const dir = runDir(env);
  const names = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && NAME.test(e.name)).map(e => e.name).sort() : [];
  mkdirSync(into, { recursive: true });
  for (const name of names) cpSync(join(dir, name), join(into, name), { recursive: true });
  console.log(`HUB_EVIDENCE_RESTORED ${names.length ? names.join(', ') : 'nothing'} from ${dir} into ${into}`);
  return names;
}

export function prune(env, now = Date.now()) {
  const repoDir = join(runDir(env), '..');
  const cutoff = now - RETAIN_DAYS * 86_400_000;
  const removed = [];
  for (const entry of readdirSync(repoDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !RUN.test(entry.name) || entry.name === env.GITHUB_RUN_ID) continue;
    const path = join(repoDir, entry.name);
    if (statSync(path).mtimeMs < cutoff) { rmSync(path, { recursive: true, force: true }); removed.push(relative(evidenceRoot(env), path)); }
  }
  return removed;
}
