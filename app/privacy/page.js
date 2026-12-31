import { stripeOn } from '../../src/server/stripe.js';

export const metadata = { title: 'Privacy Policy · innuendo.cc' };

export default function Privacy() {
  const card = stripeOn(); // read when the site is built, so redeploy after adding the keys
  return (
    <div className="doc">
      <main>
        <div className="top">
          <a href="/">innuendo.cc</a>
          <a href="/terms" style={{ fontSize: 15, fontWeight: 600 }}>Terms</a>
        </div>
        <h1>Privacy Policy</h1>
        <p className="upd">Last updated December 31, 2026</p>
        <p>This explains what innuendo.cc stores about you, who can see it, and how to delete it.</p>

        <h2>What we store</h2>
        <ul>
          <li><b>Account:</b> your name and email address. You sign in with one-time codes we email you, so there’s no password to store. Codes are kept only in scrambled (hashed) form and expire after 10 minutes.</li>
          <li><b>Membership:</b> when you ask for a code, we check with Closed Captions, which runs membership, that your email belongs to an approved member with a verified identity. We send it your email address and get back only yes or no. When your membership begins, Closed Captions gives us your email address so we can send you one welcome email. We don’t save it for anything else.</li>
          <li><b>Profile:</b> if you set one up, your display name, age, city, bio, interests, prices, the places you add for Available, your profile photo, and your background photos and videos.</li>
          <li><b>Posts:</b> the text, photos and videos you post, and whether each post is public or premium.</li>
          <li><b>Activity:</b> who you pin, your {card ? 'purchases and payouts' : 'demo purchases, top-ups and payouts'}, custom requests and deliveries, messages, blocks and reports.</li>
          {card && <li><b>Payments:</b> Stripe handles card payments and provider payouts. Card and bank numbers go straight to Stripe. We keep only your saved card’s brand, last four digits and expiry date, to show you which card it is. Identity details that providers enter for payouts pass through to Stripe, and we don’t keep them. See <a href="https://stripe.com/privacy">Stripe’s Privacy Policy</a>.</li>}
          <li><b>Security data:</b> your IP address is used briefly to limit sign-in and sign-up attempts.</li>
        </ul>

        <h2>Who can see what</h2>
        <ul>
          <li>Your profile, profile photo, background and public posts are visible to signed-in members.</li>
          <li>Premium posts are visible only to members who subscribe to them.</li>
          <li>Custom deliveries are visible only to you and the person who requested them.</li>
          <li>Messages are visible only to the two people in the conversation.</li>
          <li>Your name is shown to people you pin, message or buy from.</li>
          <li>Moderators reviewing a report can see the reported account’s profile and email address.</li>
        </ul>

        <h2>Photos and location</h2>
        <p>Photos you upload are re-saved in your browser before upload, which removes the location and camera details phones attach to them. Videos are uploaded as they are, so they may still contain that information. Map pins in innuendo.cc are illustrative and never show where anyone really is. innuendo.cc never reads your device’s location. Places you add for Available are names you type, and other people see them only while you’re available. You can remove them at any time.</p>

        <h2>Cookies</h2>
        <p>innuendo.cc uses one essential cookie to keep you signed in. {card && 'Stripe sets its own cookies on the card form to prevent fraud. '}There are no advertising or tracking cookies.</p>

        <h2>Where your data lives</h2>
        <p>innuendo.cc runs on Vercel. Account and activity data is kept in a Postgres database provided through Vercel, photos and videos are kept in Vercel Blob storage, and sign-in emails are sent through Resend.</p>

        <h2>Deleting your data</h2>
        <p>Delete your account any time from Me → Options → Account. This permanently removes your profile, photos, videos, posts, messages and pins. Records of {card ? '' : 'demo '}purchases between you and another member stay in that member’s history without your name.{card && ' Payment records are kept for refunds, disputes and payouts still owed.'}</p>

        <h2>Age</h2>
        <p>innuendo.cc is only for adults 18 and older. We remove accounts we learn belong to anyone younger.</p>

        <h2>Changes</h2>
        <p>If we change how we handle your information, we’ll update this page and let you know in the app.</p>
      </main>
    </div>
  );
}
