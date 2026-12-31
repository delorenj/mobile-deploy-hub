// MOBI-117: the one supported way out of an Android attempt whose outcome is unknown, once its build is gone from the device.
// The disposition says exactly that: "superseded, outcome unknown" when a newer build is read there, "rolled back, outcome unknown" when an
// older one is (an emulator started from an older snapshot; Android itself never goes back). It never says the attempt worked or failed, never edits the journal,
// the pointer or a failed receipt, and never installs or launches anything: the device is only read. It binds the journal by its digest,
// so a journal that changes afterwards is fenced again.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compareRelease } from '../ci/lib/latest.mjs';
import { smokeOperationMs } from '../ci/lib/launch-smoke.mjs';
import { lockDir } from '../ci/lib/lock.mjs';
import { fields, recoveryId, unknownAssessment } from './unknown-assessment.mjs';

export const outcomes = { newer: 'superseded, outcome unknown', older: 'rolled back, outcome unknown' };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const need = (yes, message) => { if (!yes) throw Object.assign(new Error(`superseded unknown: ${message}`), { code: 'HUB_UNKNOWN_REFUSED' }); };
const sameRequest = (a, b) => Boolean(a && b) && Object.keys(a).length === fields.length && fields.every(key => a[key] === b[key]);
const unknownResults = ['smoke-started', 'scheduled-smoke-started'];
const fileOf = (env, id) => join(lockDir(env), 'recovery-dispositions', `${id}.json`);

function regular(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { need(fstatSync(fd).isFile(), 'not a regular file'); return readFileSync(fd); } finally { closeSync(fd); }
}
const syncDir = path => { const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY); try { fsyncSync(fd); } finally { closeSync(fd); } };
// Version and code must both say it, in the same direction. The attempt's own build, or one the two disagree about, settles nothing.
function outcomeOf(found, r) {
  if (!/^\d+\.\d+\.\d+$/.test(found?.version ?? '') || !Number.isSafeInteger(found.code)) return null;
  const order = compareRelease('android', found, r);
  return found.code > r.code && order > 0 ? outcomes.newer : found.code < r.code && order < 0 ? outcomes.older : null;
}

// The saved disposition for one attempt, or null. Anything that does not hold together throws: it settles nothing.
function saved(env, id) {
  let raw;
  try { raw = regular(fileOf(env, id)); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let value;
  try { value = JSON.parse(raw); } catch { need(false, 'disposition JSON invalid'); }
  const { request: r, replacement: to } = value ?? {};
  need(value?.schema === 1 && Object.values(outcomes).includes(value.outcome) && value.smoke_verified === false && value.recovery_id === id && /^[a-f0-9]{64}$/.test(value.journal_sha256 ?? '') && r && recoveryId(r) === id, 'disposition invalid');
  need(outcomeOf(to, r) === value.outcome && to.target === r.target && to.serial === r.serial && to.user === r.user && to.signer_sha256 === r.signer_sha256 && /^[a-f0-9]{64}$/.test(to.sha256 ?? '') && to.sha256 !== r.sha256, 'disposition replacement invalid');
  return value;
}

// Does a disposition settle the unknown attempt in this journal file? Only for these exact bytes; a damaged one never does.
export function dispositionOf(ctx, journalPath, journal) {
  if (!unknownResults.includes(journal?.result) || typeof journal.id !== 'string' || !/^[a-f0-9]{64}$/.test(journal.id)) return null;
  try {
    const value = saved(ctx.env, journal.id);
    return value && sameRequest(value.request, journal.request) && value.journal_sha256 === hash(regular(journalPath)) ? value : null;
  } catch { return null; }
}

export async function supersedeUnknown(ctx, r, provenance, { latestProblems }) {
  // Everything the assessment checks (request, policy, target, journal, pointer) holds here too; its journal digest is the binding.
  const seen = await unknownAssessment(ctx, r, provenance, { latestProblems }).catch(error => {
    // The slot may already carry the next attempt. The same request still gets the answer it was given.
    if (error?.code === 'HUB_UNKNOWN_REFUSED' && r && typeof r === 'object') {
      const prior = saved(ctx.env, recoveryId(r));
      if (prior && sameRequest(prior.request, r)) return { prior };
    }
    throw error;
  });
  if (seen.prior) return { record: seen.prior, created: false };
  return ctx.lock(r.target, () => ctx.lock(`s3-${r.slug}`, async () => {
    const existing = () => {
      const value = saved(ctx.env, seen.recovery_id);
      if (value) need(sameRequest(value.request, r) && value.journal_sha256 === seen.journal_sha256, 'a different disposition exists for this attempt');
      return value;
    };
    const before = existing();
    if (before) return { record: before, created: false };
    const app = ctx.settings.apps.find(entry => entry.slug === r.slug);
    const pkg = app.android.package;
    const target = r.target === 'adb' ? ctx.devices.android : ctx.devices.android_targets[r.target];
    const adb = r.target === 'adb' ? ctx.adb : ctx.targetAdb(target);
    // targetFind has proven the device is the declared one; the id it answers with is a transport, not always the serial.
    const discover = () => (r.target === 'adb' ? ctx.findPhone() : ctx.targetFind({ ...target, resource: r.target }, adb));
    const device = await discover();
    need(device, 'the target is not connected; a replacement cannot be read');
    const read = () => {
      const installed = adb.installed(device, pkg);
      const base = installed && adb.baseApk(device, pkg, r.user);
      need(base, 'no installed build to read for that Android user');
      return { target: r.target, serial: r.serial, user: r.user, package: pkg, version: installed.versionName, code: installed.versionCode, sha256: adb.sha256(device, base), signer_sha256: adb.installedSigner(device, pkg, r.user), base, generation: adb.smokeCall(device, ['shell', 'stat', '-c', '%d:%i:%s:%y:%z', base], smokeOperationMs).trim() };
    };
    const replacement = read();
    const outcome = outcomeOf(replacement, r);
    need(outcome && replacement.sha256 !== r.sha256, `the target runs ${replacement.version} (${replacement.code}), which is neither newer nor older than the unknown attempt`);
    need(replacement.signer_sha256 === r.signer_sha256, 'the installed build has another signer');
    need(/^[a-f0-9]{64}$/.test(replacement.sha256 ?? '') && /^\d+:\d+:\d+:.+:.+$/.test(replacement.generation), 'the installed build could not be read completely');
    need(JSON.stringify(read()) === JSON.stringify(replacement) && await discover() === device, 'the target changed while it was read');
    const again = await unknownAssessment(ctx, r, provenance, { latestProblems });
    need(again.recovery_id === seen.recovery_id && again.journal_sha256 === seen.journal_sha256, 'the journal changed');
    const record = { schema: 1, outcome, smoke_verified: false, recovery_id: seen.recovery_id, request: r, journal_sha256: seen.journal_sha256, original_result: seen.historical.result, replacement, pointer_observation: again.pointer_observation_at_assessment, provenance, recorded_at: ctx.now().toISOString() };
    const final = fileOf(ctx.env, seen.recovery_id);
    const dir = dirname(final);
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = lstatSync(dir);
    need(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0, 'disposition directory is not private');
    syncDir(dirname(dir));
    const part = join(dir, `.disposition-${process.pid}-${randomUUID()}.part`);
    let created = false;
    try {
      const fd = openSync(part, 'wx', 0o600);
      try { writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
      try { linkSync(part, final); created = true; } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { try { unlinkSync(part); } catch { /* never written */ } }
    syncDir(dir);
    return { record: existing(), created };
  }, { timeoutMs: 120_000, pollMs: 250 }), { timeoutMs: ctx.lockWaitMs ?? ctx.settings.pendingWaitMs, pollMs: 100, delivery: { repo: r.repo, run: r.run_id, version: r.version } });
}
