// Mac pointers are separate from mobile lanes; reject malformed or foreign links before rendering public HTML.
export function validateMacPointer(policy, slug, value) {
  const app = Object.hasOwn(policy.desktop ?? {}, slug) ? policy.desktop[slug] : null;
  if (!app || !value || typeof value !== 'object' || value.slug !== slug || typeof value.name !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.version ?? '') || !Number.isSafeInteger(value.build) || value.build < 1 || !Number.isSafeInteger(value.bytes) || value.bytes < 1 || !/^[a-f0-9]{64}$/.test(value.sha256 ?? '') || !/^[a-f0-9]{40,64}$/.test(value.commit ?? '')) throw new Error('invalid Mac pointer');
  if (value.min_macos !== null && !/^\d+(?:\.\d+){1,2}$/.test(value.min_macos ?? '')) throw new Error('invalid minimum macOS');
  if (![null, 'arm64', 'x86_64', 'universal'].includes(value.arch)) throw new Error('invalid architecture');
  const key = `${slug}/mac/${value.version}/${slug}-${value.version}-${value.build}.dmg`;
  if (value.url !== `${policy.delivery.s3.public.replace(/\/$/, '')}/${key}` || !Number.isFinite(Date.parse(value.updated_at))) throw new Error('invalid Mac pointer URL or timestamp');
  return { ...value, name: app.name };
}
export async function readMacPointers(policy, read) {
  const out = [];
  for (const slug of Object.keys(policy.desktop ?? {}).sort()) {
    try {
      const text = await read(`${slug}/mac/latest.json`);
      if (text) out.push(validateMacPointer(policy, slug, JSON.parse(text)));
    } catch (error) { console.log(`::warning::${slug}/mac/latest.json is left off the index (${error.message.split('\n')[0]})`); }
  }
  return out;
}
