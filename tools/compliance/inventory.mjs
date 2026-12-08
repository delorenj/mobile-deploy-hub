import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const policyPath = new URL('../ci/policy.json', import.meta.url);
export const targetsPath = new URL('./targets.json', import.meta.url);
const prune = new Set(['.git', '.godot', 'node_modules', 'Pods', 'Carthage', 'vendor', 'DerivedData', '.build', 'build', 'dist', '.dart_tool', '.pub-cache', 'test', 'tests', '__tests__', 'androidTest', 'integration_test', '.venv', 'venv', 'site-packages', '.worktrees']);
const supported = /\.(swift|m|h|kt|java|xml|plist|gradle|kts|json|json5|js|mjs|cjs|jsx|ts|tsx|dart|xcconfig|yaml|yml|pbxproj|xcworkspacedata|entitlements|html|xcprivacy|cs|rs|csproj|xaml|toml)$/;
const supportedInsensitive = new RegExp(supported.source, 'i');
const omitted = /\.(mm|cc|cpp|c|hpp|gd)$/i;
const extraNames = new Set(['Podfile', 'Podfile.lock', 'Package.resolved', 'ProjectVersion.txt']);
const safePath = p => p.split('/').every(s => /^[a-zA-Z0-9_@.+ -]+$/.test(s) && s !== '..' && !/(secret|credential|keystore|private.?key|google-services|GoogleService-Info)/i.test(s));
const relativePath = p => typeof p === 'string' && p !== '' && !p.startsWith('/') && !p.split('/').includes('..') && safePath(p);
const fdPath = fd => `/proc/self/fd/${fd}`;
const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function declarations(policy = JSON.parse(readFileSync(policyPath)), targets = JSON.parse(readFileSync(targetsPath))) {
  return Object.entries(policy.apps).flatMap(([repo, app]) => app.lanes.map(platform => ({ repo, platform, source: targets[repo]?.source ?? null, roots: targets[repo]?.[platform] ?? [], config: targets[repo]?.config?.[platform] ?? [], framework: targets[repo]?.framework ?? 'unmapped' })));
}

// Every lookup has exactly one untrusted component after a pinned directory descriptor.
// /proc/self/fd is kernel-owned; never close/reuse a descriptor until all descendants finish.
function openDirectory(path) {
  if (process.platform !== 'linux') throw new Error('safe_capture_unavailable');
  let fd = openSync('/', dirFlags);
  try {
    for (const part of resolve(path).split('/').filter(Boolean)) {
      const next = openSync(`${fdPath(fd)}/${part}`, dirFlags);
      closeSync(fd); fd = next;
    }
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}
function descend(fd, parts) {
  let current = openSync(`${fdPath(fd)}/.`, dirFlags);
  try {
    for (const part of parts.filter(p => p !== '.')) {
      const next = openSync(`${fdPath(current)}/${part}`, dirFlags);
      closeSync(current); current = next;
    }
    return current;
  } catch (error) { closeSync(current); throw error; }
}
function readAt(fd, name, limit = 2 * 1024 * 1024) {
  const file = openSync(`${fdPath(fd)}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(file);
    if (!st.isFile() || !(st.mode & 0o444) || st.size > limit || st.nlink !== 1) throw new Error('unreadable_or_oversized');
    const buf = Buffer.alloc(st.size + 1);
    let offset = 0, n;
    while (offset < buf.length && (n = readSync(file, buf, offset, buf.length - offset, null)) > 0) offset += n;
    const after = fstatSync(file);
    if (offset !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) throw new Error('source_changed');
    return buf.subarray(0, offset);
  } finally { closeSync(file); }
}
export function readRegular(path, limit = 2 * 1024 * 1024) {
  const fd = openDirectory(dirname(resolve(path)));
  try { return readAt(fd, resolve(path).split('/').at(-1), limit); }
  finally { closeSync(fd); }
}

function capture(fd, destination, { onDirectory = () => {} } = {}) {
  const result = { files: [], gaps: [], markers: [], native_files: 0, implementation_files: { ios: 0, android: 0 }, digest: null };
  let total = 0, visited = 0;
  const gap = reason => { if (!result.gaps.includes(reason)) result.gaps.push(reason); };
  function save(parent, name, p) {
    try {
      const bytes = readAt(parent, name);
      total += bytes.length;
      if (total > 32 * 1024 * 1024 || result.files.length >= 4000) { gap('snapshot_limit'); return; }
      result.files.push({ path: p, sha256: sha256(bytes), bytes: bytes.length });
      if (bytes.length) {
        if (/\.(swift|m)$/.test(p)) result.implementation_files.ios++;
        if (/\.(kt|java)$/.test(p)) result.implementation_files.android++;
        if (name === 'AndroidManifest.xml') result.markers.push('android');
        if (name === 'Info.plist' || p.endsWith('.pbxproj')) result.markers.push('ios');
      }
      if (destination) { mkdirSync(dirname(join(destination, p)), { recursive: true, mode: 0o700 }); writeFileSync(join(destination, p), bytes, { mode: 0o400, flag: 'wx' }); }
    } catch { gap('unreadable_or_changed_input'); }
  }
  function walk(parent, rel = '', depth = 0) {
    if (++visited > 20000 || depth > 24) { gap('inventory_limit'); return; }
    let entries;
    try { entries = readdirSync(fdPath(parent), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en')); }
    catch { gap('unreadable_input'); return; }
    // Deterministic interleaving seam for original tests; never grants access to file handles.
    onDirectory(rel);
    for (const ent of entries) {
      if (++visited > 20000) { gap('inventory_limit'); break; }
      const p = rel ? `${rel}/${ent.name}` : ent.name;
      if (!safePath(p)) { gap('excluded_path'); continue; }
      if (ent.isSymbolicLink()) { gap('symlink_not_followed'); continue; }
      if (ent.isDirectory()) {
        if (prune.has(ent.name) || ent.name.endsWith('Tests')) { gap('pruned_directory'); continue; }
        let child;
        try { child = openSync(`${fdPath(parent)}/${ent.name}`, dirFlags); walk(child, p, depth + 1); }
        catch { gap('unreadable_or_changed_directory'); }
        finally { if (child !== undefined) closeSync(child); }
        continue;
      }
      if (!ent.isFile()) { gap('unsupported_input_type'); continue; }
      if (omitted.test(p)) { gap('unsupported_source_type'); continue; }
      if (supportedInsensitive.test(p) && !supported.test(p)) { gap('unsupported_source_case'); continue; }
      if (ent.name === 'gradle.properties') { gap('excluded_build_properties'); continue; }
      if (supported.test(p) || extraNames.has(ent.name)) save(parent, ent.name, p);
    }
  }
  if (fd === null) gap('missing_or_linked_root'); else walk(fd);
  result.markers = [...new Set(result.markers)].sort();
  result.native_files = result.implementation_files.ios + result.implementation_files.android;
  result.digest = sha256(JSON.stringify(result.files));
  result.coverage = result.gaps.length === 0 && result.markers.some(p => result.implementation_files[p] > 0) ? 'native_candidate' : 'uninspected';
  return result;
}
export function snapshot(root, destination = null, options = {}) {
  let fd;
  try { fd = openDirectory(root); } catch { return capture(null, destination); }
  try { return capture(fd, destination, options); } finally { closeSync(fd); }
}

export function inventoryLane(checkout, declaration, destination = null, options = {}) {
  let base;
  try { base = openDirectory(checkout); } catch { base = null; }
  const roots = [], configuration = [], gaps = [];
  try {
    for (const relative of declaration.roots) {
      if (!relativePath(relative)) throw new Error('invalid_root');
      let fd = null;
      try { if (base !== null) fd = descend(base, relative.split('/')); } catch { /* categorical gap below */ }
      try { roots.push({ root: relative, ...capture(fd, destination ? join(destination, relative) : null, options) }); }
      finally { if (fd !== null) closeSync(fd); }
    }
    // Alternatives are explicit, bounded build configuration files, not recursive checkout capture.
    for (const group of declaration.config ?? []) {
      const files = [];
      for (const relative of group) {
        if (!relativePath(relative)) throw new Error('invalid_config_path');
        let fd;
        try {
          if (base === null) throw new Error('missing_checkout');
          const parts = relative.split('/');
          fd = descend(base, parts.slice(0, -1));
          const bytes = readAt(fd, parts.at(-1));
          if (!bytes.length) throw new Error('empty_configuration');
          files.push({ path: relative, sha256: sha256(bytes), bytes: bytes.length });
          if (destination) { mkdirSync(dirname(join(destination, relative)), { recursive: true, mode: 0o700 }); writeFileSync(join(destination, relative), bytes, { mode: 0o400, flag: 'wx' }); }
        } catch (error) { if (error.code !== 'ENOENT') gaps.push('unreadable_configuration'); }
        finally { if (fd !== undefined) closeSync(fd); }
      }
      if (!files.length) gaps.push('missing_configuration');
      configuration.push({ alternatives: group, files });
    }
    if (declaration.platform === 'android') {
      if (!(declaration.config?.length)) gaps.push('configuration_not_declared');
      // Properties may hold signing passwords. Do not read their bytes merely to scan.
      for (const relative of ['gradle.properties', 'app/gradle.properties', 'supportkit/gradle.properties']) {
        let fd, file;
        try {
          if (base === null) continue;
          const parts = relative.split('/'); fd = descend(base, parts.slice(0, -1));
          file = openSync(`${fdPath(fd)}/${parts.at(-1)}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          gaps.push('excluded_build_properties');
        } catch (error) { if (error.code !== 'ENOENT') gaps.push('unreadable_configuration'); }
        finally { if (file !== undefined) closeSync(file); if (fd !== undefined) closeSync(fd); }
      }
    }
  } finally { if (base !== null) closeSync(base); }
  const coverage = roots.length && gaps.length === 0 && roots.every(r => r.coverage === 'native_candidate' && r.markers.includes(declaration.platform) && r.implementation_files[declaration.platform] > 0) ? 'native_candidate' : 'uninspected';
  return { roots, configuration, gaps: [...new Set(gaps)], coverage, digest: sha256(JSON.stringify({ roots, configuration, gaps: [...new Set(gaps)] })) };
}
