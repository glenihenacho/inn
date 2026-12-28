// Browser test of the card checkout, payout setup and earnings screens. Stripe.js is replaced by a small fake, so this
// covers our screens, not Stripe's form. Same server settings as tests/stripe.test.mjs.
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const BASE = process.env.BASE || 'http://127.0.0.1:3100', MOCK = 'http://127.0.0.1:4555', STRIPE = 'http://127.0.0.1:4556';
const SHOTS = process.env.SHOTS || path.join(__dirname, '..', 'test-results');
const run = Date.now().toString(36);
fs.mkdirSync(SHOTS, { recursive: true });
const problems = [];

const post = (path, body) => fetch(STRIPE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const FAKE = `window.Stripe = () => ({
  elements: ({ clientSecret }) => { window.__secret = clientSecret; return { create: () => { const on = {}; return { on: (k, f) => { on[k] = f; }, mount: (el) => { el.innerHTML = '<input id="fake-card" aria-label="Card number">'; setTimeout(() => on.ready && on.ready(), 50); } }; } }; },
  confirmPayment: async ({ elements, clientSecret, confirmParams }) => {
    if (!elements === !confirmParams.payment_method) throw new Error('pass either the form or a saved card');
    if (elements && document.querySelector('#fake-card').value === 'decline') return { error: { message: 'Your card was declined.' } };
    await window.__pay((clientSecret || window.__secret).split('_secret')[0], confirmParams.payment_method);
    return {};
  },
  confirmSetup: async () => {
    const n = document.querySelector('#fake-card').value;
    if (n === 'decline') return { error: { message: 'Your card was declined.' } };
    await window.__save(window.__secret.split('_secret')[0], n.slice(-4));
    return {};
  },
  createToken: async (type, d) => /^\\d{9}$/.test(d.routing_number) ? { token: { id: 'btok_ui_' + Math.random().toString(36).slice(2) } } : { error: { message: 'Routing number must have 9 digits.' } },
  _registerWrapper() {},
});`;

async function user(browser, name) {
  const email = `${name}-${run}@example.test`.toLowerCase();
  let cookie = '';
  const call = async (method, p, body) => {
    const r = await fetch(`${BASE}/api/${p}`, { method, headers: { origin: BASE, 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
    const c = r.headers.get('set-cookie');
    if (c) cookie = c.split(';')[0];
    const j = await r.json();
    if (!r.ok) throw new Error(`${p}: ${JSON.stringify(j)}`);
    return j;
  };
  await call('POST', 'auth/request-code', { email });
  const mails = await (await fetch(`${MOCK}/__emails?to=${encodeURIComponent(email)}`)).json();
  await call('POST', 'auth/verify', { email, code: /(\d{6})/.exec(mails.at(-1).subject)[1], adult: true, terms: true, name });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const [k, ...v] = cookie.split('=');
  await ctx.addCookies([{ name: k, value: v.join('='), url: BASE }]);
  await ctx.route('https://js.stripe.com/**', (r) => r.fulfill({ contentType: 'text/javascript', body: FAKE }));
  await ctx.exposeFunction('__pay', async (id, pm) => { await post('/__pay', { id, pm }); });
  await ctx.exposeFunction('__save', async (id, last4) => { await post('/__save', { id, last4 }); });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  page.on('response', (r) => { if (r.url().startsWith(BASE + '/api/') && r.status() >= 500) problems.push(`${name}: ${r.status()} ${r.url()}`); });
  return { page, call, email };
}
async function step(name, fn) {
  try { await fn(); console.log('  ✓', name); } catch (e) { console.log('  ✗', name, '\n   ', e.message.split('\n').slice(0, 6).join('\n    ')); throw e; }
}
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name + '.png') });

(async () => {
  const browser = await chromium.launch();
  await post('/__set', { card: 'ok', cleared: false });
  const a = await user(browser, 'Remy'), b = await user(browser, 'Bo');
  await a.call('POST', 'prefs', { role: 'collected' });
  await b.call('POST', 'prefs', { role: 'collector' });
  const pid = (await a.call('PUT', 'profile', { name: 'Remy', age: 30, city: 'Austin', bio: '', interests: [], media: [{ art: 5 }], avatar: { art: 5 }, premiumPrice: 1000, msgPrice: 500, customOn: true, customPrice: 5000 })).state.me.id;
  await a.call('POST', 'posts', { text: 'Premium hello', tier: 'premium', items: [] });
  const p = a.page, c = b.page;
  p.setDefaultTimeout(8000); c.setDefaultTimeout(8000);
  const openCustom = async () => {
    await c.goto(BASE);
    await c.locator(`.slide[data-pid="${pid}"] [data-act="profile"]`).first().click();
    await c.locator('.segc [data-v="Custom"], [data-act="set"][data-v="Custom"]').first().click();
    await c.locator('[data-act="custom"]').click();
  };
  try {
    await step('A client can’t pay before the provider is set up', async () => {
      await openCustom();
      await c.locator('.sheet .note').filter({ hasText: 'hasn’t finished setting up payments' }).waitFor();
      if (await c.locator('[data-act="creq"]').isEnabled()) throw new Error('button is enabled');
      if (/bitcoin|wallet/i.test(await c.locator('.sheet').innerText())) throw new Error('bitcoin wording left');
    });
    await step('Provider sets up payouts from Me', async () => {
      await p.goto(BASE);
      await p.locator('nav.tabs [data-v="me"]').click();
      await p.locator('[data-act="payouts"]').filter({ hasText: 'Set up' }).click();
      await p.locator('[data-act="payoutgo"]').click();
      await p.getByLabel('Legal first name').fill('Remy');
      await p.getByLabel('Legal last name').fill('Lee');
      await p.getByLabel('Date of birth').fill('1901-01-01');
      await p.getByLabel(/Last 4 digits of SSN/).fill('0000');
      await p.locator('.sheet .chk input').check();
      await p.getByLabel('Routing number').fill('123');
      await p.getByLabel('Account number').fill('000123456789');
      await shot(p, 'stripe-1-payout-form');
      await p.locator('[data-act="payoutsave"]').click();
      await p.locator('.sheet .err').filter({ hasText: '9 digits' }).waitFor();
      if (await p.getByLabel('Legal first name').inputValue() !== 'Remy') throw new Error('an error wiped the form');
      await p.getByLabel('Routing number').fill('110000000');
      await p.locator('[data-act="payoutsave"]').click();
      await p.locator('.sheet').filter({ hasText: 'You’re set up' }).waitFor();
      await shot(p, 'stripe-2-payout-ready');
      await p.locator('.sheet [data-act="close"]').click();
      await p.locator('[data-act="payouts"]').filter({ hasText: 'Every Friday' }).waitFor();
    });
    await step('Client pays for a custom request by card, after a decline', async () => {
      await openCustom();
      await c.locator('#cnote').fill('A sunset photo please');
      await c.locator('[data-act="creq"]').click();
      await c.locator('#fake-card').fill('decline');
      await c.waitForTimeout(300);
      await shot(c, 'stripe-3-checkout');
      if (!(await c.getByText('Charged by Closed Captions').isVisible())) throw new Error('the card form doesn’t say who charges');
      await c.getByRole('button', { name: 'Pay $50' }).click();
      await c.locator('.err').filter({ hasText: 'declined' }).waitFor();
      await c.locator('#fake-card').fill('4242');
      await c.getByRole('button', { name: 'Pay $50' }).click();
      await c.locator('.sheet').filter({ hasText: 'Request sent' }).waitFor();
      await shot(c, 'stripe-4-request-sent');
      await c.locator('.sheet .gh').click();
    });
    await step('Backing out of the card form buys nothing', async () => {
      await c.locator('[data-act="set"][data-v="Premium"]').first().click();
      await c.locator('[data-act="buy"][data-k="premium"]').first().click();
      await c.locator('[data-act="pay"]').click();
      await c.locator('#fake-card').waitFor();
      await c.keyboard.press('Escape');
      await c.locator('#fake-card').waitFor({ state: 'detached' });
      await c.locator('[data-act="pay"]').filter({ hasText: 'Subscribe for $10' }).waitFor();
      await c.locator('.sheet [data-act="close"]').click();
    });
    await step('Provider buys the promotion subscription by card', async () => {
      await p.locator('[data-act="plan"]').first().click();
      if (/bitcoin|wallet/i.test(await p.locator('.sheet').innerText())) throw new Error('bitcoin wording left');
      await p.locator('[data-act="pper"][data-v="week"]').click();
      await p.locator('[data-act="psub"]').click();
      await p.locator('#fake-card').fill('4242');
      await p.getByRole('button', { name: 'Pay $125' }).click();
      await p.locator('.sheet').filter({ hasText: 'Renews on your card' }).waitFor();
      await p.locator('.sheet [data-act="close"]').click();
    });
    await step('Earnings and payments pages show dollars only', async () => {
      await p.locator('[data-act="more"]').first().click();
      await p.locator('.menu [data-v="earnings"]').click();
      await p.locator('.li').filter({ hasText: 'requested a custom' }).filter({ hasText: '+$40' }).waitFor();
      await shot(p, 'stripe-5-earnings');
      await c.locator('[data-act="back"]').first().click();
      await c.locator('nav.tabs [data-v="me"]').click();
      await c.locator('.li').filter({ hasText: '−$50' }).waitFor();
      await c.locator('.rowb[data-v="wallet"]').click();
      await c.locator('h1').filter({ hasText: 'Payment method' }).waitFor();
      await shot(c, 'stripe-6-payments');
      for (const x of [p, c]) { const t = await x.locator('.view').last().innerText(); if (/bitcoin|₿|BTC|demo|withdraw/i.test(t)) throw new Error('old wording: ' + t.slice(0, 300)); }
    });
    await step('Client adds a payment method from Options', async () => {
      await c.locator('[data-act="back"]').first().click();
      const row = c.locator('.rowb[data-v="wallet"]');
      if (!/^Payment method\s+Add a card$/.test((await row.innerText()).trim())) throw new Error('Me says: ' + await row.innerText());
      await c.locator('[data-act="more"]').first().click();
      await c.waitForTimeout(300);
      await shot(c, 'stripe-7-options');
      await c.locator('.menu .li').filter({ hasText: 'Payment method' }).filter({ hasText: 'Add a card' }).click();
      await c.getByRole('button', { name: 'Add payment method' }).click();
      await c.locator('#fake-card').fill('decline');
      await c.waitForTimeout(300);
      await shot(c, 'stripe-8-add-card');
      await c.getByRole('button', { name: 'Save card' }).click();
      await c.locator('.err').filter({ hasText: 'declined' }).waitFor();
      await c.locator('#fake-card').fill('4000000000001111');
      await c.getByRole('button', { name: 'Save card' }).click();
      await c.locator('.card .big').filter({ hasText: 'Visa •••• 1111' }).waitFor();
      await c.getByText('Expires 04/2031').waitFor();
    });
    await step('And updates it, or backs out', async () => {
      await c.getByRole('button', { name: 'Update payment method' }).click();
      await c.locator('#fake-card').waitFor();
      await c.locator('.sheet .gh').click();
      await c.locator('.card .big').filter({ hasText: '1111' }).waitFor();
      await c.getByRole('button', { name: 'Update payment method' }).click();
      await c.locator('#fake-card').fill('4000000000002222');
      await c.getByRole('button', { name: 'Save card' }).click();
      await c.locator('.card .big').filter({ hasText: 'Visa •••• 2222' }).waitFor();
      await shot(c, 'stripe-9-payment-method');
      await c.locator('[data-act="back"]').first().click();
      await c.locator('.rowb[data-v="wallet"]').filter({ hasText: 'Visa •••• 2222' }).waitFor();
      await shot(c, 'stripe-10-me');
    });
    await step('Checkout offers the saved card, and another one', async () => {
      await openCustom();
      await c.locator('#cnote').fill('Another sunset photo');
      await c.locator('[data-act="creq"]').click();
      await c.locator('.pel').filter({ hasText: 'Visa •••• 2222' }).waitFor();
      await c.waitForTimeout(300);
      await shot(c, 'stripe-11-saved-checkout');
      await c.getByRole('button', { name: 'Use another card' }).click();
      await c.locator('#fake-card').waitFor();
      await c.locator('.pel .spin').waitFor({ state: 'detached' });
      await c.keyboard.press('Escape');
      await c.locator('[data-act="creq"]:not([disabled])').click();
      await c.getByRole('button', { name: 'Pay $50' }).click();
      await c.locator('.sheet').filter({ hasText: 'Request sent' }).waitFor();
    });
    await step('Subscriptions are listed under the saved card', async () => {
      await c.locator('.sheet .pri').click();
      await c.locator('[data-act="set"][data-v="Premium"]').first().click();
      await c.locator('[data-act="buy"][data-k="premium"]').first().click();
      await c.locator('[data-act="pay"]').click();
      await c.getByRole('button', { name: 'Pay $10' }).click();
      await c.locator('.sheet').filter({ hasText: 'You’re subscribed' }).waitFor();
      await c.goto(BASE);
      await c.locator('nav.tabs [data-v="me"]').click();
      await c.locator('.rowb[data-v="wallet"]').click();
      await c.locator('.li').filter({ hasText: 'Remy’s premium' }).waitFor();
      await c.locator('.card .big').filter({ hasText: 'Visa •••• 2222' }).waitFor();
      await shot(c, 'stripe-12-with-subscription');
    });
    if (problems.length) throw new Error(problems.join('\n'));
    console.log('\nAll card screens passed');
  } catch (e) {
    await shot(p, 'stripe-fail-provider'); await shot(c, 'stripe-fail-client');
    console.log(e.message.split('\n').slice(0, 8).join('\n'), problems);
    process.exitCode = 1;
  } finally { await browser.close(); }
})();
