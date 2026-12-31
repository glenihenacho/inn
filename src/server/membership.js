import { getVercelOidcToken } from '@vercel/oidc';
import { verifyVercelOidcToken } from '@vercel/oidc-verify';
import { HttpError } from './http.js';

// closedcaptions.vip runs membership. The two sites talk directly, and Vercel signs each request with the name of the
// project making it, so there is no shared password.
const CLOSED_CAPTIONS = 'https://www.closedcaptions.vip';
const CLOSED_CAPTIONS_PROJECT = { ownerId: 'team_x3KGaHtPIkfUZYuRHxKYzuaA', projectId: 'prj_l2REL1TwNxC1kMld5EEaJk0rBzIl', environment: 'production' };
export const SITE = 'https://www.innuendo.cc';

/** Sends closedcaptions.vip a signed request. MEMBER_CHECK_URL points tests at a mock, which gets no signed token. */
async function askClosedCaptions(body) {
  const mock = process.env.MEMBER_CHECK_URL;
  const token = mock ? 'mock' : await getVercelOidcToken({ audience: CLOSED_CAPTIONS, signal: AbortSignal.timeout(5000) });
  const res = await fetch(mock || `${CLOSED_CAPTIONS}/api/member`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`answered ${res.status}`);
  return data;
}

/**
 * Asks whether an email belongs to a member: an approved applicant whose identity has been verified. Throws when there's
 * no clear answer, so nobody gets a code by mistake.
 */
export async function isMember(email) {
  try {
    const data = await askClosedCaptions({ email });
    if (typeof data?.member !== 'boolean') throw new Error('gave no answer');
    return data.member;
  } catch (e) {
    console.error('[membership] check failed', e && e.message);
    throw new HttpError(502, 'membership_unavailable', 'We couldn’t check your membership. Try again in a moment.');
  }
}

/**
 * Asks closedcaptions.vip to look for members it missed: people whose identity was verified after they closed their page,
 * and welcome emails that couldn't be sent. It then calls members/welcome for each one.
 */
export const catchUpMembers = () => askClosedCaptions({ catchUp: true });

/** Lets a request through only if closedcaptions.vip in production made it, for this site. */
export async function requireClosedCaptions(req) {
  const token = /^Bearer (\S+)$/.exec(req.headers.get('authorization') || '')?.[1];
  try {
    if (!token) throw new Error('no token');
    await verifyVercelOidcToken(token, { ...CLOSED_CAPTIONS_PROJECT, audience: SITE });
  } catch (e) {
    console.warn('[membership] refused a request', e && e.message);
    throw new HttpError(401, 'unauthorized', 'Only closedcaptions.vip can do this.');
  }
}
