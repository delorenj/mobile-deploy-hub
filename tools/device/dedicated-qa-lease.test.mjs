// MOBI-48: a dedicated QA phone's lease runs the hub's own adb server for that phone. `hub-device lease|run` starts it under the lease (the
// port goes into the client's environment and into the exports), stops it when the lease ends, and an away phone says which other adb
// server holds its USB interface. Every other phone keeps the deploys' server. Hermetic: temp lock, event and home dirs, a fake adb binary,
// the adb client injected; nothing reaches a real server or the real QA file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { awayHint, foreignHolders, giveUsbBack, readHandoff, reapIfFree, takeUsb, usbHolders } from '../ci/lib/qa-phones.mjs';
import { withLock } from '../ci/lib/lock.mjs';
import { hermetic } from '../ci/test-fixtures.mjs';
import { main } from './hub-device.mjs';
import { fakeWire } from './wire-fixtures.mjs';

hermetic();

const S24 = { serial: 'R5CX31AEJDA', model: 'SM-S928U' };
const S26 = { serial: 'R5GL43A7PCH', model: 'SM-S948U' };
const idOf = ({ serial }) => `adb-${serial}-zz._adb-tls-connect._tcp`;
const serverUp = () => ({ adb_servers: [{ port: 5037, pid: 4242, cwd: null }], emulators: [], xvfb: [] });

function side({ qaUsers = [0], servers = [{ port: 5037, pid: 4242, cwd: null }] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dedicated-qa-'));
  mkdirSync(join(root, '.config/mobile-deploy-hub'), { recursive: true });
  writeFileSync(join(root, '.config/mobile-deploy-hub/qa-devices.json'), JSON.stringify({ schema: 1, devices: [{ name: 'S24', model: S24.model, serial: S24.serial, dedicated: true, allowed_users: qaUsers }] }));
  const calls = join(root, 'adb-calls.log');
  // `-L tcp:127.0.0.1:<port> devices` prints <root>/listed-<port> when a test wrote one: what that server lists.
  // A detach or attach turns that server's listing of the serial to `detached` or back to `device`, as adb 37 does.
  writeFileSync(join(root, 'adb'), `#!/bin/sh\necho "[$ANDROID_ADB_SERVER_PORT] $*" >> "${calls}"\nif [ "$1" = "-L" ]; then port=\${2##*:}; f="${root}/listed-$port"; [ "$3" = "devices" ] && [ -f "$f" ] && cat "$f"; [ "$5" = "detach" ] && [ -f "$f" ] && sed -i "s/^$4\tdevice$/$4\tdetached/" "$f"; [ "$5" = "attach" ] && [ -f "$f" ] && sed -i "s/^$4\tdetached$/$4\tdevice/" "$f"; fi\nexit 0\n`);
  chmodSync(join(root, 'adb'), 0o755);
  const env = { PATH: process.env.PATH, HOME: root, USER: 'tester', HUB_ADB: join(root, 'adb'), HUB_LOCK_DIR: join(root, 'locks'), HUB_EVENT_DIR: join(root, 'events'), HUB_DEVICE_POLL_MS: '5', HUB_ADB_SERVER_PORT: '5037' };
  const clients = [];
  const present = new Set([S24.serial, S26.serial]);
  const adbFactory = ({ env: clientEnv }) => {
    clients.push({ port: clientEnv.ANDROID_ADB_SERVER_PORT, autoConnect: clientEnv.ADB_MDNS_AUTO_CONNECT });
    const here = [S24, S26].filter(phone => present.has(phone.serial));
    return {
      startServer: async () => {},
      devices: async () => here.map(phone => ({ id: idOf(phone), state: 'device' })),
      prop: async (id, name) => { const phone = here.find(entry => idOf(entry) === id); return name === 'ro.serialno' ? phone.serial : phone.model; },
    };
  };
  return {
    root, env, clients, present, servers,
    list: (port, text) => writeFileSync(join(root, `listed-${port}`), `List of devices attached\n${text}`),
    adbCalls: () => { try { return readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } },
    cli: async argv => {
      const out = [];
      const err = [];
      const code = await main(argv, { env, stdout: line => out.push(line), stderr: line => err.push(line), inventory: () => ({ adb_servers: servers, emulators: [], xvfb: [] }), adbWire: fakeWire({ listed: () => [] }), adbFactory, hostKey: () => 'linux' });
      return { code, out: out.join('\n'), err: err.join('\n') };
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('lease s24 runs the hub\'s own adb server for it: its port is the client\'s and the export, no mDNS auto-connect; release stops it', async () => {
  const f = side();
  try {
    const lease = await f.cli(['lease', 's24', '--for', '5m', '--why', 'qa run', '--id', 'qa-1']);
    assert.equal(lease.code, 0, lease.err);
    assert.match(lease.out, /export ANDROID_ADB_SERVER_PORT='5060'/);
    assert.match(lease.out, /export ANDROID_SERIAL='adb-R5CX31AEJDA-zz/);
    assert.deepEqual(f.clients, [{ port: '5060', autoConnect: '0' }], 'the take looks for the phone on the QA port only');
    assert.deepEqual(f.adbCalls(), ['[5060] kill-server', '[] -L tcp:127.0.0.1:5037 devices'], 'a leftover server on the QA port is stopped before the lease starts its own; the other servers are only read (none holds the phone over USB)');
    const released = await f.cli(['release', 'qa-1']);
    assert.equal(released.code, 0, released.err);
    assert.match(released.out, /HUB_DEVICE_RELEASED/);
    assert.deepEqual(f.adbCalls(), ['[5060] kill-server', '[] -L tcp:127.0.0.1:5037 devices', '[5060] kill-server'], 'the lease\'s end stops the hub\'s QA server, and only that port\'s');
  } finally { f.cleanup(); }
});

test('lease s26 keeps the deploys\' server and never stops anything', async () => {
  const f = side();
  try {
    const lease = await f.cli(['lease', 's26', '--for', '5m', '--why', 'deploy phone proof', '--id', 's26-1']);
    assert.equal(lease.code, 0, lease.err);
    assert.match(lease.out, /export ANDROID_ADB_SERVER_PORT='5037'/);
    assert.deepEqual(f.clients, [{ port: '5037', autoConnect: undefined }]);
    await f.cli(['release', 's26-1']);
    assert.deepEqual(f.adbCalls(), []);
  } finally { f.cleanup(); }
});

test('an away dedicated phone is HUB_DEVICE_AWAY (75), holds nothing and its server is stopped', async () => {
  const f = side();
  try {
    f.present.delete(S24.serial);
    const lease = await f.cli(['lease', 's24', '--for', '5m', '--why', 'qa run', '--id', 'qa-2', '--wait', '0']);
    assert.equal(lease.code, 75, lease.err);
    assert.deepEqual(f.adbCalls(), ['[5060] kill-server', '[] -L tcp:127.0.0.1:5037 devices', '[] -L tcp:127.0.0.1:5037 devices', '[5060] kill-server'], 'stopped before the look and after the failed one; the other server is only read (the handoff\'s look, then the hint\'s)');
    f.present.add(S24.serial);
    const again = await f.cli(['lease', 's24', '--for', '5m', '--why', 'qa run', '--id', 'qa-3']);
    assert.equal(again.code, 0, again.err);
    await f.cli(['release', 'qa-3']);
  } finally { f.cleanup(); }
});

test('run s24 -- cmd hands the command the hub\'s server port and stops that server on exit', async () => {
  const f = side();
  try {
    const seen = join(f.root, 'seen-port');
    const run = await f.cli(['run', 's24', '--for', '5m', '--why', 'qa run', '--', 'sh', '-c', `echo $ANDROID_ADB_SERVER_PORT > ${seen}`]);
    assert.equal(run.code, 0, run.err);
    assert.equal(readFileSync(seen, 'utf8').trim(), '5060');
    assert.equal(f.adbCalls().at(-1), '[5060] kill-server');
  } finally { f.cleanup(); }
});

test('without a QA file nothing is dedicated: the s24 keeps the deploys\' server like any phone', async () => {
  const f = side();
  try {
    rmSync(join(f.root, '.config/mobile-deploy-hub/qa-devices.json'));
    const lease = await f.cli(['lease', 's24', '--for', '5m', '--why', 'qa run', '--id', 'qa-4']);
    assert.equal(lease.code, 0, lease.err);
    assert.match(lease.out, /export ANDROID_ADB_SERVER_PORT='5037'/);
    assert.deepEqual(f.adbCalls(), []);
    await f.cli(['release', 'qa-4']);
  } finally { f.cleanup(); }
});

test('another adb server that lists the phone is named, read only, and never stopped', () => {
  const root = mkdtempSync(join(tmpdir(), 'dedicated-qa-proc-'));
  try {
    const proc = join(root, 'proc');
    mkdirSync(join(proc, '777'), { recursive: true });
    writeFileSync(join(proc, '777/cmdline'), 'adb\0-L\0tcp:5055\0fork-server\0server\0--reply-fd\x004\0');
    writeFileSync(join(proc, '777/environ'), '');
    mkdirSync(join(proc, '778'), { recursive: true });
    writeFileSync(join(proc, '778/cmdline'), 'adb\0-L\0tcp:5037\0fork-server\0server\0');
    writeFileSync(join(proc, '778/environ'), '');
    const asked = [];
    const runner = (program, args) => {
      asked.push(args.join(' '));
      assert.ok(args.includes('-L') && !args.includes('kill-server') && !args.includes('start-server'), 'read only, never launches or stops');
      return args.includes('tcp:127.0.0.1:5055') ? `List of devices attached\n${S24.serial}\tdevice\n` : 'List of devices attached\n';
    };
    const phone = { name: 'S24', lock: 's24', serial: S24.serial, model: S24.model, users: [0], port: 5060 };
    const holders = foreignHolders(phone, { env: { HUB_ADB: '/x/adb' }, runner, procRoot: proc });
    assert.deepEqual(holders.map(holder => [holder.port, holder.pid]), [[5055, 777]]);
    assert.equal(asked.length, 2);
    const hint = awayHint(phone, holders);
    assert.match(hint, /another adb server that holds its USB interface \(port 5055 pid 777/);
    assert.match(hint, /never stops a server it does not own/);
    assert.equal(awayHint(phone, []), '');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------------- MOBI-53: the USB handoff

test('MOBI-53: lease s24 takes the phone from the server holding its USB interface with detach, never a kill, and release gives it back with attach', async () => {
  const f = side();
  try {
    f.list(5037, `${S24.serial}\tdevice\n${idOf(S26)}\tdevice\n`);
    const lease = await f.cli(['lease', 's24', '--for', '5m', '--why', 'qa run', '--id', 'qa-h1']);
    assert.equal(lease.code, 0, lease.err);
    assert.deepEqual(f.adbCalls(), ['[5060] kill-server', '[] -L tcp:127.0.0.1:5037 devices', `[] -L tcp:127.0.0.1:5037 -s ${S24.serial} detach`], 'the deploys\' server is asked to let go of the S24 only, and keeps running');
    assert.deepEqual(readHandoff({ lock: 's24', serial: S24.serial }, { env: f.env }).servers, [{ port: 5037, pid: 4242 }]);
    const released = await f.cli(['release', 'qa-h1']);
    assert.equal(released.code, 0, released.err);
    assert.deepEqual(f.adbCalls().slice(3), ['[5060] kill-server', '[] -L tcp:127.0.0.1:5037 devices', `[] -L tcp:127.0.0.1:5037 -s ${S24.serial} attach`], 'the hub\'s server stops first, then the same server, which lists the phone as detached, takes it back');
    assert.equal(readHandoff({ lock: 's24', serial: S24.serial }, { env: f.env }), null);
    assert.ok(!f.adbCalls().some(call => /\[5037\]|kill-server.*5037|5037.*kill-server/.test(call)), 'nothing ever stops the deploys\' server');
  } finally { f.cleanup(); }
});

test('MOBI-53: a wireless listing of the phone (the S26 style id) or a server that already let go is not a USB holder', () => {
  const asked = [];
  const runner = (program, args) => { asked.push(args.join(' ')); return args.includes('tcp:127.0.0.1:5037') ? `List of devices attached\n${idOf(S24)}\tdevice\n192.168.1.40:5555\tdevice\n` : `List of devices attached\n${S24.serial}\tdetached\n`; };
  const phone = { name: 'S24', lock: 's24', serial: S24.serial, port: 5060 };
  const inventoryOf = () => ({ adb_servers: [{ port: 5037, pid: 1 }, { port: 5038, pid: 2 }, { port: 5060, pid: 3 }], emulators: [], xvfb: [] });
  assert.deepEqual(usbHolders(phone, { env: { HUB_ADB: '/x/adb' }, runner, inventoryOf }), []);
  assert.deepEqual(asked, ['-L tcp:127.0.0.1:5037 devices', '-L tcp:127.0.0.1:5038 devices'], 'the phone\'s own QA server is never asked');
});

test('MOBI-53: a lease that dies before its release leaves the record; the free-lock sweep reclaims its lock, stops the QA server and gives the phone back, once', async () => {
  const f = side();
  try {
    f.list(5037, `${S24.serial}\tdevice\n`);
    const lease = await f.cli(['lease', 's24', '--for', '5m', '--why', 'qa run', '--id', 'qa-h2']);
    assert.equal(lease.code, 0, lease.err);
    const phone = { name: 'S24', lock: 's24', serial: S24.serial, port: 5060 };
    let clock = Date.now();
    const servers = () => [...f.servers, { port: 5060, pid: 6060, cwd: null }];   // the lease's own QA server is still up
    const sweep = () => reapIfFree(phone, { env: f.env, inventoryOf: () => ({ adb_servers: servers(), emulators: [], xvfb: [] }), lock: (name, fn, options) => withLock(name, fn, { env: f.env, log: () => {}, kind: 'hub-job', now: () => clock, ...options }) });
    assert.equal(await sweep(), false, 'the lease is live: the sweep cannot take the lock and touches nothing');
    assert.equal(f.adbCalls().filter(call => call.endsWith('attach') || call.endsWith('kill-server')).length, 1, 'only the lease\'s own start');
    clock += 6 * 60_000;   // the lease ran out without a release (its holder was killed)
    assert.equal(await sweep(), true);
    assert.deepEqual(f.adbCalls().slice(-3), ['[5060] kill-server', '[] -L tcp:127.0.0.1:5037 devices', `[] -L tcp:127.0.0.1:5037 -s ${S24.serial} attach`]);
    assert.equal(readHandoff(phone, { env: f.env }), null);
    assert.equal(await sweep(), true, 'the QA server still shows in this fixture\'s inventory, so the sweep runs again');
    assert.equal(f.adbCalls().filter(call => call.endsWith('attach')).length, 1, 'given back once');
    assert.ok(!existsSync(join(f.env.HUB_LOCK_DIR, 's24.lock')), 'the sweep let the lock go');
  } finally { f.cleanup(); }
});

test('MOBI-53: a quiet phone (no QA server, no record) never has its lock touched by the sweep', async () => {
  const f = side();
  try {
    let took = 0;
    const ran = await reapIfFree({ name: 'S24', lock: 's24', serial: S24.serial, port: 5060 }, { env: f.env, inventoryOf: () => ({ adb_servers: f.servers, emulators: [], xvfb: [] }), lock: async () => { took += 1; return true; } });
    assert.deepEqual([ran, took, f.adbCalls()], [false, 0, []]);
  } finally { f.cleanup(); }
});

test('MOBI-53: two leases racing for the S24: the second waits, and each takes the phone from the deploys\' server and gives it back in turn', async () => {
  const f = side();
  try {
    f.list(5037, `${S24.serial}\tdevice\n`);
    const first = await f.cli(['lease', 's24', '--for', '5m', '--why', 'qa a', '--id', 'qa-a']);
    assert.equal(first.code, 0, first.err);
    const second = f.cli(['lease', 's24', '--for', '5m', '--why', 'qa b', '--id', 'qa-b', '--wait', '30']);
    await new Promise(done => setTimeout(done, 100));
    const handoffs = () => f.adbCalls().filter(call => /(detach|attach)$/.test(call)).map(call => call.split(' ').at(-1));
    assert.deepEqual(handoffs(), ['detach'], 'the second lease waits: it asks nothing while the first holds the phone');
    assert.equal((await f.cli(['release', 'qa-a'])).code, 0);
    const got = await second;
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(handoffs(), ['detach', 'attach', 'detach'], 'the first gives it back before the second takes it');
    assert.deepEqual(readHandoff({ lock: 's24', serial: S24.serial }, { env: f.env }).servers, [{ port: 5037, pid: 4242 }]);
    assert.equal((await f.cli(['release', 'qa-b'])).code, 0);
    assert.deepEqual(handoffs(), ['detach', 'attach', 'detach', 'attach']);
    assert.equal(readFileSync(join(f.root, 'listed-5037'), 'utf8').trim().split('\n').at(-1), `${S24.serial}\tdevice`, 'the deploys\' server has the phone again');
    assert.ok(!f.adbCalls().some(call => /kill-server/.test(call) && !call.startsWith('[5060]')), 'only the QA port is ever stopped');
  } finally { f.cleanup(); }
});

test('MOBI-53: the deploys\' server restarted while the lease was live is not asked to attach; a failed attach stays in the record for the next sweep', () => {
  const root = mkdtempSync(join(tmpdir(), 'usb-handoff-'));
  try {
    const env = { HUB_ADB: '/x/adb', HUB_LOCK_DIR: join(root, 'locks') };
    const phone = { name: 'S24', lock: 's24', serial: S24.serial, port: 5060 };
    const asked = [];
    let listed = `List of devices attached\n${S24.serial}\tdevice\n`;
    let attachFails = false;
    const runner = (program, args) => {
      asked.push(args.join(' '));
      if (args.at(-1) === 'attach' && attachFails) throw new Error('error: device not found');
      return args.at(-1) === 'devices' ? listed : '';
    };
    let servers = [{ port: 5037, pid: 100 }, { port: 5040, pid: 200 }];
    const inventoryOf = () => ({ adb_servers: servers, emulators: [], xvfb: [] });
    assert.deepEqual(takeUsb(phone, { env, runner, inventoryOf }), [{ port: 5037, pid: 100 }, { port: 5040, pid: 200 }]);
    listed = `List of devices attached\n${S24.serial}\tdetached\n`;
    servers = [{ port: 5037, pid: 101 }, { port: 5040, pid: 200 }];   // 5037 restarted mid-lease: a new server never detached the phone
    asked.length = 0;
    attachFails = true;   // the phone was unplugged at the end of the hold
    assert.deepEqual(giveUsbBack(phone, { env, runner, inventoryOf }), []);
    assert.deepEqual(asked, ['-L tcp:127.0.0.1:5040 devices', `-L tcp:127.0.0.1:5040 -s ${S24.serial} attach`], 'the restarted 5037 is never asked');
    assert.deepEqual(readHandoff(phone, { env }).servers, [{ port: 5040, pid: 200 }], 'the restarted server is dropped; the failed one is kept');
    attachFails = false;
    asked.length = 0;
    assert.deepEqual(giveUsbBack(phone, { env, runner, inventoryOf }), [{ port: 5040, pid: 200 }], 'the next sweep asks again');
    assert.equal(readHandoff(phone, { env }), null);
    // a server that already lists the phone's USB transport has it: dropped without an attach
    listed = `List of devices attached\n${S24.serial}\tdevice\n`;
    takeUsb(phone, { env, runner: (program, args) => (args.at(-1) === 'devices' ? listed : ''), inventoryOf });
    asked.length = 0;
    assert.deepEqual(giveUsbBack(phone, { env, runner, inventoryOf }), []);
    assert.deepEqual(asked, ['-L tcp:127.0.0.1:5037 devices', '-L tcp:127.0.0.1:5040 devices']);
    assert.equal(readHandoff(phone, { env }), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('MOBI-53: each server is in the hand-back record before it is asked to let go, and one that refuses is dropped from it', () => {
  const root = mkdtempSync(join(tmpdir(), 'usb-intent-'));
  try {
    const env = { HUB_ADB: '/x/adb', HUB_LOCK_DIR: join(root, 'locks') };
    const phone = { name: 'S24', lock: 's24', serial: S24.serial, port: 5060 };
    const seen = [];
    const runner = (program, args) => {
      if (args.at(-1) === 'detach') {
        seen.push(readHandoff(phone, { env })?.servers ?? null);   // what a holder killed right here would leave
        if (args.includes('tcp:127.0.0.1:5041')) throw new Error('error: failed to detach');
        return '';
      }
      return `List of devices attached\n${S24.serial}\tdevice\n`;
    };
    const inventoryOf = () => ({ adb_servers: [{ port: 5037, pid: 100 }, { port: 5041, pid: 300 }], emulators: [], xvfb: [] });
    assert.deepEqual(takeUsb(phone, { env, runner, inventoryOf }), [{ port: 5037, pid: 100 }]);
    assert.deepEqual(seen, [[{ port: 5037, pid: 100 }], [{ port: 5037, pid: 100 }, { port: 5041, pid: 300 }]]);
    assert.deepEqual(readHandoff(phone, { env }).servers, [{ port: 5037, pid: 100 }]);
    // the record cannot be written: no server is asked to let go
    rmSync(join(root, 'locks'), { recursive: true, force: true });
    writeFileSync(join(root, 'locks'), 'not a directory');
    seen.length = 0;
    assert.deepEqual(takeUsb(phone, { env, runner, inventoryOf }), []);
    assert.deepEqual(seen, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('MOBI-53: a server that will not let go keeps the phone: no record, the lease is HUB_DEVICE_AWAY and the hint names it', async () => {
  const f = side();
  try {
    f.present.delete(S24.serial);
    f.list(5037, `${S24.serial}\tdevice\n`);
    // the fake adb fails a detach
    writeFileSync(f.env.HUB_ADB, `#!/bin/sh\necho "[$ANDROID_ADB_SERVER_PORT] $*" >> "${join(f.root, 'adb-calls.log')}"\ncase "$*" in *detach*) echo "error: failed to detach" >&2; exit 1;; esac\nif [ "$1" = "-L" ] && [ "$3" = "devices" ]; then cat "${join(f.root, 'listed-5037')}"; fi\nexit 0\n`);
    const lease = await f.cli(['lease', 's24', '--for', '5m', '--why', 'qa run', '--id', 'qa-h3', '--wait', '0']);
    assert.equal(lease.code, 75, lease.err);
    assert.match(lease.err, /s24 is away/);
    assert.deepEqual(f.adbCalls().filter(call => call.includes('-L')), ['[] -L tcp:127.0.0.1:5037 devices', `[] -L tcp:127.0.0.1:5037 -s ${S24.serial} detach`, '[] -L tcp:127.0.0.1:5037 devices'], 'asked once, then read again for the hint that names it');
    assert.equal(readHandoff({ lock: 's24', serial: S24.serial }, { env: f.env }), null);
    assert.ok(!f.adbCalls().some(call => call.endsWith('attach')));
  } finally { f.cleanup(); }
});
