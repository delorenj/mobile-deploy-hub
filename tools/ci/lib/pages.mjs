// The build directory's pages (design v1.1, C2 and C4): static HTML rendered by deliver (and the catch-up reporter)
// from latest.json, with no external scripts or fonts, so Safari on the iPad and Chrome on the S26 open them directly.
// builds/index.html lists every app; builds/<slug>/index.html is one app's page: Install APK, Install on iPad, each
// device's state, sizes, commit, run and the APK history. builds/index.json carries the same as data.
import { isBusyPending } from './latest.mjs';
import { signerMigrationGuidance } from './signer-migration.mjs';
import { notesRange, validateNotes } from './release-notes.mjs';

const html = text => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const attr = url => html(safeUrl(url));
const safeUrl = url => {
  try {
    const parsed = new URL(url, 'https://s3.delo.sh/');
    if ((parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && !/[\s"<>]/.test(url)) || (parsed.protocol === 'itms-services:' && /^itms-services:\/\/\?action=download-manifest&url=https:\/\/[^\s"<>]+$/.test(url))) return url;
  } catch { /* not a URL */ }
  return '#';
};

export function megabytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  return `${(bytes / 1e6).toFixed(bytes >= 1e8 ? 0 : 1)} MB`;
}

// "0.2.2 (4)", or just "0.2.5" when the build is the version itself (Gruvato's iOS build).
export function releaseLabel(version, build) {
  return build === undefined || build === null || String(build) === String(version) ? String(version) : `${version} (${build})`;
}

// One device's line on a phone screen, release first and the reason in plain words:
//   "S26 0.2.2 (4): pending, installs when it is back (not on big-chungus's adb)"
//   "iPad 0.2.2 (4): installed by deploy"
// A pending device whose host's catch-up is off does not promise an automatic install.
export function deviceLine(platform, block) {
  if (!block) return `${platform === 'android' ? 'S26' : 'iPad'}: no build yet`;
  const device = block.device;
  const head = `${device.name} ${releaseLabel(block.version, platform === 'android' ? block.code : block.build)}`;
  const why = device.reason ? ` (${device.reason})` : '';
  if (device.status === 'signer-mismatch') {
    const mismatch = device.signer_mismatch;
    return `${head}: signer-mismatch; installed ${mismatch.package} versionCode ${mismatch.installed_version_code}, signer SHA-256 ${mismatch.installed_sha256}; operator authorization required; removal deletes app data`;
  }
  if (device.status === 'installed') return `${head}: installed${device.by ? ` by ${device.by}` : ''}`;
  if (device.status === 'pending') return `${head}: pending${/catch-up off/.test(device.reason ?? '') ? '' : isBusyPending(device) ? ', installs when it is free' : ', installs when it is back'}${why}`;
  return `${head}: ${device.status}${why}`;
}

const style = `
:root { color-scheme: light dark; --bg: #f7f5f0; --fg: #1d1b16; --muted: #6b665c; --card: #ffffff; --line: #e3ded3; --accent: #2f6d3f; --accent-fg: #ffffff; --warn: #9a5b00; --bad: #a12a1f; }
@media (prefers-color-scheme: dark) { :root { --bg: #15140f; --fg: #ece8de; --muted: #a39d90; --card: #201e18; --line: #34312a; --accent: #6fbf7f; --accent-fg: #0f1a12; --warn: #e0a64a; --bad: #ef7d70; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
main { max-width: 640px; margin: 0 auto; padding: 20px 16px 48px; }
h1 { font-size: 1.5rem; margin: 0 0 4px; }
h2 { font-size: 1.1rem; margin: 28px 0 8px; }
p, li { margin: 4px 0; }
.muted { color: var(--muted); font-size: 0.9rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 16px; margin: 14px 0; }
.buttons { display: flex; flex-wrap: wrap; gap: 10px; margin: 12px 0 4px; }
.button { display: inline-block; padding: 12px 18px; border-radius: 999px; background: var(--accent); color: var(--accent-fg); text-decoration: none; font-weight: 600; }
.button.secondary { background: transparent; color: var(--accent); border: 1px solid var(--accent); }
.status-installed { color: var(--accent); }
.status-pending, .status-skipped { color: var(--warn); }
.status-failed, .status-signer-mismatch, .status-crashed { color: var(--bad); }
ul { padding-left: 20px; }
a { color: var(--accent); }
code { font-size: 0.85rem; overflow-wrap: anywhere; }
details { border-top: 1px solid var(--line); padding: 10px 0; }
summary { cursor: pointer; }
h3 { font-size: 1rem; margin-bottom: 6px; }
h4 { font-size: .9rem; margin-bottom: 4px; }
`;

function page(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${html(title)}</title>
<style>${style}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

// MOBI-17: a page is an anonymous object for some apps, so it links the device APK only when the policy publishes that
// device edition (`apkLinks`, from lib/access.mjs). For private device editions, the page links the tailnet-only install
// endpoint instead, which returns a fresh presigned URL on each tap. The S26 gets its APK from adb, Quickdrop, the
// catch-up, or the presigned link in the notification; the page never links a URL that answers 403.
function buttons(latest, { apkLinks = false, slug = '', installBase = null } = {}) {
  const parts = [];
  if (apkLinks && latest.android?.url) {
    parts.push(`<a class="button" href="${attr(latest.android.url)}">Install APK${latest.android.bytes ? ` (${megabytes(latest.android.bytes)})` : ''}</a>`);
  } else if (!apkLinks && latest.android?.url && slug && installBase) {
    // Private device edition: link the tailnet-only install endpoint, not the private APK URL.
    parts.push(`<a class="button" href="${attr(`${installBase}/install/${slug}/android`)}">Install APK${latest.android.bytes ? ` (${megabytes(latest.android.bytes)})` : ''}</a>`);
  }
  if (latest.ios?.install_url) parts.push(`<a class="button" href="${attr(latest.ios.install_url)}">Install on iPad</a>`);
  return parts.length > 0 ? `<div class="buttons">${parts.join('')}</div>` : '';
}

function migrationSection(latest) {
  const device = latest.android?.device;
  if (device?.status !== 'signer-mismatch') return '';
  const guidance = signerMigrationGuidance(latest.slug, device.signer_mismatch);
  return `<section class="card status-signer-mismatch"><h2>Android signer migration · operator only</h2><p>${html(guidance.warning)}</p><p>${html(guidance.context)}</p><p>After verifying the target and explicitly authorizing app-data loss, an operator on the hub Linux host can use this guarded sequence. The hub does not execute it.</p><pre><code>${html(guidance.command)}</code></pre></section>`;
}

function deviceItems(latest) {
  return ['android', 'ios'].filter(platform => latest[platform]).map(platform => {
    const block = latest[platform];
    const note = platform === 'ios' && block.key === null ? '; no over-the-air copy' : '';
    return `<li class="status-${html(block.device.status)}">${html(deviceLine(platform, block))}${note}</li>`;
  }).join('\n');
}

const short = sha => String(sha ?? '').slice(0, 7);

function noteSections(note, { current = false } = {}) {
  if (!note) return `<p class="muted">No author-written release notes were published for this ${current ? 'build' : 'older build'}.</p>`;
  const provenance = `<p class="muted">Source <code>${html(note.previous_commit ?? 'unknown')}..${html(note.commit)}</code>; ${html(notesRange(note))}</p>`;
  const missingCurrent = !note.entries.some(entry => entry.version === note.version) ? '<p>No author-written release notes were supplied for this build. Earlier authored entries in the published range follow.</p>' : '';
  if (note.status === 'missing') return `${provenance}<p>No author-written release notes were supplied for this build.</p>`;
  const sections = note.entries.map(entry => `<div><h3>${html(entry.version)} · ${entry.kind === 'app' ? 'App-visible' : 'Backend / maintenance'}</h3>${[['whats_new', "What's new"], ['try', 'What to try'], ['limitations', 'Known limitations']].map(([field, label]) => `<h4>${label}</h4>${entry[field].length ? `<ul>${entry[field].map(line => `<li>${html(line)}</li>`).join('')}</ul>` : '<p class="muted">None specified.</p>'}`).join('')}</div>`).join('');
  return `${provenance}${missingCurrent}${sections}<p class="muted">Explicitly authored entries in this range; unannotated changes may also exist.</p>`;
}

// The device states come from latest.json, which deliver and the catch-up both keep current; the page never carries
// a per-run list that a catch-up re-render would lose.
export function appPage({ latest, history = [], releaseNotes = {}, access = null, installBase = null }) {
  const apkLinks = access?.devicePublic === true;
  const runLink = latest.run?.url ? `<a href="${attr(latest.run.url)}">run ${html(latest.run.id)}</a>` : `run ${html(latest.run?.id ?? '-')}`;
  const sizes = [
    latest.android ? `APK ${megabytes(latest.android.bytes)}` : null,
    latest.ios?.bytes ? `IPA ${megabytes(latest.ios.bytes)}` : null,
  ].filter(Boolean).join(', ');
  const olderItems = history.filter(item => item.version !== latest.version && item.version !== latest.ios?.version && item.version !== latest.android?.version);
  const older = olderItems.length > 0
    ? `<h2>Build history</h2>\n${olderItems.map(item => `<details><summary>${html(item.version)} (${html(item.code)})${item.bytes ? ` · ${megabytes(item.bytes)}` : ''}</summary>${noteSections(releaseNotes[item.version])}${apkLinks ? `<a href="${attr(item.url)}">Download retained APK</a>` : ''}</details>`).join('\n')}`
    : '';
  const offeredVersions = [...new Set([latest.android?.version, latest.ios?.version].filter(version => version && version !== latest.version))];
  const offered = offeredVersions.map(version => `<section class="card"><h2>Release notes · ${html(version)}</h2>${noteSections(releaseNotes[version])}</section>`).join('\n');
  const body = `<h1>${html(latest.name)}</h1>
<p class="muted">Newest deploy ${html(latest.version)}, commit <code>${html(short(latest.commit))}</code>, ${runLink}${latest.hub_ref ? `, hub ${html(latest.hub_ref)}` : ''}</p>
<div class="card">
${buttons(latest, { apkLinks, slug: latest.slug, installBase })}
<ul>
${deviceItems(latest)}
</ul>
${latest.android && !apkLinks ? (installBase ? '<p class="muted">The Android build is private: it installs on the owner\'s phone through the deploy, and the Install APK button above links a tailnet-only endpoint that returns a fresh presigned URL on each tap.</p>' : '<p class="muted">The Android build is private: it installs on the owner\'s phone through the deploy, and a download link arrives in the deploy notification.</p>') : ''}
${sizes ? `<p class="muted">${html(sizes)}</p>` : ''}
</div>
${migrationSection(latest)}
<section class="card"><h2>Release notes · ${html(latest.version)}</h2>${noteSections(releaseNotes[latest.version], { current: true })}</section>
${offered}
${older}
<p class="muted">Updated ${html(latest.updated_at)}. Builds older than the newest five APKs, and every IPA but the newest, are removed.</p>`;
  return page(`${latest.name} builds`, body);
}

// `access` maps a slug to its lib/access.mjs entry; the root index is anonymous, so it carries a device APK URL or a
// page link only for an app that publishes them anonymously.
const openAccess = () => ({ devicePublic: true, pageOpen: true });
export function indexData(apps, { now = new Date(), access = openAccess, desktop = [] } = {}) {
  return {
    schema: 1,
    updated_at: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    desktop,
    apps: apps.map(latest => ({
      slug: latest.slug,
      name: latest.name,
      version: latest.version,
      page: access(latest.slug).pageOpen ? `${latest.slug}/index.html` : null,
      android: latest.android ? { version: latest.android.version, code: latest.android.code, ...(access(latest.slug).devicePublic ? { url: latest.android.url } : {}), bytes: latest.android.bytes, device: latest.android.device.status } : null,
      ios: latest.ios ? { version: latest.ios.version, build: latest.ios.build, install_url: latest.ios.install_url, device: latest.ios.device.status } : null,
    })),
  };
}

export function indexPage(apps, { access = openAccess, installBase = null, desktop = [] } = {}) {
  const cards = apps.length === 0 && desktop.length === 0
    ? '<p class="muted">No builds yet. The first real deploy of each app publishes here.</p>'
    : apps.map(latest => `<div class="card">
<h2>${access(latest.slug).pageOpen ? `<a href="${attr(`${latest.slug}/index.html`)}">${html(latest.name)}</a>` : html(latest.name)} ${html(latest.version)}</h2>
${buttons(latest, { apkLinks: access(latest.slug).devicePublic, slug: latest.slug, installBase })}
<ul>
${deviceItems(latest)}
</ul>
</div>`).join('\n');
  const macCards = desktop.map(item => `<div class="card"><h2>${html(item.name)} ${html(item.version)}</h2><div class="buttons"><a class="button" href="${attr(item.url)}">Download for Mac (${megabytes(item.bytes)})</a></div><p class="muted">${html([item.arch === 'arm64' ? 'Apple silicon' : item.arch === 'x86_64' ? 'Intel' : item.arch, item.min_macos ? `macOS ${item.min_macos} or later` : null].filter(Boolean).join(', '))}</p></div>`).join('\n');
  return page('Builds', `<h1>Builds</h1>\n<p class="muted">Available builds.</p>\n${cards}\n${macCards}`);
}

// MOBI-14: a public edition's page, builds/<slug>/editions/<edition>/index.html. It carries exactly one APK link (the
// current build, its version in the file name), so Obtainium's HTML source finds it and reads the version from it; the
// checksum file and latest.json sit beside it. It never lists the device edition or any other edition.
export function editionPage(pointer, { releaseNotes = null } = {}) {
  if (releaseNotes) validateNotes(releaseNotes, { current: pointer.version, commit: pointer.commit });
  // Reference the exact immutable object, never copy private app notes into an
  // anonymous edition page or mint a presigned grant. A reference is not access.
  const notes = releaseNotes
    ? `<p><a href="../../${attr(releaseNotes.version)}/release-notes.json">Canonical release notes · ${html(releaseNotes.version)}</a> — What&#39;s new, What to try, and Known limitations.</p><p class="muted">Bound to commit <code>${html(releaseNotes.commit)}</code>. Access requires the app's existing permissions; this public edition page does not grant access.</p>`
    : '<p class="muted">Canonical release notes were not published for this older build.</p>';
  const name = pointer.key.split('/').pop();
  const body = `<h1>${html(pointer.app)} · ${html(pointer.title)}</h1>
<p class="muted">Version <span class="version">${html(pointer.version)}</span> (${html(pointer.code)}), package <code>${html(pointer.package)}</code></p>
<div class="card">
<div class="buttons"><a class="button" href="${attr(pointer.url)}">Download ${html(name)}${pointer.bytes ? ` (${megabytes(pointer.bytes)})` : ''}</a></div>
<p>SHA-256 <code>${html(pointer.sha256)}</code> · <a href="${attr(pointer.sha256_url)}">checksum file</a></p>
<p class="muted">Signing certificate SHA-256 <code>${html(pointer.signer_sha256)}</code></p>
</div>
<section class="card"><h2>Release notes · ${html(pointer.version)}</h2>${notes}</section>
<p class="muted">Commit <code>${html(short(pointer.commit))}</code>. Updated ${html(pointer.updated_at)}. The current version as data: <a href="latest.json">latest.json</a>.</p>`;
  return page(`${pointer.app} ${pointer.title}`, body);
}
