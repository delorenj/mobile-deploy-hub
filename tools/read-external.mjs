#!/usr/bin/env node
// Read configured external evidence through the trusted hub host. The APK is
// streamed to private staging and published only after receipt verification.
import { spawn } from 'node:child_process';
import { createWriteStream, createReadStream } from 'node:fs';
import { link, mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isEntry } from './ci/lib/entry.mjs';

const fail = why => { throw Error(`external evidence: ${why}`); };
export async function fetchExternal({ repo, run, job, output }, { spawnImpl = spawn } = {}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(repo ?? '') || !/^[1-9][0-9]{0,19}$/.test(String(run ?? '')) || !['play-listing', 'play-readback'].includes(job) || (job === 'play-readback' && (typeof output !== 'string' || !output)) || (job === 'play-listing' && output)) fail('invalid request');
  const binary = job === 'play-readback';
  const root = binary ? await mkdtemp(join(dirname(output), '.external-evidence-')) : null;
  const staged = binary ? join(root, 'binary') : null;
  const child = spawnImpl('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', 'big-chungus', '.local/share/mise/installs/node/24/bin/node', '.local/share/mobile-deploy-hub/current/tools/ci/external-reader.mjs', ...(binary ? ['--binary'] : [])], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '', stdout = '', size = 0; const hash = createHash('sha256');
  const timer = setTimeout(() => child.kill('SIGKILL'), 31 * 60_000);
  try {
    const closed = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', code => resolve(code)); });
    child.stdin.on('error', () => {}); child.stdin.end(JSON.stringify({ repo, run: String(run), job }));
    child.stderr.on('data', chunk => { stderr += chunk.toString(); if (Buffer.byteLength(stderr) > 2 * 1024 * 1024) child.kill('SIGKILL'); });
    if (binary) {
      const bound = new Transform({ transform(chunk, encoding, done) { size += chunk.length; if (size > 512 * 1024 * 1024) return done(Error('binary exceeds limit')); hash.update(chunk); done(null, chunk); } });
      await pipeline(child.stdout, bound, createWriteStream(staged, { flags: 'wx', mode: 0o600 }));
    } else for await (const chunk of child.stdout) { stdout += chunk.toString(); if (Buffer.byteLength(stdout) > 2 * 1024 * 1024) { child.kill('SIGKILL'); fail('response too large'); } }
    if (await closed !== 0) fail('reader failed');
    let result; try { result = JSON.parse(binary ? stderr : stdout); } catch { fail('invalid reader response'); }
    const r = result?.receipt;
    if (result?.kind !== 'private' || !r || r.repo !== repo || String(r.run_id) !== String(run) || r.lane !== job || r.outcome !== 'success' || !Number.isSafeInteger(result.producerAttempt) || Number(r.run_attempt) !== result.producerAttempt) fail('receipt mismatch or unsuccessful');
    if (binary) {
      if (!r.universal_apk || r.universal_apk.bytes !== size || r.universal_apk.sha256 !== hash.digest('hex')) fail('binary mismatch');
      await link(staged, output);
    }
    return r;
  } finally { child.kill('SIGKILL'); clearTimeout(timer); if (root) await rm(root, { recursive: true, force: true }); }
}
if (isEntry(import.meta.url)) {
  const [repo, run, job, output] = process.argv.slice(2);
  fetchExternal({ repo, run, job, output }).then(receipt => console.log(JSON.stringify(receipt)), error => { console.error(error.message); process.exitCode = 1; });
}
