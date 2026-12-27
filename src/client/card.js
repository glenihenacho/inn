import { loadStripe } from '@stripe/stripe-js/pure';

// Everything that talks to Stripe from the browser. Card and bank numbers go straight to Stripe, never to our server.

let loading = null;
const stripeJs = (key) => (loading ||= loadStripe(key).catch(() => { loading = null; throw new Error('We couldn’t reach the payment service. Check your connection and try again.'); }));

/**
 * Opens the card form over the app. Resolves with what `confirm` returns once Stripe reports success, or null if
 * the person backs out. It has its own overlay because the app redraws its sheets, which would wipe the form.
 */
export function openCheckout(root, { key, secret, title, price, note, confirm }) {
  const ov = document.createElement('div');
  ov.className = 'ov';
  ov.innerHTML = `<form class="sheet" role="dialog" aria-modal="true" aria-label="Card payment"><div class="grab"></div><h3></h3><p class="sm mut"></p><div class="pel"><div class="spin"></div></div><p class="err" role="alert"></p><button class="btn pri wide" type="submit" disabled></button><button class="btn gh wide" type="button">Cancel</button><p class="fine ctr">Charged by Closed Captions. Card payments are handled by Stripe.</p></form>`;
  const $ = (s) => ov.querySelector(s);
  const form = $('form'), pay = $('.pri'), cancel = $('.gh'), err = $('.err');
  $('h3').textContent = title;
  $('p.mut').textContent = note;
  pay.textContent = `Pay ${price}`;
  root.appendChild(ov);
  let finish, busy = false;
  const promise = new Promise((resolve) => { finish = (v) => { ov.remove(); resolve(v); }; });
  const close = () => { if (!busy) finish(null); };
  const setBusy = (on) => { busy = on; pay.disabled = on; cancel.disabled = on; pay.textContent = on ? 'Paying…' : `Pay ${price}`; };
  cancel.addEventListener('click', close);
  ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
  (async () => {
    const stripe = await stripeJs(key);
    const elements = stripe.elements({ clientSecret: secret, appearance: { theme: 'night', variables: { colorPrimary: '#ffffff', colorBackground: '#1c1c22', borderRadius: '12px', fontSizeBase: '16px' } } });
    const el = elements.create('payment', { layout: 'tabs' });
    el.on('ready', () => { const s = $('.pel .spin'); if (s) s.remove(); pay.disabled = false; });
    el.on('loaderror', (e) => { err.textContent = (e.error && e.error.message) || 'The card form didn’t load. Try again.'; });
    const slot = document.createElement('div');
    $('.pel').appendChild(slot);
    el.mount(slot);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      setBusy(true); err.textContent = '';
      let r;
      try { r = await stripe.confirmPayment({ elements, redirect: 'if_required', confirmParams: { return_url: location.origin } }); }
      catch (x) { r = { error: { message: 'We couldn’t reach the payment service. Try again.' } }; }
      if (r.error) { setBusy(false); err.textContent = r.error.message || 'That payment didn’t go through.'; return; }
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
