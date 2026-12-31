// The welcome email and who can ask for it. Needs no server: node tests/welcome.test.mjs
// Vercel's signing keys and Resend are replaced, so tokens are checked by the real code.
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

const { publicKey, privateKey } = await generateKeyPair('RS256');
const keys = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
https.get = () => {
  const req = Object.assign(new EventEmitter(), { destroy() {} }), res = Object.assign(new PassThrough(), { statusCode: 200 });
  res.end(keys);
  setImmediate(() => req.emit('response', res));
  return req;
};
syncBuiltinESMExports();
const sent = [];
let answer = 200;
globalThis.fetch = async (url, opts) => { sent.push({ url, headers: opts.headers, body: JSON.parse(opts.body) }); return new Response('{}', { status: answer }); };
process.env.RESEND_API_KEY = 're_test';
console.warn = console.error = () => {};

const { requireClosedCaptions } = await import('../src/server/membership.js');
const { sendWelcome } = await import('../src/server/email.js');
let passed = 0, failed = 0;
const eq = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) passed++; else { failed++; console.log('  ✗', name, JSON.stringify({ got, want })); } };

const good = { owner_id: 'team_x3KGaHtPIkfUZYuRHxKYzuaA', project_id: 'prj_l2REL1TwNxC1kMld5EEaJk0rBzIl', environment: 'production', aud: 'https://www.innuendo.cc' };
const token = (over = {}, { exp = '5m', iss = 'https://oidc.vercel.com/goldcrusade' } = {}) => new SignJWT({ ...good, ...over }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(iss).setIssuedAt().setExpirationTime(exp).sign(privateKey);
const ask = (t) => requireClosedCaptions(new Request('https://www.innuendo.cc/api/members/welcome', { headers: t ? { authorization: `Bearer ${t}` } : {} })).then(() => 200, (e) => e.status);
eq('closedcaptions.vip may ask', await ask(await token()), 200);
for (const [who, t] of [
  ['nobody', ''], ['garbage', 'abc'],
  ['another project', await token({ project_id: 'prj_other' })],
  ['another team', await token({ owner_id: 'team_other' })],
  ['a preview', await token({ environment: 'preview' })],
  ['a token for another site', await token({ aud: 'https://www.closedcaptions.vip' })],
  ['a token with no audience', await token({ aud: undefined })],
  ['an expired token', await token({}, { exp: '-1m' })],
  ['another issuer', await token({}, { iss: 'https://example.com' })],
]) eq(`refused: ${who}`, await ask(t), 401);

await sendWelcome('jane@example.test');
await sendWelcome('jane@example.test');
await sendWelcome('sam@example.test');
const [a, b, c] = sent;
eq('sent to the member', [a.body.to, a.body.subject], [['jane@example.test'], 'Welcome to innuendo.cc']);
eq('links to sign in', [a.body.html.includes('href="https://www.innuendo.cc"'), a.body.text.includes('https://www.innuendo.cc'), a.body.html.includes('jane@example.test')], [true, true, true]);
eq('Resend can tell a repeat from a new one', [a.headers['idempotency-key'] === b.headers['idempotency-key'], a.headers['idempotency-key'] === c.headers['idempotency-key'], /jane/.test(a.headers['idempotency-key'])], [true, false, false]);
answer = 422;
eq('a refusal is reported', await sendWelcome('jane@example.test').then(() => 0, (e) => e.code), 'email_refused');
answer = 500;
eq('a failure is reported', await sendWelcome('jane@example.test').then(() => 0, (e) => e.code), 'email_failed');

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
