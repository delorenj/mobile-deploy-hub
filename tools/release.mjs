#!/usr/bin/env node
// mise run release -- X.Y.Z (design v1.1, D1): ships a hub release and moves the floating tag the callers pin.
//   1. the work tree is clean and equal to origin/main; prepare the version pin commit, then check that exact candidate;
//   2. if main advances, incorporate it and recheck; atomically publish the checked commit and vX.Y.Z;
//   3. v1 is force-moved to that tag (GitHub Free has no tag protection);
//   4. one strict dry run with --dry-handoff true per app, in Jarad's order (Tower, Green In Between, Gruvato): this is
//      the iPad proof the old front-door ledger kept, now once per hub version and from any machine;
//   5. red: v1 moves back to where it was (or goes away if it was new) and the release says so. Green: the run ids go
//      into the annotation of vX.Y.Z.
// The release notes: the `## vX.Y.Z` section of docs/hub-releases.md, when there is one, is put into every annotation of
// vX.Y.Z (pending, green, red or unknown), between the header and the dry-run lines. A release with no section is annotated
// as before.
// The rollback: every annotation of vX.Y.Z also carries a `Roll back:` line (logged as RELEASE_ROLLBACK), after the notes and
// before the dry-run lines. It is computed from where the major tag (v1) pointed before this release started, never from "the
// previous version number": a red release moves v1 back, so a tag can exist that v1 never stood on (v1.2.47, v1.2.49 and
// v1.2.50 were rolled back).
// A release that adds a service (a tools/hosts/units/*.service that the rollback target does not have) also says to stop it, before the
// target's hosts:install: the old tag's installer knows no such unit, so the service would otherwise keep running from the new
// release. Stopping first is right either way: a target that does install the unit enables and restarts it again.
// A release that adds a project candybar (a .candybars/*.candybar.toml that the rollback target does not have) also says to pause it
// (`candybar pause <name>`), first: no installer resumes or pauses a job, so a resumed job would otherwise keep firing at a tree that has
// no code for it.
// The release lock (MOBI-83): one release at a time, from any checkout on any machine. The lock is a ref on origin,
// `refs/hub/release-lock`, created with a lease that expects it to be absent, so the server takes exactly one of two
// concurrent creators. It points at an empty-tree commit whose message names the release (version, host, pid, start, cwd).
// A held lock refuses at once with one line naming the running release, before the gate and before any tag. Supervised
// release locks are never auto-reclaimed after a crash: a gate or in-flight push may outlive the supervisor. Inspect
// processes and remote refs before --take-lock. Legacy locks can be reclaimed when same-host process death is proven.
// Each change to a shared ref (main and the tag, v1, a rollback) is fenced: the
// release first checks the lock is still its own. The lock is dropped when the release ends (done, red, unknown, a failed
// gate) and on SIGINT, SIGTERM and SIGHUP (after the gate's whole process group has stopped), each time with a lease on our
// own commit, so a release never deletes a lock someone else took over; a lock it could not drop is said (RELEASE_LOCK_LEFT).
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, readlinkSync, rmSync, writeFileSync, chmodSync, openSync, fsyncSync, closeSync, ftruncateSync, fstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploy, externalEvidence, finishByHand, parseArguments, readCompletion, realGh, realGit, unknownStatus } from './deploy.mjs';
import { loadPolicy, requiredTargets, strictCompletion } from './ci/lib/policy.mjs';
import { parseManifest } from './ci/lib/manifest.mjs';

import { isEntry } from './ci/lib/entry.mjs';
const hubRoot = fileURLToPath(new URL('..', import.meta.url));
export const notesPath = resolve(hubRoot, 'docs/hub-releases.md');
const coAuthor = 'Co-Authored-By: Claude Code <noreply@anthropic.com>';

// The notes of one release: the lines after its `## vX.Y.Z` heading (the heading may go on, `## v1.2.46 (2026-11-24)`) up to
// the next `## ` heading or the end, trimmed. null when the file has no such section or the section is empty. Notes can never
// break a release: CRLF files read like LF ones (a `\r` would hide the heading), a NUL (which cannot go in an argument) is
// dropped, and a section past notesMaxBytes (one argument is capped near 128 KiB) is cut with a line saying so.
export const notesMaxBytes = 60_000;
export function releaseNotes(text, tag) {
  const lines = String(text ?? '').replaceAll('\0', '').split(/\r\n|\r|\n/);
  const start = lines.findIndex(line => line === `## ${tag}` || line.startsWith(`## ${tag} `));
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  const body = lines.slice(start + 1, end === -1 ? lines.length : end).join('\n').trim();
  if (body === '') return null;
  if (Buffer.byteLength(body) <= notesMaxBytes) return body;
  return `${Buffer.from(body).subarray(0, notesMaxBytes).toString('utf8').replace(/\uFFFD+$/, '').trimEnd()}\n\n(the notes were cut here: the whole ${tag} section is in docs/hub-releases.md)`;
}

// The annotation of a release tag: the header, the release's notes when it has any, then what its dry runs said.
// The rollback line, when there is one, sits between the notes and the status.
export const tagMessage = (tag, status, notes = null, rollback = null) => `mobile-deploy-hub ${tag}\n\n${notes ? `${notes}\n\n` : ''}${rollback ? `${rollback}\n\n` : ''}${status}`;

// The release tag a commit stands for: the highest vX.Y.Z of the names given (numeric, not lexical; other names such as `v1`
// or `foo` are ignored), null when none is a release tag.
export function pinTag(names) {
  const versions = (names ?? []).filter(name => /^v\d+\.\d+\.\d+$/.test(name)).map(name => ({ name, parts: name.slice(1).split('.').map(Number) }));
  versions.sort((a, b) => b.parts[0] - a.parts[0] || b.parts[1] - a.parts[1] || b.parts[2] - a.parts[2]);
  return versions[0]?.name ?? null;
}

// How to undo a release: put the callers' pin (the major tag) and the hosts' tools back on what the major tag named before.
// `previous` is remoteTag(major) read before the first tag of the release ({object, commit} or null when the major is new);
// `previousTag` is pinTag of the tags on that commit. Without a tag the full commit is named (a short form can be ambiguous).
export function rollbackLine({ major, previous, previousTag = null, stopUnits = [], stopAgents = [], pauseCandybars = [] }) {
  if (!previous) return `Roll back: none: ${major} is new with this release.`;
  const ref = previousTag ?? previous.commit;
  // What this release added that the target's installer does not know: a systemd unit on big-chungus, a LaunchAgent on the Mac (`<label>.plist`).
  const stops = [];
  for (const name of pauseCandybars ?? []) stops.push(`candybar pause ${name} on big-chungus`);
  if (stopUnits?.length > 0) stops.push(`systemctl --user disable --now ${stopUnits.join(' ')} on big-chungus`);
  if (stopAgents?.length > 0) {
    // One remote command, single-quoted so `$(id -u)` and `~` expand on the Mac, not on big-chungus.
    const labels = stopAgents.map(file => file.replace(/\.plist$/, ''));
    stops.push(`on the Mac, run ssh hub-mac '${labels.map(label => `launchctl bootout gui/$(id -u)/${label}; rm -f ~/Library/LaunchAgents/${label}.plist`).join('; ')}'`);
  }
  const stop = stops.length > 0 ? `then stop what this release added and ${ref} does not install (${stops.join('; ')}), ` : '';
  return `Roll back: move ${major} back to ${ref} (git tag -f ${major} '${ref}^{commit}' && git push -f origin refs/tags/${major}), ${stop}then run mise run hosts:install on big-chungus from a clean checkout at ${ref} (it installs the Mac through hub-mac).`;
}

// The rollback line of a release at HEAD: the units, LaunchAgents and project candybars HEAD adds that the rollback target (`previous.commit`) lacks, then `rollbackLine`.
export function rollbackFor({ major, previous, previousTag = null, run = git }) {
  const pauseCandybars = previous ? pauseCandybarsOf('HEAD', previous.commit, run) : [];
  const stopUnits = previous ? stopUnitsOf('HEAD', previous.commit, run) : [];
  const stopAgents = previous ? stopUnitsOf('HEAD', previous.commit, run, '.plist') : [];
  return rollbackLine({ major, previous, previousTag, stopUnits, stopAgents, pauseCandybars });
}

// The files ending in `suffix` (`.service`, a systemd unit; `.plist`, a LaunchAgent) of a `git ls-tree --name-only <commit> tools/hosts/units/` listing, as
// sorted basenames. It takes the output text (or the `{ok, out}` the git helper returns); a failed lookup (null, undefined or `ok: false`) is null,
// never an empty list.
export function unitsIn(listing, suffix = '.service') {
  const text = listing !== null && typeof listing === 'object' ? (listing.ok ? listing.out : null) : listing;
  if (typeof text !== 'string') return null;
  return text.split(/\r?\n/).map(line => line.trim().split('/').pop()).filter(name => name.endsWith(suffix)).sort();
}

// The units to stop on a rollback: the files ending in `suffix` at `head` that `previousCommit` does not have. When the previous lookup fails every
// one at `head` is listed (stopping first is always safe); when the lookup at `head` fails there is nothing to name.
export function stopUnitsOf(head, previousCommit, run = git, suffix = '.service') {
  const at = commit => unitsIn(run(['ls-tree', '--name-only', commit, 'tools/hosts/units/'], { allowFail: true }), suffix);
  const added = at(head);
  if (added === null) return [];
  const before = at(previousCommit);
  return before === null ? added : added.filter(name => !before.includes(name));
}

// The project candybars to pause on a rollback: the names (the `<name>.candybar.toml` basenames of `git ls-tree --name-only <commit> .candybars/`, sorted)
// at `head` that `previousCommit` does not have. Unlike units, a failed lookup of either commit names nothing: pausing a job the target also runs would
// silently stop it (no installer resumes jobs), while a job left running fails loudly in `candybar history`.
export function pauseCandybarsOf(head, previousCommit, run = git) {
  const at = commit => {
    const listing = run(['ls-tree', '--name-only', commit, '.candybars/'], { allowFail: true });
    const text = listing !== null && typeof listing === 'object' ? (listing.ok ? listing.out : null) : listing;
    if (typeof text !== 'string') return null;
    return text.split(/\r?\n/).map(line => line.trim().split('/').pop()).filter(name => name.endsWith('.candybar.toml')).map(name => name.slice(0, -'.candybar.toml'.length)).sort();
  };
  const added = at(head);
  const before = at(previousCommit);
  if (added === null || before === null) return [];
  return added.filter(name => !before.includes(name));
}

// `git tag` strips `#` lines from a message by default; whitespace cleanup keeps a notes heading.
export const tagArgs = (tag, commit, message, { force = false } = {}) => ['tag', ...(force ? ['-f'] : []), '-a', '--cleanup=whitespace', tag, ...(commit ? [commit] : []), '-m', message];

// A git runner in one directory: `{ ok, out, err }`; it throws on failure unless allowFail. `timeout` (ms) bounds one call
// (a hung credential helper or push hook must not hold a release, or its signal handler, forever).
let publicationIntent = null;
function markPublicationIntent() {
  if (!publicationIntent) return;
  assertCandidateOwner();
  if (readFileSync(publicationIntent, 'utf8').includes('uncertain\n')) throw new Error('a previous shared ref update has an unknown outcome; inspect the server before recovery');
  const fd = openSync(publicationIntent, 'a');
  let before;
  try { before = fstatSync(fd).size; writeFileSync(fd, 'shared ref update may be in flight\n'); fsyncSync(fd); } finally { closeSync(fd); }
  assertCandidateOwner();
  return before;
}
function terminalAtomicRejection(result, refs) {
  // Only the exact complete two-ref atomic-failure report proves that receive-pack
  // finished without updating either ref. Missing, mixed or malformed output is unknown.
  if (result.error || result.signal || result.status !== 1 || !refs || refs.length !== 2) return false;
  const lines = String(result.stdout ?? '').trim().split('\n');
  if (!lines[0]?.startsWith('To ') || lines.at(-1) !== 'Done' || lines.length !== 4) return false;
  const rows = lines.slice(1, -1).map(line => line.match(/^!\t[^\t]*:(refs\/(?:heads|tags)\/[^\t]+)\t\[remote rejected\] \(atomic transaction failed\)$/)?.[1]);
  return rows.every(Boolean) && new Set(rows).size === 2 && refs.every(ref => rows.includes(ref));
}
export function gitIn(cwd, env = process.env) {
  return (args, { allowFail = false, timeout = undefined, config = [], preSendRefusal = null, atomicRefs = null } = {}) => {
    const intentBefore = args[0] === 'push' ? markPublicationIntent() : undefined;
    const result = spawnSync('git', [...config.flatMap(item => ['-c', item]), ...args], { cwd, env, encoding: 'utf8', timeout });
    const refusedBeforeSend = args[0] === 'push' && preSendRefusal && !result.error && result.status === 1 && existsSync(preSendRefusal);
    const terminal = args[0] === 'push' && terminalAtomicRejection(result, atomicRefs);
    if (publicationIntent && (refusedBeforeSend || terminal)) {
      assertCandidateOwner();
      const fd = openSync(publicationIntent, 'r+');
      try { ftruncateSync(fd, intentBefore); fsyncSync(fd); } finally { closeSync(fd); }
    } else if (args[0] === 'push' && publicationIntent && (result.error || result.status !== 0)) {
      const fd = openSync(publicationIntent, 'a');
      try { writeFileSync(fd, 'uncertain\n'); fsyncSync(fd); } finally { closeSync(fd); }
    }
    if (!allowFail && (result.error || result.status !== 0)) throw new Error(`git ${args.slice(0, 3).join(' ')} failed: ${(result.stderr || result.error?.message || '').trim().slice(-400)}`);
    return { ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr || result.error?.message || '').trim(), ...(atomicRefs ? { terminalFailure: Boolean(refusedBeforeSend || terminal) } : {}) };
  };
}
const git = gitIn(hubRoot);

export const releaseLockRef = 'refs/hub/release-lock';
// Where a fetched lock is kept locally, to read its message (never pushed).
export const releaseLockSeenRef = 'refs/hub/release-lock-seen';
// Every network git call of the lock is bounded by this.
export const releaseLockTimeoutMs = 60_000;
const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// The kernel's start time of a pid (field 22 of /proc/<pid>/stat), or null where there is no /proc (the Mac) or no such pid.
// With the pid it names one process: a reused pid has a different start time.
export function procStart(pid, read = readFileSync) {
  try {
    const stat = read(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch { return null; }
}

// Which pid namespace a pid belongs to: this machine's id plus this process's pid namespace, or null where either is unknown.
// A hostname is not enough (two machines or containers can share one), and without a known namespace no death is inferred.
export function pidNamespace(read = readFileSync, readLink = readlinkSync) {
  try {
    const machine = read('/etc/machine-id', 'utf8').trim();
    const ns = readLink('/proc/self/ns/pid');
    return machine && ns ? `${machine}/${ns}` : null;
  } catch { return null; }
}

export function lockMessage({ version, host, pid, pidStart = null, namespace = null, startedAt, cwd, nonce, supervised = false }) {
  return `mobile-deploy-hub release lock\n\nversion: ${version}\nhost: ${host}\npid: ${pid}\npid_start: ${pidStart ?? '-'}\nnamespace: ${namespace ?? '-'}\nstarted_at: ${startedAt}\ncwd: ${cwd}\nnonce: ${nonce}\n${supervised ? 'custody: supervised-v1\n' : ''}`;
}

// The fields of a lock commit's message; a field that is missing, '-' or malformed is null (an unreadable lock is still a held lock).
export function parseLockMessage(text) {
  const field = name => {
    const value = String(text ?? '').match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1]?.trim() ?? null;
    return value === '-' ? null : value;
  };
  const pid = Number(field('pid'));
  const started = field('started_at');
  const result = {
    version: field('version'), host: field('host'), pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    pidStart: field('pid_start'), namespace: field('namespace'),
    startedAt: started && !Number.isNaN(Date.parse(started)) ? started : null, cwd: field('cwd'),
  };
  if (field('custody') === 'supervised-v1') result.supervised = true;
  return result;
}

// Is the process the lock names still running? A pid that answers but started at another time is a reused pid: gone.
export function pidAlive(pid, start = null) {
  try { process.kill(pid, 0); } catch (error) { if (error.code !== 'EPERM') return false; }
  return start === null || procStart(pid) === start;
}

// The sha of the lock on origin, or null when there is none. A failed lookup throws: "could not ask" is never "no release is running".
export function lockHolder(run = git) {
  const found = run(['ls-remote', 'origin', releaseLockRef], { allowFail: true, timeout: releaseLockTimeoutMs });
  if (!found.ok) throw new Error(`git ls-remote ${releaseLockRef} failed; cannot tell whether a release is running`);
  return found.out.split('\n').map(line => line.split(/\s+/)).find(([, ref]) => ref === releaseLockRef)?.[0] ?? null;
}

// The lock on origin: null when there is none, else its sha and the fields of its message (null when it could not be read).
export function readReleaseLock(run = git) {
  const sha = lockHolder(run);
  if (!sha) return null;
  const fetched = run(['fetch', '-q', '--no-tags', 'origin', `+${releaseLockRef}:${releaseLockSeenRef}`], { allowFail: true, timeout: releaseLockTimeoutMs });
  const body = fetched.ok ? run(['cat-file', 'commit', sha], { allowFail: true }) : { ok: false };
  const message = body.ok ? body.out.split(/\n\n/).slice(1).join('\n\n') : '';
  return { sha, ...parseLockMessage(message) };
}

// Why a held lock may be taken over, or null when it must be respected. Only a death proven here counts: the lock was taken
// in this machine's pid namespace and its process (pid and start time) is gone. Age never counts (a release can rightly run
// for many hours: seven dry runs may each wait hours for a verdict), and neither does a dead-looking pid on another machine,
// in another container or on a host that cannot say (the Mac): for those, --take-lock after checking by hand.
export function staleReason(lock, { namespace = pidNamespace(), isAlive = pidAlive } = {}) {
  if (lock.supervised) return null; // A dead supervisor can leave an in-flight push or gate; require checked manual takeover.
  if (!lock.namespace || !namespace || lock.namespace !== namespace || !lock.pid) return null;
  return isAlive(lock.pid, lock.pidStart) ? null : `its process (pid ${lock.pid} on ${lock.host ?? 'this machine'}) is gone`;
}

export const describeLock = lock => `${lock.version ?? 'an unknown version'} (pid ${lock.pid ?? '?'} on ${lock.host ?? '?'}, since ${lock.startedAt ?? '?'}, in ${lock.cwd ?? '?'}; lock ${lock.sha.slice(0, 8)})`;

// Take the release lock or throw naming the release that holds it. The lock commit carries a random nonce, so two releases
// never make the same commit (pushing a ref to the value it already has succeeds whatever the lease says).
export function acquireReleaseLock({ version, run = git, log = console.log, host = hostname(), pid = process.pid, pidStart = procStart(pid), namespace = pidNamespace(), now = Date.now(), cwd = hubRoot, isAlive = pidAlive, takeLock = false, nonce = randomUUID(), supervised = false } = {}) {
  const message = lockMessage({ version, host, pid, pidStart, namespace, startedAt: new Date(now).toISOString(), cwd, nonce, supervised });
  const sha = run(['commit-tree', emptyTree, '-m', message]).out;
  const push = expect => run(['push', '-q', `--force-with-lease=${releaseLockRef}:${expect}`, 'origin', `${sha}:${releaseLockRef}`], { allowFail: true, timeout: releaseLockTimeoutMs });
  const mine = () => { const holder = lockHolder(run); return holder === sha; };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (push('').ok && mine()) { log(`RELEASE_LOCK taken: ${releaseLockRef} -> ${sha.slice(0, 8)} (${version}, pid ${pid} on ${host})`); return { sha }; }
    const held = readReleaseLock(run);
    if (!held) continue; // dropped between our push and our read: try again
    if (held.sha === sha) { log(`RELEASE_LOCK taken: ${releaseLockRef} -> ${sha.slice(0, 8)} (${version}, pid ${pid} on ${host})`); return { sha }; }
    const stale = takeLock ? 'asked with --take-lock' : staleReason(held, { namespace, isAlive });
    if (!stale) throw new Error(`another hub release is running: ${describeLock(held)}. Wait for it to finish; only if you have checked that it is not running, run mise run release -- ${String(version).replace(/^v/, '')} --take-lock`);
    if (push(held.sha).ok && mine()) { log(`RELEASE_LOCK taken over from ${describeLock(held)}: ${stale}`); return { sha }; }
    // Someone else changed it between our read and our push: read again.
  }
  throw new Error(`could not take ${releaseLockRef} after three tries; another release is contending for it`);
}

// The fence: a release checks that the lock is still its own before each change to a shared ref (main and the tag, v1, a
// rollback of v1), so a release whose lock was taken over (--take-lock) stops instead of moving v1 under the new owner.
let candidateOwner = null;
export function setCandidateOwner(pid, intent) {
  if (!Number.isInteger(pid) || pid < 2 || process.ppid !== pid || !process.connected || typeof intent !== 'string' || !intent) throw new Error('candidate has no live release supervisor or publication intent');
  candidateOwner = pid;
  publicationIntent = intent;
}
function assertCandidateOwner() {
  if (candidateOwner !== null && (process.ppid !== candidateOwner || !process.connected)) throw new Error('release supervisor is gone; inspect the lock and refs before recovery');
}
export function assertLockHeld(lock, what, run = git) {
  assertCandidateOwner();
  if (!lock?.sha) return;
  const holder = lockHolder(run);
  assertCandidateOwner();
  if (holder !== lock.sha) throw new Error(`the release lock is no longer ours (${holder ? `now ${holder.slice(0, 8)}` : 'it is gone'}); this release stops before ${what}`);
}

// Drop our lock: a lease on our own commit, so a lock someone took over is left alone. Never throws; bounded in time.
// Returns true when dropped or already not ours, false when it may still be held by us (origin unreachable, push refused).
export function releaseReleaseLock(lock, { run = git, log = console.log } = {}) {
  if (!lock?.sha) return true;
  const dropped = run(['push', '-q', `--force-with-lease=${releaseLockRef}:${lock.sha}`, 'origin', `:${releaseLockRef}`], { allowFail: true, timeout: releaseLockTimeoutMs });
  if (dropped.ok) { log(`RELEASE_LOCK dropped ${lock.sha.slice(0, 8)}`); return true; }
  let holder;
  try { holder = lockHolder(run); } catch { holder = undefined; }
  if (holder !== undefined && holder !== lock.sha) { log(`RELEASE_LOCK not ours any more (${holder ? `now ${holder.slice(0, 8)}` : 'gone'}); left alone`); return true; }
  log(`RELEASE_LOCK_LEFT ${lock.sha.slice(0, 8)}: could not drop it (${(dropped.err ?? '').split('\n').pop() || 'no answer'}). Drop it by hand: git push origin --force-with-lease=${releaseLockRef}:${lock.sha} :${releaseLockRef}`);
  return false;
}

export function flipInnerRefs(text, tag) {
  return text.replace(/(uses: delorenj\/mobile-deploy-hub\/actions\/hub@)\S+/g, `$1${tag}`);
}

// null only when the lookup succeeded and lists no such ref; a lookup that itself fails (network, auth) throws, so a release
// never reads "could not ask" as "v1 is new" (which would delete v1 on a red dry run) or "the tag is free".
export function remoteTag(name, run = git) {
  const found = run(['ls-remote', '--tags', 'origin', `refs/tags/${name}`, `refs/tags/${name}^{}`], { allowFail: true });
  if (!found.ok) throw new Error(`git ls-remote for ${name} failed; cannot tell whether it exists on origin`);
  const line = found.out;
  let object = null;
  let commit = null;
  for (const entry of line.split('\n').filter(Boolean)) {
    const [sha, ref] = entry.split(/\s+/);
    if (ref === `refs/tags/${name}`) object = sha;
    if (ref === `refs/tags/${name}^{}`) commit = sha;
  }
  return object ? { object, commit: commit ?? object } : null;
}

// Workflow success alone is not proof when the release enables required targets. Derive
// the expected set independently of completion-out, from policy and the dispatched manifest.
export function validateReleaseCompletion(proof, { policy, repo, manifest, run, builtOnMain = () => false, allowEmpty = false }) {
  const fail = why => { throw new Error(`release completion-out: ${why}`); };
  const app = policy.apps[repo];
  if (!app || manifest?.project?.slug !== app.slug || app.lanes.some(lane => !manifest[lane])) fail('manifest does not match the policy app');
  const required = requiredTargets(policy, app, { store: Boolean(manifest.ios?.store) });
  const expected = Object.entries(required).filter(([, owes]) => owes).map(([name]) => ({ android: 'S26', ios: 'iPad', testflight: 'TestFlight' }[name]));
  if (expected.length === 0 && !allowEmpty) fail('strict completion selected no targets');
  if (!proof || proof.schema !== 1 || proof.verdict !== 'COMPLETE') fail('a schema 1 COMPLETE verdict is required');
  if (proof.repo !== repo || proof.slug !== app.slug) fail('wrong repository or slug');
  if (!run?.databaseId || String(proof.run?.id) !== String(run.databaseId)) fail('wrong run');
  if (!/^[0-9a-f]{40}$/.test(run.headSha ?? '') || !/^[0-9a-f]{40}$/.test(proof.commit ?? '')) fail('wrong dispatched commit');
  if (proof.commit !== run.headSha && !builtOnMain(run.headSha, proof.commit)) fail('wrong dispatched commit');
  if (proof.dry_run !== true || proof.bumped !== false) fail('release proof must be a dry run with no bump');
  if (proof.failure !== null || !Array.isArray(proof.owed) || proof.owed.length !== 0) fail('the run still has failures or owed targets');
  if (!/^\d+\.\d+\.\d+$/.test(proof.version ?? '')) fail('missing planned version');
  if ((required.android && !['both', 'android'].includes(proof.platform)) || ((required.ios || required.testflight) && (!['both', 'ios'].includes(proof.platform) || proof.ios_lane !== 'run'))) fail('a required lane was excluded or skipped');
  if (!Array.isArray(proof.required) || !Array.isArray(proof.targets)) fail('missing required targets');
  const platform = { S26: 'android', iPad: 'ios', TestFlight: 'testflight' };
  if (proof.required.length !== expected.length || proof.targets.length !== expected.length || new Set(proof.required).size !== expected.length || new Set(proof.targets.map(target => target?.target)).size !== expected.length || proof.targets.some(target => !expected.includes(target?.target) || target.platform !== platform[target.target])) fail('required target set differs from policy');
  for (const name of expected) {
    const targets = proof.targets.filter(target => target?.target === name);
    const platform = { S26: 'android', iPad: 'ios', TestFlight: 'testflight' }[name];
    if (proof.required.filter(target => target === name).length !== 1 || targets.length !== 1 || targets[0].platform !== platform || targets[0].status !== 'checked') fail(`${name} was not required and checked exactly once`);
    if (policy.completion.required.devices === 'lanes') {
      const evidence = targets[0].proof;
      if (!evidence || !/^[0-9a-f]{64}$/.test(evidence.sha256 ?? '') || !/^[1-9]\d*$/.test(String(evidence.build ?? '')) || typeof evidence.signer !== 'string' || !evidence.signer || (name !== 'S26' && !evidence.profile)) fail(`${name} has no checked artifact proof`);
      if (name === 'TestFlight' && (targets[0].build !== evidence.build || !/^\d+\.\d+\.\d+$/.test(evidence.version ?? ''))) fail('TestFlight has no signed exact-build Store proof');
    }
  }
  return proof;
}

// The plan builds main's newest tip, not the dispatched commit (bumpTransaction fetches it, and the plan refuses if the manifest
// changed in between). A run that waited in a queue while its app landed work therefore proves a later commit (v1.2.114, Green In
// Between). Accept that commit only when it descends from the dispatched one and is on main.
export function builtOnMain(gh, repo, dispatched, built) {
  const forward = (base, head, allowed) => {
    const found = JSON.parse(gh(['api', `repos/${repo}/compare/${base}...${head}`, '--jq', '{status: .status, behind: .behind_by, base: .merge_base_commit.sha}']));
    return allowed.includes(found.status) && found.behind === 0 && found.base === base;
  };
  return forward(dispatched, built, ['ahead']) && forward(built, 'main', ['ahead', 'identical']);
}

// A release reads its own dry runs with its own reader. Every other deploy reads through the installed hub, which `hosts:install` moves
// only after the release: until then it is the previous one, and it refuses a run whose policy has a key it does not know (v1.2.111) or
// whose workflow it misreads (v1.2.108).
export const releaseReader = [process.execPath, join(hubRoot, 'tools/ci/external-reader.mjs')];
export function releaseCompletion(gh, repo, id, scratch, { log = console.log, spawn } = {}) {
  return readCompletion(gh, repo, id, scratch, (...request) => externalEvidence(...request, {
    command: releaseReader, spawn, onRefusal: why => log(`RELEASE_READER_REFUSED ${repo} run ${id}: ${why}`),
  }));
}

export async function releaseDryRun({ policy, repo, hubRef }, {
  deployImpl = deploy, gh = realGh, git = realGit, log = console.log,
  scratch = () => mkdtempSync(join(tmpdir(), 'hub-release-proof-')), spawn,
  completionReader = (ghOf, repoOf, id, dir) => releaseCompletion(ghOf, repoOf, id, dir, { log, spawn }),
} = {}) {
  const result = await deployImpl(parseArguments(['--dry-run', 'true', '--dry-handoff', 'true', '--repo', repo, '--hub-ref', hubRef]), { gh, git, log, completionReader });
  if (result.status !== 0) return result;
  try {
    const run = result.run;
    if (!run?.databaseId || !/^[0-9a-f]{40}$/.test(run.headSha ?? '')) throw new Error('release completion-out: missing dispatched run identity');
    const manifest = parseManifest(gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${policy.callers.manifest}?ref=${run.headSha}`]));
    const proof = completionReader(gh, repo, run.databaseId, scratch);
    if (!proof) throw new Error('release completion-out: authenticated evidence unavailable');
    validateReleaseCompletion(proof, { policy, repo, manifest, run, builtOnMain: (dispatched, built) => builtOnMain(gh, repo, dispatched, built), allowEmpty: !strictCompletion(policy) });
    if (proof.commit !== run.headSha) log(`RELEASE_BUILT_NEWER ${repo} run ${run.databaseId}: main moved ${run.headSha.slice(0, 8)} -> ${proof.commit.slice(0, 8)} before the plan`);
    log(`RELEASE_COMPLETION ${repo} run ${run.databaseId}: required targets checked`);
    return result;
  } catch (error) {
    const why = error.message.split('\n')[0];
    log(`RELEASE_COMPLETION_REFUSED ${repo}: ${why}`);
    return { ...result, status: 1, error: why };
  }
}

// The lock this process holds, for the signal handlers (null when none).
export let heldReleaseLock = null;
// The running `mise run check`, so an interrupted release stops it too.
let gateChild = null;
let gateStopping = null;
let cleanupFailed = false;
let interruptedRelease = false;
// Sticky until the entire candidate continuation reports success. A failed push can
// have reached the server despite a local error; do not infer completion from refs.
let releaseIntent = null;
function publicationMayBeInFlight() {
  if (!releaseIntent) return false;
  try { return readFileSync(releaseIntent, 'utf8') !== ''; } catch { return true; }
}

export async function release(version, { log = console.log, dryRuns = true, takeLock = false } = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('usage: mise run release -- X.Y.Z [--take-lock] [--no-dry-runs]');
  heldReleaseLock = acquireReleaseLock({ version: `v${version}`, log, takeLock, supervised: true });
  const lock = heldReleaseLock;
  try { return await releaseLocked(version, { log, dryRuns, lock }); }
  finally {
    if (gateStopping) await gateStopping.catch(() => { cleanupFailed = true; });
    if (interruptedRelease) return;
    if (cleanupFailed || publicationMayBeInFlight()) console.error(`RELEASE_LOCK_LEFT ${lock.sha.slice(0, 8)}: gate or remote update may still be active; inspect processes and refs before --take-lock`);
    else if (!releaseReleaseLock(lock, { log })) console.error(`::warning::the release lock ${lock.sha.slice(0, 8)} is still on origin; the next release will be refused until it is dropped (see RELEASE_LOCK_LEFT above)`);
    heldReleaseLock = null;
  }
}

// Run candidate code in a fresh process group. The parent owns the remote lock and stops
// the whole group on interruption, so the child never assumes or releases lock ownership.
function runGate(command = 'mise', args = ['run', 'check'], { detached = true, ipc = false } = {}) {
  return new Promise(done => {
    if (interruptedRelease && detached) { done(1); return; }
    const child = spawn(command, args, { cwd: hubRoot, stdio: ipc ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit', detached });
    gateChild = child;
    let finished = false;
    const finish = async status => {
      if (finished) return;
      finished = true;
      if (detached) {
        gateStopping ??= stopGate(child);
        try { await gateStopping; } catch (error) { cleanupFailed = true; console.error(`RELEASE_GATE_CLEANUP ${error.message}`); }
        gateStopping = null;
      }
      if (gateChild === child) gateChild = null;
      done(status);
    };
    child.on('error', () => finish(1)).on('close', status => finish(status));
  });
}

// A leader can exit before its TERM-resistant grandchildren. Inspect the group, ignoring
// zombies (which cannot execute), and never drop custody if quiescence is unprovable.
function groupRunning(pid) {
  const result = spawnSync('ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('cannot inspect gate process group');
  return result.stdout.split('\n').some(line => {
    const match = line.trim().match(/^(\d+)\s+(\S+)/);
    return match && Number(match[1]) === pid && !match[2].startsWith('Z');
  });
}
export async function stopGate(child = gateChild, graceMs = 1000) {
  if (!child?.pid) return;
  const group = signal => { try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; } };
  const waitUntil = async deadline => {
    while (groupRunning(child.pid)) {
      if (Date.now() >= deadline) return false;
      await new Promise(done => setTimeout(done, 25));
    }
    return true;
  };
  const closed = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(done => child.once('exit', done));
  group('SIGTERM');
  if (!await waitUntil(Date.now() + graceMs)) {
    group('SIGKILL');
    if (!await waitUntil(Date.now() + 5000)) throw new Error(`process group ${child.pid} did not stop`);
  }
  await closed;
}

// Git invokes pre-push after receiving the remote advertisement and before sending updates.
// A private receipt written only by this guard's own mismatch refusal proves no update was sent;
// a completed two-ref atomic rejection is the other narrow proof that permits another attempt.
// Its stdin is the actual proposed update set; an already-identical tag is omitted. A chained
// guard refuses unless both exact changes are present, then invokes the configured original hook.
// Git's receive-pack atomic transaction checks the advertised old OIDs again under server locks.
export function pairedAtomicPush({ tag, commit, base, run = git, root = hubRoot }) {
  const effective = run(['rev-parse', '--git-path', 'hooks/pre-push']).out;
  const hook = resolve(root, effective);
  const dir = mkdtempSync(join(tmpdir(), 'hub-paired-push-'));
  const guard = join(dir, 'pre-push');
  const receipt = join(dir, 'refused');
  const hooked = join(dir, 'invoked');
  const body = `#!/usr/bin/env node\n` + `
const fs = require('node:fs');
const cp = require('node:child_process');
const guardSentinel = ${JSON.stringify(hooked)};
if (fs.existsSync(guardSentinel)) {
  console.error('RELEASE_PAIR_REFUSED paired push guard was invoked more than once');
  process.exit(1);
}
fs.writeFileSync(guardSentinel, 'invoked', { flag: 'wx', mode: 0o600 });
const input = fs.readFileSync(0, 'utf8');
const tag = ${JSON.stringify(`refs/tags/${tag}`)};
const base = ${JSON.stringify(base)};
const commit = ${JSON.stringify(commit)};
const expectedTag = ${JSON.stringify(run(['rev-parse', `refs/tags/${tag}`]).out)};
const rows = input.trim().split('\\n').filter(Boolean).map(s => s.split(/\\s+/));
const main = rows.filter(r => r[2] === 'refs/heads/main');
const tags = rows.filter(r => r[2] === tag);
const zero = x => /^0+$/.test(x ?? '');
if (rows.length !== 2 || main.length !== 1 || tags.length !== 1 || main[0][1] !== commit || main[0][3] !== base || tags[0][1] !== expectedTag || !zero(tags[0][3])) {
  fs.writeFileSync(${JSON.stringify(receipt)}, 'guard refused before send', { flag: 'wx', mode: 0o600 });
  console.error('RELEASE_PAIR_REFUSED push did not propose both the checked main update and absent tag creation; inspect origin and retry');
  process.exit(1);
}
const hook = ${JSON.stringify(hook)};
try { fs.accessSync(hook, fs.constants.X_OK); } catch (e) {
  if (e.code === 'ENOENT' || e.code === 'ENOTDIR') process.exit(0);
  if (e.code === 'EACCES') {
    try { if ((fs.statSync(hook).mode & 0o111) === 0) process.exit(0); } catch { /* an inaccessible hook is not proven disabled */ }
  }
  console.error('RELEASE_PAIR_REFUSED cannot execute configured pre-push hook:', e.message); process.exit(1);
}
const result = cp.spawnSync(hook, process.argv.slice(2), { input, stdio: ['pipe', 'inherit', 'inherit'], env: process.env });
if (result.error) console.error('RELEASE_PAIR_REFUSED configured pre-push hook failed:', result.error.message);
process.exit(result.status === 0 ? 0 : 1);
`;
  writeFileSync(guard, body); chmodSync(guard, 0o700);
  try {
    const paired = run(['push', '--porcelain', '--atomic', `--force-with-lease=refs/heads/main:${base}`, `--force-with-lease=refs/tags/${tag}:`, 'origin', `${commit}:refs/heads/main`, `refs/tags/${tag}:refs/tags/${tag}`], { allowFail: true, config: [`core.hooksPath=${dir}`], preSendRefusal: receipt, atomicRefs: ['refs/heads/main', `refs/tags/${tag}`] });
    return { ...paired, hookRan: existsSync(hooked) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Prepare, validate and publish a candidate. Each retry re-runs every gate against the new exact HEAD.
// A failed atomic push is retried only after proving that main advanced and the tag is still absent;
// any ambiguous publication, tag conflict, rewind or unrelated rejection requires operator inspection.
export async function publishReleaseCandidate({ tag, lock, run = git, root = hubRoot, log = console.log, check, maxAttempts = 3, resume = null, afterMerge = () => {} }) {
  const head = () => run(['rev-parse', 'HEAD']).out;
  const clean = () => run(['status', '--porcelain']).out === '';
  const fetchMain = () => run(['fetch', '-q', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
  const remoteMain = () => run(['rev-parse', 'refs/remotes/origin/main']).out;
  const ancestor = (a, b) => run(['merge-base', '--is-ancestor', a, b], { allowFail: true }).ok;
  const workflow = resolve(root, '.github/workflows/mobile-deploy.yml');
  const notesFile = resolve(root, 'docs/hub-releases.md');
  let base = resume?.base ?? remoteMain();
  const start = resume?.attempt ?? 1;
  if (!Number.isInteger(start) || start < 1 || start > maxAttempts || !clean() || (resume ? !ancestor(base, head()) : head() !== base)) throw new Error('release candidate requires a clean main descended from the expected origin/main; inspect and reconcile the checkout');
  if (remoteTag(tag, run) || run(['show-ref', '--verify', '--quiet', `refs/tags/${tag}`], { allowFail: true }).ok) throw new Error(`${tag} already exists locally or on origin; choose a new version and inspect the existing tag`);
  for (let attempt = start; attempt <= maxAttempts; attempt++) {
    const text = readFileSync(workflow, 'utf8');
    const flipped = flipInnerRefs(text, tag);
    if (flipped !== text) {
      writeFileSync(workflow, flipped);
      run(['commit', '-q', '-m', `feat(hub): ${tag}: the workflow's inner actions/hub refs pin ${tag}`, '-m', coAuthor, '--', '.github/workflows/mobile-deploy.yml']);
    }
    if (head() === base) run(['commit', '-q', '--allow-empty', '-m', `feat(hub): prepare ${tag}`]);
    const commit = head();
    if (!clean() || !ancestor(base, commit)) throw new Error('candidate is dirty or not descended from origin/main; inspect the checkout before retrying');
    log(`RELEASE_CANDIDATE ${attempt}/${maxAttempts} ${commit}`);
    await check(commit);
    if (head() !== commit || !clean()) throw new Error('release checks changed HEAD or the work tree; inspect changes and rerun the release');
    fetchMain();
    let current = remoteMain();
    if (remoteTag(tag, run)) throw new Error(`${tag} appeared on origin; inspect it and choose a new version`);
    if (current === base) {
      const major = `v${tag.slice(1).split('.')[0]}`;
      const previous = remoteTag(major, run);
      const previousTag = previous ? pinTag(run(['tag', '--list', 'v*', '--points-at', previous.commit], { allowFail: true }).out.split('\n').filter(Boolean)) : null;
      const rollback = rollbackFor({ major, previous, previousTag, run });
      log(`RELEASE_ROLLBACK ${rollback}`);
      let notes = null;
      try { notes = existsSync(notesFile) ? releaseNotes(readFileSync(notesFile, 'utf8'), tag) : null; } catch (error) { log(`RELEASE_NOTES ${tag}: unreadable (${error.code ?? error.message}); tagging without notes`); }
      log(notes ? `RELEASE_NOTES ${tag}: ${notes.split('\n').length} lines from docs/hub-releases.md` : `RELEASE_NOTES ${tag}: none (no section in docs/hub-releases.md)`);
      if (head() !== commit || !clean()) throw new Error('candidate changed before publication; inspect the checkout and rerun');
      run(tagArgs(tag, commit, tagMessage(tag, 'Release dry runs pending.', notes, rollback)));
      assertLockHeld(lock, `pushing main and ${tag}`, run);
      // The lease requires precisely the checked base, including against a remote rewind. Since base is
      // proven an ancestor of commit above, this guarded update cannot overwrite remote history.
      const pushed = pairedAtomicPush({ tag, commit, base, run, root });
      if (pushed.ok && !pushed.hookRan) throw new Error('paired push returned success without executing its guard; inspect main and tag before recovery');
      if (pushed.ok) { log(`RELEASE_TAGGED ${tag} at ${commit.slice(0, 8)}`); return { commit, previous, notes, rollback }; }
      // A lost response may mean success. Do not delete or retry a tag that appeared remotely.
      if (remoteTag(tag, run)) throw new Error(`atomic push failed or its outcome is unknown and ${tag} exists on origin; inspect main and the tag before any recovery: ${pushed.err}`);
      if (!pushed.terminalFailure) throw new Error(`atomic publication outcome is unknown; inspect main and ${tag} and wait for any remote transaction before recovery: ${pushed.err}`);
      run(['tag', '-d', tag]);
      fetchMain();
      current = remoteMain();
      if (current === base) throw new Error(`atomic publication rejected or unsupported; neither ref was intentionally retried. Inspect origin and server support before rerunning: ${pushed.err}`);
    }
    if (!ancestor(base, current)) throw new Error('origin/main was rewritten or diverged; inspect history and reconcile manually, without force-pushing');
    if (attempt === maxAttempts) throw new Error(`origin/main advanced during all ${maxAttempts} release attempts; no new release tag was published. Reconcile the local candidate with origin/main and rerun when contention settles`);
    log(`RELEASE_RETRY origin/main advanced ${base.slice(0, 8)} -> ${current.slice(0, 8)}; incorporate and repeat all checks`);
    const merged = run(['-c', 'core.editor=true', 'merge', '--no-edit', current], { allowFail: true });
    if (!merged.ok) throw new Error(`cannot merge origin/main into the release candidate: ${merged.err}. Resolve the conflict manually or run git merge --abort, then reconcile and rerun; no tag was published`);
    base = current;
    await afterMerge({ base, attempt: attempt + 1, commit: head() });
  }
  throw new Error('release attempts exhausted');
}

const candidateProtocol = 'mobile-deploy-hub-release-candidate-v2';
function assertCandidate(commit, lock) {
  assertLockHeld(lock, 'candidate continuation');
  if (git(['rev-parse', 'HEAD']).out !== commit || git(['status', '--porcelain']).out !== '') throw new Error('candidate changed before continuation; inspect the checkout and remote refs');
}

// Invoked in a fresh process whose entire module graph was loaded from the candidate tree.
// Nested checks remain in its process group so the lock-owning parent can stop them together.
export async function candidateCheck({ commit, lock, dryRuns, nested = false }) {
  assertCandidate(commit, lock);
  if (!dryRuns && strictCompletion(loadPolicy().policy)) throw new Error('strict completion requires release dry runs; rerun without --no-dry-runs');
  for (const [name, command, args] of [
    ['mise run check', 'mise', ['run', 'check']],
    ['mise run conformance', 'mise', ['run', 'conformance']],
    ['bucket-policy --pending-ok', process.execPath, ['tools/bucket-policy.mjs', 'check', '--pending-ok']],
  ]) {
    console.log(`RELEASE_CHECK ${name}`);
    if (await runGate(command, args, { detached: !nested }) !== 0) throw new Error(`${name} is red; fix the candidate and rerun the release`);
  }
  assertCandidate(commit, lock);
}

// A fresh candidate process may hand the next attempt back without publishing. The
// owner keeps the same remote lock and bounds each handoff by the shared attempt count.
class CandidateRetry extends Error {
  constructor(state) { super('candidate needs a fresh process'); this.state = state; }
}

export async function candidateAttempt({ version, lock, dryRuns, resume = null }) {
  if (!lock?.sha) throw new Error('candidate attempt needs its release lock');
  assertLockHeld(lock, 'candidate attempt');
  try {
    const result = await publishReleaseCandidate({ tag: `v${version}`, lock, log: console.log, resume,
      check: commit => candidateCheck({ commit, lock, dryRuns, nested: true }),
      afterMerge: state => { throw new CandidateRetry(state); },
    });
    await candidateContinue({ version, lock, dryRuns, ...result });
    return { kind: 'done', commit: result.commit };
  } catch (error) {
    if (error instanceof CandidateRetry) return { kind: 'retry', ...error.state };
    throw error;
  }
}

async function candidateProcess(payload) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-candidate-result-'));
  const output = join(dir, 'result.json');
  const program = `import { writeFileSync } from 'node:fs'; const m = await import('./tools/release.mjs'); if (m.candidateProtocolVersion !== ${JSON.stringify(candidateProtocol)}) throw new Error('candidate release continuation protocol is missing or incompatible; inspect candidate and rerun'); const [, payload, resultPath, owner, intent] = process.argv; m.setCandidateOwner(Number(owner), intent); const lost = () => { try { process.kill(-process.pid, 'SIGTERM'); } catch {} }; process.on('disconnect', lost); const result = await m.candidateAttempt(JSON.parse(payload)); writeFileSync(resultPath, JSON.stringify(result), { mode: 0o600, flag: 'wx' }); process.removeListener('disconnect', lost); process.disconnect();`;
  try {
    const status = await runGate(process.execPath, ['--input-type=module', '-e', program, JSON.stringify(payload), output, String(process.pid), releaseIntent], { ipc: true });
    if (interruptedRelease || cleanupFailed) throw new Error('release stopped before candidate handoff; inspect lock and refs');
    if (status !== 0) throw new Error('candidate attempt failed; inspect the output and local/remote refs before retrying');
    return JSON.parse(readFileSync(output, 'utf8'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
export const candidateProtocolVersion = candidateProtocol;

async function releaseLocked(version, { log, dryRuns, lock }) {
  const tag = `v${version}`;
  const major = `v${version.split('.')[0]}`;
  if (!dryRuns && strictCompletion(loadPolicy().policy)) throw new Error('strict completion requires release dry runs');
  if (git(['status', '--porcelain']).out !== '') throw new Error('the hub work tree is not clean; commit or stash first');
  if (git(['rev-parse', '--abbrev-ref', 'HEAD']).out !== 'main') throw new Error('release from main');
  git(['fetch', '-q', 'origin', 'main', '--tags']);
  if (git(['rev-parse', 'HEAD']).out !== git(['rev-parse', 'origin/main']).out) throw new Error('main is not origin/main; pull or push first');
  const intentDir = mkdtempSync(join(tmpdir(), 'hub-release-intent-'));
  releaseIntent = join(intentDir, 'publication');
  writeFileSync(releaseIntent, '', { mode: 0o600, flag: 'wx' });
  try {
  let resume = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    assertLockHeld(lock, 'candidate attempt');
    if (resume) assertCandidate(resume.commit, lock);
    const result = await candidateProcess({ version, lock, dryRuns, resume });
    if (result?.kind === 'done' && /^[0-9a-f]{40,64}$/.test(result.commit ?? '')) {
      if (!readFileSync(releaseIntent, 'utf8').includes('uncertain\n')) writeFileSync(releaseIntent, '');
      return { tag, commit: result.commit };
    }
    if (result?.kind !== 'retry' || result.attempt !== attempt + 1 || attempt === 3 || !/^[0-9a-f]{40,64}$/.test(result.commit ?? '') || !/^[0-9a-f]{40,64}$/.test(result.base ?? '')) throw new Error('invalid or exhausted candidate handoff; inspect local and remote refs before retrying');
    assertCandidate(result.commit, lock);
    if (!git(['merge-base', '--is-ancestor', result.base, result.commit], { allowFail: true }).ok) throw new Error('candidate handoff does not contain its base; inspect refs before retrying');
    resume = result;
    log(`RELEASE_RESTART loading candidate ${result.commit.slice(0, 8)} for attempt ${result.attempt}/3`);
  }
  throw new Error('release attempts exhausted');
  } finally {
    // Preserve a positive/missing intent through release()'s lock decision.
    if (!publicationMayBeInFlight()) { rmSync(intentDir, { recursive: true, force: true }); releaseIntent = null; }
  }
}

// This continuation is loaded from the exact checked candidate, including deploy, manifest,
// policy and proof dependencies. Verify publication and lock again before touching v1.
export async function candidateContinue({ version, commit, lock, dryRuns, previous, notes, rollback }) {
  const tag = `v${version}`;
  const major = `v${version.split('.')[0]}`;
  const log = console.log;
  assertCandidate(commit, lock);
  const published = remoteTag(tag);
  if (!published || published.commit !== commit) throw new Error(`${tag} is missing or does not name the checked candidate; inspect origin before recovery`);
  const releasePolicy = loadPolicy().policy;
  if (!dryRuns && strictCompletion(releasePolicy)) throw new Error('strict completion requires release dry runs; inspect the published tag and finish the release manually');
  const currentMajor = remoteTag(major);
  if ((currentMajor?.object ?? null) !== (previous?.object ?? null)) throw new Error(`${major} changed after publication; inspect origin before continuing`);
  assertLockHeld(lock, `moving ${major}`);
  git(['tag', '-f', major, commit]);
  git(['push', '-q', '-f', 'origin', `refs/tags/${major}`]);
  log(`RELEASE_MOVED ${major} -> ${tag}${previous ? ` (was ${previous.commit.slice(0, 8)})` : ' (new)'}`);
  if (!dryRuns) return { tag, commit, runs: [] };

  const runs = [];
  let red = null;
  let unknown = null;
  for (const repo of Object.keys(releasePolicy.apps)) {
    log(`RELEASE_DRY_RUN ${repo} at ${major} (${tag})`);
    try {
      const result = await releaseDryRun({ policy: releasePolicy, repo, hubRef: major }, { log });
      runs.push({ repo, id: result.run?.databaseId ?? null, url: result.run?.url ?? null, status: result.status, ...(result.error ? { error: result.error } : {}) });
      if (result.status === unknownStatus) { unknown = { repo, id: result.run?.databaseId, url: result.run?.url }; break; }
      if (result.status !== 0) { red = repo; break; }
    } catch (error) {
      runs.push({ repo, id: null, url: null, status: 1, error: error.message.split('\n')[0] });
      red = repo;
      break;
    }
  }
  const lines = runs.map(item => `${item.repo}: ${item.status === 0 ? 'green' : item.status === unknownStatus ? 'UNKNOWN' : 'RED'} ${item.id ?? ''} ${item.url ?? item.error ?? ''}`.trim());
  if (unknown) {
    // No verdict is not red: v1 stays where it is, the release stays unproven, and a person finishes the watch.
    git(tagArgs(tag, commit, tagMessage(tag, `Release dry runs: UNKNOWN at ${unknown.repo} (GitHub gave no verdict); ${major} was moved and not rolled back.\n${lines.join('\n')}`, notes, rollback), { force: true }));
    assertLockHeld(lock, `annotating ${tag}`);
    git(['push', '-q', '-f', 'origin', `refs/tags/${tag}`]);
    throw new Error(`the release dry run of ${unknown.repo} has no verdict (${unknown.url ?? 'no run'}); ${major} stays on ${tag}, unproven, not rolled back. Finish by hand: ${finishByHand(unknown.id, ['--repo', unknown.repo])}`);
  }
  if (red) {
    assertLockHeld(lock, `moving ${major} back (the dry run of ${red} is red)`);
    if (previous) {
      git(['tag', '-f', major, previous.commit]);
      git(['push', '-q', '-f', 'origin', `refs/tags/${major}`]);
      log(`RELEASE_ROLLED_BACK ${major} -> ${previous.commit.slice(0, 8)}: the dry run of ${red} is red`);
    } else {
      git(['push', '-q', 'origin', `:refs/tags/${major}`], { allowFail: true });
      git(['tag', '-d', major], { allowFail: true });
      log(`RELEASE_ROLLED_BACK ${major} removed (it was new): the dry run of ${red} is red`);
    }
    git(tagArgs(tag, commit, tagMessage(tag, `Release dry runs: RED at ${red}; ${major} not moved.\n${lines.join('\n')}`, notes, rollback), { force: true }));
    assertLockHeld(lock, `annotating ${tag}`);
    git(['push', '-q', '-f', 'origin', `refs/tags/${tag}`]);
    throw new Error(`the release dry run of ${red} is red; ${major} is back where it was. Fix it and release the next patch`);
  }
  git(tagArgs(tag, commit, tagMessage(tag, `Release dry runs (strict, --dry-handoff true, at ${major}), all green:\n${lines.join('\n')}`, notes, rollback), { force: true }));
  assertLockHeld(lock, `annotating ${tag}`);
  git(['push', '-q', '-f', 'origin', `refs/tags/${tag}`]);
  log(`RELEASE_DONE ${tag}: ${major} points at it; ${lines.join('; ')}`);
  return { tag, commit, runs };
}

if (isEntry(import.meta.url)) {
  const [version, ...rest] = process.argv.slice(2);
  // After a signal the gate's red is only the interruption, already said: do not report it as a failed check.
  let interrupted = null;
  // A SIGKILL leaves supervised custody in place; inspect the whole group and remote refs before --take-lock.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.once(signal, async () => {
      interrupted = signal;
      interruptedRelease = true;
      console.error(`::error::release interrupted by ${signal}`);
      gateStopping ??= stopGate();
      try { await gateStopping; } catch (error) { cleanupFailed = true; console.error(`RELEASE_GATE_CLEANUP ${error.message}`); }
      if (cleanupFailed || publicationMayBeInFlight()) console.error('RELEASE_LOCK_LEFT: gate or remote update may still be active; inspect processes and refs before --take-lock');
      else releaseReleaseLock(heldReleaseLock);
      heldReleaseLock = null;
      process.exit(code);
    });
  }
  release(version?.replace(/^v/, ''), { dryRuns: !rest.includes('--no-dry-runs'), takeLock: rest.includes('--take-lock') }).catch(error => { if (!interrupted) console.error(`::error::${error.message}`); process.exitCode = 1; });
}
