import crypto from 'node:crypto';
import { q, tx, hasDatabase } from './db.js';
import { sendLoginCode, sendWelcome, emailConfigured } from './email.js';
import { isMember, requireClosedCaptions } from './membership.js';
import { ensureSchema } from './schema.js';
import { HttpError, bad, json, readJson, checkOrigin, clientIp, background } from './http.js';
import {
  newId,
  createSession,
  destroySession,
  clearCookieHeader,
  sessionUser,
  requireUser,
  isAdmin,
} from './auth.js';
import { rateLimit } from './ratelimit.js';
import { handleUploadRequest, uploadRule, inspectUpload, deleteBlobs, mediaUrls, storageConfigured, BLOB_ACCESS } from './storage.js';
import { buildState } from './state.js';
import { text, oneLine, int, bool, id, oneOf, normEmail } from './validate.js';
import { PLANS, PRICE_MIN, PRICE_MAX, CUSTOM_MAX, CUSTOM_DEFAULT, TOPUP_MIN, WALLET_CAP, btc, usd, usdToSats, satsToUsdCents } from './money.js';
import { planQuote, subscribePlan, subscribePremium, startOnCard, setAutoRenew, hasActivePlan, sweepRenewals, chargeFor, priceUnavailable } from './subscriptions.js';
import { stripeOn } from './stripe.js';
import { paymentsOpen, requirePaymentsOpen } from './golive.js';
import { startPayment, confirmPayment, startCardSetup, saveCard, closeStripeUser } from './payments.js';
import { startOnboarding, submitOnboarding } from './connect.js';
import { retryEvents } from './webhooks.js';
import { btcUsd } from './btcprice.js';

// Everything that moves money. Deleting an account is here because it can owe refunds.
const MONEY = new Set(['account/delete', 'wallet/topup', 'wallet/payout', 'purchases', 'plan', 'payments/confirm', 'card/setup', 'card/save', 'payouts/setup', 'payouts/submit']);
const MAX_MEDIA = 12; // background photos and videos on a profile
const MAX_POST_MEDIA = 4; // photos or videos in one post
const POST_TEXT_MAX = 280;
const MAX_DELIVERY = 6;
const AVAIL_MS = 4 * 3600e3;
const MAX_PLACES = 4; // named places besides the profile's city
const REPORT_REASONS = ['spam', 'fake', 'inappropriate', 'underage', 'harassment', 'other'];

const withState = async (user, extra = {}, headers = {}) => json({ ok: true, ...extra, state: await buildState(user) }, 200, headers);

// ---- helpers --------------------------------------------------------------------------------

async function blockedEither(a, b, c = null) {
  const r = await (c || { query: q }).query(
    'select 1 from blocks where (blocker_id = $1 and blocked_id = $2) or (blocker_id = $2 and blocked_id = $1) limit 1',
    [a, b]
  );
  return r.rows.length > 0;
}

/** A profile someone else can interact with (exists, not hidden, owner not banned, not blocked). */
async function visibleProfile(viewerId, pid) {
  id(pid, 'profile');
  if (pid === viewerId) throw bad('That’s your own profile.');
  const r = await q(
    `select p.user_id, p.premium_price, p.msg_price, p.custom_on, p.custom_price
       from profiles p join users u on u.id = p.user_id
      where p.user_id = $1 and p.hidden_at is null and u.banned_at is null`,
    [pid]
  );
  if (!r.rows.length || (await blockedEither(viewerId, pid))) throw new HttpError(404, 'not_found', 'This profile is no longer available.');
  return r.rows[0];
}

async function canMessage(uid, oid) {
  if (!oid || oid === uid) return false;
  const r = await q(
    `select
       (select banned_at is null from users where id = $2) as active,
       exists(select 1 from messages where sender_id = $2 and recipient_id = $1) as they_wrote,
       exists(select 1 from messages where sender_id = $1 and recipient_id = $2) as i_wrote,
       (select msg_price from profiles where user_id = $2) as msg_price,
       (select hidden_at is not null from profiles where user_id = $2) as hidden,
       exists(select 1 from purchases where buyer_id = $1 and seller_id = $2 and kind = 'msg' and refunded_at is null) as unlocked,
       exists(select 1 from collects where collector_id = $2 and profile_id = $1) as they_collected,
       exists(select 1 from purchases where buyer_id = $2 and seller_id = $1) as they_bought,
       exists(select 1 from blocks where (blocker_id = $1 and blocked_id = $2) or (blocker_id = $2 and blocked_id = $1)) as blocked`,
    [uid, oid]
  );
  const x = r.rows[0];
  if (!x || x.active !== true || x.blocked) return false;
  if (x.they_wrote) return true;
  if (x.msg_price !== null && x.msg_price !== undefined) {
    if (x.hidden) return x.i_wrote;
    return x.msg_price === 0 || x.unlocked;
  }
  return x.they_collected || x.they_bought || x.i_wrote;
}

async function threadFor(uid, oid) {
  const r = await q(
    `select id, sender_id, body, created_at from messages
      where (sender_id = $1 and recipient_id = $2) or (sender_id = $2 and recipient_id = $1)
      order by id desc limit 200`,
    [uid, oid]
  );
  return r.rows.reverse().map((m) => ({ id: Number(m.id), t: new Date(m.created_at).getTime(), m: m.body, me: m.sender_id === uid }));
}

/**
 * Validates [{id}|{art}] items against the user's own uploads: unattached ones ('pending'), plus any already
 * in one of `keep` placements (so a profile can be saved again with the media it has). Returns
 * [{ id, kind }|{ art }] in the same order.
 */
async function claimItems(c, uid, items, max, keep = []) {
  if (!Array.isArray(items) || !items.length) throw bad('Add at least one photo or video.');
  if (items.length > max) throw bad('That’s the most you can add here.');
  const ids = items.filter((x) => x && typeof x === 'object' && x.id != null).map((x) => id(x.id, 'media'));
  if (new Set(ids).size !== ids.length) throw bad('Each photo or video can only be added once.');
  const owned = new Map();
  if (ids.length) {
    const r = await c.query(
      `select id, placement, kind from media where owner_id = $1 and id = any($2::text[]) and placement = any($3::text[]) for update`,
      [uid, ids, ['pending', ...keep]]
    );
    for (const row of r.rows) owned.set(row.id, row);
  }
  return items.map((x) => {
    if (!x || typeof x !== 'object') throw bad('Invalid item.');
    if (x.id != null) {
      if (!owned.has(x.id)) throw bad('One of your uploads is missing. Remove it and try again.', 'media_missing');
      return { id: x.id, kind: owned.get(x.id).kind };
    }
    return { art: int(x.art, 0, 2147483647, 'Invalid sample art.') };
  });
}

async function cleanupPending(uid) {
  const r = await q(
    `delete from media where owner_id = $1 and placement = 'pending' and created_at < now() - interval '1 day' returning pathname`,
    [uid]
  );
  await deleteBlobs(r.rows.map((x) => x.pathname));
}

// ---- handlers -------------------------------------------------------------------------------

const routes = {};
const route = (method, path, fn, opts = {}) => {
  routes[`${method} ${path}`] = { fn, ...opts };
};

route('GET', 'session', async (req) => {
  if (!hasDatabase()) return json({ setupRequired: true, storage: storageConfigured(), email: emailConfigured() });
  await ensureSchema();
  const s = await sessionUser(req);
  if (!s.user) {
    const headers = s.stale || s.banned ? { 'set-cookie': clearCookieHeader(req) } : {};
    return json({ signedIn: false, banned: !!s.banned, storage: storageConfigured(), email: emailConfigured() }, 200, headers);
  }
  return json({ signedIn: true, state: await buildState(s.user) }, 200, s.setCookie ? { 'set-cookie': s.setCookie } : {});
});

route('GET', 'state', async (req) => {
  const s = await requireUser(req);
  return json(await buildState(s.user), 200, s.setCookie ? { 'set-cookie': s.setCookie } : {});
});

route('GET', 'thread', async (req, params) => {
  const { user } = await requireUser(req);
  const oid = id(params[0], 'person');
  if (await blockedEither(user.id, oid)) return json({ ok: true, oid, thread: [] });
  return json({ ok: true, oid, thread: await threadFor(user.id, oid) });
});

// Auth ---------------------------------------------------------------------------------------

const CODE_TTL_MIN = 10;
const MAX_CODE_TRIES = 5;
const CODE_REPLY_MS = 1500;
const codeHash = (email, code) => crypto.createHash('sha256').update(`${email}:${code}`).digest('hex');

// Only members get a code: approved applicants with a verified identity. Everyone else gets the same reply, after about
// the same wait, and a stored code that nothing matches, so this never reveals who is a member.
route('POST', 'auth/request-code', async (req, _p, body) => {
  const ip = clientIp(req);
  const email = normEmail(body.email);
  await rateLimit(`code-ip:${ip}`, 20, 900, 'Too many codes requested from here. Wait 15 minutes and try again.');
  await rateLimit(`code:${email}`, 5, 900, 'Too many codes requested for this email. Wait 15 minutes and try again.');
  const recent = await q(`select 1 from login_codes where email = $1 and created_at > now() - interval '30 seconds'`, [email]);
  if (recent.rows.length) throw new HttpError(429, 'rate_limited', 'We just sent a code. Wait 30 seconds before asking for another.');
  const wait = new Promise((done) => setTimeout(done, CODE_REPLY_MS));
  try {
    await sendCode(email);
  } finally {
    await wait;
  }
  return json({ ok: true });
});

async function sendCode(email) {
  const member = await isMember(email);
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await q(
    `insert into login_codes (email, code_hash, expires_at, attempts, created_at)
     values ($1, $2, now() + make_interval(mins => $3::int), 0, now())
     on conflict (email) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, created_at = now()`,
    [email, member ? codeHash(email, code) : crypto.randomBytes(32).toString('hex'), CODE_TTL_MIN]
  );
  if (!member) return;
  try {
    await sendLoginCode(email, code);
  } catch (e) {
    await q('delete from login_codes where email = $1', [email]);
    throw e;
  }
}

// closedcaptions.vip calls this when an application succeeds: the person is approved and their identity is verified.
// Nothing is saved here. Their account starts when they sign in.
route('POST', 'members/welcome', async (req, _p, body) => {
  await requireClosedCaptions(req);
  await sendWelcome(normEmail(body.email));
  return json({ ok: true });
});

route('POST', 'auth/verify', async (req, _p, body) => {
  const ip = clientIp(req);
  const email = normEmail(body.email);
  const code = typeof body.code === 'string' ? body.code.replace(/\s+/g, '') : '';
  if (!/^\d{6}$/.test(code)) throw bad('Enter the 6-digit code from the email.');
  await rateLimit(`verify-ip:${ip}`, 60, 900, 'Too many tries. Wait 15 minutes and try again.');
  const r = await q('select code_hash, attempts, expires_at > now() as live from login_codes where email = $1', [email]);
  const row = r.rows[0];
  if (!row || !row.live) throw new HttpError(400, 'code_expired', 'That code has expired. Ask for a new one.');
  if (row.attempts >= MAX_CODE_TRIES) throw new HttpError(400, 'too_many_attempts', 'Too many wrong tries. Ask for a new code.');
  const a = Buffer.from(codeHash(email, code), 'hex');
  const b = Buffer.from(row.code_hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    await q('update login_codes set attempts = attempts + 1 where email = $1', [email]);
    const left = MAX_CODE_TRIES - row.attempts - 1;
    throw new HttpError(400, 'invalid_code', left > 0 ? 'That code isn’t right. Check the email and try again.' : 'Too many wrong tries. Ask for a new code.');
  }
  const u = await q('select id, banned_at from users where email = $1', [email]);
  let uid = u.rows[0] && u.rows[0].id;
  if (u.rows[0] && u.rows[0].banned_at) throw new HttpError(403, 'banned', 'This account has been suspended.');
  if (!uid) {
    // New account: the code is valid but not used up until the person gives a name and confirms they're 18+.
    if (body.name === undefined || body.name === null || body.name === '') {
      return json({ ok: false, signupRequired: true });
    }
    const name = oneLine(body.name, 40, { required: true, label: 'Your name' });
    if (body.adult !== true) throw bad('You need to be 18 or older to sign up.');
    if (body.terms !== true) throw bad('Please agree to the Terms and Privacy Policy.');
    await rateLimit(`signup:${ip}`, 10, 3600, 'Too many sign-ups from here. Try again later.');
    const role = body.role === 'collector' || body.role === 'collected' ? body.role : null;
    const ins = await q(
      `insert into users (id, email, display_name, role) values ($1, $2, $3, $4) on conflict (email) do nothing returning id`,
      [newId('u_'), email, name, role]
    );
    uid = ins.rows[0] ? ins.rows[0].id : (await q('select id from users where email = $1', [email])).rows[0].id;
  }
  await q('delete from login_codes where email = $1', [email]);
  const cookie = await createSession(req, uid);
  return json({ ok: true, state: await buildState({ id: uid }) }, 200, { 'set-cookie': cookie });
});

route('POST', 'auth/logout', async (req) => {
  await destroySession(req);
  return json({ ok: true }, 200, { 'set-cookie': clearCookieHeader(req) });
});

route('POST', 'account/delete', async (req, _p, body) => {
  const { user } = await requireUser(req);
  if (body.confirm !== 'DELETE') throw bad('Type DELETE to confirm.');
  const files = await q('select pathname from media where owner_id = $1 and pathname is not null', [user.id]);
  if (stripeOn()) await closeStripeUser(user.id).catch((e) => console.error('[stripe] closing account', user.id, e && e.message));
  await q('delete from users where id = $1', [user.id]);
  await deleteBlobs(files.rows.map((x) => x.pathname));
  return json({ ok: true }, 200, { 'set-cookie': clearCookieHeader(req) });
});

// Preferences ----------------------------------------------------------------------------------

route('POST', 'prefs', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`prefs:${user.id}`, 900, 3600);
  if (body.role !== undefined) {
    oneOf(body.role, ['collector', 'collected'], 'Invalid side.');
    await q('update users set role = $2 where id = $1', [user.id, body.role]);
  }
  if (body.seenAlertsAt !== undefined) {
    const t = Math.min(Date.now(), Math.max(0, Number(body.seenAlertsAt) || 0));
    await q(
      `update users set seen_alerts_at = greatest(coalesce(seen_alerts_at, to_timestamp(0)), to_timestamp($2::double precision / 1000)) where id = $1`,
      [user.id, t]
    );
  }
  if (body.readAt !== undefined) {
    if (!body.readAt || typeof body.readAt !== 'object' || Array.isArray(body.readAt)) throw bad('Invalid read marker.');
    const entries = Object.entries(body.readAt).slice(0, 50);
    for (const [oid, t] of entries) {
      id(oid, 'person');
      const when = Math.min(Date.now(), Math.max(0, Number(t) || 0));
      await q(
        `insert into thread_reads (user_id, other_id, read_at)
         select $1, u.id, to_timestamp($3::double precision / 1000) from users u where u.id = $2
         on conflict (user_id, other_id) do update set read_at = greatest(thread_reads.read_at, excluded.read_at)`,
        [user.id, oid, when]
      );
    }
  }
  return withState(user);
});

// Profile & media ------------------------------------------------------------------------------

route('PUT', 'profile', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`profile:${user.id}`, 60, 3600);
  const name = oneLine(body.name, 40, { required: true, label: 'Display name' });
  const age = int(body.age, 18, 99, 'You need to be 18 or over.');
  const city = oneLine(body.city, 40, { required: true, label: 'City' });
  const bio = text(body.bio, 200, { label: 'Bio' });
  if (body.interests !== undefined && !Array.isArray(body.interests)) throw bad('Invalid interests.');
  const interests = [...new Set((body.interests || []).map((x) => oneLine(x, 24, { required: true, label: 'Interest' })))];
  if (interests.length > 5) throw bad('Pick up to five interests.');
  // Prices are US dollars in whole cents; buyers pay them in bitcoin at the live rate.
  const range = (max) => `from ${usd(PRICE_MIN)} to ${usd(max)}`;
  const premium = int(body.premiumPrice, PRICE_MIN, PRICE_MAX, `Set a premium subscription price ${range(PRICE_MAX)} a month.`);
  const msg = body.msgPrice === 0 || body.msgPrice === '0' ? 0 : int(body.msgPrice, PRICE_MIN, PRICE_MAX, `Set a message price ${range(PRICE_MAX)}.`);
  const customOn = bool(body.customOn);
  const custom = customOn ? int(body.customPrice, PRICE_MIN, CUSTOM_MAX, `Set a custom price ${range(CUSTOM_MAX)}.`) : null;
  // The avatar is one photo; the background is the full-screen media shown in the feed and on the profile cover.
  if (!body.avatar || typeof body.avatar !== 'object') throw bad('Add a profile photo.', 'no_avatar');
  if (!Array.isArray(body.media) || !body.media.length) throw bad('Add at least one background photo, video or sample art.', 'no_media');

  const removed = await tx(async (c) => {
    const [av] = await claimItems(c, user.id, [body.avatar], 1, ['avatar']);
    if (av.kind === 'video') throw bad('Use a photo for your profile picture, not a video.', 'avatar_video');
    const items = await claimItems(c, user.id, body.media, MAX_MEDIA, ['profile']);
    if (av.id && items.some((it) => it.id === av.id)) throw bad('Use a different photo for your profile picture and your background.');
    await c.query(
      `insert into profiles (user_id, name, age, city, bio, interests, premium_price, msg_price, custom_on, custom_price, pos_x, pos_y)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10::int, $13::int), $11, $12)
       on conflict (user_id) do update set
         name = excluded.name, age = excluded.age, city = excluded.city, bio = excluded.bio, interests = excluded.interests,
         premium_price = excluded.premium_price, msg_price = excluded.msg_price, custom_on = excluded.custom_on,
         custom_price = coalesce($10::int, profiles.custom_price), updated_at = now()`,
      [user.id, name, age, city, bio, interests, premium, msg, customOn, custom, 0.12 + Math.random() * 0.76, 0.14 + Math.random() * 0.42, CUSTOM_DEFAULT]
    );
    let avatarId = av.id;
    if (avatarId) {
      await c.query(`update media set placement = 'avatar', position = 0, tier = 'public', post_id = null where id = $1 and owner_id = $2`, [avatarId, user.id]);
    } else {
      avatarId = newId('m_');
      await c.query(`insert into media (id, owner_id, kind, seed, tier, placement, position) values ($1, $2, 'art', $3, 'public', 'avatar', 0)`, [avatarId, user.id, av.art]);
    }
    await c.query('update profiles set avatar_id = $2 where user_id = $1', [user.id, avatarId]);
    const keep = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.id) {
        await c.query(`update media set placement = 'profile', position = $3, tier = 'public', post_id = null where id = $1 and owner_id = $2`, [it.id, user.id, i]);
        keep.push(it.id);
      } else {
        const mid = newId('m_');
        await c.query(
          `insert into media (id, owner_id, kind, seed, tier, placement, position) values ($1, $2, 'art', $3, 'public', 'profile', $4)`,
          [mid, user.id, it.art, i]
        );
        keep.push(mid);
      }
    }
    const gone = await c.query(
      `delete from media where owner_id = $1 and ((placement = 'profile' and not (id = any($2::text[]))) or (placement = 'avatar' and id <> $3))
       returning pathname`,
      [user.id, keep, avatarId]
    );
    await c.query(`update users set role = 'collected' where id = $1`, [user.id]);
    return gone.rows.map((x) => x.pathname);
  });
  await deleteBlobs(removed);
  return withState(user);
});

// A post is text with up to 4 photos or videos, public or premium (premium is for the creator's subscribers).
route('POST', 'posts', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`posts:${user.id}`, 60, 3600);
  const tier = body.tier === 'premium' ? 'premium' : 'public';
  const words = text(body.text, POST_TEXT_MAX, { label: 'Post' });
  const raw = body.items === undefined || body.items === null ? [] : body.items;
  if (!Array.isArray(raw)) throw bad('Invalid photos or videos.');
  if (!words && !raw.length) throw bad('Write something or add a photo or video.', 'empty_post');
  if (raw.length > MAX_POST_MEDIA) throw bad(`Add up to ${MAX_POST_MEDIA} photos or videos to a post.`);
  await tx(async (c) => {
    const p = await c.query('select 1 from profiles where user_id = $1 for update', [user.id]);
    if (!p.rows.length) throw bad('Set up your profile first.', 'no_profile');
    const items = raw.length ? await claimItems(c, user.id, raw, MAX_POST_MEDIA) : [];
    const pid = newId('po_');
    await c.query('insert into posts (id, owner_id, body, tier) values ($1, $2, $3, $4)', [pid, user.id, words, tier]);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.id) {
        await c.query(
          `update media set placement = 'post', post_id = $3, position = $4, tier = $5, created_at = now() where id = $1 and owner_id = $2`,
          [it.id, user.id, pid, i, tier]
        );
      } else {
        await c.query(
          `insert into media (id, owner_id, kind, seed, tier, placement, post_id, position) values ($1, $2, 'art', $3, $4, 'post', $5, $6)`,
          [newId('m_'), user.id, it.art, tier, pid, i]
        );
      }
    }
    await c.query('update profiles set updated_at = now() where user_id = $1', [user.id]);
  });
  return withState(user);
});

route('POST', 'posts/delete', async (req, _p, body) => {
  const { user } = await requireUser(req);
  const pid = id(body.id, 'post');
  const paths = await tx(async (c) => {
    const r = await c.query('select id from posts where id = $1 and owner_id = $2 for update', [pid, user.id]);
    if (!r.rows.length) throw new HttpError(404, 'not_found', 'That post is already gone.');
    const m = await c.query(`select pathname from media where post_id = $1 and pathname is not null`, [pid]);
    await c.query('delete from posts where id = $1', [pid]); // its media rows go with it
    return m.rows.map((x) => x.pathname);
  });
  await deleteBlobs(paths);
  return withState(user);
});

route('POST', 'availability', async (req, _p, body) => {
  const { user } = await requireUser(req);
  const on = bool(body.on);
  if (on && !(await hasActivePlan(user.id))) {
    throw new HttpError(402, 'plan_required', 'Available is part of the premium account. Subscribe to switch it on.');
  }
  const r = await q(
    on
      ? `update profiles set available_since = now(), available_until = now() + make_interval(secs => $2::double precision), updated_at = now() where user_id = $1 returning user_id`
      : `update profiles set available_until = null, updated_at = now() where user_id = $1 and $2::double precision >= 0 returning user_id`,
    [user.id, AVAIL_MS / 1000]
  );
  if (!r.rows.length) throw bad('Set up your profile first.', 'no_profile');
  return withState(user);
});

// Named places where a person shows on the map while Available, besides their city. The map is illustrative:
// a place's name picks its spot, so people at the same place appear near each other, each slightly apart.
function placePos(uid, name) {
  const h = (v) => crypto.createHash('sha256').update(v).digest();
  const a = h(name.toLowerCase());
  const b = h(`${uid}:${name.toLowerCase()}`);
  const f = (buf, i) => buf.readUInt16BE(i) / 65535;
  const x = 0.12 + f(a, 0) * 0.76 + (f(b, 0) - 0.5) * 0.06;
  const y = 0.14 + f(a, 2) * 0.42 + (f(b, 2) - 0.5) * 0.04;
  return [Math.min(0.9, Math.max(0.1, x)), Math.min(0.56, Math.max(0.12, y))];
}

route('POST', 'locations', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`places:${user.id}`, 60, 3600);
  const name = oneLine(body.name, 40, { required: true, label: 'Place' });
  if (name.length < 2) throw bad('Enter the name of a place.');
  const [x, y] = placePos(user.id, name);
  await tx(async (c) => {
    const p = await c.query('select city from profiles where user_id = $1 for update', [user.id]);
    if (!p.rows.length) throw bad('Set up your profile first.', 'no_profile');
    if (p.rows[0].city.toLowerCase() === name.toLowerCase()) throw bad('That’s already your city.', 'duplicate');
    const r = await c.query('select lower(name) as n from profile_locations where user_id = $1', [user.id]);
    if (r.rows.some((row) => row.n === name.toLowerCase())) throw bad('That place is already on your list.', 'duplicate');
    if (r.rows.length >= MAX_PLACES) throw bad(`You can add up to ${MAX_PLACES} places besides your city.`, 'too_many');
    await c.query(`insert into profile_locations (id, user_id, name, pos_x, pos_y) values ($1, $2, $3, $4, $5)`, [newId('loc_'), user.id, name, x, y]);
  });
  return withState(user);
});

route('POST', 'locations/delete', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`places:${user.id}`, 60, 3600);
  const lid = id(body.id, 'place');
  const r = await q('delete from profile_locations where id = $1 and user_id = $2 returning id', [lid, user.id]);
  if (!r.rows.length) throw new HttpError(404, 'not_found', 'That place is already gone.');
  return withState(user);
});

// Uploads ----------------------------------------------------------------------------------------

route('POST', 'upload', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`upload:${user.id}`, 150, 3600, 'You’ve uploaded a lot in the last hour. Try again later.');
  return json(await handleUploadRequest(req, body, user.id));
});

route('POST', 'uploads', async (req, _p, body) => {
  const { user } = await requireUser(req);
  const rule = uploadRule(body.pathname, user.id);
  const pathname = body.pathname;
  const existing = await q('select id, owner_id, kind, pathname, url, seed, caption, tier, created_at from media where pathname = $1', [pathname]);
  let row = existing.rows[0];
  if (row && row.owner_id !== user.id) throw new HttpError(403, 'forbidden', 'Invalid upload.');
  if (!row) {
    const info = await inspectUpload(pathname);
    const ct = String(info.contentType || '').split(';')[0].trim().toLowerCase();
    if (ct !== rule.type) {
      await deleteBlobs([pathname]);
      throw bad('That file type isn’t supported. Use JPEG, PNG, WebP, GIF, MP4, WebM or MOV.', 'unsupported_type');
    }
    if (info.size > rule.max) {
      await deleteBlobs([pathname]);
      throw bad('That file is too large.', 'too_large');
    }
    const ins = await q(
      `insert into media (id, owner_id, kind, pathname, url, content_type, size_bytes, placement)
       values ($1, $2, $3, $4, $5, $6, $7, 'pending')
       on conflict (pathname) do nothing
       returning id, owner_id, kind, pathname, url, seed, caption, tier, created_at`,
      [newId('m_'), user.id, rule.kind, pathname, info.url, ct, info.size]
    );
    row = ins.rows[0] || (await q('select id, owner_id, kind, pathname, url, seed, caption, tier, created_at from media where pathname = $1', [pathname])).rows[0];
    if (!row || row.owner_id !== user.id) throw new HttpError(403, 'forbidden', 'Invalid upload.');
    background(cleanupPending(user.id), 'uploads cleanup');
  }
  const urls = await mediaUrls([row]);
  return json({
    ok: true,
    media: { id: row.id, t: row.kind, seed: 0, at: new Date(row.created_at).getTime(), cap: '', tier: 'public', url: urls.get(row.id) || null },
  });
});

// Collect --------------------------------------------------------------------------------------

route('POST', 'collect', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`collect:${user.id}`, 300, 3600);
  if (bool(body.on)) {
    await visibleProfile(user.id, body.pid);
    await q('insert into collects (collector_id, profile_id) values ($1, $2) on conflict do nothing', [user.id, body.pid]);
  } else {
    id(body.pid, 'profile');
    await q('delete from collects where collector_id = $1 and profile_id = $2', [user.id, body.pid]);
  }
  return withState(user);
});

// Money (demo): prices in USD cents, payments and balances in satoshis --------------------------------------

const demoOnly = () => {
  if (stripeOn()) throw bad('The demo wallet is closed. Payments are made by card.', 'demo_closed');
};

// Adds bitcoin to the demo wallet: `usd` (whole cents, bought at the live rate) or an exact `amount` in sats.
route('POST', 'wallet/topup', async (req, _p, body) => {
  const { user } = await requireUser(req);
  demoOnly();
  await rateLimit(`topup:${user.id}`, 40, 3600);
  let amount;
  let cents = null;
  let rate;
  if (body.usd !== undefined) {
    cents = int(body.usd, 100, 100_000, `Add from ${usd(100)} to ${usd(100_000)}.`);
    rate = await btcUsd();
    if (!rate) throw priceUnavailable();
    amount = usdToSats(cents, rate.usd);
  } else {
    amount = Number(body.amount);
    rate = await btcUsd({ waitMs: 300 }); // only to record what the top-up was worth in dollars
  }
  if (!Number.isInteger(amount) || amount < TOPUP_MIN || amount > WALLET_CAP) throw bad(`Add from ${btc(TOPUP_MIN)} to ${btc(WALLET_CAP)}.`);
  if (cents === null && rate) cents = satsToUsdCents(amount, rate.usd);
  await tx(async (c) => {
    const r = await c.query(
      `update users set balance_sats = balance_sats + $2 where id = $1 and balance_sats + $2 <= $3 returning balance_sats`,
      [user.id, amount, WALLET_CAP]
    );
    if (!r.rows.length) throw bad(`Demo wallets hold up to ${btc(WALLET_CAP)}. Spend some before adding more.`, 'wallet_limit');
    await c.query(`insert into wallet_tx (id, user_id, kind, amount_sats, usd_cents) values ($1, $2, 'topup', $3, $4)`, [
      newId('w_'),
      user.id,
      amount,
      cents,
    ]);
  });
  return withState(user, { added: amount, usd: cents === null ? null : cents / 100 });
});

route('POST', 'purchases', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`buy:${user.id}`, 60, 3600);
  const kind = oneOf(body.kind, ['premium', 'msg', 'custom'], 'Invalid purchase.');
  const p = await visibleProfile(user.id, body.pid);
  let price;
  let note = '';
  let mt = 'photo';
  if (kind === 'premium') price = p.premium_price;
  else if (kind === 'msg') {
    price = p.msg_price;
    if (!(price > 0)) throw bad('Messaging is free with this person.', 'free');
  } else {
    if (!p.custom_on) throw bad('They aren’t taking custom requests right now.', 'custom_off');
    price = p.custom_price;
    note = text(body.note, 300, { label: 'Your request' });
    if (note.length < 5) throw bad('Describe what you’d like in a sentence or two.');
    mt = body.mt === 'video' ? 'video' : 'photo';
  }
  // `price` is the dollar price the buyer saw and `sats` the bitcoin amount the app showed for it.
  if (Number(body.price) !== price) {
    throw new HttpError(409, 'price_changed', `The price is now ${usd(price)}. Check it and try again.`, { state: await buildState(user) });
  }
  if (stripeOn()) {
    if (kind === 'premium') return withState(user, await startOnCard(user, 'premium', { creatorId: body.pid, cents: price }));
    if (kind === 'msg') {
      const ex = await q(`select 1 from purchases where buyer_id = $1 and seller_id = $2 and kind = 'msg' and refunded_at is null`, [user.id, body.pid]);
      if (ex.rows.length) return withState(user, { already: true });
    }
    return withState(user, { already: false, pay: await startPayment(user, { kind, sellerId: body.pid, cents: price, note, mt }) });
  }
  const rate = await btcUsd(); // read before the transaction, so no network call happens while rows are locked
  let result;
  try {
    result = await tx(async (c) => {
      if (kind === 'premium') return subscribePremium(c, user.id, body.pid, price, body.sats, rate);
      if (kind === 'msg') {
        const ex = await c.query(`select id from purchases where buyer_id = $1 and seller_id = $2 and kind = 'msg'`, [user.id, body.pid]);
        if (ex.rows.length) return { id: ex.rows[0].id, already: true };
      }
      const sats = chargeFor(price, body.sats, rate);
      const pid = newId('p_');
      const ins = await c.query(
        `insert into purchases (id, buyer_id, seller_id, kind, amount_sats, usd_cents, note, media_type) values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict do nothing returning id`,
        [pid, user.id, body.pid, kind, sats, price, note, mt]
      );
      if (!ins.rows.length) {
        const ex = await c.query('select id from purchases where buyer_id = $1 and seller_id = $2 and kind = $3', [user.id, body.pid, kind]);
        return { id: ex.rows[0] ? ex.rows[0].id : null, already: true };
      }
      const debit = await c.query(
        'update users set balance_sats = balance_sats - $2 where id = $1 and balance_sats >= $2 returning balance_sats',
        [user.id, sats]
      );
      if (!debit.rows.length) throw new HttpError(402, 'insufficient_funds', 'Add funds to your wallet to continue.');
      return { id: pid, already: false };
    });
  } catch (e) {
    // A moved bitcoin price comes back with the new state, so the app can show the new amount at once.
    if (e instanceof HttpError && e.code === 'price_changed') e.extra = { state: await buildState(user) };
    throw e;
  }
  return withState(user, { purchaseId: result.id, already: result.already });
});

route('POST', 'wallet/payout', async (req) => {
  const { user } = await requireUser(req);
  demoOnly();
  await rateLimit(`payout:${user.id}`, 20, 3600);
  const rate = await btcUsd({ waitMs: 300 }); // only to record what the payout was worth in dollars
  await tx(async (c) => {
    await c.query('select id from users where id = $1 for update', [user.id]);
    const r = await c.query(
      `select
         coalesce((select sum(floor(amount_sats * 80 / 100)) from purchases where seller_id = $1), 0)::bigint as earned,
         coalesce((select sum(amount_sats) from wallet_tx where user_id = $1 and kind = 'payout'), 0)::bigint as paid`,
      [user.id]
    );
    const avail = Number(r.rows[0].earned) - Number(r.rows[0].paid);
    if (!(avail > 0)) throw bad('There’s nothing to withdraw yet.');
    await c.query(`insert into wallet_tx (id, user_id, kind, amount_sats, usd_cents) values ($1, $2, 'payout', $3, $4)`, [
      newId('w_'),
      user.id,
      avail,
      rate ? satsToUsdCents(avail, rate.usd) : null,
    ]);
  });
  return withState(user);
});

// Card payments and provider payouts (Stripe) ---------------------------------------------------------

route('POST', 'payments/confirm', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`confirm:${user.id}`, 120, 3600);
  return withState(user, await confirmPayment(user, id(body.paymentId, 'payment')));
});

route('POST', 'card/setup', async (req) => {
  const { user } = await requireUser(req);
  await rateLimit(`card:${user.id}`, 20, 3600);
  return json({ ok: true, ...(await startCardSetup(user)) });
});

route('POST', 'card/save', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`confirm:${user.id}`, 120, 3600);
  return withState(user, await saveCard(user, id(body.setupId, 'card')));
});

route('POST', 'payouts/setup', async (req) => {
  const { user } = await requireUser(req);
  await rateLimit(`onboard:${user.id}`, 40, 3600);
  await startOnboarding(user);
  return withState(user);
});

route('POST', 'payouts/submit', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`onboard:${user.id}`, 40, 3600);
  const values = body.values && typeof body.values === 'object' ? body.values : {};
  await submitOnboarding(user, values, { ip: clientIp(req), userAgent: (req.headers.get('user-agent') || '').slice(0, 300) });
  return withState(user);
});

// Subscriptions ------------------------------------------------------------------------------------

// Public, so the price can be shown before sign-in. Rate-limited per IP.
route('GET', 'plan/quote', async (req) => {
  await rateLimit(`quote:${clientIp(req)}`, 120, 3600);
  return json({ ok: true, quote: await planQuote() });
});

route('POST', 'plan', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`plan:${user.id}`, 30, 3600);
  const period = oneOf(body.period, ['week', 'month'], 'Choose weekly or monthly.');
  if (stripeOn()) return withState(user, await startOnCard(user, 'plan', { period, cents: PLANS[period].usdCents }));
  const r = await subscribePlan(user, period, body.price);
  return withState(user, { charged: r.charged });
});

route('POST', 'subscriptions/renewal', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`renewal:${user.id}`, 60, 3600);
  const kind = oneOf(body.kind, ['plan', 'premium'], 'Invalid subscription.');
  const creatorId = kind === 'premium' ? id(body.pid, 'person') : null;
  await setAutoRenew(user, kind, creatorId, bool(body.on));
  return withState(user);
});

// Messages -----------------------------------------------------------------------------------------

route('POST', 'messages', async (req, _p, body) => {
  const { user } = await requireUser(req);
  const to = id(body.to, 'person');
  const msg = text(body.text, 500, { required: true, label: 'Message' });
  await rateLimit(`msg:${user.id}`, 40, 60, 'You’re sending messages too quickly. Wait a moment.');
  if (!(await canMessage(user.id, to))) {
    throw new HttpError(403, 'cannot_message', 'You can’t message this person yet.');
  }
  await q('insert into messages (sender_id, recipient_id, body) values ($1, $2, $3)', [user.id, to, msg]);
  return json({ ok: true, oid: to, thread: await threadFor(user.id, to) });
});

// Custom deliveries ----------------------------------------------------------------------------------

route('POST', 'deliveries', async (req, _p, body) => {
  const { user } = await requireUser(req);
  const purchaseId = id(body.purchaseId, 'request');
  const note = oneLine(body.note, 140, { label: 'Note' });
  await tx(async (c) => {
    const r = await c.query(`select id, buyer_id, refunded_at from purchases where id = $1 and seller_id = $2 and kind = 'custom' for update`, [purchaseId, user.id]);
    if (!r.rows.length) throw new HttpError(404, 'not_found', 'Request not found.');
    if (r.rows[0].refunded_at) throw bad('This request was refunded.', 'refunded');
    if (!r.rows[0].buyer_id) throw bad('The person who asked for this has deleted their account.');
    const d = await c.query('select 1 from deliveries where purchase_id = $1', [purchaseId]);
    if (d.rows.length) throw new HttpError(409, 'already_delivered', 'You already delivered this request.');
    const items = await claimItems(c, user.id, body.items, MAX_DELIVERY);
    await c.query('insert into deliveries (purchase_id, seller_id, buyer_id, note) values ($1, $2, $3, $4)', [purchaseId, user.id, r.rows[0].buyer_id, note]);
    await c.query('update payments set delivered_at = now() where purchase_id = $1', [purchaseId]);
    let pos = 0;
    for (const it of items) {
      if (it.id) {
        await c.query(
          `update media set placement = 'delivery', delivery_id = $3, position = $4, tier = 'public' where id = $1 and owner_id = $2`,
          [it.id, user.id, purchaseId, pos++]
        );
      } else {
        await c.query(
          `insert into media (id, owner_id, kind, seed, placement, delivery_id, position) values ($1, $2, 'art', $3, 'delivery', $4, $5)`,
          [newId('m_'), user.id, it.art, purchaseId, pos++]
        );
      }
    }
  });
  return withState(user);
});

// Safety -----------------------------------------------------------------------------------------------

route('POST', 'reports', async (req, _p, body) => {
  const { user } = await requireUser(req);
  await rateLimit(`report:${user.id}`, 20, 86400, 'You’ve sent a lot of reports today. Thank you — we’ll review them.');
  const target = id(body.uid, 'person');
  if (target === user.id) throw bad('You can’t report yourself.');
  const reason = oneOf(body.reason, REPORT_REASONS, 'Choose a reason.');
  const details = text(body.details, 500, { label: 'Details' });
  const r = await q('select 1 from users where id = $1', [target]);
  if (!r.rows.length) throw new HttpError(404, 'not_found', 'That account no longer exists.');
  await q('insert into reports (id, reporter_id, target_id, reason, details) values ($1, $2, $3, $4, $5)', [newId('r_'), user.id, target, reason, details]);
  return json({ ok: true });
});

route('POST', 'blocks', async (req, _p, body) => {
  const { user } = await requireUser(req);
  const target = id(body.uid, 'person');
  if (target === user.id) throw bad('You can’t block yourself.');
  if (bool(body.on)) {
    const r = await q('select 1 from users where id = $1', [target]);
    if (!r.rows.length) throw new HttpError(404, 'not_found', 'That account no longer exists.');
    await q('insert into blocks (blocker_id, blocked_id) values ($1, $2) on conflict do nothing', [user.id, target]);
  } else {
    await q('delete from blocks where blocker_id = $1 and blocked_id = $2', [user.id, target]);
  }
  return withState(user);
});

// Admin --------------------------------------------------------------------------------------------------

async function requireAdmin(req) {
  const s = await requireUser(req);
  if (!isAdmin(s.user)) throw new HttpError(403, 'forbidden', 'Admins only.');
  return s.user;
}

route('GET', 'admin/reports', async (req) => {
  await requireAdmin(req);
  const open = await q(
    `select r.id, r.reason, r.details, r.created_at, r.target_id, r.reporter_id,
            t.display_name as target_name, t.email as target_email, t.banned_at as target_banned,
            p.name as profile_name, p.city as profile_city, p.hidden_at,
            rep.display_name as reporter_name
       from reports r
       join users t on t.id = r.target_id
       left join profiles p on p.user_id = r.target_id
       left join users rep on rep.id = r.reporter_id
      where r.status = 'open'
      order by r.created_at desc limit 200`
  );
  const hidden = await q(
    `select p.user_id, p.name, p.city, p.hidden_at, u.banned_at from profiles p join users u on u.id = p.user_id
      where p.hidden_at is not null or u.banned_at is not null order by p.hidden_at desc nulls last limit 200`
  );
  const t = (d) => (d ? new Date(d).getTime() : 0);
  return json({
    ok: true,
    reports: open.rows.map((r) => ({
      id: r.id,
      reason: r.reason,
      details: r.details,
      at: t(r.created_at),
      target: r.target_id,
      targetName: r.profile_name || r.target_name,
      targetEmail: r.target_email,
      targetCity: r.profile_city || '',
      targetHidden: !!r.hidden_at,
      targetBanned: !!r.target_banned,
      reporter: r.reporter_id,
      reporterName: r.reporter_name || 'Deleted account',
    })),
    hidden: hidden.rows.map((h) => ({ uid: h.user_id, name: h.name, city: h.city, hiddenAt: t(h.hidden_at), banned: !!h.banned_at })),
  });
});

route('POST', 'admin/action', async (req, _p, body) => {
  const admin = await requireAdmin(req);
  const action = oneOf(body.action, ['dismiss', 'hide', 'unhide', 'ban', 'unban'], 'Invalid action.');
  if (action === 'dismiss') {
    const rid = id(body.reportId, 'report');
    await q(`update reports set status = 'dismissed', resolved_at = now() where id = $1 and status = 'open'`, [rid]);
    return json({ ok: true });
  }
  const target = id(body.uid, 'person');
  if (target === admin.id && (action === 'ban' || action === 'hide')) throw bad('You can’t do that to your own account.');
  await tx(async (c) => {
    if (action === 'hide') await c.query('update profiles set hidden_at = now() where user_id = $1', [target]);
    if (action === 'unhide') await c.query('update profiles set hidden_at = null where user_id = $1', [target]);
    if (action === 'ban') {
      await c.query('update users set banned_at = now() where id = $1', [target]);
      await c.query('update profiles set hidden_at = coalesce(hidden_at, now()) where user_id = $1', [target]);
      await c.query('delete from sessions where user_id = $1', [target]);
    }
    if (action === 'unban') {
      await c.query('update users set banned_at = null where id = $1', [target]);
      await c.query('update profiles set hidden_at = null where user_id = $1', [target]);
    }
    if (action === 'hide' || action === 'ban') {
      await c.query(`update reports set status = 'actioned', resolved_at = now() where target_id = $1 and status = 'open'`, [target]);
    }
  });
  return json({ ok: true });
});

// ---- dispatcher ----------------------------------------------------------------------------------------

const PG_CODES = {
  23505: [409, 'conflict', 'That already exists.'],
  23503: [400, 'invalid_reference', 'Something you referenced no longer exists.'],
  23514: [400, 'invalid', 'Some values aren’t allowed.'],
  22001: [400, 'invalid', 'A value is too long.'],
  '22P02': [400, 'invalid', 'A value isn’t valid.'],
};

function errorResponse(e) {
  if (e instanceof HttpError) {
    return json({ error: { code: e.code, message: e.message }, ...(e.extra || {}) }, e.status);
  }
  const mapped = e && e.code && PG_CODES[e.code];
  if (mapped) {
    console.warn('[api] db constraint', e.code, e.message);
    return json({ error: { code: mapped[1], message: mapped[2] } }, mapped[0]);
  }
  console.error('[api] unexpected error', e);
  return json({ error: { code: 'server_error', message: 'Something went wrong on our side. Try again.' } }, 500);
}

let lastEvents = 0;
function sweepEvents() {
  if (Date.now() - lastEvents < 60e3) return;
  lastEvents = Date.now();
  background(paymentsOpen().then((ok) => ok && retryEvents()), 'stripe event retries');
}

export async function dispatch(req, ctx) {
  try {
    const params = (ctx && ctx.params && (await ctx.params)) || {};
    const parts = Array.isArray(params.path) ? params.path : [];
    if (parts.some((p) => typeof p !== 'string' || p.length > 100)) throw new HttpError(404, 'not_found', 'Not found.');
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    let match = routes[`${method} ${parts.join('/')}`];
    let args = [];
    if (!match && parts.length === 2) {
      match = routes[`${method} ${parts[0]}`] && parts[0] === 'thread' ? routes[`${method} ${parts[0]}`] : null;
      args = [parts[1]];
    }
    if (!match) throw new HttpError(404, 'not_found', 'Not found.');
    let body = {};
    if (method !== 'GET') {
      checkOrigin(req);
      body = await readJson(req);
    }
    if (!hasDatabase() && !(method === 'GET' && parts.join('/') === 'session')) {
      throw new HttpError(503, 'setup_required', 'The database isn’t connected yet.');
    }
    if (hasDatabase()) {
      await ensureSchema();
      sweepRenewals();
      if (stripeOn()) sweepEvents();
      if (method === 'POST' && MONEY.has(parts.join('/'))) await requirePaymentsOpen();
    }
    return await match.fn(req, args, body);
  } catch (e) {
    return errorResponse(e);
  }
}

export { BLOB_ACCESS };
