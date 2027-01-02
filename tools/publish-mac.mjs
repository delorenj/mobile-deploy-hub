// Publish a desktop DMG using the same index lock and writer as mobile delivery.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compareSemver } from './ci/lib/latest.mjs';
import { withLock } from './ci/lib/lock.mjs';
import { validateMacPointer } from './ci/lib/mac-builds.mjs';
import { loadPolicy } from './ci/lib/policy.mjs';
import { createS3, readObject, renderIndex, writerCredentials } from './ci/lib/s3.mjs';
import { signedHeaders } from './ci/lib/sigv4.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export async function publishMac({ policy, slug, dmg, version, build, commit, min_macos = null, arch = null, s3, read, readBytes, publicBytes, lock = withLock, now = () => new Date() }) {
  const file = readFileSync(dmg);
  if (file.length < 512 || file.subarray(file.length - 512, file.length - 508).toString() !== 'koly') throw new Error('DMG lacks a koly trailer');
  const key = `${slug}/mac/${version}/${slug}-${version}-${build}.dmg`;
  const pointer = validateMacPointer(policy, slug, { name: policy.desktop?.[slug]?.name, slug, version, build, bytes: file.length, sha256: digest(file), url: `${policy.delivery.s3.public.replace(/\/$/, '')}/${key}`, commit, min_macos, arch, updated_at: now().toISOString() });
  await lock('s3-index', async () => {
    const raw = await read(`${slug}/mac/latest.json`);
    const old = raw ? validateMacPointer(policy, slug, JSON.parse(raw)) : null;
    const order = old ? compareSemver(version, old.version) : 1;
    if (old && (order < 0 || (order === 0 && build < old.build))) throw new Error('refusing to publish an older Mac build');
    if (old && order === 0 && build === old.build && old.sha256 !== pointer.sha256) throw new Error('immutable Mac build already exists with different bytes');
    const existing = await readBytes(key);
    if (existing && digest(existing) !== pointer.sha256) throw new Error('immutable Mac build already exists with different bytes');
    if (!existing) s3.put(dmg, key);
    const downloaded = await publicBytes(pointer.url);
    if (digest(downloaded) !== pointer.sha256) throw new Error('anonymous DMG readback SHA-256 mismatch');
    s3.putText(`${JSON.stringify(pointer, null, 2)}\n`, `${slug}/mac/latest.json`);
    await renderIndex({ s3, policy, read });
    for (const item of s3.list(`${slug}/`)) if (item.key.startsWith(`${slug}/mac/`) && item.key.endsWith('.dmg') && item.key !== key) s3.remove(item.key);
  }, { timeoutMs: 10 * 60_000 });
  return pointer;
}

export async function main(argv = process.argv.slice(2)) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!['--slug', '--dmg', '--version', '--build', '--commit', '--min-macos', '--arch'].includes(key) || !argv[i + 1] || args[key] !== undefined) throw new Error(`invalid argument ${key}`);
    args[key] = argv[i + 1];
  }
  for (const key of ['--slug', '--dmg', '--version', '--build', '--commit']) if (!args[key]) throw new Error(`missing ${key}`);
  if (!/^[1-9]\d*$/.test(args['--build'])) throw new Error('invalid build');
  const { policy } = loadPolicy();
  const credentials = await writerCredentials();
  const s3 = createS3({ policy, credentials });
  const read = key => readObject(policy, key, { credentials });
  const readBytes = async key => {
    const url = `${policy.delivery.s3.write}/${policy.delivery.s3.bucket}/${key}`;
    const response = await fetch(url, { headers: signedHeaders({ credentials, url, now: new Date() }), signal: AbortSignal.timeout(120_000) });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`existing DMG read failed: ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const publicBytes = async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000), headers: { 'Cache-Control': 'no-cache' } });
    if (!response.ok) throw new Error(`anonymous DMG read failed: ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  console.log('DMG signature and notarization are not checked by this publisher.');
  const result = await publishMac({ policy, slug: args['--slug'], dmg: args['--dmg'], version: args['--version'], build: Number(args['--build']), commit: args['--commit'], min_macos: args['--min-macos'] ?? null, arch: args['--arch'] ?? null, s3, read, readBytes, publicBytes });
  console.log(`Published and verified ${result.url} sha256=${result.sha256}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
