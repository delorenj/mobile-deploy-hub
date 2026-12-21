import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermetic } from './test-fixtures.mjs';
import { consumeReceipts, publishReceipts, validateTicket } from './workflow-handoff.mjs';

hermetic();
const identity = Object.freeze({ repo: 'owner/app', run: '123', attempt: 1, handoff: 'plan-out', dispatch_sha: 'a'.repeat(40), build_sha: 'b'.repeat(40), hub_ref: 'v1.2.3', hub_sha: 'c'.repeat(40), policy_sha256: 'd'.repeat(64), lane: 'plan', version: '1.2.3' });
const expected = (id = identity, currentAttempt = 1) => { const { attempt: _, ...fields } = id; return { ...fields, currentAttempt }; };
function storeFixture() {
  const objects = new Map(); let writes = 0, reads = 0;
  return { objects, calls: () => ({ writes, reads }), store: {
    async create(key, bytes) { writes++; if (objects.has(key)) throw Error('exists'); objects.set(key, Buffer.from(bytes)); },
    async read(key) { reads++; if (!objects.has(key)) throw Error('missing'); return objects.get(key); },
  } };
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-handoff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'hub-receipt-plan.json'); await writeFile(path, '{"lane":"plan"}\n');
  return { root, path, ...storeFixture() };
}

test('producer to consumer uses independent authenticated output and exact bytes', async t => {
  const f = await fixture(t);
  const ticket = await publishReceipts({ identity, files: [f.path], store: f.store });
  const dest = join(f.root, 'out', 'plan');
  assert.deepEqual(await consumeReceipts({ ticket, expected: expected(), directory: dest, store: f.store, required: ['hub-receipt-plan.json'] }), ['hub-receipt-plan.json']);
  assert.deepEqual(await readFile(join(dest, 'hub-receipt-plan.json')), await readFile(f.path));
  assert.deepEqual(f.calls(), { writes: 1, reads: 1 });
});

test('retained producer output selects its actual earlier attempt, never a future attempt', async t => {
  const f = await fixture(t);
  const ticket = await publishReceipts({ identity, files: [f.path], store: f.store });
  await consumeReceipts({ ticket, expected: expected(identity, 2), directory: join(f.root, 'restored'), store: f.store });
  assert.throws(() => validateTicket({ ...ticket, identity: { ...identity, attempt: 3 } }, expected(identity, 2)), /future/);
});

test('all identity fields and external digest are required before store access', async t => {
  const f = await fixture(t);
  const ticket = await publishReceipts({ identity, files: [f.path], store: f.store });
  for (const key of Object.keys(expected()).filter(key => key !== 'currentAttempt')) {
    const bad = { ...expected(), [key]: 'wrong' };
    await assert.rejects(consumeReceipts({ ticket, expected: bad, directory: join(f.root, 'no'), store: f.store }), undefined, key);
  }
  await assert.rejects(consumeReceipts({ ticket: { ...ticket, sha256: '' }, expected: expected(), directory: join(f.root, 'no'), store: f.store }));
  assert.equal(f.calls().reads, 0);
});

test('missing, tampered, refused, and incomplete evidence fails without output or fallback', async t => {
  const f = await fixture(t);
  const ticket = await publishReceipts({ identity, files: [f.path], store: f.store });
  const key = [...f.objects.keys()][0], original = f.objects.get(key);
  f.objects.set(key, Buffer.from('modified'));
  await assert.rejects(consumeReceipts({ ticket, expected: expected(), directory: join(f.root, 'tampered'), store: f.store }), /mismatched/);
  f.objects.set(key, original);
  await assert.rejects(consumeReceipts({ ticket, expected: expected(), directory: join(f.root, 'incomplete'), store: f.store, required: ['missing.json'] }), /required receipt missing/);
  f.objects.delete(key);
  await assert.rejects(consumeReceipts({ ticket, expected: expected(), directory: join(f.root, 'missing'), store: f.store }), /missing/);
  await assert.rejects(publishReceipts({ identity, files: [f.path], store: { create: async () => { throw Error('denied'); } } }), /denied/);
  for (const name of ['tampered', 'incomplete', 'missing']) await assert.rejects(readFile(join(f.root, name, 'hub-receipt-plan.json')), { code: 'ENOENT' });
});

test('refuses symlinks, duplicate names, and stale destination', async t => {
  const f = await fixture(t);
  const link = join(f.root, 'link.json'); await symlink(f.path, link);
  await assert.rejects(publishReceipts({ identity, files: [link], store: f.store }));
  await assert.rejects(publishReceipts({ identity, files: [f.path, f.path], store: f.store }), /duplicate/);
  const ticket = await publishReceipts({ identity, files: [f.path], store: f.store });
  const dir = join(f.root, 'existing'); await mkdir(dir);
  await assert.rejects(consumeReceipts({ ticket, expected: expected(), directory: dir, store: f.store }), /already exists/);
});

test('encoded bundle size is bounded before reading a large receipt', async t => {
  const f = await fixture(t);
  const large = join(f.root, 'large.json');
  await writeFile(large, '');
  await truncate(large, 13 * 1024 * 1024);
  await assert.rejects(publishReceipts({ identity, files: [large], store: f.store }), /bundle too large/);
  assert.equal(f.calls().writes, 0);
});
