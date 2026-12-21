// The Play store listing lane: manifest parsing, image checks, the sha256/text diff and the Play API half (a fake Play).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from './lib/config.mjs';
import { desiredImages, diffImages, diffText, imageSize, listingRequest, parsePlayListing, planIsEmpty, readLiveImages, repoReader, resolveText, sha256Of, syncListing } from './lib/play-listing.mjs';
import { playListing } from './commands/play-listing.mjs';
import { hermetic } from './test-fixtures.mjs';

hermetic();

const pkg = 'io.example.app';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const UPLOAD = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications';

// Minimal real headers: a PNG IHDR and a JPEG SOF0, enough for imageSize and the size rules.
function png(width, height, fill = 0) {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8); head.write('IHDR', 12); head.writeUInt32BE(width, 16); head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.from([fill])]);
}
function jpeg(width, height, fill = 0) {
  const sof = Buffer.alloc(19);
  sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2); sof[4] = 8; sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7); sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]), sof, Buffer.from([0xff, 0xd9, fill])]);
}

// ------------------------------------------------------------------------------------------------------------ parse

test('parsePlayListing accepts text from a file plus images, defaulting the locale', () => {
  const spec = parsePlayListing(JSON.stringify({
    schema: 1,
    text: { from: 'docs/store-listing-en-US.json', section: 'google_play' },
    images: { featureGraphic: 'assets/brand/feature.jpg', phoneScreenshots: ['a.png', 'b.png'] },
  }));
  assert.equal(spec.locale, 'en-US');
  assert.deepEqual(spec.text, { from: 'docs/store-listing-en-US.json', section: 'google_play' });
  assert.deepEqual(spec.images, { featureGraphic: ['assets/brand/feature.jpg'], phoneScreenshots: ['a.png', 'b.png'] });
});

test('parsePlayListing takes inline text and normalizes line endings', () => {
  const spec = parsePlayListing({ schema: 1, locale: 'de-DE', text: { title: 'Titel', fullDescription: 'a\r\nb' } });
  assert.equal(spec.locale, 'de-DE');
  assert.deepEqual(spec.text, { title: 'Titel', fullDescription: 'a\nb' });
});

test('parsePlayListing refuses what Play would refuse, naming the field', () => {
  const bad = (listing, pattern) => assert.throws(() => parsePlayListing(listing), error => pattern.test(error.message) && /^HUB_PLAY_LISTING_INVALID/.test(error.message));
  bad('{nope', /not valid JSON/);
  bad({ schema: 2, text: { title: 'x' } }, /schema must be 1/);
  bad({ schema: 1, extra: 1, text: { title: 'x' } }, /unknown key "extra"/);
  bad({ schema: 1 }, /manages nothing/);
  bad({ schema: 1, locale: 'english', text: { title: 'x' } }, /locale/);
  bad({ schema: 1, images: { banner: 'a.png' } }, /not a Play image type/);
  bad({ schema: 1, images: { featureGraphic: ['a.jpg', 'b.jpg'] } }, /at most 1/);
  bad({ schema: 1, images: { phoneScreenshots: ['a.png'] } }, /at least 2/);
  bad({ schema: 1, images: { phoneScreenshots: ['a.png', 'a.png'] } }, /twice/);
  bad({ schema: 1, images: { featureGraphic: '../outside.jpg' } }, /inside the repo/);
  bad({ schema: 1, images: { featureGraphic: '/etc/passwd' } }, /inside the repo/);
  bad({ schema: 1, text: { title: 'x'.repeat(31) } }, /31 characters; Play allows 30/);
  bad({ schema: 1, text: { shortDescription: 'x'.repeat(81) } }, /allows 80/);
  bad({ schema: 1, text: { name: 'x' } }, /not a Play listing field/);
  bad({ schema: 1, text: { from: 'a.json', title: 'x' } }, /not allowed beside text.from/);
});

test('resolveText reads the app store-copy file instead of forking it, mapping app_name to title', () => {
  const doc = JSON.stringify({ google_play: { app_name: 'Green In Between', short_description: 'Short', full_description: 'Line one\nLine two' }, apple: { name: 'ignored' } });
  const text = resolveText({ from: 'docs/x.json', section: 'google_play' }, () => doc);
  assert.deepEqual(text, { title: 'Green In Between', shortDescription: 'Short', fullDescription: 'Line one\nLine two' });
  assert.throws(() => resolveText({ from: 'docs/x.json', section: 'missing' }, () => doc), /no object at "missing"/);
  assert.throws(() => resolveText({ from: 'docs/x.json', section: 'google_play' }, () => JSON.stringify({ google_play: { short_description: 's' } })), /none of full_description/);
  assert.equal(resolveText(null, () => ''), null);
});

// ------------------------------------------------------------------------------------------------------------ images

test('imageSize reads PNG and JPEG headers and nothing else', () => {
  assert.deepEqual(imageSize(png(512, 512)), { format: 'png', width: 512, height: 512 });
  assert.deepEqual(imageSize(jpeg(1024, 500)), { format: 'jpeg', width: 1024, height: 500 });
  assert.equal(imageSize(Buffer.from('GIF89a')), null);
});

test('desiredImages hashes the bytes and enforces Play size rules before any call', () => {
  const files = { 'f.jpg': jpeg(1024, 500, 1), 'i.png': png(512, 512), 's1.png': png(1080, 1920), 's2.png': png(1080, 1920, 7) };
  const read = path => files[path] ?? assert.fail(`unexpected ${path}`);
  const out = desiredImages({ featureGraphic: ['f.jpg'], icon: ['i.png'], phoneScreenshots: ['s1.png', 's2.png'] }, read);
  assert.equal(out.featureGraphic[0].sha256, sha256Of(files['f.jpg']));
  assert.equal(out.featureGraphic[0].mime, 'image/jpeg');
  assert.equal(out.phoneScreenshots[1].sha256, sha256Of(files['s2.png']));
  assert.notEqual(out.phoneScreenshots[0].sha256, out.phoneScreenshots[1].sha256);
  const one = (type, bytes) => () => desiredImages({ [type]: ['x'] }, () => bytes);
  assert.throws(one('featureGraphic', jpeg(1024, 501)), /must be exactly 1024x500/);
  assert.throws(one('icon', png(500, 500)), /exactly 512x512/);
  assert.throws(one('phoneScreenshots', png(1314, 2868)), /at most 2x|16:9/);
  assert.throws(one('phoneScreenshots', png(100, 200)), /320-3840/);
  assert.throws(one('featureGraphic', Buffer.from('not an image')), /neither a PNG nor a JPEG/);
  assert.throws(() => desiredImages({ featureGraphic: ['gone.jpg'] }, () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }), /gone.jpg is not readable \(ENOENT\)/);
});

test('repoReader refuses a path that leaves the checkout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hub-listing-root-'));
  await writeFile(join(root, 'a.txt'), 'hello');
  const read = repoReader(root);
  assert.equal(read('a.txt').toString(), 'hello');
  assert.throws(() => read('../a.txt'), /outside the repo/);
});

// -------------------------------------------------------------------------------------------------------------- diff

test('diffImages: the same ordered sha256 list is unchanged, anything else is a replace', () => {
  const a = { sha256: 'a'.repeat(64), path: 'a.png' };
  const b = { sha256: 'b'.repeat(64), path: 'b.png' };
  const same = diffImages({ featureGraphic: [a] }, { featureGraphic: [{ id: '1', sha256: 'A'.repeat(64) }] });
  assert.equal(same.featureGraphic.action, 'unchanged');
  assert.equal(diffImages({ featureGraphic: [a] }, { featureGraphic: [{ id: '1', sha256: 'c'.repeat(64) }] }).featureGraphic.action, 'replace');
  assert.equal(diffImages({ featureGraphic: [a] }, {}).featureGraphic.action, 'replace');
  assert.equal(diffImages({ phoneScreenshots: [a, b] }, { phoneScreenshots: [{ sha256: a.sha256 }, { sha256: b.sha256 }] }).phoneScreenshots.action, 'unchanged');
  assert.equal(diffImages({ phoneScreenshots: [a, b] }, { phoneScreenshots: [{ sha256: b.sha256 }, { sha256: a.sha256 }] }).phoneScreenshots.action, 'replace', 'the order of screenshots is part of the listing');
  assert.equal(diffImages({ phoneScreenshots: [a, b] }, { phoneScreenshots: [{ sha256: a.sha256 }] }).phoneScreenshots.action, 'replace');
});

test('diffText compares only the managed fields and ignores line endings', () => {
  assert.deepEqual(diffText({ title: 'T', fullDescription: 'a\nb' }, { title: 'T', fullDescription: 'a\r\nb', shortDescription: 'ignored' }), {});
  assert.deepEqual(diffText({ title: 'New' }, { title: 'Old' }), { title: { have: 'Old', want: 'New' } });
  assert.deepEqual(diffText(null, { title: 'x' }), {});
  assert.equal(planIsEmpty({ text: {}, images: { icon: { action: 'unchanged' } } }), true);
  assert.equal(planIsEmpty({ text: { title: {} }, images: {} }), false);
});

// ------------------------------------------------------------------------------------------------------------ allowlist

test('listingRequest allows the listing calls and refuses tracks, bundles and, on a dry run, every write', () => {
  const edit = `${API}/${pkg}/edits`;
  const ok = (method, url, apply = true) => assert.equal(listingRequest(method, url, pkg, 'en-US', { apply }), url);
  const no = (method, url, apply = true) => assert.throws(() => listingRequest(method, url, pkg, 'en-US', { apply }), /HUB_PLAY_LISTING_REFUSED/);
  ok('POST', edit, false);
  ok('GET', `${edit}/9/listings/en-US`, false);
  ok('GET', `${edit}/9/listings/en-US/featureGraphic`, false);
  ok('DELETE', `${edit}/9`, false);
  ok('PATCH', `${edit}/9/listings/en-US`);
  ok('DELETE', `${edit}/9/listings/en-US/phoneScreenshots`);
  ok('POST', `${UPLOAD}/${pkg}/edits/9/listings/en-US/icon?uploadType=media`);
  ok('POST', `${edit}/9:validate`);
  ok('POST', `${edit}/9:commit`);
  ok('POST', `${edit}/9:commit?changesNotSentForReview=true`);
  no('PATCH', `${edit}/9/listings/en-US`, false);
  no('DELETE', `${edit}/9/listings/en-US/icon`, false);
  no('POST', `${edit}/9:commit`, false);
  no('POST', `${UPLOAD}/${pkg}/edits/9/listings/en-US/icon?uploadType=media`, false);
  no('PUT', `${edit}/9/tracks/internal`);
  no('GET', `${edit}/9/bundles`);
  no('POST', `${UPLOAD}/${pkg}/edits/9/bundles?uploadType=media`);
  no('PATCH', `${edit}/9/listings/fr-FR`);
  no('POST', `${edit}/9:commit?changesNotSentForReview=false&x=1`);
  no('GET', `https://example.com/androidpublisher/v3/applications/${pkg}/edits`);
  no('POST', `${API}/io.other.app/edits`);
});

// ------------------------------------------------------------------------------------------------------- the Play API

// A fake Play: one listing, image sets by type, the log of every call, optional commit refusal and 403.
function fakePlay({ text = {}, images = {}, commit = null, forbid = null, recode = false } = {}) {
  const state = { text: { ...text }, images: structuredClone(images), calls: [], edits: new Map(), committed: false, sent: [] };
  const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init) => {
    const method = init.method;
    const u = new URL(url);
    state.calls.push(`${method} ${u.pathname.replace(/.*\/applications\/[^/]+\//, '')}${u.search}`);
    if (forbid && forbid.test(`${method} ${u.pathname}`)) return json(403, { error: { message: 'The caller does not have permission' } });
    const path = u.pathname.replace(/.*\/applications\/[^/]+\//, '');
    if (method === 'POST' && path === 'edits') { const id = String(state.edits.size + 1); state.edits.set(id, { text: { ...state.text }, images: structuredClone(state.images) }); return json(200, { id }); }
    const m = /^edits\/(\d+)(.*)$/.exec(path);
    const edit = state.edits.get(m?.[1]);
    const rest = m?.[2];
    if (method === 'DELETE' && rest === '') { state.edits.delete(m[1]); return { ok: true, status: 204, headers: { get: () => '' }, text: async () => '' }; }
    if (method === 'GET' && rest === '/listings/en-US') return Object.keys(edit.text).length ? json(200, { language: 'en-US', ...edit.text }) : json(404, { error: 'not found' });
    let t = /^\/listings\/en-US\/(\w+)$/.exec(rest ?? '');
    if (method === 'GET' && t) return json(200, { images: edit.images[t[1]] ?? [] });
    if (method === 'DELETE' && t) { edit.images[t[1]] = []; return json(200, { deleted: [] }); }
    if (method === 'PATCH' && rest === '/listings/en-US') { Object.assign(edit.text, JSON.parse(init.body)); state.sent.push(JSON.parse(init.body)); return json(200, {}); }
    t = /^\/listings\/en-US\/(\w+)$/.exec(rest ?? '');
    if (method === 'POST' && u.pathname.includes('/upload/') && t) {
      const sha = createHash('sha256').update(init.body).digest('hex');
      (edit.images[t[1]] ??= []).push({ id: `img${edit.images[t[1]].length + 1}`, sha256: recode ? 'f'.repeat(64) : sha });
      return json(200, { image: { id: 'x', sha256: recode ? 'f'.repeat(64) : sha } });
    }
    if (method === 'POST' && rest === ':validate') return json(200, {});
    if (method === 'POST' && rest?.startsWith(':commit')) {
      if (commit === 'needs-review' && !u.search) return json(400, { error: { message: 'Changes cannot be sent for review automatically. Please set the query parameter changesNotSentForReview to true' } });
      state.text = edit.text; state.images = edit.images; state.committed = true; state.edits.delete(m[1]);
      return json(200, { id: m[1] });
    }
    return json(500, { error: `unhandled ${method} ${path}` });
  };
  return { state, fetchImpl };
}

const feature = jpeg(1024, 500, 1);
const want = (text = null) => ({ text, images: desiredImages({ featureGraphic: ['f.jpg'] }, () => feature) });
const quiet = () => {};

test('syncListing dry run reports the diff, writes nothing and deletes its edit', async () => {
  const play = fakePlay({ images: { featureGraphic: [{ id: 'old', sha256: 'e'.repeat(64) }] } });
  const lines = [];
  const result = await syncListing({ pkg, locale: 'en-US', want: want(), token: 't', apply: false, fetchImpl: play.fetchImpl, log: line => lines.push(line) });
  assert.equal(result.changed, true);
  assert.equal(result.committed, false);
  assert.ok(lines.some(line => line.startsWith('HUB_PLAY_LISTING_CHANGE en-US featureGraphic')));
  assert.ok(lines.some(line => line.startsWith('HUB_PLAY_LISTING_DRY_RUN')));
  assert.ok(lines.some(line => line.startsWith('HUB_PLAY_LISTING_EDIT_DELETED')));
  assert.deepEqual(play.state.calls.filter(call => /^(PATCH|PUT|POST .*:|POST .*upload)/.test(call) || call.startsWith('DELETE edits/1/listings')), []);
  assert.equal(play.state.committed, false);
  assert.equal(play.state.edits.size, 0);
});

test('syncListing is idempotent: Play already serving the repo bytes commits nothing', async () => {
  const play = fakePlay({ images: { featureGraphic: [{ id: 'live', sha256: sha256Of(feature) }] } });
  const lines = [];
  const result = await syncListing({ pkg, locale: 'en-US', want: want(), token: 't', apply: true, fetchImpl: play.fetchImpl, log: line => lines.push(line) });
  assert.equal(result.changed, false);
  assert.equal(result.committed, false);
  assert.ok(lines.some(line => line.startsWith('HUB_PLAY_LISTING_UNCHANGED en-US featureGraphic') && line.includes('equals the repo')));
  assert.ok(lines.some(line => line.startsWith('HUB_PLAY_LISTING_NOOP')));
  assert.ok(!play.state.calls.some(call => call.includes(':commit') || call.includes('upload')));
  assert.equal(play.state.edits.size, 0);
});

test('syncListing real run deletes, uploads, validates and commits, and Play then serves the repo bytes', async () => {
  const play = fakePlay({ text: { title: 'Old', shortDescription: 's', fullDescription: 'f' }, images: { featureGraphic: [{ id: 'old', sha256: 'e'.repeat(64) }] } });
  const result = await syncListing({ pkg, locale: 'en-US', want: want({ title: 'New', shortDescription: 's' }), token: 't', apply: true, fetchImpl: play.fetchImpl, log: quiet });
  assert.equal(result.committed, true);
  assert.equal(result.review, 'sent');
  assert.deepEqual(play.state.sent, [{ title: 'New' }], 'only the differing text field is written');
  const order = play.state.calls.filter(call => /listings\/en-US\/featureGraphic|:validate|:commit|upload/.test(call) && !call.startsWith('GET'));
  assert.deepEqual(order.map(call => call.split(' ')[0] + ' ' + (call.includes('upload') ? 'upload' : call.includes(':validate') ? 'validate' : call.includes(':commit') ? 'commit' : 'deleteall')), ['DELETE deleteall', 'POST upload', 'POST validate', 'POST commit']);
  assert.deepEqual(play.state.images.featureGraphic.map(image => image.sha256), [sha256Of(feature)]);
  assert.deepEqual(await readLiveImages({ pkg, locale: 'en-US', types: ['featureGraphic'], token: 't', fetchImpl: play.fetchImpl }), { featureGraphic: [sha256Of(feature)] });
  assert.equal(play.state.edits.size, 0, 'the committed edit is gone and the verification edit was deleted');
});

test('syncListing creates a missing listing text (404) and replaces a whole screenshot set in order', async () => {
  const s1 = png(1080, 1920, 1);
  const s2 = png(1080, 1920, 2);
  const play = fakePlay({ images: { phoneScreenshots: [{ id: 'a', sha256: sha256Of(s2) }, { id: 'b', sha256: sha256Of(s1) }] } });
  const files = { 's1.png': s1, 's2.png': s2 };
  const result = await syncListing({ pkg, locale: 'en-US', want: { text: { title: 'T' }, images: desiredImages({ phoneScreenshots: ['s1.png', 's2.png'] }, path => files[path]) }, token: 't', apply: true, fetchImpl: play.fetchImpl, log: quiet });
  assert.equal(result.committed, true);
  assert.deepEqual(play.state.images.phoneScreenshots.map(image => image.sha256), [sha256Of(s1), sha256Of(s2)]);
  assert.deepEqual(play.state.sent, [{ title: 'T' }]);
});

test('syncListing retries a commit Play will not send for review and says so', async () => {
  const play = fakePlay({ commit: 'needs-review' });
  const lines = [];
  const result = await syncListing({ pkg, locale: 'en-US', want: want(), token: 't', apply: true, fetchImpl: play.fetchImpl, log: line => lines.push(line) });
  assert.equal(result.committed, true);
  assert.equal(result.review, 'not-sent');
  assert.ok(lines.some(line => line.startsWith('HUB_PLAY_LISTING_REVIEW_NOT_SENT')));
  assert.ok(play.state.calls.includes('POST edits/1:commit?changesNotSentForReview=true'));
});

test('syncListing deletes its edit and rethrows when Play answers 403 (the service account lacks store-listing permission)', async () => {
  const play = fakePlay({ forbid: /:commit|:validate/ });
  await assert.rejects(syncListing({ pkg, locale: 'en-US', want: want(), token: 't', apply: true, fetchImpl: play.fetchImpl, log: quiet }), /403 .*does not have permission/);
  assert.equal(play.state.committed, false);
  assert.equal(play.state.edits.size, 0);
});

test('syncListing warns when Play stores different bytes than were uploaded', async () => {
  const play = fakePlay({ recode: true });
  const lines = [];
  await syncListing({ pkg, locale: 'en-US', want: want(), token: 't', apply: true, fetchImpl: play.fetchImpl, log: line => lines.push(line) });
  assert.ok(lines.some(line => line.includes('Play stored different bytes')));
});

test('syncListing refuses without a token', async () => {
  await assert.rejects(syncListing({ pkg, locale: 'en-US', want: want(), token: '', apply: false, fetchImpl: fakePlay().fetchImpl, log: quiet }), /PLAY_TOKEN is empty/);
});

// ------------------------------------------------------------------------------------------------------------ command

test('the play-listing command is a hub command with its own switch, and dry_run decides write or not', () => {
  assert.equal(parseConfig(['play-listing'], {}).playListing, false);
  assert.equal(parseConfig(['play-listing'], { HUB_PLAY_LISTING: 'true' }).playListing, true);
  assert.equal(parseConfig(['play-listing'], { HUB_PLAY_LISTING: 'true' }).dryRun, true, 'dry run is the default');
  assert.equal(parseConfig(['play-listing', '--play-listing', 'true', '--dry-run', 'false'], {}).dryRun, false);
  assert.throws(() => parseConfig(['play-listing'], { HUB_PLAY_LISTING: 'yes' }), /play_listing must be true or false/);
});

const manifestText = JSON.stringify({
  schema: 2,
  project: { slug: 'example-app', name: 'Example App' },
  version: { read: 'node tools/version.mjs', bump: 'node tools/version.mjs bump' },
  android: { package: 'io.example.app', export: 'true', artifact: 'a.apk', signer_sha256: '2d4954863dabb5da86d69ce4b60b3e400e73669b50a80658b0941440a7941a97' },
});

async function appFixture(listing) {
  const root = await mkdtemp(join(tmpdir(), 'hub-play-listing-'));
  const app = join(root, 'app');
  await mkdir(join(app, 'store/play'), { recursive: true });
  await mkdir(join(app, 'assets'), { recursive: true });
  await writeFile(join(app, 'mobile-deploy.json'), manifestText);
  await writeFile(join(app, 'assets/feature.jpg'), feature);
  await writeFile(join(app, 'docs.json'), JSON.stringify({ gp: { app_name: 'Example', short_description: 'Short', full_description: 'Long' } }));
  if (listing) await writeFile(join(app, 'store/play/listing.json'), JSON.stringify(listing));
  const config = { ...parseConfig(['play-listing'], { HUB_PLAY_LISTING: 'true', HUB_OUT: join(root, 'out') }), cwd: app };
  return { app, config, root };
}

const listing = { schema: 1, text: { from: 'docs.json', section: 'gp' }, images: { featureGraphic: 'assets/feature.jpg' } };

test('the command diffs on a dry run, writes a receipt, and a real run commits and verifies', async () => {
  const { config, root } = await appFixture(listing);
  const play = fakePlay({ text: { title: 'Example', shortDescription: 'Short', fullDescription: 'Long' }, images: { featureGraphic: [{ id: 'old', sha256: 'e'.repeat(64) }] } });
  const lines = [];
  const listingEnv = { PLAY_TOKEN: 't', GITHUB_REPOSITORY: 'delorenj/none', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'a'.repeat(40), HUB_REF: 'v1.2.3' };
  await playListing(config, { env: listingEnv, fetchImpl: play.fetchImpl, log: line => lines.push(line) });
  assert.ok(lines.some(line => line.startsWith('HUB_PLAY_LISTING_OK') && line.includes('dry run, nothing written')));
  const receipt = JSON.parse(await readFile(join(root, 'out/play-listing', (await import('node:fs')).readdirSync(join(root, 'out/play-listing')).find(name => name.endsWith('.json'))), 'utf8'));
  assert.equal(receipt.lane, 'play-listing');
  const { validateExternalContent } = await import('./external-content.mjs');
  validateExternalContent(receipt, 'play-listing');
  const { publishExternal } = await import('./external-handoff-producer.mjs');
  const objects = new Map(), store = { async create(k, v) { objects.set(k, Buffer.from(v)); }, async read(k) { return objects.get(k); } };
  const identity = { repo: listingEnv.GITHUB_REPOSITORY, run: '123', attempt: 1, handoff: 'play-listing', lane: 'play-listing', dispatch_sha: listingEnv.GITHUB_SHA, build_sha: listingEnv.GITHUB_SHA, hub_ref: 'v1.2.3', hub_sha: 'c'.repeat(40), policy_sha256: receipt.policy, version: 'nonbuild' };
  const published = await publishExternal({ identity, directory: join(root, 'out/play-listing'), scratch: root, store });
  assert.ok(published.markers.length > 0);
  assert.equal(receipt.play_listing.package, 'io.example.app');
  assert.equal(receipt.play_listing.committed, false);
  assert.equal(receipt.play_listing.images.featureGraphic.action, 'replace');
  assert.equal(play.state.committed, false);

  const real = { ...config, dryRun: false };
  const lines2 = [];
  await playListing(real, { env: { PLAY_TOKEN: 't', GITHUB_REPOSITORY: 'delorenj/none' }, fetchImpl: play.fetchImpl, log: line => lines2.push(line) });
  assert.ok(lines2.some(line => line === `HUB_PLAY_LISTING_VERIFIED featureGraphic: live sha256 equals the repo`));
  assert.equal(play.state.committed, true);

  // Again: nothing to do.
  const lines3 = [];
  await playListing(real, { env: { PLAY_TOKEN: 't', GITHUB_REPOSITORY: 'delorenj/none' }, fetchImpl: play.fetchImpl, log: line => lines3.push(line) });
  assert.ok(lines3.some(line => line.includes('no difference; nothing written')));
});

test('a committed listing run opens every Play edit, the verification included, under the play-edit lock (MOBI-70(b) review)', async () => {
  const { config } = await appFixture(listing);
  const locks = await mkdtemp(join(tmpdir(), 'hub-play-listing-locks-'));
  const held = join(locks, 'play-edit-io-example-app.lock');
  const play = fakePlay({ text: { title: 'Example', shortDescription: 'Short', fullDescription: 'Long' }, images: { featureGraphic: [{ id: 'old', sha256: 'e'.repeat(64) }] } });
  const opened = [];
  const fetchImpl = async (url, init) => {
    if (init.method === 'POST' && new URL(url).pathname.endsWith('/edits')) opened.push(existsSync(held));
    return play.fetchImpl(url, init);
  };
  await playListing({ ...config, dryRun: false }, { env: { PLAY_TOKEN: 't', GITHUB_REPOSITORY: 'delorenj/none', HUB_LOCK_DIR: locks }, fetchImpl, log: quiet });
  assert.equal(play.state.committed, true);
  assert.deepEqual(opened, [true, true], 'the sync edit and the verification edit both open while play-edit-<package> is held');
  assert.equal(existsSync(held), false, 'the lock is released afterwards');
});

test('the command fails closed: no listing file, a bad file, no switch', async () => {
  const none = await appFixture(null);
  await assert.rejects(playListing(none.config, { env: { PLAY_TOKEN: 't' }, fetchImpl: fakePlay().fetchImpl, log: quiet }), /HUB_PLAY_LISTING_ABSENT/);
  const bad = await appFixture({ schema: 1, images: { featureGraphic: 'assets/missing.jpg' } });
  await assert.rejects(playListing(bad.config, { env: { PLAY_TOKEN: 't' }, fetchImpl: fakePlay().fetchImpl, log: quiet }), /assets\/missing.jpg is not readable/);
  const off = await appFixture(listing);
  await assert.rejects(playListing({ ...off.config, playListing: false }, { env: { PLAY_TOKEN: 't' }, fetchImpl: fakePlay().fetchImpl, log: quiet }), /needs --play-listing true/);
});
