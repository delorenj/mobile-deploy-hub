#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { declarations, inventoryLane, policyPath, readRegular, sha256 } from './inventory.mjs';
import { parseReport, runIsolated } from './sandbox.mjs';

export const upstream = Object.freeze(JSON.parse(readFileSync(new URL('./upstream.json', import.meta.url))));
const digest = sha256(readFileSync(policyPath));

export function verifyUpstream(root) {
  const verified = {};
  for (const [path, expected] of Object.entries(upstream.files)) {
    // The manifest fixes every helper/data path. No external symlinks or extra tool files reach the sandbox.
    try {
      const actual = sha256(readRegular(join(root, path)));
      if (actual !== expected) return { status: 'unknown', reason: 'upstream_hash_mismatch', verified };
      verified[path] = actual;
    } catch { return { status: 'unknown', reason: 'upstream_dependency_missing', verified }; }
  }
  return { status: 'verified', revision: upstream.revision, files: verified };
}

export function sourceRevision(checkout) {
  try { return execFileSync('/usr/bin/git', ['-C', checkout, 'rev-parse', '--verify', 'HEAD'], { env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim(); }
  catch { return null; }
}

export async function advisory({ repo, platform, checkout, upstreamDir = null, timeoutMs = 30000 }, captureOptions = {}) {
  const declaration = declarations().find(d => d.repo === repo && d.platform === platform);
  if (!declaration) throw new Error('not_a_policy_lane');
  const receipt = {
    schema: 1, mode: 'advisory', authority: 'supplementary_static_analysis_only', repo, platform,
    target_revision: sourceRevision(checkout), source_binding: 'captured_bytes_digest; HEAD is context, not export freshness or artifact identity', policy_sha256: digest,
    upstream: { revision: upstream.revision, version_label: upstream.version_label, manifest_sha256: sha256(readFileSync(new URL('./upstream.json', import.meta.url))), license: upstream.license, verification: upstreamDir ? verifyUpstream(upstreamDir) : { status: 'unknown', reason: 'upstream_not_supplied' } },
    status: 'unknown', reason: 'license_hold', readiness: 'unknown', store_applicability: 'unknown', findings: [],
    execution: { isolation: 'not_started', exit_code: null, signal: null, stdout: '', stderr: '', timeout_ms: timeoutMs, failure: 'license_hold' },
    effect: { blocks_build: false, uploads: false, versions: false, compliance_state_changed: false }
  };
  const scratch = mkdtempSync(join(tmpdir(), 'compliance-advisory-'));
  try {
    receipt.inventory = inventoryLane(checkout, declaration, join(scratch, 'sources'), captureOptions);
    // A source change, not an env/CLI override, and independent legal/security review are required to lift this hold.
    if (upstream.license_hold) return receipt;
    if (receipt.upstream.verification.status !== 'verified') { receipt.reason = receipt.upstream.verification.reason; return receipt; }
    if (receipt.inventory.coverage !== 'native_candidate') { receipt.reason = 'native_coverage_missing'; return receipt; }
    const tool = join(scratch, 'tool');
    for (const path of Object.keys(upstream.files)) {
      const bytes = readRegular(join(upstreamDir, path));
      if (sha256(bytes) !== upstream.files[path]) { receipt.reason = 'upstream_changed'; return receipt; }
      mkdirSync(dirname(join(tool, path)), { recursive: true, mode: 0o700 });
      writeFileSync(join(tool, path), bytes, { mode: 0o400, flag: 'wx' });
    }
    receipt.execution = await runIsolated({ tool, sources: join(scratch, 'sources'), timeoutMs });
    Object.assign(receipt, parseReport(receipt.execution, platform, receipt.inventory.coverage));
    return receipt;
  } finally { rmSync(scratch, { force: true, recursive: true }); }
}

// `node` is the running Node's version, a seam so both answers are tested on every Node leg (check.yml runs 24 and 26).
export async function main(args, { stdout = process.stdout, stderr = process.stderr, node = process.versions.node } = {}) {
  try {
    if (Number(String(node).split('.')[0]) !== 24) throw new Error('node24_required');
    const [command, ...rest] = args;
    if (command === 'declarations' && rest.length === 0) stdout.write(`${JSON.stringify(declarations(), null, 2)}\n`);
    else if (command === 'verify-upstream' && rest.length === 1) stdout.write(`${JSON.stringify(verifyUpstream(resolve(rest[0])), null, 2)}\n`);
    else if (command === 'advisory' && [3, 4].includes(rest.length)) stdout.write(`${JSON.stringify(await advisory({ repo: rest[0], platform: rest[1], checkout: resolve(rest[2]), upstreamDir: rest[3] ? resolve(rest[3]) : null }), null, 2)}\n`);
    else throw new Error('usage');
    // Unknown and critical findings never become a device/beta build gate.
    return 0;
  } catch {
    stdout.write(`${JSON.stringify({ schema: 1, mode: 'advisory', status: 'unknown', reason: 'invalid_invocation_or_input', readiness: 'unknown', store_applicability: 'unknown', effect: { blocks_build: false, uploads: false, versions: false, compliance_state_changed: false } })}\n`);
    stderr.write('compliance advisory: invalid invocation or unavailable input; result unknown\n');
    return 0;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
