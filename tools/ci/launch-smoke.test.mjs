import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchSmoke, newLogLines, firstCrash, foregroundOf, foregroundTaskOf, observationMs, restoreForeground } from './lib/launch-smoke.mjs';
import { DUMPS, parseActivityProcess, parseMainPid, parseAwake, parseResumedPackage, phoneWord } from './lib/adb.mjs';
import { hermetic } from './test-fixtures.mjs';
hermetic();

const pkg = 'io.example.app';
const uid = 10123;
const fatal = [
  '1700000001.000 10123 42 42 E AndroidRuntime: FATAL EXCEPTION: main',
  '1700000001.001 10123 42 42 E AndroidRuntime: Process: io.example.app, PID: 42',
  '1700000001.002 10123 42 42 E AndroidRuntime: java.lang.VerifyError: rejected class',
].join('\n');
function fixture(options = {}) {
  const pkg = options.pkg ?? 'io.example.app';
  const user = options.deviceUser ?? 0;
  const uid = options.uid ?? 10123;
  const pid = options.pid ?? '42';
  const component = options.component ?? `${pkg}/.Main`;
  let clock = 0, logReads = 0, eventReads = 0, pids = 0, fgReads = 0, finalCrash = false;
  const calls = [];
  const prior = options.prior ?? 'com.launcher/.Home';
  const foreground = component => `topResumedActivity=ActivityRecord{abcd u${user} ${component} t1}`;
  const adb = { smokeCall(id, args, timeout) {
    calls.push({ id, args, timeout });
    const cmd = args.join(' ');
    if (options.fail && cmd.includes(options.fail)) throw new Error('adb unavailable');
    if (cmd === 'shell am get-current-user') return `${user}\n`;
    if (cmd === DUMPS.processes(pkg).join(' ')) return options.processDump ?? `  *APP* UID ${uid} ProcessRecord{aa 77:com.other/u${user}a55}\n  *APP* UID ${uid} ProcessRecord{bb 88:${pkg}:remote/u${user}a123}\n  *APP* UID ${uid} ProcessRecord{cc ${pid}:${pkg}/u${user}a123}\n  PID #${pid}: ProcessRecord{cc ${pid}:${pkg}/u${user}a123}\n`;
    if (cmd === DUMPS.launched.join(' ')) return options.launchedDump ?? (options.noTop ? '' : `    * Hist  #0: ActivityRecord{abc u0 ${pkg}/.Main t7}\n      app=ProcessRecord{def ${options.topPid ?? '42'}:${options.topProcess ?? pkg}/u0a123}\n    * Hist  #0: ActivityRecord{fed u0 com.launcher/.Home t1}\n      app=ProcessRecord{999 77:com.launcher/u0a50}\n`);
    if (cmd === DUMPS.keyguard.join(' ')) return options.locked ? '    isKeyguardShowing=true\n' : '    isKeyguardShowing=false\n';
    if (cmd === DUMPS.resumed.join(' ') && (options.locked || options.asleep || options.noPrior) && fgReads === 0) { fgReads++; return `    mLastPausedActivity: ActivityRecord{abcd u0 io.other/.Screen t1}\n    isSleeping=${options.asleep ? 'true' : 'false'}\n`; }
    if (cmd === DUMPS.resumed.join(' ') && (options.updateForever || fgReads < (options.updateReads ?? 0))) { fgReads++; return foreground('com.android.systemui/.PackageUpdateActivity'); }
    if (cmd === DUMPS.resumed.join(' ')) { fgReads++; const reads = fgReads - (options.updateReads ?? 0); return foreground(reads === 1 ? prior : reads === 2 ? (options.noFocus ? prior : component) : (options.badRestore ? 'io.other/.Screen' : prior)); }
    if (cmd.includes('resolve-activity')) return options.noLauncher ? 'No activity found' : `${component}\n`;
    if (cmd.includes('list packages -U')) return `package:${pkg} uid:${uid}\n`;
    if (cmd.startsWith('logcat -b events')) {
      eventReads++;
      const text = eventReads === 1 ? (options.eventBefore ?? '') : (options.eventAfter ?? options.eventBefore ?? '');
      const enabled = new Set(args.filter(arg => arg.endsWith(':I')).map(arg => arg.slice(0, -2)));
      return text.split('\n').filter(line => enabled.has(/\b((?:am|wm)_\w+):/.exec(line)?.[1])).join('\n');
    }
    if (cmd.startsWith('logcat ')) {
      logReads++;
      if (options.timeout && logReads === 2) { clock = 27000; throw new Error('adb timed out'); }
      return logReads === 1 ? (options.stale ?? '') : (finalCrash ? fatal : options.transientFatal && logReads === 3 ? fatal.split('\n')[0] : options.afterLogs && logReads < options.afterLogs ? '' : (options.log ?? ''));
    }
    if (cmd.includes('am start')) return options.refuse && cmd.includes(`${pkg}/.Main`) ? 'Error: Activity not started' : (cmd.includes(`${pkg}/.Main`) && options.start !== undefined ? options.start : 'Status: ok');
    if (cmd === `shell pidof ${pkg}`) {
      pids++;
      if (options.finalFatal && clock >= observationMs) finalCrash = true;
      if (options.noPid) return '';
      return options.restart && pids > 1 ? '43' : (options.pidof ?? pid);
    }
    if (cmd.startsWith('shell cat /proc/')) return `Uid:\t${uid}\t${uid}\n${pid} (app) S ${Array(18).fill('0').join(' ')} 123 0\n`;
    throw new Error(`unexpected ${cmd}`);
  } };
  return { calls, run: (beforeDispatch = () => {}) => launchSmoke({ adb, id: 'emulator-5554', pkg, user: options.user ?? user, beforeDispatch, now: () => clock, sleep: async ms => { clock += ms; } }), elapsed: () => clock };
}

test('MOBI-135 waits out the update screen before recording and restoring foreground', async () => {
  const f = fixture({ updateReads: 3, prior: 'io.other/.Screen' });
  assert.equal((await f.run()).status, 'passed');
  const starts = f.calls.filter(c => c.args.includes('start'));
  assert.equal(starts.length, 2);
  assert.ok(starts[1].args.includes("'io.other/.Screen'"));
  assert.ok(starts.every(c => !c.args.join(' ').includes('PackageUpdateActivity')));
  const held = fixture({ updateForever: true });
  await assert.rejects(held.run(), e => e.deferred && /update screen/.test(e.message));
  assert.equal(held.elapsed(), 10000);
  assert.ok(!held.calls.some(c => c.args.includes('start')));
});

test('MOBI-135 fresh activity lifecycle interruptions defer only with non-crash evidence', async () => {
  const create = '1700000001.000 1000 200 200 I wm_create_activity: [0,43981,1,io.example.app/.Main,android.intent.action.MAIN,NULL,NULL,0]';
  const finish = reason => `1700000002.000 1000 200 200 I wm_finish_activity: [0,43981,1,io.example.app/.Main,${reason}]`;
  for (const reason of ['back', 'clear-task-all']) {
    const eventAfter = `${create}\n${finish(reason)}`;
    for (const missing of [{ processDump: '' }, { noTop: true }, { noPid: true }]) {
      const f = fixture({ ...missing, eventAfter });
      await assert.rejects(f.run(), e => e.deferred === true && /interrupted/.test(e.message));
      assert.ok(f.calls.some(c => c.args.join(' ').includes("-n 'com.launcher/.Home'")));
    }
    const live = fixture({ eventAfter });
    await assert.rejects(live.run(), e => e.deferred === true && /interrupted/.test(e.message));
    assert.equal(live.elapsed(), observationMs + 500);
    await assert.rejects(fixture({ eventAfter, noTop: true, badRestore: true }).run(), e => !e.deferred && /restoration failed/.test(e.message));
    const procStart = '1700000001.000 1000 200 200 I am_proc_start: [0,42,10123,io.example.app,activity,io.example.app/.Main]';
    await assert.rejects(fixture({ eventAfter: `${procStart}\n${eventAfter}`, noFocus: true, log: fatal }).run(), e => e.crashed && /VerifyError/.test(e.exception));
    await assert.rejects(fixture({ eventAfter, noTop: true, log: fatal.split('\n')[0] }).run(), e => !e.deferred && /crash evidence is ambiguous/.test(e.message));
    const native = '1700000002.000 10123 42 42 F libc: Fatal signal 11 (SIGSEGV), code 1, pid 42 (io.example.app)';
    for (const log of [native, 'malformed crash buffer']) await assert.rejects(fixture({ eventAfter, noTop: true, log }).run(), e => !e.deferred && /crash evidence/.test(e.message));
    await assert.rejects(fixture({ eventAfter, noFocus: true, fail: 'logcat -b crash' }).run(), e => !e.deferred);
    await assert.rejects(fixture({ eventAfter, noFocus: true, start: 'Error: Activity not started' }).run(), e => !e.deferred && /launcher refused/.test(e.message));
  }
  const variants = [
    { eventBefore: `${create}\n${finish('back')}`, eventAfter: `${create}\n${finish('back')}` },
    { eventAfter: finish('back') },
    { eventAfter: `${create}\n${finish('back').replace('[0,43981,1', '[0,124,1')}` },
    { eventAfter: `${create}\n${finish('back').replace('[0,43981,1', '[10,43981,1')}` },
    { eventAfter: `${create}\n${finish('back').replace('/.Main', '/.Other')}` },
    { eventAfter: `${create}\n${finish('crash')}` },
  ];
  for (const variant of variants) await assert.rejects(fixture({ ...variant, noTop: true }).run(), e => !e.deferred && /identity unavailable/.test(e.message));
  const legacy = `${create}\n${finish('back')}`.replaceAll('wm_', 'am_');
  await assert.rejects(fixture({ eventAfter: legacy, noTop: true }).run(), e => e.deferred === true);
  const badOnly = `${create.replace('[0,43981,1', '[0,123,7')}\n${finish('back').replace('[0,43981,1', '[0,123,7')}`;
  await assert.rejects(fixture({ eventAfter: badOnly, noTop: true }).run(), e => !e.deferred && /identity unavailable/.test(e.message));
  const competing = `${create}\n${finish('back')}\n${create.replace('[0,43981,1', '[0,123,7')}`;
  await assert.rejects(fixture({ eventAfter: competing, noTop: true }).run(), e => !e.deferred && /identity unavailable/.test(e.message));
  await assert.rejects(fixture({ eventAfter: `${create}\n${finish('back')}`, noFocus: true }).run(), e => !e.deferred && /foreground/.test(e.message));
});

test('MOBI-101 dispatch hook follows preflight and precedes the first launch', async () => {
  for (const options of [{ locked: true }, { asleep: true }, { user: 10 }]) {
    const f = fixture(options); let dispatches = 0;
    await assert.rejects(f.run(() => { dispatches++; }));
    assert.equal(dispatches, 0);
    assert.equal(f.calls.some(c => c.args.includes('start')), false);
  }
  const f = fixture(); let dispatches = 0;
  await f.run(() => { assert.equal(f.calls.some(c => c.args.includes('start')), false); dispatches++; });
  assert.equal(dispatches, 1);
  const preDispatch = '1700000001.000 1000 200 200 I wm_create_activity: [0,43981,1,io.example.app/.Main,android.intent.action.MAIN,NULL,NULL,0]\n1700000002.000 1000 200 200 I wm_finish_activity: [0,43981,1,io.example.app/.Main,back]';
  const evidence = { eventBefore: '', eventAfter: '' };
  const prior = fixture(evidence);
  assert.equal((await prior.run(() => { evidence.eventBefore = preDispatch; evidence.eventAfter = preDispatch; assert.equal(prior.calls.some(c => c.args[0] === 'logcat' && c.args[2] === 'events'), false); })).status, 'passed');
  const missingEvidence = { eventBefore: '', eventAfter: '', noTop: true };
  const missing = fixture(missingEvidence);
  await assert.rejects(missing.run(() => { missingEvidence.eventBefore = preDispatch; missingEvidence.eventAfter = preDispatch; }), e => !e.deferred && /identity unavailable/.test(e.message));
});

test('healthy process observes full window and restores launcher or another app on same target', async () => {
  for (const prior of ['com.launcher/.Home', 'io.other/.Screen']) {
    const f = fixture({ prior });
    assert.equal((await f.run()).status, 'passed');
    assert.equal(f.elapsed(), observationMs);
    assert.ok(f.calls.some(c => c.args.join(' ').includes(`--user 0 -n '${prior}'`)));
    assert.ok(f.calls.every(c => c.id === 'emulator-5554' && c.timeout <= 8000));
  }
});

// adb joins the words and the phone's sh parses the line: an unquoted inner-class component lost `$HomeActivity` and the restore
// named `.app.honeycomb.Shell`, which does not exist (GIB run 48704271797). Both `am start -n` words reach the phone whole.
test('a component with $ in it is launched and restored whole through the phone sh', async () => {
  const prior = 'com.google.android.youtube/.app.honeycomb.Shell$HomeActivity';
  const f = fixture({ prior });
  assert.equal((await f.run()).status, 'passed');
  const starts = f.calls.filter(c => c.args.includes('start'));
  assert.equal(starts.length, 2);
  const phone = args => spawnSync('/bin/sh', ['-c', `printf '%s\\n' ${args.slice(1).join(' ')}`], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.equal(phone(starts[0].args).at(-1), `${pkg}/.Main`);
  assert.equal(phone(starts[1].args).at(-1), prior);
  for (const odd of ["it's/.A$B", 'a/.B`c`', 'x/.Y"z']) assert.deepEqual(phone(['shell', phoneWord(odd)]), [odd]);
});

// The shell cannot start an activity its app does not export: Amazon's MainActivity answered SecurityException and failed a good build
// (GIB run 48704271797 attempt 2). The prior app comes forward the way its icon brings it, and that counts only when its own task is
// back on top; it never counts when the prior app is the app under smoke, and the cleanup stays inside its deadline.
function restorePhone({ exact = 'Status: ok', launcher = 'com.amazon.mShop.android.shopping/com.amazon.mShop.splashscreen.StartupActivity', top = null, task = 11244, priorTask = 11244, pkg = 'io.example.app', prior = 'com.amazon.mShop.android.shopping/com.amazon.mShop.navigation.MainActivity', slow = 0, deadline = Infinity, launched = 'Status: ok' } = {}) {
  const foreground = { user: 0, component: prior };
  const calls = [];
  let clock = 0;
  let onTop = 'io.example.app/.Main t500';
  const adb = { smokeCall(_id, args, timeout) {
    const cmd = args.join(' ');
    calls.push({ cmd, timeout });
    clock += slow;
    if (cmd.includes('resolve-activity')) return launcher === null ? 'No activity found' : `priority=0 preferredOrder=0\n${launcher}\n`;
    if (cmd.includes(`-n '${prior}'`)) { if (exact === 'Status: ok') onTop = `${prior} t${priorTask}`; return exact; }
    if (launcher && cmd.includes(`-n '${launcher}'`)) { onTop = `${top ?? prior} t${task}`; return launched; }
    if (cmd === DUMPS.resumed.join(' ')) return `topResumedActivity=ActivityRecord{ab u0 ${onTop}}`;
    throw new Error(`unexpected ${cmd}`);
  } };
  return { calls, run: () => restoreForeground(adb, 'emulator-5554', foreground, { pkg, priorTask, now: () => clock, deadline }) };
}
const security = "Starting: Intent { cmp=com.amazon.mShop.android.shopping/com.amazon.mShop.navigation.MainActivity } Exception occurred while executing 'start': java.lang.SecurityException";

test('restore puts the exact prior screen back when the shell may start it', () => {
  const f = restorePhone();
  assert.equal(f.run(), 'exact');
  assert.ok(!f.calls.some(c => c.cmd.includes('resolve-activity')));
});

test('a non-exported prior activity comes back as its own task through the icon intent; anything less still fails', () => {
  const f = restorePhone({ exact: security });
  assert.equal(f.run(), 'launcher');
  assert.ok(f.calls.some(c => c.cmd.includes("-a android.intent.action.MAIN -c android.intent.category.LAUNCHER -f 0x10000000 -n 'com.amazon.mShop.android.shopping/com.amazon.mShop.splashscreen.StartupActivity'")));
  assert.equal(restorePhone({ exact: security, top: 'com.amazon.mShop.android.shopping/.Other' }).run(), 'launcher', 'the prior task on top, on whatever screen it keeps');
  assert.equal(restorePhone({ exact: security, launched: 'Warning: Activity not started, its current task has been brought to the front\nStatus: ok' }).run(), 'launcher', 'Android brought the running task forward and started nothing');
  assert.throws(() => restorePhone({ exact: security, task: 11300 }).run(), /SecurityException.*launcher fallback: prior task is not back on top/, 'a fresh task is not the user\'s task');
  assert.throws(() => restorePhone({ exact: security, priorTask: null }).run(), /launcher fallback: prior task unknown/);
  assert.throws(() => restorePhone({ exact: security, launcher: null }).run(), /launcher fallback: prior app has no launcher/);
  assert.throws(() => restorePhone({ exact: security, launcher: 'io.other/.Main' }).run(), /launcher fallback: prior app has no launcher/);
  assert.throws(() => restorePhone({ exact: security, top: 'io.example.app/.Main' }).run(), /launcher fallback: prior task is not back on top/);
  const self = restorePhone({ exact: security, prior: 'io.example.app/io.example.app.Secret', pkg: 'io.example.app' });
  assert.throws(() => self.run(), /launcher fallback: prior app is the app under smoke/);
  assert.ok(!self.calls.some(c => c.cmd.includes('resolve-activity')));
});

test('the task id comes from the same resumed record as the component, or there is none', () => {
  assert.equal(foregroundTaskOf('  topResumedActivity=ActivityRecord{ab u0 io.a/.Main t72}'), 72);
  assert.equal(foregroundTaskOf('    mResumedActivity: ActivityRecord{ab u0 io.a/.Main t72 f}}'), 72);
  const mixed = '    mResumedActivity: ActivityRecord{ab u0 io.a/.Main t-1}\n  topResumedActivity=ActivityRecord{cd u0 io.b/.Other t72}';
  assert.deepEqual(foregroundOf(mixed), { user: 0, component: 'io.a/.Main' });
  assert.equal(foregroundTaskOf(mixed), null);
  assert.equal(foregroundTaskOf('    mResumedActivity: ActivityRecord{ab u0 io.a/.Main}\n  topResumedActivity=ActivityRecord{cd u0 io.b/.Other t72}'), null);
  assert.equal(foregroundTaskOf(''), null);
});

test('the restore never outlives its deadline', () => {
  const f = restorePhone({ exact: security, slow: 7000, deadline: 16000 });
  assert.throws(() => f.run(), /restoration deadline exceeded/);
  assert.ok(f.calls.every(c => c.timeout <= 8000));
  assert.ok(f.calls.length <= 3);
});

test('crash before pid read is attributed and restored', async () => {
  const f = fixture({ log: fatal, noPid: true });
  await assert.rejects(f.run(), e => e.crashed && /VerifyError/.test(e.exception));
  assert.ok(f.calls.some(c => c.args.join(' ').includes("-n 'com.launcher/.Home'")));
});

test('delayed fatal is detected; timeout restores the previous foreground', async () => {
  const delayed = fixture({ log: fatal, afterLogs: 5 });
  await assert.rejects(delayed.run(), error => error.crashed && /VerifyError/.test(error.exception));
  assert.ok(delayed.elapsed() > 0);
  const timed = fixture({ timeout: true });
  await assert.rejects(timed.run(), /timed out/);
  assert.ok(timed.calls.some(call => call.args.join(' ').includes("-n 'com.launcher/.Home'")));
});

test('new matching fatal excludes stale, wrong uid and other process', () => {
  assert.equal(firstCrash(newLogLines(fatal, fatal), pkg, uid), null);
  assert.equal(firstCrash(fatal.replaceAll('10123', '10124').split('\n'), pkg, uid), null);
  assert.equal(firstCrash(fatal.replace('Process: io.example.app,', 'Process: io.other.app,').split('\n'), pkg, uid), null);
  assert.equal(firstCrash(fatal.split('\n'), pkg, uid).exception, 'java.lang.VerifyError: rejected class');
});

test('restart, missing process, launcher refusal, wrong user, unavailable ADB or logcat and restoration failure refuse', async () => {
  for (const [options, pattern] of [[{ restart: true }, /replaced/], [{ noPid: true }, /missing or ambiguous/], [{ noLauncher: true }, /launcher/], [{ refuse: true }, /launcher refused/], [{ user: 10 }, /not foreground/], [{ fail: 'get-current-user' }, /adb unavailable/], [{ fail: 'logcat' }, /unavailable/], [{ badRestore: true }, /restoration failed/]]) {
    await assert.rejects(fixture(options).run(), error => !error.crashed && pattern.test(error.message));
  }
});

test('launch status and causal activity PID are required; final boundary crash is read', async () => {
  for (const start of ['', 'Status: timeout\nLaunchState: UNKNOWN', 'unknown']) await assert.rejects(fixture({ start }).run(), /did not report success/);
  await assert.rejects(fixture({ noFocus: true }).run(), /not the foreground/);
  await assert.rejects(fixture({ noTop: true }).run(), /identity unavailable/);
  await assert.rejects(fixture({ topPid: '43' }).run(), /replaced/);
  // MOBI-88 review: an activity hosted in another process of the package (android:process=":ui") is not what pidof watches; refuse.
  await assert.rejects(fixture({ topProcess: `${pkg}:ui` }).run(), /runs in process io\.example\.app:ui.*launch proof unavailable/);
  await assert.rejects(fixture({ finalFatal: true }).run(), error => error.crashed && /VerifyError/.test(error.exception));
  assert.equal(firstCrash(fatal.split('\n'), pkg, uid, 43), null);
});

test('package-specific main PID joins the activity and pidof, and fails closed on missing or malformed process output', async () => {
  const good = fixture();
  assert.equal((await good.run()).status, 'passed');
  assert.ok(good.calls.some(call => call.args.join(' ') === DUMPS.processes(pkg).join(' ')));
  assert.ok(good.calls.some(call => call.args.join(' ') === `shell pidof ${pkg}`));
  assert.ok(good.calls.every(call => !call.args.join(' ').includes('dumpsys activity top')));
  for (const processDump of ['', `ProcessRecord{aa nope:${pkg}/u0a123}`, `ProcessRecord{aa 0:${pkg}/u0a123}`, `ProcessRecord{aa 42:${pkg}:remote/u0a123}`, `ProcessRecord{aa 42:${pkg}/u10a123}`, `ProcessRecord{aa 42:${pkg}/u0a123}\nProcessRecord{bb 43:${pkg}/u0a123}`]) {
    await assert.rejects(fixture({ processDump }).run(), /package main process PID unavailable or ambiguous/);
  }
  await assert.rejects(fixture({ processDump: `ProcessRecord{aa 43:${pkg}/u0a123}` }).run(), /replaced/);
  await assert.rejects(fixture({ pidof: '43' }).run(), /replaced/);
  assert.equal(parseMainPid(`ProcessRecord{aa 42:${pkg}/u0s1000}`, pkg, 0), '42');
  assert.equal(parseMainPid(`ProcessRecord{aa 42:${pkg}extra/u0a123}`, pkg, 0), null);
  assert.throws(() => DUMPS.processes('io.example;bad'), /invalid Android package/);
});

test('API 33 ActivityRecord closes before its task; identity remains bound to the right record', async () => {
  const component = 'io.automaticai.holocene/sh.delo.holocene.auto.MainActivity';
  const hist = `    * Hist  #0: ActivityRecord{cc3983f u10 ${component}} t1000430}`;
  const app = 'app=ProcessRecord{765350c 5759:io.automaticai.holocene/u10a182}';
  for (const dump of [`${hist} ${app}`, `${hist}\n      ${app}`]) {
    assert.deepEqual(parseActivityProcess(dump, component, 10), { pid: '5759', process: 'io.automaticai.holocene' });
    assert.equal(parseActivityProcess(dump, `${component}}`, 10), null);
    assert.equal(parseActivityProcess(dump, component, 0), null);
    assert.equal(parseActivityProcess(dump, component + 'Other', 10), null);
  }
  const options = { pkg: 'io.automaticai.holocene', component, deviceUser: 10, uid: 1010182, pid: '5759' };
  for (const launchedDump of [`${hist} ${app}`, `${hist}\n      ${app}`]) {
    const exact = fixture({ ...options, launchedDump });
    assert.deepEqual(await exact.run(), { status: 'passed', user: 10 });
    assert.equal(exact.elapsed(), observationMs);
  }
  for (const launchedDump of [
    `${hist} ${app}`, `${hist}\n      ${app}`, `${hist}\n      ${app}\n      app=null`,
    `${hist} app=ProcessRecord{broken} ${app}`,
  ]) {
    const filtered = spawnSync('sh', ['-c', DUMPS.launched[1].replace('dumpsys activity activities', 'printf "%s\\n" "$DUMP"')], { encoding: 'utf8', env: { ...process.env, DUMP: launchedDump } });
    assert.equal(filtered.status, 0);
    assert.equal(filtered.stdout, `${launchedDump}\n`, 'the phone filter preserves malformed and contradictory host evidence');
  }
  for (const launchedDump of [
    `${hist} ${app} app=ProcessRecord{fff 5758:io.automaticai.holocene:ui/u10a182}`,
    `${hist} app=ProcessRecord{broken} ${app}`,
    `${hist} ${app}\n      app=ProcessRecord{fff 5758:io.automaticai.holocene:ui/u10a182}`,
    `${hist}\n      ${app}\n      app=ProcessRecord{broken}`,
    `${hist}\n      ${app}\n      app=null`,
    `${hist.replace('} t1000430}', ' BAD')} ${app}`,
    `${hist.replace('} t1000430}', ' t1000430')} ${app}`,
    `${hist} ${app.slice(0, -1)}`,
    `${hist} ${app.replace('u10a182', 'u0a182')}`,
    `${hist}\n      ${app.replace('u10a182', 'u0a182')}`,
  ]) {
    assert.equal(parseActivityProcess(launchedDump, component, 10), null, launchedDump);
    await assert.rejects(fixture({ ...options, launchedDump }).run(), /identity unavailable/, launchedDump);
  }
  assert.deepEqual(parseActivityProcess(`${hist} ${app.replace('u10a182', 'u10s1000')}`, component, 10), { pid: '5759', process: options.pkg });

  const resumed = `topResumedActivity=ActivityRecord{cc3983f u10 ${component}} t1000430}`;
  assert.deepEqual(foregroundOf(resumed), { user: 10, component });
  assert.equal(parseResumedPackage(resumed), 'io.automaticai.holocene');
  assert.equal(foregroundTaskOf(resumed), null, 'a task outside the record is not attributed');

  const target = `    * Hist  #0: ActivityRecord{abc u0 ${pkg}/.Main} t7}`;
  const good = `${target}\n      app=ProcessRecord{def 42:${pkg}/u0a123}`;
  assert.equal((await fixture({ launchedDump: good }).run()).status, 'passed');
  for (const [launchedDump, reason] of [
    [good.replace('/.Main}', '/.Other}'), /identity unavailable/],
    [good.replace(' u0 ', ' u10 '), /identity unavailable/],
    [good.replace(`42:${pkg}/`, `42:${pkg}:ui/`), /runs in process/],
    [good.replace(`42:${pkg}/`, `43:${pkg}/`), /replaced/],
    [good.replace('42:', 'bad:'), /identity unavailable/],
    [`${good}\n${good.replace('42:', '43:')}`, /identity unavailable/],
    [`${target}\n    * Hist  #1: ActivityRecord{malformed}\n      app=ProcessRecord{def 42:${pkg}/u0a123}`, /identity unavailable/],
  ]) await assert.rejects(fixture({ launchedDump }).run(), reason);
});

test('activity and host boundaries cannot transfer identity between records or fields', async () => {
  const component = `${pkg}/.Main`;
  const host = `app=ProcessRecord{def 42:${pkg}/u0a123}`;
  const other = '* Hist  #1: ActivityRecord{bad u0 io.other/.X} t8}';
  for (const hist of [
    `* Hist  #0: ActivityRecord{abc u0 ${component}} t7}`,
    `* Hist  #0: ActivityRecord{abc u0 ${component} t7}`,
  ]) {
    for (const dump of [`${hist} ${host}`, `${hist}\n  ${host}`, `${hist}\t${host}`]) {
      assert.deepEqual(parseActivityProcess(dump, component, 0), { pid: '42', process: pkg });
      assert.equal((await fixture({ launchedDump: dump }).run()).status, 'passed');
    }
    // Two Hist markers or ActivityRecords, nested/malformed boundaries, and host lookalikes are never proof.
    const cases = [
      `${hist} ${other} ${host}`,
      `${hist} ${host} ${other}`,
      `${other} ${hist} ${host}`,
      `${hist} ActivityRecord{bad u0 io.other/.X t8} ${host}`,
      `${hist} ActivityRecord{bad ${host}`,
      `${hist} * Hist #broken ${host}`,
      `${hist}\n  ${host} ActivityRecord{bad u0 io.other/.X t8}`,
      `prefix ${hist} ${host}`,
      ...['notapp=', 'x', '=', ':', '/', '{', '(', '.', '-'].map(prefix => `${hist} ${prefix}${host}`),
      `${hist} ${host} notapp=${host}`,
      `${hist}\n  ${host} notapp=${host}`,
      `${hist} ${host}${host}`,
      `${hist} ${host} app=null`,
      `${hist}\n  app=null\n  ${host}`,
    ];
    for (const dump of cases) {
      const filtered = spawnSync('sh', ['-c', DUMPS.launched[1].replace('dumpsys activity activities', 'printf "%s\\n" "$DUMP"')], { encoding: 'utf8', env: { ...process.env, DUMP: dump } });
      assert.equal(filtered.status, 0);
      assert.equal(parseActivityProcess(filtered.stdout, component, 0), null, dump);
      await assert.rejects(fixture({ launchedDump: filtered.stdout }).run(), /identity unavailable/, dump);
    }
  }
});

test('process-start evidence attributes an immediate fatal before any live activity or PID snapshot', async () => {
  const event = '1700000001.000  1000  200  200 I am_proc_start: [0,42,10123,io.example.app,activity,{io.example.app/.Main}]';
  const f = fixture({ eventAfter: event, log: fatal, noFocus: true, noTop: true, noPid: true, start: 'Status: timeout' });
  await assert.rejects(f.run(), error => error.crashed && error.exception === 'java.lang.VerifyError: rejected class');
  assert.equal(f.calls.some(call => call.args.join(' ').includes('dumpsys activity top')), false);
  assert.equal(f.calls.some(call => call.args.join(' ').includes('pidof')), false);
  assert.ok(f.calls.some(call => call.args.join(' ').includes("-n 'com.launcher/.Home'")));
});

test('stale or unrelated process-start evidence cannot attribute a same-package crash', async () => {
  const good = '1700000001.000  1000  200  200 I am_proc_start: [0,42,10123,io.example.app,activity,io.example.app/.Main]';
  const variants = [
    { eventBefore: good, eventAfter: good },
    { eventAfter: good.replace(',activity,', ',service,') },
    { eventAfter: good.replace('[0,42,10123', '[10,42,10123') },
    { eventAfter: good.replace('/.Main]', '/.Other]') },
    { eventAfter: good.replace('[0,42,10123', '[0,43,10123') },
  ];
  for (const entry of variants) {
    await assert.rejects(fixture({ ...entry, log: fatal, noFocus: true }).run(), error => !error.crashed && /foreground/.test(error.message));
  }
});

test('malformed braced and different hosting components are not joined', async () => {
  const event = '1700000001.000 1000 200 200 I am_proc_start: [0,42,10123,io.example.app,activity,{io.example.app/.Main}]';
  for (const bad of [event.replace('{io.', '{{io.'), event.replace('Main}', 'Main}}'), event.replace('activity,', 'service,'), event.replace('/.Main}', '/.Other}')]) {
    await assert.rejects(fixture({ eventAfter: bad, log: fatal, noFocus: true, start: 'Status: timeout' }).run(), error => !error.crashed);
  }
});

test('incomplete PID-joined fatal never passes or invents a throwable', async () => {
  const header = fatal.split('\n')[0];
  for (const afterLogs of [undefined, 5]) {
    await assert.rejects(fixture({ log: header, afterLogs }).run(), error => !error.crashed && !error.exception && /no readable throwable/.test(error.message));
  }
  await assert.rejects(fixture({ transientFatal: true }).run(), error => !error.crashed && !error.exception && /no readable throwable/.test(error.message));
  for (const log of [header.replaceAll('10123', '10124'), header.replaceAll('42', '43')]) assert.equal((await fixture({ log }).run()).status, 'passed');
  assert.equal(firstCrash([header], pkg, uid), null, 'unjoined header cannot identify a process');
  assert.equal(firstCrash([header], pkg, uid, 42).unreadable, true);
});

test('custom Throwable and unreadable attributable fatal cannot pass', async () => {
  const custom = fatal.replace('java.lang.VerifyError: rejected class', 'io.example.app.FatalProblem: failed');
  for (const afterLogs of [undefined, 5]) await assert.rejects(fixture({ log: custom, afterLogs }).run(), error => error.crashed && error.exception === 'io.example.app.FatalProblem: failed');
  const incomplete = fatal.split('\n').slice(0, 2).join('\n');
  for (const log of [incomplete, `${incomplete}\n${fatal.replaceAll('42', '43')}`]) await assert.rejects(fixture({ log }).run(), error => !error.crashed && /no readable throwable/.test(error.message));
});

test('stale, unrelated package and unrelated user fatal lines never fail a healthy launch', async () => {
  for (const options of [{ stale: fatal, log: fatal }, { log: fatal.replaceAll('10123', '10124') }, { log: fatal.replace('Process: io.example.app,', 'Process: io.other.app,') }]) {
    assert.equal((await fixture(options).run()).status, 'passed');
  }
});

test('a locked or sleeping phone defers the launch proof instead of failing; an unreadable awake foreground still refuses', async () => {
  for (const [options, pattern] of [[{ locked: true }, /locked; launch proof deferred/], [{ asleep: true }, /asleep; launch proof deferred/]]) {
    const f = fixture(options);
    await assert.rejects(f.run(), error => error.deferred === true && !error.crashed && pattern.test(error.message));
    assert.ok(!f.calls.some(c => c.args.join(' ').includes('am start')), 'nothing is launched behind the keyguard');
  }
  await assert.rejects(fixture({ noPrior: true }).run(), error => !error.deferred && /prior foreground unavailable/.test(error.message));
});

// MOBI-84: a whole `dumpsys activity activities` or `dumpsys activity top` over wireless adb did not finish in the 8 s budget on the
// S26, so every dump the smoke reads is filtered on the phone and only the lines its parsers need cross the wire.
test('MOBI-84: every dumpsys the smoke reads is filtered on the phone; no whole dump crosses the wire', async () => {
  const f = fixture();
  assert.equal((await f.run()).status, 'passed');
  const dumps = f.calls.map(call => call.args).filter(args => args.join(' ').includes('dumpsys'));
  assert.ok(dumps.length >= 4, 'the prior foreground, the launched foreground, the launched activity\'s process and the restored foreground');
  for (const args of dumps) {
    assert.equal(args.length, 2, `one shell word, so the phone's sh runs the pipe: ${args.join(' ')}`);
    assert.match(args[1], /^dumpsys [a-z]+(?: [a-z]+)*(?: [A-Za-z][\w.]*)? \| grep -E '[^']+' \|\| true$/);
  }
  // MOBI-88: never `dumpsys activity top`, which waits on every resumed app (a wedged one held the S26 for 5 to 10 s).
  assert.equal(dumps.some(args => args.join(' ').includes('activity top')), false);
  const locked = fixture({ locked: true });
  await assert.rejects(locked.run(), /locked/);
  assert.ok(locked.calls.some(call => call.args.join(' ') === DUMPS.keyguard.join(' ')), 'the keyguard read is filtered too');
});

// The filters run as the phone's sh would run them (adb joins the words and the phone's sh parses the line), over dumps shaped like the
// real ones and as large as the one that timed out: what comes through is exactly what the parsers read, and no match is not an error.
test('MOBI-84: the phone-side filters keep the lines each parser reads, from a large real-shaped dump, and exit 0 when nothing matches', () => {
  const root = mkdtempSync(join(tmpdir(), 'mobi84-'));
  try {
    const noise = Array.from({ length: 40_000 }, (_, i) => `      LoaderInfo{${i.toString(16)} #0 : HsdpAlias row ${i} isSleepingSoon ACTIVITY-ish mResumed topResumed}`).join('\n');
    const dumps = {
      'activity activities': `ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)\n${noise}\n  topResumedActivity=ActivityRecord{1a2b u0 io.example.app/.Main t9}\n    mResumedActivity: ActivityRecord{1a2b u0 io.example.app/.Main t9}\n    * Hist  #0: ActivityRecord{1a2b u0 io.example.app/.Main t9}\n      packageName=io.example.app processName=io.example.app\n      launchedFromUid=2000 launchedFromPackage=null\n      app=ProcessRecord{8a3b 4242:io.example.app/u0a123}\n    * Hist  #0: ActivityRecord{77 u0 com.launcher/.Home t1}\n      app=ProcessRecord{78 800:com.launcher/u0a50}\n  isSleeping=false\n${noise}`,
      'activity processes io.example.app': `ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)\n${noise}\n  *APP* UID 10123 ProcessRecord{8a3b 4242:io.example.app/u0a123}\n  *APP* UID 99224 ProcessRecord{9c 4300:com.google.android.webview:sandboxed_process0:x/u0a123i224}\n    PID #4242: ProcessRecord{8a3b 4242:io.example.app/u0a123}\n    mHomeProcess: ProcessRecord{77 800:com.launcher/u0a50}\n${noise}`,
      window: `WINDOW MANAGER POLICY STATE\n${noise}\n    isKeyguardShowing=true\n    mDreamingLockscreen=false\n`,
      power: `POWER MANAGER (dumpsys power)\n${noise}\n  mWakefulness=Awake\n  Display Power: state=ON\n`,
    };
    for (const [service, text] of Object.entries(dumps)) writeFileSync(join(root, service.replaceAll(' ', '-')), text);
    // the phone's dumpsys, on a PATH the phone's sh searches
    writeFileSync(join(root, 'dumpsys'), `#!/bin/sh\ncat "${root}/$(echo "$*" | tr ' ' '-')"\n`);
    chmodSync(join(root, 'dumpsys'), 0o755);
    const phone = args => {
      const run = spawnSync('sh', ['-c', args.slice(1).join(' ')], { encoding: 'utf8', env: { PATH: `${root}:${process.env.PATH}` } });
      if (run.status === null) throw new Error(`phone sh: ${run.error?.message ?? run.signal}`);
      return { status: run.status, out: run.stdout };
    };
    const resumed = phone(DUMPS.resumed);
    assert.equal(resumed.status, 0);
    assert.deepEqual(resumed.out.trimEnd().split('\n'), ['  topResumedActivity=ActivityRecord{1a2b u0 io.example.app/.Main t9}', '    mResumedActivity: ActivityRecord{1a2b u0 io.example.app/.Main t9}', '  isSleeping=false']);
    assert.deepEqual(foregroundOf(resumed.out), { user: 0, component: 'io.example.app/.Main' });
    assert.equal(parseResumedPackage(resumed.out), 'io.example.app');
    const processes = phone(DUMPS.processes(pkg));
    assert.equal(processes.status, 0);
    assert.equal(parseMainPid(processes.out, pkg, 0), '4242');
    assert.equal(parseMainPid(processes.out, pkg, 10), null);
    const launched = phone(DUMPS.launched);
    assert.equal(launched.status, 0);
    assert.deepEqual(launched.out.trimEnd().split('\n'), ['    * Hist  #0: ActivityRecord{1a2b u0 io.example.app/.Main t9}', '      app=ProcessRecord{8a3b 4242:io.example.app/u0a123}', '    * Hist  #0: ActivityRecord{77 u0 com.launcher/.Home t1}', '      app=ProcessRecord{78 800:com.launcher/u0a50}'], 'the record and process lines only');
    assert.deepEqual(parseActivityProcess(launched.out, 'io.example.app/.Main', 0), { pid: '4242', process: 'io.example.app' }, 'the launched activity\'s own process, not the next record\'s');
    assert.equal(parseActivityProcess(launched.out, 'io.example.app/.Main', 10), null, 'another Android user has no such record');
    assert.equal(parseActivityProcess(launched.out, 'io.example.app/.Other', 0), null, 'a component is matched whole');
    // a secondary user's shared system uid and a non-default process are read from the record as they are
    assert.deepEqual(parseActivityProcess('    * Hist  #0: ActivityRecord{a u10 io.example.app/.Main t3}\n      app=ProcessRecord{b 18016:io.example.app:ui/u10s1000}\n', 'io.example.app/.Main', 10), { pid: '18016', process: 'io.example.app:ui' });
    // a record with no process yet takes nothing from the next record's process line
    assert.equal(parseActivityProcess('    * Hist  #1: ActivityRecord{a u0 io.example.app/.Main t3}\n    * Hist  #0: ActivityRecord{c u0 io.other/.X t3}\n      app=ProcessRecord{d 9:io.other/u0a9}\n', 'io.example.app/.Main', 0), null);
    // two instances in one process are one answer; in two processes they are ambiguous
    const twice = pid => `    * Hist  #1: ActivityRecord{a u0 io.example.app/.Main t3}\n      app=ProcessRecord{b 4242:io.example.app/u0a123}\n    * Hist  #0: ActivityRecord{c u0 io.example.app/.Main t4}\n      app=ProcessRecord{d ${pid}:io.example.app/u0a123}\n`;
    assert.deepEqual(parseActivityProcess(twice('4242'), 'io.example.app/.Main', 0), { pid: '4242', process: 'io.example.app' });
    assert.equal(parseActivityProcess(twice('5000'), 'io.example.app/.Main', 0), null);
    assert.equal(phone(DUMPS.keyguard).out.trim().split('\n').length, 2);
    assert.match(phone(DUMPS.keyguard).out, /isKeyguardShowing=true/);
    assert.equal(parseAwake(phone(DUMPS.power).out), true);
    // each token a parser accepts survives the filter on its own (a device may print only one of them)
    const only = (service, line, args) => { writeFileSync(join(root, service), `${noise}\n${line}\n${noise}`); return phone(args).out; };
    assert.equal(parseAwake(only('power', '  mWakefulness=Awake', DUMPS.power)), true);
    assert.equal(parseAwake(only('power', '  Display Power: state=ON', DUMPS.power)), true);
    assert.equal(parseAwake(only('power', '  mWakefulness=Asleep', DUMPS.power)), false);
    assert.equal(parseAwake(only('power', '  Display Power: state=OFF', DUMPS.power)), false);
    assert.equal(parseResumedPackage(only('activity-activities', '    mResumedActivity: ActivityRecord{1a2b u0 io.old.app/.Main t9}', DUMPS.resumed)), 'io.old.app');
    assert.deepEqual(foregroundOf(only('activity-activities', '  topResumedActivity=ActivityRecord{1a2b u10 io.new.app/.Main t9}', DUMPS.resumed)), { user: 10, component: 'io.new.app/.Main' });
    assert.match(only('activity-activities', '  isSleeping=true', DUMPS.resumed), /isSleeping=true/);
    assert.match(only('window', '    mDreamingLockscreen=true', DUMPS.keyguard), /mDreamingLockscreen=true/);
    for (const dump of Object.values(DUMPS)) {
      const args = typeof dump === 'function' ? dump(pkg) : dump;
      assert.ok(phone(args).out.length < 400, `${args[1]} crosses the wire as a few lines, not the dump`);
    }
    writeFileSync(join(root, 'activity-activities'), noise);   // no resumed activity at all: grep matches nothing
    assert.deepEqual(phone(DUMPS.resumed), { status: 0, out: '' }, 'no match is an empty answer, not a failed adb call');
    assert.equal(foregroundOf(''), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
