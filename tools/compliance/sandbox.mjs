import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from './inventory.mjs';

export const LIMIT = 32768;
export const cleanEnv = () => ({ PATH: '/usr/bin:/bin', HOME: '/home/scanner', TMPDIR: '/tmp', LANG: 'C', LC_ALL: 'C', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' });

// Validate protocol-looking raw lines before redaction: malformed duplicates must not disappear.
// Dotted numeric guideline segments occur in the pinned guard's IDs.
const findingLine = /^[ \t]*\[(CRITICAL|HIGH|MEDIUM)\][ \t]+([A-Z][A-Z0-9]*(?:[-.][A-Z0-9]+)*)(?:[ \t].*)?$/;
const summaryLine = /^Summary\. critical=(\d{1,6}) high=(\d{1,6}) medium=(\d{1,6})$/;
const coverageLine = /^Coverage\. (complete|incomplete) ios=([01]) android=([01]) web=([01])(?: reason=.*)?$/;
export function inspectProtocol(text) {
  const retained = [], summaries = [], coverages = [], findings = [];
  let invalid = false;
  for (const line of text.split('\n')) {
    let m;
    if (/^[ \t]*Summary\b/.test(line)) {
      m = line.match(summaryLine);
      if (!m) invalid = true; else { summaries.push(m); retained.push(line); }
    } else if (/^[ \t]*Coverage\b/.test(line)) {
      m = line.match(coverageLine);
      if (!m) invalid = true; else { coverages.push(m); retained.push(`Coverage. ${m[1]} ios=${m[2]} android=${m[3]} web=${m[4]}`); }
    } else if (/^[ \t]*\[/.test(line)) {
      m = line.match(findingLine);
      if (!m || m[2].length > 100) invalid = true;
      else { findings.push({ severity: m[1].toLowerCase(), id: m[2] }); retained.push(`[${m[1]}] ${m[2]}`); }
    }
  }
  return { invalid, summaries, coverages, findings, sanitized: retained.join('\n') };
}
export const sanitizedStream = text => inspectProtocol(text).sanitized;

export function parseReport(result, platform, coverage) {
  const { invalid, summaries, coverages, findings } = inspectProtocol(`${result.stdout}\n${result.stderr}`);
  let reason = result.failure;
  if (!reason && (invalid || result.protocol_invalid)) reason = 'invalid_protocol';
  if (!reason && (![0, 2].includes(result.exit_code) || summaries.length !== 1 || coverages.length !== 1)) reason = 'malformed_or_failed_scan';
  if (!reason) {
    const s = summaries[0], c = coverages[0];
    const counts = ['critical', 'high', 'medium'].map(v => findings.filter(f => f.severity === v).length);
    if (findings.some(f => /(?:UNAVAILABLE|UNREADABLE|UNREAD)$/.test(f.id))) reason = 'dependency_or_input_unavailable';
    else if (counts.some((n, i) => n !== Number(s[i + 1])) || (Number(s[1]) > 0) !== (result.exit_code === 2)) reason = 'inconsistent_report';
    else if (!['ios', 'android'].includes(platform) || coverage !== 'native_candidate' || c[1] !== 'complete' || c[platform === 'ios' ? 2 : 3] !== '1') reason = 'native_coverage_missing';
  }
  return { status: reason ? 'unknown' : findings.length ? 'findings' : 'no_findings', reason: reason ?? null, findings, readiness: 'unknown', store_applicability: 'unknown' };
}

// No source checkout, HOME, /etc, host /tmp or network is mounted. An unavailable namespace is unknown.
export async function runIsolated({ tool, sources, command = ['/bin/bash', '/tool/agent-os/hooks/app-store-compliance-guard.sh', '/source'], timeoutMs = 30000, bwrap = '/usr/bin/bwrap' }) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error('invalid_timeout');
  const result = { exit_code: null, signal: null, failure: null, stdout: '', stderr: '', stdout_bytes: 0, stderr_bytes: 0, isolation: 'not_started', timeout_ms: timeoutMs };
  if (process.platform !== 'linux' || bwrap !== '/usr/bin/bwrap' || !existsSync(bwrap)) return { ...result, failure: 'sandbox_unavailable' };
  const scratch = mkdtempSync(join(tmpdir(), 'compliance-run-'));
  const env = cleanEnv();
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv'];
  for (const p of ['/usr/bin', '/usr/lib', '/lib', '/lib64']) if (existsSync(p)) args.push('--ro-bind', p, p);
  args.push('--symlink', 'usr/bin', '/bin', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/home', '--dir', '/home/scanner', '--tmpfs', '/work', '--ro-bind', tool, '/tool', '--ro-bind', sources, '/source', '--chdir', '/work');
  for (const [k, v] of Object.entries(env)) args.push('--setenv', k, v);
  args.push('--', ...command);
  try {
    await new Promise(resolve => {
      const child = spawn(bwrap, args, { cwd: scratch, env: {}, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      const streams = { stdout: [], stderr: [] }, captured = { stdout: 0, stderr: 0 };
      let done = false;
      const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already reaped */ } };
      const timer = setTimeout(() => { result.failure = 'timeout'; kill(); }, timeoutMs);
      const collect = key => chunk => {
        result[`${key}_bytes`] += chunk.length;
        const prefix = chunk.subarray(0, LIMIT - captured[key]);
        if (prefix.length) { streams[key].push(prefix); captured[key] += prefix.length; }
        if (result[`${key}_bytes`] > LIMIT) { result.failure ??= 'output_limit'; kill(); }
      };
      child.stdout.on('data', collect('stdout')); child.stderr.on('data', collect('stderr'));
      const finish = () => {
        if (done) return;
        done = true; clearTimeout(timer);
        result.protocol_invalid = false;
        for (const key of ['stdout', 'stderr']) {
          const bytes = Buffer.concat(streams[key]);
          result[`${key}_sha256`] = sha256(bytes);
          let text;
          try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
          catch { result.protocol_invalid = true; text = ''; }
          const protocol = inspectProtocol(text);
          result.protocol_invalid ||= protocol.invalid;
          result[key] = protocol.sanitized;
        }
        resolve();
      };
      child.on('error', () => { result.failure = 'sandbox_spawn_failed'; finish(); });
      child.on('close', (code, signal) => {
        result.exit_code = code; result.signal = signal;
        // bwrap cannot exec at all with status 1; do not assert a working sandbox from its presence.
        if (code === 1 && !result.stdout_bytes) result.failure ??= 'sandbox_or_tool_failure';
        result.isolation = result.failure === 'sandbox_spawn_failed' ? 'not_started' : result.failure === 'sandbox_or_tool_failure' ? 'requested_not_confirmed' : 'bwrap_namespaces';
        finish();
      });
    });
    return result;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
