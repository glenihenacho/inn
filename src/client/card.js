import { loadStripe } from '@stripe/stripe-js/pure';

// Everything that talks to Stripe from the browser. Card and bank numbers go straight to Stripe, never to our server.

let loading = null;
const stripeJs = (key) => (loading ||= loadStripe(key).catch(() => { loading = null; throw new Error('We couldn’t reach the payment service. Check your connection and try again.'); }));

/**
 * Opens the card form over the app: to pay `price`, or without one to save a card. Someone paying with a `saved` card
 * ({id, label}) sees that first and can switch to the form. Resolves with what `confirm` returns once Stripe reports
 * success, or null if the person backs out. It has its own overlay because the app redraws its sheets, which would
 * wipe the form.
 */
export function openCheckout(root, { key, secret, title, price, note, saved, confirm }) {
  const label = price ? `Pay ${price}` : 'Save card';
  const ov = document.createElement('div');
  ov.className = 'ov';
  ov.innerHTML = `<form class="sheet" role="dialog" aria-modal="true" aria-label="${price ? 'Card payment' : 'Payment method'}"><div class="grab"></div><h3></h3><p class="sm mut"></p><div class="pel"><div class="spin"></div></div><p class="err" role="alert"></p><button class="btn pri wide" type="submit" disabled></button><button class="btn gh wide" type="button">Cancel</button><p class="fine ctr">${price ? 'Charged by Closed Captions. Card payments' : 'Charges come from Closed Captions. Cards'} are handled by Stripe.</p></form>`;
  const $ = (s) => ov.querySelector(s);
  const form = $('form'), pay = $('.pri'), cancel = $('.gh'), err = $('.err'), box = $('.pel');
  $('h3').textContent = title;
  $('p.mut').textContent = note;
  pay.textContent = label;
  root.appendChild(ov);
  let finish, busy = false, elements = null; // no elements while paying with the saved card
  const promise = new Promise((resolve) => { finish = (v) => { ov.remove(); resolve(v); }; });
  const close = () => { if (!busy) finish(null); };
  const setBusy = (on) => {
    busy = on; pay.textContent = on ? (price ? 'Paying…' : 'Saving…') : label;
    form.querySelectorAll('button').forEach((b) => { b.disabled = on; });
  };
  cancel.addEventListener('click', close);
  ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
  const showForm = (stripe) => {
    box.className = 'pel'; box.innerHTML = '<div class="spin"></div>'; err.textContent = ''; pay.disabled = true;
    elements = stripe.elements({ clientSecret: secret, appearance: { theme: 'night', variables: { colorPrimary: '#ffffff', colorBackground: '#1c1c22', borderRadius: '12px', fontSizeBase: '16px' } } });
    const el = elements.create('payment', { layout: 'tabs' });
    el.on('ready', () => { const s = $('.pel .spin'); if (s) s.remove(); pay.disabled = false; });
    el.on('loaderror', (e) => { err.textContent = (e.error && e.error.message) || 'The card form didn’t load. Try again.'; });
    const slot = document.createElement('div');
    box.appendChild(slot);
    el.mount(slot);
  };
  const showSaved = (stripe) => {
    box.className = 'pel sv'; box.innerHTML = '<div class="rowb in"><span></span><button class="sc" type="button">Use another card</button></div>';
    box.querySelector('span').textContent = saved.label;
    box.querySelector('.sc').addEventListener('click', () => showForm(stripe));
    pay.disabled = false;
  };
  (async () => {
    const stripe = await stripeJs(key);
    if (saved) showSaved(stripe); else showForm(stripe);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      setBusy(true); err.textContent = '';
      const by = elements ? { elements } : { clientSecret: secret };
      const confirmParams = { return_url: location.origin, ...(elements ? {} : { payment_method: saved.id }) };
      let r;
      try { r = await stripe[price ? 'confirmPayment' : 'confirmSetup']({ ...by, redirect: 'if_required', confirmParams }); }
      catch (x) { r = { error: { message: 'We couldn’t reach the payment service. Try again.' } }; }
      if (r.error) { setBusy(false); err.textContent = r.error.message || (price ? 'That payment didn’t go through.' : 'That card couldn’t be saved.'); return; }
      finish(await confirm());
    });
  })().catch((e) => { err.textContent = e.message; });
  return { promise, close };
}

/** Swaps a bank account number for a token. */
export async function bankToken(key, { routing, account }) {
  const stripe = await stripeJs(key);
  const r = await stripe.createToken('bank_account', { country: 'US', currency: 'usd', routing_number: routing.replace(/\D/g, ''), account_number: account.replace(/\D/g, ''), account_holder_type: 'individual' });
  if (r.error) throw new Error(r.error.message);
  return r.token.id;
}

/** Uploads an identity document from the browser and returns its file id. */
export async function uploadDocument(key, file) {
  const data = new FormData();
  data.append('purpose', 'identity_document');
  data.append('file', file);
  const res = await fetch('https://files.stripe.com/v1/files', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: data });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.id) throw new Error((j.error && j.error.message) || 'That file didn’t upload. Try again.');
  return j.id;
}
