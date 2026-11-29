// Query-owned supervisor: never reads authorities, so disconnect/deadline cleanup cannot block on them.
import { fork } from 'node:child_process';

const deadline = Number(process.argv[2]);
let reader;
let timer;
let finished = false;
const stopReader = () => {
  if (!reader?.pid) return;
  // Only the process group created by this query, never an inventory PID.
  try { process.kill(-reader.pid, 'SIGKILL'); } catch { reader.kill('SIGKILL'); }
};
const finish = message => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  stopReader();
  if (process.connected) {
    if (message) process.send(message, () => { if (process.connected) process.disconnect(); });
    else process.disconnect();
  }
};
process.once('disconnect', () => finish());
process.once('exit', stopReader);

if (!process.connected || !Number.isSafeInteger(deadline) || deadline <= Date.now()) finish({ error: 'timeout' });
else {
  timer = setTimeout(() => finish({ error: 'timeout' }), deadline - Date.now());
  try {
    reader = fork(new URL('./farm-snapshot-worker.mjs', import.meta.url), [String(deadline - Date.now())], {
      env: process.env, execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    reader.on('message', message => {
      if (finished) return;
      if (message.snapshot) finish(message);
      else if (message.partial && process.connected) process.send(message, error => { if (error) finish(); });
    });
    reader.once('error', () => finish({ error: 'WORKER_EXIT' }));
    reader.once('exit', () => {
      if (!finished) finish({ error: 'WORKER_EXIT' });
      // The reader has been reaped: do not signal a reused PID from our exit listener.
      reader = null;
    });
  } catch { finish({ error: 'WORKER_EXIT' }); }
}
