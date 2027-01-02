// Run evidence on big-chungus, never in GitHub artifact storage (Jarad, 2026-12-21: "never use that! Use big-chungus").
// The android job's recovery evidence (play-recovery-N, release-recovery-N, play-bundle) used to go up as run artifacts
// and come back with download-artifact on a rerun. The account's artifact quota filled on 2026-12-20 and stopped every
// hub app's deploy (MOBI-119). Every Linux hub job runs on a self-hosted runner on big-chungus as the same user, so a
// rerun of the same run reads the evidence back from this host's disk.
//
// Layout: <root>/<owner>/<repo>/<run_id>/<name>/<files>, the same tree download-artifact produced under
// recovery-<run>-<attempt>/, so recoverPlay and the release recovery read it unchanged.
// Root: HUB_RUN_EVIDENCE_ROOT, else ~/.local/state/mobile-deploy-hub/run-evidence.
// Old builds are not kept (Jarad, 2026-12-12 and 2027-01-01): see prune(). Age never decides, order does.
import { chmodSync, cpSync, existsSync, globSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BINARY = /\.(apk|aab|ipa|tgz)$/;
const NAME = /^(play-recovery-[1-9]\d*|play-intent-[1-9]\d*|release-recovery-[1-9]\d*|play-bundle)$/;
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
  if (kind === 'play-intent') return { name: `play-intent-${attempt}`, patterns: ['*.json', '*.aab', '*.aab.sha256', '*.apk', 'editions/**/*.apk', 'editions/**/*.json'], overwrite: false };
  if (kind === 'play-recovery') return { name: `play-recovery-${attempt}`, patterns: ['**/*'], overwrite: false };
  if (kind === 'release-recovery') return { name: `release-recovery-${attempt}`, patterns: ['*.json', '*.apk', 'editions/**/*.json', 'editions/**/*.apk'], overwrite: false };
  const bundle = /^play-bundle:([^/\\]+)$/.exec(kind ?? '');
  if (bundle && bundle[1] !== '.' && bundle[1] !== '..') return { name: 'play-bundle', patterns: [bundle[1], `${bundle[1]}.sha256`], overwrite: true };
  throw new Error(`HUB_EVIDENCE_REFUSED unknown evidence ${JSON.stringify(kind)} (play-recovery, release-recovery, play-bundle:<file>)`);
}

// retain: copy the selected files under from/ into this run's store. Like upload-artifact with if-no-files-found: error,
// an empty selection fails. A per-attempt name is never overwritten; play-bundle is (overwrite: true before).
export function retain({ env, kind, from }) {
  const { name, patterns, overwrite } = selection(kind, env.GITHUB_RUN_ATTEMPT);
  const files = [...new Set(patterns.flatMap(pattern => globSync(pattern, { cwd: from })))]
    .filter(file => statSync(join(from, file)).isFile()).sort();
  if (!files.length) throw new Error(`HUB_EVIDENCE_REFUSED no files for ${name} under ${from}`);
  const dir = runDir(env), target = join(dir, name);
  if (existsSync(target) && !overwrite) throw new Error(`HUB_EVIDENCE_REFUSED ${name} is already retained for this run`);
  mkdirSync(dir, { recursive: true });
  const staging = join(dir, `.${name}.${process.pid}.tmp`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  chmodSync(staging, 0o700);
  for (const file of files) {
    mkdirSync(join(staging, file, '..'), { recursive: true, mode: 0o700 });
    cpSync(join(from, file), join(staging, file), { dereference: true });
    chmodSync(join(staging, file), 0o600);
  }
  if (existsSync(target)) rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
  prune(env);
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

// An app keeps the builds of this run and of the newest release before it (the one players have while this run is
// unfinished, or needs again if it fails). Runs older than that one lose their binaries and keep every receipt, so a
// recovery of one of them stops at the missing file instead of shipping an old build again. Run ids only grow, and
// nothing newer than the kept release is touched, so a run still working never loses a file.
export function prune(env) {
  const here = runDir(env), runs = join(here, '..');
  const older = readdirSync(runs, { withFileTypes: true }).filter(e => e.isDirectory() && RUN.test(e.name) && BigInt(e.name) < BigInt(env.GITHUB_RUN_ID)).map(e => e.name)
    .sort((a, b) => (BigInt(a) < BigInt(b) ? 1 : -1));
  const binaries = run => readdirSync(join(runs, run), { recursive: true, withFileTypes: true }).filter(e => e.isFile() && BINARY.test(e.name)).map(e => join(e.parentPath, e.name));
  const released = older.findIndex(run => binaries(run).some(file => /\/release-recovery-[1-9]\d*\//.test(file)));
  if (released < 0) return [];
  const gone = older.slice(released + 1).flatMap(binaries);
  for (const file of gone) rmSync(file, { force: true });
  if (gone.length) console.log(`HUB_EVIDENCE_PRUNED ${gone.length} old build file(s) from runs before ${older[released]}`);
  return gone;
}
