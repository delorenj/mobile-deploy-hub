// Reconcile private Release writes without replacing existing assets. Every write is followed by a read,
// including failures: a timeout or rejected response does not prove the remote write did not land.
import { spawnSync } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { sha256File } from './receipt.mjs';
import { jobStart, jobTimeoutMs } from './deadline.mjs';

const transient = text => /\bHTTP\s+5\d\d\b|\bETIMEDOUT\b/i.test(text);
const missing = text => /\bHTTP\s+404\b/i.test(text);
const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));
const READ_TIMEOUT = 60_000;
// Time kept back at the end of the job for the readback after a timed-out upload and for the receipts (MOBI-112).
export const RELEASE_RESERVE_MS = 4 * 60_000;
// Within the upload reserve, leave a separate minute for failure receipts and job cleanup.
export const RELEASE_RECEIPT_RESERVE_MS = 60_000;
// An upload gets 10 minutes plus the asset's size at 1 MB/s, at most 30 minutes (MOBI-112: a 297 MB APK never fit in 60 s).
export const uploadTimeout = bytes => Math.min(30 * 60_000, 10 * 60_000 + Math.ceil(bytes / 1_000_000 * 1_000));
// The end of this job as ms, or null outside a job with HUB_JOB_TIMEOUT_MINUTES (a person at a shell has no job clock).
const jobEndDefault = env => {
  const timeout = jobTimeoutMs(env ?? process.env);
  return timeout === null ? null : jobStart() + timeout;
};

// The 403 GitHub gives a job token that lacks a permission the request needs (here, workflows for a --target create).
const integrationRefused = text => /HTTP 403/.test(text) && /Resource not accessible by integration/i.test(text);

export async function reconcileRelease({ tag, repo, sha, title, notes, assets, env, cwd, dryRun = false, strictAssets = false, stopOnUnknownCreate = false, stopOnUnknownUpload = false, sleep = sleepDefault, now = Date.now, jobEnd = jobEndDefault(env), invoke = (args, { timeout }) => spawnSync('gh', args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 }) }) {
  // Each attempt also stops while the job can still read back and report: GitHub kills the job at its timeout with no reason.
  const attemptTimeout = wanted => {
    if (!Number.isFinite(jobEnd)) return wanted;
    const left = jobEnd - RELEASE_RESERVE_MS - now();
    if (left < READ_TIMEOUT) throw new Error(`HUB_RELEASE_UPLOAD_FAILED ${tag}: the job has ${Math.max(0, Math.round((jobEnd - now()) / 1000))} s left, too little to upload and read back (a rerun finishes it)`);
    return Math.min(wanted, left);
  };
  const expected = new Map();
  for (const file of assets) {
    const name = basename(file);
    if (expected.has(name)) throw new Error(`HUB_RELEASE_REFUSED ${tag}: duplicate local asset ${name}`);
    expected.set(name, { file, digest: `sha256:${await sha256File(file)}`, timeout: uploadTimeout((await stat(file)).size) });
  }
  const remaining = () => Number.isFinite(jobEnd) ? Math.floor(jobEnd - RELEASE_RECEIPT_RESERVE_MS - now()) : Infinity;
  const boundedTimeout = (wanted, failure) => {
    const left = remaining();
    if (left < 1) throw new Error(`${failure} ${tag}: Release deadline reached; time reserved for failure receipts`);
    return Math.min(wanted, left);
  };
  const wait = async (ms, failure) => {
    if (remaining() <= ms) throw new Error(`${failure} ${tag}: Release deadline reached; time reserved for failure receipts`);
    await sleep(ms);
  };
  const execute = (args, timeout = READ_TIMEOUT, failure = 'HUB_RELEASE_VIEW_FAILED') => {
    const result = invoke(args, { timeout: boundedTimeout(timeout, failure) });
    return { ok: !result.error && result.status === 0, text: `${result.stderr ?? ''}\n${result.stdout ?? ''}\n${result.error?.code ?? ''} ${result.error?.message ?? ''}`.trim(), stdout: result.stdout ?? '' };
  };
  const view = async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      // REST's release-asset representation includes digest; gh release view --json assets does not.
      const result = execute(['api', `repos/${repo}/releases/tags/${encodeURIComponent(tag)}`]);
      if (result.ok) {
        let parsed;
        try { parsed = JSON.parse(result.stdout); } catch { throw new Error(`HUB_RELEASE_REFUSED ${tag}: unreadable Release state`); }
        if (parsed.tag_name !== tag || !Array.isArray(parsed.assets)) throw new Error(`HUB_RELEASE_REFUSED ${tag}: invalid Release state`);
        return parsed;
      }
      if (missing(result.text)) return null;
      if (!transient(result.text) || attempt === 3) throw new Error(`HUB_RELEASE_VIEW_FAILED ${tag}: ${result.text}${attempt === 3 && transient(result.text) ? ' (retry exhausted)' : ''}`);
      await wait(500 * 2 ** attempt, 'HUB_RELEASE_VIEW_FAILED');
    }
  };
  const readApi = async endpoint => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = execute(['api', endpoint], READ_TIMEOUT, 'HUB_RELEASE_VERIFY_FAILED');
      if (result.ok) {
        try { return JSON.parse(result.stdout); } catch { throw new Error(`HUB_RELEASE_REFUSED ${tag}: unreadable GitHub state`); }
      }
      if (!transient(result.text) || attempt === 3) throw new Error(`HUB_RELEASE_VERIFY_FAILED ${tag}: ${result.text}${attempt === 3 && transient(result.text) ? ' (retry exhausted)' : ''}`);
      await wait(500 * 2 ** attempt, 'HUB_RELEASE_VERIFY_FAILED');
    }
  };
  const verifyTag = async () => {
    if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`HUB_RELEASE_REFUSED ${tag}: invalid planned commit`);
    let object = (await readApi(`repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`))?.object;
    for (let depth = 0; depth < 8; depth++) {
      if (!object || !/^[0-9a-f]{40}$/i.test(object.sha ?? '')) throw new Error(`HUB_RELEASE_REFUSED ${tag}: invalid tag object`);
      if (object.type === 'commit') {
        if (object.sha.toLowerCase() !== sha.toLowerCase()) throw new Error(`HUB_RELEASE_REFUSED ${tag}: tag commit differs from plan`);
        return;
      }
      if (object.type !== 'tag') throw new Error(`HUB_RELEASE_REFUSED ${tag}: tag is not a commit`);
      object = (await readApi(`repos/${repo}/git/tags/${object.sha}`))?.object;
    }
    throw new Error(`HUB_RELEASE_REFUSED ${tag}: annotated tag depth exceeded`);
  };
  const check = state => {
    if (state.draft !== false || state.prerelease !== false || typeof state.published_at !== 'string' || !state.published_at || state.name !== title || state.body !== notes) throw new Error(`HUB_RELEASE_REFUSED ${tag}: release publication state, title or notes differ from plan`);
    const seen = new Set();
    for (const asset of state.assets) {
      if (!asset || typeof asset.name !== 'string' || seen.has(asset.name)) throw new Error(`HUB_RELEASE_REFUSED ${tag}: invalid or duplicate asset`);
      seen.add(asset.name);
      const want = expected.get(asset.name);
      if (strictAssets && !want) throw new Error(`HUB_RELEASE_REFUSED ${tag}: unexpected asset ${asset.name}`);
      if (want && asset.digest !== want.digest) throw new Error(`HUB_RELEASE_ASSET_CONFLICT ${tag} ${asset.name}: remote digest ${asset.digest ?? '(missing)'} does not match ${want.digest}`);
    }
    return seen;
  };
  await verifyTag();
  let state = await view();
  const updated = state !== null;
  if (state) check(state);
  if (dryRun) {
    await verifyTag();
    return { updated, dryRun: true, missing: [...expected.keys()].filter(name => !state?.assets.some(asset => asset.name === name)) };
  }
  if (!state) {
    // --target binds the new Release to the planned commit atomically. GitHub refuses it to a job token with 403
    // "Resource not accessible by integration" once main has changed a workflow file since that commit (MOBI-115:
    // POST /releases accepts contents=write, or contents=write plus workflows=write; a job token never holds
    // workflows). Only then is the verified existing tag named alone.
    let target = true;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!target) await verifyTag();
      const result = execute(['release', 'create', tag, '--repo', repo, ...(target ? ['--target', sha] : []), '--title', title, '--notes', notes, '--verify-tag'], READ_TIMEOUT, 'HUB_RELEASE_CREATE_FAILED');
      state = await view();
      if (state) {
        // gh's --verify-tag is a separate read before its create, not a server-side precondition: a tag deleted in
        // between would be recreated at the default branch. Check again before a single asset rides it. The window
        // left (that read to this create) is not closed: the refusal below then names a Release that needs removing.
        if (stopOnUnknownCreate || !target) await verifyTag();
        break;
      }
      if (target && !result.ok && integrationRefused(result.text)) { target = false; attempt--; continue; }
      if (stopOnUnknownCreate && (result.ok || transient(result.text))) throw new Error(`HUB_RELEASE_CREATE_UNKNOWN ${tag}: create outcome is uncertain; inspect remote state before any retry`);
      if (result.ok || !transient(result.text) || attempt === 3) throw new Error(`HUB_RELEASE_CREATE_FAILED ${tag}: ${result.text || 'created Release not visible'}${attempt === 3 && transient(result.text) ? ' (retry exhausted)' : ''}`);
      await wait(500 * 2 ** attempt, 'HUB_RELEASE_CREATE_FAILED');
    }
  }
  for (const [name, item] of expected) {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (check(state).has(name)) break;
      if (stopOnUnknownCreate) await verifyTag();
      const result = execute(['release', 'upload', tag, item.file, '--repo', repo], attemptTimeout(item.timeout), 'HUB_RELEASE_UPLOAD_FAILED');
      state = await view();
      if (!state) throw new Error(`HUB_RELEASE_REFUSED ${tag}: Release disappeared`);
      if (check(state).has(name)) break;
      if (stopOnUnknownUpload && (result.ok || transient(result.text))) throw new Error(`HUB_RELEASE_UPLOAD_UNKNOWN ${tag} ${name}: upload outcome is uncertain; inspect remote state before any retry`);
      if (result.ok || !transient(result.text) || attempt === 3) throw new Error(`HUB_RELEASE_UPLOAD_FAILED ${tag} ${name}: ${result.text || 'uploaded asset not visible'}${attempt === 3 && transient(result.text) ? ' (retry exhausted)' : ''}`);
      await wait(500 * 2 ** attempt, 'HUB_RELEASE_UPLOAD_FAILED');
    }
  }
  check(state);
  await verifyTag();
  return { updated };
}
