import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { findPurchase, replaceShot } from './iap-review-shot.mjs';

// A fake App Store Connect that records calls and walks a screenshot through reserve, upload, commit and processing.
function fakeAsc({ old = null } = {}) {
  const calls = [];
  let polls = 0;
  return {
    calls,
    async get(path) {
      calls.push(['GET', path]);
      if (path.startsWith('/v1/apps?')) return { data: [{ id: 'A1', attributes: { bundleId: 'io.example.app' } }] };
      if (path.includes('/inAppPurchasesV2')) return { data: [{ id: 'P1', attributes: { productId: 'io.example.app.full', name: 'Full', state: 'MISSING_METADATA' } }] };
      if (path.endsWith('/appStoreReviewScreenshot')) return { data: old };
      if (path.startsWith('/v1/inAppPurchaseAppStoreReviewScreenshots/')) return { data: { id: 'S2', attributes: { assetDeliveryState: { state: polls++ ? 'COMPLETE' : 'UPLOAD_COMPLETE' } } } };
      throw new Error(`unexpected GET ${path}`);
    },
    async post(path, body) { calls.push(['POST', path, body]); return { data: { id: 'S2', attributes: { uploadOperations: [{ url: 'u', method: 'PUT', offset: 0, length: 3 }] } } }; },
    async patch(path, body) { calls.push(['PATCH', path, body]); return {}; },
    async delete(path) { calls.push(['DELETE', path]); return null; },
    async putParts(ops, bytes) { calls.push(['PUT', ops.length, bytes.length]); },
  };
}

test('findPurchase resolves the app by bundle id and the purchase by product id', async () => {
  const { app, iap } = await findPurchase(fakeAsc(), 'io.example.app', 'io.example.app.full');
  assert.equal(app.id, 'A1');
  assert.equal(iap.id, 'P1');
  await assert.rejects(findPurchase(fakeAsc(), 'io.other', 'x'), /no App Store app has bundle id io\.other/);
});

test('replaceShot deletes the old screenshot, reserves, uploads, commits with the md5 and waits for COMPLETE', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'iap-')), 'shot.png');
  writeFileSync(file, 'abc');
  const asc = fakeAsc({ old: { id: 'S1', attributes: {} } });
  const shot = await replaceShot(asc, 'P1', file, { wait: 0 });
  assert.equal(shot.id, 'S2');
  const verbs = asc.calls.map(c => c[0]);
  assert.deepEqual(verbs.slice(0, 5), ['GET', 'DELETE', 'POST', 'PUT', 'PATCH']);
  assert.equal(asc.calls[1][1], '/v1/inAppPurchaseAppStoreReviewScreenshots/S1');
  assert.deepEqual(asc.calls[2][2].data.attributes, { fileName: 'shot.png', fileSize: 3 });
  assert.deepEqual(asc.calls[2][2].data.relationships.inAppPurchaseV2.data, { type: 'inAppPurchases', id: 'P1' });
  assert.deepEqual(asc.calls[4][2].data.attributes, { uploaded: true, sourceFileChecksum: '900150983cd24fb0d6963f7d28e17f72' });
});
