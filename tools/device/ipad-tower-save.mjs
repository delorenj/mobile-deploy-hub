#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUNDLE, UDID, FILES, context, copyArgs, fail, guarded, identity, plainFile, sameIdentity, stop, stopped } from './ipad-safety.mjs';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sums = entries => FILES.map(name => `${entries[name]}  ${name}\n`).join('');
export function loadBackup(dir) {
  if (!lstatSync(dir).isDirectory()) fail('backup must be a real directory, not a symlink');
  const journalBytes = plainFile(join(dir, 'journal.json'));
  const journal = JSON.parse(journalBytes);
  if (journal.format !== 1 || journal.complete !== true || journal.identity?.bundle !== BUNDLE || journal.identity?.udid !== UDID
    || !journal.lease || !journal.identity.path || Object.keys(journal.hashes ?? {}).sort().join() !== [...FILES].sort().join()) fail('incomplete or invalid backup journal');
  if (readdirSync(dir).sort().join() !== [...FILES, 'journal.json', 'SHA256SUMS'].sort().join()) fail('backup file set is incomplete or unexpected');
  const bytes = {};
  for (const name of FILES) {
    bytes[name] = plainFile(join(dir, name));
    if (!/^[a-f0-9]{64}$/.test(journal.hashes[name]) || hash(bytes[name]) !== journal.hashes[name]) fail(`backup integrity failed: ${name}`);
  }
  if (plainFile(join(dir, 'SHA256SUMS')).toString() !== sums(journal.hashes)) fail('backup SHA256SUMS disagrees with journal');
  return { journal, bytes, digest: hash(journalBytes) };
}

export async function verifyBackup(ctx, backup, signal) {
  const { identity: app, hashes } = backup.journal;
  await stopped(ctx, app, signal);
  const dir = mkdtempSync(join(tmpdir(), 'ipad-verify-'));
  try {
    for (const name of FILES) {
      await stopped(ctx, app, signal);
      await ctx.call(copyArgs('from', name, join(dir, name)), signal);
      if (hash(plainFile(join(dir, name))) !== hashes[name]) fail(`VERIFY DRIFT: ${name}; original backup retained`);
    }
    await stopped(ctx, app, signal);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
export async function saveMain(args, options = {}) {
  const [action, target, ...extra] = args;
  if (!['backup', 'verify', 'restore'].includes(action) || !target || extra.length) fail('usage: ipad-tower-save.mjs backup|verify|restore NEW_PRIVATE_DIR');
  const ctx = context(options);
  const dir = resolve(target);
  return guarded(ctx.fence, async signal => {
    if (action === 'backup') {
      // Never remove/reuse even a partial destination: a retry cannot destroy S0.
      mkdirSync(dir, { mode: 0o700 });
      const app = await identity(ctx, signal);
      await stop(ctx, app, signal);
      const hashes = {};
      for (const name of FILES) {
        await stopped(ctx, app, signal);
        await ctx.call(copyArgs('from', name, join(dir, name)), signal);
        hashes[name] = hash(plainFile(join(dir, name)));
      }
      const journal = { format: 1, complete: true, identity: app, lease: ctx.fence.take, captured_at: new Date().toISOString(), hashes };
      await verifyBackup(ctx, { journal }, signal);
      writeFileSync(join(dir, 'SHA256SUMS'), sums(hashes), { flag: 'wx', mode: 0o400 });
      writeFileSync(join(dir, 'journal.json'), `${JSON.stringify(journal, null, 2)}\n`, { flag: 'wx', mode: 0o400 });
      for (const name of FILES) chmodSync(join(dir, name), 0o400);
      loadBackup(dir);
      chmodSync(dir, 0o500);
      console.log(`BACKUP VERIFIED (pre-launch, stopped): ${dir}`);
      return;
    }
    // Read and validate EVERY original byte before any termination or device write.
    const backup = loadBackup(dir);
    sameIdentity(backup.journal.identity, await identity(ctx, signal));
    if (action === 'restore') {
      await stop(ctx, backup.journal.identity, signal);
      const stage = mkdtempSync(join(tmpdir(), 'ipad-restore-'));
      try {
        // Use the validated in-memory snapshot, not mutable caller paths.
        for (const name of FILES) writeFileSync(join(stage, name), backup.bytes[name], { flag: 'wx', mode: 0o400 });
        for (const name of FILES) {
          await stopped(ctx, backup.journal.identity, signal);
          await ctx.call(copyArgs('to', name, join(stage, name)), signal);
        }
      } finally { rmSync(stage, { recursive: true, force: true }); }
    }
    await verifyBackup(ctx, backup, signal);
    console.log(`VERIFY OK: stopped installed target matches ${dir}/SHA256SUMS`);
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  saveMain(process.argv.slice(2)).catch(error => { console.error(`REFUSED: ${error.message}`); process.exitCode = 1; });
}
