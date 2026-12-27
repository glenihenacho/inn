import { stripeOn } from '../../src/server/stripe.js';

export const metadata = { title: 'Terms of Use · innuendo.cc' };

export default function Terms() {
  const card = stripeOn(); // read when the site is built, so redeploy after adding the keys
  return (
    <div className="doc">
      <main>
        <div className="top">
          <a href="/">innuendo.cc</a>
          <a href="/privacy" style={{ fontSize: 15, fontWeight: 600 }}>Privacy</a>
        </div>
        <h1>Terms of Use</h1>
        <p className="upd">Last updated December 27, 2026</p>
        <p>These terms cover your use of innuendo.cc. By creating an account you agree to them. If you don’t agree, please don’t use innuendo.cc.</p>

        <h2>Who can use innuendo.cc</h2>
        <ul>
          <li>You must be at least 18 years old.</li>
          <li>You must be an approved Closed Captions member with a verified identity. Sign in with the email from your membership application.</li>
          <li>One person per account. Keep access to your email account secure: anyone who can read your sign-in codes can get into your innuendo.cc account.</li>
          <li>Use your real age and don’t pretend to be someone else.</li>
        </ul>

        <h2>Community rules</h2>
        <p>Everything you post, send or request must follow these rules. We may remove content or suspend accounts that don’t.</p>
        <ul>
          <li>No nudity or sexually explicit content, and no offering or asking for sexual services.</li>
          <li>Nothing involving anyone under 18, ever.</li>
          <li>Only post photos and videos you made or have the right to share, and only of people who agreed to it.</li>
          <li>No harassment, threats, hate, or sharing other people’s private information.</li>
          <li>No spam, scams, fake profiles or impersonation.</li>
          <li>Nothing illegal.</li>
        </ul>
        <p>Use <b>Report</b> on any profile or conversation to flag a problem, and <b>Block</b> to stop someone from seeing or messaging you.</p>

        <h2>Your content</h2>
        <p>You keep ownership of what you post. You give innuendo.cc permission to store it and show it to the people you choose: your profile photo, background photos and videos, and public posts to signed-in members, premium posts to people who subscribe to them, and custom deliveries to the person who requested them. You can delete posts at any time, and deleting your account removes them.</p>

        <h2>Subscriptions and payments</h2>
        {card ? (
          <>
            <p>Premium posts are a monthly subscription to each person, at the price they set. The premium account, which unlocks the Available toggle, costs $125 a week or $395 a month. Subscriptions renew automatically on your card at the end of each period. You can cancel renewal at any time and keep access until the period ends. If the payment fails, or a person raises their price, the subscription ends instead of renewing.</p>
            <p>Prices are in US dollars and payments are made by card through Stripe. innuendo.cc keeps 20% of each sale. Providers are sent the rest to their bank every Friday at 3 PM Eastern, once payments have cleared and custom requests have been delivered. If a payment is refunded or disputed, the provider’s share of it is taken back from their balance or a later payout.</p>
            <p>Payouts to providers are made through Stripe under the <a href="https://stripe.com/connect-account/legal/full">Stripe Connected Account Agreement</a>, which providers accept when they set up payouts.</p>
          </>
        ) : (
          <>
            <p>Premium posts are a monthly subscription to each person, at the dollar price they set. The premium account, which unlocks the Available toggle, costs $125 a week or $395 a month. Subscriptions renew automatically from your wallet balance at the end of each period, in bitcoin at the exchange rate when each period is charged. You can cancel renewal at any time and keep access until the period ends. If your balance is short at renewal, or a person raises their price, the subscription ends instead of renewing.</p>
            <p>Prices on innuendo.cc are set and shown in US dollars, and every payment is made in bitcoin (BTC) at the live BTC/USD exchange rate when you pay. The bitcoin amount is shown before you pay; if the rate moves more than 2% before you confirm, we ask you to check the new amount. Wallet balances and earnings are held in bitcoin, so their dollar value changes with the exchange rate. innuendo.cc currently runs in demo mode: wallet top-ups, subscriptions, paid messages, custom requests, earnings and payouts are simulated. No bitcoin is sent or received, no card is charged, and wallet balances and earnings have no cash value.</p>
          </>
        )}

        <h2>Meeting people</h2>
        <p>innuendo.cc doesn’t verify identities or run background checks. If you meet someone, meet in a public place, tell a friend where you’ll be, and leave if you feel unsafe. Map pins are illustrative and don’t show anyone’s real location. People on the premium account can add named places where they show on the map while Available; these are names they choose, not tracked locations.</p>

        <h2>Ending your account</h2>
        <p>You can delete your account any time from Me → Options → Account. We may suspend or remove accounts that break these terms or put others at risk.</p>

        <h2>No warranty</h2>
        <p>innuendo.cc is provided as is, without warranties of any kind. To the extent the law allows, we aren’t liable for indirect or consequential losses arising from your use of innuendo.cc or from other members’ conduct.</p>

        <h2>Changes</h2>
        <p>We may update these terms. If we make significant changes we’ll let you know in the app. Continuing to use innuendo.cc after changes means you accept them.</p>
      </main>
    </div>
  );
}
