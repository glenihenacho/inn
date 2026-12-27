import { q } from './db.js';
import { HttpError, bad } from './http.js';
import { stripe, stripeError } from './stripe.js';

// Providers are Stripe connected accounts (Accounts v2) with no Stripe Dashboard. Onboarding happens in our
// own form, built from whatever Stripe lists in the account's requirements after each update.

const INCLUDE = ['configuration.recipient', 'defaults', 'identity', 'requirements'];
const SITE = 'https://innuendo.cc';

const LABELS = {
  given_name: 'Legal first name', surname: 'Legal last name', email: 'Email', phone: 'Phone, with country code',
  line1: 'Street address', line2: 'Apartment or unit', city: 'City', state: 'State', postal_code: 'ZIP code', town: 'Town', country: 'Country code',
  us_ssn_last_4: 'Last 4 digits of SSN', us_ssn: 'Social Security number', us_itin: 'ITIN',
  business_url: 'Website', product_description: 'What you sell',
};
const human = (s) => s.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** One form field per thing Stripe asks for. Parts of one answer (a date, the terms) become a single field. */
function fieldFor(path) {
  // Stripe only accepts a liveness check on its own hosted or embedded forms, so ours can't collect it.
  if (path.includes('liveness')) return { key: path, type: 'blocked', label: 'Identity check' };
  if (/(^|\.)(external_account|bank_account|payout_method)/.test(path)) return { key: 'bank', type: 'bank', label: 'Bank account' };
  if (path.includes('attestations.terms_of_service')) return { key: 'identity.attestations.terms_of_service.account', type: 'tos', label: 'Stripe terms' };
  const dob = path.match(/^(.*date_of_birth)(\.|$)/);
  if (dob) return { key: dob[1], type: 'date', label: 'Date of birth' };
  const doc = path.match(/^(.*documents\.[a-z_]+)(\.|$)/);
  if (doc) return { key: doc[1], type: 'file', label: human(doc[1].split('.').pop()) };
  const name = path.split('.').pop();
  return { key: path, type: 'text', label: LABELS[name] || human(name) };
}

function fieldsFrom(account) {
  const out = new Map();
  for (const r of (account.requirements && account.requirements.entries) || []) {
    if (r.awaiting_action_from !== 'user') continue;
    const f = fieldFor(r.description);
    const error = r.errors && r.errors[0] ? r.errors[0].description : null;
    const due = !!r.minimum_deadline && r.minimum_deadline.status !== 'eventually_due';
    const had = out.get(f.key);
    out.set(f.key, { ...f, due: due || !!(had && had.due), error: error || (had && had.error) || null });
  }
  // The address form is US only, so the country is filled in for them (see submitOnboarding).
  for (const k of out.keys()) if (k.endsWith('address.country') && [...out.keys()].some((x) => x !== k && x.startsWith(k.slice(0, -7)))) out.delete(k);
  return [...out.values()];
}

/** Stores what Stripe says about an account: whether it can be paid, and what is still missing. */
async function save(account) {
  const c = account.configuration && account.configuration.recipient && account.configuration.recipient.capabilities;
  const b = (c && c.stripe_balance) || {};
  const ready = !!b.stripe_transfers && b.stripe_transfers.status === 'active';
  const payouts = !!b.payouts && b.payouts.status === 'active';
  await q('update stripe_users set ready = $2, payouts_ready = $3, fields = $4, updated_at = now() where account_id = $1', [
    account.id, ready, payouts, JSON.stringify(fieldsFrom(account)),
  ]);
  return { ready, payouts };
}

export async function refreshAccount(accountId) {
  return save(await stripe().v2.core.accounts.retrieve(accountId, { include: INCLUDE }));
}

const accountOf = async (uid) => {
  const r = await q('select account_id from stripe_users where user_id = $1', [uid]);
  return r.rows[0] ? r.rows[0].account_id : null;
};

/** Creates the provider's connected account once, or refreshes the one they have. */
export async function startOnboarding(user) {
  const p = await q('select 1 from profiles where user_id = $1', [user.id]);
  if (!p.rows.length) throw bad('Set up your profile first.');
  try {
    let id = await accountOf(user.id);
    if (id) return void (await refreshAccount(id));
    const email = (await q('select email from users where id = $1', [user.id])).rows[0].email;
    const account = await stripe().v2.core.accounts.create(
      {
        contact_email: email,
        dashboard: 'none',
        identity: { country: 'us', entity_type: 'individual', individual: { email } },
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
        defaults: {
          currency: 'usd',
          responsibilities: { fees_collector: 'application', losses_collector: 'application' },
          profile: { business_url: SITE, product_description: 'Photo and video subscriptions and custom requests' },
        },
        include: INCLUDE,
      },
      { idempotencyKey: `account_${user.id}` }
    );
    id = account.id;
    // Everyone is paid by the Friday run, so Stripe's own automatic payouts are off.
    await stripe().balanceSettings.update(
      { payments: { payouts: { schedule: { interval: 'manual' } } } },
      { stripeAccount: id, idempotencyKey: `schedule_${id}` }
    );
    await q(
      `insert into stripe_users (user_id, account_id) values ($1, $2)
       on conflict (user_id) do update set account_id = coalesce(stripe_users.account_id, excluded.account_id)`,
      [user.id, id]
    );
    await save(account);
  } catch (e) {
    throw stripeError(e);
  }
}

function put(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[k] ||= {};
  o[keys[keys.length - 1]] = value;
}

/** Sends the provider's answers to Stripe: the fields it is asking for right now, and a new bank account any time. */
export async function submitOnboarding(user, values, { ip, userAgent }) {
  const id = await accountOf(user.id);
  if (!id) throw new HttpError(409, 'not_started', 'Start payout setup first.');
  try {
    const current = await stripe().v2.core.accounts.retrieve(id, { include: INCLUDE });
    const patch = {};
    let bank = null;
    const fields = fieldsFrom(current).filter((f) => f.type !== 'bank');
    for (const f of [...fields, { key: 'bank', type: 'bank', label: 'Bank account' }]) {
      const v = values[f.key];
      if (f.type === 'blocked' || v === undefined || v === null || v === '' || v === false) continue;
      if (f.type === 'tos') {
        put(patch, f.key, { date: new Date().toISOString(), ip, user_agent: userAgent });
        continue;
      }
      if (typeof v !== 'string' || v.length > 500) throw bad(`Check “${f.label}”.`);
      const s = v.trim();
      if (f.type === 'bank') {
        if (!/^btok_/.test(s)) throw bad('Check the bank details.');
        bank = s;
      } else if (f.type === 'date') {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
        if (!m) throw bad('Enter your date of birth.');
        put(patch, f.key, { year: +m[1], month: +m[2], day: +m[3] });
      } else if (f.type === 'file') {
        if (!/^file_/.test(s)) throw bad(`Upload “${f.label}” again.`);
        put(patch, f.key, { type: 'front_back', front_back: { front: s } });
      } else {
        const num = f.key.match(/^(.*\.id_numbers)\.([a-z0-9_]+)$/);
        if (num) put(patch, num[1], [{ type: num[2], value: s.replace(/[\s-]/g, '') }]);
        else put(patch, f.key, s);
        // Stripe needs the country with any other part of an address.
        const addr = f.key.match(/^(.*\baddress)\.(?!country)/);
        if (addr) put(patch, `${addr[1]}.country`, 'us');
      }
    }
    if (Object.keys(patch).length) await stripe().v2.core.accounts.update(id, { ...patch, include: INCLUDE });
    if (bank) await stripe().accounts.createExternalAccount(id, { external_account: bank, default_for_currency: true }, { idempotencyKey: `bank_${bank}` });
    await refreshAccount(id);
  } catch (e) {
    // What Stripe rejects here is usually an answer to correct, so the provider sees the reason.
    if (e && e.type === 'StripeInvalidRequestError') throw bad(e.user_message || e.message, 'stripe_invalid');
    throw stripeError(e);
  }
}

/** Throws unless the provider can receive money. */
export async function requireReady(uid) {
  const r = await q('select ready from stripe_users where user_id = $1', [uid]);
  if (!r.rows[0] || !r.rows[0].ready) throw new HttpError(409, 'not_payable', 'They haven’t finished setting up payments yet.');
}
