import test from 'node:test';
import assert from 'node:assert/strict';
import { deploy, parseArguments } from '../deploy.mjs';
import { completionOf } from './lib/completion.mjs';
import { loadPolicy } from './lib/policy.mjs';
const repo = 'owner/app', sha = 'a'.repeat(40);
function fixture(proof, conclusion = 'success') {
  let sent = false; const logs = [];
  const gh = args => {
    if (args[0] === 'run' && args[1] === 'list') return JSON.stringify(sent ? [{ databaseId: 123, headSha: sha, event: 'workflow_dispatch', status: 'completed', conclusion, url: 'https://example/123', displayTitle: 'Deploy (dry run)' }] : []);
    if (args[0] === 'api' && args.some(x => /commits\/main$/.test(x))) return sha;
    if (args[0] === 'api' && args.includes('Accept: application/vnd.github.raw')) return '';
    if (args[0] === 'workflow') { sent = true; return ''; }
    if (args[0] === 'api' && args.some(x => /actions\/runs\/123$/.test(x))) return JSON.stringify({ status: 'completed', conclusion });
    throw Error('unexpected fake request');
  };
  return { logs, run: () => deploy(parseArguments(['--dry-run', 'true', '--repo', repo, '--platform', 'android']), { gh, git: () => '', log: x => logs.push(x), sleep: async () => {}, pollMs: 1, timeoutMs: 100, completionReader: () => { if (proof instanceof Error) throw proof; return proof; } }) };
}
const good = () => completionOf({ policy: loadPolicy().policy, repo, run: { id: '123', attempt: 1 }, version: '1.0.0', commit: sha, dryRun: true, platform: 'android' });
test('deploy green requires a valid matching completion; unknown never says green', async () => {
  for (const proof of [null, Error('denied'), { ...good(), run: { id: '124', attempt: 1 } }, { ...good(), required: null }, { ...good(), dry_run: false }, { ...good(), required: ['S26'], targets: [] }]) {
    const f = fixture(proof), r = await f.run(); assert.equal(r.status, 3); assert.ok(!f.logs.some(x => x.startsWith('DEPLOY_GREEN')));
  }
  const f = fixture(good()); assert.equal((await f.run()).status, 0); assert.ok(f.logs.some(x => x.startsWith('DEPLOY_GREEN')));
});
test('existing failed run rerun is green only after completion evidence', async () => {
  for (const valid of [false, true]) {
    const logs = [], real = { databaseId: 123, headSha: sha, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', url: 'https://example/123', displayTitle: 'Deploy REAL', createdAt: '2026-01-01T00:00:00Z' };
    const gh = args => {
      if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([real]);
      if (args[0] === 'run' && args[1] === 'rerun') return '';
      if (args[0] === 'api' && args.some(x => /commits\/main$/.test(x))) return sha;
      if (args[0] === 'api' && args.includes('Accept: application/vnd.github.raw')) return '';
      if (args[0] === 'api' && args.some(x => /actions\/runs\/123$/.test(x))) return JSON.stringify({ status: 'completed', conclusion: 'success' });
      throw Error('unexpected fake request');
    };
    const result = await deploy(parseArguments(['--dry-run', 'false', '--repo', repo, '--platform', 'android']), { gh, git: () => '', prompt: async () => 'yes', now: () => Date.parse('2026-01-02T00:00:00Z'), log: x => logs.push(x), sleep: async () => {}, completionReader: () => valid ? { ...good(), dry_run: false } : null });
    assert.equal(result.status, valid ? 0 : 3); assert.equal(result.rerun, true); assert.equal(logs.some(x => x.startsWith('DEPLOY_GREEN')), valid);
  }
});
test('deploy maps authenticated verdicts and keeps genuinely failed run red', async () => {
  for (const [verdict, code] of [['INCOMPLETE', 4], ['RED', 1]]) assert.equal((await fixture({ ...good(), verdict }).run()).status, code);
  assert.equal((await fixture(null, 'failure').run()).status, 1);
});
