import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { q } from './db.js';
import { HttpError, isHttps, parseCookies, background } from './http.js';

const scrypt = promisify(crypto.scrypt);
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEYLEN = 64;

export const COOKIE = 'collect_session';
const SESSION_DAYS = 30;
const RENEW_BELOW_DAYS = 20;

export function newId(prefix = '') {
  return prefix + crypto.randomBytes(12).toString('base64url');
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(password).normalize('NFKC'), salt, KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

// A real hash of an unguessable value, so failed logins for unknown emails cost the same time.
let dummyHash = null;
async function getDummyHash() {
  if (!dummyHash) dummyHash = await hashPassword(crypto.randomBytes(16).toString('hex'));
  return dummyHash;
}

export async function verifyPassword(password, stored) {
  const target = stored || (await getDummyHash());
  const parts = String(target).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = parseInt(parts[1], 10);
  const r = parseInt(parts[2], 10);
  const p = parseInt(parts[3], 10);
  const salt = Buffer.from(parts[4], 'base64url');
  const expected = Buffer.from(parts[5], 'base64url');
  if (!N || !r || !p || !expected.length) return false;
  const key = await scrypt(String(password).normalize('NFKC'), salt, expected.length, { N, r, p, maxmem: 64 * 1024 * 1024 });
  const ok = crypto.timingSafeEqual(key, expected);
  return ok && !!stored;
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function cookieHeader(req, token, maxAgeSec) {
  const parts = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

export function clearCookieHeader(req) {
  return cookieHeader(req, '', 0);
}

/** Creates a session and returns the Set-Cookie header value. */
export async function createSession(req, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400e3);
  await q('insert into sessions (id, user_id, expires_at) values ($1, $2, $3)', [sha256(token), userId, expires]);
  // Occasionally clear out expired sessions.
  if (Math.random() < 0.05) background(q('delete from sessions where expires_at < now()'), 'session cleanup');
  return cookieHeader(req, token, SESSION_DAYS * 86400);
}

export async function destroySession(req) {
  const token = parseCookies(req)[COOKIE];
  if (token) await q('delete from sessions where id = $1', [sha256(token)]);
}

function adminEmails() {
  return new Set(
    String(process.env.ADMIN_EMAILS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function isAdmin(user) {
  return !!(user && user.email && adminEmails().has(String(user.email).toLowerCase()));
}

/**
 * Returns { user, setCookie } for the request's session, or { user: null }.
 * Renews the session when it is getting old (sliding 30-day sessions).
 */
export async function sessionUser(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token || token.length > 200) return { user: null };
  const sid = sha256(token);
  const r = await q(
    `select u.id, u.email, u.display_name, u.role, u.seen_alerts_at, u.balance_cents, u.banned_at, u.created_at,
            s.expires_at
       from sessions s join users u on u.id = s.user_id
      where s.id = $1 and s.expires_at > now()`,
    [sid]
  );
  if (!r.rows.length) return { user: null, stale: true };
  const user = r.rows[0];
  if (user.banned_at) {
    await q('delete from sessions where user_id = $1', [user.id]);
    return { user: null, banned: true };
  }
  let setCookie = null;
  if (new Date(user.expires_at).getTime() - Date.now() < RENEW_BELOW_DAYS * 86400e3) {
    const expires = new Date(Date.now() + SESSION_DAYS * 86400e3);
    await q('update sessions set expires_at = $2 where id = $1', [sid, expires]);
    setCookie = cookieHeader(req, token, SESSION_DAYS * 86400);
  }
  return { user, setCookie };
}

export async function requireUser(req) {
  const s = await sessionUser(req);
  if (!s.user) {
    if (s.banned) throw new HttpError(403, 'banned', 'This account has been suspended.');
    throw new HttpError(401, 'signed_out', 'Please sign in again.');
  }
  return s;
}
