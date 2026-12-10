# Collect

Full-screen profiles, one person at a time. Collectors browse, pin people (free), subscribe to premium posts (monthly), pay to message and request custom photos or videos. People who want to be collected set a profile photo and a full-screen background (photos or videos), post short updates of up to 280 characters with up to four photos or videos (public or premium), switch on Available (needs the premium account: $125/week or $395/month) to show on the map at their city and up to four more named places, deliver requests and see earnings.

**Prices in dollars, paid in bitcoin.** Prices are set and shown in US dollars (stored as whole cents). Every payment is converted to whole satoshis (1 BTC = 100,000,000 sats) at the live BTC/USD rate (`src/server/btcprice.js`: Coinbase, then Kraken, then CoinGecko) and charged from the bitcoin wallet; the app sends the amount it showed and the server accepts it within 2%. Balances and earnings are kept in sats. Limits live in `src/server/money.js`.

**Payments are demo-only.** Wallet top-ups, subscriptions, earnings and payouts are simulated; no bitcoin moves. Subscriptions renew automatically from the wallet (`src/server/subscriptions.js`).

## Stack

- Next.js 16 (App Router) on Vercel, Node 22
- Postgres (Neon via the Vercel Marketplace) with `pg`; the schema is created automatically on first request and six sample profiles are seeded
- Vercel Blob (private store) for photos and videos: browsers upload directly with presigned URLs; media is served with short-lived signed URLs
- Email one-time-code sign-in sent with Resend (`RESEND_API_KEY`, optional `EMAIL_FROM`), HttpOnly session cookies, rate limits, report/block, moderator tools

## Setup on Vercel

1. **Storage → Create Database → Neon** (free plan), connect it to this project. It adds `DATABASE_URL`.
2. **Storage → Create → Blob**, choose **Private** access, connect it to this project.
3. Optional: add `ADMIN_EMAILS` (comma-separated) to give those accounts the **Reports** screen (Me → Options → Reports).
4. Redeploy.

Optional env var `BLOB_ACCESS=public` if you use a public Blob store instead.

## Deploying

The Vercel project is connected to this repository. Every push to `main` builds and goes live in production; if a build fails, the previous deployment stays live.

## Layout

- `src/client/app.js` – the whole single-page UI (vanilla JS)
- `src/server/` – API: `routes.js` (all endpoints), `state.js`, `schema.js`, `auth.js`, `storage.js`, `db.js`
- `app/` – Next.js shell, `/terms`, `/privacy`, `app/api/[...path]/route.js`

## Tests

With local Postgres and the mock Blob server (`node tests/mock-blob.mjs`):

```bash
NEXT_PUBLIC_VERCEL_BLOB_API_URL=http://127.0.0.1:4555/api/blob npx next build
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/collect_test BLOB_READ_WRITE_TOKEN=vercel_blob_rw_localstore_secret123 VERCEL_BLOB_API_URL=http://127.0.0.1:4555/api/blob BLOB_TEST_CDN_ORIGIN=http://127.0.0.1:4555 ADMIN_EMAILS=admin@example.test npx next start -p 3100
BASE=http://127.0.0.1:3100 VERCEL_BLOB_API_URL=http://127.0.0.1:4555/api/blob node tests/api.test.mjs
BASE=http://127.0.0.1:3100 node tests/e2e.test.cjs
```
