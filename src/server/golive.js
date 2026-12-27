import { q } from './db.js';
import { HttpError } from './http.js';
import { stripeMode } from './stripe.js';

// The first start with live keys makes the database live, for good. Everything bought or earned before that was
// play money, so it is copied to sandbox_archive and cleared: otherwise a test purchase would unlock real content
// and sandbox ids would be sent to live Stripe. Accounts, profiles, posts, pins and messages stay as they are.

const ARCHIVED = ['stripe_users', 'payments', 'payouts', 'stripe_events', 'subscriptions', 'purchases', 'wallet_tx'];

/** Runs inside the schema transaction, which holds a lock, so it happens once however many servers start. */
export async function goLive(c) {
  if (stripeMode() !== 'live') return;
  const r = await c.query(`insert into app_meta (key, value) values ('payments_live', now()::text) on conflict (key) do nothing returning key`);
  if (!r.rows.length) return;
  await c.query(`create table if not exists sandbox_archive (source text not null, data jsonb not null, archived_at timestamptz not null default now())`);
  for (const t of ARCHIVED) await c.query(`insert into sandbox_archive (source, data) select '${t}', to_jsonb(x) from ${t} x`);
  await c.query(`insert into sandbox_archive (source, data) select 'balances', jsonb_build_object('id', id, 'balance_sats', balance_sats) from users where balance_sats > 0`);
  // A delivered request keeps its photos and videos, but no longer counts as a sale.
  await c.query(`update purchases set refunded_at = coalesce(refunded_at, now()) where id in (select purchase_id from deliveries)`);
  await c.query(`delete from purchases where id not in (select purchase_id from deliveries)`);
  for (const t of ['stripe_users', 'payments', 'payouts', 'stripe_events', 'subscriptions', 'wallet_tx']) await c.query(`delete from ${t}`);
  await c.query('update users set balance_sats = 0 where balance_sats > 0');
  console.log('[stripe] payments are live; earlier test records are in sandbox_archive');
}

/** False when the database is live but this server has no live keys. Test cards and the demo wallet must not buy real things. */
export async function paymentsOpen() {
  if (stripeMode() === 'live') return true;
  return !(await q(`select 1 from app_meta where key = 'payments_live'`)).rows.length;
}

export async function requirePaymentsOpen() {
  if (!(await paymentsOpen())) throw new HttpError(503, 'payments_paused', 'Payments are paused right now. Try again later.');
}
