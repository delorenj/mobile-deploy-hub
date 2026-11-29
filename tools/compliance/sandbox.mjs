import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from './inventory.mjs';

export const LIMIT = 32768;
export const cleanEnv = () => ({ PATH: '/usr/bin:/bin', HOME: '/home/scanner', TMPDIR: '/tmp', LANG: 'C', LC_ALL: 'C', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' });

// Only protocol tokens survive. Scanner prose/file excerpts may contain source secrets.
export function sanitizedStream(text) {
  return text.split('\n').flatMap(line => {
    const m = line.match(/^\s*\[(CRITICAL|HIGH|MEDIUM)\]\s+([A-Z][A-Z0-9-]{0,99})(?:\s|$)/);
    if (m) return [`[${m[1]}] ${m[2]}`];
    if (/^Summary\. critical=\d{1,6} high=\d{1,6} medium=\d{1,6}$/.test(line)) return [line];
    const c = line.match(/^Coverage\. (complete|incomplete) ios=([01]) android=([01]) web=([01])(?: reason=.*)?$/);
    return c ? [`Coverage. ${c[1]} ios=${c[2]} android=${c[3]} web=${c[4]}`] : [];
  }).join('\n');
}

export function parseReport(result, platform, coverage) {
  const text = `${result.stdout}\n${result.stderr}`;
  const summaries = [...text.matchAll(/^Summary\. critical=(\d+) high=(\d+) medium=(\d+)$/gm)];
  const coverages = [...text.matchAll(/^Coverage\. (complete|incomplete) ios=([01]) android=([01]) web=([01])(?: reason=.*)?$/gm)];
  const findings = [...text.matchAll(/^\s*\[(CRITICAL|HIGH|MEDIUM)\]\s+([A-Z][A-Z0-9-]{0,99})(?:\s|$)/gm)].map(m => ({ severity: m[1].toLowerCase(), id: m[2] }));
  let reason = result.failure;
  if (!reason && (![0, 2].includes(result.exit_code) || summaries.length !== 1 || coverages.length !== 1)) reason = 'malformed_or_failed_scan';
  if (!reason) {
    const s = summaries[0], c = coverages[0];
    const counts = ['critical', 'high', 'medium'].map(v => findings.filter(f => f.severity === v).length);
    if (findings.some(f => /(?:UNAVAILABLE|UNREADABLE|UNREAD)$/.test(f.id))) reason = 'dependency_or_input_unavailable';
    else if (counts.some((n, i) => n !== Number(s[i + 1])) || (Number(s[1]) > 0) !== (result.exit_code === 2)) reason = 'inconsistent_report';
    else if (coverage !== 'native_candidate' || c[1] !== 'complete' || c[platform === 'ios' ? 2 : 3] !== '1') reason = 'native_coverage_missing';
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
      let stdout = '', stderr = '', done = false;
      const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already reaped */ } };
      const timer = setTimeout(() => { result.failure = 'timeout'; kill(); }, timeoutMs);
      const collect = key => chunk => {
        result[`${key}_bytes`] += chunk.length;
        if (result[`${key}_bytes`] > LIMIT) { result.failure ??= 'output_limit'; kill(); return; }
        if (key === 'stdout') stdout += chunk.toString('utf8'); else stderr += chunk.toString('utf8');
      };
      child.stdout.on('data', collect('stdout')); child.stderr.on('data', collect('stderr'));
      const finish = () => {
        if (done) return;
        done = true; clearTimeout(timer);
        result.stdout_sha256 = sha256(stdout); result.stderr_sha256 = sha256(stderr);
        result.stdout = sanitizedStream(stdout); result.stderr = sanitizedStream(stderr);
        resolve();
      };
      child.on('error', () => { result.failure = 'sandbox_spawn_failed'; finish(); });
      child.on('close', (code, signal) => {
        result.exit_code = code; result.signal = signal;
        // bwrap cannot exec at all with status 1; do not assert a working sandbox from its presence.
        if (code === 1 && !stdout) result.failure ??= 'sandbox_or_tool_failure';
        result.isolation = result.failure === 'sandbox_spawn_failed' ? 'not_started' : result.failure === 'sandbox_or_tool_failure' ? 'requested_not_confirmed' : 'bwrap_namespaces';
        finish();
      });
    });
    return result;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
