// Shared post-install Android launch proof. All operations use the same createAdb instance and device.
// Never clear logcat: compare snapshots, and refuse proof if the crash ring rotated beyond the baseline.
import { performance } from 'node:perf_hooks';
import { setTimeout as sleepDefault } from 'node:timers/promises';
import { DUMPS, parseActivityProcess, parseMainPid, phoneWord } from './adb.mjs';

export const observationMs = 8000;
export const smokeOperationMs = 8000;
export const smokeMaximumMs = 60000;
const componentPattern = /^[A-Za-z][\w.]*\/[A-Za-z0-9_.$]+$/;
const pkgPattern = /^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/;
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 250);
const updateScreen = foreground => foreground?.component === 'com.android.systemui/.PackageUpdateActivity' || foreground?.component === 'com.android.systemui/com.android.systemui.PackageUpdateActivity';
const updateWaitMs = 10000;
const fault = reason => Object.assign(new Error(`launch smoke: ${reason}`), { stage: 'verify' });

const resumedRecord = output => /\b(?:topResumedActivity|mResumedActivity)[=:]\s*ActivityRecord\{\S+\s+u(\d+)\s+([A-Za-z][\w.]*\/[A-Za-z0-9_.$]+)(?:\s+t(-?\d+))?/.exec(output ?? '');

export function foregroundOf(output) {
  const match = resumedRecord(output);
  return match ? { user: Number(match[1]), component: match[2] } : null;
}

// A snapshot is safe only when the previous tail can still be found in order. It can be empty.
export function newLogLines(before, after) {
  const old = before.split(/\r?\n/).filter(Boolean);
  const fresh = after.split(/\r?\n/).filter(Boolean);
  if (!old.length) return fresh;
  for (let n = Math.min(old.length, fresh.length); n > 0; n--) {
    if (old.slice(-n).every((line, index) => line === fresh[index])) return fresh.slice(n);
  }
  throw fault('crash log rotated or became unavailable during observation');
}

// logcat -v epoch,uid: only a fatal record from the installed UID and exact process name counts.
export function firstCrash(lines, pkg, uid, expectedPid = null) {
  let current = null;
  for (const line of lines) {
    const match = /^\s*\d+(?:\.\d+)?\s+(\S+)\s+(\d+)\s+\d+\s+\w\s+AndroidRuntime\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, owner, pid, message] = match;
    const userId = /^u(\d+)_a(\d+)$/.exec(owner);
    const parsedUid = /^\d+$/.test(owner) ? Number(owner) : userId ? Number(userId[1]) * 100000 + 10000 + Number(userId[2]) : NaN;
    if (parsedUid !== uid || (expectedPid !== null && String(expectedPid) !== pid)) continue;
    if (/^FATAL EXCEPTION:/.test(message)) {
      if (current && (current.process === true || (current.process === null && expectedPid !== null))) return { pid: Number(current.pid), unreadable: true };
      current = { pid, process: null }; continue;
    }
    if (!current || current.pid !== pid) continue;
    const process = /^Process:\s*([^,]+),\s*PID:\s*(\d+)/.exec(message);
    if (process) { current.process = process[1] === pkg && process[2] === pid; continue; }
    if (current.process) {
      const text = message.trim();
      if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?::.*)?$/.test(text) && !/^(?:at |Caused by:|Suppressed:)/.test(text)) return { pid: Number(pid), exception: oneLine(text) };
      if (text) return { pid: Number(pid), unreadable: true };
    }
  }
  return current && (current.process === true || (current.process === null && expectedPid !== null)) ? { pid: Number(current.pid), unreadable: true } : null;
}

const fatalFault = crash => crash.unreadable ? fault('attributable fatal exception has no readable throwable header') : Object.assign(fault(crash.exception), { crashed: true, exception: crash.exception });
const componentOf = value => {
  const text = value.trim();
  if (text.startsWith('{') || text.endsWith('}')) {
    if (!/^\{[^{}]+\}$/.test(text)) return null;
    return text.slice(1, -1);
  }
  return text;
};

// AOSP EventLogTags 30014: user, pid, uid, process, hosting type, component.
// https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/services/core/java/com/android/server/am/EventLogTags.logtags
// ProcessList emits this when ActivityManager starts the process for its hosting activity.
export function activityStarts(lines, { user, uid, pkg, component }) {
  const full = value => value.replace(/\/\./, `/${pkg}.`);
  const found = [];
  for (const line of lines) {
    const match = /\bam_proc_start\s*:\s*\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([^,\]]+)\s*,\s*([^,\]]+)\s*,\s*([^,\]]+)\s*\]/.exec(line);
    if (!match) continue;
    const [, eventUser, pid, eventUid, process, type, name] = match;
    const candidate = componentOf(name);
    if (candidate && componentPattern.test(candidate) && Number(eventUser) === user && Number(eventUid) === uid && process.trim() === pkg && type.trim() === 'activity' && full(candidate) === full(component) && Number(pid) > 0) found.push(pid);
  }
  return [...new Set(found)];
}

// Match a created activity to the exact record observed on top after dispatch.
function interruptedActivity(lines, { user, pkg, component, record, task }) {
  if (!record || !Number.isSafeInteger(task)) return false;
  const full = value => value.replace(/\/\./, `/${pkg}.`);
  const created = new Set();
  const finished = new Set();
  for (const line of lines) {
    const match = /\b(?:wm|am)_(create|finish)_activity\s*:\s*\[\s*(\d+)\s*,\s*(-?\d+)\s*,\s*(\d+)\s*,\s*([^,\]]+)\s*,\s*([^,\]]+)(?:,[^\]]*)?\]/.exec(line);
    if (!match) continue;
    const [, kind, eventUser, token, eventTask, name, reason] = match;
    const candidate = componentOf(name);
    if (Number(eventUser) !== user || !candidate || full(candidate) !== full(component)) continue;
    const key = `${token}:${eventTask}`;
    if (kind === 'create') created.add(key);
    else if (created.has(key) && /^(?:back|clear-task-all)$/.test(reason.trim())) finished.add(key);
  }
  const target = `${record}:${task}`;
  return created.size === 1 && created.has(target) && finished.has(target);
}

function foregroundIdentity(output, user, component) {
  const match = resumedRecord(output);
  if (!match || Number(match[1]) !== user || match[2] !== component || !/^[0-9a-f]+$/i.test(match[0].match(/ActivityRecord\{(\S+)/)?.[1] ?? '')) return null;
  const task = foregroundTaskOf(output);
  if (task === null) return null;
  const hex = match[0].match(/ActivityRecord\{([0-9a-f]+)/i)[1];
  const token = BigInt(`0x${hex}`);
  if (token > 0xffffffffn) return null;
  // Android writes System.identityHashCode as a signed Java int.
  return { record: String(BigInt.asIntN(32, token)), task };
}

const refused = output => /\b(?:Error|Exception|Permission Denial|SecurityException)\b/i.test(output);

// The task id on the same resumed record foregroundOf reads (`ActivityRecord{<hash> u<user> <component> t<task>}`), or null when that
// record carries none or a negative one: a task read off another line could belong to another component.
export function foregroundTaskOf(output) {
  const task = resumedRecord(output)?.[3];
  return task !== undefined && Number(task) >= 0 ? Number(task) : null;
}

// Put the phone back the way the smoke found it. The exact resumed component comes first. The shell cannot start an activity its app
// does not export (Amazon's com.amazon.mShop.navigation.MainActivity: SecurityException, GIB run 48704271797 attempt 2), so when the
// exact start is refused, the prior app's launcher activity is started with FLAG_ACTIVITY_NEW_TASK (0x10000000) alone: when a task
// for it is already running, Android brings that task to the front in the state it was last in and starts nothing. Never
// RESET_TASK_IF_NEEDED, which lets clearTaskOnLaunch / finishOnTaskLaunch apps drop screens from the user's task. That counts only when the prior task itself, the same task id, is back on top. It is never tried when the prior app is
// the app under smoke (the smoke's own launch would read as restored), nor when the prior record carries no task id. Every call
// stays inside `deadline` (an absolute now() value), so the cleanup cannot outlive the smoke's overall budget.
export function restoreForeground(adb, id, foreground, { pkg = null, priorTask = null, now = () => performance.now(), deadline = Infinity } = {}) {
  const call = args => {
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error('restoration deadline exceeded');
    return adb.smokeCall(id, args, Math.max(1, Math.min(smokeOperationMs, Math.floor(remaining))));
  };
  const user = ['--user', String(foreground.user)];
  const top = () => call(DUMPS.resumed);
  let exactError;
  try {
    const restored = call(['shell', 'am', 'start', '-W', ...user, '-n', phoneWord(foreground.component)]);
    if (refused(restored)) throw new Error(oneLine(restored));
    const seen = foregroundOf(top());
    if (!seen || seen.user !== foreground.user || seen.component !== foreground.component) throw new Error('foreground readback differs');
    return 'exact';
  } catch (error) { exactError = oneLine(error?.message ?? error); }
  const prior = foreground.component.split('/')[0];
  try {
    if (!pkgPattern.test(prior)) throw new Error('prior package unreadable');
    if (prior === pkg) throw new Error('prior app is the app under smoke');
    if (!Number.isSafeInteger(priorTask)) throw new Error('prior task unknown');
    const launcher = call(['shell', 'cmd', 'package', 'resolve-activity', '--brief', ...user, '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', prior]).trim().split(/\r?\n/).pop();
    if (!componentPattern.test(launcher ?? '') || !launcher.startsWith(`${prior}/`)) throw new Error('prior app has no launcher');
    const restored = call(['shell', 'am', 'start', '-W', ...user, '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-f', '0x10000000', '-n', phoneWord(launcher)]);
    if (refused(restored)) throw new Error(oneLine(restored));
    const dump = top();
    const seen = foregroundOf(dump);
    if (!seen || seen.user !== foreground.user || seen.component.split('/')[0] !== prior || foregroundTaskOf(dump) !== priorTask) throw new Error('prior task is not back on top');
    return 'launcher';
  } catch (error) {
    throw new Error(`${exactError}; launcher fallback: ${oneLine(error?.message ?? error)}`);
  }
}

export async function launchSmoke({ adb, id, pkg, user = null, now = () => performance.now(), sleep = sleepDefault, beforeDispatch = () => {} }) {
  if (!pkgPattern.test(pkg ?? '')) throw fault('invalid package');
  let foreground = null;
  let priorTask = null;
  let launched = false;
  let resultError = null;
  const started = now();
  const deadline = started + smokeMaximumMs - 2 * smokeOperationMs - 500;
  const call = args => {
    const remaining = deadline - now();
    if (remaining <= 0) throw fault('overall deadline exceeded');
    return adb.smokeCall(id, args, Math.max(1, Math.min(smokeOperationMs, Math.floor(remaining))));
  };
  try {
    const readUser = () => {
      const raw = call(['shell', 'am', 'get-current-user']).trim();
      if (!/^\d+$/.test(raw)) throw fault('Android user unavailable');
      return Number(raw);
    };
    const selected = user === null ? readUser() : user;
    if (!Number.isSafeInteger(selected) || selected < 0) throw fault('Android user unavailable');
    const active = readUser();
    if (selected !== active) throw Object.assign(fault(`Android user ${selected} is not foreground; will not switch user`), { deferred: true });
    let activities = call(DUMPS.resumed);
    const updateDeadline = Math.min(deadline, now() + updateWaitMs);
    while (updateScreen(foregroundOf(activities))) {
      const left = updateDeadline - now();
      if (left <= 0) throw Object.assign(fault('package update screen did not finish; launch proof deferred'), { deferred: true });
      await sleep(Math.min(500, left));
      activities = call(DUMPS.resumed);
    }
    foreground = foregroundOf(activities);
    priorTask = foregroundTaskOf(activities);
    if (!foreground) {
      // A locked or sleeping phone has no resumed activity, and a launch would land behind the keyguard. That is the
      // phone's normal state, not a bad build: the install is already proven by readback, so the launch proof waits.
      const asleep = /\bisSleeping=true\b/.test(activities);
      const locked = /\b(?:isKeyguardShowing|mDreamingLockscreen)=true\b/.test(call(DUMPS.keyguard));
      if (asleep || locked) throw Object.assign(fault(`device is ${locked ? 'locked' : 'asleep'}; launch proof deferred`), { deferred: true });
    }
    if (!foreground || foreground.user !== selected || !componentPattern.test(foreground.component)) throw fault('prior foreground unavailable for selected user');
    const resolved = call(['shell', 'cmd', 'package', 'resolve-activity', '--brief', '--user', String(selected), '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', pkg]).trim().split(/\r?\n/).pop();
    if (!componentPattern.test(resolved ?? '') || !resolved.startsWith(`${pkg}/`)) throw fault('package has no resolvable launcher');
    const packageLine = call(['shell', 'cmd', 'package', 'list', 'packages', '-U', '--user', String(selected), pkg]).split(/\r?\n/).find(line => line.startsWith(`package:${pkg} `));
    const uid = Number(/\buid:(\d+)\b/.exec(packageLine ?? '')?.[1]);
    if (!Number.isSafeInteger(uid) || uid < 10000 || Math.floor(uid / 100000) !== selected) throw fault('package UID unavailable for selected user');
    const snapshot = () => call(['logcat', '-b', 'crash', '-d', '-v', 'epoch', '-v', 'uid']);
    const baseline = snapshot();
    const crashDelta = after => {
      const lines = newLogLines(baseline, after);
      if (lines.some(line => /\bF\s+(?:libc|DEBUG)\s*:|\b(?:Fatal signal|Abort message:|signal \d+ \(SIG)/i.test(line))) throw fault('native fatal or ambiguous crash evidence during launch');
      return lines;
    };
    const eventSnapshot = () => call(['logcat', '-b', 'events', '-d', '-v', 'epoch', 'am_proc_start:I', 'am_create_activity:I', 'am_finish_activity:I', 'wm_create_activity:I', 'wm_finish_activity:I', '*:S']);
    beforeDispatch();
    const eventBaseline = eventSnapshot();
    launched = true;
    let startResult = '';
    let startError = null;
    try { startResult = call(['shell', 'am', 'start', '-W', '--user', String(selected), '-n', phoneWord(resolved)]); } catch (error) { startError = error; }
    const starts = activityStarts(newLogLines(eventBaseline, eventSnapshot()), { user: selected, uid, pkg, component: resolved });
    const crashLines = crashDelta(snapshot());
    let launchRecord = null;
    const deferInterruption = async () => {
      await sleep(500);
      const events = newLogLines(eventBaseline, eventSnapshot());
      const crashes = crashDelta(snapshot());
      if (!interruptedActivity(events, { user: selected, pkg, component: resolved, ...launchRecord })) return;
      // Crash-buffer content is not necessarily Java: native tombstones, partial
      // records and unknown formats cannot establish absence of a crash.
      if (crashes.length) throw fault('crash evidence is ambiguous after interrupted launch');
      throw Object.assign(fault('launched activity interrupted by back or clear-task-all; launch proof deferred'), { deferred: true });
    };
    if (starts.length > 1) throw fault('multiple launched process starts are ambiguous');
    if (starts.length === 1) {
      const crash = firstCrash(crashLines, pkg, uid, starts[0]);
      if (crash) throw fatalFault(crash);
    }
    if (startError) throw startError;
    if (!/^Status:\s*ok\s*$/mi.test(startResult) || /\b(?:Error|Exception|Permission Denial|SecurityException)\b/i.test(startResult)) throw fault(`launcher refused or did not report success: ${oneLine(startResult) || 'empty output'}`);
    const focusedDump = call(DUMPS.resumed);
    const focused = foregroundOf(focusedDump);
    launchRecord = foregroundIdentity(focusedDump, selected, resolved);
    if (!focused || focused.user !== selected || focused.component !== resolved) {
      const lateStarts = activityStarts(newLogLines(eventBaseline, eventSnapshot()), { user: selected, uid, pkg, component: resolved });
      const lateLines = crashDelta(snapshot());
      if (lateStarts.length === 1) {
        const crash = firstCrash(lateLines, pkg, uid, lateStarts[0]);
        if (crash) throw fatalFault(crash);
      }
      await deferInterruption();
      throw fault('launched activity is not the foreground activity');
    }
    // Join ActivityManager's package main PID to the launched activity's own host and the later pidof observation.
    const launchedPid = parseMainPid(call(DUMPS.processes(pkg)), pkg, selected);
    if (!launchedPid) { await deferInterruption(); throw fault('package main process PID unavailable or ambiguous'); }
    const host = parseActivityProcess(call(DUMPS.launched), resolved, selected);
    if (!host) { await deferInterruption(); throw fault('launched activity process identity unavailable'); }
    if (host.process !== pkg) throw fault(`launched activity runs in process ${host.process}, not the package's main process; launch proof unavailable`);
    if (host.pid !== launchedPid) throw fault('launched process exited or was replaced');
    if (starts.length === 1 && starts[0] !== launchedPid) throw fault('launched process exited or was replaced');
    const initialCrash = firstCrash(crashLines, pkg, uid, launchedPid);
    if (initialCrash) throw fatalFault(initialCrash);
    const end = now() + observationMs;
    let identity = null;
    do {
      const next = snapshot();
      const crash = firstCrash(crashDelta(next), pkg, uid, launchedPid);
      if (crash) throw fatalFault(crash);
      let pids;
      try { pids = call(['shell', 'pidof', pkg]).trim().split(/\s+/).filter(Boolean); }
      catch { pids = []; }
      if (pids.length !== 1 || !/^\d+$/.test(pids[0])) {
        await sleep(500);
        const late = firstCrash(crashDelta(snapshot()), pkg, uid, launchedPid);
        if (late) throw fatalFault(late);
        await deferInterruption();
        throw fault('launch process missing or ambiguous');
      }
      const pid = pids[0];
      if (pid !== launchedPid) throw fault('launch process exited or was replaced');
      const proc = call(['shell', 'cat', `/proc/${pid}/status`, `/proc/${pid}/stat`]);
      const actualUid = Number(/^Uid:\s+(\d+)/m.exec(proc)?.[1]);
      const stat = /^\d+\s+\(.+\)\s+(.+)$/m.exec(proc)?.[1]?.split(/\s+/);
      const startTime = stat?.[19];
      if (actualUid !== uid || !/^\d+$/.test(startTime ?? '')) throw fault('launch process identity unavailable or belongs to another user');
      const current = `${pid}:${startTime}`;
      if (identity && identity !== current) throw fault('launch process exited or was replaced');
      identity = current;
      const left = end - now();
      if (left <= 0) {
        const finalCrash = firstCrash(crashDelta(snapshot()), pkg, uid, launchedPid);
        if (finalCrash) throw fatalFault(finalCrash);
        const events = newLogLines(eventBaseline, eventSnapshot());
        if (interruptedActivity(events, { user: selected, pkg, component: resolved, ...launchRecord })) await deferInterruption();
        break;
      }
      await sleep(Math.min(500, left));
    } while (true);
  } catch (error) {
    resultError = error?.stage === 'verify' ? error : fault(oneLine(error?.message ?? error));
  } finally {
    if (launched && foreground) {
      try {
        restoreForeground(adb, id, foreground, { pkg, priorTask, now, deadline: started + smokeMaximumMs });
      } catch (error) {
        const reason = `foreground restoration failed: ${oneLine(error?.message ?? error)}`;
        if (resultError) {
          resultError.message += `; ${reason}`;
          delete resultError.deferred;
          if (resultError.crashed) resultError.exception = `${resultError.exception}; ${reason}`;
        }
        else resultError = fault(reason);
      }
    }
  }
  if (resultError) throw resultError;
  return { status: 'passed', user: user ?? null };
}
