import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLrfFile, makeJpeg } from './mp4-covr-fixture.mjs';

async function loadChromium() {
  try { return (await import('playwright')).chromium; } catch (e) {}
  return (await import('/tmp/pw/node_modules/playwright/index.mjs')).chromium;
}
const chromium = await loadChromium();

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'));
const icon = readFileSync(join(root, 'apple-touch-icon.png'));
const jpeg = makeJpeg(960, 540);
const photo = makeJpeg(320, 240, '0x2266aa');
const lrf = buildLrfFile({ jpeg, mdatBytes: 1500000 });
const mp4 = Buffer.concat([Buffer.from('not-a-real-mp4'), Buffer.alloc(2048, 7)]);

const VIDEO_KEY = 'DCIM/100MEDIA/DJI_20261224120000_0001_D.MP4';
const LRF_KEY = 'DCIM/100MEDIA/DJI_20261224120000_0001_D.LRF';
const PHOTO_KEY = 'DCIM/100MEDIA/DJI_20261224120000_0002_D.JPG';
const THUMB_KEY = '_thumbs/_dji/' + VIDEO_KEY + '.jpg';
const VIDEO_SIZE = mp4.length;
const LRF_SIZE = lrf.length;
const TAIL = 1258291;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS, HEAD',
  'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Length',
  'Accept-Ranges': 'bytes',
};

function json(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { ...cors, 'Content-Type': 'application/json', 'Content-Length': body.length });
  res.end(body);
}

function parseRange(header, size) {
  if (!header) return null;
  const m = String(header).match(/^bytes=(\d*)-(\d*)$/);
  if (!m) return null;
  let start = m[1] === '' ? null : Number(m[1]);
  let end = m[2] === '' ? null : Number(m[2]);
  if (start == null && end != null) {
    start = Math.max(0, size - end);
    end = size - 1;
  } else {
    if (start == null) start = 0;
    if (end == null || end >= size) end = size - 1;
  }
  if (start > end || start >= size) return null;
  return { start, end };
}

function sendBytes(req, res, buf, type) {
  const range = parseRange(req.headers.range, buf.length);
  if (req.headers.range && !range) {
    res.writeHead(416, { ...cors, 'Content-Range': `bytes */${buf.length}` });
    res.end();
    return { ranged: true, start: null, end: null, bytes: 0 };
  }
  if (range) {
    const slice = buf.subarray(range.start, range.end + 1);
    res.writeHead(206, {
      ...cors,
      'Content-Type': type,
      'Content-Length': slice.length,
      'Content-Range': `bytes ${range.start}-${range.end}/${buf.length}`,
    });
    res.end(req.method === 'HEAD' ? undefined : slice);
    return { ranged: true, start: range.start, end: range.end, bytes: slice.length };
  }
  res.writeHead(200, { ...cors, 'Content-Type': type, 'Content-Length': buf.length });
  res.end(req.method === 'HEAD' ? undefined : buf);
  return { ranged: false, start: 0, end: buf.length - 1, bytes: buf.length };
}

function startMock() {
  const state = {
    thumbs: new Map(),
    log: [],
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url.pathname === '/apple-touch-icon.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(icon);
      return;
    }
    if (url.pathname === '/login' && req.method === 'POST') {
      json(res, 200, { token: 'test-token' });
      return;
    }
    if (url.pathname === '/list' && req.method === 'GET') {
      if (url.searchParams.get('bucket') === 'dji') {
        json(res, 200, {
          items: [
            { k: VIDEO_KEY, s: VIDEO_SIZE, m: '2026-12-24T12:00:00.000Z' },
            { k: LRF_KEY, s: LRF_SIZE, m: '2026-12-24T12:00:00.000Z' },
            { k: PHOTO_KEY, s: photo.length, m: '2026-12-24T12:00:01.000Z' },
          ],
        });
        return;
      }
      json(res, 200, { items: [] });
      return;
    }
    if (url.pathname === '/sign' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const items = (body.items || []).map((it) => {
        const key = String(it.key || '');
        const method = it.method || 'GET';
        const bucket = body.bucket === 'dji' ? 'dji' : 'main';
        return { key, url: `http://127.0.0.1:${server.address().port}/obj/${bucket}/${encodeURIComponent(method)}/${encodeURIComponent(key)}` };
      });
      json(res, 200, { items });
      return;
    }
    const obj = url.pathname.match(/^\/obj\/(main|dji)\/([^/]+)\/(.+)$/);
    if (obj) {
      const bucket = obj[1];
      const method = decodeURIComponent(obj[2]);
      const key = decodeURIComponent(obj[3]);
      state.log.push({ bucket, method: req.method, key, range: req.headers.range || '', signMethod: method });
      if (req.method === 'PUT') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);
        if (bucket !== 'main' || !key.startsWith('_thumbs/')) {
          res.writeHead(403, cors);
          res.end('read only');
          return;
        }
        state.thumbs.set(key, body);
        res.writeHead(200, cors);
        res.end();
        return;
      }
      if (key === '_index/index.json') {
        sendBytes(req, res, Buffer.from(JSON.stringify({ v: 1, items: {} })), 'application/json');
        return;
      }
      if (key === '_index/state.json') {
        sendBytes(req, res, Buffer.from(JSON.stringify({ trash: {}, fav: {}, albums: {} })), 'application/json');
        return;
      }
      if (bucket === 'dji' && key === LRF_KEY) {
        sendBytes(req, res, lrf, 'video/mp4');
        return;
      }
      if (bucket === 'dji' && key === VIDEO_KEY) {
        sendBytes(req, res, mp4, 'video/mp4');
        return;
      }
      if (bucket === 'dji' && key === PHOTO_KEY) {
        sendBytes(req, res, photo, 'image/jpeg');
        return;
      }
      if (bucket === 'main' && state.thumbs.has(key)) {
        sendBytes(req, res, state.thumbs.get(key), 'image/jpeg');
        return;
      }
      res.writeHead(404, cors);
      res.end('missing');
      return;
    }
    res.writeHead(404, cors);
    res.end('no');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state }));
  });
}

async function waitForThumb(page) {
  await page.waitForFunction(() => {
    const img = document.querySelector('.tile img[data-video="1"]');
    return !!(img && img.src && img.src.startsWith('blob:') && img.naturalWidth > 0);
  }, null, { timeout: 20000 });
}

async function idbThumb(page, key) {
  return page.evaluate(async (cacheKey) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('dji-thumbs', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const blob = await new Promise((resolve, reject) => {
      const tx = db.transaction('dji_thumbs', 'readonly');
      const req = tx.objectStore('dji_thumbs').get(cacheKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    if (!blob) return null;
    return { size: blob.size, type: blob.type };
  }, key);
}

function lrfGets(log) {
  return log.filter((e) => e.bucket === 'dji' && e.key === LRF_KEY && e.method === 'GET');
}

const { server, state } = await startMock();
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });

try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript((api) => {
    Object.defineProperty(window, '__API_OVERRIDE', { value: api });
  }, origin);
  await page.route('https://photos-api.snaplog.online/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const target = origin + url.pathname + url.search;
    const headers = { ...req.headers() };
    delete headers['host'];
    const res = await fetch(target, { method: req.method(), headers, body: req.method() === 'GET' || req.method() === 'HEAD' ? undefined : req.postDataBuffer() });
    const buf = Buffer.from(await res.arrayBuffer());
    const outHeaders = {};
    res.headers.forEach((v, k) => { outHeaders[k] = v; });
    await route.fulfill({ status: res.status, headers: outHeaders, body: buf });
  });
  await page.addInitScript(() => { localStorage.setItem('photos_token', 'test-token'); });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await waitForThumb(page);

  const gridVideos = await page.locator('.grid video').count();
  assert.equal(gridVideos, 0, 'DJI grid must not mount video elements');
  const imgCount = await page.locator('.tile img[data-video="1"]').count();
  assert.equal(imgCount, 1);

  const firstLrf = lrfGets(state.log);
  assert.ok(firstLrf.length >= 1, 'first load should Range-fetch the LRF tail');
  for (const req of firstLrf) {
    assert.ok(req.range, 'LRF thumbnail fetch must use Range, got full GET');
    const m = req.range.match(/^bytes=(\d+)-(\d+)$/);
    assert.ok(m, 'unexpected Range header ' + req.range);
    const start = Number(m[1]);
    const end = Number(m[2]);
    assert.equal(end, LRF_SIZE - 1);
    assert.equal(start, Math.max(0, LRF_SIZE - TAIL));
    assert.ok(end - start + 1 <= TAIL, 'tail fetch should stay within ~1.2 MB');
  }
  const fullMp4 = state.log.filter((e) => e.bucket === 'dji' && e.key === VIDEO_KEY);
  assert.equal(fullMp4.length, 0, 'grid must never preload the full MP4');

  const cached = await idbThumb(page, VIDEO_KEY + '|' + VIDEO_SIZE);
  assert.ok(cached && cached.size > 0, 'thumbnail should be stored in IndexedDB');
  assert.ok(cached.size < 80000, 'stored thumbnail should be the downscaled JPEG, got ' + cached.size);

  const deadline = Date.now() + 8000;
  while (!state.thumbs.has(THUMB_KEY) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.ok(state.thumbs.has(THUMB_KEY), 'small JPEG should be uploaded to ' + THUMB_KEY);
  const uploaded = state.thumbs.get(THUMB_KEY);
  assert.equal(uploaded[0], 0xff);
  assert.equal(uploaded[1], 0xd8);
  assert.ok(uploaded.length < 80000, 'uploaded thumbnail should stay small');

  await page.locator('.tile[data-k="' + VIDEO_KEY + '"]').click();
  await page.waitForSelector('#lb:not([hidden])', { timeout: 8000 });
  await page.waitForFunction(() => {
    const info = document.querySelector('#info');
    return !!(info && /preview|full quality/.test(info.textContent || ''));
  }, null, { timeout: 8000 });
  assert.equal(await page.locator('#lb').evaluate((el) => el.hidden), false);
  assert.equal(await page.locator('#lbQual').isVisible(), true);
  assert.equal(await page.locator('#lbDl').isVisible(), true);
  await page.locator('#lbClose').click();

  const lrfAfterFirst = lrfGets(state.log).length;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForThumb(page);
  const lrfAfterReload = lrfGets(state.log).length;
  assert.equal(lrfAfterReload, lrfAfterFirst, 'reload must render from IndexedDB with zero new LRF requests');
  await context.close();

  const fresh = await browser.newContext();
  const page2 = await fresh.newPage();
  await page2.route('https://photos-api.snaplog.online/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const target = origin + url.pathname + url.search;
    const headers = { ...req.headers() };
    delete headers['host'];
    const res = await fetch(target, { method: req.method(), headers, body: req.method() === 'GET' || req.method() === 'HEAD' ? undefined : req.postDataBuffer() });
    const buf = Buffer.from(await res.arrayBuffer());
    const outHeaders = {};
    res.headers.forEach((v, k) => { outHeaders[k] = v; });
    await route.fulfill({ status: res.status, headers: outHeaders, body: buf });
  });
  await page2.addInitScript(() => { localStorage.setItem('photos_token', 'test-token'); });
  const lrfBeforeFresh = lrfGets(state.log).length;
  await page2.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await waitForThumb(page2);
  const lrfAfterFresh = lrfGets(state.log).length;
  assert.equal(lrfAfterFresh, lrfBeforeFresh, 'fresh browser context should load from _thumbs/_dji with zero LRF requests');
  const thumbGets = state.log.filter((e) => e.bucket === 'main' && e.key === THUMB_KEY && e.method === 'GET');
  assert.ok(thumbGets.length >= 1, 'fresh context should GET the shared thumbnail');
  await fresh.close();

  console.log('dji thumbnail browser tests passed');
} finally {
  await browser.close();
  server.close();
}
