import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLrfFile, makeJpeg } from './mp4-covr-fixture.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const match = html.match(/\/\/ ===== dji covr extractor =====\n([\s\S]*?)\/\/ ===== end dji covr extractor =====/);
assert.ok(match, 'extractor markers missing from index.html');
const extractDjiCovrJpeg = new Function(match[1] + '\nreturn extractDjiCovrJpeg;')();

function asBytes(jpeg) {
  return Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
}

const jpeg = makeJpeg(960, 540);
const file = buildLrfFile({ jpeg, mdatBytes: 1500000 });
assert.ok(file.length > 1258291, 'fixture should be larger than the 1.2 MB tail window');

const fromFull = extractDjiCovrJpeg(file);
assert.ok(fromFull, 'expected covr JPEG in a full file with moov at the end');
assert.equal(fromFull[0], 0xff);
assert.equal(fromFull[1], 0xd8);
assert.equal(fromFull[fromFull.length - 2], 0xff);
assert.equal(fromFull[fromFull.length - 1], 0xd9);
assert.deepEqual(asBytes(fromFull), jpeg);

const tail = file.subarray(Math.max(0, file.length - 1258291));
assert.ok(tail.length < file.length, 'tail slice should omit the start of the file');
const fromTail = extractDjiCovrJpeg(tail);
assert.ok(fromTail, 'expected covr JPEG in the last 1.2 MB, matching a Range tail fetch');
assert.deepEqual(asBytes(fromTail), jpeg);

const noCover = extractDjiCovrJpeg(file.subarray(0, 64));
assert.equal(noCover, null);

const padded = buildLrfFile({ jpeg, mdatBytes: 200000, padAfterCovr: 1400000 });
const shortTail = padded.subarray(Math.max(0, padded.length - 1258291));
assert.equal(extractDjiCovrJpeg(shortTail), null, 'covr should sit outside a 1.2 MB tail when moov is padded');
const retryTail = padded.subarray(Math.max(0, padded.length - 3670016));
const fromRetry = extractDjiCovrJpeg(retryTail);
assert.ok(fromRetry, 'retry window of 3.5 MB should recover covr');
assert.deepEqual(asBytes(fromRetry), jpeg);

console.log('dji covr extractor tests passed');
