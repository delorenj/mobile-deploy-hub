// MOBI-79: Play uploads of one app in the order their codes were planned.
//
// Plans of one app run one at a time (the plan concurrency group), so codes are planned in order, but the uploads that follow
// are not: run A plans 5, run B plans 6, and B's upload can reach Play first, after which Play refuses A's 5 for good
// (HUB_PLAY_CODE_BLOCKED). So a real --play plan notes its planned code here once its version is pushed, and the Play step
// waits, before it opens an edit, while a lower code of the same Play package is still noted. Every upload clears its own note
// when it ends (uploaded or not), and announce clears the run's notes at the end of every run, so a run that never reaches its
// upload (a failed build, a cancelled run) holds nobody past its own end. A rerun (`gh run rerun --failed`) does not rerun the
// plan, so the android lane notes the run's code again when it starts (review): while the rerun builds, later uploads wait.
// A code this run already uploaded (an earlier attempt's Play step succeeded, a later step failed) is marked `<run>.uploaded`
// and never noted again, so a rerun of the Release holds nobody (re-review).
//
// The wait is bounded twice: PLAY_ORDER_WAIT_MS, and the android job's own deadline less PLAY_ORDER_RESERVE_MS for the upload
// and the steps after it (playOrderDeadline; GitHub kills the job at timeout-minutes with no receipt, which would spend the
// version for nothing). A note expires on its own after PLAY_ORDER_TTL_MS (the Reservation ceiling): a stuck or lost note
// delays a later upload, it never stops it. After the wait the upload goes ahead and Play's own maximum still decides (a code
// at or below it is HUB_PLAY_CODE_BLOCKED, never a rollback). A lower code only ever waits for lower codes, so no two uploads
// wait for each other.
//
//   <lock dir>/play-order-<package slug>/<owner>--<repo>--<run>.json   {format, package, code, run_key, repo, run, noted_at, expires_at}
//
// The notes sit in the hub's one lock dir, beside play-edit-<package>: the Linux jobs (plan, android, announce) share it.
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { jobStart, jobTimeoutMs } from './deadline.mjs';
import { lockDir, runKey, writeFileAtomic } from './lock.mjs';

export const PLAY_ORDER_FORMAT = 1;
export const PLAY_ORDER_WAIT_MS = 25 * 60_000;
export const PLAY_ORDER_RESERVE_MS = 10 * 60_000;
export const PLAY_ORDER_POLL_MS = 15_000;
export const PLAY_ORDER_TTL_MS = 180 * 60_000;
const PREFIX = 'play-order-';
const UPLOADED = '.uploaded';

export const playOrderDir = (pkg, env = process.env) => join(lockDir(env), `${PREFIX}${String(pkg).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
const iso = ms => new Date(ms).toISOString();

// Notes this run's planned code for `pkg`. A no-op (null) outside a run. Never throws: ordering is an optimization, and an
// upload without a note behaves as before.
export function notePlayOrder({ pkg, code, env = process.env, now = Date.now, ttlMs = PLAY_ORDER_TTL_MS, log = console.log } = {}) {
  const key = runKey(env);
  const planned = Number(code);
  if (key === null || !pkg || !Number.isSafeInteger(planned) || planned < 1) return null;
  const at = now();
  const record = { format: PLAY_ORDER_FORMAT, package: pkg, code: planned, run_key: key, repo: env.GITHUB_REPOSITORY, run: String(env.GITHUB_RUN_ID), noted_at: iso(at), expires_at: iso(at + ttlMs) };
  try {
    writeFileAtomic(join(playOrderDir(pkg, env), `${key}.json`), `${JSON.stringify(record)}\n`);
    log(`HUB_PLAY_ORDER_NOTED ${pkg} versionCode=${planned} run=${key} until ${record.expires_at}`);
    return record;
  } catch (error) {
    log(`::warning::HUB_PLAY_ORDER_NOTE_FAILED ${pkg} versionCode=${planned}: ${error.message.split('\n')[0]}; this upload is not ordered`);
    return null;
  }
}

// The latest moment the Play step may still wait, in ms: the job's start plus HUB_JOB_TIMEOUT_MINUTES less the reserve the
// upload and the later steps of the job need. null outside a job with a known timeout (the wait keeps PLAY_ORDER_WAIT_MS).
export function playOrderDeadline({ env = process.env, start = jobStart, reserveMs = PLAY_ORDER_RESERVE_MS } = {}) {
  const timeout = jobTimeoutMs(env);
  if (timeout === null) return null;
  const began = start();
  return Number.isFinite(began) ? began + timeout - reserveMs : null;
}

// Marks `code` as uploaded to Play by this run, for the run's later attempts (rearm). Never throws.
export function markPlayUploaded({ pkg, code, env = process.env, now = Date.now, ttlMs = PLAY_ORDER_TTL_MS } = {}) {
  const key = runKey(env);
  const planned = Number(code);
  if (key === null || !pkg || !Number.isSafeInteger(planned)) return false;
  try {
    writeFileAtomic(join(playOrderDir(pkg, env), `${key}${UPLOADED}`), `${JSON.stringify({ package: pkg, code: planned, run_key: key, expires_at: iso(now() + ttlMs) })}\n`);
    return true;
  } catch { return false; }
}

// Whether this run already uploaded `code` of `pkg` (an unexpired mark for the same code).
export function playUploaded({ pkg, code, env = process.env, now = Date.now } = {}) {
  const key = runKey(env);
  if (key === null || !pkg) return false;
  try {
    const mark = JSON.parse(readFileSync(join(playOrderDir(pkg, env), `${key}${UPLOADED}`), 'utf8'));
    return mark?.code === Number(code) && Date.parse(mark.expires_at) > now();
  } catch { return false; }
}

// Every live note of `pkg`, lowest code first. Unreadable, foreign-package or expired notes are skipped (an expired one is
// also removed, by whoever sees it first).
export function playOrderNotes({ pkg, env = process.env, now = Date.now } = {}) {
  const dir = playOrderDir(pkg, env);
  let names = [];
  try { names = readdirSync(dir).filter(name => !name.startsWith('.')); } catch { return []; }
  const at = now();
  // Expired upload marks go with the notes.
  for (const name of names.filter(name => name.endsWith(UPLOADED))) {
    try { if (!(Date.parse(JSON.parse(readFileSync(join(dir, name), 'utf8')).expires_at) > at)) rmSync(join(dir, name), { force: true }); } catch { rmSync(join(dir, name), { force: true }); }
  }
  names = names.filter(name => name.endsWith('.json'));
  const notes = [];
  for (const name of names) {
    let record = null;
    try { record = JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { continue; }
    const expires = Date.parse(record?.expires_at);
    if (!record || record.package !== pkg || !Number.isSafeInteger(record.code) || !Number.isFinite(expires)) continue;
    if (expires <= at) { try { rmSync(join(dir, name), { force: true }); } catch { /* the next reader tries again */ } continue; }
    notes.push(record);
  }
  return notes.sort((a, b) => a.code - b.code || (a.run_key < b.run_key ? -1 : 1));
}

// Waits while another run's lower code of `pkg` is noted, at most `waitMs` and never past `deadline` (absolute ms, or null). Returns { waited_ms, ahead, timed_out }: `ahead` is
// what was still noted when the wait ended (empty unless it timed out). Outside a run, or without a code, it does not wait.
export async function waitForLowerCodes({ pkg, code, env = process.env, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), waitMs = PLAY_ORDER_WAIT_MS, deadline = null, pollMs = PLAY_ORDER_POLL_MS, log = console.log } = {}) {
  const key = runKey(env);
  const planned = Number(code);
  const start = now();
  if (key === null || !pkg || !Number.isSafeInteger(planned)) return { waited_ms: 0, ahead: [], timed_out: false };
  const lower = () => playOrderNotes({ pkg, env, now }).filter(note => note.code < planned && note.run_key !== key);
  let ahead = lower();
  if (ahead.length === 0) return { waited_ms: 0, ahead: [], timed_out: false };
  const names = list => list.map(note => `${note.code} (${note.run_key})`).join(', ');
  const until = Number.isFinite(deadline) ? Math.min(start + waitMs, deadline) : start + waitMs;
  const budget = Math.max(0, until - start);
  const why = until < start + waitMs ? ' (the job\'s deadline, less the upload\'s reserve)' : '';
  log(`HUB_PLAY_ORDER_WAIT ${pkg} versionCode=${planned}: lower codes of this app are still to upload: ${names(ahead)}; waiting up to ${Math.round(budget / 60_000)} min${why} so Play gets them first`);
  while (ahead.length > 0) {
    const left = until - now();
    if (left <= 0) {
      log(`HUB_PLAY_ORDER_TIMEOUT ${pkg} versionCode=${planned}: still ahead after ${Math.round((now() - start) / 60_000)} min${why}: ${names(ahead)}; uploading now (Play's maximum still decides)`);
      return { waited_ms: now() - start, ahead, timed_out: true };
    }
    await sleep(Math.min(pollMs, left));
    ahead = lower();
  }
  const waited = now() - start;
  log(`HUB_PLAY_ORDER_CLEAR ${pkg} versionCode=${planned}: no lower code is waiting any more (waited ${Math.round(waited / 1000)} s)`);
  return { waited_ms: waited, ahead: [], timed_out: false };
}

// Removes this run's notes: of `pkg` only, or (pkg null, announce at the end of the run) of every package. Returns how many
// were removed. Never throws.
export function clearPlayOrder({ pkg = null, env = process.env, log = console.log } = {}) {
  const key = runKey(env);
  if (key === null) return 0;
  let dirs = [];
  if (pkg) dirs = [playOrderDir(pkg, env)];
  else {
    try { dirs = readdirSync(lockDir(env)).filter(name => name.startsWith(PREFIX)).map(name => join(lockDir(env), name)); } catch { return 0; }
  }
  let removed = 0;
  for (const dir of dirs) {
    const path = join(dir, `${key}.json`);
    try {
      readFileSync(path);
      rmSync(path, { force: true });
      removed += 1;
      log(`HUB_PLAY_ORDER_CLEARED ${dir.split('/').pop().slice(PREFIX.length)} run=${key}`);
    } catch { /* nothing noted here */ }
  }
  return removed;
}
