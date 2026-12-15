// Handoff retention never deletes a mutable numeric run folder during startup. Only a directory atomically retired
// by its own successful consumer is eligible for host-wide cleanup. Linux staging retains its separate legacy rule.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export const rerunWindowMs = 48 * 60 * 60_000;
export const maxRunFolderAgeMs = 30 * 24 * 60 * 60_000; // legacy test fixture age; never proof of safety
const safe = /^[A-Za-z0-9._-]+$/;

// Refuse symlinks in any existing component, including the configured root itself.
function realDirectory(path) {
  const absolute = resolve(path);
  if (!isAbsolute(absolute)) throw new Error('retention root must be absolute');
  const parts = [];
  for (let p = absolute; p !== dirname(p); p = dirname(p)) parts.push(p);
  parts.push(parse(absolute).root);
  for (const part of parts.reverse()) {
    let stat;
    try { stat = lstatSync(part); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    if (!stat.isDirectory()) throw new Error(`retention refuses symlink or non-directory: ${part}`);
  }
  return true;
}

export const retiredAgeMs = 24 * 60 * 60_000;
const terminalMarker = '.hub-handoff-terminal.json';
const terminalName = /^\.retired-(\d+)-(\d+)-([a-f0-9-]{36})$/;

// Rename first: any producer recreating <run> publishes to a different inode, never the retired directory.
// A crash between rename and marker leaves an unmarked generation retained, not guessed safe.
export function retireHandoffFolder(root, env = process.env, log = () => {}) {
  const self = runFolderOf(env);
  const attempt = String(env.GITHUB_RUN_ATTEMPT ?? '');
  if (!self || !/^[1-9]\d*$/.test(attempt) || !realDirectory(root)) return false;
  const parent = join(root, self.repo);
  const current = join(parent, self.run);
  if (!realDirectory(parent) || !realDirectory(current)) return false;
  const id = randomUUID();
  const retired = join(parent, `.retired-${self.run}-${attempt}-${id}`);
  renameSync(current, retired);
  writeFileSync(join(retired, terminalMarker), JSON.stringify({ schema: 1, repo: self.full, run: self.run, attempt, id, retired_at: Date.now() }), { flag: 'wx' });
  log(`HUB_RETENTION retired ${self.repo}/${self.run} attempt=${attempt}`);
  return true;
}

// A validated terminal name and marker identify only retired generations, never a live numeric path.
export function pruneHandoffFolders({ root, apps, now = Date.now(), log = () => {}, remove = rmSync }) {
  const removed = [];
  if (!realDirectory(root)) return removed;
  const byFolder = new Map();
  for (const full of apps) {
    const identity = runFolderOf({ GITHUB_REPOSITORY: full, GITHUB_RUN_ID: '1' });
    if (!identity || identity.full !== full) continue;
    const values = byFolder.get(identity.repo) ?? [];
    values.push(full); byFolder.set(identity.repo, values);
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const matches = byFolder.get(entry.name);
    if (!entry.isDirectory() || matches?.length !== 1) continue;
    const parent = join(root, entry.name);
    try {
      if (!realDirectory(parent)) continue;
      for (const dir of readdirSync(parent, { withFileTypes: true })) {
        const match = terminalName.exec(dir.name);
        if (!dir.isDirectory() || !match) continue;
        const path = join(parent, dir.name);
        try {
          if (!realDirectory(path)) continue;
          const markerPath = join(path, terminalMarker);
          if (!lstatSync(markerPath).isFile()) continue;
          const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
          if (marker.schema !== 1 || marker.repo !== matches[0] || marker.run !== match[1] || marker.attempt !== match[2] || marker.id !== match[3] || !Number.isSafeInteger(marker.retired_at) || now - marker.retired_at < retiredAgeMs) continue;
          remove(path, { recursive: true, force: true });
          removed.push(`${entry.name}/${dir.name}`);
          log(`HUB_RETENTION removed retired ${entry.name}/${dir.name}`);
        } catch (error) { if (error.code !== 'ENOENT') log(`::warning::handoff retention ${entry.name}/${dir.name}: ${error.message}`); }
      }
    } catch (error) { if (error.code !== 'ENOENT') log(`::warning::handoff retention ${entry.name}: ${error.message}`); }
  }
  return removed;
}

// `<owner>-<repo>` and the run id of this job, or null outside Actions.
export function runFolderOf(env = process.env) {
  const components = String(env.GITHUB_REPOSITORY ?? '').split('/');
  if (components.length !== 2) return null;
  const [owner, repo] = components;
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
  if (!realDirectory(root) || !realDirectory(repository) || !realDirectory(path)) return false;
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
  if (!realDirectory(root) || !realDirectory(repository) || !realDirectory(path)) return false;
  rmSync(path, { recursive: true, force: true });
  log(`HUB_RETENTION removed ${self.repo}/${self.run} (this run's lane succeeded)`);
  return true;
}
