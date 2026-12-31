// A local stand-in for the Vercel Blob API, used only by the test suite.
// Implements the endpoints the @vercel/blob SDK calls (signed tokens, presigned PUT/GET, head, delete)
// and verifies presigned-URL signatures the same way the real service does.
import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.MOCK_BLOB_PORT || 4555);
const STORE = 'localstore';
const RW = `vercel_blob_rw_${STORE}_secret123`;
const KEYS = [
  'vercel-blob-add-random-suffix', 'vercel-blob-allow-overwrite', 'vercel-blob-allowed-content-types',
  'vercel-blob-cache-control-max-age', 'vercel-blob-callback-token-payload', 'vercel-blob-callback-url',
  'vercel-blob-if-match', 'vercel-blob-maximum-size-in-bytes', 'vercel-blob-ttl-days', 'vercel-blob-valid-until',
];
const emails = [];
const price = { usd: 100000, fail: false };
const blobs = new Map(); // pathname -> { body, contentType, uploadedAt, etag }
const SECRET = 'mock-store-signing-secret';
// Like the real service: the per-token signing key is derived from the store secret, so no state is kept.
const hmac = (data) => b64u(crypto.createHmac('sha256', SECRET).update(data).digest());
const signingKeyFor = (delegationToken) => hmac(delegationToken);
const stats = { puts: 0, gets: 0, heads: 0, deletes: 0, signed: 0, rejected: 0 };

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,PUT,POST,DELETE,OPTIONS,HEAD',
  'access-control-allow-headers': '*',
  'access-control-expose-headers': '*',
};
function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...cors, ...headers });
  res.end(data);
}
const fail = (res, status, code, message) => {
  stats.rejected++;
  send(res, status, { error: { code, message } });
};
const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});
function decodeDelegation(tok) {
  const seg = String(tok).split('.')[0];
  return JSON.parse(Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
}
function canonical(operation, pathname, params) {
  const lines = [`operation=${operation}`, `pathname=${pathname}`];
  for (const k of KEYS) {
    const v = params.get(k);
    if (v) lines.push(`${k}=${v}`);
  }
  lines.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return lines.join('\n');
}
function checkPresigned(url, operation, pathname) {
  const p = url.searchParams;
  const deleg = p.get('vercel-blob-delegation');
  const sig = p.get('vercel-blob-signature');
  if (!deleg || !sig) return 'missing signature';
  const [seg, mac] = String(deleg).split('.');
  if (!seg || mac !== hmac(seg)) return 'forged delegation';
  const key = signingKeyFor(deleg);
  const scope = decodeDelegation(deleg);
  if (scope.storeId !== STORE) return 'wrong store';
  if (!scope.operations.includes(operation)) return 'operation not allowed';
  if (scope.pathname && scope.pathname !== '*' && scope.pathname !== pathname) return 'pathname mismatch';
  const until = Number(p.get('vercel-blob-valid-until') || scope.validUntil);
  if (Date.now() > until || Date.now() > scope.validUntil) return 'expired';
  const expected = b64u(crypto.createHmac('sha256', key).update(canonical(operation, pathname, p)).digest());
  if (expected !== sig) return 'bad signature';
  return null;
}
const bearerOk = (req) => req.headers.authorization === `Bearer ${RW}`;
const blobUrl = (pathname) => `https://${STORE}.private.blob.vercel-storage.com/${pathname}`;
const meta = (pathname, b) => ({
  url: blobUrl(pathname),
  downloadUrl: blobUrl(pathname) + '?download=1',
  pathname,
  size: b.body.length,
  contentType: b.contentType,
  contentDisposition: `inline; filename="${pathname.split('/').pop()}"`,
  cacheControl: 'public, max-age=31536000',
  uploadedAt: new Date(b.uploadedAt).toISOString(),
  etag: b.etag,
});
const toPathname = (v) => {
  try {
    return new URL(v).pathname.slice(1);
  } catch (e) {
    return String(v || '').replace(/^\//, '');
  }
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (req.method === 'OPTIONS') return send(res, 204, '');
  try {
    if (url.pathname === '/__stats') return send(res, 200, { ...stats, count: blobs.size, pathnames: [...blobs.keys()] });
    if (url.pathname === '/__blob') {
      const b = blobs.get(url.searchParams.get('pathname'));
      if (!b) return fail(res, 404, 'not_found', 'not found');
      res.writeHead(200, { 'content-type': b.contentType, ...cors });
      return res.end(b.body);
    }
    if (url.pathname === '/emails' && req.method === 'POST') {
      if (!/^Bearer re_test_/.test(req.headers.authorization || '')) return fail(res, 401, 'unauthorized', 'bad key');
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      if ((body.to || []).some((t) => /refuse/.test(t))) return send(res, 403, { statusCode: 403, message: 'You can only send testing emails to your own email address' });
      emails.push({ to: body.to, subject: body.subject, text: body.text, at: Date.now() });
      return send(res, 200, { id: 'em_' + emails.length });
    }
    // closedcaptions.vip's membership check: everyone is a member except "stranger" addresses, and it fails for "outage" ones.
    if (url.pathname === '/member' && req.method === 'POST') {
      const { email, catchUp } = JSON.parse((await readBody(req)).toString() || '{}');
      if (catchUp) return send(res, 202, { ok: true });
      return /outage/.test(email) ? send(res, 502, { error: 'unavailable' }) : send(res, 200, { member: !/stranger/.test(email) });
    }
    if (url.pathname === '/__emails') {
      const to = url.searchParams.get('to');
      return send(res, 200, emails.filter((e) => !to || e.to.includes(to)));
    }
    // BTC/USD price feed in the Coinbase format. /__rate?usd=N sets the rate; /__rate?fail=1 makes the feed fail.
    if (url.pathname === '/btc-usd') {
      if (price.fail) return fail(res, 503, 'unavailable', 'price feed down');
      return send(res, 200, { data: { amount: String(price.usd), base: 'BTC', currency: 'USD' } });
    }
    if (url.pathname === '/__rate') {
      if (url.searchParams.has('usd')) price.usd = Number(url.searchParams.get('usd'));
      price.fail = url.searchParams.get('fail') === '1';
      return send(res, 200, price);
    }
    if (url.pathname === '/__reset') {
      blobs.clear();
      emails.length = 0;
      price.usd = 100000;
      price.fail = false;
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/blob/signed-token' && req.method === 'POST') {
      if (!bearerOk(req)) return fail(res, 403, 'forbidden', 'Access denied');
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const validUntil = body.validUntil || Date.now() + 3600e3;
      const payload = { storeId: STORE, pathname: body.pathname || '*', operations: body.operations || ['get'], validUntil, maximumSizeInBytes: body.maximumSizeInBytes, allowedContentTypes: body.allowedContentTypes };
      const seg = b64u(JSON.stringify({ ...payload, nonce: b64u(crypto.randomBytes(8)) }));
      const delegationToken = `${seg}.${hmac(seg)}`;
      const clientSigningToken = signingKeyFor(delegationToken);
      stats.signed++;
      return send(res, 200, { delegationToken, clientSigningToken, validUntil });
    }
    if ((url.pathname === '/api/blob/' || url.pathname === '/api/blob') && req.method === 'PUT') {
      const pathname = url.searchParams.get('pathname');
      if (!pathname) return fail(res, 400, 'bad_request', 'pathname required');
      if (!bearerOk(req)) {
        const err = checkPresigned(url, 'put', pathname);
        if (err) return fail(res, 403, 'forbidden', err);
      }
      if (req.headers['x-vercel-blob-access'] !== 'private') return fail(res, 400, 'bad_request', 'access must be private for this store');
      const body = await readBody(req);
      const ct = String(req.headers['x-content-type'] || 'application/octet-stream');
      const allowed = url.searchParams.get('vercel-blob-allowed-content-types');
      if (allowed && !allowed.split(',').includes(ct)) return fail(res, 400, 'bad_request', `contentType ${ct} is not allowed`);
      const max = Number(url.searchParams.get('vercel-blob-maximum-size-in-bytes') || Infinity);
      if (body.length > max) return fail(res, 400, 'bad_request', `the file length cannot be greater than ${max}`);
      if (blobs.has(pathname) && url.searchParams.get('vercel-blob-allow-overwrite') !== 'true') return fail(res, 400, 'bad_request', 'This blob already exists');
      const etag = `"${crypto.createHash('sha1').update(body).digest('hex')}"`;
      blobs.set(pathname, { body, contentType: ct, uploadedAt: Date.now(), etag });
      stats.puts++;
      const m = meta(pathname, blobs.get(pathname));
      return send(res, 200, { url: m.url, downloadUrl: m.downloadUrl, pathname, contentType: ct, contentDisposition: m.contentDisposition, etag });
    }
    if ((url.pathname === '/api/blob/' || url.pathname === '/api/blob') && req.method === 'GET') {
      if (!bearerOk(req)) return fail(res, 403, 'forbidden', 'Access denied');
      const pathname = toPathname(url.searchParams.get('url'));
      const b = blobs.get(pathname);
      stats.heads++;
      if (!b) return fail(res, 404, 'not_found', 'The requested blob does not exist');
      return send(res, 200, meta(pathname, b));
    }
    if (url.pathname === '/api/blob/delete' && req.method === 'POST') {
      if (!bearerOk(req)) return fail(res, 403, 'forbidden', 'Access denied');
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      for (const u of body.urls || []) {
        if (blobs.delete(toPathname(u))) stats.deletes++;
      }
      return send(res, 200, {});
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/u/')) {
      const pathname = decodeURIComponent(url.pathname.slice(1));
      const err = checkPresigned(url, 'get', pathname);
      if (err) return fail(res, 403, 'forbidden', err);
      const b = blobs.get(pathname);
      if (!b) return fail(res, 404, 'not_found', 'not found');
      stats.gets++;
      res.writeHead(200, { 'content-type': b.contentType, 'content-length': b.body.length, 'cache-control': 'private, max-age=60', ...cors });
      return res.end(req.method === 'HEAD' ? undefined : b.body);
    }
    return fail(res, 404, 'not_found', `no route ${req.method} ${url.pathname}`);
  } catch (e) {
    console.error('[mock-blob]', e);
    return fail(res, 500, 'internal_server_error', String(e && e.message));
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`[mock-blob] listening on ${PORT}`));
