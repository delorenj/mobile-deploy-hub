import test from 'node:test';
import assert from 'node:assert/strict';
import { launchSmoke, newLogLines, firstCrash, observationMs } from './lib/launch-smoke.mjs';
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
  let clock = 0, logReads = 0, eventReads = 0, pids = 0, fgReads = 0, finalCrash = false;
  const calls = [];
  const prior = options.prior ?? 'com.launcher/.Home';
  const foreground = component => `topResumedActivity=ActivityRecord{abcd u0 ${component} t1}`;
  const adb = { smokeCall(id, args, timeout) {
    calls.push({ id, args, timeout });
    const cmd = args.join(' ');
    if (options.fail && cmd.includes(options.fail)) throw new Error('adb unavailable');
    if (cmd === 'shell am get-current-user') return '0\n';
    if (cmd === 'shell dumpsys activity top') return options.noTop ? '' : `ACTIVITY ${pkg}/.Main abc pid=${options.topPid ?? '42'}`;
    if (cmd === 'shell dumpsys window') return options.locked ? '    isKeyguardShowing=true\n' : '    isKeyguardShowing=false\n';
    if (cmd === 'shell dumpsys activity activities' && (options.locked || options.asleep || options.noPrior) && fgReads === 0) { fgReads++; return `    mLastPausedActivity: ActivityRecord{abcd u0 io.other/.Screen t1}\n    isSleeping=${options.asleep ? 'true' : 'false'}\n`; }
    if (cmd === 'shell dumpsys activity activities') { fgReads++; return foreground(fgReads === 1 ? prior : fgReads === 2 ? (options.noFocus ? prior : `${pkg}/.Main`) : (options.badRestore ? 'io.other/.Screen' : prior)); }
    if (cmd.includes('resolve-activity')) return options.noLauncher ? 'No activity found' : `${pkg}/.Main\n`;
    if (cmd.includes('list packages -U')) return `package:${pkg} uid:${uid}\n`;
    if (cmd.startsWith('logcat -b events')) { eventReads++; return eventReads === 1 ? (options.eventBefore ?? '') : (options.eventAfter ?? options.eventBefore ?? ''); }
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
      return options.restart && pids > 1 ? '43' : '42';
    }
    if (cmd.startsWith('shell cat /proc/')) return `Uid:\t${uid}\t${uid}\n42 (app) S ${Array(18).fill('0').join(' ')} 123 0\n`;
    throw new Error(`unexpected ${cmd}`);
  } };
  return { calls, run: () => launchSmoke({ adb, id: 'emulator-5554', pkg, user: options.user ?? 0, now: () => clock, sleep: async ms => { clock += ms; } }), elapsed: () => clock };
}

test('healthy process observes full window and restores launcher or another app on same target', async () => {
  for (const prior of ['com.launcher/.Home', 'io.other/.Screen']) {
    const f = fixture({ prior });
    assert.equal((await f.run()).status, 'passed');
    assert.equal(f.elapsed(), observationMs);
    assert.ok(f.calls.some(c => c.args.join(' ').includes(`--user 0 -n ${prior}`)));
    assert.ok(f.calls.every(c => c.id === 'emulator-5554' && c.timeout <= 8000));
  }
});

test('crash before pid read is attributed and restored', async () => {
  const f = fixture({ log: fatal, noPid: true });
  await assert.rejects(f.run(), e => e.crashed && /VerifyError/.test(e.exception));
  assert.ok(f.calls.some(c => c.args.join(' ').includes('-n com.launcher/.Home')));
});

test('delayed fatal is detected; timeout restores the previous foreground', async () => {
  const delayed = fixture({ log: fatal, afterLogs: 5 });
  await assert.rejects(delayed.run(), error => error.crashed && /VerifyError/.test(error.exception));
  assert.ok(delayed.elapsed() > 0);
  const timed = fixture({ timeout: true });
  await assert.rejects(timed.run(), /timed out/);
  assert.ok(timed.calls.some(call => call.args.join(' ').includes('-n com.launcher/.Home')));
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
  await assert.rejects(fixture({ finalFatal: true }).run(), error => error.crashed && /VerifyError/.test(error.exception));
  assert.equal(firstCrash(fatal.split('\n'), pkg, uid, 43), null);
});

test('process-start evidence attributes an immediate fatal before any live activity or PID snapshot', async () => {
  const event = '1700000001.000  1000  200  200 I am_proc_start: [0,42,10123,io.example.app,activity,{io.example.app/.Main}]';
  const f = fixture({ eventAfter: event, log: fatal, noFocus: true, noTop: true, noPid: true, start: 'Status: timeout' });
  await assert.rejects(f.run(), error => error.crashed && error.exception === 'java.lang.VerifyError: rejected class');
  assert.equal(f.calls.some(call => call.args.join(' ').includes('dumpsys activity top')), false);
  assert.equal(f.calls.some(call => call.args.join(' ').includes('pidof')), false);
  assert.ok(f.calls.some(call => call.args.join(' ').includes('-n com.launcher/.Home')));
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
