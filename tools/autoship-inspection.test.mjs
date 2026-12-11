import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectRemote, reconcile } from './autoship.mjs';
import { realGh } from './deploy.mjs';

const repo = 'example/app', sha = 'a'.repeat(40), commitSha = sha;
const app = { slug: 'app', auto_ship: { enabled: true, quiet_minutes: 20, min_interval_minutes: 60 } };
const date = '2026-12-10T10:00:00Z';
const entry = (message = 'feat: code') => ({ sha: commitSha, commit: { message, committer: { date } } });
const comparison = () => ({ status: 'ahead', total_commits: 1, head_commit: { sha }, commits: [entry()] });

// The subprocess is a fixture, not a GitHub client. It applies the exact requested --jq before emitting stdout.
function fixture(responses, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'autoship-gh-'));
  const prior = process.env.PATH, previous = process.env.AUTOSHIP_FIXTURE;
  try {
    writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses));
    const executable = join(dir, 'gh');
    writeFileSync(executable, `#!${process.execPath}\nconst fs = require('node:fs');\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\nconst data = JSON.parse(fs.readFileSync(process.env.AUTOSHIP_FIXTURE, 'utf8'));\nconst value = data[args[1]];\nif (value === undefined) { console.error('unexpected endpoint ' + args[1]); process.exit(2); }\nconst input = JSON.stringify(value);\nif (args[2] === '--jq') { const p = spawnSync('/usr/bin/jq', ['-c', args[3]], { input, encoding: 'utf8', maxBuffer: 20_000_000 }); if (p.status !== 0) { console.error(p.stderr); process.exit(2); } process.stdout.write(p.stdout); } else process.stdout.write(input);\n`);
    chmodSync(executable, 0o700);
    process.env.PATH = `${dir}:${prior}`;
    process.env.AUTOSHIP_FIXTURE = join(dir, 'responses.json');
    return fn();
  } finally {
    process.env.PATH = prior;
    if (previous === undefined) delete process.env.AUTOSHIP_FIXTURE; else process.env.AUTOSHIP_FIXTURE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}
function responses({ history = comparison(), pages = [[{ filename: 'src/a.js', status: 'modified' }]] } = {}) {
  const data = { [`repos/${repo}/tags?per_page=100`]: [{ name: 'v1.0.0' }], [`repos/${repo}/compare/v1.0.0...${sha}?per_page=100`]: history };
  pages.forEach((files, i) => { data[`repos/${repo}/commits/${commitSha}?per_page=100&page=${i + 1}`] = { sha: commitSha, files }; });
  return data;
}

test('large patches reproduce old spawnSync ENOBUFS and are projected before autoship buffers output', () => {
  const huge = 'x'.repeat(3_000_000);
  const data = responses({ history: { ...comparison(), files: [{ filename: 'src/a.js', patch: huge }] }, pages: [[{ filename: 'src/a.js', status: 'modified', patch: huge }]] });
  fixture(data, () => {
    const oldPath = args => realGh(args.slice(0, 2));
    assert.throws(() => inspectRemote(repo, app, sha, oldPath), /ENOBUFS/);
    const observed = [];
    const result = inspectRemote(repo, app, sha, args => { const out = realGh(args); observed.push(out.length); return out; });
    assert.deepEqual(result, [{ message: 'feat: code', date, files: ['src/a.js'] }]);
    assert.ok(observed.every(size => size < 1000), `projected output sizes: ${observed}`);
    console.log(`fixture patch bytes=${huge.length}, old=ENOBUFS, projected=${observed.join(',')}`);
  });
});

test('inspector checks complete history and every paginated file, including rename origin', () => {
  const first = Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md`, status: 'modified' }));
  const data = responses({ pages: [first, [{ filename: 'docs/renamed.md', status: 'renamed', previous_filename: 'src/old.js' }]] });
  fixture(data, () => {
    const commits = inspectRemote(repo, app, sha);
    assert.equal(commits[0].files.length, 102);
    assert.ok(commits[0].files.includes('src/old.js'));
  });
});

test('missing or malformed history and file evidence fails closed', () => {
  const cases = [
    responses({ history: { ...comparison(), commits: null } }),
    responses({ history: { ...comparison(), total_commits: 2 } }),
    responses({ history: { ...comparison(), commits: [{ ...entry(), sha: 'b'.repeat(40) }] } }),
    responses({ history: { ...comparison(), commits: [{ ...entry(), commit: { message: 'x' } }] } }),
    responses({ pages: [null] }),
    responses({ pages: [[{ status: 'modified' }]] }),
    responses({ pages: [[{ filename: 'docs/a.md', status: 'renamed' }]] }),
    responses({ pages: [Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md`, status: 'modified' }))] }),
  ];
  for (const data of cases) fixture(data, () => assert.throws(() => inspectRemote(repo, app, sha)));
});

test('actual inspection drives docs, release, source and duplicate decisions without real dispatch', async () => {
  for (const [message, files, book, expected] of [
    ['docs: update', [{ filename: 'docs/a.md', status: 'modified' }], {}, 'UP_TO_DATE'],
    ['chore(release): v1.0.1', [{ filename: 'src/a.js', status: 'modified' }], {}, 'UP_TO_DATE'],
    ['feat: code', [{ filename: 'src/a.js', status: 'modified' }], {}, 'DISPATCH'],
    ['feat: code', [{ filename: 'src/a.js', status: 'modified' }], { dispatched: { sha } }, 'FAILED'],
  ]) {
    const data = responses({ history: { ...comparison(), commits: [entry(message)] }, pages: [files] });
    const commits = fixture(data, () => inspectRemote(repo, app, sha));
    let ships = 0;
    const deps = { listRuns: async () => [], mainSha: async () => sha, inspect: async () => commits, receipts: { read: () => book, write: () => {} }, lock: (_, f) => f(), ship: async () => { ships++; return { verdict: 'COMPLETE' }; }, now: () => Date.parse('2026-12-10T12:00:00Z'), log: () => {} };
    assert.equal(await reconcile(repo, app, deps), expected);
    assert.equal(ships, expected === 'DISPATCH' ? 1 : 0);
  }
});
