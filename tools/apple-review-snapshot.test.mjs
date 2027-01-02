import test from 'node:test';
import assert from 'node:assert/strict';
import { allPages, reviewSnapshot } from './apple-review-snapshot.mjs';

test('paginates only same-origin Apple resources', async () => {
  const get = async p => p.includes('page=2') ? {data:[2]} : {data:[1],links:{next:'https://api.appstoreconnect.apple.com/v1/apps?page=2'}};
  assert.deepEqual(await allPages({get}, '/v1/apps'), [1,2]);
  await assert.rejects(() => allPages({get:async()=>({data:[],links:{next:'https://other.example/x'}})}, '/v1/apps'), /pagination/);
});
test('reports errors per app without treating an unreadable app as clear', async () => {
 const get = async p => {
  if (p.includes('/v1/apps?')) return {data:[{id:'1',attributes:{name:'one'}},{id:'2',attributes:{name:'two'}}]};
  if (p.includes('/apps/1/')) throw new Error('denied');
  return {data:[]};
 };
 const rows = await reviewSnapshot({get});
 assert.match(rows[0].error, /denied/); assert.deepEqual(rows[1].versions, []);
});
