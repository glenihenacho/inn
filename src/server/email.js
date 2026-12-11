import { HttpError } from './http.js';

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

const FROM = () => process.env.EMAIL_FROM || 'innuendo.cc <onboarding@resend.dev>';
const API = () => (process.env.RESEND_API_URL || 'https://api.resend.com').replace(/\/$/, '');

export async function sendLoginCode(to, code) {
  const key = apiKey();
  if (!key) throw new HttpError(503, 'email_not_configured', 'Email sign-in isn’t set up yet. Check back soon.');
  const text = `Your innuendo.cc sign-in code is ${code}\n\nIt expires in 10 minutes. If you didn’t ask for it, you can ignore this email.`;
  const html = `<div style="font-family:Inter,Arial,sans-serif;font-size:16px;color:#111;line-height:1.5"><p>Your innuendo.cc sign-in code is</p><p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:8px 0">${code}</p><p style="color:#555">It expires in 10 minutes. If you didn’t ask for it, you can ignore this email.</p></div>`;
  let res;
  try {
    res = await fetch(`${API()}/emails`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: FROM(), to: [to], subject: `${code} is your innuendo.cc code`, text, html }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    console.error('[email] send failed', e && e.message);
    throw new HttpError(502, 'email_failed', 'We couldn’t send the code. Try again in a moment.');
  }
  if (!res.ok) {
    let detail = '';
    try {
      detail = JSON.stringify(await res.json()).slice(0, 300);
    } catch (e) {
      // ignore
    }
    console.error('[email] provider refused', res.status, detail);
    if (res.status === 403 || res.status === 422) {
      throw new HttpError(502, 'email_refused', 'We couldn’t send a code to that address yet. Sign-in by email is still being set up.');
    }
    throw new HttpError(502, 'email_failed', 'We couldn’t send the code. Try again in a moment.');
  }
}
