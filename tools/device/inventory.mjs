// A read-only inventory of what runs on this host around the shared phone: adb servers, Android emulators and Xvfb
// displays, read from /proc. Each is `managed` (the hub's own: the adb server on the hub's port, or anything that
// carries HUB_MANAGED=1 in its environment or is listed in <lock dir>/managed.json as {"pids": [...]}) or `foreign`
// (somebody else's). Nothing here signals, starts, stops or connects to anything.
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

// Diagnostics are opt-in; returned inventory rows retain the legacy shape. A PID can
// disappear between enumeration and any file read; only those per-PID races are normal.
const report = (onReadError, source, error, racing = false) => {
  if (racing && ['ENOENT', 'ESRCH'].includes(error?.code)) return;
  onReadError?.({ source, error: error?.code ?? 'invalid-record' });
};
const read = (path, onReadError, source) => {
  try { return readFileSync(path); }
  catch (error) { report(onReadError, source, error, true); return null; }
};
const baseName = path => path.slice(path.lastIndexOf('/') + 1);

function environOf(dir, onReadError) {
  const env = {};
  for (const entry of (read(join(dir, 'environ'), onReadError, 'inventory-ownership') ?? Buffer.alloc(0)).toString('utf8').split('\0')) {
    const at = entry.indexOf('=');
    if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return env;
}

const flagValue = (argv, flag) => { const at = argv.indexOf(flag); return at === -1 ? null : argv[at + 1] ?? null; };

// `-L tcp:5037`, `-L tcp:localhost:15170`, `-L tcp:*:5037`: the port is the last field.
function adbServerPort(argv, env) {
  const listen = flagValue(argv, '-L');
  const fromListen = listen && /^tcp:(?:[^:]*:)?(\d+)$/.exec(listen);
  if (fromListen) return Number(fromListen[1]);
  return Number(env.ANDROID_ADB_SERVER_PORT) || 5037;
}

function emulatorPorts(argv) {
  const port = flagValue(argv, '-port');
  if (port && /^\d+$/.test(port)) return Number(port);
  const ports = flagValue(argv, '-ports');
  if (ports && /^\d+/.test(ports)) return Number(/^\d+/.exec(ports)[0]);
  return null;
}

function managedPids(lockRoot, onReadError) {
  try {
    const pids = JSON.parse(readFileSync(join(lockRoot, 'managed.json'), 'utf8')).pids;
    if (!Array.isArray(pids) || pids.some(pid => !Number.isSafeInteger(pid))) report(onReadError, 'inventory-ownership', null);
    return new Set(Array.isArray(pids) ? pids.filter(Number.isSafeInteger) : []);
  } catch (error) {
    if (error?.code !== 'ENOENT') report(onReadError, 'inventory-ownership', error);
    return new Set();
  }
}

export function inventory({ procRoot = '/proc', lockRoot, hubAdbPort = 5037, onReadError } = {}) {
  const registered = lockRoot ? managedPids(lockRoot, onReadError) : new Set();
  const adbServers = [];
  const emulators = [];
  const displays = [];
  let pids = [];
  try { pids = readdirSync(procRoot).filter(entry => /^\d+$/.test(entry)); }
  catch (error) { report(onReadError, 'inventory', error); }
  for (const entry of pids) {
    const dir = join(procRoot, entry);
    const argv = (read(join(dir, 'cmdline'), onReadError, 'inventory') ?? Buffer.alloc(0)).toString('utf8').split('\0').filter(Boolean);
    if (argv.length === 0) continue;
    const pid = Number(entry);
    const program = baseName(argv[0]);
    if (program !== 'adb' && !/^qemu-system-.+/.test(program) && program !== 'emulator' && !program.startsWith('emulator-') && program !== 'Xvfb') continue;
    const env = environOf(dir, onReadError);
    const tagged = env.HUB_MANAGED === '1' || registered.has(pid);
    let cwd = null;
    try { cwd = readlinkSync(join(dir, 'cwd')); }
    catch (error) { report(onReadError, 'inventory-metadata', error, true); }
    if (program === 'adb' && (argv.includes('fork-server') || argv.includes('server'))) {
      const port = adbServerPort(argv, env);
      adbServers.push({ port, pid, managed: tagged || port === hubAdbPort, cwd });
    } else if (/^qemu-system-.+/.test(program) || program === 'emulator' || program.startsWith('emulator-')) {
      const avd = flagValue(argv, '-avd') ?? (argv.find(arg => arg.startsWith('@'))?.slice(1) ?? null);
      if (!avd) continue;
      emulators.push({ avd, console_port: emulatorPorts(argv), adb_server: Number(env.ANDROID_ADB_SERVER_PORT) || 5037, pid, managed: tagged, cwd, qemu: program.startsWith('qemu-system-') });
    } else if (program === 'Xvfb') {
      const display = argv.find(arg => /^:\d+$/.test(arg));
      if (display) displays.push({ display, pid, managed: tagged, cwd });
    }
  }
  // The launcher execs qemu; if a wrapper is still listed beside the qemu of the same AVD, the qemu process is the emulator.
  const seen = new Map();
  for (const { qemu, ...emulator } of emulators) {
    const prior = seen.get(emulator.avd);
    if (!prior || (qemu && !prior.qemu)) seen.set(emulator.avd, { ...emulator, qemu });
  }
  const byPid = (a, b) => a.pid - b.pid;
  return { adb_servers: adbServers.sort(byPid), emulators: [...seen.values()].map(({ qemu, ...emulator }) => emulator).sort(byPid), xvfb: displays.sort(byPid) };
}

// The serial numbers of the USB devices plugged into this host, read from sysfs (each device directory's `serial`), or null when sysfs
// cannot be read (a Mac, a container). A USB phone's serial is its adb serial, so a phone in this set is on USB whatever any adb server
// says (MOBI-53). Read only.
export function usbSerials({ sysRoot = '/sys/bus/usb/devices' } = {}) {
  let entries;
  try { entries = readdirSync(sysRoot); } catch { return null; }
  const serials = new Set();
  for (const entry of entries) {
    try { const serial = readFileSync(join(sysRoot, entry, 'serial'), 'utf8').trim(); if (serial) serials.add(serial); } catch { /* a hub or port with no serial */ }
  }
  return serials;
}
