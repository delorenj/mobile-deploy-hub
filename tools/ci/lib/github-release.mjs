// Reconcile private Release writes without replacing existing assets. Every write is followed by a read,
// including failures: a timeout or rejected response does not prove the remote write did not land.
import { spawnSync } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { sha256File } from './receipt.mjs';

const transient = text => /\bHTTP\s+5\d\d\b|\bETIMEDOUT\b/i.test(text);
const missing = text => /\bHTTP\s+404\b/i.test(text);
const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));
const READ_TIMEOUT = 60_000;
// Cap each attempt below the Android job's 45-minute limit; earlier steps and retries also consume that budget.
const uploadTimeout = bytes => Math.min(30 * 60_000, 10 * 60_000 + Math.ceil(bytes / 1_000_000 * 1_000));

export async function reconcileRelease({ tag, repo, sha, title, notes, assets, env, cwd, sleep = sleepDefault, invoke = (args, { timeout }) => spawnSync('gh', args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 }) }) {
  const expected = new Map();
  for (const file of assets) {
    const name = basename(file);
    if (expected.has(name)) throw new Error(`HUB_RELEASE_REFUSED ${tag}: duplicate local asset ${name}`);
    expected.set(name, { file, digest: `sha256:${await sha256File(file)}`, timeout: uploadTimeout((await stat(file)).size) });
  }
  const execute = (args, timeout = READ_TIMEOUT) => {
    const result = invoke(args, { timeout });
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
      await sleep(500 * 2 ** attempt);
    }
  };
  const readApi = async endpoint => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = execute(['api', endpoint]);
      if (result.ok) {
        try { return JSON.parse(result.stdout); } catch { throw new Error(`HUB_RELEASE_REFUSED ${tag}: unreadable GitHub state`); }
      }
      if (!transient(result.text) || attempt === 3) throw new Error(`HUB_RELEASE_VERIFY_FAILED ${tag}: ${result.text}${attempt === 3 && transient(result.text) ? ' (retry exhausted)' : ''}`);
      await sleep(500 * 2 ** attempt);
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
      if (want && asset.digest !== want.digest) throw new Error(`HUB_RELEASE_ASSET_CONFLICT ${tag} ${asset.name}: remote digest ${asset.digest ?? '(missing)'} does not match ${want.digest}`);
    }
    return seen;
  };
  await verifyTag();
  let state = await view();
  const updated = state !== null;
  if (state) check(state);
  if (!state) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = execute(['release', 'create', tag, '--repo', repo, '--target', sha, '--title', title, '--notes', notes, '--verify-tag']);
      state = await view();
      if (state) break;
      if (result.ok || !transient(result.text) || attempt === 3) throw new Error(`HUB_RELEASE_CREATE_FAILED ${tag}: ${result.text || 'created Release not visible'}${attempt === 3 && transient(result.text) ? ' (retry exhausted)' : ''}`);
      await sleep(500 * 2 ** attempt);
    }
  }
  for (const [name, item] of expected) {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (check(state).has(name)) break;
      const result = execute(['release', 'upload', tag, item.file, '--repo', repo], item.timeout);
      state = await view();
      if (!state) throw new Error(`HUB_RELEASE_REFUSED ${tag}: Release disappeared`);
      if (check(state).has(name)) break;
      if (result.ok || !transient(result.text) || attempt === 3) throw new Error(`HUB_RELEASE_UPLOAD_FAILED ${tag} ${name}: ${result.text || 'uploaded asset not visible'}${attempt === 3 && transient(result.text) ? ' (retry exhausted)' : ''}`);
      await sleep(500 * 2 ** attempt);
    }
  }
  check(state);
  await verifyTag();
  return { updated };
}
