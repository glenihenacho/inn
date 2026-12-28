// A small in-memory stand-in for the Stripe API calls the app makes. Run: node tests/mock-stripe.mjs (port 4556).
// Test controls: POST /__pay {id, card: 'ok'|'decline', pm: a saved card}, /__save {id, last4} (a card form is completed), /__refund {charge, amount}, /__clear (funds become available),
// /__set {card: 'ok'|'decline'} (what saved cards do) or {hideCards: true} (the key may not read cards), GET /__calls?path=…
import http from 'node:http';

const db = { objects: new Map(), idem: new Map(), calls: [], balance: new Map(), saved: 'ok', cleared: false };
let n = 0;
const id = (p) => `${p}_${(++n).toString().padStart(6, '0')}`;
const put = (o) => (db.objects.set(o.id, o), o);
const fail = (status, type, message, extra = {}) => Object.assign(new Error(message), { status, body: { error: { type, message, ...extra } } });

function form(raw) {
  const out = {};
  for (const [k, v] of new URLSearchParams(raw)) {
    const keys = k.replace(/\]/g, '').split('[');
    let o = out;
    for (const x of keys.slice(0, -1)) o = o[x] ||= {};
    o[keys.at(-1)] = v;
  }
  return out;
}
const merge = (a, b) => { for (const [k, v] of Object.entries(b)) a[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(a[k] || {}, v) : v; return a; };
const get = (o, p) => p.split('.').reduce((x, k) => (x == null ? x : x[k]), o);

const NEEDS = ['identity.individual.given_name', 'identity.individual.surname', 'identity.individual.date_of_birth.day', 'identity.individual.date_of_birth.month',
  'identity.individual.date_of_birth.year', 'identity.attestations.terms_of_service.account.date', 'identity.attestations.terms_of_service.account.ip', 'external_account', 'identity.individual.id_numbers.us_ssn_last_4'];
function account(a) {
  const missing = NEEDS.filter((k) => k === 'external_account' ? !a.bank : k.includes('id_numbers') ? !get(a, 'identity.individual.id_numbers') : get(a, k) == null);
  const active = missing.filter((k) => !k.includes('id_numbers')).length ? 'restricted' : 'active';
  return { ...a, configuration: { recipient: { applied: true, capabilities: { stripe_balance: { stripe_transfers: { status: active }, payouts: { status: active } } } } },
    requirements: { entries: missing.map((k) => ({ description: k, awaiting_action_from: 'user', errors: [], minimum_deadline: { status: k.includes('id_numbers') ? 'eventually_due' : 'currently_due' } })) } };
}
const newCard = (customer, last4 = '4242') => put({ id: id('pm'), object: 'payment_method', type: 'card', customer: customer || null, card: { brand: 'visa', last4, exp_month: 4, exp_year: 2031 } });
const expand = (o, b) => (o && b.expand && Object.values(b.expand).includes('payment_method') ? { ...o, payment_method: db.objects.get(o.payment_method) || null } : o);
function succeed(pi) {
  const ch = put({ id: id('ch'), object: 'charge', amount: pi.amount, amount_refunded: 0, currency: 'usd', payment_intent: pi.id, transfer_group: pi.transfer_group });
  Object.assign(pi, { status: 'succeeded', amount_received: pi.amount, latest_charge: ch.id, payment_method: pi.payment_method || newCard(pi.setup_future_usage && pi.customer).id, last_payment_error: null });
}
const declined = (pi) => { pi.status = 'requires_payment_method'; pi.last_payment_error = { code: 'card_declined', message: 'Your card was declined.' }; };
const bal = (acct) => db.balance.get(acct) || 0;

const routes = [
  ['POST', /^\/v2\/core\/accounts$/, (_, b) => account(put({ id: id('acct'), object: 'v2.core.account', ...b }))],
  ['GET', /^\/v2\/core\/accounts\/(\w+)$/, ([a]) => account(db.objects.get(a))],
  ['POST', /^\/v2\/core\/accounts\/(\w+)$/, ([a], b) => { delete b.include; return account(merge(db.objects.get(a), b)); }],
  ['POST', /^\/v1\/accounts\/(\w+)\/external_accounts$/, ([a], b) => { db.objects.get(a).bank = b.external_account; return { id: id('ba'), object: 'bank_account' }; }],
  ['POST', /^\/v1\/balance_settings$/, () => ({ object: 'balance_settings' })],
  ['POST', /^\/v1\/customers$/, (_, b) => put({ id: id('cus'), object: 'customer', ...b })],
  ['DELETE', /^\/v1\/customers\/(\w+)$/, ([c]) => ({ id: c, object: 'customer', deleted: true })],
  ['POST', /^\/v1\/payment_intents$/, (_, b) => {
    const pi = put({ id: id('pi'), object: 'payment_intent', status: 'requires_payment_method', ...b, amount: +b.amount, amount_received: 0 });
    pi.client_secret = `${pi.id}_secret_x`;
    if (b.confirm === 'true') {
      if (db.saved === 'decline') { declined(pi); throw fail(402, 'card_error', 'Your card was declined.', { code: 'card_declined', payment_intent: pi }); }
      succeed(pi);
    }
    return pi;
  }],
  ['GET', /^\/v1\/(?:payment_intents|setup_intents|disputes|transfers|payouts)\/(\w+)$/, ([x], b) => expand(db.objects.get(x), b)],
  ['POST', /^\/v1\/setup_intents$/, (_, b) => {
    if (b.payment_method_types) throw fail(400, 'invalid_request_error', 'Received unknown parameter: payment_method_types', { code: 'parameter_unknown' });
    const si = put({ id: id('seti'), object: 'setup_intent', status: 'requires_payment_method', ...b });
    si.client_secret = `${si.id}_secret_x`;
    return si;
  }],
  ['GET', /^\/v1\/payment_methods\/(\w+)$/, ([x]) => { if (db.hideCards) throw fail(403, 'invalid_request_error', 'The provided key does not have the required permissions.'); return db.objects.get(x); }],
  ['POST', /^\/v1\/payment_methods\/(\w+)\/detach$/, ([x]) => Object.assign(db.objects.get(x), { customer: null })],
  ['GET', /^\/v1\/charges\/(\w+)$/, ([x]) => ({ ...db.objects.get(x), balance_transaction: { id: 'txn', available_on: Math.floor(Date.now() / 1000) + (db.cleared ? -60 : 86400) } })],
  ['POST', /^\/v1\/refunds$/, (_, b) => { const ch = db.objects.get(db.objects.get(b.payment_intent).latest_charge); ch.amount_refunded = ch.amount; return { id: id('re'), object: 'refund' }; }],
  ['POST', /^\/v1\/transfers$/, (_, b) => {
    const t = put({ id: id('tr'), object: 'transfer', ...b, amount: +b.amount, amount_reversed: 0 });
    db.balance.set(b.destination, bal(b.destination) + t.amount);
    return t;
  }],
  ['POST', /^\/v1\/transfers\/(\w+)\/reversals$/, ([x], b) => {
    const t = db.objects.get(x);
    if (bal(t.destination) < +b.amount) throw fail(400, 'invalid_request_error', 'Insufficient funds', { code: 'balance_insufficient' });
    t.amount_reversed += +b.amount;
    db.balance.set(t.destination, bal(t.destination) - +b.amount);
    return { id: id('trr'), object: 'transfer_reversal' };
  }],
  ['GET', /^\/v1\/balance$/, (_, _b, acct) => ({ object: 'balance', available: [{ currency: 'usd', amount: bal(acct) }] })],
  ['POST', /^\/v1\/payouts$/, (_, b, acct) => {
    if (bal(acct) < +b.amount) throw fail(400, 'invalid_request_error', 'Insufficient funds', { code: 'balance_insufficient' });
    db.balance.set(acct, bal(acct) - +b.amount);
    return put({ id: id('po'), object: 'payout', status: 'pending', ...b, amount: +b.amount });
  }],
  // test controls
  ['POST', /^\/__pay$/, (_, b) => { const pi = db.objects.get(b.id); if (b.pm) pi.payment_method = b.pm; if (b.card === 'decline') declined(pi); else succeed(pi); return pi; }],
  ['POST', /^\/__save$/, (_, b) => { const si = db.objects.get(b.id); return Object.assign(si, { status: 'succeeded', payment_method: newCard(si.customer, b.last4).id }); }],
  ['POST', /^\/__refund$/, (_, b) => { db.objects.get(b.charge).amount_refunded = b.amount; return {}; }],
  ['POST', /^\/__dispute$/, (_, b) => put({ id: id('dp'), object: 'dispute', charge: b.charge })],
  ['POST', /^\/__payout_failed$/, (_, b) => { const p = db.objects.get(b.id); p.status = 'failed'; p.failure_message = 'The bank account has been closed.'; db.balance.set(b.account, bal(b.account) + p.amount); return p; }],
  ['POST', /^\/__set$/, (_, b) => { if (b.card) db.saved = b.card; if ('cleared' in b) db.cleared = b.cleared; if ('hideCards' in b) db.hideCards = b.hideCards; return {}; }],
];

http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'request-id': 'req_mock' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/__calls') return send(200, db.calls.filter((c) => !url.searchParams.get('path') || c.path === url.searchParams.get('path')));
    const body = /json/.test(req.headers['content-type'] || '') ? JSON.parse(raw || '{}') : form(raw || url.search.slice(1));
    const key = req.headers['idempotency-key'], acct = req.headers['stripe-account'];
    if (!url.pathname.startsWith('/__')) db.calls.push({ method: req.method, path: url.pathname, body, key: key || null, acct: acct || null, version: req.headers['stripe-version'] });
    const seen = key && db.idem.get(key);
    if (seen) return seen.raw === raw ? send(seen.status, seen.body) : send(400, { error: { type: 'idempotency_error', message: 'Same key, different request.' } });
    const r = routes.find(([m, re]) => m === req.method && re.test(url.pathname));
    if (!r) return send(404, { error: { type: 'invalid_request_error', message: `mock has no ${req.method} ${url.pathname}` } });
    let status = 200, out;
    try { out = r[2](r[1].exec(url.pathname).slice(1), body, acct); if (!out) throw fail(404, 'invalid_request_error', 'No such object', { code: 'resource_missing' }); }
    catch (e) { if (!e.body) console.error(e); status = e.status || 500; out = e.body || { error: { type: 'api_error', message: e.message } }; }
    if (key && req.method === 'POST') db.idem.set(key, { raw, status, body: JSON.parse(JSON.stringify(out)) });
    send(status, out);
  });
}).listen(4556, '127.0.0.1', () => console.log('mock stripe on 4556'));
