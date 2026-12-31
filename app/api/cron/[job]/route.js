import crypto from 'node:crypto';
import { ensureSchema } from '../../../../src/server/schema.js';
import { json } from '../../../../src/server/http.js';
import { stripeOn } from '../../../../src/server/stripe.js';
import { paymentsOpen } from '../../../../src/server/golive.js';
import { payProviders } from '../../../../src/server/payments.js';
import { renewDue } from '../../../../src/server/subscriptions.js';
import { retryEvents } from '../../../../src/server/webhooks.js';
import { catchUpMembers } from '../../../../src/server/membership.js';

// Called by the schedules in vercel.json, which send CRON_SECRET.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const digest = (s) => crypto.createHash('sha256').update(s).digest();

export async function GET(req, ctx) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !crypto.timingSafeEqual(digest(req.headers.get('authorization') || ''), digest(`Bearer ${secret}`))) return json({ error: 'unauthorized' }, 401);
  const { job } = await ctx.params;
  if (job === 'members') {
    await catchUpMembers();
    console.log('[membership] asked closedcaptions.vip to catch up');
    return json({ ok: true });
  }
  if (!stripeOn()) return json({ ok: true, skipped: true });
  await ensureSchema();
  if (!(await paymentsOpen())) return json({ ok: true, skipped: true });
  await retryEvents();
  if (job === 'renewals') return json({ ok: true, renewed: await renewDue({ limit: 500 }) });
  if (job === 'payouts') {
    // The run's date in New York names the week, so running twice on one Friday pays once.
    const week = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
    return json({ ok: true, ...(await payProviders(week)) });
  }
  return json({ error: 'not found' }, 404);
}
