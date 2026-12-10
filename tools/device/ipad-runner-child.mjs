// Internal runner watchdog: parent death must stop its exact xcodebuild group.
import { spawnSync } from 'node:child_process';
import { alive, command, fail, guarded, leaseFence } from './ipad-safety.mjs';

import { isEntry } from '../ci/lib/entry.mjs';
export async function runnerChild(args, { env = process.env, platform = process.platform, run = command } = {}) {
  const parent = JSON.parse(env.HUB_IPAD_SUPERVISOR ?? 'null');
  const lease = leaseFence({ env, platform });
  const fence = { check: () => {
    lease.check();
    if (process.ppid !== parent?.pid || !alive(parent)) fail('runner supervisor ended, was reparented or PID was reused');
  } };
  return guarded(fence, signal => run('xcodebuild', args, { env, signal, detached: false, group: process.pid, timeout: Math.max(1, Date.parse(lease.check().expires_at) - Date.now() - 5000), onOutput: text => process.stdout.write(text) }));
}
if (isEntry(import.meta.url)) {
  // Only the supervisor's detached child may own this group: never kill a login
  // shell's group if someone invokes this internal entrypoint by hand.
  const pgid = spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 5000 });
  const parent = JSON.parse(process.env.HUB_IPAD_SUPERVISOR ?? 'null');
  if (pgid.status !== 0 || Number(pgid.stdout.trim()) !== process.pid || parent?.pid !== process.ppid) {
    console.error('REFUSED: runner watchdog requires its detached supervisor child process group');
    process.exitCode = 1;
  } else runnerChild(process.argv.slice(2)).catch(error => { console.error(`RUNNER STOPPED: ${error.message}`); process.exitCode = 1; });
}
