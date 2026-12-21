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
const comparison = () => ({ status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, base_commit: { sha: 'b'.repeat(40) }, merge_base_commit: { sha: 'b'.repeat(40) }, commits: [entry()] });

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
  const data = { [`repos/${repo}`]: { id: 2325298 }, [`repos/${repo}/tags?per_page=100`]: [{ name: 'v1.0.0' }], [`repos/${repo}/compare/v1.0.0...${sha}?per_page=100&page=1`]: history };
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
  const same = { status: 'identical', ahead_by: 0, behind_by: 0, total_commits: 0, commits: [], base_commit: { sha }, merge_base_commit: { sha } };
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

// The injected gh is an in-memory transport: inspectRemote still makes and validates every request.
function comparisonTransport(count, mutate = () => {}) {
  const entries = Array.from({ length: count }, (_, i) => ({ ...entry('docs: update'), sha: (i + 1).toString(16).padStart(40, '0') }));
  if (count) entries[count - 1] = { ...entries[count - 1], sha };
  const pages = Array.from({ length: Math.max(1, Math.ceil(count / 100)) }, (_, i) => ({
    ...comparison(), ahead_by: count, total_commits: count, status: count ? 'ahead' : 'identical',
    base_commit: { sha: count ? 'b'.repeat(40) : sha }, merge_base_commit: { sha: count ? 'b'.repeat(40) : sha },
    commits: entries.slice(i * 100, (i + 1) * 100),
  }));
  mutate(pages);
  const calls = [];
  const gh = args => {
    calls.push(args[1]);
    if (args[1] === `repos/${repo}/tags?per_page=100`) return JSON.stringify([{ name: 'v1.0.0' }]);
    const compare = new RegExp(`^repos/${repo}/compare/v1\\.0\\.0\\.\\.\\.${sha}\\?per_page=100&page=(\\d+)$`).exec(args[1]);
    if (compare) {
      const value = pages[Number(compare[1]) - 1];
      if (!value) throw new Error('missing comparison page');
      // Model gh's requested projection, including first-line clipping.
      const projected = structuredClone(value);
      if (Array.isArray(projected.commits)) for (const commit of projected.commits) {
        if (typeof commit?.commit?.message === 'string') {
          const first = commit.commit.message.split('\n')[0];
          commit.commit.message = { first: [...first].slice(0, 1024).join(''), length: [...first].length };
        }
      }
      return JSON.stringify(projected);
    }
    const detail = new RegExp(`^repos/${repo}/commits/([0-9a-f]{40})\\?per_page=100&page=1$`).exec(args[1]);
    if (detail) return `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ sha: detail[1], stats: { total: 0, additions: 0, deletions: 0 }, files: [{ filename: detail[1] === sha ? 'src/head.js' : 'docs/a.md', status: 'modified', additions: 0, deletions: 0, changes: 0 }] })}`;
    throw new Error(`unexpected endpoint ${args[1]}`);
  };
  return { gh, calls };
}

test('comparison pages include 108 commits and exactly-full terminal pages', () => {
  for (const count of [100, 108, 200]) {
    const { gh, calls } = comparisonTransport(count);
    const commits = inspectRemote(repo, app, sha, gh);
    assert.equal(commits.length, count);
    assert.deepEqual(commits.at(-1).files, ['src/head.js']);
    assert.deepEqual(calls.filter(path => path.includes('/compare/')).map(path => Number(new URL(`https://api.github.com/${path}`).searchParams.get('page'))), Array.from({ length: Math.ceil(count / 100) }, (_, i) => i + 1));
  }
});

test('real gh projection across comparison pages preserves every commit', () => {
  const entries = Array.from({ length: 108 }, (_, i) => ({ ...entry(), sha: i === 107 ? sha : (i + 1).toString(16).padStart(40, '0') }));
  const data = responses({ history: { ...comparison(), ahead_by: 108, total_commits: 108, commits: entries.slice(0, 100) } });
  data[`repos/${repo}/compare/v1.0.0...${sha}?per_page=100&page=2`] = { ...comparison(), ahead_by: 108, total_commits: 108, commits: entries.slice(100) };
  for (const commit of entries) data[`repos/${repo}/commits/${commit.sha}?per_page=100&page=1`] = { body: { sha: commit.sha, stats: { total: 0, additions: 0, deletions: 0 }, files: [] } };
  fixture(data, () => assert.equal(inspectRemote(repo, app, sha).length, 108));
});

test('projected comparison counts refuse contradictions before eligibility or ship', async () => {
  const entries = Array.from({ length: 108 }, (_, i) => ({ ...entry(), sha: i === 107 ? sha : (i + 1).toString(16).padStart(40, '0') }));
  const first = `repos/${repo}/compare/v1.0.0...${sha}?per_page=100&page=1`;
  const second = `repos/${repo}/compare/v1.0.0...${sha}?per_page=100&page=2`;
  const good = () => ({
    ...responses({ history: { ...comparison(), ahead_by: 108, total_commits: 108, commits: entries.slice(0, 100) } }),
    [second]: { ...comparison(), ahead_by: 108, total_commits: 108, commits: entries.slice(100) },
  });
  const corruptions = [
    data => { data[first].ahead_by = 109; data[second].ahead_by = 109; },
    data => { data[second].ahead_by = 109; },
    data => { data[first].behind_by = 1; data[second].behind_by = 1; },
    data => { data[second].behind_by = 1; },
    ...['ahead_by', 'behind_by', 'total_commits'].flatMap(field => [
      data => { delete data[first][field]; },
      data => { data[first][field] = '0'; },
      data => { data[first][field] = -1; },
      data => { data[first][field] = 0.5; },
      data => { data[first][field] = Number.MAX_SAFE_INTEGER + 1; },
      data => { delete data[second][field]; },
    ]),
    data => { data[first].status = 'identical'; },
    data => { data[first].status = 'behind'; },
    data => { data[first].status = 'diverged'; },
  ];
  for (const corrupt of corruptions) {
    const data = good();
    corrupt(data);
    let ships = 0, details = 0;
    await fixture(data, async () => {
      const deps = { listRuns: async () => [], mainSha: async () => sha, inspect: async () => inspectRemote(repo, app, sha, args => { if (args[1].includes('/commits/')) details++; return realGh(args); }), receipts: { read: () => ({}), write: () => {} }, lock: (_, f) => f(), ship: async () => { ships++; }, now: () => Date.parse('2026-12-10T12:00:00Z'), log: () => {} };
      await assert.rejects(reconcile(repo, app, deps), /comparison counts|inconsistent history/);
    });
    assert.equal(ships, 0);
    assert.equal(details, 0);
  }
});

test('valid behind and diverged newer tags are skipped; contradictory metadata refuses fallback', () => {
  const data = responses();
  data[`repos/${repo}/tags?per_page=100`] = [{ name: 'v1.0.0' }, { name: 'v2.0.0' }, { name: 'v3.0.0' }];
  const behind = `repos/${repo}/compare/v3.0.0...${sha}?per_page=100&page=1`;
  const diverged = `repos/${repo}/compare/v2.0.0...${sha}?per_page=100&page=1`;
  data[behind] = { ...comparison(), status: 'behind', ahead_by: 0, behind_by: 2, total_commits: 0, merge_base_commit: { sha }, commits: [] };
  data[diverged] = { ...comparison(), status: 'diverged', ahead_by: 1, behind_by: 2, total_commits: 1, merge_base_commit: { sha: 'c'.repeat(40) } };
  fixture(data, () => assert.equal(inspectRemote(repo, app, sha).length, 1));
  for (const [key, field, value] of [[behind, 'behind_by', 0], [behind, 'ahead_by', 1], [diverged, 'behind_by', 0], [diverged, 'ahead_by', 0], [diverged, 'total_commits', 0]]) {
    const bad = structuredClone(data);
    bad[key][field] = value;
    fixture(bad, () => assert.throws(() => inspectRemote(repo, app, sha), /inconsistent comparison counts/));
  }
  const identical = { status: 'identical', ahead_by: 0, behind_by: 0, total_commits: 0, commits: [], base_commit: { sha }, merge_base_commit: { sha } };
  for (const change of [{ behind_by: 1 }, { ahead_by: 1, total_commits: 1 }, { total_commits: 1 }]) {
    fixture(responses({ history: { ...identical, ...change } }), () => assert.throws(() => inspectRemote(repo, app, sha), /inconsistent comparison counts/));
  }
});

test('skipped tag identities refuse before fallback and fake ship; valid unreachable tags fall back', async () => {
  const base = 'b'.repeat(40), merge = 'c'.repeat(40);
  const cases = [
    ['behind', base, base, false], ['behind', base, merge, false], ['behind', sha, sha, false],
    ['diverged', base, base, false], ['diverged', base, sha, false],
    ['diverged', sha, merge, false], ['diverged', sha, sha, false],
    ['behind', base, sha, true], ['diverged', base, merge, true],
  ];
  for (const [status, baseSha, mergeSha, valid] of cases) {
    const data = responses();
    data[`repos/${repo}/tags?per_page=100`] = [{ name: 'v2.0.0' }, { name: 'v1.0.0' }];
    data[`repos/${repo}/compare/v2.0.0...${sha}?per_page=100&page=1`] = {
      ...comparison(), status, ahead_by: status === 'behind' ? 0 : 1, behind_by: 1,
      total_commits: status === 'behind' ? 0 : 1,
      base_commit: { sha: baseSha }, merge_base_commit: { sha: mergeSha },
      commits: status === 'behind' ? [] : [entry()],
    };
    let ships = 0;
    const calls = [];
    await fixture(data, async () => {
      const deps = { listRuns: async () => [], mainSha: async () => sha, inspect: async () => inspectRemote(repo, app, sha, args => { calls.push(args[1]); return realGh(args); }), receipts: { read: () => ({}), write: () => {} }, lock: (_, f) => f(), ship: async options => { ships++; assert.equal(options.expectSha, sha); return { verdict: 'COMPLETE' }; }, now: () => Date.parse('2026-12-10T12:00:00Z'), log: () => {} };
      if (valid) assert.equal(await reconcile(repo, app, deps), 'DISPATCH');
      else await assert.rejects(reconcile(repo, app, deps), /inconsistent comparison identity/);
    });
    assert.equal(ships, valid ? 1 : 0, `${status} base=${baseSha} merge=${mergeSha}`);
    assert.equal(calls.some(path => path.includes('/compare/v1.0.0')), valid);
    assert.equal(calls.some(path => path.includes('/commits/')), valid);
  }
});

test('comparison page evidence fails closed before any automatic ship', async () => {
  const corruptions = [
    pages => { pages.pop(); },
    pages => { pages[0].commits.pop(); },
    pages => { pages[1].commits.pop(); },
    pages => { pages[1].commits[0] = pages[0].commits[0]; },
    pages => { pages[1].commits[7].sha = 'c'.repeat(40); },
    pages => { pages[1].commits[0].sha = 'invalid'; },
    pages => { pages[1].commits[0].sha = 'b'.repeat(40); },
    pages => { pages[1].status = 'identical'; },
    pages => { pages[1].total_commits = 109; },
    pages => { pages[1].base_commit.sha = 'c'.repeat(40); },
    pages => { pages[1].merge_base_commit.sha = 'c'.repeat(40); },
    pages => { pages[1].commits = null; },
    pages => { pages[0].base_commit.sha = sha; pages[0].merge_base_commit.sha = sha; },
  ];
  for (const corrupt of corruptions) {
    const { gh } = comparisonTransport(108, corrupt);
    let ships = 0;
    const deps = { listRuns: async () => [], mainSha: async () => sha, inspect: async () => inspectRemote(repo, app, sha, gh), receipts: { read: () => ({}), write: () => {} }, lock: (_, f) => f(), ship: async () => { ships++; }, now: () => Date.parse('2026-12-10T12:00:00Z'), log: () => {} };
    await assert.rejects(reconcile(repo, app, deps));
    assert.equal(ships, 0);
  }
});

test('multipage inspection retains eligibility and duplicate-dispatch fence', async () => {
  for (const [book, expected] of [[{}, 'DISPATCH'], [{ dispatched: { sha } }, 'FAILED']]) {
    const { gh } = comparisonTransport(108);
    let ships = 0;
    const deps = { listRuns: async () => [], mainSha: async () => sha, inspect: async () => inspectRemote(repo, app, sha, gh), receipts: { read: () => book, write: () => {} }, lock: (_, f) => f(), ship: async options => { ships++; assert.equal(options.expectSha, sha); return { verdict: 'COMPLETE' }; }, now: () => Date.parse('2026-12-10T12:00:00Z'), log: () => {} };
    assert.equal(await reconcile(repo, app, deps), expected);
    assert.equal(ships, expected === 'DISPATCH' ? 1 : 0);
  }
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
