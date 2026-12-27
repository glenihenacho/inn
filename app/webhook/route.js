import { ensureSchema } from '../../src/server/schema.js';
import { json } from '../../src/server/http.js';
import { stripeOn } from '../../src/server/stripe.js';
import { paymentsOpen } from '../../src/server/golive.js';
import { secrets, verify, receive } from '../../src/server/webhooks.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req) {
  if (!stripeOn() || !secrets().length) {
    console.error('[webhook] refused: Stripe keys or STRIPE_WEBHOOK_SECRET missing');
    return json({ error: 'not configured' }, 503);
  }
  const event = verify(await req.text(), req.headers.get('stripe-signature') || '');
  if (!event) return json({ error: 'invalid signature' }, 400);
  await ensureSchema();
  if (!(await paymentsOpen())) return json({ error: 'not configured' }, 503);
  await receive(event);
  return json({ received: true });
}
