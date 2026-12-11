// Native macOS process identity for iPad authority only. Other hub locks retain
// their existing processStart format and compatibility. Compilation fails closed.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MAC_IDENTITY_SOURCE = `
#include <libproc.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <errno.h>
#include <limits.h>
int main(int argc, char **argv) {
  char *end = NULL;
  if (argc != 2) return 2;
  errno = 0;
  long n = strtol(argv[1], &end, 10);
  if (errno || !end || *end || n <= 0 || n > INT_MAX) return 2;
  struct proc_bsdinfo p = {0};
  int got = proc_pidinfo((int)n, PROC_PIDTBSDINFO, 0, &p, sizeof(p));
  if (got != (int)sizeof(p) || p.pbi_pid != (uint32_t)n || !p.pbi_start_tvsec || p.pbi_start_tvusec >= 1000000) return 1;
  printf("%u %llu %llu\\n", p.pbi_status, (unsigned long long)p.pbi_start_tvsec, (unsigned long long)p.pbi_start_tvusec);
  return 0;
}
`;
let helper;
let attempted = false;
function nativeHelper() {
  if (attempted) return helper;
  attempted = true;
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), 'ipad-proc-'));
    const binary = join(dir, 'identity');
    const cc = spawnSync('/usr/bin/xcrun', ['clang', '-std=c11', '-O2', '-Wall', '-Werror', '-x', 'c', '-', '-o', binary], { input: MAC_IDENTITY_SOURCE, encoding: 'utf8', timeout: 30_000 });
    if (cc.error || cc.status !== 0) { rmSync(dir, { recursive: true, force: true }); return null; }
    helper = binary;
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
    return helper;
  } catch { if (dir) rmSync(dir, { recursive: true, force: true }); return null; }
}
export function macObservation(pid, { helperPath = nativeHelper, run = spawnSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return null;
  try {
    const binary = helperPath();
    if (!binary) return null;
    const result = run(binary, [String(pid)], { encoding: 'utf8', timeout: 5000 });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
    const match = result.stdout.match(/^([1-6]) ([1-9][0-9]*) (0|[1-9][0-9]{0,5})\n$/);
    if (!match) return null;
    return { status: Number(match[1]), start: `mac:${match[2]}:${match[3]}` };
  } catch { return null; }
}
