// Binary evidence is a separate private object, not a base64 receipt bundle.
// The ticket and file metadata passed to consumeBinary must come from an
// independently authenticated channel (for metadata, a verified receipt).
import { constants } from 'node:fs';
import { link, lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { readPrivateHandoff, writePrivateHandoff } from './lib/private-handoff.mjs';
import { validateTicket } from './workflow-handoff.mjs';

const maxBytes = 512 * 1024 * 1024;
const fail = message => { throw Error(`binary handoff: ${message}`); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const validName = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,191}$/.test(name) && name !== '.' && name !== '..';

export async function publishBinary({ identity, path, store }) {
  if (typeof path !== 'string' || !validName(basename(path))) fail('invalid filename');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes;
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > maxBytes) fail('regular bounded file required');
    bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const result = await handle.read(bytes, length, bytes.length - length, length);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    const after = await handle.stat();
    if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) fail('file changed while reading');
    bytes = bytes.subarray(0, length);
  } finally { await handle.close(); }
  const { sha256: objectDigest } = await writePrivateHandoff({ identity, bytes, store });
  return { ticket: { identity, sha256: objectDigest }, file: { name: basename(path), bytes: bytes.length, sha256: sha256(bytes) } };
}

export async function consumeBinary({ ticket, expected, file, directory, store }) {
  const verified = validateTicket(ticket, expected);
  if (!file || Object.keys(file).sort().join(',') !== 'bytes,name,sha256' ||
      !validName(file.name) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > maxBytes ||
      typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256) ||
      typeof directory !== 'string' || !directory) fail('invalid authenticated file metadata');
  const bytes = await readPrivateHandoff({ identity: verified.identity, expectedDigest: verified.sha256, store });
  if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) fail('file metadata mismatch');
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink()) fail('unsafe destination directory');
  // Hard-linking a private staging file into place is atomic and refuses to
  // overwrite any existing file or symlink, unlike rename on POSIX.
  const staging = await mkdtemp(join(directory, '.binary-handoff-'));
  try {
    const temporary = join(staging, 'data');
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(bytes); } finally { await handle.close(); }
    const destination = join(directory, file.name);
    await link(temporary, destination);
    return destination;
  } finally { await rm(staging, { recursive: true, force: true }); }
}
