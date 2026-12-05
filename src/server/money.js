// All amounts are whole satoshis (1 BTC = 100,000,000 sats). Payments are demo-only: no bitcoin moves.
export const SATS_PER_BTC = 100_000_000;

export const PRICE_MIN = 1_000; // ₿0.00001
export const PRICE_MAX = 500_000; // ₿0.005 (premium unlock and message price)
export const CUSTOM_MAX = 1_000_000; // ₿0.01 (custom request price)
export const CUSTOM_DEFAULT = 25_000; // ₿0.00025
export const TOPUPS = [10_000, 25_000, 50_000, 100_000]; // ₿0.0001, ₿0.00025, ₿0.0005, ₿0.001
export const WALLET_CAP = 5_000_000; // ₿0.05 demo-wallet ceiling: room for the monthly premium account if BTC falls
export const TOPUP_MIN = 1_000; // any whole-sat top-up from ₿0.00001 up to the wallet cap
export const FEE = 0.2;

// Premium account for people who want to be collected: it unlocks the Available toggle.
// Priced in dollars and charged in bitcoin at the live BTC/USD rate when each period is paid.
export const PLANS = {
  week: { usdCents: 12_500, interval: '7 days' },
  month: { usdCents: 39_500, interval: '1 month' },
};
// Premium posts are a monthly subscription to one creator, at the creator's own price in sats.
export const PREMIUM_INTERVAL = '1 month';
// A plan quote the app shows may be charged if it is within 2% of the server's current price.
export const QUOTE_TOLERANCE = 0.02;

export const usdToSats = (usdCents, btcUsd) => Math.round((usdCents / 100 / btcUsd) * SATS_PER_BTC);

/** Seller's share of a sale, in sats. Must match the SQL in the payout route: floor(amount * 80 / 100). */
export const net = (sats) => Math.floor((sats * 80) / 100);

/** 12345 -> "₿0.00012345", 100000 -> "₿0.001". */
export function btc(sats) {
  const n = Math.round(Number(sats) || 0);
  const s = (Math.abs(n) / SATS_PER_BTC).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
  return (n < 0 ? '−' : '') + '₿' + s;
}
