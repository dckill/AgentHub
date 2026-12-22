#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const lockfile = fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
assert.match(lockfile, /image-size@2\.0\.3:/);
const imageSizeRoot = path.join(root, 'node_modules/.pnpm/image-size@2.0.3/node_modules/image-size');
const { ICNS } = require(path.join(imageSizeRoot, 'dist', 'cjs', 'types', 'icns.js'));
const { findBox } = require(path.join(imageSizeRoot, 'dist', 'cjs', 'types', 'utils.js'));

const invalidIcns = Buffer.alloc(16);
invalidIcns.write('icns');
invalidIcns.writeUInt32BE(16, 4);
invalidIcns.write('ic07', 8);
invalidIcns.writeUInt32BE(0, 12);
assert.throws(() => ICNS.calculate(invalidIcns), /Invalid ICNS/);

const zeroLengthBox = Buffer.alloc(8);
zeroLengthBox.write('free', 4);
assert.equal(findBox(zeroLengthBox, 'meta', 0), undefined);

console.log(JSON.stringify({ package: 'image-size@2.0.3', upstreamFix: true, vectors: ['icns-zero-length-entry', 'iso-zero-length-box'] }));
