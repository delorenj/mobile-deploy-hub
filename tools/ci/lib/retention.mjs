// Handoff retention uses GitHub's run identity and terminal state; age alone never proves safety.
// Linux staging retains its separate rule.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
// GitHub allows a rerun for 30 days from the initial run. Add a day of clock margin.
export const handoffExpiryMs = 31 * 24 * 60 * 60_000;
// Legacy producers do not take a handoff lock. A terminal run and a quiet tree are both required.
export const handoffQuietMs = 4 * 60 * 60_000;
const terminalMarker = '.hub-handoff-terminal.json';
const terminalName = /^\.retired-(\d+)-(\d+)-([a-f0-9-]{36})$/;

// Rename separates names only; an open producer can still write the retired inode.
// Never use this as evidence of producer exclusion or as a basis for deletion.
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

// Remove one receipt-bound v2 generation only. Caller establishes producer
// completion and serializes consumers using the mac-ios lock.
export function dropHandoffGeneration(root, env, attempt, id, log = () => {}) {
  const self = runFolderOf(env);
  if (!self || !/^[1-9]\d*$/.test(String(attempt ?? '')) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id ?? '')) return false;
  const path = join(root, '.v2', self.repo, self.run, String(attempt), id);
  if (!realDirectory(path)) return false;
  rmSync(path, { recursive: true, force: true });
  log(`HUB_RETENTION removed ${self.repo}/${self.run}/${attempt}/${id}`);
  return true;
}

// The sweep runs while its caller holds the shared mac-ios lock, so all of it is bounded: this many GitHub reads and this much
// time, checked before every folder it looks at and every file it removes. What it does not reach is left for a later lane.
export const sweepLookups = 10;
export const sweepBudgetMs = 60_000;
const generationName = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The published generations in one run folder, as `<attempt>/<id>` with the time each was last written.
function generationsOf(runPath, remaining) {
  const found = [];
  for (const attempt of readdirSync(runPath, { withFileTypes: true })) {
    if (!attempt.isDirectory() || !/^[1-9]\d*$/.test(attempt.name)) continue;
    const attemptPath = join(runPath, attempt.name);
    if (!realDirectory(attemptPath)) continue;
    for (const generation of readdirSync(attemptPath, { withFileTypes: true })) {
      if (remaining() <= 0) return [];
      if (!generation.isDirectory() || !generationName.test(generation.name)) continue;
      found.push({ name: `${attempt.name}/${generation.name}`, writtenMs: lstatSync(join(attemptPath, generation.name)).mtimeMs });
    }
  }
  return found;
}

// Removes a folder file by file, never through a symlink, and stops when the time is up: false means some of it is still there.
export function removeWithin(path, remaining) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (remaining() <= 0) return false;
    const child = join(path, entry.name);
    if (!entry.isDirectory()) unlinkSync(child);
    else if (!removeWithin(child, remaining)) return false;
  }
  rmdirSync(path);
  return true;
}

// Caller holds mac-ios. Only immutable, uniquely published generations are
// eligible. Unfenced legacy paths and in-progress incoming copies are untouched.
// GitHub is asked only about a run that could be removed: one that still holds a generation, all of them older than the expiry. A
// run was alive when its generation was written, so a newer one proves the run has not expired; the age alone never removes anything.
export function pruneHandoffFolders({ root, apps = [], env = process.env, now = Date.now(), stateOf = (full, run, timeoutMs) => githubRunState(full, run, env, spawnSync, { handoff: true, hostLogin: true, timeoutMs }), remove = removeWithin, log = () => {}, lookups = sweepLookups, budgetMs = sweepBudgetMs, clock = () => performance.now() }) {
  const removed = [];
  const started = clock();
  const remaining = () => budgetMs - (clock() - started);
  if (!realDirectory(root)) return removed;
  const base = join(root, '.v2');
  if (!realDirectory(base)) return removed;
  const identities = new Map();
  for (const full of apps) {
    const match = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(full);
    if (!match) continue;
    const key = `${match[1]}-${match[2]}`;
    identities.set(key, identities.has(key) ? null : full);
  }
  const self = runFolderOf(env);
  const candidates = [];
  for (const [repo, full] of identities) {
    if (remaining() <= 0) break;
    try {
      if (!full || !realDirectory(join(base, repo))) continue;
      for (const entry of readdirSync(join(base, repo), { withFileTypes: true })) {
        if (remaining() <= 0) break;
        const run = entry.name;
        if (!entry.isDirectory() || !/^\d+$/.test(run) || (full === self?.full && run === self.run)) continue;
        try {
          const runPath = join(base, repo, run);
          if (!realDirectory(runPath)) continue;
          const generations = generationsOf(runPath, remaining);
          if (generations.length && generations.every(({ writtenMs }) => writtenMs <= now - handoffExpiryMs)) candidates.push({ repo, full, run, generations });
        } catch (error) { log(`::warning::handoff retention skipped ${repo}/${run}: ${error.message}`); }
      }
    } catch (error) { log(`::warning::handoff retention skipped ${repo}: ${error.message}`); }
  }
  if (remaining() <= 0) { log('HUB_RETENTION sweep stopped at its time limit while it was still looking; a later lane goes on'); return removed; }
  // Each lane starts at a different place, so runs GitHub will not show us cannot use up every sweep and hide the rest.
  const first = candidates.length && self ? Number(BigInt(self.run) % BigInt(candidates.length)) : 0;
  const queue = [...candidates.slice(first), ...candidates.slice(0, first)];
  for (const [index, { repo, full, run, generations }] of queue.entries()) {
    if (index >= lookups || remaining() <= 0) {
      log(`HUB_RETENTION sweep stopped at its limit; ${queue.length - index} old run folders wait for a later lane`);
      break;
    }
    let state;
    try { state = stateOf(full, run, Math.max(1, Math.min(30_000, Math.ceil(remaining())))); } catch (error) { log(`::warning::handoff state unknown ${full}/${run}: ${error.message}`); continue; }
    if (!state) { log(`::warning::handoff state unknown ${full}/${run}; check host gh Actions read access`); continue; }
    if (state.status !== 'completed' || typeof state.conclusion !== 'string' || !Number.isFinite(state.createdMs) || !Number.isFinite(state.endedMs) || state.createdMs > now - handoffExpiryMs || state.endedMs > now - handoffExpiryMs) continue;
    for (const { name, writtenMs } of generations) {
      if (remaining() <= 0) break;
      try {
        const path = join(base, repo, run, name);
        if (!realDirectory(path)) continue;
        if (remove(path, remaining) === false) {
          // Taking files out made the folder look new. Put its age back, so the next lane finishes the job.
          utimesSync(path, new Date(writtenMs), new Date(writtenMs));
          log(`HUB_RETENTION out of time in ${repo}/${run}/${name}; a later lane removes the rest`);
          break;
        }
        removed.push(`${repo}/${run}/${name}`);
        log(`HUB_RETENTION removed ${removed.at(-1)} (terminal and expired)`);
      } catch (error) {
        log(`::warning::handoff retention could not remove ${repo}/${run}/${name}: ${error.message}`);
      }
    }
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
export function githubRunState(full, run, env = process.env, invoke = spawnSync, { handoff = false, hostLogin = false, timeoutMs = 30_000 } = {}) {
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(full ?? '') || !/^\d+$/.test(String(run ?? ''))) return null;
  if (!hostLogin && !env.GH_TOKEN && !env.GITHUB_TOKEN) return null;
  const clean = { ...env };
  if (hostLogin) { delete clean.GH_TOKEN; delete clean.GITHUB_TOKEN; }
  else clean.GH_TOKEN = env.GH_TOKEN || env.GITHUB_TOKEN;
  const result = invoke('gh', ['api', `repos/${full}/actions/runs/${run}`], {
    env: clean, encoding: 'utf8', timeout: timeoutMs,
  });
  if (result.error || result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    if (typeof parsed?.status !== 'string') return null;
    const ended = Date.parse(parsed.updated_at ?? '');
    const created = Date.parse(parsed.created_at ?? '');
    if (handoff && (String(parsed.id) !== String(run) || parsed.repository?.full_name !== full || parsed.path !== '.github/workflows/deploy.yml' || parsed.event !== 'workflow_dispatch')) return null;
    return { status: parsed.status, conclusion: parsed.conclusion ?? null, endedMs: Number.isFinite(ended) ? ended : null, createdMs: Number.isFinite(created) ? created : null };
  } catch { return null; }
}

// The newest write anywhere in a run folder (a directory's own mtime misses writes inside its subdirectories).
export function newestWriteMs(path) {
  let newest = lstatSync(path).mtimeMs;
  for (const name of readdirSync(path, { recursive: true })) {
    try { newest = Math.max(newest, lstatSync(join(path, String(name))).mtimeMs); } catch (error) { if (error.code !== 'ENOENT') throw error; }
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
      if (state?.conclusion === 'success' && !existsSync(join(root, repo.name, run, 'ios'))) { drop(repo.name, run, 'run succeeded'); continue; }
      // A later job step can fail after successful delivery. Preserve iOS
      // staging for a rerun; reclaiming it needs producer exclusion.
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
