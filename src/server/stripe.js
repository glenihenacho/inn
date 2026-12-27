import Stripe from 'stripe';
import { HttpError } from './http.js';

export const API_VERSION = '2026-12-16.endive';

const secretKey = () => process.env.STRIPE_SECRET_KEY || '';
export const publishableKey = () => process.env.STRIPE_PUBLISHABLE_KEY || '';

/** 'live' or 'test' when both keys are set and belong together, otherwise null. */
export function stripeMode() {
  const s = /^(?:sk|rk)_(live|test)_/.exec(secretKey()), p = /^pk_(live|test)_/.exec(publishableKey());
  return s && p && s[1] === p[1] ? s[1] : null;
}

/** Card payments are on only with a matching pair of keys. Without them the app keeps its demo wallet. */
export const stripeOn = () => stripeMode() !== null;

let client = null;
export function stripe() {
  if (!stripeOn()) throw new HttpError(503, 'payments_off', 'Card payments aren’t switched on.');
  // maxNetworkRetries retries connection errors with exponential backoff, reusing the idempotency key.
  // STRIPE_API_URL points the tests at a local stand-in.
  const url = process.env.STRIPE_API_URL ? new URL(process.env.STRIPE_API_URL) : null;
  client ||= new Stripe(secretKey(), {
    apiVersion: API_VERSION,
    maxNetworkRetries: 3,
    timeout: 20_000,
    telemetry: false,
    httpClient: Stripe.createFetchHttpClient(),
    ...(url ? { protocol: url.protocol.slice(0, -1), host: url.hostname, port: url.port } : {}),
  });
  return client;
}

/** Turns a Stripe error into what the person should see. Requests Stripe rejects are bugs, so they are logged. */
export function stripeError(e) {
  if (e instanceof HttpError) return e;
  if (e && e.type === 'StripeCardError') return new HttpError(402, 'card_error', e.message);
  if (e && (e.type === 'StripeConnectionError' || e.type === 'StripeAPIError' || e.type === 'StripeRateLimitError')) {
    return new HttpError(503, 'stripe_unavailable', 'We couldn’t reach the payment service. Try again in a minute.');
  }
  if (e && e.type) console.error('[stripe] request rejected', e.type, e.code, e.param, e.requestId, e.message);
  return e;
}
