#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const patchPath = path.join(root, 'patches', 'image-size@1.2.1.patch');
const lockfile = fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
const patch = fs.readFileSync(patchPath, 'utf8');

assert.match(lockfile, /image-size@1\.2\.1:\n\s+hash: [a-f0-9]{64}\n\s+path: patches\/image-size@1\.2\.1\.patch/);
assert.match(patch, /Invalid ICNS image entry length/);
assert.match(patch, /Invalid JXL partial stream box length/);

const store = path.join(root, 'node_modules', '.pnpm');
const packageDir = fs.readdirSync(store)
    .find((entry) => entry.startsWith('image-size@1.2.1_patch_hash='));
assert.ok(packageDir, 'patched image-size package is not installed');
const imageSizeRoot = path.join(store, packageDir, 'node_modules', 'image-size');
const { ICNS } = require(path.join(imageSizeRoot, 'dist', 'types', 'icns.js'));
const { findBox } = require(path.join(imageSizeRoot, 'dist', 'types', 'utils.js'));

const invalidIcns = Buffer.alloc(16);
invalidIcns.write('icns');
invalidIcns.writeUInt32BE(16, 4);
invalidIcns.write('ic07', 8);
invalidIcns.writeUInt32BE(0, 12);
assert.throws(() => ICNS.calculate(invalidIcns), /Invalid ICNS image entry length/);

const zeroLengthBox = Buffer.alloc(8);
zeroLengthBox.write('free', 4);
assert.equal(findBox(zeroLengthBox, 'meta', 0), undefined);

console.log(JSON.stringify({ package: 'image-size@1.2.1', patched: true, vectors: ['icns-zero-length-entry', 'iso-zero-length-box'] }));
