import { waitUntil } from '@vercel/functions';

export class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra || null;
  }
}

export const bad = (message, code = 'invalid') => new HttpError(400, code, message);

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

const MAX_BODY = 64 * 1024;

export async function readJson(req) {
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  if (!ct.startsWith('application/json')) throw new HttpError(415, 'unsupported_media_type', 'Send JSON.');
  const len = Number(req.headers.get('content-length') || 0);
  if (len > MAX_BODY) throw new HttpError(413, 'too_large', 'That request is too large.');
  const text = await req.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'too_large', 'That request is too large.');
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  } catch (e) {
    throw bad('That request couldn’t be read.');
  }
}

/** Rejects cross-site state-changing requests (defense in depth on top of SameSite cookies). */
export function checkOrigin(req) {
  const origin = req.headers.get('origin');
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') {
    throw new HttpError(403, 'forbidden', 'Cross-site requests aren’t allowed.');
  }
  if (!origin) return;
  let host;
  try {
    host = new URL(origin).host;
  } catch (e) {
    throw new HttpError(403, 'forbidden', 'Cross-site requests aren’t allowed.');
  }
  const allowed = new Set(
    [req.headers.get('x-forwarded-host'), req.headers.get('host')]
      .filter(Boolean)
      .flatMap((h) => h.split(',').map((s) => s.trim()))
  );
  try {
    allowed.add(new URL(req.url).host);
  } catch (e) {
    // ignore
  }
  if (!allowed.has(host)) throw new HttpError(403, 'forbidden', 'Cross-site requests aren’t allowed.');
}

export function clientIp(req) {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim().slice(0, 64);
  return (req.headers.get('x-real-ip') || 'unknown').slice(0, 64);
}

export function isHttps(req) {
  const proto = (req.headers.get('x-forwarded-proto') || '').split(',')[0].trim();
  if (proto) return proto === 'https';
  try {
    return new URL(req.url).protocol === 'https:';
  } catch (e) {
    return false;
  }
}

export function parseCookies(req) {
  const out = {};
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k || k in out) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch (e) {
      out[k] = v;
    }
  }
  return out;
}


/** Runs best-effort work after the response without losing it when the function suspends. */
export function background(promise, label = 'background task') {
  const p = Promise.resolve(promise).catch((e) => console.error(`[${label}] failed`, e && e.message));
  try {
    waitUntil(p);
  } catch (e) {
    // not on Vercel
  }
  return p;
}
