// Android 13's check-in package block contains per-user first-install milliseconds;
// its human-readable package dump contains per-user CE inode and installed state.
// https://android.googlesource.com/platform/frameworks/base/+/android-13.0.0_r1/services/core/java/com/android/server/pm/Settings.java
export function qaInstallUsers(checkin, details, pkg, users) {
  const bad = () => { throw new Error('per-user installed package generation unavailable or ambiguous'); };
  const rows = new Map(); let inPackage = false, packages = 0;
  for (const line of String(checkin).split(/\r?\n/)) {
    const fields = line.trim().split(',');
    if (fields[0] === 'pkg') {
      if (fields[1] !== pkg || ++packages !== 1) bad();
      inPackage = true;
    } else if (fields[0] === 'dis' || fields[0] === 'dis-usr') { inPackage = false; }
    else if (fields[0] === 'pkg-usr') {
      if (!inPackage || fields.length !== 7 || fields[6] !== '' || !/^(0|[1-9]\d*)$/.test(fields[1]) || rows.has(fields[1])) bad();
      if (!/^[Ii][Bb](?:SU|su)[Ss][lL](?:IA|ia)(?:VPI|vpi)(?:Q|q)?(?:HA|ha)$/.test(fields[2]) || !/^\d+$/.test(fields[3]) || !fields[4] || !/^\d+$/.test(fields[5])) bad();
      rows.set(fields[1], { installed: fields[2][0] === 'I' && fields[2][1] === 'b', time: fields[5] });
    } else if (fields[0] && !fields[0].startsWith('pkg-')) inPackage = false;
  }
  if (packages !== 1) bad();
  let section = false, seenPackage = 0;
  const inodes = new Map();
  for (const line of String(details).split(/\r?\n/)) {
    const header = /^\s*Package \[([^\]]+)\] \([^)]+\):\s*$/.exec(line);
    if (header) { if (header[1] !== pkg || ++seenPackage !== 1) bad(); section = true; continue; }
    if (/^\s*Hidden system packages:\s*$/.test(line)) { section = false; continue; }
    const row = /^\s*User (\d+):\s+(.*)$/.exec(line);
    if (row) {
      if (!section || inodes.has(row[1])) bad();
      const ino = /(?:^|\s)ceDataInode=(\d+)(?=\s|$)/.exec(row[2]);
      const installed = /(?:^|\s)installed=(true|false)(?=\s|$)/.exec(row[2]);
      if (!ino || !installed) bad();
      inodes.set(row[1], { value: ino[1], installed: installed[1] === 'true' });
    }
  }
  if (seenPackage !== 1) bad();
  return users.map(user => {
    const row = rows.get(String(user)), data = inodes.get(String(user));
    if (!row?.installed || !/^[1-9]\d*$/.test(row.time) || !data?.installed) bad();
    return { user, firstInstallTime: row.time, ceDataInode: data.value };
  });
}
