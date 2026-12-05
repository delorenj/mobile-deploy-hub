// The Play store listing as data (one level up from "set the feature graphic by hand": every hub app with a Play app).
//
// An app keeps `store/play/listing.json` in its own repo (mirror of the App Store's `store/apple/listing.json`):
//
//   {
//     "schema": 1,
//     "locale": "en-US",
//     "text": { "from": "docs/store-listing-en-US.json", "section": "google_play" },      // or the three fields inline
//     "images": {
//       "icon": "assets/brand/pgs-icon-512.png",
//       "featureGraphic": "assets/brand/pgs-feature-1024x500.jpg",
//       "phoneScreenshots": ["store/play/phone-1.png", "store/play/phone-2.png"]
//     }
//   }
//
// A field the file leaves out is not managed: nothing is read, diffed or deleted for it. `text.from` names a JSON file in
// the repo with `section` holding `title` (or `app_name`), `short_description` and `full_description`, so an app that
// already keeps its store copy in one file does not fork it. This file is pure: parsing, validating, hashing and diffing.
// The Play API half (the request allowlist and the edit) is `syncListing` below; the lane is commands/play-listing.mjs.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, normalize, resolve, sep } from 'node:path';

const api = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const upload = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications';

export const listingPath = 'store/play/listing.json';

// Play's own limits: the image types a listing holds, how many each takes and the size each wants. `exact` is a fixed
// size; `side` is the allowed range of each side and `ratio` the longest-to-shortest bound.
export const imageTypes = Object.freeze({
  icon: { max: 1, exact: [512, 512], bytes: 1024 * 1024 },
  featureGraphic: { max: 1, exact: [1024, 500], bytes: 15 * 1024 * 1024 },
  phoneScreenshots: { max: 8, min: 2, side: [320, 3840], ratio: 2, bytes: 8 * 1024 * 1024 },
  sevenInchScreenshots: { max: 8, side: [320, 3840], ratio: 2, bytes: 8 * 1024 * 1024 },
  tenInchScreenshots: { max: 8, side: [320, 3840], ratio: 2, bytes: 8 * 1024 * 1024 },
  tvBanner: { max: 1, exact: [1280, 720], bytes: 15 * 1024 * 1024 },
  tvScreenshots: { max: 8, side: [320, 3840], ratio: 2, bytes: 8 * 1024 * 1024 },
  wearScreenshots: { max: 8, side: [320, 3840], ratio: 2, bytes: 8 * 1024 * 1024 },
});

export const textLimits = Object.freeze({ title: 30, shortDescription: 80, fullDescription: 4000 });
const textFields = Object.keys(textLimits);

// The key of each Play field inside an app's own store-copy file.
const sourceKeys = Object.freeze({ title: ['title', 'app_name'], shortDescription: ['short_description', 'shortDescription'], fullDescription: ['full_description', 'fullDescription'] });

const fail = detail => { throw new Error(`HUB_PLAY_LISTING_INVALID ${detail}`); };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export const sha256Of = bytes => createHash('sha256').update(bytes).digest('hex');

// A path inside the app checkout, never absolute and never climbing out of it.
function inside(value, what) {
  if (typeof value !== 'string' || value === '') fail(`${what} must be a path inside the repo`);
  if (isAbsolute(value) || value.includes('\0') || normalize(value).split(sep).includes('..')) fail(`${what} "${value}" must be a path inside the repo`);
  return normalize(value);
}

// Parse and check the file's shape. Returns {locale, text, images} where text is {from, section} or the inline fields
// (or null) and images maps an image type to an ordered list of repo paths (or is empty).
export function parsePlayListing(source) {
  let listing;
  try { listing = typeof source === 'string' ? JSON.parse(source) : source; } catch (error) { fail(`not valid JSON (${error.message})`); }
  if (!isObject(listing)) fail('the file must be a JSON object');
  const known = ['schema', 'locale', 'text', 'images'];
  for (const key of Object.keys(listing)) if (!known.includes(key)) fail(`unknown key "${key}" (known: ${known.join(', ')})`);
  if (listing.schema !== 1) fail('schema must be 1');
  const locale = listing.locale ?? 'en-US';
  if (typeof locale !== 'string' || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/.test(locale)) fail(`locale "${locale}" is not a Play language tag such as en-US`);

  let text = null;
  if (listing.text !== undefined) {
    if (!isObject(listing.text)) fail('text must be an object');
    const keys = Object.keys(listing.text);
    if (keys.includes('from')) {
      for (const key of keys) if (!['from', 'section'].includes(key)) fail(`text.${key} is not allowed beside text.from (only section)`);
      if (listing.text.section !== undefined && (typeof listing.text.section !== 'string' || listing.text.section === '')) fail('text.section must be a key of the file text.from names');
      text = { from: inside(listing.text.from, 'text.from'), section: listing.text.section ?? null };
    } else {
      for (const key of keys) if (!textFields.includes(key)) fail(`text.${key} is not a Play listing field (${textFields.join(', ')})`);
      text = {};
      for (const field of textFields) if (listing.text[field] !== undefined) text[field] = checkText(field, listing.text[field]);
      if (Object.keys(text).length === 0) fail('text names no field');
    }
  }

  const images = {};
  if (listing.images !== undefined) {
    if (!isObject(listing.images)) fail('images must be an object');
    for (const [type, value] of Object.entries(listing.images)) {
      const rule = imageTypes[type] ?? fail(`images.${type} is not a Play image type (${Object.keys(imageTypes).join(', ')})`);
      const paths = (Array.isArray(value) ? value : [value]).map((entry, index) => inside(entry, `images.${type}[${index}]`));
      if (paths.length === 0) fail(`images.${type} is empty; leave the key out to not manage it`);
      if (paths.length > rule.max) fail(`images.${type} lists ${paths.length} files; Play takes at most ${rule.max}`);
      if (rule.min && paths.length < rule.min) fail(`images.${type} lists ${paths.length} file; Play wants at least ${rule.min}`);
      if (new Set(paths).size !== paths.length) fail(`images.${type} lists a file twice`);
      images[type] = paths;
    }
  }
  if (!text && Object.keys(images).length === 0) fail('the file manages nothing: give it text or images');
  return { locale, text, images };
}

function checkText(field, value) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${field} must be a non-empty string`);
  const normalized = value.replace(/\r\n?/g, '\n');
  if ([...normalized].length > textLimits[field]) fail(`${field} is ${[...normalized].length} characters; Play allows ${textLimits[field]}`);
  return normalized;
}

// The three text fields, from the inline values or from the named file. `read(path)` returns the file's text.
export function resolveText(text, read) {
  if (!text) return null;
  if (!text.from) return { ...text };
  let document;
  try { document = JSON.parse(read(text.from)); } catch (error) { fail(`text.from "${text.from}" is not readable JSON (${error.message})`); }
  const section = text.section === null ? document : document?.[text.section];
  if (!isObject(section)) fail(`text.from "${text.from}" has no object at "${text.section}"`);
  const out = {};
  for (const field of textFields) {
    const key = sourceKeys[field].find(name => section[name] !== undefined);
    if (key === undefined) {
      if (field === 'title') continue; // a title is optional: Play keeps the one it has
      fail(`text.from "${text.from}" has none of ${sourceKeys[field].join(' / ')} for ${field}`);
    }
    out[field] = checkText(field, section[key]);
  }
  return out;
}

// --------------------------------------------------------------------------------------------------- images on disk

// {width, height, format} of a PNG or JPEG from its header; null when the bytes are neither.
export function imageSize(bytes) {
  if (bytes.length > 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { format: 'png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      const marker = bytes[offset + 1];
      if (marker === 0xff) { offset += 1; continue; }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { offset += 2; continue; }
      const length = bytes.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { format: 'jpeg', height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
      offset += 2 + length;
    }
  }
  return null;
}

// One image file checked against Play's rule for its type. Throws HUB_PLAY_LISTING_INVALID with the file named.
export function checkImage(type, path, bytes) {
  const rule = imageTypes[type];
  const size = imageSize(bytes);
  if (!size) fail(`${path} is neither a PNG nor a JPEG`);
  if (bytes.length > rule.bytes) fail(`${path} is ${bytes.length} bytes; Play allows ${rule.bytes} for ${type}`);
  const { width, height } = size;
  if (rule.exact && (width !== rule.exact[0] || height !== rule.exact[1])) fail(`${path} is ${width}x${height}; ${type} must be exactly ${rule.exact.join('x')}`);
  if (rule.side) {
    const [low, high] = rule.side;
    if (Math.min(width, height) < low || Math.max(width, height) > high) fail(`${path} is ${width}x${height}; each side of a ${type} image must be ${low}-${high} px`);
    if (Math.max(width, height) / Math.min(width, height) > rule.ratio) fail(`${path} is ${width}x${height}; the long side of a ${type} image may be at most ${rule.ratio}x the short side (16:9 or 9:16)`);
  }
  return { ...size, mime: size.format === 'png' ? 'image/png' : 'image/jpeg' };
}

// Every listed image read and checked: {type: [{path, sha256, bytes, mime, width, height, data}]}. `read(path)` returns a Buffer.
export function desiredImages(images, read) {
  const out = {};
  for (const [type, paths] of Object.entries(images)) {
    out[type] = paths.map(path => {
      let data;
      try { data = read(path); } catch (error) { fail(`images.${type}: ${path} is not readable (${error.code ?? error.message})`); }
      const facts = checkImage(type, path, data);
      return { path, sha256: sha256Of(data), bytes: data.length, mime: facts.mime, width: facts.width, height: facts.height, data };
    });
  }
  return out;
}

// Read a repo-relative file under `root`, refusing a path that leaves it.
export function repoReader(root) {
  const base = resolve(root);
  return path => {
    const full = resolve(base, path);
    if (full !== base && !full.startsWith(base + sep)) fail(`${path} is outside the repo`);
    if (!statSync(full).isFile()) fail(`${path} is not a file`);
    return readFileSync(full);
  };
}

// ------------------------------------------------------------------------------------------------------------- diff

// What to change for one image type. `live` is the ordered list Play holds: [{id, sha256}]. An image set is the same
// exactly when the ordered list of sha256 matches; anything else is deleteall + upload each, in order (Play has no
// per-image update and the order of screenshots is the order they were uploaded in).
export function diffImages(desired, live) {
  const out = {};
  for (const [type, files] of Object.entries(desired)) {
    const have = (live[type] ?? []).map(image => String(image.sha256 ?? '').toLowerCase());
    const want = files.map(file => file.sha256);
    const same = have.length === want.length && have.every((sha, index) => sha === want[index]);
    out[type] = { action: same ? 'unchanged' : 'replace', want, have, files: same ? [] : files.map(file => file.path) };
  }
  return out;
}

// Which text fields differ from what Play serves; line endings are not a difference.
export function diffText(desired, live) {
  if (!desired) return {};
  const out = {};
  for (const field of textFields) {
    if (desired[field] === undefined) continue;
    const have = String(live?.[field] ?? '').replace(/\r\n?/g, '\n');
    if (have !== desired[field]) out[field] = { have, want: desired[field] };
  }
  return out;
}

export const planIsEmpty = plan => Object.keys(plan.text).length === 0 && Object.values(plan.images).every(entry => entry.action === 'unchanged');

export function describePlan(plan, locale) {
  const lines = [];
  for (const [type, entry] of Object.entries(plan.images)) {
    const short = sha => (sha ? sha.slice(0, 12) : '-');
    lines.push(entry.action === 'unchanged'
      ? `HUB_PLAY_LISTING_UNCHANGED ${locale} ${type}: live sha256 ${entry.have.map(short).join(',')} equals the repo`
      : `HUB_PLAY_LISTING_CHANGE ${locale} ${type}: live [${entry.have.map(short).join(',') || 'none'}] -> repo [${entry.want.map(short).join(',')}] (${entry.files.join(', ')})`);
  }
  for (const field of textFields) {
    if (plan.managedText?.includes(field)) {
      const change = plan.text[field];
      lines.push(change ? `HUB_PLAY_LISTING_CHANGE ${locale} ${field}: ${[...change.have].length} chars live, ${[...change.want].length} in the repo` : `HUB_PLAY_LISTING_UNCHANGED ${locale} ${field}: live text equals the repo`);
    }
  }
  return lines;
}

// ------------------------------------------------------------------------------------------------- the Play API half

const refuse = detail => new Error(`HUB_PLAY_LISTING_REFUSED ${detail}`);

// Every request the listing lane may make, decided from method + path before any fetch: an edit, the listing text and
// image calls of this package, validate, commit and the edit's deletion. Tracks, bundles, testers, anything else is
// refused by construction. A read-only run (`apply: false`) may not even write: it opens an edit, reads and deletes it.
export function listingRequest(method, url, pkg, locale, { apply }) {
  let parsed;
  try { parsed = new URL(url); } catch { throw refuse(url); }
  const m = method.toUpperCase();
  const edits = `/androidpublisher/v3/applications/${pkg}/edits`;
  const uploads = `/upload/androidpublisher/v3/applications/${pkg}/edits`;
  const types = Object.keys(imageTypes).join('|');
  const deny = () => refuse(`${method} ${parsed.pathname}${parsed.search}${apply ? '' : ' (a dry run writes nothing)'}`);
  if (parsed.origin !== 'https://androidpublisher.googleapis.com') throw refuse(`${method} ${parsed.origin} is not the Play API host`);
  const result = parsed.toString();
  if (parsed.pathname === edits && m === 'POST' && parsed.search === '') return result;
  const isUpload = parsed.pathname.startsWith(`${uploads}/`);
  const tail = parsed.pathname.startsWith(`${edits}/`) ? parsed.pathname.slice(edits.length + 1) : (isUpload ? parsed.pathname.slice(uploads.length + 1) : null);
  if (tail === null) throw deny();
  const language = locale.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!isUpload) {
    if (m === 'DELETE' && /^[^/:]+$/.test(tail) && parsed.search === '') return result;
    if (m === 'GET' && new RegExp(`^[^/:]+/listings/${language}$`).test(tail) && parsed.search === '') return result;
    if (m === 'GET' && new RegExp(`^[^/:]+/listings/${language}/(${types})$`).test(tail) && parsed.search === '') return result;
    if (apply) {
      if (m === 'PATCH' && new RegExp(`^[^/:]+/listings/${language}$`).test(tail) && parsed.search === '') return result;
      if (m === 'DELETE' && new RegExp(`^[^/:]+/listings/${language}/(${types})$`).test(tail) && parsed.search === '') return result;
      if (m === 'POST' && /^[^/:]+:validate$/.test(tail) && parsed.search === '') return result;
      if (m === 'POST' && /^[^/:]+:commit$/.test(tail) && (parsed.search === '' || parsed.search === '?changesNotSentForReview=true')) return result;
    }
    throw deny();
  }
  if (apply && m === 'POST' && new RegExp(`^[^/:]+/listings/${language}/(${types})$`).test(tail) && parsed.search === '?uploadType=media') return result;
  throw deny();
}

const reviewRefusal = /changesNotSentForReview|cannot be sent for review|managed publishing/i;

// Open an edit, read the listing, work out the plan, and (apply) delete + upload what differs, validate and commit; always
// delete the edit when it was not committed. `want` is {text, images} from resolveText/desiredImages. Returns the facts
// the receipt keeps. A commit Play will not send for review is retried with changesNotSentForReview=true and says so.
export async function syncListing({ pkg, locale, want, token, apply, fetchImpl = fetch, log = console.log }) {
  if (!token) throw new Error('PLAY_TOKEN is empty; the keyless auth step did not run or failed');
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg)) throw new Error(`"${pkg}" is not a package name`);
  const call = async (method, url, { body, contentType = 'application/json' } = {}) => {
    const allowed = listingRequest(method, url, pkg, locale, { apply });
    const response = await fetchImpl(allowed, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType }, body });
    if (!response.ok) {
      const text = (await response.text()).slice(0, 600);
      throw Object.assign(new Error(`Play ${method} ${new URL(allowed).pathname}:${response.status} ${text}`), { status: response.status, body: text });
    }
    if (response.status === 204) return null;
    const type = String(response.headers?.get?.('content-type') ?? '');
    return type.includes('json') || type === '' ? response.json() : null;
  };

  const edit = (await call('POST', `${api}/${pkg}/edits`, { body: '{}' })).id;
  log(`HUB_PLAY_LISTING_EDIT ${edit}: opened (${apply ? 'will commit only if something differs' : 'read-only; it is deleted again, never committed'})`);
  let committed = false;
  try {
    const base = `${api}/${pkg}/edits/${edit}/listings/${locale}`;
    const liveText = want.text ? await call('GET', base).catch(error => { if (error.status === 404) return {}; throw error; }) : {};
    const live = {};
    for (const type of Object.keys(want.images)) {
      const listing = await call('GET', `${base}/${type}`);
      live[type] = (listing?.images ?? []).map(image => ({ id: image.id, sha256: image.sha256 ?? null }));
    }
    const plan = {
      managedText: want.text ? textFields.filter(field => want.text[field] !== undefined) : [],
      text: diffText(want.text, liveText),
      images: diffImages(want.images, live),
    };
    for (const line of describePlan(plan, locale)) log(line);
    const empty = planIsEmpty(plan);
    const result = { edit, plan, committed: false, changed: !empty, edit_deleted: false, review: null, uploaded: {} };

    if (apply && !empty) {
      if (Object.keys(plan.text).length > 0) {
        await call('PATCH', base, { body: JSON.stringify(Object.fromEntries(Object.entries(plan.text).map(([field, change]) => [field, change.want]))) });
        log(`HUB_PLAY_LISTING_TEXT_SET ${locale} ${Object.keys(plan.text).join(', ')}`);
      }
      for (const [type, entry] of Object.entries(plan.images)) {
        if (entry.action === 'unchanged') continue;
        await call('DELETE', `${base}/${type}`);
        result.uploaded[type] = [];
        for (const file of want.images[type]) {
          const answer = await call('POST', `${upload}/${pkg}/edits/${edit}/listings/${locale}/${type}?uploadType=media`, { body: file.data, contentType: file.mime });
          const playSha = String(answer?.image?.sha256 ?? '').toLowerCase() || null;
          result.uploaded[type].push({ path: file.path, sha256: file.sha256, play_sha256: playSha });
          log(`HUB_PLAY_LISTING_UPLOADED ${locale} ${type} ${file.path} sha256=${file.sha256}${playSha && playSha !== file.sha256 ? ` play_sha256=${playSha} (Play stored different bytes: the next run will report this image as changed)` : ''}`);
        }
      }
      await call('POST', `${api}/${pkg}/edits/${edit}:validate`);
      log(`HUB_PLAY_LISTING_VALIDATED ${edit}`);
      try {
        await call('POST', `${api}/${pkg}/edits/${edit}:commit`);
        result.review = 'sent';
      } catch (error) {
        if (!(error.status === 400 && reviewRefusal.test(error.body ?? ''))) throw error;
        await call('POST', `${api}/${pkg}/edits/${edit}:commit?changesNotSentForReview=true`);
        result.review = 'not-sent';
        log(`HUB_PLAY_LISTING_REVIEW_NOT_SENT ${edit}: Play will not send these changes for review by itself (managed publishing); they are committed and wait in Play Console under Publishing overview to be sent`);
      }
      committed = true;
      result.committed = true;
      log(`HUB_PLAY_LISTING_COMMITTED ${edit} ${locale}`);
    } else if (apply) {
      log(`HUB_PLAY_LISTING_NOOP ${edit}: Play already serves the repo's listing; nothing to commit`);
    } else {
      log(`HUB_PLAY_LISTING_DRY_RUN ${edit}: ${empty ? 'no difference' : 'differences above would be written'}; nothing was changed`);
    }
    return result;
  } finally {
    if (!committed) {
      try { await call('DELETE', `${api}/${pkg}/edits/${edit}`); log(`HUB_PLAY_LISTING_EDIT_DELETED ${edit}: nothing was committed`); }
      catch (error) { log(`HUB_PLAY_LISTING_EDIT_DELETED ${edit}: DELETE failed (${String(error?.message ?? error).slice(0, 200)}); the edit expires on its own and was never committed`); }
    }
  }
}

// After a commit: what Play now serves, read in a fresh edit that is deleted again. Returns {type: [sha256]}.
export async function readLiveImages({ pkg, locale, types, token, fetchImpl = fetch }) {
  const call = async (method, url) => {
    const allowed = listingRequest(method, url, pkg, locale, { apply: false });
    const response = await fetchImpl(allowed, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    if (!response.ok) throw new Error(`Play ${method} ${new URL(allowed).pathname}:${response.status} ${(await response.text()).slice(0, 300)}`);
    return response.status === 204 ? null : response.json();
  };
  const edit = (await call('POST', `${api}/${pkg}/edits`)).id;
  try {
    const out = {};
    for (const type of types) out[type] = ((await call('GET', `${api}/${pkg}/edits/${edit}/listings/${locale}/${type}`))?.images ?? []).map(image => String(image.sha256 ?? '').toLowerCase());
    return out;
  } finally { await call('DELETE', `${api}/${pkg}/edits/${edit}`).catch(() => {}); }
}
