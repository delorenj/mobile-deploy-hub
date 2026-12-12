// Run-folder retention shared by the Mac handoff and Linux staging. An unreadable run or a failed run is not
// proof that its handoff is safe to delete; retain it for recovery. The current implementation can only resolve
// the current repository's GitHub state and does not yet provide host-wide authoritative expiry.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

export const rerunWindowMs = 48 * 60 * 60_000;
export const maxRunFolderAgeMs = 30 * 24 * 60 * 60_000; // unknown state: GitHub's own re-run limit
const safe = /^[A-Za-z0-9._-]+$/;

// `<owner>-<repo>` and the run id of this job, or null outside Actions.
export function runFolderOf(env = process.env) {
  const [owner, repo] = String(env.GITHUB_REPOSITORY ?? '').split('/');
  const run = String(env.GITHUB_RUN_ID ?? '');
  if (!safe.test(owner ?? '') || !safe.test(repo ?? '') || !/^\d+$/.test(run)) return null;
  return { repo: `${owner}-${repo}`, run, full: `${owner}/${repo}` };
}

// A run's state from GitHub: { status, conclusion, endedMs } or null when it cannot be read (no token, 404, network).
export function githubRunState(full, run, env = process.env, invoke = spawnSync) {
  if (!env.GH_TOKEN && !env.GITHUB_TOKEN) return null;
  const result = invoke('gh', ['api', `repos/${full}/actions/runs/${run}`, '--jq', '{status: .status, conclusion: .conclusion, updated_at: .updated_at}'], {
    env: { ...env, GH_TOKEN: env.GH_TOKEN || env.GITHUB_TOKEN }, encoding: 'utf8', timeout: 30_000,
  });
  if (result.error || result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    if (typeof parsed?.status !== 'string') return null;
    const ended = Date.parse(parsed.updated_at ?? '');
    return { status: parsed.status, conclusion: parsed.conclusion ?? null, endedMs: Number.isFinite(ended) ? ended : null };
  } catch { return null; }
}

// The newest write anywhere in a run folder (a directory's own mtime misses writes inside its subdirectories).
export function newestWriteMs(path) {
  let newest = lstatSync(path).mtimeMs;
  for (const name of readdirSync(path, { recursive: true })) {
    try { newest = Math.max(newest, lstatSync(join(path, String(name))).mtimeMs); } catch { /* removed meanwhile */ }
  }
  return newest;
}

// Applies the rule above under `root`; returns the removed `<repo>/<run>` names. `stateOf(full, run)` is injectable.
export function pruneRunFolders({ root, env = process.env, now = Date.now(), stateOf = (full, run) => githubRunState(full, run, env), log = () => {} }) {
  const removed = [];
  if (!existsSync(root)) return removed;
  const self = runFolderOf(env);
  const drop = (repo, run, why) => {
    rmSync(join(root, repo, run), { recursive: true, force: true });
    removed.push(`${repo}/${run}`);
    log(`HUB_RETENTION removed ${repo}/${run} (${why})`);
  };
  for (const repo of readdirSync(root, { withFileTypes: true })) {
    if (!repo.isDirectory() || !safe.test(repo.name)) continue;
    const own = self?.repo === repo.name;
    const runs = readdirSync(join(root, repo.name), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name));
    for (const { name: run } of runs) {
      if (own && run === self.run) continue;
      const state = own ? stateOf(self.full, run) : null;
      if (state && state.status !== 'completed') continue; // queued, waiting or in progress: a sibling still needs it
      if (state?.conclusion === 'success') { drop(repo.name, run, 'run succeeded'); continue; }
      // Age and an unreadable run cannot establish that a queued or recoverable job is safe to delete.
      // Failed runs remain available for GitHub's supported rerun period; absent authoritative expiry,
      // retain them rather than guessing. Other repositories require their own readable authority.
    }
  }
  return removed;
}

// A lane that reads its run folder marks it used first, so a rerun of an old failed run is never taken for abandoned.
export function touchRunFolder(root, env = process.env) {
  const self = runFolderOf(env);
  if (!self) return false;
  const repository = join(root, self.repo);
  const path = join(repository, self.run);
  if (!existsSync(path)) return false;
  if (!lstatSync(repository).isDirectory() || !lstatSync(path).isDirectory()) throw new Error('handoff retention refuses a symlink or non-directory');
  const now = new Date();
  utimesSync(path, now, now);
  return true;
}

// A lane that succeeded removes its own run folder: call it last, after everything that can still fail the job.
export function dropRunFolder(root, env = process.env, log = () => {}) {
  const self = runFolderOf(env);
  if (!self) return false;
  const repository = join(root, self.repo);
  const path = join(repository, self.run);
  if (!existsSync(path)) return false;
  if (!lstatSync(repository).isDirectory() || !lstatSync(path).isDirectory()) throw new Error('handoff retention refuses a symlink or non-directory');
  rmSync(path, { recursive: true, force: true });
  log(`HUB_RETENTION removed ${self.repo}/${self.run} (this run's lane succeeded)`);
  return true;
}
