#!/usr/bin/env node
// The private reader runs on the trusted hub host. GitHub provides provenance;
// private storage provides bytes, never the authority for their digest.
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateHandoffStore } from './lib/private-handoff.mjs';
import { writerCredentials } from './lib/s3.mjs';
import { isEntry } from './lib/entry.mjs';
import { deriveExternalExpected, externalTicket } from './external-handoff.mjs';
import { consumeReceipts } from './workflow-handoff.mjs';
import { consumeBinary } from './binary-handoff.mjs';
import { validateCompletionContext, validateExternalContent } from './external-content.mjs';

const fail = why => { throw Error(`external reader: ${why}`); };
const names = { announce: 'completion.json', 'play-listing': 'hub-receipt-play-listing.json', 'play-readback': 'hub-receipt-play-readback.json' };
const repoPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const runPattern = /^[1-9][0-9]{0,19}$/;
const shaPattern = /^[0-9a-f]{40}$/;
const base = 'delorenj/mobile-deploy-hub/.github/workflows/mobile-deploy.yml';

// Only an authenticated historic workflow with all three original uploads is
// legacy. Unknown or malformed source is not permission to fall back.
export async function classifyRun({ repo, run, getJson, getText }) {
  if (!repoPattern.test(repo ?? '') || !runPattern.test(String(run ?? ''))) fail('invalid request');
  const info = await getJson(`repos/${repo}/actions/runs/${run}`);
  if (String(info?.id) !== String(run) || info.repository?.full_name !== repo || info.event !== 'workflow_dispatch' ||
      info.status !== 'completed' || !/^\.github\/workflows\/deploy\.yml(?:@refs\/(?:heads|tags)\/[A-Za-z0-9][A-Za-z0-9._/-]*)?$/.test(info.path ?? '') || !Number.isSafeInteger(info.run_attempt) || info.run_attempt < 1 || !shaPattern.test(info.head_sha ?? '')) fail('run identity mismatch');
  const refs = info.referenced_workflows;
  if (!Array.isArray(refs) || refs.length !== 1 || ![base, `${base}@v1`, `${base}@refs/tags/v1`].includes(refs[0]?.path) ||
      (refs[0].ref !== undefined && !['v1', 'refs/tags/v1'].includes(refs[0].ref)) || !shaPattern.test(refs[0].sha ?? '')) fail('workflow identity mismatch');
  const source = await getText(`repos/delorenj/mobile-deploy-hub/contents/.github/workflows/mobile-deploy.yml?ref=${refs[0].sha}`);
  if (typeof source !== 'string' || Buffer.byteLength(source) > 1024 * 1024) fail('invalid workflow source');
  const marker = /steps\.hub\.outputs\.evidence_01/.test(source);
  const old = ['completion-out', 'play-listing', 'play-readback'].every(name => new RegExp(`^\\s+name: ${name}\\s*$`, 'm').test(source));
  if (marker && old) fail('ambiguous workflow transport');
  if (!marker && !old) fail('unknown workflow transport');
  return { kind: marker ? 'private' : 'legacy', attempt: info.run_attempt };
}

export async function readEvidence({ repo, run, attempt, job, getJson, getText, store, directory }) {
  if (!names[job] || !Number.isSafeInteger(attempt) || attempt < 1) fail('invalid evidence request');
  const expected = await deriveExternalExpected({ repo, run: String(run), attempt, job, getJson, getText, includeCompletion: job === 'announce' });
  const ticket = await externalTicket({ repo, run: String(run), attempt, job, expected, getJson });
  let playPackage;
  if (job !== 'announce') {
    const text = await getText(`repos/delorenj/mobile-deploy-hub/contents/tools/ci/policy.json?ref=${expected.hub_sha}`);
    const { createHash } = await import('node:crypto');
    if (typeof text !== 'string' || createHash('sha256').update(text).digest('hex') !== expected.policy_sha256) fail('policy changed');
    let policy; try { policy = JSON.parse(text); } catch { fail('invalid policy'); }
    const android = policy.apps?.[repo]?.android;
    playPackage = android?.store_package ?? android?.package;
    if (typeof playPackage !== 'string' || !playPackage) fail('app has no pinned Play package');
  }
  const { workflow_sha, ...fields } = expected;
  const name = names[job];
  let receipt, binary;
  await consumeReceipts({ ticket, expected: fields, store, directory, required: [name], validate(files, id) {
    const allowed = new Set([name, ...(job === 'play-readback' ? ['binary-handoff.json'] : [])]);
    if (files.some(f => !allowed.has(f.name))) fail('unexpected receipt file');
    try { receipt = JSON.parse(files.find(f => f.name === name).data.toString('utf8')); } catch { fail('malformed receipt'); }
    if (!receipt || receipt.schema !== 1) fail('invalid receipt');
    if (job === 'announce') {
      if (receipt.repo !== id.repo || String(receipt.run?.id) !== id.run || Number(receipt.run?.attempt) !== id.attempt || !['COMPLETE', 'INCOMPLETE', 'RED'].includes(receipt.verdict) ||
          (id.version === 'preplan-failure' ? receipt.verdict !== 'RED' : receipt.version !== id.version || receipt.commit !== id.build_sha)) fail('completion identity mismatch');
    } else if (receipt.lane !== id.lane || receipt.repo !== id.repo || String(receipt.run_id) !== id.run || Number(receipt.run_attempt) !== id.attempt || receipt.dispatch_sha !== id.dispatch_sha || receipt.hub_ref !== id.hub_ref || receipt.policy !== id.policy_sha256 || !['success', 'failure'].includes(receipt.outcome)) fail('receipt identity mismatch');
    validateExternalContent(receipt, job);
    if (job === 'announce') validateCompletionContext(receipt, expected.completionContext);
    if (job !== 'announce' && receipt.outcome === 'success' && (job === 'play-listing' ? receipt.play_listing.package : receipt.play.package) !== playPackage) fail('Play package does not match pinned policy');
    const entry = files.find(f => f.name === 'binary-handoff.json');
    if (job === 'play-readback' && receipt.outcome === 'success') {
      if (!entry) fail('binary metadata missing');
      try { binary = JSON.parse(entry.data.toString('utf8')); } catch { fail('invalid binary metadata'); }
      const apk = receipt.universal_apk;
      if (!apk || binary?.file?.name !== apk.name || binary?.file?.bytes !== apk.bytes || binary?.file?.sha256 !== apk.sha256) fail('binary declaration mismatch');
    } else if (entry) fail('unexpected binary metadata');
  } });
  let file = null;
  if (binary) {
    const { currentAttempt, ...identity } = fields;
    file = await consumeBinary({ ...binary, expected: { ...identity, handoff: 'play-readback-apk', currentAttempt }, directory, store });
  }
  return { receipt, file, producerAttempt: ticket.identity.attempt };
}

function api(path, raw = false) {
  return execFileSync('gh', ['api', ...(raw ? ['-H', 'Accept: application/vnd.github.raw'] : []), path], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000 });
}
export async function runReader(request, deps = {}) {
  if (!request || Object.keys(request).some(k => !['repo', 'run', 'job'].includes(k)) || !names[request.job]) fail('invalid request');
  const getJson = deps.getJson ?? (async path => JSON.parse(api(path)));
  const getText = deps.getText ?? (async path => api(path, true));
  const kind = await classifyRun({ ...request, getJson, getText });
  if (kind.kind === 'legacy') return { kind: 'legacy' };
  const store = deps.store ?? createPrivateHandoffStore({ credentials: await writerCredentials() });
  const root = await mkdtemp(join(tmpdir(), 'hub-external-reader-'));
  try {
    const result = await readEvidence({ ...request, attempt: kind.attempt, getJson, getText, store, directory: join(root, 'verified') });
    if (result.file && deps.binarySink) await deps.binarySink(result.file);
    else if (result.file && !deps.binarySink) fail('binary output destination required');
    return { kind: 'private', receipt: result.receipt, producerAttempt: result.producerAttempt };
  } finally { await rm(root, { recursive: true, force: true }); }
}

if (isEntry(import.meta.url)) {
  (async () => {
    let input = '', size = 0;
    for await (const chunk of process.stdin) { size += chunk.length; if (size > 4096) fail('request too large'); input += chunk; }
    const request = JSON.parse(input);
    // A readback CLI invocation streams verified binary to stdout and writes
    // its verified receipt to stderr, avoiding base64 or receipt-size limits.
    const binary = process.argv[2] === '--binary';
    if (process.argv.length > (binary ? 3 : 2) || (binary && request.job !== 'play-readback')) fail('invalid mode');
    const result = await runReader(request, binary ? { binarySink: async path => {
      const { createReadStream } = await import('node:fs');
      const { pipeline } = await import('node:stream/promises');
      await pipeline(createReadStream(path), process.stdout);
    } } : {});
    if (binary) process.stderr.write(`${JSON.stringify(result)}\n`); else process.stdout.write(`${JSON.stringify(result)}\n`);
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
