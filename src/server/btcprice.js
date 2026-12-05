import { q } from './db.js';
import { background } from './http.js';

// Live BTC/USD rate from public price APIs, tried in order. The last good rate is kept in memory and in
// app_meta, so a brief outage of every source can fall back to a recent rate.
const FRESH_MS = Number(process.env.BTC_USD_CACHE_MS || 60_000); // tests set 1 to see rate changes at once
const num = (v) => Number(v);
const SOURCES = [
  { url: 'https://api.coinbase.com/v2/prices/BTC-USD/spot', pick: (j) => num(j && j.data && j.data.amount) },
  {
    url: 'https://api.kraken.com/0/public/Ticker?pair=XBTUSD',
    pick: (j) => {
      const r = j && j.result && (j.result.XXBTZUSD || Object.values(j.result)[0]);
      return num(r && r.c && r.c[0]);
    },
  },
  { url: 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd', pick: (j) => num(j && j.bitcoin && j.bitcoin.usd) },
];
// Tests point BTC_USD_URL at a local mock that answers in the Coinbase format.
const sources = () => (process.env.BTC_USD_URL ? [{ url: process.env.BTC_USD_URL, pick: SOURCES[0].pick }] : SOURCES);
const sane = (v) => Number.isFinite(v) && v > 1_000 && v < 100_000_000;

let mem = null; // { usd, at }
let inflight = null;
let failedAt = 0;
const RETRY_MS = Math.min(10_000, FRESH_MS); // after every source failed, wait this long before trying again

async function fetchRate() {
  for (const s of sources()) {
    try {
      const res = await fetch(s.url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(4000), cache: 'no-store' });
      if (!res.ok) continue;
      const v = s.pick(await res.json());
      if (sane(v)) return v;
    } catch (e) {
      // try the next source
    }
  }
  return null;
}

/** One fetch at a time per server instance; resolves to the new { usd, at } or null. */
function refresh() {
  if (!inflight && Date.now() - failedAt < RETRY_MS) return Promise.resolve(null);
  if (!inflight) {
    inflight = fetchRate()
      .then((v) => {
        if (!v) {
          failedAt = Date.now();
          return null;
        }
        mem = { usd: v, at: Date.now() };
        q(
          `insert into app_meta (key, value) values ('btc_usd', $1) on conflict (key) do update set value = excluded.value`,
          [JSON.stringify(mem)]
        ).catch(() => {});
        return mem;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

async function cached() {
  if (mem) return mem;
  try {
    const r = await q(`select value from app_meta where key = 'btc_usd'`);
    const v = r.rows.length ? JSON.parse(r.rows[0].value) : null;
    if (v && sane(v.usd) && Number.isFinite(v.at)) mem = v;
  } catch (e) {
    // no cached rate
  }
  return mem;
}

/**
 * Current BTC/USD rate as { usd, at }, refreshed at most once a minute per server instance.
 * If every source fails, a stored rate up to maxStaleMs old is used; otherwise null.
 * With waitMs, a usable cached rate is returned if the refresh takes longer than that (the refresh
 * still finishes in the background). Payments wait for the refresh; the app's state does not.
 */
export async function btcUsd({ maxStaleMs = 15 * 60e3, waitMs = 0 } = {}) {
  if (mem && Date.now() - mem.at < FRESH_MS) return mem;
  const usable = (v) => !!v && Date.now() - v.at < maxStaleMs;
  const pending = refresh();
  if (waitMs > 0) {
    const c = await cached();
    if (usable(c)) {
      background(pending, 'btc price');
      const v = await Promise.race([pending, new Promise((r) => setTimeout(r, waitMs, null))]);
      return v || c;
    }
  }
  const v = await pending;
  if (v) return v;
  const c = await cached();
  if (usable(c)) return c;
  console.error('[btc] no BTC/USD rate available');
  return null;
}
