#!/usr/bin/env node
// Autoship (TOLT-371): keep every opted-in app delivered without a person typing `mise run ship`. One pass per app, under
// a per-app lock, judged by the last real run's completion verdict (never by a tag alone):
//
//   BUSY         a real run is queued or running; nothing to do until it ends
//   RECOVER      the last real run spent its version and is red: ship reruns its failed jobs once (same version)
//   FAILED       still red after that one rerun, a redelivery that still owes, an unreadable verdict, or a commit that
//                already went out: alert once, never loop. A person finishes it (`mise run ship --abandon ID`, a rerun)
//   OWED         the last real run is green but skipped a build that only the Mac makes (iPad, TestFlight) and the Mac
//                is offline: wait for it
//   REDELIVER    the same, with the Mac back: ship a new patch version, so TestFlight is never stranded
//   WAITING      qualifying commits landed less than quiet_minutes ago
//   RATE_LIMITED the last real run started less than min_interval_minutes ago
//   DISPATCH     ship main, bound to the commit that was inspected (a different main is MOVED, never shipped)
//   PENDING      nothing to build, but the last run's verdict is INCOMPLETE: device installs the catch-up still owes
//   UP_TO_DATE   nothing qualifying since the last version tag, and the last real run is COMPLETE
//
// Known residuals: GitHub dispatches a branch, not a commit, so main moving in the seconds between ship's check and its
// dispatch builds the newer main (ship then reports UNKNOWN, never a false verdict); and a person's `mise run ship` in the
// same seconds as a pass can race it, since only autoship passes share the lock.
//
// Ship does the real work (dispatch, watch, completion verdict, rerun), with no dry preflight: the owner's rule is no
// dry gating. Device installs still pending are the catch-up's, not a reason to build again.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadPolicy } from './ci/lib/policy.mjs';
import { withLock } from './ci/lib/lock.mjs';
import { validateExternalContent } from './ci/external-content.mjs';
import { externalEvidence, lastRealRun, macRunnerState, parseArguments, readCompletion, realGh, rerunWindowDays, ship } from './deploy.mjs';

import { isEntry } from './ci/lib/entry.mjs';
const REAL = run => /\bREAL\b/.test(run.displayTitle ?? '');
const short = sha => String(sha ?? '').slice(0, 8);
// Targets only the Mac can build: a skipped iOS lane leaves both owed, and no catch-up can pay them.
const MAC_TARGETS = new Set(['iPad', 'TestFlight']);

export const docsOnly = files => files.length > 0 && files.every(p => p.startsWith('docs/') || p.startsWith('_bmad-output/') || p.startsWith('.github/ISSUE_TEMPLATE/') || p.toLowerCase().endsWith('.md'));
export function qualifying(commit) {
  return !/^chore\(release\):\s+v\d+\.\d+\.\d+\s*$/.test(commit.message.split('\n')[0]) && !docsOnly(commit.files);
}

// The owed targets a new build would pay: one the run never built (skipped, missing) or a TestFlight build that never
// reached its testers. A pending device install is the catch-up's; a device that refused the build is not a build problem.
export function owedBuilds(completion) {
  return (completion?.owed ?? []).filter(item => ['S26', 'iPad', 'TestFlight'].includes(item.target)
    && (['skipped', 'missing'].includes(item.status) || (item.target === 'TestFlight' && !['assigned', 'pending', 'failed'].includes(item.status))));
}

export async function reconcile(repo, app, deps) {
  const { listRuns, completionOf, mainSha, inspect, macState, ship: shipApp, receipts, alert = () => {}, lock, plan = false, now = Date.now, log = console.log } = deps;
  const say = (state, detail = '') => { log(`AUTOSHIP_${state} ${repo}${detail ? ` ${detail}` : ''}${plan ? ' (plan only)' : ''}`); return state; };
  if (!app.auto_ship?.enabled) return say('SKIPPED', 'not opted in');
  const cfg = app.auto_ship;

  const pass = async () => {
    const runs = await listRuns(repo);
    const busy = runs.filter(run => REAL(run) && run.status !== 'completed').sort((a, b) => b.databaseId - a.databaseId)[0];
    if (busy) return say('BUSY', `real run ${busy.databaseId} is ${busy.status}`);
    const sha = await mainSha(repo);
    const book = receipts.read(app.slug);
    const record = patch => { if (!plan) receipts.write(app.slug, { ...receipts.read(app.slug), ...patch }); };
    const stamp = () => new Date(now()).toISOString();
    const fail = (key, detail) => {
      if (!plan && !book.alerted?.[key]) {
        alert(`autoship ${repo}: ${detail}`);
        record({ alerted: { ...(book.alerted ?? {}), [key]: stamp() } });
      }
      return say('FAILED', detail);
    };
    if (book.unknown) return fail('unknown-outcome', `a prior ${book.unknown.state ?? 'ship'} request may have been accepted; inspect Actions and the autoship receipt before another automatic request`);
    const last = lastRealRun(runs);
    const tooSoon = () => Boolean(last) && (!Number.isFinite(Date.parse(last.createdAt)) || now() - Date.parse(last.createdAt) < cfg.min_interval_minutes * 60_000);
    // A receipt is written before entering ship. Remove it only when ship proves it never
    // reached a real transport boundary; a lost response is not proof of non-dispatch.
    const shipNow = async (state, options, detail, undo = () => {}) => {
      if (plan) return say(state, detail);
      log(`AUTOSHIP_${state} ${repo} ${detail}: shipping`);
      let result, sending = false;
      const request = randomUUID();
      const onRealSending = context => {
        const current = receipts.read(app.slug);
        const guard = state === 'RECOVER' ? { run: options.expectRecoveryId, value: current.recovered?.[options.expectRecoveryId] }
          : state === 'REDELIVER' ? current.redelivered : current.dispatched;
        receipts.write(app.slug, { ...current, unknown: { state, at: stamp(), request, guard, ...(context ? { target: context } : {}) } });
        sending = true;
      };
      const onRealAccepted = binding => {
        const current = receipts.read(app.slug);
        if (!sending || current.unknown?.request !== request) throw new Error('autoship request changed before acceptance');
        receipts.write(app.slug, { ...current, unknown: { ...current.unknown, binding } });
      };
      try { result = await shipApp({ repo, reruns: 0, ...options, onRealSending, onRealAccepted }); } catch (error) { if (!sending) undo(); throw error; }
      if (!sending) undo();
      else if (result.verdict !== 'UNKNOWN') record({ unknown: null });
      return say(state, `${detail}: ship ${result.verdict}${result.run ? ` (run ${result.run.databaseId})` : ''}`);
    };
    const without = (key, field) => () => {
      const current = receipts.read(app.slug);
      if (field === undefined) delete current[key]; else if (current[key]) delete current[key][field];
      receipts.write(app.slug, current);
    };
    // A build is owed again: one redelivery (a new patch version), then an alert if that one owes too.
    const redeliver = async (what, mac = true) => {
      if (mac) {
        const state = await macState(repo);
        if (state.state === 'offline' || state.state === 'unknown') return say('OWED', `${completion.version ?? '?'} owes ${what}; the Mac runner is ${state.state}${state.why ? ` (${state.why})` : ''}, so its redelivery waits for the Mac`);
      }
      const prior = book.redelivered;
      if (prior && last.databaseId !== prior.from && Date.parse(last.createdAt ?? '') >= Date.parse(prior.at) - 60_000) {
        return fail(`owed-${last.databaseId}`, `redelivery run ${last.databaseId} (${completion.version ?? '?'}) still owes ${what}; look at ${last.url}`);
      }
      if (prior?.from === last.databaseId) return fail(`owed-${last.databaseId}`, `a redelivery of run ${last.databaseId} was started at ${prior.at} but no newer real run is visible; look at the Actions tab`);
      if (tooSoon()) return say('RATE_LIMITED', `redelivery of ${what} waits for the ${cfg.min_interval_minutes}-minute interval`);
      record({ redelivered: { from: last.databaseId, at: stamp() } });
      return shipNow('REDELIVER', { expectSha: sha }, `${completion.version ?? '?'} owes ${what}: a new version`, without('redelivered'));
    };

    let completion = null;
    if (last) {
      completion = await completionOf(repo, last.databaseId);
      const ageDays = (now() - Date.parse(last.createdAt ?? '')) / 86_400_000;
      if (last.conclusion !== 'success' && ageDays < rerunWindowDays) {
        if (!completion) return fail(`unread-${last.databaseId}`, `real run ${last.databaseId} is red and its completion verdict cannot be read; finish it by hand: ${last.url}`);
        if (completion.bumped) {
          if (book.recovered?.[last.databaseId]) return fail(`red-${last.databaseId}`, `real run ${last.databaseId} (${completion.version ?? '?'}) is still red after its one automatic rerun; finish it with gh run rerun ${last.databaseId} --repo ${repo} --failed, or ship past it with mise run ship --abandon ${last.databaseId}`);
          record({ recovered: { ...(book.recovered ?? {}), [last.databaseId]: stamp() } });
          return shipNow('RECOVER', { reruns: 1, expectRecoveryId: last.databaseId }, `real run ${last.databaseId} spent ${completion.version ?? 'its version'} and is red: one same-version rerun`, without('recovered', String(last.databaseId)));
        }
        // Red before its bump: nothing was spent. The same commit would fail the same way, so only a new one ships.
        if (last.headSha === sha) return fail(`red-${last.databaseId}`, `real run ${last.databaseId} on main ${short(sha)} is red before its bump; a new commit on main ships again, or a person does (${last.url})`);
      } else if (last.conclusion !== 'success' && completion?.bumped) {
        // Red, spent its version, and past the window of its receipts and staging: no rerun can finish it, a new version can.
        return redeliver(`a red ${completion.version ?? '?'} past the ${rerunWindowDays}-day rerun window`, false);
      } else if (last.conclusion === 'success') {
        if (!completion) return fail(`unread-${last.databaseId}`, `real run ${last.databaseId} is green but its completion verdict cannot be read (gh run download ${last.databaseId} --repo ${repo} -n completion-out); nothing ships until it can be judged`);
        const owed = owedBuilds(completion);
        if (owed.length) return redeliver(owed.map(item => `${item.target} ${item.status}`).join(', '), owed.some(item => MAC_TARGETS.has(item.target)));
        if (completion.verdict === 'RED') return fail(`red-${last.databaseId}`, `real run ${last.databaseId} is green but its verdict is RED (${completion.summary ?? 'no summary'}); a person decides`);
        // Every build the last run owed is paid: an earlier redelivery is settled.
        if (book.redelivered) record({ redelivered: null });
      }
    }

    const commits = await inspect(repo, app, sha);
    const relevant = commits.filter(qualifying);
    // Nothing to build, but a pending install is not proof of delivery: say so rather than "up to date".
    if (!relevant.length && completion?.verdict === 'INCOMPLETE') return say('PENDING', `main ${short(sha)}, last real run ${last.databaseId} ${completion.summary ?? completion.version ?? ''}: the catch-up owes the rest`);
    if (!relevant.length) return say('UP_TO_DATE', `main ${short(sha)}${completion ? `, last real run ${last.databaseId} ${completion.verdict} ${completion.version ?? ''}`.trimEnd() : ''}`);
    if (relevant.some(commit => !Number.isFinite(Date.parse(commit.date)))) throw new Error('commit date unavailable');
    const newest = Math.max(...relevant.map(commit => Date.parse(commit.date)));
    if (now() - newest < cfg.quiet_minutes * 60_000) return say('WAITING', `${relevant.length} qualifying commit(s); quiet window of ${cfg.quiet_minutes} min`);
    if (tooSoon()) return say('RATE_LIMITED', `the last real run started less than ${cfg.min_interval_minutes} min ago`);
    if (runs.some(run => REAL(run) && run.headSha === sha && run.conclusion === 'success') || book.dispatched?.sha === sha) {
      return fail(`dup-${sha}`, `main ${short(sha)} was already dispatched (${book.dispatched?.at ?? 'a green real run'}) yet still shows qualifying commits; look at the Actions tab`);
    }
    record({ dispatched: { sha, at: stamp() } });
    return shipNow('DISPATCH', { expectSha: sha }, `${relevant.length} qualifying commit(s) on main ${short(sha)}`, without('dispatched'));
  };

  if (plan) return pass();
  try {
    return await lock(app.slug, pass);
  } catch (error) {
    if (/HUB_LOCK_TIMEOUT/.test(`${error.code ?? ''} ${error.message}`)) return say('LOCKED', 'another autoship pass holds this app');
    throw error;
  }
}

const receiptDigest = book => createHash('sha256').update(JSON.stringify(book)).digest('hex');

// This path never calls ship. The observed book digest is a compare-and-swap token,
// not authority: provider identity and private completion are checked again on apply.
export async function reconcileUnknown(repo, app, { run, attempt, apply = false, observed }, deps) {
  if (!app?.auto_ship?.enabled) throw new Error('app is not opted in');
  if (!Number.isSafeInteger(run) || run < 1 || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error('exact run and attempt required');
  if (apply && !/^[a-f0-9]{64}$/.test(observed ?? '')) throw new Error('apply requires observed receipt digest');
  const pass = async () => {
    const book = deps.receipts.read(app.slug), digest = receiptDigest(book), unknown = book.unknown, binding = unknown?.binding;
    const refused = reason => ({ status: 'REFUSED', reason, observed: digest, unknown: unknown ?? null });
    if (!unknown) return refused('no unknown request');
    if (apply && observed !== digest) return refused('receipt changed since inspection');
    if (typeof unknown.request !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(unknown.request) || !binding || binding.run !== run || binding.attempt !== attempt) return refused('missing or mismatched request binding');
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (unknown.state === 'RECOVER') {
      // Completion of the target does not prove an accepted request cannot start
      // later: an independent rerun could have produced the observed attempt.
      return refused('recovery request completion is not bound to the observed attempt');
    } else if (unknown.state === 'DISPATCH' || unknown.state === 'REDELIVER') {
      const guard = unknown.state === 'DISPATCH' ? book.dispatched : book.redelivered;
      if (binding.kind !== 'dispatch' || attempt !== 1 || !shaPattern.test(binding.sha ?? '') || !unknown.guard || !same(unknown.guard, guard) || (unknown.state === 'DISPATCH' && guard?.sha !== binding.sha) || (unknown.state === 'REDELIVER' && (!Number.isSafeInteger(guard?.from) || guard.from < 1 || typeof guard.at !== 'string' || !Number.isFinite(Date.parse(guard.at))))) return refused('dispatch identity or guard mismatch');
    } else return refused('unsupported unknown state');
    let first, second, evidence;
    try {
      first = await deps.runInfo(repo, run);
      evidence = await deps.evidence(repo, run);
      second = await deps.runInfo(repo, run);
    } catch { return refused('provider evidence unavailable'); }
    const validRun = info => String(info?.id) === String(run) && info.repository?.full_name === repo && info.event === 'workflow_dispatch' && /^\.github\/workflows\/deploy\.yml(?:@refs\/(?:heads|tags)\/[A-Za-z0-9][A-Za-z0-9._/-]*)?$/.test(info.path ?? '') && info.status === 'completed' && ['success', 'failure'].includes(info.conclusion) && info.run_attempt === attempt && shaPattern.test(info.head_sha ?? '') && /\bREAL\b/.test(info.display_title ?? '');
    if (!validRun(first) || !validRun(second) || JSON.stringify(first) !== JSON.stringify(second) || first.head_sha !== binding.sha) return refused('run identity changed or mismatched');
    const proof = evidence?.receipt;
    try { validateExternalContent(proof, 'announce'); } catch { return refused('invalid completion'); }
    if (evidence?.kind !== 'private' || evidence.producerAttempt !== attempt || proof.repo !== repo || String(proof.run?.id) !== String(run) || Number(proof.run?.attempt) !== attempt || proof.dry_run !== false || proof.platform !== 'both' || (first.conclusion === 'failure' && proof.verdict !== 'RED')) return refused('completion identity mismatch');
    if (receiptDigest(deps.receipts.read(app.slug)) !== digest) return refused('receipt changed during inspection');
    const disposition = { request: unknown.request, state: unknown.state, run, attempt, verdict: proof.verdict, conclusion: first.conclusion, completion_sha256: createHash('sha256').update(JSON.stringify(proof)).digest('hex') };
    if (!apply) return { status: 'READY', observed: digest, disposition };
    deps.receipts.write(app.slug, { ...book, unknown: null, reconciled: [...(Array.isArray(book.reconciled) ? book.reconciled : []), { ...disposition, at: new Date().toISOString() }] });
    return { status: 'SETTLED', observed: digest, disposition };
  };
  return deps.lock(app.slug, pass);
}

// ---- the real world
// Project on the gh side, before spawnSync buffers stdout: neither comparison nor commit patches are needed.
function apiJson(path, projection, gh = realGh) { return JSON.parse(gh(['api', path, '--jq', projection])); }
const shaPattern = /^[0-9a-f]{40}$/;
function githubDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace('Z', '.000Z');
}

// Headers prove whether GitHub has a continuation. Never infer completeness from a short array.
function apiPage(path, projection, gh) {
  const output = gh(['api', path, '--include', '--jq', projection]);
  const boundary = /\r?\n\r?\n/.exec(output);
  if (!boundary) throw new Error('missing HTTP response headers');
  const lines = output.slice(0, boundary.index).split(/\r?\n/);
  if (!/^HTTP\/\S+ 200(?:\s|$)/.test(lines.shift() ?? '')) throw new Error('invalid HTTP response status');
  const headers = new Map();
  for (const line of lines) {
    const match = /^([^:\s]+):\s*(.*)$/.exec(line);
    if (!match) throw new Error('malformed HTTP response header');
    const key = match[1].toLowerCase();
    if (headers.has(key)) headers.set(key, `${headers.get(key)}, ${match[2]}`); else headers.set(key, match[2]);
  }
  if (!/^application\/(?:[^;]+\+)?json(?:;|$)/i.test(headers.get('content-type') ?? '')) throw new Error('missing JSON response content type');
  const header = headers.get('link');
  const links = new Map();
  if (header !== undefined) {
    for (const item of header.split(/,\s*(?=<)/)) {
      const match = /^<([^>]+)>;\s*rel="([^"]+)"$/.exec(item.trim());
      if (!match || !['next', 'prev', 'first', 'last'].includes(match[2]) || links.has(match[2])) throw new Error('malformed pagination link');
      links.set(match[2], match[1]);
    }
  }
  return { body: JSON.parse(output.slice(boundary.index + boundary[0].length)), links };
}

// The commits main carries since the newest version tag it contains, bound to the inspected `sha`.
export function inspectRemote(repo, app, sha, gh = realGh) {
  const prefix = app.tag_prefix ?? 'v';
  const shape = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\d+\\.\\d+\\.\\d+$`);
  const tags = apiJson(`repos/${repo}/tags?per_page=100`, 'map({name})', gh);
  if (!Array.isArray(tags) || tags.some(tag => typeof tag?.name !== 'string')) throw new Error(`${repo}: malformed tag list`);
  const releases = tags.filter(tag => shape.test(tag.name));
  releases.sort((a, b) => {
    const av = a.name.slice(prefix.length).split('.').map(Number), bv = b.name.slice(prefix.length).split('.').map(Number);
    return bv[0] - av[0] || bv[1] - av[1] || bv[2] - av[2];
  });
  let comparison;
  for (const tag of releases) {
    const path = `repos/${repo}/compare/${encodeURIComponent(tag.name)}...${sha}?per_page=100`;
    const projection = '{status,ahead_by,behind_by,total_commits,base_commit: {sha: .base_commit.sha},merge_base_commit: {sha: .merge_base_commit.sha},commits: (if (.commits | type) == "array" then [.commits[] | {sha,commit: {message: (if (.commit.message | type) == "string" then ((.commit.message | split("\\n")[0]) as $line | {first: $line[0:1024], length: ($line | length)}) else null end),committer: {date: .commit.committer.date}}}] else .commits end)}';
    const found = apiJson(`${path}&page=1`, projection, gh);
    if (!found || !['ahead', 'identical', 'behind', 'diverged'].includes(found.status) || !shaPattern.test(found.base_commit?.sha ?? '') || !shaPattern.test(found.merge_base_commit?.sha ?? '')) throw new Error(`${repo}: malformed comparison`);
    if (![found.ahead_by, found.behind_by, found.total_commits].every(n => Number.isSafeInteger(n) && n >= 0) || found.total_commits !== found.ahead_by || (found.status === 'ahead' && !(found.ahead_by > 0 && found.behind_by === 0)) || (found.status === 'identical' && !(found.ahead_by === 0 && found.behind_by === 0)) || (found.status === 'behind' && !(found.ahead_by === 0 && found.behind_by > 0)) || (found.status === 'diverged' && !(found.ahead_by > 0 && found.behind_by > 0))) throw new Error(`${repo}: inconsistent comparison counts`);
    const base = found.base_commit.sha, merge = found.merge_base_commit.sha;
    if ((found.status === 'ahead' && (base !== merge || base === sha))
      || (found.status === 'identical' && (base !== sha || merge !== sha))
      || (found.status === 'behind' && (base === sha || merge !== sha))
      || (found.status === 'diverged' && (base === sha || merge === base || merge === sha))) throw new Error(`${repo}: inconsistent comparison identity`);
    if (['ahead', 'identical'].includes(found.status)) {
      const commits = [];
      for (let page = 1; ; page++) {
        const part = page === 1 ? found : apiJson(`${path}&page=${page}`, projection, gh);
        if (!part || part.status !== found.status || part.ahead_by !== found.ahead_by || part.behind_by !== found.behind_by || part.total_commits !== found.total_commits || part.base_commit?.sha !== found.base_commit.sha || part.merge_base_commit?.sha !== found.merge_base_commit.sha || !Array.isArray(part.commits) || part.commits.length !== Math.min(100, found.total_commits - commits.length)) throw new Error(`${repo}: incomplete or inconsistent history`);
        commits.push(...part.commits);
        if (commits.length === found.total_commits) break;
      }
      comparison = { ...found, commits }; break;
    }
  }
  if (!comparison) throw new Error(`${repo}: no release tag reachable from ${short(sha)} in the newest 100 tags`);
  if (comparison.total_commits > 0 && !comparison.commits.some(commit => commit?.sha === sha)) throw new Error(`${repo}: incomplete history`);
  const seen = new Set();
  for (const commit of comparison.commits) {
    const message = commit?.commit?.message;
    if (!shaPattern.test(commit?.sha ?? '') || seen.has(commit.sha) || commit.sha === comparison.base_commit.sha || typeof message?.first !== 'string' || !Number.isSafeInteger(message.length) || message.length < 1 || message.length > 1024 || [...message.first].length !== message.length || !githubDate(commit.commit?.committer?.date)) throw new Error(`${repo}: malformed or oversized commit history`);
    seen.add(commit.sha);
  }
  return comparison.commits.map(commit => {
    const message = commit.commit.message;
    const files = [], names = new Set(), totals = { additions: 0, deletions: 0 };
    let stats, repoId, lastPage;
    // GitHub paginates commit files, up to 3,000. A continuation beyond page 30 is refused.
    for (let page = 1; page <= 30; page++) {
      const path = `repos/${repo}/commits/${commit.sha}?per_page=100&page=${page}`;
      const { body: detail, links } = apiPage(path, '{sha,stats: {total: .stats.total,additions: .stats.additions,deletions: .stats.deletions},files: (if (.files | type) == "array" then [.files[] | {filename,status,previous_filename,additions,deletions,changes}] else .files end)}', gh);
      const s = detail?.stats;
      if (detail?.sha !== commit.sha || !Array.isArray(detail.files) || detail.files.length > 100 || !s || ![s.total, s.additions, s.deletions].every(n => Number.isSafeInteger(n) && n >= 0) || s.total !== s.additions + s.deletions || (stats && JSON.stringify(s) !== JSON.stringify(stats))) throw new Error(`${repo}: incomplete file list or inconsistent stats for ${commit.sha}`);
      stats = s;
      for (const file of detail.files) {
        if (typeof file?.filename !== 'string' || !file.filename || names.has(file.filename) || !['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'].includes(file.status) || (file.status === 'renamed' && (typeof file.previous_filename !== 'string' || !file.previous_filename)) || ![file.additions, file.deletions, file.changes].every(n => Number.isSafeInteger(n) && n >= 0) || file.changes !== file.additions + file.deletions) throw new Error(`${repo}: malformed file list for ${commit.sha}`);
        names.add(file.filename);
        files.push(file.filename);
        if (file.status === 'renamed') files.push(file.previous_filename);
        totals.additions += file.additions;
        totals.deletions += file.deletions;
      }
      const expected = new URL(`https://api.github.com/repos/${repo}/commits/${commit.sha}`);
      const pages = {};
      for (const [rel, target] of links) {
        let actual;
        try { actual = new URL(target); } catch { throw new Error(`${repo}: malformed pagination link`); }
        const canonical = /^\/repositories\/([1-9]\d*)\/commits\/([0-9a-f]{40})$/.exec(actual.pathname);
        if (canonical && repoId === undefined) {
          repoId = apiJson(`repos/${repo}`, '{id}', gh)?.id;
          if (!Number.isSafeInteger(repoId) || repoId <= 0) throw new Error(`${repo}: invalid repository identity`);
        }
        const samePath = actual.pathname === expected.pathname || (canonical && canonical[1] === String(repoId) && canonical[2] === commit.sha);
        const number = actual.searchParams.get('page');
        if (actual.origin !== expected.origin || actual.username || actual.password || actual.hash || !samePath || actual.searchParams.size !== 2 || actual.searchParams.get('per_page') !== '100' || !/^[1-9]\d*$/.test(number ?? '') || !Number.isSafeInteger(Number(number))) throw new Error(`${repo}: inconsistent pagination link`);
        pages[rel] = Number(number);
      }
      if ((pages.next !== undefined && pages.next !== page + 1) || (pages.prev !== undefined && pages.prev !== page - 1) || (pages.first !== undefined && (page === 1 || pages.first !== 1)) || (pages.last !== undefined && pages.last <= page) || (pages.last !== undefined && pages.next === undefined) || (pages.last !== undefined && lastPage !== undefined && pages.last !== lastPage)) throw new Error(`${repo}: inconsistent pagination relations`);
      if (pages.last !== undefined) lastPage = pages.last;
      if (lastPage !== undefined && ((page < lastPage && pages.next === undefined) || (page >= lastPage && pages.next !== undefined) || page > lastPage)) throw new Error(`${repo}: inconsistent pagination extent`);
      if (pages.next === undefined) {
        if ((page === 30 && detail.files.length === 100) || totals.additions !== stats.additions || totals.deletions !== stats.deletions) throw new Error(`${repo}: unproven complete file list for ${commit.sha}`);
        return { message: message.first, date: commit.commit.committer.date, files };
      }
    }
    throw new Error(`${repo}: file list exceeds proof limit for ${commit.sha}`);
  });
}

const stateDir = () => join(homedir(), '.local', 'state', 'mobile-deploy-hub', 'autoship');
export const fileReceipts = (dir = stateDir()) => ({
  read(slug) {
    try { return JSON.parse(readFileSync(join(dir, `${slug}.json`), 'utf8')); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  },
  write(slug, value) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${slug}.json`);
    writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  },
});

function ntfy(message) {
  const bin = join(homedir(), '.local', 'bin', 'ntfy-alert');
  if (existsSync(bin)) spawnSync(bin, ['--title', 'mobile-deploy-hub autoship', message], { timeout: 30_000 });
}

// What autoship gives ship: a pull-free git (there is no app checkout to move here) and a watch bounded under the lock's
// staleness, so the next pass never reclaims a lock a live watch still holds.
const quietGit = args => (args[0] === 'rev-parse' ? 'autoship\n' : '');
export const realDeps = ({ plan, log = console.log }) => ({
  listRuns: async repo => JSON.parse(realGh(['run', 'list', '--repo', repo, '--workflow', 'deploy.yml', '--limit', '100', '--json', 'databaseId,headSha,event,status,conclusion,createdAt,url,displayTitle']) || '[]'),
  completionOf: async (repo, id) => readCompletion(realGh, repo, id),
  mainSha: async repo => {
    const sha = realGh(['api', `repos/${repo}/commits/main`, '--jq', '.sha']).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${repo}: could not read main (got "${sha.slice(0, 60)}")`);
    return sha;
  },
  inspect: async (repo, app, sha) => inspectRemote(repo, app, sha),
  macState: async repo => macRunnerState(realGh, repo),
  ship: ({ onRealSending, onRealAccepted, ...options }) => ship({ ...parseArguments(['ship', '--repo', options.repo, '--metered', 'allow', '--preflight', 'false']), ...options, captureDispatch: true }, { gh: realGh, git: quietGit, log, onRealSending, onRealAccepted, watch: { capMs: 150 * 60_000 } }),
  receipts: fileReceipts(),
  alert: ntfy,
  lock: (slug, fn) => withLock(`autoship-${slug}`, fn, { kind: 'hub-job', timeoutMs: 0 }),
  plan,
  log,
});

export async function main(argv = process.argv.slice(2), overrides = {}) {
  if (argv[0] === 'reconcile') {
    const values = {}; let apply = false;
    for (let i = 1; i < argv.length; i++) {
      const key = argv[i];
      if (key === '--apply' && !apply) { apply = true; continue; }
      if (!['--app', '--run', '--attempt', '--observed'].includes(key) || values[key] !== undefined || !argv[i + 1]) throw new Error(`invalid option ${key}`);
      values[key] = argv[++i];
    }
    if (!values['--app'] || !/^[1-9]\d*$/.test(values['--run'] ?? '') || !/^[1-9]\d*$/.test(values['--attempt'] ?? '') || (!apply && values['--observed'])) throw new Error('usage: autoship.mjs reconcile --app owner/repo --run ID --attempt N [--apply --observed DIGEST]');
    const policy = overrides.policy ?? loadPolicy().policy, repo = values['--app'], app = policy.apps[repo];
    if (!app) throw new Error('unknown app');
    const deps = overrides.deps ?? { receipts: fileReceipts(), lock: (slug, fn) => withLock(`autoship-${slug}`, fn, { kind: 'hub-job', timeoutMs: 0 }), runInfo: async (r, id) => JSON.parse(realGh(['api', `repos/${r}/actions/runs/${id}`])), evidence: async (r, id) => externalEvidence(r, id) };
    const result = await reconcileUnknown(repo, app, { run: Number(values['--run']), attempt: Number(values['--attempt']), apply, observed: values['--observed'] }, deps);
    (overrides.log ?? console.log)(JSON.stringify(result));
    if (result.status === 'REFUSED' && !overrides.deps) process.exitCode = 1;
    return result;
  }
  let plan = false, selected = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--plan') plan = true;
    else if (argv[i] === '--app' && argv[i + 1]) selected = argv[++i];
    else throw new Error(`unknown option ${argv[i]}`);
  }
  const policy = loadPolicy().policy;
  if (selected && !policy.apps[selected]) throw new Error(`unknown app ${selected}`);
  let failed = false;
  for (const [repo, app] of Object.entries(policy.apps)) {
    if (selected && selected !== repo) continue;
    try { await reconcile(repo, app, realDeps({ plan })); }
    catch (error) { failed = true; console.error(`AUTOSHIP_ERROR ${repo} ${error.message}`); }
  }
  if (failed) process.exitCode = 1;
}
if (isEntry(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
