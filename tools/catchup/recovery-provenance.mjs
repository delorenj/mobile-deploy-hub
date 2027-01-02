import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixed = '73762096b4e195817bf3275c025ac4663e3a532b';
// The successor's dispatch hook is reviewed along with this change; changes require an explicit re-review and pin update.
const reviewed = Object.freeze({
  'tools/catchup/unknown-assessment.mjs': '375902a3db13c46062e42bb782012cf469a3759635addefb0fccdef69edd5dda',
  'tools/ci/lib/adb.mjs': '2486291ad641bdebebdeddd01b5d66fa06d1d19bbfa86e4708bc3bca86f52ed4',
  'tools/ci/lib/launch-smoke.mjs': '917260473f8bbf633543710d2485bd2fdb6f047e35790df2888f137a58c772e8',
  'tools/ci/lib/android.mjs': '9076b0bfd24a792a7a12d23d45a4430d3cc30e65f7433e4a4184899cf8cd9105',
  'tools/ci/lib/android-target.mjs': '05ed8924bfc4ff30c97bfae0b0e79062aeb85d3d9257c5d38c0f984763210e5c',
  'tools/ci/lib/latest.mjs': 'a2e902c8b47cefd9b339bc8036684284e0b5b772c1f4bd5e5b7cf201854d39a8',
  'tools/ci/lib/lock.mjs': 'db3e91bf7cf9a62f06ce0efd88bfae302b95592ccb85fbfd45537855c8c779d4',
  // MOBI-131: reviewed delta adds only strict optional Play-track policy parsing and
  // accessor; catch-up's target, lock, device and recovery decisions are unchanged.
  // This validator remains release-local: historical releases retain their old pin.
  // Mac builds, 2027-01-01: independently re-reviewed at ffd8c1f. The parser accepts an optional desktop-app block with
  // typed identity fields and slugs distinct from mobile apps; mobile policy and recovery decisions are unchanged.
  'tools/ci/lib/policy.mjs': '62f285187dbe73b7003ce5497dc1d8c1b92a81c473dd5db2963f6d578fd20e20',
  'tools/ci/lib/devices.mjs': '909b35225d641fa373e7463721919974068143b4201b1d3cbcea168581bacc20',
  'tools/ci/lib/exec.mjs': 'b014ce3182b3b4f2a5cc763ef4fc2745fe68753b34522e4127f3c33102f592f9',
  'tools/ci/lib/pause.mjs': 'd5375b09e264555999cc6ed2deffa5210550d396e553b49794332bc4fee0790b',
  'tools/ci/lib/target-refusal.mjs': 'c331776a73fa70ec62c81372e071d6c2dddd94fdae14ae099c12531850c7fe56',
});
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
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (reviewed[name] && reviewed[name] !== sha) throw new Error(`recovery provenance: ${name} is not the reviewed parser`);
    if (reviewed[name] || ['tools/catchup/catchup.mjs', 'tools/catchup/recovery-provenance.mjs'].includes(name)) hashes[name] = sha;
  }
  if (Object.keys(hashes).length !== Object.keys(reviewed).length + 2) throw new Error('recovery provenance: parser path incomplete');
  return { tag, commit, root: current, modules: hashes };
}
