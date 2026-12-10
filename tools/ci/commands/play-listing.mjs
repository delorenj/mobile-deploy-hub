// play-listing: the Play store listing from the repo (one level up from a hand edit in Play Console: every hub app with a
// Play app). A dispatched deploy.yml run with play_listing=true runs only this job. The app's `store/play/listing.json`
// names the images and the text; the lane opens an edit, compares what Play serves (sha256 per image, text field by
// field) with the repo, and on a real run (dry_run=false) deletes + uploads what differs, validates and commits.
// Idempotent: Play already serving the repo's bytes is a no-op and commits nothing. A dry run reports the diff, writes
// nothing and deletes its edit. The request allowlist in lib/play-listing.mjs refuses tracks, bundles and anything else
// by construction, so this lane cannot touch a release.
import { join } from 'node:path';
import { loadManifest } from '../lib/manifest.mjs';
import { withPlayEdit } from '../lib/play.mjs';
import { loadPolicy, playTargetOf } from '../lib/policy.mjs';
import { buildReceipt, writeReceipt } from '../lib/receipt.mjs';
import { checkCaller } from '../lib/caller.mjs';
import { desiredImages, listingPath, parsePlayListing, readLiveImages, repoReader, resolveText, syncListing } from '../lib/play-listing.mjs';
import { callerReader } from './gate.mjs';
import { guarded, policyBanner } from './common.mjs';

export async function playListing(config, { env = process.env, fetchImpl, log = console.log } = {}) {
  const out = join(config.out, 'play-listing');
  return guarded('play-listing', out, config, env, async track => {
    track.stage = 'listing';
    const { policy } = policyBanner(log);
    if (!config.playListing) throw new Error('the play-listing command needs --play-listing true (HUB_PLAY_LISTING); nothing else on a listing run');
    // Same rule as the readback: inside a workflow the run must have been started by the app's own accepted deploy.yml.
    if (env.GITHUB_ACTIONS === 'true') checkCaller({ policy, env, read: callerReader(config, env) });
    const manifest = await loadManifest(config.cwd, config.manifest);
    const repo = env.GITHUB_REPOSITORY ?? '';
    const target = playTargetOf(policy.apps[repo], manifest.android?.package);
    if (!target.package) throw new Error('the policy and the manifest name no Play package for this app');
    const read = repoReader(config.cwd);
    let file;
    try { file = read(listingPath).toString('utf8'); } catch (error) { throw new Error(`HUB_PLAY_LISTING_ABSENT ${listingPath} is not in the app repo (${error.code ?? error.message}); see the hub README, "The Play listing"`); }
    const spec = parsePlayListing(file);
    const want = { text: resolveText(spec.text, path => read(path).toString('utf8')), images: desiredImages(spec.images, read) };
    const apply = !config.dryRun;
    log(`HUB_PLAY_LISTING_START ${target.package} ${spec.locale} ${apply ? 'commit' : 'dry run'}: ${Object.keys(want.images).join(', ') || 'no images'}${want.text ? '; text' : ''}`);
    // A committed run is read back in a fresh edit: Play must now serve exactly the repo's bytes. That second edit
    // opens under the same play-edit lock as the sync, so no upload of another run can open its edit in between and
    // be invalidated by this one (MOBI-70(b) review).
    const { result, live } = await withPlayEdit(target.package, async () => {
      const result = await syncListing({ pkg: target.package, locale: spec.locale, want, token: env.PLAY_TOKEN, apply, fetchImpl, log });
      if (!result.committed) return { result, live: null };
      track.stage = 'verify';
      return { result, live: await readLiveImages({ pkg: target.package, locale: spec.locale, types: Object.keys(want.images), token: env.PLAY_TOKEN, fetchImpl }) };
    }, { env, log });

    let verified = null;
    if (result.committed) {
      verified = Object.fromEntries(Object.entries(want.images).map(([type, files]) => [type, { want: files.map(f => f.sha256), live: live[type], matches: JSON.stringify(live[type]) === JSON.stringify(files.map(f => f.sha256)) }]));
      for (const [type, entry] of Object.entries(verified)) log(`HUB_PLAY_LISTING_VERIFIED ${type}: ${entry.matches ? 'live sha256 equals the repo' : `MISMATCH live ${entry.live.join(',')} repo ${entry.want.join(',')}`}`);
      const bad = Object.entries(verified).filter(([, entry]) => !entry.matches).map(([type]) => type);
      if (bad.length > 0) throw new Error(`HUB_PLAY_LISTING_MISMATCH after the commit, Play serves other bytes than the repo for ${bad.join(', ')}`);
    }
    const summary = result.committed ? `committed (review ${result.review})` : result.changed ? 'differences found; dry run, nothing written' : 'no difference; nothing written';
    log(`HUB_PLAY_LISTING_OK ${target.package} ${spec.locale}: ${summary}`);
    await writeReceipt(out, buildReceipt({
      lane: 'play-listing', config, env,
      version: null, androidCode: null, dry_run: config.dryRun, channel: 'play-listing', sha: null,
      play_listing: {
        package: target.package, locale: spec.locale, committed: result.committed, changed: result.changed, review: result.review, edit: result.edit,
        images: Object.fromEntries(Object.entries(result.plan.images).map(([type, entry]) => [type, { action: entry.action, want: entry.want, live: entry.have }])),
        text: Object.keys(result.plan.text), verified,
      },
      notes: [`Play listing ${target.package} ${spec.locale}: ${summary}.`],
    }), env);
    return result;
  });
}
