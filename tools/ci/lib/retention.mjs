// Handoff retention uses GitHub's run identity and terminal state; age alone never proves safety.
// Linux staging retains its separate rule.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, opendirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
// time. Folders are read a few entries at a time, and the clock is checked before each such read, before every folder it looks
// into, every GitHub read, every file it removes and every folder it removes. One file operation that has started cannot be stopped.
export const sweepLookups = 10;
export const sweepBudgetMs = 60_000;
const entriesAtOnce = 32;
const generationName = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

class OutOfTime extends Error {}
const inTime = remaining => { if (remaining() <= 0) throw new OutOfTime('the sweep is out of time'); };

function someEntries(dir) {
  const entries = [];
  while (entries.length < entriesAtOnce) {
    const entry = dir.readSync();
    if (!entry) break;
    entries.push(entry);
  }
  return entries;
}

function* entriesOf(path, remaining) {
  inTime(remaining);
  const dir = opendirSync(path, { bufferSize: entriesAtOnce });
  try {
    for (let entries = someEntries(dir); entries.length; inTime(remaining), entries = someEntries(dir)) yield* entries;
  } finally { dir.closeSync(); }
}

// The published generations in one run folder, as `<attempt>/<id>` with the time each was last written, or none as soon as one of
// them is too new: then the run has not expired.
function expiredGenerations(runPath, writtenBefore, remaining) {
  const found = [];
  for (const attempt of entriesOf(runPath, remaining)) {
    inTime(remaining);
    if (!attempt.isDirectory() || !/^[1-9]\d*$/.test(attempt.name)) continue;
    const attemptPath = join(runPath, attempt.name);
    if (!realDirectory(attemptPath)) continue;
    for (const generation of entriesOf(attemptPath, remaining)) {
      inTime(remaining);
      if (!generation.isDirectory() || !generationName.test(generation.name)) continue;
      const writtenMs = lstatSync(join(attemptPath, generation.name)).mtimeMs;
      if (writtenMs > writtenBefore) return [];
      found.push({ name: `${attempt.name}/${generation.name}`, writtenMs });
    }
  }
  return found;
}

// Removes a folder piece by piece, never through a symlink, and stops when the time is up: false means some of it is still there.
// It opens the folder again for every few entries, because a listing that is still open may skip some once others are removed.
export function removeWithin(path, remaining) {
  for (;;) {
    if (remaining() <= 0) return false;
    const dir = opendirSync(path, { bufferSize: entriesAtOnce });
    let entries;
    try { entries = someEntries(dir); } finally { dir.closeSync(); }
    if (!entries.length) break;
    for (const entry of entries) {
      if (remaining() <= 0) return false;
      const child = join(path, entry.name);
      if (!entry.isDirectory()) unlinkSync(child);
      else if (!removeWithin(child, remaining)) return false;
    }
  }
  if (remaining() <= 0) return false;
  rmdirSync(path);
  return true;
}

// Taking files out makes a folder look new. Whatever stopped the removal, its age goes back, so a later lane finishes the job.
function restoreAge(path, writtenMs, label, log) {
  try { if (realDirectory(path)) utimesSync(path, new Date(writtenMs), new Date(writtenMs)); }
  catch (error) { log(`::warning::handoff retention could not put back the age of ${label}, so it waits until it is old again: ${error.message}`); }
}

// Caller holds mac-ios. Only immutable, uniquely published generations are
// eligible. Unfenced legacy paths and in-progress incoming copies are untouched.
// GitHub is asked only about a run that could be removed: one that still holds a generation, all of them older than the expiry. A
// run was alive when its generation was written, so a newer one proves the run has not expired; the age alone never removes anything.
// Each lane lists the run folders, starts at a different one and deals with each fully before the next. So a lane that runs out
// of time keeps what it has done, and no folder (slow to read, or of a run GitHub will not show us) hides the others for good.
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
  const expired = now - handoffExpiryMs;
  const skip = (what, error) => {
    if (error instanceof OutOfTime) throw error;
    log(`::warning::handoff retention skipped ${what}: ${error.message}`);
  };
  let asked = 0;
  try {
    const runs = [];
    for (const [repo, full] of identities) {
      try {
        if (!full || !realDirectory(join(base, repo))) continue;
        for (const entry of entriesOf(join(base, repo), remaining)) {
          if (entry.isDirectory() && /^\d+$/.test(entry.name) && !(full === self?.full && entry.name === self.run)) runs.push({ repo, full, run: entry.name });
        }
      } catch (error) { skip(repo, error); }
    }
    const first = runs.length && self ? Number(BigInt(self.run) % BigInt(runs.length)) : 0;
    for (let index = 0; index < runs.length; index++) {
      const { repo, full, run } = runs[(first + index) % runs.length];
      inTime(remaining);
      const runPath = join(base, repo, run);
      let generations = [];
      try { if (realDirectory(runPath)) generations = expiredGenerations(runPath, expired, remaining); } catch (error) { skip(`${repo}/${run}`, error); }
      if (!generations.length) continue;
      if (asked >= lookups) { log(`HUB_RETENTION sweep stopped after ${asked} GitHub reads; a later lane goes on`); break; }
      inTime(remaining);
      asked++;
      let state;
      try { state = stateOf(full, run, Math.max(1, Math.min(30_000, Math.ceil(remaining())))); } catch (error) { log(`::warning::handoff state unknown ${full}/${run}: ${error.message}`); continue; }
      if (!state) { log(`::warning::handoff state unknown ${full}/${run}; check host gh Actions read access`); continue; }
      if (state.status !== 'completed' || typeof state.conclusion !== 'string' || !Number.isFinite(state.createdMs) || !Number.isFinite(state.endedMs) || state.createdMs > expired || state.endedMs > expired) continue;
      for (const { name, writtenMs } of generations) {
        inTime(remaining);
        const path = join(runPath, name);
        const label = `${repo}/${run}/${name}`;
        try {
          if (!realDirectory(path)) continue;
          if (remove(path, remaining) !== false) {
            removed.push(label);
            log(`HUB_RETENTION removed ${label} (terminal and expired)`);
            continue;
          }
          log(`HUB_RETENTION out of time in ${label}; a later lane removes the rest`);
        } catch (error) { log(`::warning::handoff retention could not remove ${label}: ${error.message}`); }
        restoreAge(path, writtenMs, label, log);
      }
    }
  } catch (error) {
    if (!(error instanceof OutOfTime)) throw error;
    log(`HUB_RETENTION sweep stopped at its time limit of ${Math.round(budgetMs / 1000)} s; a later lane goes on`);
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
