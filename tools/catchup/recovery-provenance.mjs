import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixed = '73762096b4e195817bf3275c025ac4663e3a532b';
const entry = fileURLToPath(new URL('./catchup.mjs', import.meta.url));
const proofEntry = fileURLToPath(import.meta.url);
const version = /^v(\d+)\.(\d+)\.(\d+)$/;
const afterFixed = tag => { const m = version.exec(tag); return Boolean(m) && (Number(m[1]) > 1 || (Number(m[1]) === 1 && (Number(m[2]) > 2 || (Number(m[2]) === 2 && Number(m[3]) >= 98)))); };

// Compare the complete installed tools tree to the exact remotely advertised tag. The explicit repository is only an
// object database: neither its checkout nor its configured remote supplies the release identity.
export function releasedProvenance({ home = homedir(), repo = join(home, 'code/mobile-deploy-hub'), root = null, git = execFileSync, processEnv = process.env } = {}) {
  if (processEnv.NODE_OPTIONS || processEnv.NODE_PATH || Object.keys(processEnv).some(k => k.startsWith('GIT_'))) throw new Error('recovery provenance: Node or Git override environment is forbidden');
  const current = realpathSync(join(home, '.local/share/mobile-deploy-hub/current'));
  const releaseRoot = root ?? current;
  if (realpathSync(releaseRoot) !== current || !current.startsWith(`${join(home, '.local/share/mobile-deploy-hub/releases')}${sep}`)) throw new Error('recovery provenance: not the installed current release');
  const tag = current.split(sep).at(-1);
  if (!afterFixed(tag)) throw new Error('recovery provenance: release must be a reviewed successor to v1.2.97');
  if (!root && (realpathSync(entry) !== join(current, 'tools/catchup/catchup.mjs') || realpathSync(proofEntry) !== join(current, 'tools/catchup/recovery-provenance.mjs'))) throw new Error('recovery provenance: executing modules are not from current');
  const env = { HOME: home, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const run = args => String(git('/usr/bin/git', args, { env, encoding: 'utf8', timeout: 30000, maxBuffer: 32 * 1024 * 1024 })).trim();
  const remote = run(['ls-remote', 'https://github.com/delorenj/mobile-deploy-hub.git', `refs/tags/${tag}`, `refs/tags/${tag}^{}`]).split('\n').filter(Boolean).map(line => line.split(/\s+/));
  const exact = remote.find(([, ref]) => ref === `refs/tags/${tag}^{}`) ?? remote.find(([, ref]) => ref === `refs/tags/${tag}`);
  const commit = exact?.[0];
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('recovery provenance: remote release tag unavailable');
  const object = args => run(['-C', repo, ...args]);
  if (object(['rev-parse', `${commit}^{commit}`]) !== commit) throw new Error('recovery provenance: release commit unavailable');
  try { object(['merge-base', '--is-ancestor', fixed, commit]); } catch { throw new Error('recovery provenance: release does not contain the reviewed parser fix'); }
  const records = object(['ls-tree', '-r', '--full-tree', commit, '--', 'tools']).split('\n').filter(Boolean);
  if (!records.length) throw new Error('recovery provenance: release tools missing');
  const hashes = {};
  for (const row of records) {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t(tools\/[^\n]+)$/.exec(row);
    if (!match) throw new Error('recovery provenance: unsupported release tool object');
    const [, , expected, name] = match;
    const file = join(current, name);
    if (relative(current, realpathSync(file)) !== name) throw new Error(`recovery provenance: symlink in ${name}`);
    const bytes = readFileSync(file);
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (blob !== expected) throw new Error(`recovery provenance: installed ${name} differs from release`);
    if (['tools/catchup/catchup.mjs', 'tools/catchup/recovery-provenance.mjs', 'tools/ci/lib/launch-smoke.mjs', 'tools/ci/lib/adb.mjs'].includes(name)) hashes[name] = createHash('sha256').update(bytes).digest('hex');
  }
  if (Object.keys(hashes).length !== 4) throw new Error('recovery provenance: parser path incomplete');
  return { tag, commit, root: current, modules: hashes };
}
