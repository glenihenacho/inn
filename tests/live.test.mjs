// The switch from sandbox to live keys, against the mock Stripe API. No real live key is used.
// Run after `next build`, with an empty database: DATABASE_URL=postgres://… node tests/live.test.mjs
// Needs the mock Blob and Stripe servers. Takes the other server settings from the environment, as `next start` would.
import { spawn } from 'node:child_process';
import Stripe from 'stripe';
import pg from 'pg';

const MOCK = 'http://127.0.0.1:4555', STRIPE = 'http://127.0.0.1:4556', signer = new Stripe('sk_test_mock');
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const run = Date.now().toString(36), servers = [];
let passed = 0, failed = 0;
const eq = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) passed++; else { failed++; console.log('  ✗', name, JSON.stringify({ got, want })); } };
const count = async (t) => (await db.query(`select count(*)::int as n from ${t}`)).rows[0].n;

async function server(port, mode) {
  const keys = mode ? { STRIPE_SECRET_KEY: `sk_${mode}_mock`, STRIPE_PUBLISHABLE_KEY: `pk_${mode}_mock` } : { STRIPE_SECRET_KEY: '', STRIPE_PUBLISHABLE_KEY: '' };
  const p = spawn('node_modules/.bin/next', ['start', '-p', port], { stdio: 'ignore', detached: true, env: { ...process.env, ...keys, STRIPE_API_URL: STRIPE, STRIPE_WEBHOOK_SECRET: 'whsec_a', CRON_SECRET: 'cron-secret-for-tests' } });
  servers.push(p);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) { if (await fetch(base + '/api/session').then((r) => r.ok, () => false)) return base; await new Promise((f) => setTimeout(f, 250)); }
  throw new Error('server did not start');
}
class Client {
  cookie = '';
  async req(base, method, path, body) {
    const res = await fetch(`${base}/api/${path}`, { method, headers: { origin: base, 'content-type': 'application/json', cookie: this.cookie }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie'); if (set) this.cookie = set.split(';')[0];
    return { status: res.status, data: await res.json() };
  }
  async signup(base, name) {
    const email = `${name}-${run}@example.test`;
    await this.req(base, 'POST', 'auth/request-code', { email });
    const mails = await (await fetch(`${MOCK}/__emails?to=${encodeURIComponent(email)}`)).json();
    this.id = (await this.req(base, 'POST', 'auth/verify', { email, code: /(\d{6})/.exec(mails.at(-1).subject)[1], adult: true, terms: true, name })).data.state.me.id;
    return this;
  }
}
const setup = async (base, c) => { await c.req(base, 'POST', 'payouts/setup', {}); await c.req(base, 'POST', 'payouts/submit', { values: { 'identity.individual.given_name': 'Sam', 'identity.individual.surname': 'Lee', 'identity.attestations.terms_of_service.account': true, bank: `btok_${Math.random().toString(36).slice(2)}` } });
  return c.req(base, 'POST', 'payouts/submit', { values: { 'identity.individual.date_of_birth': '1901-01-01', 'identity.individual.id_numbers.us_ssn_last_4': '0000' } }); };
const buy = async (base, c, body) => {
  const r = await c.req(base, 'POST', 'purchases', body);
  if (!r.data.pay) { if (r.status !== 409) console.log('  purchase refused', r.status, JSON.stringify(r.data.error)); return r; }
  const id = (await db.query('select payment_intent from payments where id = $1', [r.data.pay.paymentId])).rows[0].payment_intent;
  await fetch(STRIPE + '/__pay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, card: 'ok' }) });
  return c.req(base, 'POST', 'payments/confirm', { paymentId: r.data.pay.paymentId });
};
const event = async (base, livemode) => {
  const payload = JSON.stringify({ id: `evt_${run}_${livemode}`, object: 'event', type: 'other', livemode, data: { object: { id: 'x' } } });
  return (await fetch(base + '/webhook', { method: 'POST', headers: { 'stripe-signature': signer.webhooks.generateTestHeaderString({ payload, secret: 'whsec_a' }) }, body: payload })).status;
};

try {
  const test = await server(3401, 'test');
  const seller = await new Client().signup(test, 'sam'), buyer = await new Client().signup(test, 'bo');
  await seller.req(test, 'PUT', 'profile', { name: 'Sam', age: 30, city: 'Austin', bio: 'x', interests: [], media: [{ art: 5 }], avatar: { art: 5 }, premiumPrice: 1000, msgPrice: 500, customOn: true, customPrice: 5000 });
  await setup(test, seller);
  const pid = seller.id, custom = { pid, kind: 'custom', price: 5000, note: 'A sunset photo please', mt: 'photo' };
  await buy(test, buyer, { pid, kind: 'premium', price: 1000 });
  await buy(test, buyer, { pid, kind: 'msg', price: 500 });
  await buy(test, buyer, custom);
  const done = (await db.query(`select id from purchases where kind = 'custom'`)).rows[0].id;
  eq('delivered in the sandbox', (await seller.req(test, 'POST', 'deliveries', { purchaseId: done, note: '', items: [{ art: 7 }] })).status, 200);
  await buy(test, buyer, { ...custom, note: 'A second one please' });
  const before = {}; for (const t of ['stripe_users', 'payments', 'subscriptions', 'purchases']) before[t] = await count(t);
  eq('sandbox records exist', before, { stripe_users: 2, payments: 4, subscriptions: 1, purchases: 4 });

  const [live] = await Promise.all([server(3402, 'live'), server(3403, 'live')]);
  for (const t of Object.keys(before)) eq(`${t} archived once`, await count(`sandbox_archive where source = '${t}'`), before[t]);
  eq('sandbox records cleared', [await count('stripe_users'), await count('payments'), await count('subscriptions'), await count('purchases')], [0, 0, 0, 1]);
  eq('people, profiles and the delivery stay', [await count(`users where not is_sample`), await count(`profiles where user_id = '${pid}'`), await count('deliveries')], [2, 1, 1]);
  let st = (await buyer.req(live, 'GET', 'state')).data;
  eq('nothing bought in the sandbox still unlocks', [st.subs.length, st.buys.map((b) => [b.kind, b.refunded])], [0, [['custom', true]]]);
  eq('the browser gets the live key', st.config.stripe, 'pk_live_mock');
  eq('messaging is locked again', (await buyer.req(live, 'POST', 'messages', { to: pid, text: 'hi' })).status, 403);
  eq('the provider sets up payouts again', [(await seller.req(live, 'GET', 'state')).data.payout.started, (await buy(live, buyer, custom)).status], [false, 409]);

  eq('test keys can’t take payments any more', (await buyer.req(test, 'POST', 'purchases', { pid, kind: 'msg', price: 500 })).data.error.code, 'payments_paused');
  eq('nor receive events', await event(test, false), 503);
  const none = await server(3404, null);
  eq('nor can the demo wallet', [(await buyer.req(none, 'POST', 'wallet/topup', { amount: 100000 })).status, (await buyer.req(none, 'POST', 'plan', { period: 'week', price: 1 })).status], [503, 503]);
  eq('only live events are accepted', [await event(live, true), await event(live, false)], [200, 400]);

  await setup(live, seller);
  eq('a live sale works', (await buy(live, buyer, { pid, kind: 'msg', price: 500 })).status, 200);
  const again = await server(3405, 'live');
  st = (await buyer.req(again, 'GET', 'state')).data;
  eq('and a restart keeps it', [st.buys.filter((b) => b.kind === 'msg' && !b.refunded).length, await count('payments'), await count('stripe_users')], [1, 1, 2]);
  eq('archive isn’t repeated', await count(`sandbox_archive where source = 'payments'`), 4);
} catch (e) { failed++; console.error(e); } finally {
  for (const p of servers) try { process.kill(-p.pid); } catch (e) { /* already stopped */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
await db.end();
process.exit(failed ? 1 : 0);
