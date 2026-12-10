// Put the App Review screenshot on an in-app purchase through the App Store Connect API (TOLT-180).
//
//   node tools/iap-review-shot.mjs <bundle-id> <product-id>                    show the purchase's state and its screenshot
//   node tools/iap-review-shot.mjs <bundle-id> <product-id> <png> [--apply]    plan, or with --apply replace the screenshot
//
// Apple wants one screenshot per in-app purchase, of the purchase as the app shows it (the app's own script makes it;
// Tower: `mise run iap:shot`). --apply deletes the old screenshot, reserves, uploads and commits the new one, then waits
// until Apple has processed it and prints the purchase's state again. Keys come from DeLoSecrets at call time; the
// screenshot write needs the Admin key (the App Manager key gets a 403), so admin is the default here (HUB_ASC_KEY overrides). This never submits anything for review and never touches prices or builds.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { ascClient } from './ci/lib/asc.mjs';
import { md5 } from './ci/lib/listing.mjs';

import { isEntry } from './ci/lib/entry.mjs';
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function findPurchase(client, bundleId, productId) {
  const apps = await client.get(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=2`);
  const app = apps.data.find(a => a.attributes.bundleId === bundleId);
  if (!app) throw new Error(`no App Store app has bundle id ${bundleId}`);
  const iaps = await client.get(`/v1/apps/${app.id}/inAppPurchasesV2?filter[productId]=${encodeURIComponent(productId)}&limit=2`);
  const iap = iaps.data.find(p => p.attributes.productId === productId);
  if (!iap) throw new Error(`${bundleId} has no in-app purchase ${productId}`);
  return { app, iap };
}

export async function currentShot(client, iapId) {
  try { return (await client.get(`/v2/inAppPurchases/${iapId}/appStoreReviewScreenshot`)).data ?? null; }
  catch (error) { if (error.status === 404) return null; throw error; }
}

const describe = (iap, shot) => [
  `${iap.attributes.productId} (${iap.attributes.name}): ${iap.attributes.state}`,
  shot ? `  review screenshot: ${shot.attributes.fileName} ${shot.attributes.fileSize} bytes, ${shot.attributes.assetDeliveryState?.state}` : '  review screenshot: none',
].join('\n');

export async function replaceShot(client, iapId, file, { poll = 60, wait = 2000 } = {}) {
  const bytes = readFileSync(file);
  const old = await currentShot(client, iapId);
  if (old) await client.delete(`/v1/inAppPurchaseAppStoreReviewScreenshots/${old.id}`);
  const reserved = (await client.post('/v1/inAppPurchaseAppStoreReviewScreenshots', { data: {
    type: 'inAppPurchaseAppStoreReviewScreenshots',
    attributes: { fileName: basename(file), fileSize: bytes.length },
    relationships: { inAppPurchaseV2: { data: { type: 'inAppPurchases', id: iapId } } },
  } })).data;
  await client.putParts(reserved.attributes.uploadOperations ?? [], bytes);
  await client.patch(`/v1/inAppPurchaseAppStoreReviewScreenshots/${reserved.id}`, { data: {
    type: 'inAppPurchaseAppStoreReviewScreenshots', id: reserved.id, attributes: { uploaded: true, sourceFileChecksum: md5(bytes) },
  } });
  for (let i = 0; i < poll; i++) {
    const shot = (await client.get(`/v1/inAppPurchaseAppStoreReviewScreenshots/${reserved.id}`)).data;
    const state = shot.attributes.assetDeliveryState?.state;
    if (state === 'COMPLETE') return shot;
    if (state === 'FAILED') throw new Error(`Apple rejected the screenshot: ${JSON.stringify(shot.attributes.assetDeliveryState.errors ?? [])}`);
    await sleep(wait);
  }
  throw new Error('Apple did not finish processing the screenshot in time; run this again without --apply to see its state');
}

if (isEntry(import.meta.url)) {
  const args = process.argv.slice(2).filter(a => a !== '--apply');
  const apply = process.argv.includes('--apply');
  const [bundleId, productId, file] = args;
  if (!bundleId || !productId) { console.error('usage: node tools/iap-review-shot.mjs <bundle-id> <product-id> [<png> [--apply]]'); process.exit(2); }
  const client = ascClient({ which: process.env.HUB_ASC_KEY || 'admin' });
  const { iap } = await findPurchase(client, bundleId, productId);
  console.log(describe(iap, await currentShot(client, iap.id)));
  if (file && !apply) console.log(`plan: replace it with ${file} (${readFileSync(file).length} bytes). Re-run with --apply.`);
  if (file && apply) {
    await replaceShot(client, iap.id, file);
    const { iap: after } = await findPurchase(client, bundleId, productId);
    console.log(`after:\n${describe(after, await currentShot(client, after.id))}`);
  }
}
