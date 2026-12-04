import { issueSignedToken, presignUrl, head, del, BlobNotFoundError, parseStoreIdFromDelegationToken } from '@vercel/blob';
import { handleUploadPresigned } from '@vercel/blob/client';
import { HttpError, bad } from './http.js';
import { q, tx } from './db.js';

export const BLOB_ACCESS = String(process.env.BLOB_ACCESS || 'private').toLowerCase() === 'public' ? 'public' : 'private';

const MB = 1024 * 1024;
export const TYPES = {
  jpg: { type: 'image/jpeg', kind: 'image', max: 20 * MB },
  png: { type: 'image/png', kind: 'image', max: 20 * MB },
  webp: { type: 'image/webp', kind: 'image', max: 20 * MB },
  gif: { type: 'image/gif', kind: 'image', max: 20 * MB },
  mp4: { type: 'video/mp4', kind: 'video', max: 50 * MB },
  webm: { type: 'video/webm', kind: 'video', max: 50 * MB },
  mov: { type: 'video/quicktime', kind: 'video', max: 50 * MB },
};

/** Credentials: the SDK reads BLOB_READ_WRITE_TOKEN / BLOB_STORE_ID itself; support custom prefixes too. */
function authOptions() {
  const env = process.env;
  if (env.BLOB_READ_WRITE_TOKEN || env.BLOB_STORE_ID) return {};
  const keys = Object.keys(env).sort();
  for (const k of keys) {
    if (k.endsWith('_READ_WRITE_TOKEN') && String(env[k] || '').startsWith('vercel_blob_rw_')) return { token: env[k] };
  }
  for (const k of keys) {
    if (/BLOB.*_STORE_ID$/.test(k) && env[k]) return { storeId: env[k] };
  }
  return {};
}

/** The id of the connected store, so cached signing material from another store is never reused. */
function currentStoreId() {
  const env = process.env;
  const a = authOptions();
  const raw = a.storeId || (!a.token && env.BLOB_STORE_ID) || '';
  if (raw) return String(raw).trim().replace(/^store_/, '');
  const token = a.token || env.BLOB_READ_WRITE_TOKEN || '';
  return String(token).split('_')[3] || '';
}

export function storageConfigured() {
  const env = process.env;
  if (env.BLOB_READ_WRITE_TOKEN || env.BLOB_STORE_ID) return true;
  const a = authOptions();
  return !!(a.token || a.storeId);
}

/** Validates a client-chosen upload pathname: u/<userId>/<random>.<ext> */
export function uploadRule(pathname, userId) {
  if (typeof pathname !== 'string' || pathname.length > 200) throw bad('Invalid upload.');
  const prefix = `u/${userId}/`;
  if (!pathname.startsWith(prefix)) throw new HttpError(403, 'forbidden', 'Invalid upload location.');
  const rest = pathname.slice(prefix.length);
  const m = /^([A-Za-z0-9_-]{16,64})\.([a-z0-9]{2,5})$/.exec(rest);
  if (!m) throw bad('Invalid upload name.');
  const rule = TYPES[m[2]];
  if (!rule) throw bad('Use JPEG, PNG, WebP, GIF, MP4, WebM or MOV.', 'unsupported_type');
  return rule;
}

/** Answers the browser's request for a presigned upload URL. */
export async function handleUploadRequest(request, body, userId) {
  if (!storageConfigured()) throw new HttpError(503, 'storage_not_configured', 'Uploads aren’t set up yet.');
  if (!body || body.type !== 'blob.generate-presigned-url' || !body.payload || typeof body.payload !== 'object') {
    throw bad('Invalid upload request.');
  }
  if (body.payload.multipart) throw bad('Multipart uploads aren’t supported.');
  return handleUploadPresigned({
    body,
    request,
    // Required by the SDK even though this route never receives completion callbacks.
    webhookPublicKey: process.env.BLOB_WEBHOOK_PUBLIC_KEY || 'not-used',
    getSignedToken: async (pathname) => {
      const rule = uploadRule(pathname, userId);
      const validUntil = Math.floor(Date.now() + 15 * 60e3);
      const token = await issueSignedToken({
        ...authOptions(),
        pathname,
        operations: ['put'],
        validUntil,
        maximumSizeInBytes: rule.max,
        allowedContentTypes: [rule.type],
      });
      return {
        token,
        urlOptions: {
          maximumSizeInBytes: rule.max,
          allowedContentTypes: [rule.type],
          allowOverwrite: false,
          cacheControlMaxAge: 31536000,
        },
      };
    },
  });
}

/** Confirms an uploaded blob exists and returns its metadata. */
export async function inspectUpload(pathname) {
  try {
    const h = await head(pathname, authOptions());
    return { url: h.url, size: h.size, contentType: h.contentType || '' };
  } catch (e) {
    if (e instanceof BlobNotFoundError) throw bad('That upload didn’t finish. Try again.', 'upload_missing');
    throw e;
  }
}

export async function deleteBlobs(pathnames) {
  const list = [...new Set((pathnames || []).filter((p) => typeof p === 'string' && p))];
  if (!list.length || !storageConfigured()) return;
  for (let i = 0; i < list.length; i += 100) {
    try {
      await del(list.slice(i, i + 100), authOptions());
    } catch (e) {
      console.error('[storage] delete failed', e && e.message);
    }
  }
}

// ---- Read URLs ----------------------------------------------------------------------------

let readToken = null;
let readTokenPending = null;
const urlCache = new Map();
const MARGIN = 45 * 60e3;

function parseToken(value) {
  try {
    const t = JSON.parse(value);
    if (!t || !t.delegationToken || !t.clientSigningToken || !(Number(t.validUntil) - Date.now() > MARGIN)) return null;
    const store = currentStoreId();
    if (store && parseStoreIdFromDelegationToken(t.delegationToken) !== store) return null;
    return t;
  } catch (e) {
    return null; // malformed or from another store
  }
}

// One read token is shared by every server instance (kept in Postgres), so a given file has the
// same signed URL everywhere and browsers can cache it.
async function loadOrIssueReadToken() {
  const r = await q(`select value from app_meta where key = 'blob_read_token'`);
  const cached = r.rows.length ? parseToken(r.rows[0].value) : null;
  if (cached) return cached;
  return tx(async (c) => {
    await c.query('select pg_advisory_xact_lock(730115)');
    const r2 = await c.query(`select value from app_meta where key = 'blob_read_token'`);
    const again = r2.rows.length ? parseToken(r2.rows[0].value) : null;
    if (again) return again;
    const requested = Math.floor(Date.now() + 3 * 3600e3);
    const t = await issueSignedToken({ ...authOptions(), pathname: '*', operations: ['get'], validUntil: requested });
    const keep = {
      delegationToken: t.delegationToken,
      clientSigningToken: t.clientSigningToken,
      validUntil: Number.isFinite(Number(t.validUntil)) ? Number(t.validUntil) : requested,
    };
    await c.query(
      `insert into app_meta (key, value) values ('blob_read_token', $1) on conflict (key) do update set value = excluded.value`,
      [JSON.stringify(keep)]
    );
    return keep;
  });
}

async function getReadToken() {
  if (readToken && readToken.validUntil - Date.now() > MARGIN) return readToken;
  if (!readTokenPending) {
    readTokenPending = loadOrIssueReadToken()
      .then((t) => {
        if (!readToken || readToken.delegationToken !== t.delegationToken) urlCache.clear();
        readToken = t;
        return t;
      })
      .finally(() => {
        readTokenPending = null;
      });
  }
  return readTokenPending;
}

function testOrigin(url) {
  const base = process.env.BLOB_TEST_CDN_ORIGIN;
  if (!base) return url;
  const u = new URL(url);
  return base.replace(/\/$/, '') + u.pathname + u.search;
}

/**
 * Returns a Map of media id -> URL the browser can load, for image/video rows
 * ({ id, pathname, url }). Private stores get short-lived signed URLs.
 */
export async function mediaUrls(rows) {
  const out = new Map();
  const files = rows.filter((r) => r && r.pathname);
  if (!files.length) return out;
  if (BLOB_ACCESS === 'public') {
    for (const r of files) if (r.url) out.set(r.id, testOrigin(r.url));
    return out;
  }
  if (!storageConfigured()) return out;
  let token;
  try {
    token = await getReadToken();
  } catch (e) {
    console.error('[storage] could not issue read token', e && e.message);
    return out;
  }
  for (const r of files) {
    const hit = urlCache.get(r.pathname);
    if (hit) {
      out.set(r.id, hit);
      continue;
    }
    try {
      const { presignedUrl } = await presignUrl(token, { operation: 'get', pathname: r.pathname, access: 'private' });
      const url = testOrigin(presignedUrl);
      if (urlCache.size > 20000) urlCache.clear();
      urlCache.set(r.pathname, url);
      out.set(r.id, url);
    } catch (e) {
      console.error('[storage] could not sign url', e && e.message);
    }
  }
  return out;
}
