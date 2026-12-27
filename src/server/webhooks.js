import { q } from './db.js';
import { background } from './http.js';
import { stripe, stripeMode } from './stripe.js';
import { refreshAccount } from './connect.js';
import { settle, moneyBack, refreshPayout, sendRefunds } from './payments.js';

// Three Stripe event destinations post to /webhook: snapshot events for the platform, snapshot events for
// connected accounts, and thin v2 events. Each has its own signing secret.
export const secrets = () => (process.env.STRIPE_WEBHOOK_SECRET || '').split(',').map((s) => s.trim()).filter(Boolean);

/** Returns the event if one of our secrets signed it, otherwise null. */
export function verify(raw, signature) {
  let thin;
  try {
    thin = JSON.parse(raw).object === 'v2.core.event';
  } catch (e) {
    return null;
  }
  for (const secret of secrets()) {
    try {
      const event = thin ? stripe().parseEventNotification(raw, signature, secret) : stripe().webhooks.constructEvent(raw, signature, secret);
      return !!event.livemode === (stripeMode() === 'live') ? event : null;
    } catch (e) {
      // signed with another secret, or not by Stripe
    }
  }
  return null;
}

/** Saves the event, then handles it after the response. An event that was already saved is ignored. */
export async function receive(event) {
  const object = event.object === 'event' ? event.data.object : event.related_object;
  const r = await q(
    `insert into stripe_events (id, type, object_id, account_id) values ($1, $2, $3, $4) on conflict (id) do nothing returning *`,
    [event.id, event.type, (object && object.id) || null, event.object === 'event' ? event.account || null : null]
  );
  if (r.rows[0]) background(handle(r.rows[0]), 'stripe event');
}

// Every handler reads the current object from Stripe, so late, repeated or reordered events do no harm.
async function handle(ev) {
  if (/^v2\.core\.account(\.updated$|\[requirements\]|\[configuration\.)/.test(ev.type)) await refreshAccount(ev.object_id);
  else if (ev.type === 'payment_intent.succeeded' || ev.type === 'payment_intent.payment_failed') await settle(ev.object_id);
  else if (ev.type === 'charge.refunded') await moneyBack(ev.object_id);
  else if (ev.type === 'charge.dispute.created') await moneyBack((await stripe().disputes.retrieve(ev.object_id)).charge, true);
  else if (/^payout\.(failed|paid)$/.test(ev.type) && ev.account_id) await refreshPayout(ev.object_id, ev.account_id);
  await q('update stripe_events set done_at = now() where id = $1', [ev.id]);
}

/** Tries again any event whose handler failed, and any refund still owed. */
export async function retryEvents() {
  await sendRefunds();
  const r = await q(
    `select * from stripe_events where done_at is null and created_at < now() - interval '1 minute' and created_at > now() - interval '7 days'
      order by created_at limit 50`
  );
  for (const ev of r.rows) await handle(ev).catch((e) => console.error('[stripe event] still failing', ev.type, ev.id, e && e.message));
}
