// MOBI-95: the hub keeps the current build and nothing older. The owner, 2026-12-12: "There is absolutely no reason to
// keep copies of builds. My disk space is extremely limited and the number of times I have needed an old build is zero."
//
// Per-run folders (the Mac's Xcode handoff, big-chungus staging) live at <root>/<owner>-<repo>/<run id>/. One rule for
// both, so "Re-run failed jobs" keeps working and a queued sibling never loses its input (ios and android have no
// concurrency group, AD-21: several runs of one repo can wait in the device Queue at once):
//   - a lane that reads a run folder marks it used as it starts (`touchRunFolder`), a rerun included;
//   - a lane removes its own folder as the last thing it does, only once it has succeeded (`dropRunFolder`);
//   - a lane that fails keeps its own folder, so a rerun of the failed job finds it;
//   - at the start of a lane, this repo's other folders are judged by their GitHub run (`pruneRunFolders`): a run that
//     is queued or in progress stays whatever its age; a run that succeeded goes; a run that failed or was cancelled
//     stays for 48 hours after it ended (its "Re-run failed jobs" window, from the run's updated_at);
//   - another app's folder, or one whose run cannot be read, goes only when nothing has used or written it for 30 days.
//     GitHub refuses to re-run a workflow run older than 30 days, and a run is never newer than its folder's last
//     write, so such a folder can belong to no live or revivable run: no race with a starting rerun, no guess at when
//     a run ended. Each app's own lanes clear its own finished runs long before that.
//   A rerun of a failure more than 48 h after it ended runs the whole deploy again, and the missing-input error says so.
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
      if (state && Number.isFinite(state.endedMs)) {
        if (now - state.endedMs > rerunWindowMs) drop(repo.name, run, `run ${state.conclusion ?? 'completed'} over 48 h ago`);
        continue;
      }
      let idle;
      try { idle = now - newestWriteMs(join(root, repo.name, run)); } catch { continue; }
      if (idle > maxRunFolderAgeMs) drop(repo.name, run, 'state unknown, unused for 30 days');
    }
  }
  return removed;
}

// A lane that reads its run folder marks it used first, so a rerun of an old failed run is never taken for abandoned.
export function touchRunFolder(root, env = process.env) {
  const self = runFolderOf(env);
  if (!self) return false;
  const path = join(root, self.repo, self.run);
  if (!existsSync(path)) return false;
  const now = new Date();
  utimesSync(path, now, now);
  return true;
}

// A lane that succeeded removes its own run folder: call it last, after everything that can still fail the job.
export function dropRunFolder(root, env = process.env, log = () => {}) {
  const self = runFolderOf(env);
  if (!self) return false;
  const path = join(root, self.repo, self.run);
  if (!existsSync(path)) return false;
  rmSync(path, { recursive: true, force: true });
  log(`HUB_RETENTION removed ${self.repo}/${self.run} (this run's lane succeeded)`);
  return true;
}
