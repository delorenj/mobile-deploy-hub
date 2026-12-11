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
const comparison = () => ({ status: 'ahead', total_commits: 1, base_commit: { sha: 'b'.repeat(40) }, merge_base_commit: { sha: 'b'.repeat(40) }, commits: [entry()] });

// The subprocess is a fixture, not a GitHub client. It applies the exact requested --jq before emitting stdout.
function fixture(responses, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'autoship-gh-'));
  const prior = process.env.PATH, previous = process.env.AUTOSHIP_FIXTURE;
  let deferred = false;
  const cleanup = () => {
    process.env.PATH = prior;
    if (previous === undefined) delete process.env.AUTOSHIP_FIXTURE; else process.env.AUTOSHIP_FIXTURE = previous;
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses));
    const executable = join(dir, 'gh');
    writeFileSync(executable, `#!${process.execPath}\nconst fs = require('node:fs');\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\nconst data = JSON.parse(fs.readFileSync(process.env.AUTOSHIP_FIXTURE, 'utf8'));\nconst value = data[args[1]];\nif (value === undefined) { console.error('unexpected endpoint ' + args[1]); process.exit(2); }\nconst input = JSON.stringify(value.body ?? value);\nconst i = args.indexOf('--jq');\nif (args.includes('--include')) process.stdout.write(value.headers ?? 'HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n');\nif (i >= 0) { const p = spawnSync('/usr/bin/jq', ['-c', args[i+1]], { input, encoding: 'utf8', maxBuffer: 20_000_000 }); if (p.status !== 0) { console.error(p.stderr); process.exit(2); } process.stdout.write(p.stdout); } else process.stdout.write(input);\n`);
    chmodSync(executable, 0o700);
    process.env.PATH = `${dir}:${prior}`;
    process.env.AUTOSHIP_FIXTURE = join(dir, 'responses.json');
    const result = fn();
    if (result && typeof result.then === 'function') { deferred = true; return Promise.resolve(result).finally(cleanup); }
    return result;
  } finally {
    if (!deferred) cleanup();
  }
}
function responses({ history = comparison(), pages = [[{ filename: 'src/a.js', status: 'modified' }]] } = {}) {
  const data = { [`repos/${repo}`]: { id: 2325298 }, [`repos/${repo}/tags?per_page=100`]: [{ name: 'v1.0.0' }], [`repos/${repo}/compare/v1.0.0...${sha}?per_page=100`]: history };
  const expanded = pages.map(files => Array.isArray(files) ? files.map(file => ({ additions: 0, deletions: 0, changes: 0, ...file })) : files);
  const additions = expanded.flat().reduce((n, file) => n + (file?.additions ?? 0), 0);
  const deletions = expanded.flat().reduce((n, file) => n + (file?.deletions ?? 0), 0);
  expanded.forEach((files, i) => {
    const next = i + 1 < pages.length ? `Link: <https://api.github.com/repositories/2325298/commits/${commitSha}?per_page=100&page=${i + 2}>; rel="next"\r\n` : '';
    data[`repos/${repo}/commits/${commitSha}?per_page=100&page=${i + 1}`] = { headers: `HTTP/2.0 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n${next}\r\n`, body: { sha: commitSha, stats: { additions, deletions, total: additions + deletions }, files } };
  });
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

test('canonical pagination binds repository identity and never follows the link URL', () => {
  const pages = [[{ filename: 'docs/a.md', status: 'modified' }], [{ filename: 'src/a.js', status: 'modified' }]];
  const key = `repos/${repo}/commits/${commitSha}?per_page=100&page=1`;
  const data = responses({ pages });
  fixture(data, () => assert.deepEqual(inspectRemote(repo, app, sha)[0].files, ['docs/a.md', 'src/a.js']));
  for (const replacement of [
    ['2325298', '2325299'], ['api.github.com', 'evil.example'],
    [commitSha, 'b'.repeat(40)], ['page=2', 'page=3'],
    ['https://api.github.com', 'https://user@api.github.com'], ['page=2', 'page=2#fragment'],
  ]) {
    const bad = structuredClone(data);
    bad[key].headers = bad[key].headers.replace(...replacement);
    fixture(bad, () => assert.throws(() => inspectRemote(repo, app, sha), /inconsistent pagination/));
  }
  for (const id of [null, 0, '2325298', 2325299]) {
    const bad = structuredClone(data);
    bad[`repos/${repo}`] = { id };
    fixture(bad, () => assert.throws(() => inspectRemote(repo, app, sha), /repository identity|inconsistent pagination/));
  }
});

test('contradictory pagination cannot hide zero-line source evidence', async () => {
  const data = responses({ history: { ...comparison(), commits: [entry('docs: change')] }, pages: [
    [{ filename: 'docs/a.md', status: 'modified', additions: 1, changes: 1 }],
    [{ filename: 'src/hidden.js', status: 'added' }],
  ] });
  const key = `repos/${repo}/commits/${commitSha}?per_page=100&page=1`;
  data[key].headers = data[key].headers.replace('rel="next"', 'rel="last"');
  fixture(data, () => assert.throws(() => inspectRemote(repo, app, sha), /pagination/));
  let ships = 0;
  await fixture(data, async () => {
    const deps = { listRuns: async () => [], mainSha: async () => sha, inspect: async () => inspectRemote(repo, app, sha), receipts: { read: () => ({}), write: () => {} }, lock: (_, f) => f(), ship: async () => { ships++; }, now: () => Date.parse('2026-12-10T12:00:00Z'), log: () => {} };
    await assert.rejects(reconcile(repo, app, deps), /pagination/);
  });
  assert.equal(ships, 0);
});

test('all pagination relations have validated identities and consistent extents', () => {
  const key = n => `repos/${repo}/commits/${commitSha}?per_page=100&page=${n}`;
  const link = (page, rel, id = 2325298) => `<https://api.github.com/repositories/${id}/commits/${commitSha}?per_page=100&page=${page}>; rel="${rel}"`;
  const headers = (...items) => `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n${items.length ? `Link: ${items.join(', ')}\r\n` : ''}\r\n`;
  const pages = [1, 2, 3].map(n => [{ filename: `docs/${n}.md`, status: 'modified' }]);
  const good = responses({ pages });
  good[key(1)].headers = headers(link(2, 'next'), link(3, 'last'));
  good[key(2)].headers = headers(link(1, 'prev'), link(1, 'first'), link(3, 'next'), link(3, 'last'));
  good[key(3)].headers = headers(link(2, 'prev'), link(1, 'first'));
  fixture(good, () => assert.equal(inspectRemote(repo, app, sha)[0].files.length, 3));
  const cases = [
    [1, [link(2, 'last')]],
    [1, [link(2, 'next'), link(1, 'last')]],
    [1, [link(2, 'next'), link(2, 'prev')]],
    [1, [link(2, 'next'), link(1, 'first')]],
    [1, [link(2, 'next'), link(3, 'last', 999)]],
    [1, [link(2, 'next'), link(2, 'next')]],
    [1, [link(2, 'next'), link(3, 'unknown')]],
    [1, [link(2, 'next'), 'not-a-link']],
    [2, [link(1, 'prev'), link(1, 'first')]],
    [2, [link(1, 'prev'), link(3, 'next'), link(4, 'last')]],
    [2, [link(2, 'prev'), link(3, 'next'), link(3, 'last')]],
    [3, [link(1, 'prev'), link(1, 'first')]],
    [3, [link(2, 'prev'), link(2, 'first')]],
    [3, [link(2, 'prev'), link(4, 'last')]],
  ];
  for (const [page, relations] of cases) {
    const bad = structuredClone(good);
    bad[key(page)].headers = headers(...relations);
    fixture(bad, () => assert.throws(() => inspectRemote(repo, app, sha), /pagination/));
  }
});

test('full terminal pages below cap are accepted; 3000-file cap remains ambiguous', () => {
  const files = n => Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${n * 100 + i}.md`, status: 'modified' }));
  for (const pages of [[files(0)], [files(0), files(1)]]) {
    fixture(responses({ pages }), () => assert.equal(inspectRemote(repo, app, sha)[0].files.length, pages.length * 100));
  }
  fixture(responses({ pages: Array.from({ length: 30 }, (_, n) => files(n)) }), () => assert.throws(() => inspectRemote(repo, app, sha), /unproven complete file list/));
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
  ];
  for (const data of cases) fixture(data, () => assert.throws(() => inspectRemote(repo, app, sha)));
});

test('HTTP continuation, stable stats and per-file totals prove file evidence', () => {
  const key = `repos/${repo}/commits/${commitSha}?per_page=100&page=1`;
  const missingHeaders = responses();
  missingHeaders[key].headers = '';
  const contradictoryEmpty = responses({ pages: [[]] });
  contradictoryEmpty[key].body.stats = { additions: 123, deletions: 0, total: 123 };
  const shortMissingSource = responses({ pages: [[{ filename: 'docs/a.md', status: 'modified', additions: 1, changes: 1 }]] });
  shortMissingSource[key].body.stats = { additions: 2, deletions: 0, total: 2 };
  const shortWithNext = responses({ pages: [[{ filename: 'docs/a.md', status: 'modified' }], [{ filename: 'src/a.js', status: 'modified' }]] });
  const changedStats = structuredClone(shortWithNext);
  changedStats[`repos/${repo}/commits/${commitSha}?per_page=100&page=2`].body.stats = { additions: 1, deletions: 0, total: 1 };
  const badNext = structuredClone(shortWithNext);
  badNext[key].headers = badNext[key].headers.replace('page=2', 'page=3');
  for (const data of [missingHeaders, contradictoryEmpty, shortMissingSource, changedStats, badNext]) fixture(data, () => assert.throws(() => inspectRemote(repo, app, sha)));
  fixture(shortWithNext, () => assert.deepEqual(inspectRemote(repo, app, sha)[0].files, ['docs/a.md', 'src/a.js']));
  fixture(responses({ pages: [[]] }), () => assert.deepEqual(inspectRemote(repo, app, sha)[0].files, []));
  fixture(responses({ pages: [[{ filename: 'assets/a.bin', status: 'added' }]] }), () => assert.deepEqual(inspectRemote(repo, app, sha)[0].files, ['assets/a.bin']));
});

test('identical comparisons prove requested identity and invalid dates fail closed', () => {
  const same = { status: 'identical', total_commits: 0, commits: [], base_commit: { sha }, merge_base_commit: { sha } };
  fixture(responses({ history: same }), () => assert.deepEqual(inspectRemote(repo, app, sha), []));
  for (const history of [
    { ...same, base_commit: { sha: 'b'.repeat(40) }, merge_base_commit: { sha: 'b'.repeat(40) } },
    { ...same, merge_base_commit: null },
    { ...comparison(), merge_base_commit: { sha } },
    { ...comparison(), commits: [{ ...entry(), commit: { ...entry().commit, committer: { date: '2026-02-30T10:00:00Z' } } }] },
    { ...comparison(), commits: [{ ...entry(), commit: { ...entry().commit, committer: { date: 123 } } }] },
  ]) fixture(responses({ history }), () => assert.throws(() => inspectRemote(repo, app, sha)));
  const leap = { ...comparison(), commits: [{ ...entry(), commit: { ...entry().commit, committer: { date: '2024-02-29T10:00:00Z' } } }] };
  fixture(responses({ history: leap }), () => assert.equal(inspectRemote(repo, app, sha)[0].date, '2024-02-29T10:00:00Z'));
});

test('large message bodies are dropped, oversized first lines refuse rather than buffer or qualify', () => {
  const body = `feat: code\n${'x'.repeat(3_000_000)}`;
  const oversized = 'x'.repeat(3_000_000);
  fixture(responses({ history: { ...comparison(), commits: [entry(body)] } }), () => assert.equal(inspectRemote(repo, app, sha)[0].message, 'feat: code'));
  fixture(responses({ history: { ...comparison(), commits: [entry(oversized)] } }), () => assert.throws(() => inspectRemote(repo, app, sha), /oversized/));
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
