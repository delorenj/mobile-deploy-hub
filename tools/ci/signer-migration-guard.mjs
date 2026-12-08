// Operator-only command guard. A `hub-device run` lease is finite: do not treat its exported id as
// continuing authority after expiry or reclamation. No catch-up path imports or invokes this program.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { liveLease } from './lib/lock.mjs';
import { sleep } from './lib/pause.mjs';

const marginMs = 30_000; // the uninstall must finish before this safety window closes
const pollMs = 100;

export async function guardedUninstall({ lock, id, host, port, serial, pkg, env = process.env, now = Date.now, lease = liveLease, spawnImpl = spawn } = {}) {
  const owns = () => {
    const held = lease(lock, { env, now });
    if (held?.lease_id !== id || !Number.isFinite(Date.parse(held.expires_at))) return false;
    return Date.parse(held.expires_at) - now() > marginMs &&
      env.HUB_LEASE_ID === id && env.ANDROID_SERIAL === serial && env.ANDROID_ADB_SERVER_PORT === String(port);
  };
  if (typeof env.HUB_LEASE_ID !== 'string' || !/^run-[a-z0-9-]+$/.test(id) ||
      typeof lock !== 'string' || !/^(adb|res-[a-z0-9-]+)$/.test(lock) ||
      !Number.isSafeInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535 ||
      typeof serial !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(serial) ||
      typeof pkg !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg) ||
      host !== '127.0.0.1' || !owns()) throw new Error('operator migration refused: named local Resource Lease is not live and owned with enough time remaining');
  return new Promise((resolve, reject) => {
    const child = spawnImpl('adb', ['-H', host, '-P', String(port), '-s', serial, 'uninstall', pkg], {
      stdio: 'inherit', env: { ...env, ADB_SERVER_SOCKET: '', ANDROID_ADB_SERVER_ADDRESS: '' }, detached: true,
    });
    let ended = false;
    let done = false;
    const cancelled = new AbortController();
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
    const cleanup = () => {
      done = true;
      cancelled.abort();
      for (const signal of signals) process.off(signal, onSignal);
    };
    const onSignal = () => stop();
    const stop = () => {
      if (ended) return;
      ended = true;
      cleanup();
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already exited */ } }
      reject(new Error('operator migration stopped: Resource Lease was lost, nearing expiry, or runner stopped'));
    };
    for (const signal of signals) process.on(signal, onSignal);
    const monitor = async () => {
      while (!done && !ended) {
        await sleep(pollMs, cancelled.signal);
        if (!done && !ended && !owns()) stop();
      }
    };
    void monitor();
    child.on('error', error => { if (!ended) { ended = true; cleanup(); reject(error); } });
    child.on('close', code => {
      if (ended) return;
      ended = true;
      cleanup();
      if (code === 0 && owns()) resolve();
      else reject(new Error('operator migration failed or Resource Lease was lost; do not retry until state is checked'));
    });
  });
}

const entry = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : null;
if (entry === import.meta.url) {
  const [lock, id, host, port, serial, pkg] = process.argv.slice(2);
  guardedUninstall({ lock, id, host, port, serial, pkg })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
