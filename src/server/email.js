import crypto from 'node:crypto';
import { HttpError } from './http.js';
import { SITE } from './membership.js';

/** Resend API key: RESEND_API_KEY, or <PREFIX>_RESEND_API_KEY when added with a custom prefix. */
function apiKey() {
  const env = process.env;
  if (env.RESEND_API_KEY) return env.RESEND_API_KEY;
  for (const k of Object.keys(env).sort()) if (k.endsWith('_RESEND_API_KEY') && env[k]) return env[k];
  return null;
}

export function emailConfigured() {
  return !!apiKey();
}

const FROM = () => process.env.EMAIL_FROM || 'innuendo.cc <login@innuendo.cc>';
const API = () => (process.env.RESEND_API_URL || 'https://api.resend.com').replace(/\/$/, '');

/** Sends one email. `failed` and `refused` are what the person asking is told when it can't be sent. */
async function send(message, { failed, refused, headers = {} }) {
  const key = apiKey();
  if (!key) throw new HttpError(503, 'email_not_configured', 'Email sign-in isn’t set up yet. Check back soon.');
  let res;
  try {
    res = await fetch(`${API()}/emails`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ from: FROM(), ...message }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    console.error('[email] send failed', e && e.message);
    throw new HttpError(502, 'email_failed', failed);
  }
  if (!res.ok) {
    let detail = '';
    try {
      detail = JSON.stringify(await res.json()).slice(0, 300);
    } catch (e) {
      // ignore
    }
    console.error('[email] provider refused', res.status, detail);
    if (res.status === 403 || res.status === 422) throw new HttpError(502, 'email_refused', refused);
    throw new HttpError(502, 'email_failed', failed);
  }
}

export async function sendLoginCode(to, code) {
  const text = `Your innuendo.cc sign-in code is ${code}\n\nIt expires in 10 minutes. If you didn’t ask for it, you can ignore this email.`;
  const html = `<div style="font-family:Inter,Arial,sans-serif;font-size:16px;color:#111;line-height:1.5"><p>Your innuendo.cc sign-in code is</p><p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:8px 0">${code}</p><p style="color:#555">It expires in 10 minutes. If you didn’t ask for it, you can ignore this email.</p></div>`;
  await send({ to: [to], subject: `${code} is your innuendo.cc code`, text, html }, {
    failed: 'We couldn’t send the code. Try again in a moment.',
    refused: 'We couldn’t send a code to that address yet. Sign-in by email is still being set up.',
  });
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The email a new member gets once they're approved and their identity is verified. */
export function welcome(to) {
  const intro = 'Your Closed Captions membership is approved and your identity is verified, so you can now sign in to innuendo.cc.';
  const how = ['Sign in with this email address, ', '. We’ll send you a 6-digit code, so there’s no password to remember.'];
  const next = 'The first time you sign in, you’ll add your name and choose whether to join as a provider or a client.';
  const text = [intro, `Sign in:\n${SITE}`, how.join(to), next, 'Not expecting this? You can ignore this email.'].join('\n\n');
  const font = "font-family:'Inter Tight',Inter,'Helvetica Neue',Arial,sans-serif";
  const p = (html, color = '#d3d3d9') => `<p style="margin:0 0 18px;${font};font-size:16px;line-height:1.6;color:${color}">${html}</p>`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<title>Welcome to innuendo.cc</title>
</head>
<body style="margin:0;padding:0;background:#000000">
<div style="display:none;max-height:0;overflow:hidden">You’re a verified member. Sign in to get started.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#000000" style="background:#000000"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#0b0b0d" style="max-width:480px;background:#0b0b0d;border:1px solid #26262c;border-radius:20px"><tr><td style="padding:36px 28px 22px">
<p style="margin:0 0 30px;${font};font-size:18px;font-weight:700;color:#f6f6f7">innuendo<span style="color:#2fd67b">.cc</span></p>
<h1 style="margin:0 0 18px;${font};font-size:34px;line-height:1.1;font-weight:700;letter-spacing:-.5px;color:#f6f6f7">Welcome. You’re in.</h1>
${p(esc(intro))}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 26px"><tr><td align="center" bgcolor="#ffffff" style="border-radius:14px;background:#ffffff"><a href="${SITE}" style="display:block;padding:16px 24px;${font};font-size:16px;line-height:1.2;font-weight:700;color:#0b0b0d;text-decoration:none">Sign in</a></td></tr></table>
${p(`${esc(how[0])}<b style="color:#f6f6f7">${esc(to)}</b>${esc(how[1])}`)}
${p(esc(next))}
<p style="margin:26px 0 0;padding:16px 0 0;border-top:1px solid #26262c;${font};font-size:13px;line-height:1.6;color:#a7a7b0">If the button doesn’t work, open <a href="${SITE}" style="color:#a7a7b0">www.innuendo.cc</a>. Not expecting this? You can ignore this email.</p>
</td></tr></table>
</td></tr></table>
</body>
</html>`;
  return { subject: 'Welcome to innuendo.cc', text, html };
}

/** Resend sends once per idempotency key within a day, so asking twice doesn't email someone twice. */
export async function sendWelcome(to) {
  await send({ to: [to], ...welcome(to) }, {
    failed: 'Resend couldn’t send it.',
    refused: 'Resend refused to send to that address.',
    headers: { 'idempotency-key': `welcome-${crypto.createHash('sha256').update(to).digest('hex').slice(0, 40)}` },
  });
}
