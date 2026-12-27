import { q, tx } from './db.js';
import { HttpError, bad, background } from './http.js';
import { newId } from './auth.js';
import { PLANS, PREMIUM_INTERVAL, usdToSats, quoteOk, btc, usd } from './money.js';
import { btcUsd } from './btcprice.js';
import { stripeOn } from './stripe.js';
import { paymentsOpen } from './golive.js';
import { startPayment, chargeRenewal } from './payments.js';

// Two kinds of subscription, both priced in USD, paid from the demo wallet in sats at the live BTC rate
// of the day each period is charged, and renewed automatically:
//  - 'plan':    a person's premium account (weekly or monthly). It unlocks the Available toggle.
//               The platform keeps the payment.
//  - 'premium': a collector's monthly subscription to one creator's premium posts, at the creator's price.
//               Each charge is a purchase, so the creator earns it like any other sale.
// With card payments on, the same two are paid by card instead: see startOnCard and renewOnCard.
// A subscription gives access while current_period_end is in the future. When a period ends with
// auto_renew on, the next period is charged; if that is impossible the subscription ends with a reason.

const INTERVAL = { week: PLANS.week.interval, month: PLANS.month.interval };

export const priceUnavailable = () =>
  new HttpError(503, 'price_unavailable', 'We can’t get the bitcoin price right now. Try again in a minute.');

/**
 * The sats to charge for a USD price: the amount the app showed (`quoted`), if it is within the tolerance
 * of the price at `rate`. Throws 503 without a rate and 409 when the quote is out of date.
 */
export function chargeFor(usdCents, quoted, rate) {
  if (!rate) throw priceUnavailable();
  const exact = usdToSats(usdCents, rate.usd);
  const q = Number(quoted);
  if (!quoteOk(q, exact)) {
    throw new HttpError(409, 'price_changed', `The bitcoin price moved: ${usd(usdCents)} is now ${btc(exact)}. Check it and try again.`);
  }
  return q;
}

/** Live sats prices for both plan periods. */
export async function planQuote() {
  const rate = await btcUsd();
  if (!rate) throw priceUnavailable();
  const out = { btcUsd: rate.usd, at: rate.at };
  for (const [period, p] of Object.entries(PLANS)) out[period] = { usd: p.usdCents / 100, sats: usdToSats(p.usdCents, rate.usd) };
  return out;
}

const lockUser = (c, uid) => c.query('select balance_sats from users where id = $1 for update', [uid]);

async function debit(c, uid, sats) {
  const r = await c.query(
    'update users set balance_sats = balance_sats - $2 where id = $1 and balance_sats >= $2 returning balance_sats',
    [uid, sats]
  );
  return r.rows.length > 0;
}

async function findSub(c, uid, kind, creatorId) {
  const r = await c.query(
    `select *, current_period_end > now() as active from subscriptions
      where user_id = $1 and kind = $2 and coalesce(creator_id, '') = $3 for update`,
    [uid, kind, creatorId || '']
  );
  return r.rows[0] || null;
}

async function startOrExtend(c, existing, fields) {
  const { uid, kind, creatorId, period, priceSats, usdCents, interval } = fields;
  if (existing) {
    await c.query(
      `update subscriptions set period = $2, price_sats = $3, usd_cents = $4, auto_renew = true, ended_reason = null,
              current_period_end = greatest(current_period_end, now()) + $5::interval, updated_at = now()
        where id = $1`,
      [existing.id, period, priceSats, usdCents, interval]
    );
    return existing.id;
  }
  const id = newId('sub_');
  await c.query(
    `insert into subscriptions (id, user_id, kind, creator_id, period, price_sats, usd_cents, current_period_end)
     values ($1, $2, $3, $4, $5, $6, $7, now() + $8::interval)`,
    [id, uid, kind, creatorId || null, period, priceSats, usdCents, interval]
  );
  return id;
}

/**
 * Starts the premium account, or changes an active one. Changing the period or turning renewal back on
 * costs nothing now; the new choice applies from the next renewal.
 */
export async function subscribePlan(user, period, quotedSats) {
  if (!PLANS[period]) throw bad('Choose weekly or monthly.');
  const plan = PLANS[period];
  // The rate is read before the transaction so no network call happens while rows are locked.
  const rate = await btcUsd();
  return tx(async (c) => {
    await lockUser(c, user.id);
    const sub = await findSub(c, user.id, 'plan', null);
    if (sub && sub.active) {
      await c.query(
        `update subscriptions set period = $2, usd_cents = $3, auto_renew = true, ended_reason = null, updated_at = now() where id = $1`,
        [sub.id, period, plan.usdCents]
      );
      return { charged: false };
    }
    const quoted = chargeFor(plan.usdCents, quotedSats, rate);
    if (!(await debit(c, user.id, quoted))) throw new HttpError(402, 'insufficient_funds', 'Add funds to your wallet to continue.');
    await c.query(
      `insert into wallet_tx (id, user_id, kind, amount_sats, note, usd_cents) values ($1, $2, 'plan', $3, $4, $5)`,
      [newId('w_'), user.id, quoted, period, plan.usdCents]
    );
    await startOrExtend(c, sub, { uid: user.id, kind: 'plan', period, priceSats: quoted, usdCents: plan.usdCents, interval: plan.interval });
    return { charged: true };
  });
}

/**
 * Subscribes the buyer to a creator's premium posts for a month at `priceCents` (the creator's current
 * price), charging the quoted sats (see chargeFor). Runs inside the caller's transaction.
 * Returns the purchase id, or `already` when a subscription is active (nothing is charged then).
 */
export async function subscribePremium(c, buyerId, creatorId, priceCents, quoted, rate) {
  await lockUser(c, buyerId);
  const sub = await findSub(c, buyerId, 'premium', creatorId);
  if (sub && sub.active) {
    if (!sub.auto_renew) {
      await c.query(`update subscriptions set auto_renew = true, ended_reason = null, updated_at = now() where id = $1`, [sub.id]);
    }
    const last = await c.query(
      `select id from purchases where buyer_id = $1 and seller_id = $2 and kind = 'premium' order by created_at desc limit 1`,
      [buyerId, creatorId]
    );
    return { id: last.rows[0] ? last.rows[0].id : null, already: true };
  }
  const sats = chargeFor(priceCents, quoted, rate);
  if (!(await debit(c, buyerId, sats))) throw new HttpError(402, 'insufficient_funds', 'Add funds to your wallet to continue.');
  const pid = newId('p_');
  await c.query(
    `insert into purchases (id, buyer_id, seller_id, kind, amount_sats, usd_cents, renewal) values ($1, $2, $3, 'premium', $4, $5, false)`,
    [pid, buyerId, creatorId, sats, priceCents]
  );
  await startOrExtend(c, sub, { uid: buyerId, kind: 'premium', creatorId, period: 'month', priceSats: sats, usdCents: priceCents, interval: PREMIUM_INTERVAL });
  return { id: pid, already: false };
}

/**
 * Card version of subscribing. An active subscription changes for free: renewal comes back on, and a plan takes
 * the new period from its next renewal. Otherwise this starts the payment, and access begins once it succeeds.
 */
export async function startOnCard(user, kind, { creatorId = null, period = 'month', cents }) {
  const r = await q(
    `update subscriptions set auto_renew = true, ended_reason = null, updated_at = now(), period = $4,
            usd_cents = case when kind = 'plan' then $5 else usd_cents end
      where user_id = $1 and kind = $2 and coalesce(creator_id, '') = $3 and current_period_end > now() returning id`,
    [user.id, kind, creatorId || '', period, cents]
  );
  if (r.rows.length) return { already: true };
  return { already: false, pay: await startPayment(user, { kind, sellerId: creatorId, cents, period: kind === 'plan' ? period : null }) };
}

/** Cancel (on = false) or resume (on = true) renewal. Cancelling keeps access until the period ends. */
export async function setAutoRenew(user, kind, creatorId, on) {
  const r = await q(
    `update subscriptions set auto_renew = $4, ended_reason = case when $4 then null else 'canceled' end, updated_at = now()
      where user_id = $1 and kind = $2 and coalesce(creator_id, '') = $3 and current_period_end > now()
      returning id`,
    [user.id, kind, creatorId || '', on]
  );
  if (!r.rows.length) throw new HttpError(404, 'no_subscription', 'There’s no active subscription to change.');
}

/** True when the user's premium account is paid up. */
export async function hasActivePlan(uid) {
  const r = await q(`select 1 from subscriptions where user_id = $1 and kind = 'plan' and current_period_end > now()`, [uid]);
  return r.rows.length > 0;
}

// ---- renewals -----------------------------------------------------------------------------------

async function endSubscription(c, s, reason) {
  await c.query(`update subscriptions set auto_renew = false, ended_reason = $2, updated_at = now() where id = $1`, [s.id, reason]);
  if (s.kind === 'plan') await c.query(`update profiles set available_until = null where user_id = $1`, [s.user_id]);
  return true;
}

/** The dollar price of the next period, or the reason it can't renew. */
async function nextPrice(c, s) {
  const cents = Number(s.usd_cents);
  if (s.kind !== 'premium') return { cents };
  const p = await c.query(
    `select p.premium_price from profiles p join users u on u.id = p.user_id
      where p.user_id = $1 and p.hidden_at is null and u.banned_at is null
        and not exists (select 1 from blocks where (blocker_id = $1 and blocked_id = $2) or (blocker_id = $2 and blocked_id = $1))`,
    [s.creator_id, s.user_id]
  );
  if (!p.rows.length) return { reason: 'unavailable' };
  // A dollar price rise is never charged automatically: the subscriber has to agree to the new price.
  if (p.rows[0].premium_price > cents) return { reason: 'price_up' };
  return { cents: p.rows[0].premium_price };
}

async function renewOnCard(row) {
  const c = { query: q };
  const s = (await q('select * from subscriptions where id = $1 and auto_renew and current_period_end <= now()', [row.id])).rows[0];
  if (!s) return false;
  const { cents, reason } = await nextPrice(c, s);
  if (reason) return endSubscription(c, s, reason);
  const result = await chargeRenewal(s, cents);
  if (result === 'failed') return endSubscription(c, s, 'card_failed');
  return result === 'paid';
}

async function renewOne(row, rate) {
  return tx(async (c) => {
    await lockUser(c, row.user_id); // same lock order as every other wallet change: user, then subscription
    const r = await c.query(
      `select * from subscriptions where id = $1 and auto_renew and current_period_end <= now() for update skip locked`,
      [row.id]
    );
    const s = r.rows[0];
    if (!s) return false;
    const { cents, reason } = await nextPrice(c, s);
    if (reason) return endSubscription(c, s, reason);
    if (!rate) return false; // no bitcoin price yet: leave it due and try again on a later sweep
    const price = usdToSats(cents, rate.usd);
    if (!(await debit(c, s.user_id, price))) return endSubscription(c, s, 'insufficient_funds');
    if (s.kind === 'plan') {
      await c.query(
        `insert into wallet_tx (id, user_id, kind, amount_sats, note, usd_cents) values ($1, $2, 'plan', $3, $4, $5)`,
        [newId('w_'), s.user_id, price, s.period, cents]
      );
    } else {
      await c.query(
        `insert into purchases (id, buyer_id, seller_id, kind, amount_sats, usd_cents, renewal) values ($1, $2, $3, 'premium', $4, $5, true)`,
        [newId('p_'), s.user_id, s.creator_id, price, cents]
      );
    }
    // A late renewal starts its new period now rather than charging for time that already passed.
    await c.query(
      `update subscriptions set price_sats = $2, usd_cents = $4, current_period_end = greatest(current_period_end, now()) + $3::interval,
              ended_reason = null, updated_at = now() where id = $1`,
      [s.id, price, INTERVAL[s.period], cents]
    );
    return true;
  });
}

/** Renews (or ends) subscriptions whose period is over. With userId, only that person's, as payer or creator. */
export async function renewDue({ userId = null, limit = 25 } = {}) {
  const due = await q(
    `select id, user_id, kind from subscriptions
      where auto_renew and current_period_end <= now() ${userId ? 'and (user_id = $2 or creator_id = $2)' : ''}
      order by current_period_end limit $1`,
    userId ? [limit, userId] : [limit]
  );
  if (!due.rows.length || !(await paymentsOpen())) return 0;
  // Renewals may use a rate up to 6 hours old if every price source is down, and don't wait long for a refresh.
  const card = stripeOn();
  const rate = card ? null : await btcUsd({ maxStaleMs: 6 * 3600e3, waitMs: 1500 });
  let n = 0;
  for (const row of due.rows) {
    try {
      if (card ? await renewOnCard(row) : await renewOne(row, rate)) n++;
    } catch (e) {
      console.error('[subs] renewal failed', row.id, e && e.message);
    }
  }
  return n;
}

let lastSweep = 0;
/** Renews everyone's due subscriptions in the background, at most once a minute per server instance. */
export function sweepRenewals() {
  if (Date.now() - lastSweep < 60e3) return;
  lastSweep = Date.now();
  background(renewDue({ limit: 100 }), 'subscription renewals');
}
