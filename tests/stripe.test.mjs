// Card payments, provider payouts and webhooks, against the mock Stripe API (tests/mock-stripe.mjs).
// Run: BASE=http://127.0.0.1:3100 DATABASE_URL=postgres://… node tests/stripe.test.mjs
// The server needs STRIPE_API_URL=http://127.0.0.1:4556, STRIPE_SECRET_KEY=sk_test_mock, STRIPE_PUBLISHABLE_KEY=pk_test_mock,
// STRIPE_WEBHOOK_SECRET=whsec_a,whsec_b,whsec_c and CRON_SECRET=cron-secret-for-tests.
import Stripe from 'stripe';
import pg from 'pg';

const BASE = process.env.BASE || 'http://127.0.0.1:3100', MOCK = 'http://127.0.0.1:4555', STRIPE = 'http://127.0.0.1:4556';
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const signer = new Stripe('sk_test_mock');
const run = Date.now().toString(36);
let passed = 0;
const failures = [];
const check = (name, cond, info) => { if (cond) passed++; else { failures.push(name); console.log('  ✗', name, info === undefined ? '' : JSON.stringify(info).slice(0, 400)); } };
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), { got, want });

const mock = async (path, body) => (await fetch(STRIPE + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})).json();
const calls = (path) => mock('/__calls?path=' + encodeURIComponent(path));
const one = async (sql, p) => (await db.query(sql, p)).rows[0];

class Client {
  cookie = '';
  async req(method, path, body) {
    const res = await fetch(BASE + '/api/' + path, { method, headers: { origin: BASE, 'content-type': 'application/json', cookie: this.cookie }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    const data = await res.json();
    if (data.state) this.state = data.state;
    return { status: res.status, data };
  }
  post(path, body = {}) { return this.req('POST', path, body); }
  async refresh() { this.state = (await this.req('GET', 'state')).data; return this.state; }
  async signup(name) {
    const email = `${name}-${run}@example.test`.toLowerCase();
    await this.post('auth/request-code', { email });
    const mails = await (await fetch(`${MOCK}/__emails?to=${encodeURIComponent(email)}`)).json();
    const code = /(\d{6})/.exec(mails.at(-1).subject)[1];
    const r = await this.post('auth/verify', { email, code, adult: true, terms: true, name });
    if (r.status !== 200) throw new Error('signup failed ' + JSON.stringify(r.data));
    this.id = this.state.me.id;
    return this;
  }
}

let evn = 0;
async function webhook(type, object, { account, secret = 'whsec_a', thin = false, livemode = false, id = `evt_${run}_${++evn}` } = {}) {
  const payload = JSON.stringify(thin
    ? { id, object: 'v2.core.event', type, created: new Date().toISOString(), livemode, related_object: { id: object.id, type: 'v2.core.account', url: `/v2/core/accounts/${object.id}` } }
    : { id, object: 'event', type, livemode, account, api_version: '2026-12-16.endive', data: { object } });
  const header = signer.webhooks.generateTestHeaderString({ payload, secret });
  const res = await fetch(BASE + '/webhook', { method: 'POST', headers: { 'stripe-signature': header }, body: payload });
  for (let i = 0; res.status === 200 && i < 40; i++) {
    const r = await one('select done_at from stripe_events where id = $1', [id]);
    if (r && r.done_at) break;
    await new Promise((f) => setTimeout(f, 50));
  }
  return { status: res.status, id };
}
const cron = async (job, secret = 'cron-secret-for-tests') => { const r = await fetch(`${BASE}/api/cron/${job}`, { headers: { authorization: `Bearer ${secret}` } }); return { status: r.status, data: await r.json() }; };
const nextWeek = () => db.query(`update payouts set week = week - 7`);
const pay = async (c, r, card = 'ok') => {
  const row = await one('select payment_intent from payments where id = $1', [r.data.pay.paymentId]);
  await mock('/__pay', { id: row.payment_intent, card });
  return { pi: row.payment_intent, confirm: await c.post('payments/confirm', { paymentId: r.data.pay.paymentId }) };
};
const payment = (id) => one('select * from payments where id = $1', [id]);
const PROFILE = { age: 30, city: 'Austin', bio: 'x', interests: [], media: [{ art: 5 }], avatar: { art: 5 }, premiumPrice: 1000, msgPrice: 500, customOn: true, customPrice: 5000 };

async function main() {
  await mock('/__set', { card: 'ok', cleared: false });
  const seller = await new Client().signup('Sam'), buyer = await new Client().signup('Bo');
  let r = await seller.post('payouts/setup');
  eq('onboarding needs a profile', r.status, 400);
  r = await seller.req('PUT', 'profile', { name: 'Sam', ...PROFILE });
  check('profile saved', r.status === 200, r.data);

  // --- not payable yet
  await buyer.refresh();
  eq('profile shows not payable', buyer.state.profiles.find((p) => p.id === seller.id).payable, false);
  r = await buyer.post('purchases', { pid: seller.id, kind: 'custom', price: 5000, note: 'A sunset photo', mt: 'photo' });
  eq('no charge before the provider is ready', [r.status, r.data.error.code], [409, 'not_payable']);
  eq('demo wallet is closed', (await buyer.post('wallet/topup', { usd: 1000 })).data.error.code, 'demo_closed');

  // --- onboarding
  r = await seller.post('payouts/setup');
  check('account started', r.status === 200 && seller.state.payout.started && !seller.state.payout.ready, r.data);
  const create = (await calls('/v2/core/accounts')).at(-1);
  eq('dashboard none', create.body.dashboard, 'none');
  eq('responsibilities', create.body.defaults.responsibilities, { fees_collector: 'application', losses_collector: 'application' });
  eq('only the recipient configuration', create.body.configuration, { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } });
  eq('pinned API version', create.version, '2026-12-16.endive');
  eq('website is where the sales happen', create.body.defaults.profile.business_url, 'https://closedcaptions.vip');
  check('no v1 type, idempotent', !('type' in create.body) && !!create.key);
  const acct = (await one('select account_id from stripe_users where user_id = $1', [seller.id])).account_id;
  const sched = (await calls('/v1/balance_settings')).at(-1);
  eq('automatic payouts off', [sched.acct, sched.body.payments.payouts.schedule.interval], [acct, 'manual']);
  await seller.post('payouts/setup');
  eq('one account per provider', (await calls('/v2/core/accounts')).filter((c) => c.key === create.key).length, 1);
  const keys = seller.state.payout.fields.map((f) => f.type).sort();
  eq('fields follow the requirements', keys, ['bank', 'date', 'text', 'text', 'text', 'tos']);
  eq('someone else can’t submit', (await buyer.post('payouts/submit', { values: { bank: 'btok_x' } })).data.error.code, 'not_started');
  r = await seller.post('payouts/submit', { values: { 'identity.individual.given_name': 'Sam', 'identity.individual.surname': 'Lee', 'identity.attestations.terms_of_service.account': true, bank: 'btok_us', evil: 'x' } });
  check('partly done isn’t ready', r.status === 200 && !seller.state.payout.ready && seller.state.payout.fields.length === 2, seller.state.payout);
  r = await seller.post('payouts/submit', { values: { 'identity.individual.date_of_birth': '1901-01-01', 'identity.individual.id_numbers.us_ssn_last_4': '0000' } });
  check('ready once the capability is active', seller.state.payout.ready && seller.state.payout.bank && !seller.state.payout.fields.length, seller.state.payout);
  const upd = (await calls(`/v2/core/accounts/${acct}`)).filter((c) => c.method === 'POST');
  check('terms carry date, IP and browser', !!upd[0].body.identity.attestations.terms_of_service.account.date && 'ip' in upd[0].body.identity.attestations.terms_of_service.account && !('evil' in upd[0].body));
  eq('identity details aren’t stored', (await one(`select count(*)::int as n from stripe_users where fields::text ~ '0000|1901|Lee'`)).n, 0);
  await db.query('update stripe_users set ready = false where user_id = $1', [seller.id]);
  await webhook('v2.core.account[configuration.recipient].capability_status_updated', { id: acct }, { thin: true, secret: 'whsec_c' });
  eq('a thin account event refreshes readiness', (await one('select ready from stripe_users where user_id = $1', [seller.id])).ready, true);

  // --- a saved card, added from the options without buying anything
  await buyer.refresh();
  eq('no card at first', buyer.state.savedCard, null);
  const addCard = async (c, last4) => {
    const s = await c.post('card/setup');
    await mock('/__save', { id: s.data.setupId, last4 });
    return { setupId: s.data.setupId, save: await c.post('card/save', { setupId: s.data.setupId }) };
  };
  r = await buyer.post('card/setup');
  check('card form started', r.status === 200 && r.data.clientSecret && r.data.setupId, r.data);
  const si = (await calls('/v1/setup_intents')).at(-1);
  eq('cards only, for later charges', [si.body.usage, si.body.allowed_payment_method_types, !!si.body.customer, !!si.key], ['off_session', { 0: 'card' }, true, true]);
  r = await buyer.post('card/save', { setupId: r.data.setupId });
  eq('an unfinished form saves nothing', [r.data.status, buyer.state.savedCard], ['requires_payment_method', null]);
  const first = await addCard(buyer, '1111');
  const { id: firstId, brand, last4, month, year } = buyer.state.savedCard;
  eq('card saved', [brand, last4, month, year], ['visa', '1111', 4, 2031]);
  eq('someone else can’t save it', [(await seller.post('card/save', { setupId: first.setupId })).status, (await addCard(seller, '3333')).save.status, (await seller.post('card/save', { setupId: first.setupId })).status], [404, 200, 404]);
  eq('nor an unknown one', (await buyer.post('card/save', { setupId: 'seti_none' })).status, 404);
  await addCard(buyer, '2222');
  eq('a new card replaces it', [buyer.state.savedCard.last4, buyer.state.savedCard.id === firstId], ['2222', false]);
  eq('and the old one is removed from Stripe', (await calls(`/v1/payment_methods/${firstId}/detach`)).length, 1);
  eq('a replaced card can’t come back', [(await buyer.post('card/save', { setupId: first.setupId })).status, (await buyer.refresh()).savedCard.last4], [404, '2222']);
  eq('saving a card buys nothing', (await one('select count(*)::int as n from payments where user_id = $1', [buyer.id])).n, 0);

  // --- webhook security
  eq('wrong signature refused', (await webhook('charge.refunded', { id: 'ch_x' }, { secret: 'whsec_other' })).status, 400);
  eq('unsigned refused', (await fetch(BASE + '/webhook', { method: 'POST', body: '{}' })).status, 400);
  eq('thin event with a wrong signature refused', (await webhook('v2.core.account.updated', { id: acct }, { thin: true, secret: 'whsec_other' })).status, 400);

  // --- custom request
  const ask = { pid: seller.id, kind: 'custom', price: 5000, note: 'A sunset photo', mt: 'photo' };
  eq('a stale price is refused', (await buyer.post('purchases', { ...ask, price: 100 })).status, 409);
  r = await buyer.post('purchases', ask);
  check('payment started', r.status === 200 && r.data.pay.clientSecret, r.data);
  eq('nothing bought yet', buyer.state.buys.length, 0);
  const again = await buyer.post('purchases', ask);
  eq('a second tap reuses the payment', again.data.pay.paymentId, r.data.pay.paymentId);
  const pic = (await calls('/v1/payment_intents')).at(-1);
  eq('amount and group come from the server', [pic.body.amount, pic.body.currency, pic.body.transfer_group, pic.key], ['5000', 'usd', r.data.pay.paymentId, r.data.pay.paymentId]);
  check('no destination, on_behalf_of or application fee', !['transfer_data', 'on_behalf_of', 'application_fee_amount', 'setup_future_usage'].some((k) => k in pic.body));
  let x = await pay(buyer, r, 'decline');
  eq('a declined card buys nothing', [x.confirm.data.status, buyer.state.buys.length, (await payment(r.data.pay.paymentId)).status], ['requires_payment_method', 0, 'failed']);
  eq('other people can’t confirm it', (await seller.post('payments/confirm', { paymentId: r.data.pay.paymentId })).status, 404);
  x = await pay(buyer, r);
  eq('paid', [x.confirm.data.status, buyer.state.buys.length, buyer.state.buys[0].usd], ['succeeded', 1, 50]);
  await Promise.all([webhook('payment_intent.succeeded', { id: x.pi }), webhook('payment_intent.succeeded', { id: x.pi }), buyer.post('payments/confirm', { paymentId: r.data.pay.paymentId })]);
  eq('repeated events change nothing', (await one('select count(*)::int as n from purchases where buyer_id = $1', [buyer.id])).n, 1);
  const custom = await payment(r.data.pay.paymentId);
  eq('provider share is 80%', custom.seller_cents, 4000);

  // --- subscription, paid by webhook alone
  r = await buyer.post('purchases', { pid: seller.id, kind: 'premium', price: 1000 });
  eq('card is saved for renewals', (await calls('/v1/payment_intents')).at(-1).body.setup_future_usage, 'off_session');
  let sub = await payment(r.data.pay.paymentId);
  await mock('/__pay', { id: sub.payment_intent });
  await webhook('payment_intent.succeeded', { id: sub.payment_intent });
  await buyer.refresh();
  eq('subscribing with another card saves that one', buyer.state.savedCard.last4, '4242');
  check('subscription active', buyer.state.subs[0].active && buyer.state.subs[0].usd === 10, buyer.state.subs);
  eq('subscribing again is free', (await buyer.post('purchases', { pid: seller.id, kind: 'premium', price: 1000 })).data.already, true);

  // --- promotion subscription: the platform keeps it all
  r = await seller.post('plan', { period: 'week' });
  await mock('/__set', { hideCards: true });
  x = await pay(seller, r);
  await mock('/__set', { hideCards: false });
  eq('a payment goes through even if the card’s details can’t be read', [x.confirm.data.status, Object.keys(seller.state.savedCard)], ['succeeded', ['id']]);
  eq('promotion active', [seller.state.subs[0].kind, seller.state.subs[0].active, seller.state.subs[0].usd], ['plan', true, 125]);
  eq('no provider share', [(await payment(r.data.pay.paymentId)).seller_id, (await payment(r.data.pay.paymentId)).seller_cents], [null, 0]);
  eq('switching billing is free', (await seller.post('plan', { period: 'month' })).data.already, true);

  // --- Friday
  eq('cron needs the secret', (await cron('payouts', 'nope')).status, 401);
  eq('and so does the members check', [(await cron('members', 'nope')).status, (await cron('members')).data], [401, { ok: true }]);
  r = await cron('payouts');
  eq('uncleared funds aren’t sent', [r.data.paid, (await calls('/v1/transfers')).filter((c) => c.body.destination === acct).length], [0, 0]);
  await mock('/__set', { cleared: true });
  r = await cron('payouts');
  let tr = (await calls('/v1/transfers')).filter((c) => c.body.destination === acct);
  eq('subscription share sent, undelivered request held', tr.map((c) => c.body.amount), ['800']);
  eq('same transfer group', [tr[0].body.transfer_group, tr[0].body.source_transaction], [sub.id, (await payment(sub.id)).charge_id]);
  let po = (await calls('/v1/payouts')).filter((c) => c.acct === acct);
  eq('paid out to the bank', po.map((c) => c.body.amount), ['800']);
  await Promise.all([cron('payouts'), cron('payouts')]);
  eq('running again pays nothing twice', [(await calls('/v1/transfers')).filter((c) => c.body.destination === acct).length, (await calls('/v1/payouts')).filter((c) => c.acct === acct).length], [1, 1]);
  await seller.refresh();
  eq('payout shows in earnings', [seller.state.payout.list.length, seller.state.payout.list[0].cents], [1, 800]);
  const poid = (await one('select payout_id from payouts where account_id = $1', [acct])).payout_id;
  await mock('/__payout_failed', { id: poid, account: acct });
  await webhook('payout.failed', { id: poid }, { account: acct, secret: 'whsec_b' });
  await seller.refresh();
  eq('failed payout is shown', [seller.state.payout.list[0].status, seller.state.payout.list[0].failure], ['failed', 'The bank account has been closed.']);
  r = await seller.post('deliveries', { purchaseId: custom.purchase_id, items: [{ art: 3 }], note: '' });
  check('delivered', r.status === 200, r.data);
  await nextWeek();
  await cron('payouts');
  eq('next Friday pays the delivery and the failed payout', (await calls('/v1/payouts')).filter((c) => c.acct === acct).at(-1).body.amount, '4800');

  // --- refund after payout: owed until the provider has a balance again
  await mock('/__refund', { charge: custom.charge_id || (await payment(custom.id)).charge_id, amount: 2500 });
  await webhook('charge.refunded', { id: (await payment(custom.id)).charge_id });
  let row = await payment(custom.id);
  eq('half refunded, half owed back', [row.lost_cents, row.reversed_cents], [2000, 0]);
  const b2 = await new Client().signup('Cy');
  r = await b2.post('purchases', { pid: seller.id, kind: 'custom', price: 5000, note: 'Another photo', mt: 'photo' });
  await pay(b2, r);
  const c2 = await payment(r.data.pay.paymentId);
  await seller.post('deliveries', { purchaseId: c2.purchase_id, items: [{ art: 4 }], note: '' });
  await nextWeek();
  await cron('payouts');
  row = await payment(custom.id);
  eq('taken from the next Friday', [row.reversed_cents, (await calls('/v1/payouts')).filter((c) => c.acct === acct).at(-1).body.amount], [2000, '2000']);
  await db.query(`update stripe_users set updated_at = now()`);

  // --- dispute: full loss, access ends
  const dp = await mock('/__dispute', { charge: (await payment(sub.id)).charge_id });
  await webhook('charge.dispute.created', dp);
  row = await payment(sub.id);
  eq('dispute takes the whole share', [row.disputed, row.lost_cents], [true, 800]);
  await buyer.refresh();
  eq('and ends the subscription', [buyer.state.subs[0].active, buyer.state.subs[0].reason], [false, 'refunded']);

  // --- renewals
  r = await b2.post('purchases', { pid: seller.id, kind: 'premium', price: 1000 });
  await pay(b2, r);
  const expire = (uid) => db.query(`update subscriptions set current_period_end = now() - interval '1 minute' where user_id = $1`, [uid]);
  await expire(b2.id);
  await Promise.all([cron('renewals'), cron('renewals'), b2.refresh()]);
  await b2.refresh();
  eq('renewed once', [b2.state.subs[0].active, (await one(`select count(*)::int as n from payments where user_id = $1 and kind = 'premium' and status = 'paid'`, [b2.id])).n], [true, 2]);
  const ren = (await calls('/v1/payment_intents')).filter((c) => c.body.off_session).at(-1);
  check('charged off session on the saved card', ren.body.confirm === 'true' && !!ren.body.payment_method, ren);
  await addCard(b2, '5555');
  await expire(b2.id);
  await b2.refresh();
  eq('the next renewal uses the updated card', [b2.state.subs[0].active, b2.state.savedCard.last4, (await calls('/v1/payment_intents')).filter((c) => c.body.off_session).at(-1).body.payment_method], [true, '5555', b2.state.savedCard.id]);
  // A renewal on the old card that settles after the card was changed must not bring the old card back.
  const late = await one(`select id, payment_intent from payments where user_id = $1 and renewal_key is not null order by created_at limit 1`, [b2.id]);
  await db.query(`update payments set status = 'pending' where id = $1`, [late.id]);
  await webhook('payment_intent.succeeded', { id: late.payment_intent });
  await b2.refresh();
  eq('a late renewal keeps the updated card', [(await payment(late.id)).status, b2.state.savedCard.last4], ['paid', '5555']);
  await expire(b2.id);
  await mock('/__set', { card: 'decline' });
  await b2.refresh();
  eq('a declined renewal ends it', [b2.state.subs[0].active, b2.state.subs[0].reason], [false, 'card_failed']);
  await mock('/__set', { card: 'ok' });

  eq('live events are refused with test keys', [(await webhook('charge.refunded', { id: 'ch_x' }, { livemode: true })).status, (await webhook('v2.core.account.updated', { id: 'acct_x' }, { thin: true, livemode: true })).status], [400, 400]);

  // --- refund when there is nobody left to deliver to
  r = await b2.post('purchases', { pid: seller.id, kind: 'custom', price: 5000, note: 'One more photo', mt: 'photo' });
  await pay(b2, r);
  const last = await payment(r.data.pay.paymentId);
  r = await seller.post('account/delete', { confirm: 'DELETE' });
  eq('provider can delete their account', r.status, 200);
  await cron('renewals');
  eq('their undelivered request is refunded', (await calls('/v1/refunds')).filter((c) => c.body.payment_intent === last.payment_intent).length, 1);
  const waiting = (await one(`select count(*)::int as n from payments where seller_id = $1 and transfer_id is null and kind = 'premium' and status = 'paid'`, [seller.id])).n;
  await nextWeek();
  await cron('payouts');
  eq('and what they earned is still paid', [waiting, (await one(`select count(*)::int as n from payments where seller_id = $1 and transfer_id is null and kind = 'premium' and status = 'paid'`, [seller.id])).n], [3, 0]);

  const all = await mock('/__calls');
  const noKey = all.filter((c) => c.method === 'POST' && !c.key && !/\/v2\/core\/accounts\/acct_/.test(c.path));
  eq('every create call has an idempotency key', noKey.map((c) => c.path), []);
  eq('no event is left unhandled', (await one(`select count(*)::int as n from stripe_events where done_at is null and id like $1`, [`evt_${run}%`])).n, 0);

  console.log(`\n${passed} passed, ${failures.length} failed`);
  await db.end();
  process.exit(failures.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
