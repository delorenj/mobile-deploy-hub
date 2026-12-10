// Dedicated QA phones (MOBI-48): the phones the owner donated to the hub as QA devices, as the hub works with them. One derivation
// for both consumers, hub-device (its lease takes the phone and gives QA tools a server to use) and the catch-up (it installs the
// current build of every hub app under the phone's own lock).
//
// A dedicated phone is declared in the private QA file (lib/qa-devices.mjs) and must also be an `android_extra` phone in devices.json
// (same serial, same model): the lock is the lowercase name, so the lease on that name is the reservation. The deploy phone can never
// be dedicated, and a dedicated phone without a valid `allowed_users` list is refused: the hub installs only to those Android users.
//
// The hub-owned adb server. Only one adb server can own a phone's USB interface, so a dedicated phone gets exactly one server of the
// hub's: a fixed port per phone (`HUB_QA_ADB_PORT_BASE`, default 5060, plus the phone's place in android_extra), started on demand by
// whoever holds the phone's lock (adb's own `start-server`, with that port in its environment), reaped when the hold ends and
// whenever a free lock still has one. It never auto-connects mDNS phones (the S26 belongs to the deploys' server), and `hub-device
// lease|run` hands the port to QA tools as ANDROID_ADB_SERVER_PORT. Another adb server already holding the phone's USB interface is
// never killed. Since MOBI-53 it is asked to let go instead (`takeUsb`: adb's own `detach`, which leaves that server running and
// remembers the detach across replugs) and is given the phone back when the hold ends (`giveUsbBack`: `attach`), so the phone moves
// between servers with no kill-server and no start-server by hand. A phone no server would let go of still reads as away, naming it.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inventory } from '../../device/inventory.mjs';
import { adbEnv, adbPath, idMatchesSerial, parseDeviceList } from './adb.mjs';
import { runBounded } from './exec.mjs';
import { lockDir, withLock } from './lock.mjs';
import { readQaEntries } from './qa-devices.mjs';

export const DEFAULT_QA_PORT_BASE = 5060;
// A hub QA server's ports are a small, fixed range above the base: never the deploys' 5037, never an emulator's.
export const QA_PORT_SPAN = 20;

export function qaPortBase(env = process.env) {
  const asked = Number(env.HUB_QA_ADB_PORT_BASE);
  return Number.isInteger(asked) && asked >= 1024 && asked + QA_PORT_SPAN < 65536 ? asked : DEFAULT_QA_PORT_BASE;
}

// The dedicated phones: `{phones, problems}`. Each phone is `{name, lock, model, serial, users, port}`; every entry that cannot be
// served is a line in `problems` (by name, never by serial) and is left out. `entries` is the QA file's (a test hands its own).
export function dedicatedPhones({ devices, env = process.env, home = env.HOME || homedir(), entries } = {}) {
  const found = entries ?? readQaEntries({ env, home });
  const extra = devices.android_extra ?? [];
  const phones = [];
  const problems = [];
  for (const [index, entry] of found.entries()) {
    if (!entry.dedicated) continue;
    const label = `qa-devices entry ${index} ("${entry.name}")`;
    if (entry.serial === devices.android.serial) { problems.push(`${label} names the deploy phone, which can never be dedicated; skipped`); continue; }
    const place = extra.findIndex(phone => phone.serial === entry.serial);
    if (place === -1) { problems.push(`${label} is not an android_extra phone in devices.json; skipped`); continue; }
    const declared = extra[place];
    if (entry.model && declared.model && entry.model !== declared.model) { problems.push(`${label} has model ${entry.model}, devices.json says ${declared.model}; skipped`); continue; }
    if (!entry.allowed_users) { problems.push(`${label} has no allowed_users (a list of Android user ids); the hub installs nowhere without it, skipped`); continue; }
    phones.push({ name: declared.name, lock: declared.name.toLowerCase(), model: declared.model, serial: declared.serial, users: entry.allowed_users, port: qaPortBase(env) + place });
  }
  return { phones, problems };
}

// The dedicated phone that sits on this lock name (hub-device's lock for a phone word), or null. Never throws: a broken QA file means none.
export function dedicatedPhoneOfLock(lock, { devices, env = process.env, home = env.HOME || homedir() } = {}) {
  try { return dedicatedPhones({ devices, env, home }).phones.find(phone => phone.lock === lock) ?? null; } catch { return null; }
}

// What a client of the hub's server runs with: that server's port, none of a caller's own pins, no mDNS auto-connect (checked by adb
// when it starts the server).
export function qaAdbEnv(env, port) {
  const next = { ...adbEnv(env), ANDROID_ADB_SERVER_PORT: String(port), ADB_MDNS_AUTO_CONNECT: '0' };
  for (const name of ['ANDROID_SERIAL', 'ADB_SERVER_SOCKET', 'ANDROID_ADB_SERVER_ADDRESS']) delete next[name];
  return next;
}

const inQaRange = (port, env) => Number.isInteger(port) && port >= qaPortBase(env) && port < qaPortBase(env) + QA_PORT_SPAN;

// Stops the hub's QA server on `port`, and only that one: `kill-server` through the port's own client, never a signal, never another
// port. Refuses a port outside the QA range. Returns true when the command ran; a server that was not there is fine.
export function reapQaServer({ port, env = process.env, home = homedir(), runner = runBounded } = {}) {
  if (!inQaRange(port, env)) throw new Error(`port ${port} is not in the hub's QA adb range ${qaPortBase(env)}-${qaPortBase(env) + QA_PORT_SPAN - 1}; nothing stopped`);
  try {
    runner(adbPath(env, home), ['kill-server'], { env: qaAdbEnv(env, port), timeout: 15_000, label: 'adb kill-server (QA)' });
    return true;
  } catch { return false; }
}

// Whether the lock a phone sits on has no directory: nobody holds it, so no hub QA server has a reason to be running.
export const lockIsFree = (lock, env = process.env) => !existsSync(join(lockDir(env), `${lock}.lock`));

// The free-lock sweep (the catch-up's, every tick): when the phone has a leftover hub QA server or a hand-back record (a lease killed
// before its release, an interrupted pass; MOBI-53), it takes the phone's lock without waiting, so no lease can begin between its look and
// its action, stops that server and gives the phone back to every server that let go of it. A live holder keeps the lock and the sweep
// does nothing; a holder that is proven gone (dead, expired) is reclaimed by the take, which is how an interrupted lease ends. With nothing
// to do the lock is never touched, so a quiet phone writes no events. Returns true when it ran under the lock. Never throws.
export async function reapIfFree(phone, { env = process.env, home = homedir(), runner = runBounded, procRoot, inventoryOf = inventory, log = () => {}, lock } = {}) {
  try {
    const servers = inventoryOf({ ...(procRoot ? { procRoot } : {}), hubAdbPort: phone.port }).adb_servers;
    if (!servers.some(server => server.port === phone.port) && readHandoff(phone, { env }) === null) return false;
    const take = lock ?? ((name, fn, options) => withLock(name, fn, { env, log, kind: 'hub-job', ...options }));
    return await take(phone.lock, () => {
      reapQaServer({ port: phone.port, env, home, runner });
      giveUsbBack(phone, { env, home, runner, procRoot, inventoryOf, log });
      return true;
    }, { timeoutMs: 0, pollMs: 100, timeoutReason: 'catchup-idle' });
  } catch { return false; }
}

// The other adb servers on this host (read from /proc) that list the phone: what keeps the hub's server off its USB interface.
// Read-only, `-L` never launches a server. Never throws.
export function foreignHolders(phone, { env = process.env, home = homedir(), runner = runBounded, procRoot, inventoryOf = inventory } = {}) {
  const held = [];
  try {
    const servers = inventoryOf({ ...(procRoot ? { procRoot } : {}), hubAdbPort: phone.port }).adb_servers.filter(server => server.port !== phone.port);
    for (const server of servers) {
      try {
        const listed = parseDeviceList(runner(adbPath(env, home), ['-L', `tcp:127.0.0.1:${server.port}`, 'devices'], { env: { ...adbEnv(env), RUNNER_TRACKING_ID: '' }, timeout: 8_000, label: 'adb devices (foreign)' }));
        if (listed.some(device => device.state === 'device' && idMatchesSerial(device.id, phone.serial))) held.push({ port: server.port, pid: server.pid, cwd: server.cwd });
      } catch { /* a server that does not answer holds nothing we can name */ }
    }
  } catch { /* no /proc here */ }
  return held;
}

// ---- the USB handoff (MOBI-53) ----
//
// A USB transport's adb id is the phone's serial itself (a wireless id never is: it is `adb-<serial>-…._adb-tls-connect._tcp` or an
// ip:port), so a server that lists that exact id holds the phone's USB interface. A `detached` entry is a server that already let go.
const holdsUsb = (listed, serial) => listed.some(device => device.id === serial && device.state !== 'detached');
const handoffDir = env => join(lockDir(env), 'qa-handoff');
const handoffPath = (phone, env) => join(handoffDir(env), `${phone.lock}.json`);
const asks = (env, home, runner, port, args, label) => runner(adbPath(env, home), ['-L', `tcp:127.0.0.1:${port}`, ...args], { env: { ...adbEnv(env), RUNNER_TRACKING_ID: '' }, timeout: 8_000, label });

// What the hub asked to let go of the phone and has not yet given it back: `{serial, servers: [{port, pid}]}`, or null.
export function readHandoff(phone, { env = process.env } = {}) {
  try {
    const record = JSON.parse(readFileSync(handoffPath(phone, env), 'utf8'));
    return record && record.serial === phone.serial && Array.isArray(record.servers) ? record : null;
  } catch { return null; }
}
function writeHandoff(phone, servers, env) {
  mkdirSync(handoffDir(env), { recursive: true });
  const path = handoffPath(phone, env);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ format: 1, serial: phone.serial, lock: phone.lock, servers }));
  renameSync(temp, path);
}

// The other adb servers on this host that hold the phone's USB interface: `[{port, pid}]`. Read-only: `-L` never launches a server, and
// the phone's own QA server is never one of them. Never throws.
export function usbHolders(phone, { env = process.env, home = homedir(), runner = runBounded, procRoot, inventoryOf = inventory } = {}) {
  const held = [];
  try {
    const servers = inventoryOf({ ...(procRoot ? { procRoot } : {}), hubAdbPort: phone.port }).adb_servers.filter(server => server.port !== phone.port);
    for (const server of servers) {
      try {
        if (holdsUsb(parseDeviceList(asks(env, home, runner, server.port, ['devices'], 'adb devices (usb holder)')), phone.serial)) held.push({ port: server.port, pid: server.pid });
      } catch { /* a server that does not answer holds nothing we can ask to let go */ }
    }
  } catch { /* no /proc here */ }
  return held;
}

// Run by whoever holds the phone's lock, before its QA server looks for the phone: every other server holding the phone's USB interface
// is asked to let go (`-s <serial> detach`; the server keeps running and its other devices stay). Each server is written to the hand-back
// record before it is asked (a holder killed between the two still leaves the way back; a server the record cannot name is never
// asked), dropped again when it would not let go, and written once more after it did (a release that ran meanwhile and took the record
// leaves it for the next sweep). So the end of the hold gives it back even when the holder dies first (`reapIfFree`). Returns the
// servers that let go. Never throws.
export function takeUsb(phone, { env = process.env, home = homedir(), runner = runBounded, procRoot, inventoryOf = inventory, log = () => {} } = {}) {
  const taken = [];
  for (const holder of usbHolders(phone, { env, home, runner, procRoot, inventoryOf })) {
    const entry = { port: holder.port, pid: holder.pid };
    try { mergeHandoff(phone, env, entry, true); } catch { continue; }
    try {
      asks(env, home, runner, holder.port, ['-s', phone.serial, 'detach'], 'adb detach (QA handoff)');
    } catch {
      // it would not let go: the phone reads as away and the hint names it
      try { mergeHandoff(phone, env, entry, false); } catch { /* a stale entry is only asked to attach a phone it already has */ }
      continue;
    }
    taken.push(entry);
    try { mergeHandoff(phone, env, entry, true); } catch { /* the intent written before the detach already names it */ }
    log(`HUB_QA_HANDOFF ${phone.name}: the adb server on port ${holder.port} (pid ${holder.pid}) let go of its USB interface for the hub's server on port ${phone.port}`);
  }
  return taken;
}

// Adds (`present`) or drops one server in the phone's hand-back record; the record goes when it names no server. Throws when it cannot write.
function mergeHandoff(phone, env, entry, present) {
  const same = server => server.port === entry.port && server.pid === entry.pid;
  const servers = (readHandoff(phone, { env })?.servers ?? []).filter(server => !same(server));
  if (present) servers.push(entry);
  if (servers.length > 0) writeHandoff(phone, servers, env);
  else rmSync(handoffPath(phone, env), { force: true });
}

// The end of a hold, after the phone's QA server is stopped, by whoever holds the phone's lock (the hold's own release, or the sweep that
// took the free lock): each server that let go of the phone for the hub takes it back (`-s <serial> attach`), but only the same server
// (same port, same pid): a server that restarted since never detached it and takes the phone by itself, and one that already lists the
// phone's USB transport has it. A server whose attach failed (the phone unplugged, a timeout) stays in the record, so the next sweep asks
// again; the record goes once no server is left in it. Returns the servers that took it back. Never throws.
export function giveUsbBack(phone, { env = process.env, home = homedir(), runner = runBounded, procRoot, inventoryOf = inventory, log = () => {} } = {}) {
  const given = [];
  try {
    const record = readHandoff(phone, { env });
    if (!record) return given;
    const running = inventoryOf({ ...(procRoot ? { procRoot } : {}), hubAdbPort: phone.port }).adb_servers;
    for (const server of record.servers) {
      if (!running.some(live => live.port === server.port && live.pid === server.pid)) { mergeHandoff(phone, env, server, false); continue; }
      try {
        if (!holdsUsb(parseDeviceList(asks(env, home, runner, server.port, ['devices'], 'adb devices (QA handback)')), phone.serial)) {
          asks(env, home, runner, server.port, ['-s', phone.serial, 'attach'], 'adb attach (QA handoff)');
          given.push(server);
          log(`HUB_QA_HANDBACK ${phone.name}: the adb server on port ${server.port} (pid ${server.pid}) has its USB interface again`);
        }
        mergeHandoff(phone, env, server, false);
      } catch { /* kept: the next sweep asks again */ }
    }
  } catch { /* the next sweep tries again */ }
  return given;
}

// The reason line for a dedicated phone that did not come up on the hub's server.
export function awayHint(phone, holders) {
  if (holders.length === 0) return '';
  const who = holders.map(holder => `port ${holder.port} pid ${holder.pid}${holder.cwd ? ` cwd ${holder.cwd}` : ''}`).join('; ');
  return ` The phone is on another adb server that holds its USB interface (${who}) and did not let go of it when asked (adb detach); the hub never stops a server it does not own, so stop that one (or run its tool under hub-device) and the hub's server on port ${phone.port} takes the phone.`;
}
