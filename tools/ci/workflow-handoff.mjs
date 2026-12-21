// Workflow receipt bundles: the separately authenticated job output carries the
// identity and whole-object digest; the private store is not a provenance source.
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { handoffIdentity, readPrivateHandoff, writePrivateHandoff } from './lib/private-handoff.mjs';

const fail = reason => { throw new Error(`workflow handoff: ${reason}`); };
const safeName = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,191}$/.test(name) && name !== '.' && name !== '..';
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const maxBundle = 16 * 1024 * 1024;

// This validation is deliberately independent of the bytes in storage. expected
// comes from the consuming job's trusted needs/context; ticket comes exclusively
// from a producer job output, never from an app hook or a storage sidecar.
export function validateTicket(ticket, expected) {
  if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket) || Object.keys(ticket).sort().join(',') !== 'identity,sha256') fail('invalid producer ticket');
  const identity = handoffIdentity(ticket.identity);
  if (!digest(ticket.sha256)) fail('missing authenticated digest');
  if (!expected || typeof expected !== 'object' || !Number.isSafeInteger(expected.currentAttempt) || expected.currentAttempt < 1) fail('current attempt required');
  const { currentAttempt, ...fields } = expected;
  const keys = ['repo', 'run', 'handoff', 'dispatch_sha', 'build_sha', 'hub_ref', 'hub_sha', 'policy_sha256', 'lane', 'version'];
  if (Object.keys(fields).length !== keys.length || keys.some(key => !Object.hasOwn(fields, key) || fields[key] !== identity[key])) fail('producer identity differs from trusted workflow context');
  if (identity.attempt > currentAttempt) fail('producer attempt is in the future');
  return { identity, sha256: ticket.sha256 };
}

function parseBundle(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > maxBundle) fail('invalid bundle size');
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { fail('invalid bundle JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'files,schema' || value.schema !== 1 || !Array.isArray(value.files) || value.files.length === 0 || value.files.length > 100) fail('invalid bundle');
  const seen = new Set();
  return value.files.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).sort().join(',') !== 'data,name' || !safeName(entry.name) || seen.has(entry.name) || typeof entry.data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(entry.data)) fail('invalid bundle file');
    seen.add(entry.name);
    const data = Buffer.from(entry.data, 'base64');
    if (data.toString('base64') !== entry.data) fail('noncanonical bundle file');
    return { name: entry.name, data };
  });
}

export async function publishReceipts({ identity, files, store, validate = () => {} }) {
  const id = handoffIdentity(identity);
  if (!Array.isArray(files) || files.length === 0 || files.length > 100) fail('receipt files required');
  const seen = new Set(), entries = [];
  let encodedBytes = 0;
  for (const path of files) {
    if (typeof path !== 'string') fail('invalid file path');
    const name = basename(path);
    if (!safeName(name) || seen.has(name)) fail('invalid or duplicate receipt name');
    seen.add(name);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBundle) fail('regular bounded receipt required');
      encodedBytes += 4 * Math.ceil(stat.size / 3) + Buffer.byteLength(name) + 24;
      if (encodedBytes > maxBundle) fail('bundle too large');
      // Read at most the allowed bytes even if another process grows the file.
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const result = await handle.read(buffer, length, buffer.length - length, length);
        if (!result.bytesRead) break;
        length += result.bytesRead;
      }
      const after = await handle.stat();
      if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) fail('receipt changed while reading');
      entries.push({ name, data: buffer.subarray(0, length).toString('base64') });
    } finally { await handle.close(); }
  }
  await validate(entries.map(entry => ({ name: entry.name, data: Buffer.from(entry.data, 'base64') })), id);
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const bytes = Buffer.from(JSON.stringify({ schema: 1, files: entries }));
  if (bytes.length > maxBundle) fail('bundle too large');
  const { sha256 } = await writePrivateHandoff({ identity: id, bytes, store });
  return { identity: id, sha256 };
}

// Restore into a new directory, so consumers cannot observe a partial bundle or
// accidentally combine verified receipts with stale runner-temp files.
export async function consumeReceipts({ ticket, expected, directory, store, required = [], validate = () => {} }) {
  const verified = validateTicket(ticket, expected);
  if (typeof directory !== 'string' || !directory || !Array.isArray(required) || required.some(name => !safeName(name))) fail('invalid restore request');
  const files = parseBundle(await readPrivateHandoff({ identity: verified.identity, expectedDigest: verified.sha256, store }));
  const names = new Set(files.map(file => file.name));
  if (required.some(name => !names.has(name))) fail('required receipt missing');
  await validate(files, verified.identity);
  const parent = dirname(directory);
  await mkdir(parent, { recursive: true });
  const staging = join(parent, `.handoff-${randomBytes(16).toString('hex')}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    for (const file of files) await writeFile(join(staging, file.name), file.data, { flag: 'wx', mode: 0o600 });
    // Refuse any pre-existing path, including empty directories and symlinks.
    try { await lstat(directory); fail('restore directory already exists'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await rename(staging, directory);
  } finally { await rm(staging, { recursive: true, force: true }); }
  return files.map(file => file.name);
}
