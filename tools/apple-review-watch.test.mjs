import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, watch } from './apple-review-watch.mjs';

const app = (state, submission = 'COMPLETE', id = '1') => ({ id, name: 'Pool', versions: [{ version: '1.0', platform: 'IOS', state }], submissions: [{ id: 's', state: submission, items: [] }] });

test('a first sight is remembered silently, and every later change is said once', () => {
  const first = compare({}, [app('REJECTED', 'UNRESOLVED_ISSUES')]);
  assert.deepEqual([first.notices, first.tickets], [[], []]);
  const back = compare(first.after, [app('WAITING_FOR_REVIEW')]);
  assert.deepEqual(back.notices, ['Pool 1.0 IOS: waiting for review']);
  assert.deepEqual(compare(back.after, [app('WAITING_FOR_REVIEW')]).notices, []);
});

test('each rejection gets its own ticket, and one that stands gets no second', () => {
  let seen = compare({}, [app('IN_REVIEW')]).after;
  const keys = [];
  for (const states of [['REJECTED', 'UNRESOLVED_ISSUES'], ['REJECTED', 'UNRESOLVED_ISSUES'], ['IN_REVIEW'], ['REJECTED', 'UNRESOLVED_ISSUES']]) {
    const step = compare(seen, [app(...states)]);
    seen = step.after; keys.push(...step.tickets.map(t => t.key));
  }
  assert.deepEqual(keys, ['apple-review:1:1', 'apple-review:1:2']);
  assert.equal(compare(compare({}, [app('IN_REVIEW')]).after, [app('IN_REVIEW', 'UNRESOLVED_ISSUES')]).tickets.length, 1, 'a refused purchase counts too');
});

test('an app Apple would not answer for keeps its standing and is reported unread', () => {
  const { after } = compare({}, [app('IN_REVIEW')]);
  const step = compare(after, [{ id: '1', name: 'Pool', error: 'denied' }]);
  assert.deepEqual([step.after, step.notices, step.unread], [after, [], ['Pool: denied']]);
});

test('nothing is remembered when the ticket or the notice failed, so the next run says it again', async () => {
  let saved = compare({}, [app('IN_REVIEW')]).after;
  const said = [], deps = { snapshot: async () => [app('REJECTED')], read: () => saved, write: v => { saved = v; }, notify: (text, urgent) => said.push([text, urgent]), file: () => { throw new Error('board down'); } };
  await assert.rejects(() => watch(deps), /board down/);
  assert.equal(saved['1'].refused, false);
  await watch({ ...deps, file: ({ key }) => `T(${key})` });
  assert.deepEqual(said, [['Pool 1.0 IOS: rejected\nPool: rejected, ticket T(apple-review:1:1)', true]]);
  assert.equal(saved['1'].refused, true);
});
