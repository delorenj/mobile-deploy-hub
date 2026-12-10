import test from 'node:test';
import assert from 'node:assert/strict';
import { qaInstallUsers } from './qa-install-generation.mjs';

const pkg = 'io.example.app';
const checkin = `vers,1\npkg,${pkg},10123,4,1700000000000,?,0\npkg-splt,base,0\npkg-usr,0,IbsuSliavpiha,0,?,1700000000000,\npkg-usr,10,IbsusLiavpiha,0,?,1700000000001,\n`;
const details = `Packages:\n  Package [${pkg}] (abcd):\n    User 0: ceDataInode=0 installed=true hidden=false\n      firstInstallTime=2023-11-14 22:13:20\n    User 10: ceDataInode=123 installed=true hidden=false\n`;

test('AOSP checkin and per-user inode join to the exact package', () => {
  assert.deepEqual(qaInstallUsers(checkin, details, pkg, [0, 10]), [
    { user: 0, firstInstallTime: '1700000000000', ceDataInode: '0' },
    { user: 10, firstInstallTime: '1700000000001', ceDataInode: '123' },
  ]);
});

test('unsupported, malformed, uninstalled, duplicated and wrong-package rows fail closed', () => {
  for (const bad of [
    '', checkin.replace('1700000000000,\n', '0,\n'), checkin.replace('1700000000001,', 'invalid,'),
    checkin.replace('pkg-usr,10,I', 'pkg-usr,10,i'), checkin.replace('pkg-usr,10,Ib', 'pkg-usr,10,IB'),
    checkin.replace('pkg-usr,10,', 'pkg-usr,11,'), checkin + 'pkg-usr,0,IbsuSliavpiha,0,?,1700000000000,\n',
    checkin.replace(`pkg,${pkg},`, 'pkg,io.other.app,'),
    checkin + `pkg,${pkg},10123,4,1700000000000,?,0\n`, `dis,${pkg},10123,4,0,?,0\ndis-usr,0,IbsuSliavpiha,0,?,1700000000000,\n`,
    `pkg-usr,0,IbsuSliavpiha,0,?,1700000000000,\n${checkin}`,
  ]) assert.throws(() => qaInstallUsers(bad, details, pkg, [0, 10]), /unavailable or ambiguous/);
  for (const bad of [details.replace('ceDataInode=123', 'ceDataInode=?'), details.replace('installed=true', 'installed=false'), details.replace(`Package [${pkg}]`, 'Package [io.other.app]'), details + '    User 0: ceDataInode=0 installed=true\n']) assert.throws(() => qaInstallUsers(checkin, bad, pkg, [0, 10]), /unavailable or ambiguous/);
});
