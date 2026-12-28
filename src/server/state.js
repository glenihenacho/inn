import { q } from './db.js';
import { isAdmin } from './auth.js';
import { BLOB_ACCESS, mediaUrls, storageConfigured } from './storage.js';
import { FEE, PLANS } from './money.js';
import { renewDue } from './subscriptions.js';
import { btcUsd } from './btcprice.js';
import { stripeOn, publishableKey } from './stripe.js';
const FEED_LIMIT = 200;
const POSTS_SHOWN = 30; // newest posts per profile sent to the app
const THREAD_KEEP = 200;

const ms = (d) => (d ? new Date(d).getTime() : 0);
const sats = (v) => Math.round(Number(v) || 0); // bigint columns arrive as strings
const dollars = (cents) => (cents == null ? null : Number(cents) / 100);

function mediaOut(row, urls) {
  const t = row.kind === 'art' ? 'art' : row.kind;
  return {
    id: row.id,
    t,
    seed: row.seed || 0,
    at: ms(row.created_at),
    cap: row.caption || '',
    tier: row.tier,
    url: t === 'art' ? null : urls.get(row.id) || null,
  };
}

function lockedOut(row) {
  return { id: null, t: row.kind === 'art' ? 'art' : row.kind, seed: 0, at: ms(row.created_at), cap: '', tier: 'premium', url: null, locked: true };
}

/** A post as the viewer may see it: a premium post they haven't unlocked keeps only its date and how many photos or videos it has. */
function postOut(row, media, open) {
  if (!open) return { id: row.id, at: ms(row.created_at), tier: 'premium', text: '', locked: true, media: media.map(lockedOut) };
  return { id: row.id, at: ms(row.created_at), tier: row.tier, text: row.body || '', locked: false, media };
}

/** Everything the signed-in user's app needs, filtered to what they may see. */
export async function buildState(sessionUser) {
  const uid = sessionUser.id;
  // Settle this person's due renewals first (as subscriber or creator), so access and balances are current.
  try {
    await renewDue({ userId: uid });
  } catch (e) {
    console.error('[subs] renewals before state failed', e && e.message);
  }
  // The timestamp is taken before any reads, so a newer state always includes every earlier commit.
  const head = await q(
    `select (extract(epoch from clock_timestamp()) * 1000)::bigint as ts,
            u.id, u.email, u.display_name, u.role, u.seen_alerts_at, u.balance_sats, u.created_at
       from users u where u.id = $1`,
    [uid]
  );
  if (!head.rows.length) throw new Error('user vanished');
  const user = head.rows[0];
  const ts = user.ts;

  // The app shows dollar prices with their bitcoin amount at this rate. It doesn't wait long for a refresh,
  // and never more than 2.5 s even with no stored rate (payments then stay paused in the app until one arrives).
  const card = stripeOn();
  const rateP = card ? null : Promise.race([btcUsd({ waitMs: 300 }), new Promise((r) => setTimeout(r, 2500, null))]).catch(() => null);
  const [blocksR, myColR, colMeR, buysR, salesR, msgsR, readsR, walletR, delivR, subsR, subscribersR, payUserR, payoutsR, sentR] = await Promise.all([
    q('select blocker_id, blocked_id from blocks where blocker_id = $1 or blocked_id = $1', [uid]),
    q('select profile_id, created_at from collects where collector_id = $1', [uid]),
    q('select collector_id, created_at from collects where profile_id = $1', [uid]),
    q('select id, seller_id, kind, amount_sats, usd_cents, note, media_type, renewal, created_at, refunded_at from purchases where buyer_id = $1 order by created_at', [uid]),
    q('select id, buyer_id, kind, amount_sats, usd_cents, note, media_type, renewal, created_at, refunded_at from purchases where seller_id = $1 order by created_at', [uid]),
    q(
      `select id, sender_id, recipient_id, body, created_at from messages
        where sender_id = $1 or recipient_id = $1 order by id desc limit 4000`,
      [uid]
    ),
    q('select other_id, read_at from thread_reads where user_id = $1', [uid]),
    q('select kind, amount_sats, note, usd_cents, created_at from wallet_tx where user_id = $1 order by created_at desc limit 400', [uid]),
    q('select purchase_id, seller_id, buyer_id, note, created_at from deliveries where buyer_id = $1 or seller_id = $1', [uid]),
    q(
      `select kind, creator_id, period, price_sats, usd_cents, auto_renew, current_period_end, ended_reason, created_at,
              current_period_end > now() as active
         from subscriptions where user_id = $1 order by created_at`,
      [uid]
    ),
    q(
      `select count(*)::int as n from subscriptions where creator_id = $1 and kind = 'premium' and current_period_end > now()`,
      [uid]
    ),
    card ? q('select account_id, ready, payouts_ready, fields, payment_method, card from stripe_users where user_id = $1', [uid]) : { rows: [] },
    card ? q('select amount_cents, status, failure, created_at from payouts where user_id = $1 order by created_at desc limit 100', [uid]) : { rows: [] },
    card ? q(`select purchase_id, seller_cents, lost_cents, transfer_id, disputed from payments where seller_id = $1 and status = 'paid' and purchase_id is not null`, [uid]) : { rows: [] },
  ]);

  const iBlocked = new Set();
  const hidden = new Set(); // either direction
  for (const b of blocksR.rows) {
    if (b.blocker_id === uid) {
      iBlocked.add(b.blocked_id);
      hidden.add(b.blocked_id);
    } else hidden.add(b.blocker_id);
  }
  const visible = (id) => !!id && !hidden.has(id);

  // Messages grouped into threads.
  const threads = {};
  for (const m of msgsR.rows) {
    const other = m.sender_id === uid ? m.recipient_id : m.sender_id;
    if (!visible(other) || other === uid) continue;
    const list = threads[other] || (threads[other] = []);
    if (list.length < THREAD_KEEP) list.push({ id: Number(m.id), t: ms(m.created_at), m: m.body, me: m.sender_id === uid });
  }
  for (const k of Object.keys(threads)) threads[k].reverse();

  const interest = new Set([uid]);
  for (const r of myColR.rows) interest.add(r.profile_id);
  for (const r of buysR.rows) if (r.seller_id) interest.add(r.seller_id);
  for (const k of Object.keys(threads)) interest.add(k);

  const profR = await q(
    `select p.user_id, p.name, p.age, p.city, p.bio, p.interests, p.premium_price, p.msg_price, p.custom_on, p.custom_price,
            p.available_since, p.available_until, p.pos_x, p.pos_y, p.hidden_at, p.created_at, p.updated_at, u.is_sample,
            exists(select 1 from subscriptions s where s.user_id = p.user_id and s.kind = 'plan' and s.current_period_end > now()) as plan_active,
            exists(select 1 from stripe_users x where x.user_id = p.user_id and x.ready) as payable
       from profiles p join users u on u.id = p.user_id
      where u.banned_at is null
        and (p.user_id = $1 or p.hidden_at is null)
        and (p.user_id = any($2::text[])
             or p.user_id in (select user_id from profiles where hidden_at is null order by updated_at desc limit ${FEED_LIMIT}))`,
    [uid, [...interest]]
  );
  const profRows = profR.rows.filter((p) => p.user_id === uid || visible(p.user_id));
  const pids = profRows.map((p) => p.user_id);

  const delivRows = delivR.rows;
  const delivIds = delivRows.map((d) => d.purchase_id);

  const [mediaR, dmediaR, placesR, postsR, postCountR] = await Promise.all([
    pids.length
      ? q(
          `select m.id, m.owner_id, m.kind, m.pathname, m.url, m.seed, m.caption, m.tier, m.position, m.created_at, m.placement
             from media m
             left join profiles p on p.user_id = m.owner_id
            where m.owner_id = any($1::text[]) and (m.placement = 'profile' or (m.placement = 'avatar' and m.id = p.avatar_id))
            order by m.owner_id, m.position, m.created_at`,
          [pids]
        )
      : { rows: [] },
    delivIds.length
      ? q(
          `select id, owner_id, kind, pathname, url, seed, caption, tier, position, created_at, delivery_id
             from media where placement = 'delivery' and delivery_id = any($1::text[]) order by delivery_id, position`,
          [delivIds]
        )
      : { rows: [] },
    pids.length
      ? q('select id, user_id, name, pos_x, pos_y from profile_locations where user_id = any($1::text[]) order by created_at, id', [pids])
      : { rows: [] },
    pids.length
      ? q(
          `select id, owner_id, body, tier, created_at from (
             select id, owner_id, body, tier, created_at,
                    row_number() over (partition by owner_id order by created_at desc, id desc) as n
               from posts where owner_id = any($1::text[])) x
            where n <= ${POSTS_SHOWN} order by owner_id, created_at desc, id desc`,
          [pids]
        )
      : { rows: [] },
    pids.length
      ? q(
          `select owner_id, count(*) filter (where tier = 'public')::int as pub, count(*) filter (where tier = 'premium')::int as prem
             from posts where owner_id = any($1::text[]) group by owner_id`,
          [pids]
        )
      : { rows: [] },
  ]);
  const postIds = postsR.rows.map((r) => r.id);
  const pmediaR = postIds.length
    ? await q(
        `select id, owner_id, kind, pathname, url, seed, caption, tier, position, created_at, post_id
           from media where placement = 'post' and post_id = any($1::text[]) order by post_id, position`,
        [postIds]
      )
    : { rows: [] };

  // Premium posts are visible while the viewer's subscription to that creator is paid up.
  const unlockedPremium = new Set(subsR.rows.filter((x) => x.kind === 'premium' && x.active).map((x) => x.creator_id));
  const canSee = (row) => row.tier !== 'premium' || row.owner_id === uid || unlockedPremium.has(row.owner_id);
  const toSign = mediaR.rows.filter(canSee).concat(dmediaR.rows, pmediaR.rows.filter(canSee));
  const urls = await mediaUrls(toSign);

  const mediaBy = new Map();
  const avatarBy = new Map();
  for (const row of mediaR.rows) {
    if (row.placement === 'avatar') {
      avatarBy.set(row.owner_id, mediaOut(row, urls));
      continue;
    }
    const list = mediaBy.get(row.owner_id) || [];
    list.push(canSee(row) ? mediaOut(row, urls) : lockedOut(row));
    mediaBy.set(row.owner_id, list);
  }
  const pmediaBy = new Map();
  for (const row of pmediaR.rows) {
    const list = pmediaBy.get(row.post_id) || [];
    list.push(row);
    pmediaBy.set(row.post_id, list);
  }
  const postsBy = new Map();
  for (const row of postsR.rows) {
    const open = canSee(row);
    const media = (pmediaBy.get(row.id) || []).map((m) => (open ? mediaOut(m, urls) : m));
    const list = postsBy.get(row.owner_id) || [];
    list.push(postOut(row, media, open));
    postsBy.set(row.owner_id, list);
  }
  const postCount = new Map(postCountR.rows.map((r) => [r.owner_id, r]));
  const placesBy = new Map();
  for (const r of placesR.rows) {
    const list = placesBy.get(r.user_id) || [];
    list.push({ id: r.id, name: r.name, pos: { x: Number(r.pos_x), y: Number(r.pos_y) } });
    placesBy.set(r.user_id, list);
  }

  const profiles = profRows.map((p) => {
    // Available needs a paid-up premium account (sample profiles are exempt).
    const paid = p.is_sample || p.plan_active;
    const available = paid && !!p.available_until && ms(p.available_until) > Date.now();
    return {
    id: p.user_id,
    name: p.name,
    age: p.age,
    city: p.city,
    bio: p.bio,
    interests: p.interests || [],
    // Prices are US dollars in whole cents.
    premiumPrice: p.premium_price,
    msgPrice: p.msg_price,
    customOn: p.custom_on,
    customPrice: p.custom_price,
    // avatar: the profile photo; media: the full-screen background; posts: newest first, POSTS_SHOWN at most.
    avatar: avatarBy.get(p.user_id) || null,
    media: mediaBy.get(p.user_id) || [],
    posts: postsBy.get(p.user_id) || [],
    postCount: (postCount.get(p.user_id) || {}).pub || 0,
    premiumCount: (postCount.get(p.user_id) || {}).prem || 0,
    available,
    availableSince: ms(p.available_since),
    availableUntil: paid ? ms(p.available_until) : 0,
    sample: !!p.is_sample,
    payable: !card || !!p.payable,
    pos: { x: Number(p.pos_x), y: Number(p.pos_y) },
    // Extra places are shown to others only while the person is available; the owner always sees theirs.
    places: p.user_id === uid || available ? placesBy.get(p.user_id) || [] : [],
    createdAt: ms(p.created_at),
    updatedAt: ms(p.updated_at),
    hidden: p.user_id === uid ? !!p.hidden_at : false,
    };
  });

  const dmediaBy = new Map();
  for (const row of dmediaR.rows) {
    const list = dmediaBy.get(row.delivery_id) || [];
    list.push(mediaOut(row, urls));
    dmediaBy.set(row.delivery_id, list);
  }
  const delivTo = {};
  const delivBy = {};
  for (const d of delivRows) {
    const item = { at: ms(d.created_at), note: d.note || '', media: dmediaBy.get(d.purchase_id) || [] };
    if (d.buyer_id === uid) delivTo[d.purchase_id] = { ...item, pid: d.seller_id };
    if (d.seller_id === uid) delivBy[d.purchase_id] = { ...item, buyer: d.buyer_id };
  }

  const sentBy = new Map(sentR.rows.map((r) => [r.purchase_id, r]));
  const buys = buysR.rows.map((b) => ({
    id: b.id,
    kind: b.kind,
    pid: b.seller_id || null,
    at: ms(b.created_at),
    amount: sats(b.amount_sats),
    usd: dollars(b.usd_cents),
    note: b.note || '',
    mt: b.media_type,
    renewal: !!b.renewal,
    refunded: !!b.refunded_at,
  }));
  const sales = salesR.rows.map((s) => ({
    id: s.id,
    kind: s.kind,
    buyer: s.buyer_id || null,
    at: ms(s.created_at),
    amount: sats(s.amount_sats),
    usd: dollars(s.usd_cents),
    note: s.note || '',
    mt: s.media_type,
    renewal: !!s.renewal,
    refunded: !!s.refunded_at,
    // Card sales only: the provider's share in cents, and whether it has been sent to them yet.
    card: sentBy.has(s.id) ? { cents: sentBy.get(s.id).seller_cents - sentBy.get(s.id).lost_cents, sent: !!sentBy.get(s.id).transfer_id, disputed: sentBy.get(s.id).disputed } : null,
  }));

  const pair = (rows, key) => rows.filter((r) => visible(r[key])).map((r) => [r[key], ms(r.created_at)]);
  const collectors = pair(colMeR.rows, 'collector_id');

  // Display names for people without a visible profile (collectors, buyers, people who messaged).
  const known = new Set(pids);
  const need = new Set();
  const want = (id) => {
    if (id && !known.has(id) && id !== uid) need.add(id);
  };
  collectors.forEach(([id]) => want(id));
  sales.forEach((s) => want(s.buyer));
  buys.forEach((b) => want(b.pid));
  Object.keys(threads).forEach((k) => want(k));
  iBlocked.forEach((k) => want(k));
  const names = {};
  if (need.size) {
    // People with a profile are shown by their profile name everywhere, otherwise by their account name.
    const r = await q(
      'select u.id, coalesce(p.name, u.display_name) as name from users u left join profiles p on p.user_id = u.id where u.id = any($1::text[])',
      [[...need]]
    );
    for (const row of r.rows) names[row.id] = row.name;
  }

  const readAt = {};
  for (const r of readsR.rows) readAt[r.other_id] = ms(r.read_at);

  const topups = [];
  const payouts = [];
  const plans = [];
  for (const w of walletR.rows) {
    const item = { at: ms(w.created_at), amount: sats(w.amount_sats), usd: dollars(w.usd_cents) };
    if (w.kind === 'topup') topups.push(item);
    else if (w.kind === 'payout') payouts.push(item);
    else plans.push({ ...item, period: w.note });
  }

  const subs = subsR.rows
    .filter((x) => x.kind === 'plan' || visible(x.creator_id))
    .map((x) => ({
      kind: x.kind,
      pid: x.creator_id || null,
      period: x.period,
      price: sats(x.price_sats),
      usd: dollars(x.usd_cents),
      active: !!x.active,
      autoRenew: !!x.auto_renew,
      end: ms(x.current_period_end),
      reason: x.ended_reason || null,
      since: ms(x.created_at),
    }));

  const rate = await rateP;
  return {
    ts,
    me: {
      id: uid,
      name: user.display_name,
      email: user.email,
      isAdmin: isAdmin(user),
      createdAt: ms(user.created_at),
    },
    prefs: { role: user.role || null, seenAlertsAt: ms(user.seen_alerts_at), readAt },
    wallet: { balance: sats(user.balance_sats), topups: topups.reverse(), payouts: payouts.reverse(), plans: plans.reverse() },
    subs,
    savedCard: payUserR.rows[0] && payUserR.rows[0].payment_method ? { ...payUserR.rows[0].card, id: payUserR.rows[0].payment_method } : null,
    payout: card
      ? {
          started: !!(payUserR.rows[0] && payUserR.rows[0].account_id),
          ready: !!(payUserR.rows[0] && payUserR.rows[0].ready),
          bank: !!(payUserR.rows[0] && payUserR.rows[0].payouts_ready),
          fields: payUserR.rows[0] ? payUserR.rows[0].fields : [],
          list: payoutsR.rows.map((r) => ({ at: ms(r.created_at), cents: r.amount_cents, status: r.status, failure: r.failure || '' })),
        }
      : null,
    subscribers: subscribersR.rows[0] ? subscribersR.rows[0].n : 0,
    profiles,
    myCollects: myColR.rows.filter((r) => visible(r.profile_id)).map((r) => [r.profile_id, ms(r.created_at)]),
    collectors,
    buys,
    sales,
    delivTo,
    delivBy,
    threads,
    names,
    blocked: [...iBlocked],
    config: {
      storage: storageConfigured(),
      blobAccess: BLOB_ACCESS,
      fee: FEE,
      stripe: card ? publishableKey() : null, // set when payments are by card instead of the demo wallet
      currency: card ? 'USD' : 'BTC', // prices are in USD; payments, balances and earnings are in bitcoin
      btcUsd: rate ? { usd: rate.usd, at: rate.at } : null,
      plans: Object.fromEntries(Object.entries(PLANS).map(([k, v]) => [k, { usd: v.usdCents / 100 }])),
    },
  };
}
