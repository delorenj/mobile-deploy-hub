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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPolicy } from './ci/lib/policy.mjs';
import { withLock } from './ci/lib/lock.mjs';
import { lastRealRun, macRunnerState, parseArguments, readCompletion, realGh, rerunWindowDays, ship } from './deploy.mjs';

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
    const last = lastRealRun(runs);
    const tooSoon = () => Boolean(last) && (!Number.isFinite(Date.parse(last.createdAt)) || now() - Date.parse(last.createdAt) < cfg.min_interval_minutes * 60_000);
    // `undo` takes back the receipt written before ship when ship dispatched nothing (main moved, a run appeared, the Mac
    // blocked it, or it threw before any real dispatch), so a receipt only ever stands for a run that may exist.
    const shipNow = async (state, options, detail, undo = () => {}) => {
      if (plan) return say(state, detail);
      log(`AUTOSHIP_${state} ${repo} ${detail}: shipping`);
      let result;
      try { result = await shipApp({ repo, ...options }); } catch (error) { undo(); throw error; }
      if (['MOVED', 'BUSY', 'BLOCKED'].includes(result.verdict)) undo();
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
          return shipNow('RECOVER', { reruns: 1 }, `real run ${last.databaseId} spent ${completion.version ?? 'its version'} and is red: one same-version rerun`, without('recovered', String(last.databaseId)));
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

// ---- the real world
function apiJson(path) { return JSON.parse(realGh(['api', path])); }

// The commits main carries since the newest version tag it contains, bound to the inspected `sha`.
export function inspectRemote(repo, app, sha) {
  const prefix = app.tag_prefix ?? 'v';
  const shape = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\d+\\.\\d+\\.\\d+$`);
  const tags = apiJson(`repos/${repo}/tags?per_page=100`).filter(tag => shape.test(tag.name));
  tags.sort((a, b) => {
    const av = a.name.slice(prefix.length).split('.').map(Number), bv = b.name.slice(prefix.length).split('.').map(Number);
    return bv[0] - av[0] || bv[1] - av[1] || bv[2] - av[2];
  });
  let comparison;
  for (const tag of tags) {
    const found = apiJson(`repos/${repo}/compare/${encodeURIComponent(tag.name)}...${sha}?per_page=100`);
    if (['ahead', 'identical'].includes(found.status)) { comparison = found; break; }
  }
  if (!comparison) throw new Error(`${repo}: no release tag reachable from ${short(sha)} in the newest 100 tags`);
  if (comparison.total_commits > comparison.commits.length) throw new Error(`${repo}: more than ${comparison.commits.length} commits since the last tag; refusing an incomplete history`);
  return comparison.commits.map(commit => {
    const detail = apiJson(`repos/${repo}/commits/${commit.sha}`);
    if (!Array.isArray(detail.files) || detail.files.length >= 300) throw new Error(`${repo}: incomplete file list for ${commit.sha}`);
    return { message: commit.commit.message, date: commit.commit.committer.date, files: detail.files.map(file => file.filename) };
  });
}

const stateDir = () => join(homedir(), '.local', 'state', 'mobile-deploy-hub', 'autoship');
export const fileReceipts = (dir = stateDir()) => ({
  read(slug) {
    try { return JSON.parse(readFileSync(join(dir, `${slug}.json`), 'utf8')); } catch { return {}; }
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
  ship: options => ship({ ...parseArguments(['ship', '--repo', options.repo, '--metered', 'allow', '--preflight', 'false']), ...options }, { gh: realGh, git: quietGit, log, watch: { capMs: 150 * 60_000 } }),
  receipts: fileReceipts(),
  alert: ntfy,
  lock: (slug, fn) => withLock(`autoship-${slug}`, fn, { kind: 'hub-job', timeoutMs: 0 }),
  plan,
  log,
});

export async function main(argv = process.argv.slice(2)) {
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
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch(error => { console.error(error.message); process.exitCode = 1; });
