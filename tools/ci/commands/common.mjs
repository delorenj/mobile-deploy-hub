// Helpers every hub command shares: the policy banner, failure receipts, receipts on disk, big-chungus staging, the
// code the catch-up units run, the iPad's reachability, the Mac's link and the Mac's disk and secret checks.
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { peekInstalled } from '../lib/adb.mjs';
import { freeGiB } from '../lib/apple.mjs';
import { createGit } from '../lib/git.mjs';
import { compareSemver } from '../lib/latest.mjs';
import { releaseReservation, reserve } from '../lib/lock.mjs';
import { pruneRunFolders } from '../lib/retention.mjs';
import { macLink, macProbeOver, runnerStatusOver, tailscaleStatus } from '../lib/metered.mjs';
import { loadPolicy, testflightPolicyOf } from '../lib/policy.mjs';
import { buildReceipt, writeReceipt } from '../lib/receipt.mjs';

export const semver = /^\d+\.\d+\.\d+$/;
export const releaseRef = /^v\d+\.\d+\.\d+$/;
export const short = sha => (sha ?? '').slice(0, 8);
export const firstLine = message => String(message ?? '').split('\n').find(line => line.trim()) ?? 'failed';
export const isoNow = (date = new Date()) => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
export const exists = path => { try { const info = statSync(path); return info.isFile() && info.size > 0; } catch { return false; } };

// Every job logs the policy it obeys. The file argument exists only for tests (a synthetic policy for a lane case
// the live one no longer has); the jobs never take it from an input or an environment variable.
export function policyBanner(log = console.log, file = undefined) {
  const loaded = loadPolicy(file);
  log(`HUB_POLICY sha256=${loaded.short}`);
  return loaded;
}

// The policy's TestFlight settings for this repository as hook environment: the beta groups the app's assign hook gives
// each build to, comma-separated (HUB_TESTFLIGHT_GROUPS). Always set; an app with no testflight block gets Owner Testing,
// which is what its hooks did before the block existed. Read from the policy at the pinned tag, never from an input.
export function testflightHookEnv(policy, env) {
  return { HUB_TESTFLIGHT_GROUPS: testflightPolicyOf(policy.apps[env.GITHUB_REPOSITORY ?? '']).groups.join(',') };
}

// A run reserves a device when it starts (FR-9, AD-7): the gate takes `adb`, preflight-ios takes `mac-ios` on the Mac. A Reservation
// only keeps the run's place in line, so a failure to make one is logged and never fails the job (`reserver` is the test seam).
export function reserveFor(name, { reserver = reserve, env = process.env, log = console.log, policy = null } = {}) {
  try {
    return reserver(name, { env, log, ...(policy ? { policy } : {}) });
  } catch (error) {
    log(`HUB_RESERVATION_FAILED ${name} ${firstLine(error?.message)}; the run goes on without a reserved place`);
    return null;
  }
}

// The Peek at the Android target under a live Lease (Story 3.1, AD-13): one read-only query through peekInstalled, never a lock, and one
// log line that names the Lease, the id, the port and the outcome. Returns the peek result. `devices` is already routed
// (devicesForApp): the S26 peeks its serial, a policy-targeted app peeks its own target.
export function peekS26({ lease, manifest, devices, env = process.env, home = homedir(), log = console.log, adbRunner, marker = 'HUB_S26_PEEK' }) {
  const peek = devices.android.resource
    ? { state: 'unknown', installed: null, adb_id: null, adb_port: devices.android.adb_port, reason: 'AAOS identity and foreground user checks wait until the Lease ends' }
    : peekInstalled({ pkg: manifest.android?.package, serial: devices.android?.serial, lease, env, home, ...(adbRunner ? { runner: adbRunner } : {}) });
  log(`${marker} lease=${lease.lease_id ?? '-'} adb=${peek.adb_id ?? '-'} port=${peek.adb_port} ${peek.state === 'read' ? (peek.installed ? `read ${peek.installed.versionName ?? '-'} (${peek.installed.versionCode})` : 'read (not installed)') : `unknown (${peek.reason})`}`);
  return peek;
}

// The run is done with a device (Story 2.6, AD-7): its Reservation of `name` on this host is released, never fatal. A lane that
// ends well releases through withLock's `endsReservation`; plan (a run that skips the Android lane) calls this directly.
export function releaseFor(name, { releaser = releaseReservation, env = process.env, log = console.log, reason = 'done' } = {}) {
  try {
    const result = releaser(name, { env, reason });
    if (result?.status === 'released') log(`HUB_RESERVATION_RELEASED ${name} ${result.key}`);
    return result ?? null;
  } catch (error) {
    log(`HUB_RESERVATION_RELEASE_FAILED ${name} ${firstLine(error?.message)}; the ceiling ends it`);
    return null;
  }
}

// MOBI-76: a refusal is an answer the same inputs get again on a rerun (a policy or pin refusal, a Play publisher that was
// never invited, a planned code at or below one already published). A step that refuses before it spends anything marks the
// error with `refused`, and plan then releases the run's place in line: a run that cannot go on without a person's fix must not
// hold the target through its grace while other runs wait. A failure without the mark (an S26 that is away, Play answering 5xx,
// a lock wait that timed out) keeps the place, so `gh run rerun --failed` is still served there.
export const refuse = (what, message) => Object.assign(new Error(message), { refused: what });

// The Mac's installed hub-device wrapper (tools/catchup/units/install.sh writes it with an absolute node and release path, so
// the ssh session's bare PATH does not matter); `~` is the Mac user's home, expanded by the remote shell.
export const MAC_HUB_DEVICE = '~/.local/bin/hub-device';

// Releases run `key`'s Reservation of `mac-ios` on the Mac's own disk over `ssh <host>`, never `rm`: announce for an iOS lane that
// ended well, and plan itself for a run it refused before spending (MOBI-70(b) re-review), so the release never depends on a
// receipt artifact or on which job a rerun repeats. Returns 'released' | 'none' | 'skipped' | 'failed'; never throws.
export function releaseMacIos({ host, key, env = process.env, runner, log = console.log }) {
  try {
    const out = runner('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, `${MAC_HUB_DEVICE} reservation release --run ${key} --name mac-ios`], { env, timeout: 40_000, label: `ssh ${host}` });
    const status = /HUB_DEVICE_RESERVATION_RELEASED/.test(out) ? 'released' : 'none';
    if (status === 'released') log(`HUB_RESERVATION_RELEASED mac-ios ${key} (on the Mac)`);
    return status;
  } catch (error) {
    const text = String(error?.message ?? error);
    // An older hub-device on the Mac answers a verb it does not know with its usage (exit 2), a missing wrapper with 127.
    const verbMissing = /usage:|exit 2\b|exit 127\b|not found/i.test(text);
    log(verbMissing
      ? `HUB_RESERVATION_RELEASE_SKIPPED mac-ios ${key}: the Mac's hub-device has no reservation release verb yet; the Reservation's ceiling ends it`
      : `HUB_RESERVATION_RELEASE_FAILED mac-ios ${key}: ${firstLine(text)}; the Reservation's ceiling ends it`);
    return verbMissing ? 'skipped' : 'failed';
  }
}

// A lane writes its receipt on failure too: the stage it reached and a one-line reason, for announce.
export async function guarded(lane, dir, config, env, fn) {
  const track = { stage: 'preflight', receipt: {} };
  try {
    return await fn(track);
  } catch (error) {
    try {
      await writeReceipt(dir, buildReceipt({ lane, config, env, ...track.receipt, outcome: 'failure', stage: track.stage, reason: firstLine(error.message).replace(/^::error::/, '').slice(0, 500), ...(error?.refused ? { refused: String(error.refused) } : {}), ...(error?.play?.state ? { play: error.play } : {}) }), env);
    } catch { /* the lane's own error is the one to report */ }
    throw error;
  }
}

export function readReceipts(dir) {
  const found = {};
  const walk = folder => {
    let entries = [];
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/^hub-receipt-[\w-]+\.json$/.test(entry.name)) {
        try { const receipt = JSON.parse(readFileSync(path, 'utf8')); if (receipt?.lane) found[receipt.lane] = receipt; } catch { /* a torn receipt adds no detail */ }
      }
    }
  };
  walk(dir);
  return found;
}

export function readPlanReceipt(config, env) {
  // Local end-to-end runs keep the plan's output beside their lanes. In split jobs
  // it arrives under receipts/; neither missing location licenses invented notes.
  return readReceipts(env.HUB_RECEIPTS || join(config.out, 'receipts')).plan
    ?? readReceipts(join(config.out, 'plan')).plan;
}

export function parseNeeds(text) {
  if (!text) return {};
  try { const needs = JSON.parse(text); return needs && typeof needs === 'object' ? needs : {}; } catch { throw new Error('HUB_NEEDS is not JSON (the workflow passes toJSON(needs))'); }
}

export function runOf(env) {
  return {
    repo: env.GITHUB_REPOSITORY ?? 'local/local',
    id: String(env.GITHUB_RUN_ID ?? '0'),
    attempt: Number(env.GITHUB_RUN_ATTEMPT ?? 1),
    url: env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null,
  };
}

// big-chungus staging (B5): ~/.cache/mobile-deploy-hub/staging/<owner>-<repo>/<run>/. The three apps' Linux runners all
// run as delorenj here, so they share it; deliver reads it, and removes its half once published (MOBI-95).
export function stagingRoot(devices, home = homedir()) { return join(home, devices.linux.staging_dir); }
export function stagingDir(env, devices, home = homedir()) {
  const [owner, repo] = (env.GITHUB_REPOSITORY ?? '').split('/');
  const run = env.GITHUB_RUN_ID ?? '';
  if (!/^[A-Za-z0-9._-]+$/.test(owner ?? '') || !/^[A-Za-z0-9._-]+$/.test(repo ?? '') || !/^\d+$/.test(run)) throw new Error('staging needs GITHUB_REPOSITORY and GITHUB_RUN_ID');
  return join(stagingRoot(devices, home), `${owner}-${repo}`, run);
}

// MOBI-95: staging keeps only what an unfinished or rerunnable run still needs (lib/retention.mjs). A run folder whose
// halves were both published and removed goes too, so nothing of an old build stays on big-chungus. rmdir, never a
// recursive remove: the other half's lane may be creating its folder in this run right now.
export function pruneStaging(devices, { home = homedir(), env = process.env, now = Date.now(), stateOf, log = () => {} } = {}) {
  const root = stagingRoot(devices, home);
  const removed = pruneRunFolders({ root, env, now, ...(stateOf ? { stateOf } : {}), log });
  let repos = [];
  try { repos = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()); } catch { return removed; }
  for (const repo of repos) {
    let runs = [];
    try { runs = readdirSync(join(root, repo.name), { withFileTypes: true }).filter(entry => entry.isDirectory()); } catch { continue; }
    for (const run of runs) {
      try { rmdirSync(join(root, repo.name, run.name)); removed.push(`${repo.name}/${run.name}`); } catch { /* not empty, or gone */ }
    }
  }
  return removed;
}

// The code the catch-up units run (E1): ~/.local/share/mobile-deploy-hub/current -> releases/<hub ref>, refreshed by
// each real run from the action's own tools/ (a local copy, no network). Only released hub code goes there, and only
// forward: a rerun of an older run (which keeps its original hub version) never rolls the catch-up and its policy back.
export function installCurrent({ hubRef, home = homedir(), source = fileURLToPath(new URL('../..', import.meta.url)), log = console.log }) {
  if (!releaseRef.test(hubRef ?? '')) { log(`HUB_CURRENT skipped: hub ref ${hubRef || '(none)'} is not a release tag`); return null; }
  const root = join(home, '.local/share/mobile-deploy-hub');
  const link = join(root, 'current');
  let target = null;
  try { target = readlinkSync(link); } catch { /* no catch-up code yet */ }
  const now = /(?:^|\/)releases\/v(\d+\.\d+\.\d+)$/.exec(target ?? '')?.[1] ?? null;
  if (now && compareSemver(now, hubRef.slice(1)) > 0) {
    log(`HUB_CURRENT kept ${link} -> releases/v${now}: newer than this run's ${hubRef}`);
    return null;
  }
  const release = join(root, 'releases', hubRef);
  mkdirSync(release, { recursive: true });
  cpSync(source, join(release, 'tools'), { recursive: true, force: true, filter: path => !/\/(node_modules|\.git)(\/|$)/.test(path) });
  const temp = `${link}.${process.pid}`;
  rmSync(temp, { force: true });
  symlinkSync(join('releases', hubRef), temp);
  renameSync(temp, link);
  log(`HUB_CURRENT ${link} -> releases/${hubRef}`);
  return release;
}

// The catch-up's mode on this host (tools/catchup/catchup.mjs mode): live installs pending builds, watch only logs
// what it would do. No mode file is watch.
export const catchupModeFile = (env = process.env, home = homedir()) => join(env.XDG_CONFIG_HOME || join(home, '.config'), 'mobile-deploy-hub/catchup.json');
export function readCatchupMode({ env = process.env, home = homedir() } = {}) {
  try { return JSON.parse(readFileSync(catchupModeFile(env, home), 'utf8'))?.mode === 'live' ? 'live' : 'watch'; } catch { return 'watch'; }
}

// A pending device whose host's catch-up is in watch mode will not be installed when it comes back: its reason says so.
export function catchupNote(reason, mode, host) {
  if (mode !== 'watch') return reason ?? null;
  return `${reason ? `${reason}; ` : ''}catch-up off on ${host} (catchup.mjs mode live)`.slice(0, 300);
}

// The Mac's link as the gate reads it (and the plan, again, right before the iPad lane): tailscale, this app's own
// runner process and the catch-up mode over one ssh, and GitHub's view of this app's runner. Never throws.
export function readMacLink({ policy, devices, env = process.env, tailscale = () => tailscaleStatus({ env }), probe = null, github = null }) {
  const repo = env.GITHUB_REPOSITORY ?? '';
  const own = devices.mac.runners?.[repo] ?? null;
  try {
    return macLink({
      status: tailscale(),
      peer: devices.mac.peer,
      lanCidr: policy.mac.lan_cidr,
      probe: probe ?? macProbeOver(devices.mac.host, { runnerDir: own?.dir ?? null, env }),
      github: github ?? runnerStatusOver(repo, own?.name, { env }),
      runnerName: own?.name ?? 'the Mac runner',
    });
  } catch (error) {
    return { link: 'offline', addr: null, reason: `tailscale status failed (${error.message.split('\n')[0]})`, catchup: null };
  }
}

// The app's own receipt names the version it built; it must be the version the plan announced.
export async function checkAppReceipt(path, config, label) {
  const receipt = JSON.parse(await readFile(path, 'utf8'));
  if (config.version && receipt.version && receipt.version !== config.version) throw new Error(`${label} says version ${receipt.version} but the plan says ${config.version}`);
  if (config.androidCode && receipt.version_code !== undefined && String(receipt.version_code) !== config.androidCode) throw new Error(`${label} says versionCode ${receipt.version_code} but the plan says ${config.androidCode}`);
  return receipt;
}

// A dry run builds the next version without committing it: the plan's bump, applied to this job's checkout.
export function applyBump(config, env) {
  if (!config.dryRun || !config.bumpPatch) return false;
  createGit({ cwd: config.cwd, env }).apply(Buffer.from(config.bumpPatch, 'base64'));
  console.log('HUB_BUMP_APPLIED the plan\'s version bump, to this checkout only (dry run)');
  return true;
}

export function requirePlan(config) {
  if (!semver.test(config.version)) throw new Error('this lane needs the plan\'s version (HUB_VERSION)');
}

// The Mac's Xcode DerivedData: every CI checkout path gets its own <Project>-<28 letters> folder, so each iOS run of every
// app leaves ~200 MB behind and the disk fills until preflight refuses (green-in-between's v1.2.47 release dry run, 14.9 of
// 15 GiB). Every preflight removes those per-project folders unused for a day (a build in flight keeps its own fresh),
// short of room or not: they are old build copies, and the owner keeps none (MOBI-92, MOBI-95, 2026-12-12). Xcode's shared caches (ModuleCache.noindex, SDK caches)
// are never touched. A cache only: Xcode rebuilds a removed folder on the next build.
export const derivedDataDir = home => join(home, 'Library/Developer/Xcode/DerivedData');
const derivedProject = /^.+-[a-z]{28}$/;
export const pruneHeadroomGiB = 5;
export function pruneDerivedData({ home = homedir(), enough = () => false, minAgeMs = 86_400_000, now = Date.now() } = {}) {
  const root = derivedDataDir(home);
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const usedAt = path => { try { return statSync(join(path, 'info.plist')).mtimeMs; } catch { return statSync(path).mtimeMs; } };
  const stale = entries
    .filter(entry => entry.isDirectory() && derivedProject.test(entry.name))
    .map(entry => ({ name: entry.name, path: join(root, entry.name), at: usedAt(join(root, entry.name)) }))
    .filter(entry => now - entry.at > minAgeMs)
    .sort((a, b) => a.at - b.at);
  const removed = [];
  for (const entry of stale) {
    if (enough()) break;
    rmSync(entry.path, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

export function checkDisk(path, devices, { home = path, log = console.log, freeOf = freeGiB, now = Date.now() } = {}) {
  const min = devices.mac.min_free_gib;
  let free = freeOf(path);
  const removed = pruneDerivedData({ home, now });
  if (removed.length) {
    free = freeOf(path);
    log(`HUB_DISK_PRUNED ${removed.length} DerivedData folder(s) unused for a day; ${free.toFixed(1)} GiB free now`);
  }
  // Early warning: the next few builds will hit the floor, and what is left is not the hub's to remove.
  if (free >= min && free < min + pruneHeadroomGiB) log(`::warning::the Mac has ${free.toFixed(1)} GiB free, within ${pruneHeadroomGiB} GiB of the ${min} GiB iOS floor; the hub keeps no old builds there, so free space outside the hub (MOBI-92)`);
  if (free < min) throw new Error(`the Mac has ${free.toFixed(1)} GiB free; an iOS build needs ${devices.mac.min_free_gib} GiB. Free space (old Xcode archives, DerivedData) and run again`);
  return free;
}

// The iPad, waited for up to waitMs: listed by devicectl and not "unavailable". A listed iPad that is unpaired, of the
// wrong model or without Developer Mode is a real failure; an absent or unavailable one is pending (the catch-up
// installs it later). The reason is plain words for the event and the page; devicectl's detail is for the run log.
export async function reachIpad(ipad, { waitMs = 60_000, pollMs = 5000, sleep = ms => new Promise(done => setTimeout(done, ms)), now = Date.now } = {}) {
  const deadline = now() + waitMs;
  let detail = 'not listed';
  for (;;) {
    try {
      const found = ipad.find();
      if (found.tunnel !== 'unavailable') return { reachable: true, found };
      detail = `listed by devicectl but unavailable (tunnel ${found.tunnel}, transport ${found.transport ?? 'none'})`;
    } catch (error) {
      if (!/not listed by devicectl/.test(error.message)) throw error;
      detail = 'not listed by devicectl on this Mac';
    }
    if (now() >= deadline) return { reachable: false, reason: 'asleep or away', detail: `the iPad is ${detail}` };
    await sleep(pollMs);
  }
}

// Reads one DeLoSecrets reference and discards the value. stderr goes to a file, not a pipe: `op read` leaves an `op
// daemon` behind that keeps a pipe open, and spawnSync would wait on it even after the timeout killed `op read`.
function readSecretRef(ref, { env, timeout }) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-op-'));
  const file = join(dir, 'stderr');
  const fd = openSync(file, 'w');
  try {
    const read = spawnSync('op', ['read', '--no-newline', ref], { env, stdio: ['ignore', 'ignore', fd], timeout, killSignal: 'SIGKILL' });
    closeSync(fd);
    const stderr = readFileSync(file, 'utf8');
    if (read.error?.code === 'ETIMEDOUT') return { ok: false, timedOut: true, stderr };
    return { ok: !read.error && read.status === 0, timedOut: false, stderr: stderr || read.error?.message || '' };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Each reference must resolve; values are discarded unread and only reference names are printed. A strict run fails
// when DeLoSecrets does not answer; only strict=false (refused by the gate since v1.1) warns.
export function checkSecrets(refs, { config, env, notes }) {
  const opTimeout = Number(env.HUB_OP_TIMEOUT_MS) > 0 ? Number(env.HUB_OP_TIMEOUT_MS) : 45_000;
  let verified = 0;
  for (const ref of refs) {
    const read = readSecretRef(ref, { env, timeout: opTimeout });
    if (read.timedOut) {
      const why = `op did not answer within ${opTimeout / 1000}s reading ${ref}: DeLoSecrets (op) is not answering on the Mac (screen locked, or op is not available there). Unlock the Mac, check that op read works and run again.`;
      if (!config.dryRun || config.strict) throw new Error(why);
      console.log(`::warning::${why}`);
      notes.push(`UNVERIFIED: ${refs.length - verified} secret references were not checked (${why})`);
      return false;
    }
    if (!read.ok) throw new Error(`op could not read ${ref}: ${read.stderr.trim().slice(0, 300)}`);
    verified += 1;
  }
  if (refs.length > 0) notes.push(`${refs.length} secret references resolve (values not read into the log)`);
  return true;
}

export const pathFree = value => (typeof value === 'string' ? value.replace(/(?<![\w.])\/(?:home|Users|root|tmp|var|etc|opt|srv|mnt|private)\/[^\s)\]'",;]*/g, '<path>') : value);
// Receipts as the build directory publishes them: no credentials (receipts never hold any) and no workstation paths.
export function publicCopy(value) {
  if (Array.isArray(value)) return value.map(publicCopy);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, publicCopy(item)]));
  return pathFree(value);
}

export { existsSync };
