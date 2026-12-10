// The enroll consumer's command journal (MOBI-60): one private JSON file under the hub's XDG state root, separate from the Registry (the
// device inventory) and from the best-effort Event Log. It records outcomes keyed by correlation (older entries use command_id), with
// per-command replies, so a redelivery reuses the logical outcome and retries unpublished facts and replies. It holds identifiers, a
// fingerprint and outcomes, not the command payload: fields the contract refuses are never written down.
//
// Writes are atomic (a sibling .part, fsync, rename) and serial (the consumer handles one command at a time). An unreadable
// journal is a hard stop: starting empty could issue a second, contradictory terminal outcome.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const KEEP_MS = 8 * 24 * 3600 * 1000; // past BLOODBANK_COMMANDS max_age (7 d)

export const stateDir = (env = process.env, home = env.HOME || homedir()) => env.HUB_ENROLL_STATE_DIR || join(home, '.local/state/mobile-deploy-hub/enroll');

export class Journal {
  #file;
  #now;
  #log;
  #entries = {};

  constructor({ file, now = Date.now, log = () => {} }) {
    this.#file = file;
    this.#now = now;
    this.#log = log;
    this.#load();
  }

  #load() {
    let text;
    try { text = readFileSync(this.#file, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed?.version !== 1 || parsed.entries === null || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) throw new Error('not a version 1 journal');
      const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
      const map = value => value === undefined || (record(value) && Object.values(value).every(record));
      if (!Object.values(parsed.entries).every(entry => record(entry) && map(entry.replies) && map(entry.pending_replies) && (entry.facts === undefined || Array.isArray(entry.facts)))) throw new Error('a journal entry is not a record');
      this.#entries = parsed.entries;
    } catch {
      throw Object.assign(new Error('HUB_ENROLL_JOURNAL_CORRUPT: refusing to start without the prior outcomes'), { code: 'HUB_ENROLL_JOURNAL_CORRUPT' });
    }
  }

  get(commandId) {
    const entry = this.#entries[commandId];
    return entry ? structuredClone(entry) : null;
  }

  // Replaces the record of `commandId` and writes the file before returning: a caller that acts after `put` has it on disk.
  put(commandId, entry) {
    this.#entries[commandId] = { ...structuredClone(entry), updated_at: new Date(this.#now()).toISOString() };
    this.#prune();
    this.#write();
  }

  // Re-keys a record in one write: there is never a file with both keys or neither.
  move(from, to) {
    const entry = this.#entries[from];
    if (!entry) return;
    delete this.#entries[from];
    this.#entries[to] = { ...entry, updated_at: new Date(this.#now()).toISOString() };
    this.#prune();
    this.#write();
  }

  entries() { return structuredClone(this.#entries); }

  // Retain every finished record through the stream retention window; never cap by count.
  #prune() {
    const cutoff = this.#now() - KEEP_MS;
    const finished = ([, entry]) => entry.state === 'done' && (entry.reply?.published === true || Object.values(entry.replies ?? {}).some(reply => reply.published === true)) && Object.values(entry.replies ?? {}).every(reply => reply.published === true);
    for (const [id, entry] of Object.entries(this.#entries)) {
      if (finished([id, entry]) && Date.parse(entry.updated_at) < cutoff) delete this.#entries[id];
    }
  }

  #write() {
    mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
    const part = `${this.#file}.part`;
    const fd = openSync(part, 'w', 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ version: 1, entries: this.#entries })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(part, this.#file);
  }
}
