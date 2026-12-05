// All amounts are whole satoshis (1 BTC = 100,000,000 sats). Payments are demo-only: no bitcoin moves.
export const SATS_PER_BTC = 100_000_000;

export const PRICE_MIN = 1_000; // ₿0.00001
export const PRICE_MAX = 500_000; // ₿0.005 (premium unlock and message price)
export const CUSTOM_MAX = 1_000_000; // ₿0.01 (custom request price)
export const CUSTOM_DEFAULT = 25_000; // ₿0.00025
export const TOPUPS = [10_000, 25_000, 50_000, 100_000]; // ₿0.0001, ₿0.00025, ₿0.0005, ₿0.001
export const WALLET_CAP = 1_000_000; // ₿0.01 demo-wallet ceiling
export const FEE = 0.2;

/** Seller's share of a sale, in sats. Must match the SQL in the payout route: floor(amount * 80 / 100). */
export const net = (sats) => Math.floor((sats * 80) / 100);

/** 12345 -> "₿0.00012345", 100000 -> "₿0.001". */
export function btc(sats) {
  const n = Math.round(Number(sats) || 0);
  const s = (Math.abs(n) / SATS_PER_BTC).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
  return (n < 0 ? '−' : '') + '₿' + s;
}
