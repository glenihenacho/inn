import { q, tx } from './db.js';
import { HttpError } from './http.js';
import { newId } from './auth.js';
import { stripe, stripeError } from './stripe.js';
import { refreshAccount, requireReady } from './connect.js';
import { PLANS, PREMIUM_INTERVAL } from './money.js';

// Separate charges and transfers. Every charge is made on the platform with the payment's id as its
// transfer_group. On Friday each provider is sent their share of the payments that have cleared, which is
// how the platform keeps its fee, and then the balance goes to their bank.

const RECURRING = ['premium', 'plan'];
const sellerShare = (cents) => Math.floor((cents * 80) / 100);

async function customerFor(uid) {
  const r = await q('select customer_id from stripe_users where user_id = $1', [uid]);
  if (r.rows[0] && r.rows[0].customer_id) return r.rows[0].customer_id;
  const c = await stripe().customers.create({}, { idempotencyKey: `customer_${uid}` });
  await q(
    `insert into stripe_users (user_id, customer_id) values ($1, $2)
     on conflict (user_id) do update set customer_id = coalesce(stripe_users.customer_id, excluded.customer_id)`,
    [uid, c.id]
  );
  return c.id;
}

/** What we keep of a saved card, to show which one it is. The number itself stays with Stripe. */
const cardInfo = (pm) => (pm.card ? { brand: pm.card.brand, last4: pm.card.last4, month: pm.card.exp_month, year: pm.card.exp_year } : { brand: pm.type });

/** Looks up a saved card's details. They are only for show, so a payment never fails for want of them. */
async function refreshCard(uid, method) {
  try {
    const pm = await stripe().paymentMethods.retrieve(method);
    await q('update stripe_users set card = $3 where user_id = $1 and payment_method = $2', [uid, method, cardInfo(pm)]);
  } catch (e) {
    console.warn('[stripe] card details not read', uid, e && e.code);
  }
}

const intentParams = (row, customer) => ({
  amount: row.amount_cents,
  currency: 'usd',
  customer,
  transfer_group: row.id,
  metadata: { payment_id: row.id },
});

/**
 * Starts a payment for something the caller has already priced and checked. Returns what the browser needs to
 * confirm it. Asking again within the hour returns the same unfinished payment, so a second tap can't pay twice.
 */
export async function startPayment(user, { kind, sellerId = null, cents, note = '', mt = 'photo', period = null }) {
  if (sellerId) await requireReady(sellerId);
  try {
    const open = await q(
      `select id, payment_intent from payments
        where user_id = $1 and kind = $2 and seller_id is not distinct from $3 and amount_cents = $4 and note = $5 and media_type = $6
          and period is not distinct from $7 and renewal_key is null and status <> 'paid' and payment_intent is not null
          and created_at > now() - interval '1 hour'
        order by created_at desc limit 1`,
      [user.id, kind, sellerId, cents, note, mt, period]
    );
    if (open.rows[0]) {
      const pi = await stripe().paymentIntents.retrieve(open.rows[0].payment_intent);
      if (pi.status === 'succeeded') return { paymentId: open.rows[0].id, done: true };
      if (pi.status !== 'canceled') return { paymentId: open.rows[0].id, clientSecret: pi.client_secret };
    }
    const id = newId('pay_');
    const row = { id, kind, amount_cents: cents };
    await q(
      `insert into payments (id, user_id, seller_id, kind, period, note, media_type, amount_cents, seller_cents)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, user.id, sellerId, kind, period, note, mt, cents, sellerId ? sellerShare(cents) : 0]
    );
    const pi = await stripe().paymentIntents.create(
      {
        ...intentParams(row, await customerFor(user.id)),
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        ...(RECURRING.includes(kind) ? { setup_future_usage: 'off_session' } : {}),
      },
      { idempotencyKey: id }
    );
    await q('update payments set payment_intent = $2 where id = $1', [id, pi.id]);
    return { paymentId: id, clientSecret: pi.client_secret };
  } catch (e) {
    throw stripeError(e);
  }
}

async function extendSubscription(c, row) {
  const interval = row.kind === 'plan' ? PLANS[row.period].interval : PREMIUM_INTERVAL;
  // A late renewal starts its period now rather than charging for time that already passed.
  await c.query(
    `insert into subscriptions (id, user_id, kind, creator_id, period, usd_cents, current_period_end)
     values ($1, $2, $3, $4, $5, $6, now() + $7::interval)
     on conflict (user_id, kind, coalesce(creator_id, '')) do update set
       period = excluded.period, usd_cents = excluded.usd_cents, price_sats = null, ended_reason = null, updated_at = now(),
       auto_renew = case when $8 then subscriptions.auto_renew else true end,
       current_period_end = greatest(subscriptions.current_period_end, now()) + $7::interval`,
    [newId('sub_'), row.user_id, row.kind, row.seller_id, row.kind === 'plan' ? row.period : 'month', row.amount_cents, interval, !!row.renewal_key]
  );
}

/**
 * Brings our record of a payment in line with Stripe's, and hands over what was bought once it has succeeded.
 * Safe to call any number of times: webhooks, the buyer's browser and renewals all end up here.
 */
export async function settle(intentId) {
  const pi = await stripe().paymentIntents.retrieve(intentId);
  let subscriber = null;
  const refund = await tx(async (c) => {
    const r = await c.query('select * from payments where payment_intent = $1 or id = $2 for update', [pi.id, (pi.metadata && pi.metadata.payment_id) || '']);
    const row = r.rows[0];
    if (!row) return null;
    if (row.status === 'paid') return row.refund_due ? row.id : null;
    const giveBack = async () => {
      await c.query('update payments set refund_due = true where id = $1', [row.id]);
      return row.id;
    };
    if (pi.status !== 'succeeded') {
      const err = pi.last_payment_error;
      if (err) await c.query(`update payments set status = 'failed', error = $2, payment_intent = $3 where id = $1`, [row.id, err.message || err.code, pi.id]);
      return null;
    }
    if (pi.amount_received !== row.amount_cents || pi.currency !== 'usd') throw new Error(`payment ${row.id} doesn’t match ${pi.id}`);
    await c.query(`update payments set status = 'paid', error = null, paid_at = now(), payment_intent = $2, charge_id = $3 where id = $1`, [
      row.id, pi.id, pi.latest_charge,
    ]);
    if (RECURRING.includes(row.kind) && pi.payment_method) {
      subscriber = row.user_id;
      // Subscribing saves the card. A renewal doesn't: the person may have chosen another card since.
      if (!row.renewal_key) await c.query('update stripe_users set payment_method = $2, card = null where user_id = $1 and payment_method is distinct from $2', [row.user_id, pi.payment_method]);
    }
    // If either account was deleted meanwhile there is nothing to hand over, so the money goes back.
    const people = [row.user_id, row.seller_id].filter(Boolean);
    const alive = await c.query('select id from users where id = any($1::text[]) for share', [people]);
    if (alive.rows.length !== people.length) return giveBack();
    if (row.kind === 'plan') {
      await c.query(`insert into wallet_tx (id, user_id, kind, note, usd_cents) values ($1, $2, 'plan', $3, $4)`, [newId('w_'), row.user_id, row.period, row.amount_cents]);
    } else {
      const pid = newId('p_');
      const ins = await c.query(
        `insert into purchases (id, buyer_id, seller_id, kind, usd_cents, note, media_type, renewal) values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict do nothing returning id`,
        [pid, row.user_id, row.seller_id, row.kind, row.amount_cents, row.note, row.media_type, !!row.renewal_key]
      );
      if (!ins.rows.length) return giveBack(); // already bought, for example in another tab
      await c.query('update payments set purchase_id = $2 where id = $1', [row.id, pid]);
    }
    if (RECURRING.includes(row.kind)) await extendSubscription(c, row);
    return null;
  });
  if (subscriber) await refreshCard(subscriber, pi.payment_method);
  if (refund) {
    await stripe().refunds.create({ payment_intent: pi.id }, { idempotencyKey: `refund_${refund}` });
    await q('update payments set refund_due = false where id = $1', [refund]);
  }
  return pi.status;
}

/** Sends back money for things that can no longer be handed over. */
export async function sendRefunds() {
  const r = await q('select id, payment_intent from payments where refund_due limit 50');
  for (const p of r.rows) await settle(p.payment_intent).catch((e) => console.error('[stripe] refund waiting', p.id, e && e.message));
}

/**
 * Before an account is deleted: undelivered custom requests, bought or sold, are refunded, and the saved card is
 * removed. What a provider has already earned is still paid out on Friday.
 */
export async function closeStripeUser(uid) {
  await q(`update payments set refund_due = true where (user_id = $1 or seller_id = $1) and kind = 'custom' and status = 'paid' and delivered_at is null and lost_cents = 0`, [uid]);
  const r = await q('select customer_id from stripe_users where user_id = $1', [uid]);
  if (!r.rows[0] || !r.rows[0].customer_id) return;
  await stripe().customers.del(r.rows[0].customer_id);
  await q('update stripe_users set customer_id = null, payment_method = null, card = null where user_id = $1', [uid]);
}

/** The buyer's browser says it finished. The answer comes from Stripe, not from the browser. */
export async function confirmPayment(user, paymentId) {
  const r = await q('select payment_intent from payments where id = $1 and user_id = $2', [paymentId, user.id]);
  if (!r.rows[0] || !r.rows[0].payment_intent) throw new HttpError(404, 'not_found', 'Payment not found.');
  try {
    const status = await settle(r.rows[0].payment_intent);
    const p = await q('select purchase_id from payments where id = $1', [paymentId]);
    return { status, purchaseId: p.rows[0].purchase_id };
  } catch (e) {
    throw stripeError(e);
  }
}

// ---- the saved card ------------------------------------------------------------------------------------

/** Starts saving a card without paying for anything. Returns what the browser needs to show the card form. */
export async function startCardSetup(user) {
  try {
    const si = await stripe().setupIntents.create(
      { customer: await customerFor(user.id), usage: 'off_session', allowed_payment_method_types: ['card'] },
      { idempotencyKey: newId('card_') }
    );
    return { setupId: si.id, clientSecret: si.client_secret };
  } catch (e) {
    throw stripeError(e);
  }
}

/** The browser says the card form is done. Stripe confirms it, then the card replaces the one saved before. */
export async function saveCard(user, setupId) {
  const gone = () => new HttpError(404, 'not_found', 'That card couldn’t be saved. Try again.');
  const who = await q('select customer_id from stripe_users where user_id = $1', [user.id]);
  const customer = who.rows[0] && who.rows[0].customer_id;
  if (!customer) throw gone();
  try {
    const si = await stripe().setupIntents.retrieve(setupId, { expand: ['payment_method'] });
    if (si.customer !== customer) throw gone();
    if (si.status !== 'succeeded') return { status: si.status };
    const pm = si.payment_method;
    if (!pm || pm.customer !== customer) throw gone(); // replaced by a newer card since
    const old = await tx(async (c) => {
      const r = await c.query('select payment_method from stripe_users where user_id = $1 for update', [user.id]);
      await c.query('update stripe_users set payment_method = $2, card = $3 where user_id = $1', [user.id, pm.id, cardInfo(pm)]);
      return r.rows[0] && r.rows[0].payment_method;
    });
    if (old && old !== pm.id) await stripe().paymentMethods.detach(old).catch((e) => console.warn('[stripe] old card not removed', user.id, e && e.code));
    return { status: si.status };
  } catch (e) {
    if (e && e.code === 'resource_missing') throw gone();
    throw stripeError(e);
  }
}

/** Charges the saved card for a subscription's next period. Returns 'paid', 'waiting' or 'failed'. */
export async function chargeRenewal(sub, cents) {
  const who = await q('select customer_id, payment_method from stripe_users where user_id = $1', [sub.user_id]);
  const { customer_id: customer, payment_method: method } = who.rows[0] || {};
  if (!customer || !method) return 'failed';
  if (sub.kind === 'premium') {
    const s = await q('select ready from stripe_users where user_id = $1', [sub.creator_id]);
    if (!s.rows[0] || !s.rows[0].ready) return 'failed';
  }
  // One payment per subscription period, however many times this runs.
  const key = `${sub.id}:${new Date(sub.current_period_end).toISOString()}`;
  await q(
    `insert into payments (id, user_id, seller_id, kind, period, amount_cents, seller_cents, renewal_key)
     values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (renewal_key) do nothing`,
    [newId('pay_'), sub.user_id, sub.creator_id, sub.kind, sub.period, cents, sub.creator_id ? sellerShare(cents) : 0, key]
  );
  const row = (await q('select * from payments where renewal_key = $1', [key])).rows[0];
  let intent = row.payment_intent;
  if (!intent) {
    try {
      const pi = await stripe().paymentIntents.create(
        { ...intentParams(row, customer), payment_method: method, off_session: true, confirm: true },
        { idempotencyKey: row.id }
      );
      intent = pi.id;
    } catch (e) {
      if (e.type !== 'StripeCardError') throw e; // left due, and tried again on the next sweep
      await q(`update payments set status = 'failed', error = $2 where id = $1 and status <> 'paid'`, [row.id, e.message]);
      return 'failed';
    }
  }
  const status = await settle(intent);
  return status === 'succeeded' ? 'paid' : status === 'processing' ? 'waiting' : 'failed';
}

// ---- refunds and disputes ------------------------------------------------------------------------------

/** Takes back from the provider whatever they were sent beyond their share of the money we still hold. */
async function recover(paymentId) {
  const row = (await q('select * from payments where id = $1', [paymentId])).rows[0];
  if (!row || !row.transfer_id) return;
  const t = await stripe().transfers.retrieve(row.transfer_id);
  const over = t.amount - t.amount_reversed - Math.max(0, row.seller_cents - row.lost_cents);
  let reversed = t.amount_reversed;
  if (over > 0) {
    try {
      await stripe().transfers.createReversal(row.transfer_id, { amount: over }, {
        idempotencyKey: `reversal_${row.id}_${reversed}_${over}_${row.reversal_tries}`,
      });
    } catch (e) {
      // Stripe answers a repeated key with the same refusal, so a refused reversal needs a new key next time.
      if (e.type === 'StripeInvalidRequestError') await q('update payments set reversal_tries = $2 where id = $1', [row.id, row.reversal_tries + 1]);
      throw e;
    }
    reversed += over;
  }
  await q('update payments set reversed_cents = $2 where id = $1', [row.id, reversed]);
}

/** Records money returned to a buyer, by refund or dispute, and passes the provider's part on to them. */
export async function moneyBack(chargeId, disputed = false) {
  const ch = await stripe().charges.retrieve(chargeId);
  if (!ch.payment_intent) return;
  await settle(ch.payment_intent); // in case this arrived before the payment itself
  const r = await q('update payments set disputed = disputed or $2 where payment_intent = $1 returning *', [ch.payment_intent, disputed]);
  const row = r.rows[0];
  if (!row) return;
  const back = row.disputed ? row.amount_cents : ch.amount_refunded;
  await q('update payments set lost_cents = $2 where id = $1', [row.id, Math.ceil((row.seller_cents * back) / row.amount_cents)]);
  if (back >= row.amount_cents) {
    const newer = await q(
      `select 1 from payments where user_id = $1 and kind = $2 and seller_id is not distinct from $3 and status = 'paid' and paid_at > $4 limit 1`,
      [row.user_id, row.kind, row.seller_id, row.paid_at]
    );
    if (row.purchase_id) await q('update purchases set refunded_at = coalesce(refunded_at, now()) where id = $1', [row.purchase_id]);
    // Refunding an older month leaves the current one alone. A dispute always ends the subscription.
    if (RECURRING.includes(row.kind) && (row.disputed || !newer.rows.length)) {
      await q(
        `update subscriptions set auto_renew = false, ended_reason = 'refunded', current_period_end = least(current_period_end, now()), updated_at = now()
          where user_id = $1 and kind = $2 and coalesce(creator_id, '') = $3`,
        [row.user_id, row.kind, row.seller_id || '']
      );
    }
  }
  try {
    await recover(row.id);
  } catch (e) {
    // Usually the provider has already been paid out. The platform covers it until the next Friday run.
    console.warn('[stripe] reversal waiting for balance', row.id, e && e.code);
  }
}

// ---- the Friday run ------------------------------------------------------------------------------------

/** Pays every provider: each cleared sale is transferred, then the whole balance goes to their bank. */
export async function payProviders(week) {
  const r = await q(
    `select distinct s.user_id, s.account_id from stripe_users s join payments p on p.seller_id = s.user_id
      where s.account_id is not null and p.status = 'paid'`
  );
  const out = { paid: 0, failed: 0 };
  const queue = [...r.rows];
  const worker = async () => {
    for (let who; (who = queue.shift()); ) {
      try {
        if (await payProvider(who, week)) out.paid++;
      } catch (e) {
        out.failed++;
        console.error('[payouts] provider failed', who.user_id, e && e.type, e && e.message);
      }
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
  return out;
}

async function payProvider({ user_id: uid, account_id: account }, week) {
  const { ready, payouts } = await refreshAccount(account);
  if (!ready || !payouts) return false;
  // A custom request is paid once it has been delivered.
  const sales = await q(
    `select p.* from payments p
      where p.seller_id = $1 and p.status = 'paid' and p.transfer_id is null and p.seller_cents > p.lost_cents
        and (p.kind <> 'custom' or p.delivered_at is not null) and not p.refund_due
      order by p.paid_at`,
    [uid]
  );
  for (const p of sales.rows) {
    const ch = await stripe().charges.retrieve(p.charge_id, { expand: ['balance_transaction'] });
    if (!ch.balance_transaction || ch.balance_transaction.available_on * 1000 > Date.now()) continue; // clears by a later Friday
    // The amount is fixed before the first attempt, so a retry asks Stripe for exactly the same transfer.
    const fixed = await q('update payments set transfer_cents = coalesce(transfer_cents, seller_cents - lost_cents) where id = $1 returning transfer_cents', [p.id]);
    const t = await stripe().transfers.create(
      { amount: fixed.rows[0].transfer_cents, currency: 'usd', destination: account, transfer_group: p.id, source_transaction: p.charge_id },
      { idempotencyKey: `transfer_${p.id}` }
    );
    await q('update payments set transfer_id = $2 where id = $1', [p.id, t.id]);
  }
  // Refunds and disputes that couldn't be taken back earlier come out of this week's money.
  const owed = await q(
    'select id from payments where seller_id = $1 and transfer_id is not null and seller_cents - lost_cents < transfer_cents - reversed_cents',
    [uid]
  );
  for (const p of owed.rows) await recover(p.id).catch((e) => console.warn('[stripe] reversal still waiting', p.id, e && e.code));

  const balance = await stripe().balance.retrieve({}, { stripeAccount: account });
  const cents = (balance.available.find((x) => x.currency === 'usd') || { amount: 0 }).amount;
  let row = (await q('select * from payouts where account_id = $1 and week = $2', [account, week])).rows[0];
  if (!row) {
    if (cents <= 0) return false;
    row = (await q(
      `insert into payouts (id, user_id, account_id, week, amount_cents) values ($1, $2, $3, $4, $5)
       on conflict (account_id, week) do update set week = excluded.week returning *`,
      [newId('po_'), uid, account, week, cents]
    )).rows[0];
  }
  if (row.payout_id) return false; // this week is done
  let po;
  try {
    po = await stripe().payouts.create(
      { amount: row.amount_cents, currency: 'usd', metadata: { payout_id: row.id } },
      { stripeAccount: account, idempotencyKey: row.id }
    );
  } catch (e) {
    // Refused outright: the money stays in their balance and goes out next Friday.
    if (e.type === 'StripeInvalidRequestError') await q(`update payouts set status = 'failed', failure = $2 where id = $1`, [row.id, e.message]);
    throw e;
  }
  await q('update payouts set payout_id = $2, status = $3 where id = $1', [row.id, po.id, po.status]);
  return true;
}

export async function refreshPayout(payoutId, account) {
  const po = await stripe().payouts.retrieve(payoutId, {}, { stripeAccount: account });
  await q('update payouts set status = $2, failure = $3 where payout_id = $1 or id = $4', [po.id, po.status, po.failure_message || null, (po.metadata && po.metadata.payout_id) || '']);
  if (po.status === 'failed') await refreshAccount(account); // the bank account is now disabled, so Stripe asks for a new one
}
