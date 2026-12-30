// Read, diff and write an app's App Store listing through the App Store Connect API (TOLT-153).
//
//   node tools/listing.mjs pull <app-repo-dir>             snapshot the listing into store/apple/listing.json
//   node tools/listing.mjs push <app-repo-dir> [--apply]   print a field-by-field diff; --apply writes it, then reads it back
//
// The app is found from the hub policy: the repo's `owner/name` (from its git remote, or --repo) names an apps entry,
// and its ios.store_bundle (else ios.bundle) is the App Store bundle id. Screenshots are PNGs under
// store/apple/screenshots/<DISPLAY_TYPE>/ (kept out of git; the app's own script makes them). Keys come from DeLoSecrets at call
// time; HUB_ASC_KEY=admin picks the Admin key. Price and availability are written only when the file has them, and only the
// Admin key may read or write those. This never touches builds, TestFlight, in-app purchases or review submission.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ascClient, opRead } from './ci/lib/asc.mjs';
import {
  adminGroups, categoryKeys, checkScreenshots, desiredState, diffState, formatChange, md5, moneyText, parseListing, planCalls,
  repoFromRemote, resolveRefs, screenshotDiff, snapshotToListing, storeBundleFor,
} from './ci/lib/listing.mjs';
import { loadPolicy } from './ci/lib/policy.mjs';

import { isEntry } from './ci/lib/entry.mjs';
const editable = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const attrs = r => r?.attributes ?? {};

const getOrNull = async (client, path) => { try { return await client.get(path); } catch (error) { if (error.status === 404) return null; throw error; } };

// Every page of a list call, following Apple's `links.next`. Returns {data, included}.
async function getAll(client, path) {
  const out = { data: [], included: [] };
  for (let next = path; next;) {
    const page = await client.get(next);
    out.data.push(...page.data);
    out.included.push(...(page.included ?? []));
    next = page.links?.next ?? null;
  }
  return out;
}

// A price point id is base64url JSON like {"s":"<app>","t":"USA","p":"10000"}; the territory is in it.
const pointTerritory = id => { try { return JSON.parse(Buffer.from(id, 'base64url').toString()).t ?? null; } catch { return null; } };

// The price in force now: the manual price in the base territory that has started and not ended.
export async function readPrice(client, appId, today = new Date().toISOString().slice(0, 10)) {
  const none = { baseTerritory: null, customerPrice: null };
  const schedule = await getOrNull(client, `/v1/apps/${appId}/appPriceSchedule?include=baseTerritory`);
  if (!schedule) return none;
  const baseTerritory = schedule.data.relationships?.baseTerritory?.data?.id ?? schedule.included?.find(i => i.type === 'territories')?.id ?? null;
  // A schedule Apple made for a never-priced app has a base territory but no prices; its manualPrices call is a 404.
  const prices = await getAll(client, `/v1/appPriceSchedules/${schedule.data.id}/manualPrices?include=appPricePoint&limit=200`).catch(error => { if (error.status === 404) return { data: [], included: [] }; throw error; });
  const points = Object.fromEntries(prices.included.filter(i => i.type === 'appPricePoints').map(i => [i.id, i]));
  const current = prices.data
    .map(p => ({ start: attrs(p).startDate ?? '', end: attrs(p).endDate ?? null, point: points[p.relationships?.appPricePoint?.data?.id] }))
    .filter(p => p.point && (!baseTerritory || pointTerritory(p.point.id) === baseTerritory) && !(p.end && p.end <= today) && p.start <= today)
    .sort((a, b) => b.start.localeCompare(a.start))[0];
  return { baseTerritory, customerPrice: current ? moneyText(attrs(current.point).customerPrice) : null };
}

// The price point of a territory that costs `customerPrice` (an id Apple made up, so it is looked up, never built).
export async function findPricePoint(client, appId, territory, customerPrice) {
  const points = await getAll(client, `/v1/apps/${appId}/appPricePoints?filter[territory]=${territory}&limit=200`);
  const hit = points.data.find(p => moneyText(attrs(p).customerPrice) === customerPrice);
  if (!hit) throw new Error(`no ${territory} price point costs ${customerPrice}`);
  return hit.id;
}

// The territories the app is on sale in, whether new territories join, and the ids needed to flip one.
export async function readAvailability(client, appId) {
  const found = await getOrNull(client, `/v1/apps/${appId}/appAvailabilityV2`);
  if (!found) return { state: { territories: [], availableInNewTerritories: null }, ids: { availability: null, territoryAvailabilities: {} } };
  const all = await getAll(client, `/v2/appAvailabilities/${found.data.id}/territoryAvailabilities?include=territory&limit=200`);
  const territoryAvailabilities = {};
  const territories = [];
  for (const t of all.data) {
    const code = t.relationships?.territory?.data?.id;
    if (!code) continue;
    territoryAvailabilities[code] = t.id;
    if (attrs(t).available) territories.push(code);
  }
  return { state: { territories: territories.sort(), availableInNewTerritories: attrs(found.data).availableInNewTerritories ?? null }, ids: { availability: found.data.id, territoryAvailabilities } };
}

// Everything the listing covers, read back from App Store Connect, in the shape the diff reads. Price and availability
// are read (through `adminFor()`, the Admin client) only when `want` asks for them.
export async function readActual(client, bundle, { versionString, locale, want = {}, adminFor }) {
  const found = await client.get(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundle)}&fields[apps]=name,bundleId,contentRightsDeclaration`);
  const app = found.data[0];
  if (!app) throw new Error(`no App Store Connect app has bundle id ${bundle}`);
  const versions = (await client.get(`/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS&limit=20`)).data;
  const version = versions.find(v => versionString ? attrs(v).versionString === versionString : editable.includes(attrs(v).appStoreState));
  if (!version) throw new Error(`no iOS version ${versionString ?? '(editable)'} on ${bundle}`);
  if (!editable.includes(attrs(version).appStoreState)) throw new Error(`iOS version ${attrs(version).versionString} is ${attrs(version).appStoreState}; its listing is not editable`);
  const infos = (await client.get(`/v1/apps/${app.id}/appInfos`)).data;
  const infoRef = infos.find(i => editable.includes(attrs(i).state ?? attrs(i).appStoreState)) ?? infos[0];
  const info = (await client.get(`/v1/appInfos/${infoRef.id}?include=${categoryKeys.join(',')}`)).data;
  const infoLoc = (await client.get(`/v1/appInfos/${infoRef.id}/appInfoLocalizations`)).data.find(l => attrs(l).locale === locale);
  const verLoc = (await client.get(`/v1/appStoreVersions/${version.id}/appStoreVersionLocalizations`)).data.find(l => attrs(l).locale === locale);
  const age = (await client.get(`/v1/appInfos/${infoRef.id}/ageRatingDeclaration`)).data;
  const review = (await client.get(`/v1/appStoreVersions/${version.id}/appStoreReviewDetail`)).data;
  const builds = (await client.get(`/v1/builds?filter[app]=${app.id}&sort=-uploadedDate&limit=1&fields[builds]=version,usesNonExemptEncryption`)).data;
  const state = {
    app: { contentRights: attrs(app).contentRightsDeclaration },
    info: Object.fromEntries(categoryKeys.map(k => [k, info.relationships?.[k]?.data?.id ?? null])),
    infoLocalization: attrs(infoLoc),
    version: { versionString: attrs(version).versionString, copyright: attrs(version).copyright },
    versionLocalization: attrs(verLoc),
    review: attrs(review),
    ageRating: attrs(age),
  };
  const ids = { app: app.id, info: infoRef.id, infoLocalization: infoLoc?.id, version: version.id, versionLocalization: verLoc?.id, ageRating: age.id, review: review?.id, locale };
  if (want.price) state.price = await readPrice(adminFor(), app.id);
  if (want.availability) { const read = await readAvailability(adminFor(), app.id); state.availability = read.state; Object.assign(ids, read.ids); }
  return { state, ids, latestBuild: builds[0] ? { version: attrs(builds[0]).version, usesNonExemptEncryption: attrs(builds[0]).usesNonExemptEncryption } : null };
}

// The screenshot sets of the version's localization: {displayType: {id, shots: [{id, md5, fileName}]}}.
export async function readScreenshots(client, localizationId) {
  if (!localizationId) return {};
  const body = await client.get(`/v1/appStoreVersionLocalizations/${localizationId}/appScreenshotSets?include=appScreenshots&limit[appScreenshots]=50`);
  const shots = Object.fromEntries((body.included ?? []).map(s => [s.id, s]));
  return Object.fromEntries(body.data.map(set => [attrs(set).screenshotDisplayType, {
    id: set.id,
    shots: (set.relationships?.appScreenshots?.data ?? []).map(r => ({ id: r.id, md5: attrs(shots[r.id]).sourceFileChecksum, fileName: attrs(shots[r.id]).fileName })),
  }]));
}

export function localScreenshots(dir) {
  const out = {};
  if (!existsSync(dir)) return out;
  for (const type of readdirSync(dir).sort()) {
    const folder = join(dir, type);
    const names = readdirSync(folder).filter(n => n.endsWith('.png')).sort();
    if (names.length) out[type] = names.map(name => { const bytes = readFileSync(join(folder, name)); return { name, bytes, md5: md5(bytes) }; });
  }
  return out;
}

async function uploadScreenshot(client, setId, { name, bytes, md5: sum }) {
  const made = (await client.post('/v1/appScreenshots', { data: { type: 'appScreenshots', attributes: { fileName: name, fileSize: bytes.length }, relationships: { appScreenshotSet: { data: { type: 'appScreenshotSets', id: setId } } } } })).data;
  await client.putParts(made.attributes.uploadOperations, bytes);
  await client.patch(`/v1/appScreenshots/${made.id}`, { data: { type: 'appScreenshots', id: made.id, attributes: { uploaded: true, sourceFileChecksum: sum } } });
  for (let i = 0; i < 40; i++) {
    const state = attrs((await client.get(`/v1/appScreenshots/${made.id}`)).data).assetDeliveryState;
    if (state?.state === 'COMPLETE') return made.id;
    if (state?.state === 'FAILED') throw new Error(`Apple rejected ${name}: ${(state.errors ?? []).map(e => e.description).join('; ')}`);
    await sleep(1500);
  }
  throw new Error(`${name} did not finish processing in time`);
}

// The App Manager key gets a 403 on a version's first screenshot set (GIB, 2026-12-30) and on deleting a screenshot the
// Admin key uploaded, so a refused call is retried once through the Admin client. A set the Admin key made is filled with it.
export async function applyScreenshots(client, localizationId, local, remote, types, log = console.log, adminFor = null) {
  const refused = (c, error) => adminFor && c.which !== 'admin' && /\b403\b/.test(String(error.message));
  const orAdmin = async (c, send) => { try { return [await send(c), c]; } catch (error) { if (!refused(c, error)) throw error; return [await send(adminFor()), adminFor()]; } };
  for (const { type } of types) {
    let set = remote[type];
    let via = client;
    if (!set) {
      const [made, by] = await orAdmin(client, c => c.post('/v1/appScreenshotSets', { data: { type: 'appScreenshotSets', attributes: { screenshotDisplayType: type }, relationships: { appStoreVersionLocalization: { data: { type: 'appStoreVersionLocalizations', id: localizationId } } } } }));
      via = by;
      set = { id: made.data.id, shots: [] };
    }
    for (const shot of set.shots) await orAdmin(via, c => c.delete(`/v1/appScreenshots/${shot.id}`));
    const ids = [];
    for (const file of local[type]) { const [id, by] = await orAdmin(via, c => uploadScreenshot(c, set.id, file)); via = by; ids.push(id); log(`  uploaded ${type}/${file.name}`); }
    await orAdmin(via, c => c.patch(`/v1/appScreenshotSets/${set.id}/relationships/appScreenshots`, { data: ids.map(id => ({ type: 'appScreenshots', id })) }));
  }
}

function appContext(dir, repoFlag) {
  const root = resolve(dir);
  const repo = repoFlag ?? repoFromRemote(execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }));
  const bundle = storeBundleFor(loadPolicy().policy, repo);
  const file = join(root, 'store/apple/listing.json');
  return { root, repo, bundle, file, shots: join(root, 'store/apple/screenshots') };
}

const readFileOrNull = file => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);

// The Admin client price and availability go through: the one in hand when it is Admin, else made on first use.
const adminFrom = (client, adminClient) => () => (client.which === 'admin' ? client : (adminClient ??= ascClient({ which: 'admin' })));

// A pull reads price and availability only for a file that already has them, so a pull stays App Manager-only until the
// app's file asks for pricing.
export async function pull({ dir, repo, client = ascClient(), adminClient, log = console.log }) {
  const ctx = appContext(dir, repo);
  const previous = readFileOrNull(ctx.file) ?? {};
  const locale = previous.locale ?? 'en-US';
  const want = Object.fromEntries(adminGroups.map(g => [g, g in previous]));
  const { state, latestBuild } = await readActual(client, ctx.bundle, { versionString: previous.version?.versionString, locale, want, adminFor: adminFrom(client, adminClient) });
  const file = snapshotToListing(state, { locale, previous });
  parseListing(file);
  mkdirSync(join(ctx.root, 'store/apple'), { recursive: true });
  writeFileSync(ctx.file, `${JSON.stringify(file, null, 2)}\n`);
  log(`wrote ${ctx.file} from ${ctx.bundle} (latest build ${latestBuild?.version ?? 'none'}, usesNonExemptEncryption=${latestBuild?.usesNonExemptEncryption ?? 'unknown'})`);
  return file;
}

// Apple lets only the Admin key write an app's content rights declaration (the App Manager key gets a 409), so that
// one call goes through an Admin client, made only when it is needed.
const adminOnly = new Set(['content rights']);

export async function push({ dir, repo, apply = false, screenshots, only, client = ascClient(), adminClient, read = opRead, log = console.log }) {
  const ctx = appContext(dir, repo);
  const file = parseListing(readFileSync(ctx.file, 'utf8'));
  const desired = desiredState(resolveRefs(file, read));
  const want = Object.fromEntries(adminGroups.map(g => [g, g in desired]));
  const adminFor = adminFrom(client, adminClient);
  const actual = await readActual(client, ctx.bundle, { versionString: file.version?.versionString, locale: file.locale, want, adminFor });
  // --only screenshots leaves every text field as Apple has it (someone may have edited it in App Store Connect);
  // --only fields leaves the screenshot sets alone.
  if (only && !['screenshots', 'fields'].includes(only)) throw new Error(`--only takes screenshots or fields, not ${only}`);
  const changes = only === 'screenshots' ? [] : diffState(desired, actual.state);

  const local = only === 'fields' ? {} : localScreenshots(screenshots ?? ctx.shots);
  const problems = checkScreenshots(local);
  if (problems.length) throw new Error(`screenshots: ${problems.join('; ')}`);
  const remote = Object.keys(local).length ? await readScreenshots(client, actual.ids.versionLocalization) : {};
  const shotChanges = screenshotDiff(local, remote);

  log(`${ctx.repo} -> ${ctx.bundle} (iOS ${actual.state.version.versionString}, ${file.locale})`);
  for (const change of changes) log(`  ${formatChange(change)}`);
  for (const s of shotChanges) log(`  screenshots.${s.type}: ${s.from} -> ${s.to}${s.replace ? ' (replace)' : ''}`);
  if (file.exportCompliance && actual.latestBuild && actual.latestBuild.usesNonExemptEncryption !== file.exportCompliance.usesNonExemptEncryption) log(`  CHECK exportCompliance: build ${actual.latestBuild.version} says usesNonExemptEncryption=${actual.latestBuild.usesNonExemptEncryption}, listing says ${file.exportCompliance.usesNonExemptEncryption} (the tool never edits builds)`);
  if (!changes.length && !shotChanges.length) { log('listing already matches; nothing to write'); return { changes, applied: false, clean: true }; }
  if (!apply) { log('dry run: pass --apply to write'); return { changes, applied: false, clean: false }; }

  if (!actual.ids.versionLocalization && shotChanges.length && !changes.some(c => c.group === 'versionLocalization')) throw new Error('the version has no localization to attach screenshots to');
  if (changes.some(c => c.group === 'availability')) actual.ids.allTerritories = (await getAll(adminFor(), '/v1/territories?limit=200')).data.map(t => t.id);
  if (changes.some(c => c.group === 'price')) actual.ids.pricePoint = await findPricePoint(adminFor(), actual.ids.app, desired.price.baseTerritory, desired.price.customerPrice);
  const calls = planCalls(changes, actual.ids, desired);
  for (const call of calls) {
    const via = call.admin || adminOnly.has(call.label) ? adminFor() : client;
    const send = c => (call.method === 'POST' ? c.post(call.path, call.body) : c.patch(call.path, call.body));
    // A brand-new app answers the App Manager key 403 on some writes (its appInfos, on 2026-11-23); the Admin key can.
    const result = await send(via).catch(error => {
      if (via.which === 'admin' || !/\b403\b/.test(String(error.message))) throw error;
      log(`  ${call.label}: the ${via.which} key got 403, retrying with the Admin key`);
      return send(adminFor());
    });
    if (call.method === 'POST' && call.path.endsWith('appStoreVersionLocalizations')) actual.ids.versionLocalization = result.data.id;
    log(`  wrote ${call.label}`);
  }
  if (shotChanges.length) await applyScreenshots(client, actual.ids.versionLocalization, local, remote, shotChanges, log, adminFor);

  const after = await readActual(client, ctx.bundle, { versionString: file.version?.versionString, locale: file.locale, want, adminFor });
  const left = only === 'screenshots' ? [] : diffState(desired, after.state);
  const shotsLeft = screenshotDiff(local, Object.keys(local).length ? await readScreenshots(client, after.ids.versionLocalization) : {});
  if (left.length || shotsLeft.length) {
    for (const c of left) log(`  STILL DIFFERENT ${formatChange(c)}`);
    for (const s of shotsLeft) log(`  STILL DIFFERENT screenshots.${s.type}`);
    throw new Error('readback does not match the listing');
  }
  for (const g of adminGroups) if (g in desired) log(`  read back ${g}: ${JSON.stringify(after.state[g])}`);
  log(`verified: ${changes.length} field(s) and ${shotChanges.length} screenshot set(s) read back equal`);
  return { changes, applied: true, clean: true };
}

function parseArgs(argv) {
  const [cmd, dir, ...rest] = argv;
  const flags = { apply: false };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--apply') flags.apply = true;
    else if (rest[i] === '--repo') flags.repo = rest[++i];
    else if (rest[i] === '--screenshots') flags.screenshots = resolve(rest[++i]);
    else if (rest[i] === '--only') flags.only = rest[++i];
    else throw new Error(`unknown argument ${rest[i]}`);
  }
  return { cmd, dir, ...flags };
}

if (isEntry(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (!['pull', 'push'].includes(args.cmd) || !args.dir) throw new Error('usage: node tools/listing.mjs pull|push <app-repo-dir> [--apply] [--repo owner/name] [--screenshots dir] [--only screenshots|fields]');
    if (args.cmd === 'pull') await pull(args); else await push(args);
  } catch (error) { console.error(`listing: ${error.message}`); process.exit(1); }
}
