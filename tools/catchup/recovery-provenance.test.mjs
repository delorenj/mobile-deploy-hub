import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { releasedProvenance } from './recovery-provenance.mjs';

const names = ['tools/catchup/catchup.mjs', 'tools/catchup/recovery-provenance.mjs', 'tools/ci/lib/launch-smoke.mjs', 'tools/ci/lib/adb.mjs'];
const commit = 'a'.repeat(40);
test('provenance checks the remote tag, fixed ancestry and every installed module byte', t => {
  const home = mkdtempSync(join(tmpdir(), 'hub-provenance-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const share = join(home, '.local/share/mobile-deploy-hub');
  const root = join(share, 'releases/v1.2.98');
  const records = names.map(name => {
    const file = join(root, name), bytes = Buffer.from(`fixture ${name}`);
    mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes);
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    return `100644 blob ${blob}\t${name}`;
  });
  symlinkSync(root, join(share, 'current'));
  let ancestor = true;
  const git = (_bin, args) => {
    if (args[0] === 'ls-remote') return `${commit}\trefs/tags/v1.2.98\n`;
    if (args.includes('rev-parse')) return `${commit}\n`;
    if (args.includes('merge-base')) { if (!ancestor) throw new Error('no'); return ''; }
    if (args.includes('ls-tree')) return `${records.join('\n')}\n`;
    throw new Error(`unexpected ${args}`);
  };
  assert.equal(releasedProvenance({ home, root, git, processEnv: {} }).commit, commit);
  ancestor = false;
  assert.throws(() => releasedProvenance({ home, root, git, processEnv: {} }), /reviewed parser fix/);
  ancestor = true;
  writeFileSync(join(root, names[2]), 'old parser');
  assert.throws(() => releasedProvenance({ home, root, git, processEnv: {} }), /differs from release/);
});
