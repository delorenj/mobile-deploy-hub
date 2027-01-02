// Says when Apple changes its mind about any of our apps, and files one ticket per rejection (docs/apple-review.md).
// Candybar runs it hourly (.candybars/mobile-deploy-hub-apple-review). It only reads Apple. What it saw last is in
// ~/.local/state/mobile-deploy-hub/apple-review.json; the ticket and the notice go out before that is saved, so a run
// that dies in between repeats them: the ticket by its key is the same one, the notice may come twice.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { reviewSnapshot } from './apple-review-snapshot.mjs';
import { ascClient } from './ci/lib/asc.mjs';
import { isEntry } from './ci/lib/entry.mjs';

const REFUSED = new Set(['REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY']);
const plain = state => String(state).toLowerCase().replaceAll('_', ' ');

// One app as the watch remembers it: each version's state, and whether anything of it stands refused (an in-app
// purchase can be refused while the version itself is not, which only the submission shows).
export function standing(app) {
  const versions = Object.fromEntries(app.versions.map(v => [`${v.version} ${v.platform}`, v.state]));
  const refused = app.versions.some(v => REFUSED.has(v.state)) || app.submissions.some(s => s.state === 'UNRESOLVED_ISSUES');
  return { name: app.name, versions, refused };
}

// What to say and file, and what to remember. An app Apple would not answer for keeps its old standing; an app seen for
// the first time is only remembered. `round` counts an app's rejections, so each one gets its own ticket key.
export function compare(before, apps) {
  const after = { ...before }, notices = [], tickets = [], unread = [];
  for (const app of apps) {
    if (app.error) { unread.push(`${app.name}: ${app.error}`); continue; }
    const old = before[app.id], now = standing(app);
    const rejected = old !== undefined && now.refused && !old.refused;
    const round = (old?.round ?? 0) + (rejected ? 1 : 0);
    after[app.id] = { ...now, round };
    if (!old) continue;
    for (const [version, state] of Object.entries(now.versions)) if (old.versions[version] !== state) notices.push(`${now.name} ${version}: ${plain(state)}`);
    if (rejected) tickets.push({ key: `apple-review:${app.id}:${round}`, app: now.name });
  }
  return { after, notices, tickets, unread };
}

export const ticketText = app => `Apple refused ${app}. Jarad's standing order of 2027-01-01: do everything needed to answer an App Store rejection, without asking first.

Read Apple's message in App Store Connect, answer it and send the app back to review by docs/apple-review.md in this repo.

Done when the app is waiting for review again and Apple's reasons are covered in docs/apple-review.md, so that no other app of ours is refused for them.`;

export async function watch({ snapshot, read, write, notify, file }) {
  const { after, notices, tickets, unread } = compare(read(), await snapshot());
  for (const ticket of tickets) notices.push(`${ticket.app}: rejected, ticket ${file(ticket)}`);
  if (notices.length) notify(notices.join('\n'), tickets.length > 0);
  write(after);
  return { notices, unread };
}

const STATE = join(homedir(), '.local/state/mobile-deploy-hub/apple-review.json');
const bin = name => join(homedir(), '.local/bin', name);

function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 90_000, ...options });
  if (result.status !== 0) throw new Error(`${args[0]}: ${(result.stderr || result.error?.message || 'failed').trim().slice(0, 400)}`);
  return result.stdout;
}

const live = {
  snapshot: () => reviewSnapshot(ascClient()),
  read() { try { return JSON.parse(readFileSync(STATE, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; } },
  write(value) {
    mkdirSync(dirname(STATE), { recursive: true });
    writeFileSync(`${STATE}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(`${STATE}.tmp`, STATE);
  },
  notify: (text, urgent) => run(bin('ntfy-alert'), ['--title', 'App Store review', '--priority', urgent ? 'high' : 'default', text]),
  // px finds its board from the checkout it runs in, and the installed tree is not one.
  file: ({ key, app }) => /[A-Z][A-Z0-9]*-\d+/.exec(run(bin('px'), ['task', 'create', `Apple refused ${app}: answer it and send it back`, '--state', 'Todo', '--priority', 'high', '--labels', 'apple-review,agent-filed', '--idempotency-key', key, '-d', ticketText(app)], { cwd: join(homedir(), 'code/mobile-deploy-hub') }))?.[0] ?? 'on the MOBI board',
};

if (isEntry(import.meta.url)) {
  try {
    const { notices, unread } = await watch(live);
    console.log(notices.length ? notices.join('\n') : 'APPLE_REVIEW no change');
    if (unread.length) { console.error(`APPLE_REVIEW unread\n${unread.join('\n')}`); process.exitCode = 1; }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
