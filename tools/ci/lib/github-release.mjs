// Reconcile private Release writes without replacing existing assets. A failed write may have reached GitHub;
// always read the remote state before deciding whether it is safe to issue that write again.
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import { sha256File } from './receipt.mjs';

const transient = text => /(?:HTTP\s*|\b)(?:500|501|502|503|504|505|506|507|508|510|511)\b/i.test(text);
const missing = text => /(?:HTTP\s*404\b|\b404\s+Not Found\b|release not found)/i.test(text);
const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function reconcileRelease({ tag, repo, sha, title, notes, assets, env, cwd, sleep = sleepDefault, invoke = args => spawnSync('gh', args, { cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }) }) {
  const expected = new Map();
  for (const file of assets) expected.set(basename(file), { file, digest: `sha256:${await sha256File(file)}` });
  const execute = args => {
    const result = invoke(args);
    return { ok: !result.error && result.status === 0, text: `${result.stderr ?? ''}\n${result.stdout ?? ''}\n${result.error?.message ?? ''}`.trim(), stdout: result.stdout ?? '' };
  };
  const view = async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = execute(['release', 'view', tag, '--repo', repo, '--json', 'tagName,assets']);
      if (result.ok) {
        let parsed;
        try { parsed = JSON.parse(result.stdout); } catch { throw new Error(`HUB_RELEASE_REFUSED ${tag}: unreadable Release state`); }
        if (parsed.tagName !== tag || !Array.isArray(parsed.assets)) throw new Error(`HUB_RELEASE_REFUSED ${tag}: invalid Release state`);
        return parsed;
      }
      if (missing(result.text)) return null;
      if (!transient(result.text) || attempt === 3) throw new Error(`HUB_RELEASE_VIEW_FAILED ${tag}: ${result.text}`);
      await sleep(500 * 2 ** attempt);
    }
  };
  const check = state => {
    const seen = new Set();
    for (const asset of state.assets) {
      if (!asset || typeof asset.name !== 'string' || seen.has(asset.name)) throw new Error(`HUB_RELEASE_REFUSED ${tag}: invalid or duplicate asset`);
      seen.add(asset.name);
      const want = expected.get(asset.name);
      if (want && asset.digest !== want.digest) throw new Error(`HUB_RELEASE_ASSET_CONFLICT ${tag} ${asset.name}: remote digest ${asset.digest ?? '(missing)'} does not match ${want.digest}`);
    }
    return seen;
  };
  let state = await view();
  const updated = state !== null;
  if (!state) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = execute(['release', 'create', tag, '--repo', repo, '--target', sha, '--title', title, '--notes', notes, '--verify-tag']);
      if (!result.ok && !transient(result.text)) throw new Error(`HUB_RELEASE_CREATE_FAILED ${tag}: ${result.text}`);
      state = await view();
      if (state) break;
      if (result.ok || attempt === 3) throw new Error(`HUB_RELEASE_CREATE_FAILED ${tag}: ${result.text || 'created Release not visible'}`);
      await sleep(500 * 2 ** attempt);
    }
  }
  for (const [name, item] of expected) {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (check(state).has(name)) break;
      const result = execute(['release', 'upload', tag, item.file, '--repo', repo]);
      if (!result.ok && !transient(result.text)) throw new Error(`HUB_RELEASE_UPLOAD_FAILED ${tag} ${name}: ${result.text}`);
      state = await view();
      if (!state) throw new Error(`HUB_RELEASE_REFUSED ${tag}: Release disappeared`);
      if (check(state).has(name)) break;
      if (result.ok || attempt === 3) throw new Error(`HUB_RELEASE_UPLOAD_FAILED ${tag} ${name}: ${result.text || 'uploaded asset not visible'}`);
      await sleep(500 * 2 ** attempt);
    }
  }
  return { updated };
}
