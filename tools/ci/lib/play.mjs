// Play Console upload over the Google Play Developer HTTP API. The bearer token comes from the caller's
// keyless OIDC exchange (google-github-actions/auth); no service-account key exists anywhere.
//
// Safety rails: it refuses a versionCode at or below the Console maximum, it deletes its edit on any failure,
// and the release status defaults to `completed` on the internal track (testers get it at once) and to `draft` on every
// other track. Google refuses a non-draft release on an app that has never been published ("draft app"): when the
// status came from that default, the upload is retried once in the same edit as a draft and says so. An explicit
// status from a caller is never softened, and no other error is swallowed.
//
// Chain of custody: the hub hashes the exact bytes it uploads, and Play's own upload answer carries sha1/sha256 of
// what it stored. They must match or the lane fails (HUB_PLAY_BUNDLE_MISMATCH) and the edit is deleted — nothing is
// committed. The same digest pair goes into the receipt so the retention step and the readback can re-verify later.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { withLock } from './lock.mjs';

// MOBI-12 (owner, 2026-12-31): a Play deploy releases as a draft or to everyone on its track, never as a staged rollout.
export const deployPlayStatuses = Object.freeze(['draft', 'completed']);

const api = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
// Play's edit versionCodes are decimal int64 strings; ReleaseSummary artifacts are
// documented integers. Accept only canonical positive scalars, never JS coercion.
const editCode = value => typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) && Number.isSafeInteger(Number(value));
const artifactCode = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function publicationEvidence(track, code, observed, lifecycle) {
  const bad = () => ({ observed_status: null, lifecycle: null, availability: 'unknown' });
  if (!observed || observed.track !== track || !Array.isArray(observed.releases) || !lifecycle || !Array.isArray(lifecycle.releases) || lifecycle.releases.length >= 20) return bad();
  const validTrack = r => r && typeof r === 'object' && !Array.isArray(r) && ['draft', 'completed', 'inProgress', 'halted'].includes(r.status) && Array.isArray(r.versionCodes) && r.versionCodes.length > 0 && r.versionCodes.every(editCode) && new Set(r.versionCodes).size === r.versionCodes.length && (['inProgress', 'halted'].includes(r.status) ? typeof r.userFraction === 'number' && Number.isFinite(r.userFraction) && r.userFraction > 0 && r.userFraction < 1 : !Object.hasOwn(r, 'userFraction'));
  const states = ['RELEASE_LIFECYCLE_STATE_DRAFT', 'RELEASE_LIFECYCLE_STATE_NOT_SENT_FOR_REVIEW', 'RELEASE_LIFECYCLE_STATE_IN_REVIEW', 'RELEASE_LIFECYCLE_STATE_APPROVED_NOT_PUBLISHED', 'RELEASE_LIFECYCLE_STATE_NOT_APPROVED', 'RELEASE_LIFECYCLE_STATE_PUBLISHED'];
  const validSummary = r => r && typeof r === 'object' && !Array.isArray(r) && r.track === track && states.includes(r.releaseLifecycleState) && Array.isArray(r.activeArtifacts) && r.activeArtifacts.length > 0 && r.activeArtifacts.every(a => a && typeof a === 'object' && !Array.isArray(a) && artifactCode(a.versionCode)) && new Set(r.activeArtifacts.map(a => String(a.versionCode))).size === r.activeArtifacts.length;
  if (!observed.releases.every(validTrack) || !lifecycle.releases.every(validSummary)) return bad();
  const matches = observed.releases.filter(r => r.versionCodes.includes(String(code)));
  const summaries = lifecycle.releases.filter(r => r.activeArtifacts.some(a => String(a.versionCode) === String(code)));
  if (matches.length !== 1 || summaries.length !== 1 || observed.releases.length !== 1 || lifecycle.releases.length !== 1) return bad();
  const codes = matches[0].versionCodes;
  const artifacts = summaries[0].activeArtifacts.map(a => String(a.versionCode));
  if (codes.length !== artifacts.length || codes.some(c => !artifacts.includes(c))) return bad();
  const result = { observed_status: matches[0].status, lifecycle: summaries[0].releaseLifecycleState, availability: 'unknown' };
  if (result.observed_status === 'completed' && result.lifecycle === 'RELEASE_LIFECYCLE_STATE_PUBLISHED') result.availability = 'confirmed_published';
  return result;
}
const upload = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications';

// What the app's android.bundle hook may rely on (MOBI-18), the same for every app that ships a Play bundle:
//   HUB_PLAY_PACKAGE          the application id Play serves (policy store_package, else the device package)
//   HUB_PLAY_UPLOAD_SHA256    the Play upload certificate the bundle must be signed with (policy store_upload_sha256);
//                             absent for an app that uploads under its device package
//   HUB_PLAY_SIGNING_KEY_REF / _ALIAS_REF / _PASSWORD_REF
//                             the op:// references of the manifest's android.bundle_signing, when it declares them
// References, never values: the hub does not read the secret and the hook does its own `op read`. The hub sets exactly
// these names on the bundle hook and clears them everywhere else, so a stale one in the runner's environment never
// reaches a hook. After the hook the hub reads the bundle itself (lib/aab.mjs) and trusts none of it.
export const playHookVariables = Object.freeze(['HUB_PLAY_PACKAGE', 'HUB_PLAY_UPLOAD_SHA256', 'HUB_PLAY_SIGNING_KEY_REF', 'HUB_PLAY_SIGNING_ALIAS_REF', 'HUB_PLAY_SIGNING_PASSWORD_REF']);

export function playHookEnv(base, target, signing) {
  const env = { ...base };
  for (const name of playHookVariables) delete env[name];
  env.HUB_PLAY_PACKAGE = target.package;
  if (target.uploadSha256) env.HUB_PLAY_UPLOAD_SHA256 = target.uploadSha256;
  if (signing) Object.assign(env, { HUB_PLAY_SIGNING_KEY_REF: signing.key_ref, HUB_PLAY_SIGNING_ALIAS_REF: signing.alias_ref, HUB_PLAY_SIGNING_PASSWORD_REF: signing.password_ref });
  return env;
}

export function defaultPlayStatus(track) {
  return track === 'internal' ? 'completed' : 'draft';
}

// What a Play deploy will release, and who decided the status. An app whose policy requires tracks (play_required_tracks)
// always gets a completed release on every one of them, whichever allowed track was named; only the others follow the
// track's own default. The gate prints this, so an omitted status never reads as a draft and then publishes.
export function playReleaseOf({ track, requiredTracks = null, playStatus, playStatusExplicit = false }) {
  if (requiredTracks) return { tracks: [...requiredTracks], status: 'completed', by: 'policy play_required_tracks' };
  return { tracks: [track], status: playStatusExplicit ? playStatus : defaultPlayStatus(track), by: playStatusExplicit ? 'the caller' : 'the track default' };
}

// Google answered no: nothing it was asked to do happened. A timeout, a 429, a 5xx or a lost connection proves neither way.
const refusedByPlay = error => error?.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;

// Google's text (HTTP 400, also seen at the :commit step): "Only releases with status draft may be created on draft app."
export function isDraftAppRefusal(error) {
  return /only\s+releases\s+with\s+status\s+draft\s+may\s+be\s+created\s+on\s+draft\s+app/i.test(String(error?.message ?? error));
}

export function highestVersionCode(...listings) {
  return Math.max(0, ...listings.flatMap(listing => [...(listing?.bundles ?? []), ...(listing?.apks ?? [])].map(item => Number(item.versionCode)).filter(Number.isSafeInteger)));
}

// sha1/sha256/byte count of the exact buffer that goes on the wire. The receipt and Play's answer both speak these.
export function digestOf(bytes) {
  return { sha256: createHash('sha256').update(bytes).digest('hex'), sha1: createHash('sha1').update(bytes).digest('hex'), bytes: bytes.length };
}

// MOBI-79: Play already holds this run's versionCode or a higher one. The maximum is package-wide and
// cannot itself prove a newer release on the requested track. A blocked upload checks that track separately;
// absent reliable track evidence, this typed refusal and its recovery advice remain in force.
// `same_bundle` says the exact bytes exist under the planned code, not that the track releases them.
export const PLAY_REDEPLOY = 'mise run deploy --dry-run false --play true';

export function codeBlocked({ pkg, track, planned, max, bundles = [], digest }) {
  const relation = planned === max ? 'equal' : 'newer';
  // Whatever the maximum, Play may already hold this run's own bytes under its code (an earlier attempt uploaded them).
  const sameBundle = bundles.some(item => Number(item.versionCode) === planned && String(item.sha256 ?? '').toLowerCase() === digest.sha256);
  // The public reason keeps 300 characters, so the advice comes before the explanation.
  const head = `HUB_PLAY_CODE_BLOCKED ${pkg} versionCode ${planned} is not above the Console maximum ${max} (${relation})`;
  const message = sameBundle
    ? `${head}: nothing uploaded; Play already holds this run's exact bundle under ${planned} (an earlier attempt uploaded it), and this step does not check which track releases it: confirm the ${track} track in Play Console`
    : `${head}: nothing uploaded, version ${planned} stays spent; a rerun meets the same maximum, so deploy a new version to Play (${PLAY_REDEPLOY}) unless Play's build already carries this commit. ${relation === 'equal' ? 'Play holds a different bundle under the same code' : 'Another deploy of this app (or a manual upload) put a higher code on Play first'}; the edit is deleted`;
  const error = new Error(message);
  error.play = { state: 'blocked_by_existing_code', package: pkg, track, planned_code: planned, console_max: max, relation, same_bundle: sameBundle, uploaded: false };
  return error;
}

export function bundleFileName(slug, version, code) {
  return `${slug}-${version}-${code}.aab`;
}

// Empty or malformed responses are not proof that a version code is unspent. Google leaves an empty repeated field out of
// its JSON, and an app that ships only bundles has no APKs: an APK answer without `apks` is an empty list, while any other
// shape there is unreadable. The bundle list must be present, since a required-track app always has bundles on Play.
export function requiredListings(bundles, apks) {
  const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
  const valid = x => record(x) && (artifactCode(x.versionCode) || editCode(x.versionCode));
  const apkList = record(apks) && !Object.hasOwn(apks, 'apks') ? [] : apks?.apks;
  if (!Array.isArray(bundles?.bundles) || !Array.isArray(apkList) || !bundles.bundles.every(valid) || !apkList.every(valid)) throw new Error('HUB_PLAY_RECOVERY_REFUSED malformed Play artifact listing');
  const all = [...bundles.bundles, ...apkList];
  if (new Set(all.map(x => String(x.versionCode))).size !== all.length) throw new Error('HUB_PLAY_RECOVERY_REFUSED duplicate Play artifact code');
  return all;
}

// Confirmation is read-only and bounded even if a transport or response body ignores AbortSignal.
export const PLAY_PUBLICATION_WAIT_MS = 20 * 60_000;
const PLAY_PUBLICATION_REQUEST_MS = 60_000;
const publicationDelays = [0, 15, 30, 60, 120, 180, 180, 180, 180, 180, 60].map(seconds => seconds * 1000);
// Start the final poll 15 seconds before the bound, leaving a bounded window for reads and edit deletion.
const PLAY_PUBLICATION_FINAL_RESERVE_MS = 15_000;
async function boundedPublicationCall(call, method, url, options, ms) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      call(method, url, { ...options, signal: controller.signal }),
      new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('publication read timed out')); }, ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

// Read only outstanding tracks; keep the last evidence in the failure receipt.
async function waitPublication({ call, base, code, results, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now, deadline = null, requestMs = PLAY_PUBLICATION_REQUEST_MS, withReadEdit = fn => fn() }) {
  const end = Math.min(now() + PLAY_PUBLICATION_WAIT_MS, deadline ?? Infinity);
  let finalRead = false;
  for (let index = 0; ; index++) {
    if (index) {
      const remaining = end - now();
      if (remaining <= 0) break;
      const delay = publicationDelays[index] ?? Infinity;
      const finalDelay = remaining - PLAY_PUBLICATION_FINAL_RESERVE_MS;
      if (delay >= finalDelay) {
        if (finalRead || finalDelay <= 0) break;
        finalRead = true;
        await sleep(finalDelay);
      } else await sleep(delay);
    }
    if (now() >= end) break;
    for (const item of results.filter(r => r.availability !== 'confirmed_published')) {
      if (now() >= end) break;
      const read = (method, url, options = {}) => boundedPublicationCall(call, method, url, options, Math.max(1, Math.min(requestMs, end - now())));
      try {
        await withReadEdit(async () => {
          if (now() >= end) throw new Error('publication deadline reached');
          const edit = (await read('POST', `${base}/edits`, { body: '{}' }))?.id;
          if (typeof edit !== 'string' || !/^[A-Za-z0-9_-]+$/.test(edit)) throw new Error('invalid readback edit');
          try {
            const observed = await read('GET', `${base}/edits/${edit}/tracks/${item.track}`);
            if (now() >= end) throw new Error('publication deadline reached');
            const lifecycle = await read('GET', `${base}/tracks/${item.track}/releases`);
            if (now() >= end) throw new Error('publication deadline reached');
            Object.assign(item, publicationEvidence(item.track, code, observed, lifecycle));
            delete item.read_error;
          } finally { if (now() < end) try { await read('DELETE', `${base}/edits/${edit}`); } catch {} }
        }, end);
      } catch (error) {
        if (error.status && error.status !== 429 && error.status < 500) throw error;
        item.read_error = String(error.message).slice(0, 200);
      }
      if (item.observed_status === 'draft' || item.observed_status === 'halted' || item.lifecycle === 'RELEASE_LIFECYCLE_STATE_NOT_APPROVED') throw new Error(`HUB_PLAY_PUBLICATION_UNKNOWN ${item.track}: ${item.observed_status} / ${item.lifecycle}; publication stopped`);
    }
    if (now() < end && results.every(item => item.availability === 'confirmed_published')) return results;
  }
  throw new Error(`HUB_PLAY_PUBLICATION_UNKNOWN ${results.map(x => `${x.track}: ${x.observed_status ?? 'unknown'} / ${x.lifecycle ?? x.read_error ?? 'unknown'}`).join(', ')}; rerun with --failed to re-read Play and finish once Google publishes`);
}

export async function reconcileRequired({ pkg, tracks, code, sha256, token, fetchImpl = fetch, publication = {} }) {
  if (!token || !Number.isSafeInteger(code) || code <= 0 || !/^[0-9a-f]{64}$/.test(sha256) || !Array.isArray(tracks) || tracks.length !== 2 || new Set(tracks).size !== 2 || tracks.some(t => !['internal', 'alpha'].includes(t))) throw new Error('HUB_PLAY_RECOVERY_REFUSED invalid reconciliation identity');
  const base = `${api}/${pkg}`;
  const call = async (method, url, { body, signal } = {}) => {
    const response = await fetchImpl(url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body, signal: signal ?? AbortSignal.timeout(60_000) });
    if (!response.ok) { const error = new Error(`HUB_PLAY_RECOVERY_REFUSED Play read ${method}: ${response.status}`); error.status = response.status; throw error; }
    return response.status === 204 ? null : response.json();
  };
  try {
    const end = publication.deadline ?? Infinity;
    const now = publication.now ?? Date.now;
    const read = (method, url, options = {}) => {
      if (now() >= end) throw new Error('publication deadline reached');
      return boundedPublicationCall(call, method, url, options, Math.max(1, Math.min(publication.requestMs ?? PLAY_PUBLICATION_REQUEST_MS, end - now())));
    };
    const all = await (publication.withReadEdit ?? (fn => fn()))(async () => {
      const edit = (await read('POST', `${base}/edits`, { body: '{}' }))?.id;
      if (typeof edit !== 'string' || !/^[A-Za-z0-9_-]+$/.test(edit)) throw new Error('invalid readback edit');
      try { return requiredListings(await read('GET', `${base}/edits/${edit}/bundles`), await read('GET', `${base}/edits/${edit}/apks`)); }
      finally { if (now() < end) try { await read('DELETE', `${base}/edits/${edit}`); } catch {} }
    }, end);
    if (now() >= end) throw new Error('publication deadline reached');
    const matches = all.filter(b => Number(b.versionCode) === code);
    if (!matches.length && all.every(b => Number(b.versionCode) < code)) return null;
    const playSha256 = String(matches[0]?.sha256 ?? '').toLowerCase();
    if (matches.length !== 1 || playSha256 !== sha256) throw new Error('bundle identity unknown');
    const results = tracks.map(track => ({ track, versionCode: code, availability: 'unknown' }));
    try { return { tracks: await waitPublication({ call, base, code, results, ...publication }), play_sha256: playSha256 }; }
    catch (error) { error.play = { state: 'committed_unverified', tracks: results }; throw error; }
  } catch (error) {
    if (!String(error.message).includes('HUB_PLAY_')) error.message = `HUB_PLAY_RECOVERY_REFUSED ${error.message}`;
    throw error;
  }
}

// Confirm a just-committed upload after its edit lock has been released. The caller supplies per-read locking.
export async function confirmUploaded({ pkg, token, uploaded, fetchImpl = fetch, publication = {} }) {
  const call = async (method, url, { body, signal } = {}) => {
    const response = await fetchImpl(url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body, signal });
    if (!response.ok) { const error = new Error(`Play ${method} ${new URL(url).pathname}:${response.status} ${(await response.text()).slice(0, 600)}`); error.status = response.status; throw error; }
    return response.status === 204 ? null : response.json();
  };
  try {
    await waitPublication({ call, base: `${api}/${pkg}`, code: uploaded.versionCode, results: uploaded.tracks, ...publication });
    const { state, ...confirmed } = uploaded;
    return confirmed;
  } catch (error) {
    error.play = { state: 'committed_unverified', package: pkg, versionCode: uploaded.versionCode, tracks: uploaded.tracks, bundle: uploaded.bundle };
    throw error;
  }
}

export async function uploadBundle({ pkg, track = 'internal', requiredTracks = null, aab, token, expectedCode, expectedSha256, status, fetchImpl = fetch, log = console.log, publication = {}, beforeUpload = async () => {}, deferConfirmation = false }) {
  if (!token) throw new Error('PLAY_TOKEN is empty; the keyless auth step did not run or failed');
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg)) throw new Error(`"${pkg}" is not a package name`);
  const defaulted = status === undefined || status === '';
  if (requiredTracks && (!Array.isArray(requiredTracks) || requiredTracks.length !== 2 || new Set(requiredTracks).size !== 2 || requiredTracks.some(t => !['internal', 'alpha'].includes(t)) || (!defaulted && status !== 'completed') || !Number.isSafeInteger(expectedCode) || expectedCode <= 0)) throw new Error('HUB_PLAY_REQUIRED_REFUSED required tracks need internal and alpha, completed status and planned code');
  let released = defaulted ? defaultPlayStatus(track) : status;
  // How far Play got, for the failure receipt of every upload: a bundle Play took, a track it was assigned to and a commit are
  // three different facts, and none of them says a tester can install it.
  const progress = { state: 'not_submitted', package: pkg, track, versionCode: expectedCode, tracks: (requiredTracks ?? [track]).map(name => ({ track: name, versionCode: expectedCode, edit_assigned: false, availability: 'unknown' })) };
  const step = async (unknown, refused, fn) => {
    progress.state = unknown;
    try { return await fn(); } catch (error) { if (refusedByPlay(error)) progress.state = refused; throw error; }
  };
  // edit_assigned is null while Google has not answered: a lost response proves neither way.
  const assignTrack = async (item, status) => {
    item.requested_status = status;
    item.edit_assigned = null;
    try {
      await call('PUT', `${api}/${pkg}/edits/${edit}/tracks/${item.track}`, { body: JSON.stringify({ track: item.track, releases: [{ versionCodes: [String(item.versionCode)], status }] }) });
      item.edit_assigned = true;
    } catch (error) { if (refusedByPlay(error)) item.edit_assigned = false; throw error; }
  };
  const commit = () => step('commit_unknown', 'uploaded', () => call('POST', `${api}/${pkg}/edits/${edit}:commit`));
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const call = async (method, url, { body, contentType, signal } = {}) => {
    const response = await fetchImpl(url, { method, headers: contentType ? { ...headers, 'Content-Type': contentType } : headers, body, signal });
    if (!response.ok) { const error = new Error(`Play ${method} ${new URL(url).pathname}:${response.status} ${(await response.text()).slice(0, 600)}`); error.status = response.status; throw error; }
    return response.status === 204 ? null : response.json();
  };

  const bytes = await readFile(aab);
  const digest = digestOf(bytes);
  if (expectedSha256 && digest.sha256 !== expectedSha256) throw new Error('HUB_PLAY_BUNDLE_REFUSED changed after retained intent; no edit made');
  const edit = (await call('POST', `${api}/${pkg}/edits`, { body: '{}' })).id;
  progress.edit = edit;
  log(`PLAY_EDIT ${edit}`);
  try {
    const bundles = await call('GET', `${api}/${pkg}/edits/${edit}/bundles`);
    const apks = await call('GET', `${api}/${pkg}/edits/${edit}/apks`);
    if (requiredTracks) requiredListings(bundles, apks);
    const max = highestVersionCode(bundles, apks);
    if (expectedCode !== undefined && expectedCode <= max) {
      const blocked = codeBlocked({ pkg, track, planned: expectedCode, max, bundles: bundles?.bundles ?? [], digest });
      if (requiredTracks) throw blocked;
      // The package-wide maximum is not evidence of this track. Accept only a known active
      // release whose higher code is also present in the bundle listing; draft, halted and
      // partial rollouts are not proof of complete delivery. A failed or malformed read preserves the refusal.
      let evidence = null;
      try {
        const observed = await call('GET', `${api}/${pkg}/edits/${edit}/tracks/${encodeURIComponent(track)}`, { signal: AbortSignal.timeout(60_000) });
        const validCode = value => (typeof value === 'string' || typeof value === 'number') && /^(?:[1-9]\d{0,9})$/.test(String(value)) && Number.isSafeInteger(Number(value));
        const validRelease = release => release && typeof release === 'object' && !Array.isArray(release)
          && ['draft', 'inProgress', 'halted', 'completed'].includes(release.status)
          && Array.isArray(release.versionCodes) && release.versionCodes.length > 0 && release.versionCodes.every(validCode)
          && (['inProgress', 'halted'].includes(release.status)
            ? typeof release.userFraction === 'number' && Number.isFinite(release.userFraction) && release.userFraction > 0 && release.userFraction < 1
            : !Object.hasOwn(release, 'userFraction'));
        if (observed?.track === track && Array.isArray(observed.releases) && observed.releases.every(validRelease)
          && Array.isArray(bundles?.bundles) && bundles.bundles.every(bundle => bundle && typeof bundle === 'object' && !Array.isArray(bundle) && validCode(bundle.versionCode))) {
          const candidates = [];
          for (const release of observed.releases) {
            if (release.status !== 'completed') continue;
            for (const value of release.versionCodes) {
              const code = Number(value);
              if (code > expectedCode && bundles.bundles.some(bundle => validCode(bundle?.versionCode) && Number(bundle.versionCode) === code)) candidates.push({ code, status: release.status });
            }
          }
          candidates.sort((a, b) => b.code - a.code);
          evidence = candidates[0] ?? null;
        }
      } catch { /* A track read is advisory evidence; retain the original typed refusal. */ }
      if (!evidence) throw blocked;
      await call('DELETE', `${api}/${pkg}/edits/${edit}`);
      log(`HUB_PLAY_SUPERSEDED ${pkg} track=${track} planned=${expectedCode} newer=${evidence.code} status=${evidence.status}: nothing uploaded`);
      return { state: 'superseded', uploaded: false, package: pkg, track, planned_code: expectedCode, superseding_code: evidence.code, evidence: { source: 'play-edit-track-and-bundles', release_status: evidence.status }, edit };
    }
    if (requiredTracks) await beforeUpload();
    const uploaded = await step('upload_unknown', 'not_submitted', () => call('POST', `${upload}/${pkg}/edits/${edit}/bundles?uploadType=media`, { body: bytes, contentType: 'application/octet-stream' }));
    const code = Number(uploaded.versionCode);
    if (!Number.isSafeInteger(code) || code <= max) throw new Error(`uploaded versionCode ${uploaded.versionCode} is not above the Console maximum ${max}`);
    if (expectedCode !== undefined && code !== expectedCode) throw new Error(`the bundle carries versionCode ${code} but the presets say ${expectedCode}`);
    // Play's answer carries sha1/sha256 of what it stored (same hex form sha256sum prints). A mismatch means the bytes
    // Play received are not the bytes the hub hashed and retains, so the lane fails here — before any track/commit.
    const playSha256 = String(uploaded.sha256 ?? '').toLowerCase();
    const playSha1 = String(uploaded.sha1 ?? '').toLowerCase();
    progress.bundle = { sha256: digest.sha256, sha1: digest.sha1, bytes: digest.bytes, play_sha256: playSha256 || null };
    if (playSha256 !== digest.sha256 || (playSha1 && playSha1 !== digest.sha1)) {
      throw new Error(`HUB_PLAY_BUNDLE_MISMATCH ${pkg} versionCode=${code}: the hub hashed sha256=${digest.sha256} sha1=${digest.sha1} of the exact ${digest.bytes}-byte AAB it sent, but Play stored sha256=${playSha256 || '(absent)'} sha1=${playSha1 || '(absent)'}; the edit is deleted and nothing was committed`);
    }
    log(`HUB_PLAY_BUNDLE_VERIFIED ${pkg} versionCode=${code} sha256=${digest.sha256} play_sha256=${playSha256} bytes=${digest.bytes}`);
    log(`PLAY_UPLOADED versionCode=${code}`);
    progress.state = 'uploaded';
    progress.versionCode = code;
    for (const item of progress.tracks) item.versionCode = code;
    if (requiredTracks) {
      for (const item of progress.tracks) await assignTrack(item, 'completed');
      await commit();
      progress.state = 'committed_unverified';
      if (deferConfirmation) return { state: 'committed_unverified', edit, versionCode: code, track, status: 'completed', tracks: progress.tracks, bundle: { ...progress.bundle, play_sha1: playSha1 || null } };
      await waitPublication({ call, base: `${api}/${pkg}`, code, results: progress.tracks, ...publication });
      progress.state = 'confirmed_published';
      return { edit, versionCode: code, track, status: 'completed', tracks: progress.tracks, bundle: { ...progress.bundle, play_sha1: playSha1 || null } };
    }
    const assign = state => assignTrack(progress.tracks[0], state);
    try {
      await assign(released);
      await commit();
    } catch (error) {
      if (!defaulted || released !== 'completed' || !isDraftAppRefusal(error)) throw error;
      released = 'draft';
      log(`PLAY_DRAFT_APP ${pkg} track=${track} versionCode=${code} Google refuses a completed release on a draft app; released as draft, roll out in Play Console`);
      await assign(released);
      await commit();
    }
    log(`PLAY_COMMITTED ${pkg} track=${track} status=${released} versionCode=${code}`);
    return { edit, versionCode: code, track, status: released, bundle: { sha256: digest.sha256, sha1: digest.sha1, bytes: digest.bytes, play_sha256: playSha256, play_sha1: playSha1 || null } };
  } catch (error) {
    // A single-track code block (blocked_by_existing_code) already says nothing was uploaded.
    if (!error.play) error.play = progress;
    else if (requiredTracks) error.play = { ...error.play, transaction: progress };
    // A committed edit is no longer open. Do not let a redundant cleanup hang after confirmation expires.
    if (progress.state !== 'committed_unverified') try { await call('DELETE', `${api}/${pkg}/edits/${edit}`); progress.edit_deleted = true; log(`PLAY_EDIT_DELETED ${edit}`); } catch { /* the edit expires on its own */ }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------- one open edit per publisher

// Google: "Each user may have only a single edit open at a time. If you create a new edit, any existing edit you may have
// open is invalidated." Every app has its own publisher, so two hub steps of one app that open edits at once (the access
// probe of one run during the upload of another, a readback or a listing sync) would kill each other's edit; an upload
// killed that way fails after its version was spent. Every step that opens a Play edit therefore holds this host lock,
// one per Play package, in the hub's one lock dir (the Linux runners share big-chungus).
export const playEditLock = pkg => `play-edit-${String(pkg).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

export function withPlayEdit(pkg, fn, { env = process.env, log = console.log, timeoutMs = 15 * 60_000, lock = withLock } = {}) {
  return lock(playEditLock(pkg), fn, { env, log, timeoutMs, timeoutReason: 'play-edit' });
}

// ---------------------------------------------------------------------------------------------------- pre-spend access probe

// MOBI-70(b): the plan of every --play run (dry or real) proves, before the bump commit, that the publisher can open an
// edit on the Play app and reads Play's highest versionCode, so a publisher that was never invited in Play Console (403)
// or an app Play does not hold (404) refuses before a version is spent, not at the upload after it. Holocene Auto spent
// six versions without reaching Play because a dry run never contacted Play (2026-12-09).
const probeRefuse = detail => new Error(`HUB_PLAY_ACCESS_REFUSED ${detail}`);
// MOBI-76: an answer a rerun would get again (no token, no such package, 401/403/404) is marked `refused`, so plan gives up
// the run's place in line; a network error, a 5xx or a 429 is a failure that keeps it.
const probeDenied = detail => Object.assign(probeRefuse(detail), { refused: 'play-access' });

// Every request the probe may make, decided from method + path before any fetch: open an edit, list its bundles and
// APKs, delete it. A commit, a track write, an upload or another host is refused by construction.
export function probeRequest(method, url, pkg) {
  let parsed;
  try { parsed = new URL(url); } catch { throw probeRefuse(`request ${url}`); }
  if (parsed.origin !== 'https://androidpublisher.googleapis.com') throw probeRefuse(`request ${method} ${parsed.origin} is not the Play API host`);
  const m = method.toUpperCase();
  const edits = `/androidpublisher/v3/applications/${pkg}/edits`;
  if (parsed.search === '') {
    if (m === 'POST' && parsed.pathname === edits) return parsed.toString();
    const tail = parsed.pathname.startsWith(`${edits}/`) ? parsed.pathname.slice(`${edits}/`.length) : null;
    if (tail && m === 'GET' && /^[^/:]+\/(bundles|apks)$/.test(tail)) return parsed.toString();
    if (tail && m === 'DELETE' && /^[^/:]+$/.test(tail)) return parsed.toString();
  }
  throw probeRefuse(`request ${method} ${parsed.pathname}${parsed.search}: the access probe opens an edit only to list its bundles and APKs and delete it again`);
}

// What a refused Play answer means for the operator, by status. The account named is the caller's play_sa.
export function accessAdvice(status, { pkg, account }) {
  if (status === 401 || status === 403) return `the publisher ${account || '(play_sa)'} has no access to ${pkg} in Play Console. Invite it once: Play Console > Users and permissions > Invite new users > ${account || 'the play_sa address'}, app ${pkg}, with Release to testing tracks (and View app information)`;
  if (status === 404) return `Play holds no app ${pkg} for this publisher. Create the app in Play Console (or fix the policy's store_package), then invite the publisher`;
  return `Play answered ${status}; the Play API or the publisher is not usable right now`;
}

// Opens an edit, reads the highest versionCode Play holds (bundles and APKs, as the upload does), deletes the edit
// whatever happens. Never commits. Returns { edit, max, edit_deleted }.
export const PROBE_REQUEST_MS = 60_000;

export async function probeAccess({ pkg, token, account = '', fetchImpl = fetch, log = console.log, requestMs = PROBE_REQUEST_MS, requiredTracks = null }) {
  if (!token) throw probeDenied(`${pkg}: PLAY_TOKEN is empty; the keyless auth step before plan did not run or failed. Nothing was bumped`);
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg)) throw probeDenied(`"${pkg}" is not a package name`);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const call = async (method, url, { body } = {}) => {
    const allowed = probeRequest(method, url, pkg);
    const unreachable = error => probeRefuse(`${pkg}: ${method} ${new URL(allowed).pathname} did not reach Play (${String(error?.message ?? error).slice(0, 200)}). Nothing was bumped`);
    // MOBI-70(b) review: the probe holds play-edit-<package>, which the upload of another run (its version already spent)
    // waits for. Every request, its body included, ends within requestMs, so a hung Play answer cannot hold the lock past
    // about four requests' worth; a timeout is a failure that keeps the run's place, never a refusal.
    const signal = AbortSignal.timeout(requestMs);
    let response;
    try { response = await fetchImpl(allowed, { method, headers, body, signal }); }
    catch (error) { throw unreachable(error); }
    if (!response.ok) {
      // A body that stalls past the deadline is a timeout, never a refusal, whatever status came first (MOBI-70(b) re-review).
      let text = '';
      try { text = String(await response.text()); } catch (error) { if (signal.aborted) throw unreachable(error); }
      text = text.slice(0, 300).replace(/\s+/g, ' ');
      const error = probeRefuse(`${pkg} ${response.status}: ${accessAdvice(response.status, { pkg, account })}. Nothing was bumped. (Play ${method} ${new URL(allowed).pathname}: ${text})`);
      error.status = response.status;
      if ([401, 403, 404].includes(response.status)) error.refused = 'play-access';
      throw error;
    }
    if (response.status === 204) return null;
    try { return await response.json(); } catch (error) { throw unreachable(error); }
  };
  const edit = (await call('POST', `${api}/${pkg}/edits`, { body: '{}' })).id;
  let max = null;
  let editDeleted = false;
  try {
    const bundles = await call('GET', `${api}/${pkg}/edits/${edit}/bundles`), apks = await call('GET', `${api}/${pkg}/edits/${edit}/apks`);
    // MOBI-131: the upload of a required-track app refuses a listing it cannot read in full. Meet that here, in a dry run too,
    // before a version is spent.
    if (requiredTracks) {
      try { requiredListings(bundles, apks); }
      catch (error) { throw probeRefuse(`${pkg}: ${error.message}; the upload would refuse it too. Nothing was bumped`); }
    }
    max = highestVersionCode(bundles, apks);
  } finally {
    try { await call('DELETE', `${api}/${pkg}/edits/${edit}`); editDeleted = true; }
    catch (error) { if (max !== null) throw probeRefuse(`${pkg}: the probe's edit ${edit} was read but could not be deleted (${String(error?.message ?? error).replace(/^HUB_PLAY_ACCESS_REFUSED /, '').slice(0, 300)}); it was never committed and expires on its own. Nothing was bumped`); }
  }
  log(`HUB_PLAY_ACCESS_OK ${pkg} account=${account || '-'} console_max_version_code=${max} edit=${edit} deleted, never committed`);
  return { edit, max, edit_deleted: editDeleted };
}

// ---------------------------------------------------------------------------------------------------- read-only readback

const readbackRefuse = detail => new Error(`HUB_PLAY_READBACK_REFUSED ${detail}`);

// Every request the readback may make, decided from method + path before any fetch. Anything else — a commit, a track
// write, an upload, a different host — is refused by construction, so a future edit of this file cannot quietly widen it.
export function readOnlyRequest(method, url, pkg) {
  let parsed;
  try { parsed = new URL(url); } catch { throw readbackRefuse(url); }
  if (parsed.origin !== 'https://androidpublisher.googleapis.com') throw readbackRefuse(`${method} ${parsed.origin} is not the Play API host`);
  const m = method.toUpperCase();
  const base = '/androidpublisher/v3/applications';
  const edits = `${base}/${pkg}/edits`;
  if (m === 'POST' && parsed.pathname === edits && parsed.search === '') return parsed.toString();
  const tail = parsed.pathname.startsWith(`${edits}/`) ? parsed.pathname.slice(`${edits}/`.length) : null;
  if (tail && parsed.search === '') {
    // Exactly the two read verbs on an edit id: its bundles listing and its deletion.
    if (m === 'GET' && /^[^/]+\/bundles$/.test(tail)) return parsed.toString();
    if (m === 'DELETE' && /^[^/]+$/.test(tail)) return parsed.toString();
    throw readbackRefuse(`${method} ${parsed.pathname}: the readback opens an edit only to list its bundles and delete it again`);
  }
  const generated = `${base}/${pkg}/generatedApks`;
  const code = parsed.pathname.startsWith(`${generated}/`) && /^\d+$/.test(parsed.pathname.slice(`${generated}/`.length)) ? parsed.pathname.slice(`${generated}/`.length) : null;
  if (m === 'GET' && code && parsed.search === '') return parsed.toString();
  const download = parsed.pathname.startsWith(`${generated}/`) ? new RegExp(`^(\\d+)/downloads/([^/]+):download$`).exec(parsed.pathname.slice(`${generated}/`.length)) : null;
  if (m === 'GET' && download && parsed.search === '?alt=media') return `${api}/${pkg}/generatedApks/${download[1]}/downloads/${download[2]}:download?alt=media`;
  throw readbackRefuse(`${method} ${parsed.pathname}${parsed.search}`);
}

// The one Google-generated APK a phone would get for this versionCode (deviceTargeting.universalApk per the API docs).
export function universalApkOf(listing) {
  for (const entry of listing?.generatedApks ?? []) {
    const apk = entry?.generatedUniversalApk;
    if (apk?.downloadId) return apk;
  }
  return null;
}

// Read-only proof of what Play serves for one versionCode: open an edit, read the bundle listing (never commit),
// delete the edit again whatever happens, then list + download the Google-generated universal APK (no edit needed).
// apkPath is where the downloaded APK is written. Returns the facts; the caller writes the receipt.
export async function readBack({ pkg, versionCode, token, apkPath, fetchImpl = fetch, log = console.log }) {
  if (!token) throw new Error('PLAY_TOKEN is empty; the keyless auth step did not run or failed');
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg)) throw new Error(`"${pkg}" is not a package name`);
  if (!/^[1-9]\d{0,9}$/.test(String(versionCode))) throw new Error(`"${versionCode}" is not a versionCode`);
  const code = Number(versionCode);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const call = async (method, url, { body } = {}) => {
    const allowed = readOnlyRequest(method, url, pkg);
    const response = await fetchImpl(allowed, { method, headers, body });
    if (!response.ok) throw new Error(`Play ${method} ${new URL(allowed).pathname}:${response.status} ${(await response.text()).slice(0, 600)}`);
    if (response.status === 204) return null;
    if (String(response.headers?.get?.('content-type') ?? '').includes('application/json')) return response.json();
    return Buffer.from(await response.arrayBuffer());
  };

  let result = null;
  const edit = (await call('POST', `${api}/${pkg}/edits`, { body: '{}' })).id;
  log(`HUB_PLAY_READBACK_EDIT ${edit}: opened read-only (bundles listing only; it is deleted again, never committed)`);
  let editDeleted = false;
  try {
    const listing = await call('GET', `${api}/${pkg}/edits/${edit}/bundles`);
    const bundle = (listing?.bundles ?? []).find(item => Number(item.versionCode) === code);
    if (!bundle) throw new Error(`HUB_PLAY_READBACK_ABSENT ${pkg} versionCode=${code}: Play holds no bundle with that versionCode (known: ${(listing?.bundles ?? []).map(item => item.versionCode).join(', ') || 'none'})`);
    result = { bundle: { versionCode: code, sha256: String(bundle.sha256 ?? '').toLowerCase() || null, sha1: String(bundle.sha1 ?? '').toLowerCase() || null } };
  } finally {
    try { await call('DELETE', `${api}/${pkg}/edits/${edit}`); editDeleted = true; log(`HUB_PLAY_READBACK_EDIT_DELETED ${edit}: nothing was committed`); }
    catch (error) { log(`HUB_PLAY_READBACK_EDIT_DELETED ${edit}: DELETE failed (${String(error?.message ?? error).slice(0, 200)}); the edit expires on its own and was never committed`); }
  }
  const generated = await call('GET', `${api}/${pkg}/generatedApks/${code}`);
  const universal = universalApkOf(generated);
  if (!universal) throw new Error(`HUB_PLAY_READBACK_PENDING ${pkg} versionCode=${code}: Google has not generated the universal APK yet; re-run the readback in a few minutes`);
  const bytes = await call('GET', `${api}/${pkg}/generatedApks/${code}/downloads/${universal.downloadId}:download?alt=media`);
  if (!Buffer.isBuffer(bytes)) throw new Error(`the universal APK download for ${pkg} ${code} did not return bytes`);
  await mkdir(dirname(apkPath), { recursive: true });
  await writeFile(apkPath, bytes);
  const digest = digestOf(bytes);
  return {
    ...result,
    edit,
    edit_deleted: editDeleted,
    apk: {
      download_id: universal.downloadId,
      bytes: digest.bytes,
      sha256: digest.sha256,
      sha1: digest.sha1,
      certificate_sha256: String(universal.certificateSha256Hash ?? '').toLowerCase() || null,
      path: apkPath,
    },
  };
}
