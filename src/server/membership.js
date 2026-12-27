import { getVercelOidcToken } from '@vercel/oidc';
import { HttpError } from './http.js';

const CLOSED_CAPTIONS = 'https://www.closedcaptions.vip';

/**
 * Asks closedcaptions.vip whether an email belongs to a member: an approved applicant whose identity has been verified.
 * Vercel signs the request for this project, so there is no shared password. Throws when there's no clear answer, so
 * nobody gets a code by mistake. MEMBER_CHECK_URL points tests at a mock, which gets no signed token.
 */
export async function isMember(email) {
  const mock = process.env.MEMBER_CHECK_URL;
  try {
    const token = mock ? 'mock' : await getVercelOidcToken({ audience: CLOSED_CAPTIONS, signal: AbortSignal.timeout(5000) });
    const res = await fetch(mock || `${CLOSED_CAPTIONS}/api/member`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || typeof data?.member !== 'boolean') throw new Error(`answered ${res.status}`);
    return data.member;
  } catch (e) {
    console.error('[membership] check failed', e && e.message);
    throw new HttpError(502, 'membership_unavailable', 'We couldn’t check your membership. Try again in a moment.');
  }
}
