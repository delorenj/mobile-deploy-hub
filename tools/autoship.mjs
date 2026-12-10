#!/usr/bin/env node
// Reconcile opted-in apps without waiting for deployment completion.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPolicy } from './ci/lib/policy.mjs';
import { withLock } from './ci/lib/lock.mjs';
import { dispatchArguments, dispatchRun, lastRealRun, newestId } from './deploy.mjs';

export const docsOnly = files => files.length > 0 && files.every(p => p.startsWith('docs/') || p.startsWith('_bmad-output/') || p.startsWith('.github/ISSUE_TEMPLATE/') || p.toLowerCase().endsWith('.md'));
export function qualifying(commit) {
  return !/^chore\(release\):\s+v\d+\.\d+\.\d+\s*$/.test(commit.message.split('\n')[0]) && !docsOnly(commit.files);
}
export function decide(commits, runs, cfg, now = Date.now()) {
  const relevant = commits.filter(qualifying);
  if (!relevant.length) return 'UP_TO_DATE';
  if (relevant.some(c => !Number.isFinite(Date.parse(c.date)))) throw new Error('commit date unavailable');
  if (now - Math.max(...relevant.map(c => Date.parse(c.date))) < cfg.quiet_minutes * 60000) return 'WAITING';
  if (runs.some(r => r.status !== 'completed')) return 'BUSY';
  const real = lastRealRun(runs);
  if (real && (!Number.isFinite(Date.parse(real.createdAt)) || now - Date.parse(real.createdAt) < cfg.min_interval_minutes * 60000)) return 'RATE_LIMITED';
  // A spent or unresolved version must be recovered rather than bumped again.
  if (real && real.conclusion !== 'success') return 'RECOVERY_REQUIRED';
  return 'DISPATCH';
}
export async function reconcile(repo, app, { inspect, listRuns, dispatch, lock, plan = false, now = Date.now, log = console.log }) {
  if (!app.auto_ship?.enabled) { log(`AUTOSHIP_SKIPPED ${repo} not opted in`); return 'SKIPPED'; }
  const commits = await inspect(repo, app);
  const run = async () => {
    const runs = await listRuns(repo);
    const state = decide(commits, runs, app.auto_ship, now());
    if (state === 'DISPATCH' && !plan) await dispatch(repo, app, runs);
    log(`AUTOSHIP_${state} ${repo}${state === 'WAITING' ? ' quiet window' : ''}${plan && state === 'DISPATCH' ? ' plan only' : ''}`);
    return state;
  };
  return plan ? run() : lock(app.slug, run);
}
function command(cmd, args) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${cmd} failed: ${(result.stderr || result.error?.message || '').trim()}`);
  return result.stdout;
}
const gh = args => command('gh', args);
const api = path => JSON.parse(gh(['api', path]));
export function inspectRemote(repo, app) {
  const prefix = app.tag_prefix ?? 'v';
  const tags = api(`repos/${repo}/tags?per_page=100`);
  const matching = tags.filter(t => new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\d+\\.\\d+\\.\\d+$`).test(t.name));
  matching.sort((a, b) => {
    const av = a.name.slice(prefix.length).split('.').map(Number), bv = b.name.slice(prefix.length).split('.').map(Number);
    return bv[0]-av[0] || bv[1]-av[1] || bv[2]-av[2];
  });
  let comparison;
  for (const tag of matching) {
    const c = api(`repos/${repo}/compare/${encodeURIComponent(tag.name)}...main?per_page=100`);
    if (['ahead', 'identical'].includes(c.status)) { comparison = c; break; }
  }
  if (!comparison) throw new Error(`${repo}: no reachable release tag in first 100 tags`);
  if (comparison.total_commits > comparison.commits.length) throw new Error(`${repo}: comparison exceeds 100 commits; refusing incomplete history`);
  return comparison.commits.map(c => {
    const detail = api(`repos/${repo}/commits/${c.sha}`);
    if (!Array.isArray(detail.files) || detail.files.length >= 300) throw new Error(`${repo}: incomplete commit file list for ${c.sha}`);
    return { message: c.commit.message, date: c.commit.committer.date, files: detail.files.map(f => f.filename) };
  });
}
const fields = 'databaseId,headSha,event,status,conclusion,createdAt,url,displayTitle';
const listRuns = repo => JSON.parse(gh(['run', 'list', '--repo', repo, '--workflow', 'deploy.yml', '--limit', '100', '--json', fields]));
async function dispatch(repo, app, runs) {
  const dir = join(homedir(), '.local', 'state', 'mobile-deploy-hub', 'autoship');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const receipt = join(dir, `${app.slug}.json`);
  if (existsSync(receipt)) {
    const prior = JSON.parse(readFileSync(receipt, 'utf8'));
    // An uncertain send cannot be safely attributed merely by its run number: another
    // operator may have dispatched a real run. Require an explicit operator decision.
    throw new Error(`${repo}: previous dispatch receipt requires inspection before another deploy; see ${receipt} (${prior.at})`);
  }
  writeFileSync(receipt, JSON.stringify({ after: Math.max(0, ...runs.map(r => r.databaseId)), at: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
  const sha = api(`repos/${repo}/commits/main`).sha;
  const started = await dispatchRun({ gh, args: dispatchArguments({ repo, workflow: 'deploy.yml', dryRun: false, bump: 'patch', platform: 'both', testflight: app.lanes.includes('ios'), play: false, dryHandoff: false, metered: 'allow' }), listRuns: () => listRuns(repo), after: newestId(runs), sha, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), log: console.log, pollMs: 3000, timeoutMs: 120000 });
  if (started.length !== 1 || !/\bREAL\b/.test(started[0].displayTitle ?? '')) throw new Error(`${repo}: dispatch outcome ambiguous; inspect ${receipt}`);
  unlinkSync(receipt);
  console.log(`AUTOSHIP_RUN ${repo} ${started[0].url}`);
}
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
    try { await reconcile(repo, app, { inspect: inspectRemote, listRuns, dispatch, lock: (slug, fn) => withLock(`autoship-${slug}`, fn, { kind: 'hub-job', timeoutMs: 0 }), plan }); }
    catch (error) { failed = true; console.error(`AUTOSHIP_ERROR ${repo} ${error.message}`); }
  }
  if (failed) process.exitCode = 1;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch(error => { console.error(error.message); process.exitCode = 1; });
