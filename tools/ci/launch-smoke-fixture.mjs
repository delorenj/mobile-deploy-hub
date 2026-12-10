// Hermetic AndroidRuntime and ActivityManager records used at caller boundaries.
import { launchSmoke } from './lib/launch-smoke.mjs';
import { DUMPS } from './lib/adb.mjs';

export function immediateFatalSmoke(exception = 'java.lang.VerifyError: rejected class') {
  return async ({ id, pkg, user }) => {
    const selected = user ?? 0;
    const uid = selected * 100000 + 10123;
    let events = 0, crashes = 0, foreground = 0, clock = 0;
    const adb = { smokeCall(_id, args) {
      const cmd = args.join(' ');
      if (cmd === 'shell am get-current-user') return String(selected);
      if (cmd === DUMPS.resumed.join(' ')) { foreground++; return `topResumedActivity=ActivityRecord{ab u${selected} com.launcher/.Home t1}`; }
      if (cmd.includes('resolve-activity')) return `${pkg}/.Main`;
      if (cmd.includes('list packages -U')) return `package:${pkg} uid:${uid}`;
      if (cmd.startsWith('logcat -b events')) return ++events === 1 ? '' : `1700000001.000 1000 200 200 I am_proc_start: [${selected},42,${uid},${pkg},activity,{${pkg}/.Main}]`;
      if (cmd.startsWith('logcat -b crash')) return ++crashes === 1 ? '' : [`1700000001.000 ${uid} 42 42 E AndroidRuntime: FATAL EXCEPTION: main`, `1700000001.001 ${uid} 42 42 E AndroidRuntime: Process: ${pkg}, PID: 42`, `1700000001.002 ${uid} 42 42 E AndroidRuntime: ${exception}`].join('\n');
      if (cmd.includes('am start')) return cmd.includes(`${pkg}/.Main`) ? 'Status: timeout' : 'Status: ok';
      throw new Error(`unexpected smoke operation ${cmd}`);
    } };
    return launchSmoke({ adb, id, pkg, user: selected, now: () => clock, sleep: async ms => { clock += ms; } });
  };
}
