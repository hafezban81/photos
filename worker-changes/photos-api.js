// photos-api: Cloudflare Worker for photos.snaplog.online
// Keeps the Backblaze B2 key on the server. The website logs in with one password,
// then asks this Worker for short-lived signed links that go straight to B2.
//
// Software backups live under the Software/ prefix. They are listed, uploaded, and
// deleted only through the /software routes. The photo list and photo delete skip
// that prefix, so installers never show up as photos, in Trash, or in cleanup.
// Large software files are uploaded in parts straight from the browser to B2.
// The file bytes do not pass through this Worker (a Worker body is limited to about 100 MB).
//
// Variables to set in Cloudflare (Settings -> Variables and secrets):
//   B2_KEY_ID        (secret)  Backblaze keyID
//   B2_APP_KEY       (secret)  Backblaze applicationKey
//   B2_BUCKET        snaplog-photos
//   B2_ENDPOINT      s3.ca-east-006.backblazeb2.com
//   B2_REGION        ca-east-006
//   SITE_PASSWORD    (secret)  the one password for the website
//   TOKEN_SECRET     (secret)  any long random text
//   ALLOWED_ORIGINS  https://photos.snaplog.online   (comma separated)

const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sha256Hex = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

async function hmacRaw(key, msg) {
  const k = await crypto.subtle.importKey(
    'raw',
    typeof key === 'string' ? enc.encode(key) : key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return crypto.subtle.sign('HMAC', k, enc.encode(msg));
}

const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encPath = (key) => key.split('/').map(rfc3986).join('/');

const signingKeyCache = new Map();
async function getSigningKey(secret, date, region) {
  const id = date + '|' + region + '|' + secret;
  if (signingKeyCache.has(id)) return signingKeyCache.get(id);
  const kDate = await hmacRaw('AWS4' + secret, date);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, 's3');
  const kSigning = await hmacRaw(kService, 'aws4_request');
  if (signingKeyCache.size > 8) signingKeyCache.clear();
  signingKeyCache.set(id, kSigning);
  return kSigning;
}

// AWS Signature V4, query-string (presigned) form.
export async function presignUrl({ host, path, method = 'GET', query = {}, keyId, secret, region, expires = 3600, now = new Date() }) {
  const amz = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amz.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const q = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${keyId}/${scope}`,
    'X-Amz-Date': amz,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };
  const cq = Object.keys(q)
    .map((k) => [rfc3986(k), rfc3986(q[k])])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonical = [method, path, cq, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const sts = ['AWS4-HMAC-SHA256', amz, scope, await sha256Hex(canonical)].join('\n');
  const signature = hex(await hmacRaw(await getSigningKey(secret, date, region), sts));
  return `https://${host}${path}?${cq}&X-Amz-Signature=${signature}`;
}

// AWS Signature V4 header form, used when this Worker calls B2 itself
// (start, finish, and cancel of a large upload). The browser never sees the key.
export async function signedRequest({ host, path, method, query = {}, keyId, secret, region, body = null, contentType, now = new Date() }) {
  const amz = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amz.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const payload = body == null ? '' : String(body);
  const payloadHash = await sha256Hex(payload);
  const headers = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amz,
  };
  if (contentType) headers['content-type'] = contentType;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((k) => k + ':' + headers[k] + '\n').join('');
  const signedHeaders = names.join(';');
  const cq = Object.keys(query)
    .map((k) => [rfc3986(k), rfc3986(String(query[k]))])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => k + '=' + v)
    .join('&');
  const canonical = [method, path, cq, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const sts = ['AWS4-HMAC-SHA256', amz, scope, await sha256Hex(canonical)].join('\n');
  const signature = hex(await hmacRaw(await getSigningKey(secret, date, region), sts));
  const reqHeaders = {
    Authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amz,
  };
  if (contentType) reqHeaders['Content-Type'] = contentType;
  return {
    url: `https://${host}${path}${cq ? '?' + cq : ''}`,
    method,
    headers: reqHeaders,
    body: body == null ? undefined : payload,
    signature,
  };
}

function b2Url(env, key, method, extra = {}, expires = 3600) {
  return presignUrl({
    host: env.B2_ENDPOINT,
    path: `/${env.B2_BUCKET}/${encPath(key)}`,
    method,
    query: extra,
    keyId: env.B2_KEY_ID,
    secret: env.B2_APP_KEY,
    region: env.B2_REGION,
    expires,
  });
}

async function b2SignedRequest(env, opts) {
  const signed = await signedRequest({
    host: env.B2_ENDPOINT,
    path: `/${env.B2_BUCKET}/${encPath(opts.key)}`,
    method: opts.method,
    query: opts.query || {},
    keyId: env.B2_KEY_ID,
    secret: env.B2_APP_KEY,
    region: env.B2_REGION,
    body: opts.body == null ? null : opts.body,
    contentType: opts.contentType,
  });
  return fetch(signed.url, { method: signed.method, headers: signed.headers, body: signed.body });
}

function timingSafeEq(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function makeToken(env, days = 30) {
  const p = String(Date.now() + days * 864e5);
  return p + '.' + hex(await hmacRaw(env.TOKEN_SECRET, p));
}
async function checkToken(env, t) {
  if (!t) return false;
  const [p, sig] = t.split('.');
  if (!p || !sig || Number(p) < Date.now()) return false;
  return timingSafeEq(sig, hex(await hmacRaw(env.TOKEN_SECRET, p)));
}

const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
export function parseList(xml) {
  const get = (blk, t) => {
    const r = blk.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`));
    return r ? unesc(r[1]) : '';
  };
  const items = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((m) => ({
    k: get(m[1], 'Key'),
    s: Number(get(m[1], 'Size')),
    m: get(m[1], 'LastModified'),
  }));
  const nx = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
  return { items, next: nx ? unesc(nx[1]) : null };
}

export function parseVersions(xml) {
  const get = (blk, t) => {
    const r = blk.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`));
    return r ? unesc(r[1]) : '';
  };
  const versions = [];
  for (const tag of ['Version', 'DeleteMarker']) {
    for (const m of xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))) {
      const k = get(m[1], 'Key');
      const vid = get(m[1], 'VersionId');
      if (k && vid) versions.push({ k, vid });
    }
  }
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
  return { versions, truncated, nextKey: get(xml, 'NextKeyMarker') || null, nextVid: get(xml, 'NextVersionIdMarker') || null };
}

export function parseParts(xml) {
  const get = (blk, t) => {
    const r = blk.match(new RegExp('<' + t + '>([\\s\\S]*?)</' + t + '>'));
    return r ? unesc(r[1]) : '';
  };
  const parts = [];
  for (const m of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
    const partNumber = Number(get(m[1], 'PartNumber'));
    const etag = get(m[1], 'ETag');
    if (partNumber && etag) parts.push({ partNumber, etag });
  }
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
  const next = Number(get(xml, 'NextPartNumberMarker')) || 0;
  return { parts, truncated, next };
}

// Permanently delete every B2 version (and any delete marker) of one key.
async function deleteAllVersions(env, key) {
  const ids = [];
  let keyMarker, versionIdMarker;
  for (;;) {
    const query = { versions: '', 'max-keys': '1000', prefix: key };
    if (keyMarker) query['key-marker'] = keyMarker;
    if (versionIdMarker) query['version-id-marker'] = versionIdMarker;
    const listUrl = await presignUrl({
      host: env.B2_ENDPOINT,
      path: `/${env.B2_BUCKET}`,
      method: 'GET',
      query,
      keyId: env.B2_KEY_ID,
      secret: env.B2_APP_KEY,
      region: env.B2_REGION,
      expires: 300,
    });
    const r = await fetch(listUrl);
    const xml = await r.text();
    if (!r.ok) throw new Error('b2 list versions failed (' + r.status + ')');
    const parsed = parseVersions(xml);
    for (const v of parsed.versions) if (v.k === key) ids.push(v.vid);
    if (!parsed.truncated) break;
    keyMarker = parsed.nextKey;
    versionIdMarker = parsed.nextVid;
    if (!keyMarker) break;
  }
  let n = 0;
  for (const vid of ids) {
    const url = await b2Url(env, key, 'DELETE', { versionId: vid }, 300);
    const r = await fetch(url, { method: 'DELETE' });
    if (!r.ok && r.status !== 404) throw new Error('b2 delete failed (' + r.status + ')');
    n++;
  }
  return n;
}

const WRITE_PREFIXES = ['_thumbs/', '_index/', 'uploads/'];
const MAX_SIGN = 60;
const MAX_DELETE = 500;
const SOFT_PREFIX = 'Software/';
// 100 MB pieces. Each piece is below the size where a single browser PUT gets unreliable,
// and well above Backblaze's 5 MB minimum for every piece except the last.
const SOFT_PART = 100 * 1024 * 1024;
const SOFT_MAX = 5 * 1024 * 1024 * 1024 * 1024;

function softFail(message, status) {
  const e = new Error(message);
  e.status = status || 400;
  return e;
}
function isSoftwareKey(key) {
  if (typeof key !== 'string' || !key.startsWith(SOFT_PREFIX)) return false;
  const rest = key.slice(SOFT_PREFIX.length);
  return !!rest && !rest.includes('/') && !rest.includes('\\') && !rest.includes('..');
}
function safeSoftwareName(name) {
  const base = String(name || 'file').split(/[/\\]/).pop();
  let clean = base.replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/g, '').trim();
  if (!clean || clean === '.' || clean === '..') clean = 'file';
  if (clean.length > 180) {
    const dot = clean.lastIndexOf('.');
    if (dot > 0 && clean.length - dot <= 12) clean = clean.slice(0, 168) + clean.slice(dot);
    else clean = clean.slice(0, 180);
  }
  return clean;
}
function safeType(t) {
  const s = String(t || '');
  return /^[\w.+-]+\/[\w.+-]+$/.test(s) ? s : 'application/octet-stream';
}
function cleanUploadId(id) {
  const s = String(id || '');
  if (!s || s.length > 2000 || /[\r\n]/.test(s)) return '';
  return s;
}
const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function normEtag(e) {
  const s = String(e || '').trim();
  if (!s) return '';
  if (s.startsWith('"')) return s;
  return '"' + s + '"';
}

async function freeSoftwareKey(env, filename) {
  const dot = filename.lastIndexOf('.');
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const ext = dot > 0 ? filename.slice(dot) : '';
  for (let n = 0; n < 50; n++) {
    const candidate = n === 0 ? filename : stem + '-' + (n + 1) + ext;
    const key = SOFT_PREFIX + candidate;
    if (!isSoftwareKey(key)) throw softFail('bad file name', 400);
    const url = await b2Url(env, key, 'HEAD', {}, 120);
    const r = await fetch(url, { method: 'HEAD' });
    if (r.status === 404) return key;
    if (r.status !== 200 && r.status !== 204) throw softFail('Could not check the file name (' + r.status + ')', 502);
  }
  throw softFail('A file with this name already exists', 409);
}

async function startSoftwareUpload(env, body) {
  const name = safeSoftwareName(body && body.name);
  const size = Number(body && body.size);
  if (!Number.isFinite(size) || size < 0 || size > SOFT_MAX) throw softFail('That file is too large', 400);
  const key = await freeSoftwareKey(env, name);
  if (size <= SOFT_PART) {
    const url = await b2Url(env, key, 'PUT', {}, 21600);
    return { key, mode: 'single', url, size };
  }
  let partSize = SOFT_PART;
  let partCount = Math.ceil(size / partSize);
  if (partCount > 10000) {
    partSize = Math.ceil(size / 10000);
    partSize = Math.ceil(partSize / (1024 * 1024)) * (1024 * 1024);
    partCount = Math.ceil(size / partSize);
  }
  const res = await b2SignedRequest(env, {
    method: 'POST',
    key,
    query: { uploads: '' },
    body: '',
    contentType: safeType(body && body.type),
  });
  const xml = await res.text();
  if (!res.ok) throw softFail('Could not start the upload (' + res.status + ')', 502);
  const id = unesc(((xml.match(/<UploadId>([\s\S]*?)<\/UploadId>/) || [])[1] || '').trim());
  if (!id) throw softFail('Could not start the upload', 502);
  return { key, mode: 'multipart', uploadId: id, partSize, partCount, size };
}

async function softwarePartUrl(env, body) {
  const key = String((body && body.key) || '');
  const uploadId = cleanUploadId(body && body.uploadId);
  const partNumber = Number(body && body.partNumber);
  if (!isSoftwareKey(key) || !uploadId) throw softFail('bad upload', 400);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) throw softFail('bad part', 400);
  const url = await b2Url(env, key, 'PUT', { partNumber: String(partNumber), uploadId }, 21600);
  return { url, partNumber };
}

async function listAllParts(env, key, uploadId) {
  const out = [];
  let marker = '';
  for (;;) {
    const query = { uploadId, 'max-parts': '1000' };
    if (marker) query['part-number-marker'] = marker;
    const res = await b2SignedRequest(env, { method: 'GET', key, query });
    const xml = await res.text();
    if (!res.ok) throw softFail('Could not check the upload (' + res.status + ')', 502);
    const parsed = parseParts(xml);
    out.push(...parsed.parts);
    if (!parsed.truncated) break;
    const next = String(parsed.next || '');
    if (!next || next === marker) break;
    marker = next;
  }
  return out;
}

async function completeSoftwareUpload(env, body) {
  const key = String((body && body.key) || '');
  const uploadId = cleanUploadId(body && body.uploadId);
  const partCount = Number(body && body.partCount);
  if (!isSoftwareKey(key) || !uploadId) throw softFail('bad upload', 400);
  if (!Number.isInteger(partCount) || partCount < 1 || partCount > 10000) throw softFail('bad part count', 400);
  const parts = await listAllParts(env, key, uploadId);
  parts.sort((a, b) => a.partNumber - b.partNumber);
  if (parts.length !== partCount) throw softFail('The upload is missing a piece. Try again.', 409);
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].partNumber !== i + 1 || !parts[i].etag) throw softFail('The upload is missing a piece. Try again.', 409);
  }
  const xmlBody = '<CompleteMultipartUpload>' + parts.map((p) => (
    '<Part><PartNumber>' + p.partNumber + '</PartNumber><ETag>' + xmlEscape(normEtag(p.etag)) + '</ETag></Part>'
  )).join('') + '</CompleteMultipartUpload>';
  const res = await b2SignedRequest(env, {
    method: 'POST',
    key,
    query: { uploadId },
    body: xmlBody,
    contentType: 'application/xml',
  });
  const xml = await res.text();
  if (!res.ok) throw softFail('Could not finish the upload (' + res.status + ')', 502);
  return { key, ok: true, uploadId: ((xml.match(/<UploadId>([\s\S]*?)<\/UploadId>/) || [])[1] || '').trim() || uploadId };
}

async function abortSoftwareUpload(env, body) {
  const key = String((body && body.key) || '');
  const uploadId = cleanUploadId(body && body.uploadId);
  if (!isSoftwareKey(key) || !uploadId) throw softFail('bad upload', 400);
  const res = await b2SignedRequest(env, { method: 'DELETE', key, query: { uploadId } });
  await res.text().catch(() => '');
  if (!res.ok && res.status !== 404) throw softFail('Could not cancel the upload (' + res.status + ')', 502);
  return { ok: true };
}

async function deleteSoftwareObject(env, body) {
  const key = String((body && body.key) || '');
  if (!isSoftwareKey(key)) throw softFail('bad key', 400);
  const versions = await deleteAllVersions(env, key);
  return { key, ok: true, versions };
}


export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0] || '',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      Vary: 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
    const url = new URL(req.url);

    try {
      if (url.pathname === '/login' && req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        const ok = timingSafeEq(await sha256Hex(String(body.password || '')), await sha256Hex(String(env.SITE_PASSWORD || '\u0000')));
        if (!ok) {
          await new Promise((r) => setTimeout(r, 800));
          return json({ error: 'wrong password' }, 401);
        }
        return json({ token: await makeToken(env) });
      }

      const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (!(await checkToken(env, bearer))) return json({ error: 'unauthorized' }, 401);

      if (url.pathname === '/list' && req.method === 'GET') {
        const query = { 'list-type': '2', 'max-keys': '1000' };
        const prefix = url.searchParams.get('prefix');
        const tok = url.searchParams.get('token');
        if (prefix) query.prefix = prefix;
        if (tok) query['continuation-token'] = tok;
        const after = url.searchParams.get('start_after');
        if (after && !tok) query['start-after'] = after;
        const listUrl = await presignUrl({
          host: env.B2_ENDPOINT,
          path: `/${env.B2_BUCKET}`,
          method: 'GET',
          query,
          keyId: env.B2_KEY_ID,
          secret: env.B2_APP_KEY,
          region: env.B2_REGION,
          expires: 300,
        });
        const r = await fetch(listUrl);
        const xml = await r.text();
        if (!r.ok) return json({ error: 'b2 list failed', status: r.status, detail: xml.slice(0, 300) }, 502);
        const parsed = parseList(xml);
        // Software backups stay out of the photo library, Trash, and cleanup.
        if (!(prefix && prefix.startsWith(SOFT_PREFIX))) {
          parsed.items = parsed.items.filter((f) => !(f && typeof f.k === 'string' && f.k.startsWith(SOFT_PREFIX)));
        }
        return json(parsed);
      }

      if (url.pathname === '/sign' && req.method === 'POST') {
        const body = await req.json();
        const items = Array.isArray(body.items) ? body.items.slice(0, MAX_SIGN) : [];
        const expires = Math.min(Math.max(Number(body.expires) || 3600, 60), 86400);
        const out = [];
        for (const it of items) {
          const key = String(it.key || '');
          const method = ['GET', 'PUT', 'HEAD'].includes(it.method) ? it.method : 'GET';
          if (!key || key.includes('..') || key.startsWith('/')) {
            out.push({ key, error: 'bad key' });
            continue;
          }
          if (method === 'PUT' && !WRITE_PREFIXES.some((p) => key.startsWith(p))) {
            out.push({ key, error: 'write not allowed here' });
            continue;
          }
          const extra = it.download ? { 'response-content-disposition': `attachment; filename="${key.split('/').pop().replace(/"/g, '')}"` } : {};
          out.push({ key, url: await b2Url(env, key, method, extra, expires) });
        }
        return json({ items: out });
      }

      if (url.pathname === '/delete' && req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        const keys = Array.isArray(body.keys) ? body.keys.map((k) => String(k || '')) : null;
        if (!keys) return json({ error: 'keys must be an array' }, 400);
        if (keys.length > MAX_DELETE) return json({ error: 'too many keys' }, 400);
        const results = [];
        const remaining = [];
        const start = Date.now();
        for (let i = 0; i < keys.length; i++) {
          if (Date.now() - start > 20000) { remaining.push(...keys.slice(i)); break; }
          const key = keys[i];
          if (!key || key.includes('..') || key.startsWith('/')) {
            results.push({ key, ok: false, error: 'bad key' });
            continue;
          }
          if (key.startsWith('_index/')) {
            results.push({ key, ok: false, error: 'index files cannot be deleted' });
            continue;
          }
          if (key.startsWith(SOFT_PREFIX)) {
            results.push({ key, ok: false, error: 'software files are kept separate from photos' });
            continue;
          }
          try {
            const versions = await deleteAllVersions(env, key);
            let thumbs = 0;
            if (!key.startsWith('_thumbs/')) thumbs = await deleteAllVersions(env, '_thumbs/' + key + '.jpg');
            results.push({ key, ok: true, versions, thumbs });
          } catch (e) {
            const msg = String(e && e.message ? e.message : e);
            if (/too many subrequests/i.test(msg)) { remaining.push(...keys.slice(i)); break; }
            results.push({ key, ok: false, error: msg });
          }
        }
        return json({ results, remaining });
      }

      if (url.pathname.startsWith('/software/') && req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        try {
          if (url.pathname === '/software/upload/start') return json(await startSoftwareUpload(env, body));
          if (url.pathname === '/software/upload/part') return json(await softwarePartUrl(env, body));
          if (url.pathname === '/software/upload/complete') return json(await completeSoftwareUpload(env, body));
          if (url.pathname === '/software/upload/abort') return json(await abortSoftwareUpload(env, body));
          if (url.pathname === '/software/delete') return json(await deleteSoftwareObject(env, body));
        } catch (e) {
          return json({ error: String(e && e.message ? e.message : e) }, e && e.status ? e.status : 500);
        }
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message ? e.message : e) }, 500);
    }
  },
};
