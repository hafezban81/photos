import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

export function box(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.concat(payload);
  return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'ascii'), body]);
}

export function makeJpeg(width = 960, height = 540, color = '0xcc4422') {
  const dir = mkdtempSync(join(tmpdir(), 'dji-jpeg-'));
  const out = join(dir, 'cover.jpg');
  const r = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}`, '-frames:v', '1', '-q:v', '4', '-update', '1', out], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('ffmpeg jpeg failed: ' + (r.stderr || r.stdout));
  const jpeg = readFileSync(out);
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('ffmpeg did not write a JPEG');
  return jpeg;
}

function metaBox(children) {
  return box('meta', Buffer.concat([Buffer.alloc(4), children]));
}

function hdlrBox() {
  const payload = Buffer.concat([
    Buffer.alloc(4),
    Buffer.alloc(4),
    Buffer.from('mdir', 'ascii'),
    Buffer.alloc(12),
    Buffer.from('appl\0', 'ascii'),
  ]);
  return box('hdlr', payload);
}

function covrDataBox(jpeg) {
  return box('data', Buffer.concat([u32(13), u32(0), jpeg]));
}

export function buildLrfFile({ jpeg, mdatBytes = 1500000, padAfterCovr = 0 } = {}) {
  const cover = jpeg || makeJpeg();
  const ftyp = box('ftyp', Buffer.concat([Buffer.from('isom', 'ascii'), u32(0x200), Buffer.from('isomiso2mp41', 'ascii')]));
  const mdat = box('mdat', Buffer.alloc(mdatBytes, 0x11));
  const covr = box('covr', covrDataBox(cover));
  const ilstKids = [covr];
  if (padAfterCovr > 0) ilstKids.push(box('free', Buffer.alloc(padAfterCovr, 0)));
  const ilst = box('ilst', Buffer.concat(ilstKids));
  const meta = metaBox(Buffer.concat([hdlrBox(), ilst]));
  const udta = box('udta', meta);
  const mvhd = box('mvhd', Buffer.alloc(100, 0));
  const moov = box('moov', Buffer.concat([mvhd, udta]));
  return Buffer.concat([ftyp, mdat, moov]);
}

export function writeLrf(path, opts) {
  const buf = buildLrfFile(opts);
  writeFileSync(path, buf);
  return buf;
}
