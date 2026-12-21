// Producer-side construction of external evidence. This helper is deliberately
// separate from the Actions adapter: callers must supply identity from trusted
// workflow context, never from a receipt, hook output or storage sidecar.
import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { handoffIdentity } from './lib/private-handoff.mjs';
import { publishBinary } from './binary-handoff.mjs';
import { publishReceipts } from './workflow-handoff.mjs';
import { markerChunks } from './external-handoff.mjs';
import { validateExternalContent } from './external-content.mjs';

const fail = reason => { throw Error(`external producer: ${reason}`); };
const specs = Object.freeze({
  announce: { handoff: 'completion-out', filename: 'completion.json' },
  'play-listing': { handoff: 'play-listing', filename: 'hub-receipt-play-listing.json' },
  'play-readback': { handoff: 'play-readback', filename: 'hub-receipt-play-readback.json' },
});
const filename = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,191}\.apk$/.test(value);

function validateReceipt(data, id) {
  let receipt;
  try { receipt = JSON.parse(data.toString('utf8')); } catch { fail('invalid receipt JSON'); }
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.schema !== 1) fail('invalid receipt');
  if (id.lane === 'announce') {
    if (receipt.repo !== id.repo || String(receipt.run?.id) !== id.run || Number(receipt.run?.attempt) !== id.attempt ||
        !['COMPLETE', 'INCOMPLETE', 'RED'].includes(receipt.verdict)) fail('completion provenance mismatch');
    // Before plan succeeded, completion deliberately reports a current version
    // obtained elsewhere; that is not an authenticated build identity.
    if (id.version === 'preplan-failure' && receipt.verdict !== 'RED') fail('preplan completion must be RED');
    if (id.version !== 'preplan-failure' && (receipt.version !== id.version || receipt.commit !== id.build_sha)) fail('completion build mismatch');
  } else if (receipt.lane !== id.lane || receipt.repo !== id.repo || String(receipt.run_id) !== id.run ||
      Number(receipt.run_attempt) !== id.attempt || receipt.dispatch_sha !== id.dispatch_sha ||
      receipt.hub_ref !== id.hub_ref || receipt.policy !== id.policy_sha256 || !['success', 'failure'].includes(receipt.outcome)) {
    fail('lane receipt provenance mismatch');
  }
  validateExternalContent(receipt, id.lane);
  return receipt;
}

async function readBounded(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > 1024 * 1024) fail('regular bounded receipt required');
    const bytes = Buffer.alloc(before.size + 1); let n = 0;
    while (n < bytes.length) { const r = await handle.read(bytes, n, bytes.length - n, n); if (!r.bytesRead) break; n += r.bytesRead; }
    const after = await handle.stat();
    if (n !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) fail('receipt changed while reading');
    return bytes.subarray(0, n);
  } finally { await handle.close(); }
}

// Returns marker names only after all required objects have been created. A
// failed or missing publisher therefore cannot advertise a successful ticket.
export async function publishExternal({ identity, directory, scratch, store }) {
  const id = handoffIdentity(identity), spec = specs[id.lane];
  if (!spec || spec.handoff !== id.handoff || typeof directory !== 'string' || !directory || typeof scratch !== 'string' || !scratch) fail('invalid producer request');
  if (id.lane !== 'announce' && (id.build_sha !== id.dispatch_sha || id.version !== 'nonbuild')) fail('nonbuild identity required');
  if (id.lane === 'announce' && id.version === 'preplan-failure' && id.build_sha !== id.dispatch_sha) fail('invalid preplan identity');
  markerChunks({ identity: id, sha256: '0'.repeat(64) });
  const source = join(directory, spec.filename);
  const original = await readBounded(source), receipt = validateReceipt(original, id);
  const staging = await mkdtemp(join(scratch, 'external-producer-'));
  try {
    const files = [source];
    if (id.lane === 'play-readback' && receipt.outcome === 'success') {
      const apk = receipt.universal_apk;
      if (!filename(apk?.name) || !Number.isSafeInteger(apk.bytes) || apk.bytes < 0 || !/^[0-9a-f]{64}$/.test(apk.sha256 ?? '')) fail('invalid APK declaration');
      const binary = await publishBinary({ identity: { ...id, handoff: 'play-readback-apk' }, path: join(directory, apk.name), store });
      if (binary.file.name !== apk.name || binary.file.bytes !== apk.bytes || binary.file.sha256 !== apk.sha256) fail('APK does not match readback receipt');
      const metadata = join(staging, 'binary-handoff.json');
      await writeFile(metadata, JSON.stringify(binary), { flag: 'wx', mode: 0o600 });
      files.push(metadata);
    }
    const ticket = await publishReceipts({ identity: id, files, store, validate: entries => {
      const main = entries.find(item => item.name === spec.filename);
      if (!main || !main.data.equals(original)) fail('receipt changed during publication');
      validateReceipt(main.data, id);
    } });
    return { ticket, markers: markerChunks(ticket) };
  } finally { await rm(staging, { recursive: true, force: true }); }
}
