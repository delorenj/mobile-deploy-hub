// The enroll consumer's command journal (MOBI-60): one private JSON file under the hub's XDG state root, separate from the Registry (the
// device inventory) and from the best-effort Event Log. It records what the consumer did with each command, keyed by command_id, so a
// redelivered command is answered from the record instead of acting twice, and a terminal reply or fact that did not reach the bus is
// published again after a restart. It holds identifiers, a fingerprint and outcomes only, never the command's data: a field the contract
// refuses (a pairing code, say) is never written down.
//
// Writes are atomic (a sibling .part, fsync, rename) and serial (the consumer handles one command at a time). An unreadable file is moved
// aside (<file>.corrupt-<ms>) and the journal starts empty: a command redelivered after that runs again, which enrollment survives (the
// same name and identity already enrolled is a no-op).
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const KEEP_MS = 8 * 24 * 3600 * 1000; // past BLOODBANK_COMMANDS max_age (7 d): no redelivery can outlive a record
export const KEEP_MAX = 2000;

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
      this.#entries = parsed.entries;
    } catch (error) {
      const aside = `${this.#file}.corrupt-${this.#now()}`;
      renameSync(this.#file, aside);
      this.#log(`HUB_ENROLL_JOURNAL_CORRUPT moved to ${aside}: ${String(error?.message ?? error).split('\n')[0]}`);
      this.#entries = {};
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

  entries() { return structuredClone(this.#entries); }

  // Drop finished records past KEEP_MS, then the oldest finished ones past KEEP_MAX. An unfinished record is never dropped.
  #prune() {
    const cutoff = this.#now() - KEEP_MS;
    const finished = ([, entry]) => entry.state === 'done' && entry.reply?.published === true;
    for (const [id, entry] of Object.entries(this.#entries)) {
      if (finished([id, entry]) && Date.parse(entry.updated_at) < cutoff) delete this.#entries[id];
    }
    const all = Object.entries(this.#entries);
    if (all.length <= KEEP_MAX) return;
    const old = all.filter(finished).sort(([, a], [, b]) => Date.parse(a.updated_at) - Date.parse(b.updated_at));
    for (const [id] of old.slice(0, all.length - KEEP_MAX)) delete this.#entries[id];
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
