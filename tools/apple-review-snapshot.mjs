// Read-only App Store review snapshots. No state or credentials are persisted.
import { pathToFileURL } from 'node:url';
import { ascClient } from './ci/lib/asc.mjs';

export async function allPages(asc, path) {
  const rows = [];
  const seen = new Set();
  while (path) {
    const url = new URL(path, 'https://api.appstoreconnect.apple.com');
    if (url.origin !== 'https://api.appstoreconnect.apple.com' || seen.has(url.href)) throw new Error('invalid Apple pagination link');
    seen.add(url.href);
    const page = await asc.get(url.href);
    if (!Array.isArray(page.data)) throw new Error('Apple response missing data');
    rows.push(...page.data);
    path = page.links?.next ?? null;
  }
  return rows;
}

export async function reviewSnapshot(asc) {
  const apps = await allPages(asc, '/v1/apps?limit=200');
  const result = [];
  for (const app of apps) {
    const id = encodeURIComponent(app.id);
    try {
      const versions = await allPages(asc, `/v1/apps/${id}/appStoreVersions?limit=200`);
      const submissions = await allPages(asc, `/v1/apps/${id}/reviewSubmissions?limit=200`);
      const reviews = [];
      for (const submission of submissions) {
        const items = await allPages(asc, `/v1/reviewSubmissions/${encodeURIComponent(submission.id)}/items?limit=200`);
        reviews.push({ id: submission.id, state: submission.attributes?.state ?? null, items: items.map(i => ({ id: i.id, state: i.attributes?.state ?? null })) });
      }
      result.push({ id: app.id, name: app.attributes?.name ?? null, versions: versions.map(v => ({ id: v.id, version: v.attributes?.versionString ?? null, platform: v.attributes?.platform ?? null, state: v.attributes?.appVersionState ?? v.attributes?.appStoreState ?? null })), submissions: reviews });
    } catch (e) { result.push({ id: app.id, name: app.attributes?.name ?? null, error: String(e.message) }); }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { const result = await reviewSnapshot(ascClient()); console.log(JSON.stringify(result, null, 2)); if (result.some(x => x.error)) process.exitCode = 1; }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
