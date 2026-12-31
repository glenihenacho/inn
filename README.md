# innuendo.cc

Full-screen profiles, one person at a time. Clients browse, pin people (free), subscribe to premium posts (monthly), pay to message and request custom photos or videos. Providers set a profile photo and a full-screen background (photos or videos), post short updates of up to 280 characters with up to four photos or videos (public or premium), switch on Available (needs the premium account: $125/week or $395/month) to show on the map at their city and up to four more named places, deliver requests and see earnings.

**Prices in dollars, paid in bitcoin.** Prices are set and shown in US dollars (stored as whole cents). Every payment is converted to whole satoshis (1 BTC = 100,000,000 sats) at the live BTC/USD rate (`src/server/btcprice.js`: Coinbase, then Kraken, then CoinGecko) and charged from the bitcoin wallet; the app sends the amount it showed and the server accepts it within 2%. Balances and earnings are kept in sats. Limits live in `src/server/money.js`.

**Payments are demo-only.** Wallet top-ups, subscriptions, earnings and payouts are simulated; no bitcoin moves. Subscriptions renew automatically from the wallet (`src/server/subscriptions.js`).

**Card payments (Stripe).** With the Stripe keys set, the demo wallet is replaced by card payments. See [Stripe](#stripe).

## Stack

- Next.js 16 (App Router) on Vercel, Node 22
- Postgres (Neon via the Vercel Marketplace) with `pg`; the schema is created automatically on first request and six sample profiles are seeded
- Vercel Blob (private store) for photos and videos: browsers upload directly with presigned URLs; media is served with short-lived signed URLs
- Email one-time-code sign-in sent with Resend (`RESEND_API_KEY`, optional `EMAIL_FROM`), for members only (see [Who can sign in](#who-can-sign-in)), HttpOnly session cookies, rate limits, report/block, moderator tools

## Who can sign in

Only approved closedcaptions.vip applicants whose identity Stripe has verified, using the email on their application. That includes moderators (`ADMIN_EMAILS`) and accounts made before this rule.

Before sending a code, `src/server/membership.js` asks `https://www.closedcaptions.vip/api/member`. Vercel signs that request for this project (OIDC), so there's no key to set up. Keep **Settings → Security → Secure Backend Access with OIDC Federation** on. If the check can't be made, nobody gets a code. Everyone else sees the same reply as a member, so the sign-in page never reveals who is one.

### Welcome email

When an application succeeds, closedcaptions.vip calls `POST /api/members/welcome` with the member's email address, and this site emails them a prompt to sign in (`welcome` in `src/server/email.js`). Only the closedcaptions.vip project in production can call it; its IDs are in `src/server/membership.js`. Every day `/api/cron/members` asks closedcaptions.vip to look for anyone it missed. That needs `CRON_SECRET`, like the other scheduled jobs.

### Previews

closedcaptions.vip only answers production, so nobody can sign in on preview deployments. Membership is checked when a code is requested, not on every visit: someone already signed in stays signed in until they sign out or their session runs out.

## Setup on Vercel

1. **Storage → Create Database → Neon** (free plan), connect it to this project. It adds `DATABASE_URL`.
2. **Storage → Create → Blob**, choose **Private** access, connect it to this project.
3. Optional: add `ADMIN_EMAILS` (comma-separated) to give those accounts the **Reports** screen (Me → Options → Reports).
4. Redeploy.

Optional env var `BLOB_ACCESS=public` if you use a public Blob store instead.

## Stripe

Separate charges and transfers with Accounts v2. Providers are recipient accounts with no Stripe Dashboard, and set up payouts in the app.

- Clients pay for custom requests, subscriptions and message unlocks. Providers pay for the promotion subscription (premium account).
- Clients and providers add or replace their saved card under Me → Options → **Payment method**. It pays for subscription renewals and is offered first at checkout. Subscribing with another card saves that one instead.
- Every Friday at 3 PM New York time, `/api/cron/payouts` transfers 80% of each cleared sale and pays every provider's balance to their bank. Custom requests are included once delivered. `/api/cron/renewals` runs daily.
- Refund from the Stripe Dashboard. Refunds and disputes take the provider's share back with a transfer reversal, or from the next Friday run if their balance is too low.

Setup (start with sandbox keys; see `.env.example`):

1. In a Stripe sandbox, turn on Connect and finish the platform profile. Set the platform's own payouts to manual, so its balance can cover transfers.
2. Add three event destinations for `https://pay.closedcaptions.vip/webhook`, all on API version `2026-12-16.endive`:
   - Your account, snapshot: `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, `charge.dispute.created`
   - Connected accounts, snapshot: `payout.failed`, `payout.paid`
   - Your account, thin: `v2.core.account.updated`, `v2.core.account[requirements].updated`, `v2.core.account[configuration.recipient].capability_status_updated`
3. Set `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET` (the three signing secrets, comma-separated) and `CRON_SECRET`, then redeploy. A restricted secret key also needs write access to Customers, Setup Intents and Payment Methods for saved cards.

Going live: do steps 1 and 2 again in live mode, then replace both keys and all three signing secrets together and redeploy. The first start with live keys copies every sandbox and demo-wallet record to `sandbox_archive` and clears it (`src/server/golive.js`). Providers set up payouts again. From then on, a server without live keys refuses to take payments.

Code: `src/server/stripe.js` (client), `connect.js` (accounts), `payments.js` (charges, renewals, refunds, Friday run), `webhooks.js`; `src/client/card.js`.

## Deploying

The Vercel project is connected to this repository. Every push to `main` builds and goes live in production; if a build fails, the previous deployment stays live.

## Layout

- `src/client/app.js` – the whole single-page UI (vanilla JS)
- `src/server/` – API: `routes.js` (all endpoints), `state.js`, `schema.js`, `auth.js`, `storage.js`, `db.js`
- `app/` – Next.js shell, `/terms`, `/privacy`, `app/api/[...path]/route.js`

## Tests

`node tests/welcome.test.mjs` needs nothing running. For the rest, with local Postgres and the mock Blob server (`node tests/mock-blob.mjs`):

```bash
NEXT_PUBLIC_VERCEL_BLOB_API_URL=http://127.0.0.1:4555/api/blob npx next build
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/collect_test BLOB_READ_WRITE_TOKEN=vercel_blob_rw_localstore_secret123 VERCEL_BLOB_API_URL=http://127.0.0.1:4555/api/blob BLOB_TEST_CDN_ORIGIN=http://127.0.0.1:4555 MEMBER_CHECK_URL=http://127.0.0.1:4555/member ADMIN_EMAILS=admin@example.test npx next start -p 3100
BASE=http://127.0.0.1:3100 VERCEL_BLOB_API_URL=http://127.0.0.1:4555/api/blob node tests/api.test.mjs
BASE=http://127.0.0.1:3100 node tests/e2e.test.cjs
```

The Stripe tests also need `node tests/mock-stripe.mjs` and a server started with the variables listed at the top of `tests/stripe.test.mjs`:

```bash
BASE=http://127.0.0.1:3100 node tests/stripe.test.mjs
# the switch to live keys: node tests/live.test.mjs (needs an empty database)
BASE=http://127.0.0.1:3100 node tests/stripe-ui.test.cjs
```
