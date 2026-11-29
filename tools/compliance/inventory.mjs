import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const policyPath = new URL('../ci/policy.json', import.meta.url);
export const targetsPath = new URL('./targets.json', import.meta.url);
const prune = new Set(['.git', '.godot', 'node_modules', 'Pods', 'Carthage', 'vendor', 'DerivedData', '.build', 'build', 'dist', '.dart_tool', '.pub-cache', 'test', 'tests', '__tests__', 'androidTest', 'integration_test', '.venv', 'venv', 'site-packages', '.worktrees']);
const supported = /\.(swift|m|h|kt|java|xml|plist|gradle|kts|json|js|jsx|ts|tsx|dart|xcconfig|yaml|yml|pbxproj|entitlements|html|xcprivacy|cs|rs|csproj|xaml|toml)$/;
const native = /\.(swift|m|h|kt|java|cs|rs)$/;
const omitted = /\.(mm|cc|cpp|c|hpp|gd)$/;
const safePath = p => p.split('/').every(s => /^[a-zA-Z0-9_@.+ -]+$/.test(s) && s !== '..' && !/(secret|credential|keystore|private.?key|google-services|GoogleService-Info)/i.test(s));

// Fixed relative roots, not app hooks or build commands. New policy members are visible even before mapping.
export function declarations(policy = JSON.parse(readFileSync(policyPath)), targets = JSON.parse(readFileSync(targetsPath))) {
  return Object.entries(policy.apps).flatMap(([repo, app]) => app.lanes.map(platform => ({ repo, platform, source: targets[repo]?.source ?? null, roots: targets[repo]?.[platform] ?? [], framework: targets[repo]?.framework ?? 'unmapped' })));
}

export function readRegular(path, limit = 2 * 1024 * 1024) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || !(st.mode & 0o444) || st.size > limit) throw new Error('unreadable_or_oversized');
    const buf = Buffer.alloc(st.size + 1);
    let offset = 0, n;
    while ((n = readSync(fd, buf, offset, buf.length - offset, null)) > 0) offset += n;
    if (offset !== st.size) throw new Error('source_changed');
    return buf.subarray(0, offset);
  } finally { closeSync(fd); }
}

// Materialize only scanner source types, never a whole checkout, symlink, artifact, credential or hook.
export function snapshot(root, destination = null) {
  const result = { files: [], gaps: [], markers: [], native_files: 0, digest: null };
  let total = 0, visited = 0;
  const gap = reason => { if (!result.gaps.includes(reason)) result.gaps.push(reason); };
  function walk(dir, rel = '', depth = 0) {
    if (++visited > 20000 || depth > 24) { gap('inventory_limit'); return; }
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en')); }
    catch { gap('unreadable_input'); return; }
    for (const ent of entries) {
      const p = rel ? `${rel}/${ent.name}` : ent.name;
      if (!safePath(p)) { gap('excluded_path'); continue; }
      if (ent.isSymbolicLink()) { gap('symlink_not_followed'); continue; }
      if (ent.isDirectory()) {
        if (prune.has(ent.name) || ent.name.endsWith('Tests')) { gap('pruned_directory'); continue; }
        walk(join(dir, ent.name), p, depth + 1); continue;
      }
      if (!ent.isFile() || (!supported.test(p) && !omitted.test(p))) continue;
      if (++visited > 20000) { gap('inventory_limit'); break; }
      if (omitted.test(p)) { gap('unsupported_source_type'); continue; }
      try {
        const bytes = readRegular(join(dir, ent.name));
        total += bytes.length;
        if (total > 32 * 1024 * 1024 || result.files.length >= 4000) { gap('snapshot_limit'); break; }
        result.files.push({ path: p, sha256: sha256(bytes), bytes: bytes.length });
        if (native.test(p)) result.native_files++;
        if (ent.name === 'AndroidManifest.xml') result.markers.push('android');
        if (ent.name === 'Info.plist' || p.endsWith('.pbxproj')) result.markers.push('ios');
        if (destination) { mkdirSync(dirname(join(destination, p)), { recursive: true, mode: 0o700 }); writeFileSync(join(destination, p), bytes, { mode: 0o400, flag: 'wx' }); }
      } catch { gap('unreadable_or_changed_input'); }
    }
  }
  try {
    if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) throw new Error('not_directory');
    // Reject ancestor symlinks too; a mapping may not escape through a linked export folder.
    let p = resolve(root);
    while (p !== dirname(p)) { if (lstatSync(p).isSymbolicLink()) throw new Error('linked_ancestor'); p = dirname(p); }
    walk(root);
  } catch { gap('missing_or_linked_root'); }
  result.markers = [...new Set(result.markers)].sort();
  result.digest = sha256(JSON.stringify(result.files));
  result.coverage = result.gaps.length === 0 && result.markers.length > 0 && result.native_files > 0 ? 'native_candidate' : 'uninspected';
  return result;
}

export function inventoryLane(checkout, declaration, destination = null) {
  const roots = declaration.roots.map((relative, i) => {
    if (relative.startsWith('/') || relative.split('/').includes('..') || !safePath(relative)) throw new Error('invalid_root');
    return { root: relative, ...snapshot(join(checkout, relative), destination ? join(destination, String(i)) : null) };
  });
  return { roots, coverage: roots.length && roots.every(r => r.coverage === 'native_candidate' && r.markers.includes(declaration.platform)) ? 'native_candidate' : 'uninspected', digest: sha256(JSON.stringify(roots)) };
}
