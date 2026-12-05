// Prices are set and shown in US dollars, stored as whole cents. Every payment is made in bitcoin: the
// dollar price is converted to whole satoshis (1 BTC = 100,000,000 sats) at the live BTC/USD rate when it
// is paid. Wallet balances, payments and earnings are kept in sats. Payments are demo-only: no bitcoin moves.
export const SATS_PER_BTC = 100_000_000;

export const PRICE_MIN = 100; // $1 (premium subscription per month, message unlock, custom request)
export const PRICE_MAX = 50_000; // $500 (premium subscription per month and message unlock)
export const CUSTOM_MAX = 100_000; // $1,000 (custom request)
export const CUSTOM_DEFAULT = 2_500; // $25
export const WALLET_CAP = 5_000_000; // ₿0.05 demo-wallet ceiling: room for the monthly premium account if BTC falls
export const TOPUP_MIN = 1_000; // ₿0.00001: any whole-sat top-up from here up to the wallet cap
export const FEE = 0.2;

// Premium account for people who want to be collected: it unlocks the Available toggle.
export const PLANS = {
  week: { usdCents: 12_500, interval: '7 days' },
  month: { usdCents: 39_500, interval: '1 month' },
};
// Premium posts are a monthly subscription to one creator, at the creator's own dollar price.
export const PREMIUM_INTERVAL = '1 month';
// A bitcoin amount the app showed may be charged if it is within 2% of the server's price at the live rate.
export const QUOTE_TOLERANCE = 0.02;

export const usdToSats = (usdCents, btcUsd) => Math.round((usdCents / 100 / btcUsd) * SATS_PER_BTC);
export const satsToUsdCents = (sats, btcUsd) => Math.round((Number(sats) / SATS_PER_BTC) * btcUsd * 100);
/** True when `quoted` sats is an acceptable payment for `exact` sats (within QUOTE_TOLERANCE). */
export const quoteOk = (quoted, exact) => Number.isInteger(quoted) && quoted > 0 && Math.abs(quoted - exact) <= exact * QUOTE_TOLERANCE;

/** Seller's share of a sale, in sats. Must match the SQL in the payout route: floor(amount * 80 / 100). */
export const net = (sats) => Math.floor((sats * 80) / 100);

/** 12345 -> "₿0.00012345", 100000 -> "₿0.001". */
export function btc(sats) {
  const n = Math.round(Number(sats) || 0);
  const s = (Math.abs(n) / SATS_PER_BTC).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
  return (n < 0 ? '−' : '') + '₿' + s;
}

/** 800 -> "$8", 799 -> "$7.99", 100000 -> "$1,000". */
export function usd(cents) {
  const n = Math.round(Number(cents) || 0);
  const s = (Math.abs(n) / 100).toLocaleString('en-US', { minimumFractionDigits: n % 100 ? 2 : 0, maximumFractionDigits: 2 });
  return (n < 0 ? '−' : '') + '$' + s;
}
