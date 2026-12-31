// API-level tests against a running server (BASE) backed by Postgres and the mock Blob API.
// Run: BASE=http://127.0.0.1:3100 VERCEL_BLOB_API_URL=http://127.0.0.1:4555/api/blob DATABASE_URL=postgres://… node tests/api.test.mjs
// The server must use the mock price feed (BTC_USD_URL=http://127.0.0.1:4555/btc-usd, BTC_USD_CACHE_MS=1).
// Prices are in US cents and payments in sats; at the mock's $100,000 per BTC, $1 = 1,000 sats.
// It must also ask the mock who is a member (MEMBER_CHECK_URL=http://127.0.0.1:4555/member).
// DATABASE_URL lets the subscription tests move a period's end into the past instead of waiting a week.
import { uploadPresigned } from '@vercel/blob/client';
import pg from 'pg';

const BASE = process.env.BASE || 'http://127.0.0.1:3100';
const MOCK = process.env.MOCK || 'http://127.0.0.1:4555';
const run = Date.now().toString(36);
let passed = 0;
const failures = [];

function check(name, cond, info) {
  if (cond) passed++;
  else {
    failures.push(name + (info !== undefined ? ` :: ${typeof info === 'string' ? info : JSON.stringify(info).slice(0, 400)}` : ''));
    console.log('  ✗', name, info !== undefined ? JSON.stringify(info).slice(0, 300) : '');
  }
}

class Client {
  constructor(label) {
    this.label = label;
    this.cookie = '';
  }
  async req(method, path, body, extraHeaders = {}) {
    const headers = { origin: BASE, ...extraHeaders };
    if (this.cookie) headers.cookie = this.cookie;
    const opts = { method, headers };
    if (method !== 'GET') {
      if (!('content-type' in headers)) headers['content-type'] = 'application/json';
      opts.body = typeof body === 'string' ? body : JSON.stringify(body || {});
    }
    const res = await fetch(BASE + '/api/' + path, opts);
    const sc = res.headers.get('set-cookie');
    if (sc) {
      const m = /collect_session=([^;]*)/.exec(sc);
      if (m) this.cookie = m[1] ? `collect_session=${m[1]}` : '';
    }
    let data = null;
    try {
      data = await res.json();
    } catch (e) {
      data = null;
    }
    return { status: res.status, data };
  }
  get(p) {
    return this.req('GET', p);
  }
  post(p, b, h) {
    return this.req('POST', p, b, h);
  }
  put(p, b) {
    return this.req('PUT', p, b);
  }
  async upload(name, bytes, type) {
    return uploadPresigned(name, new Blob([bytes], { type }), {
      access: 'private',
      handleUploadUrl: BASE + '/api/upload',
      contentType: type,
      headers: { cookie: this.cookie, origin: BASE },
    });
  }
}

async function lastCode(email) {
  const list = await (await fetch(MOCK + '/__emails?to=' + encodeURIComponent(email))).json();
  const m = list.length && /(\d{6})/.exec(list[list.length - 1].subject);
  return m ? m[1] : null;
}
async function signin(c, email, extra = {}) {
  let r = await c.post('auth/request-code', { email });
  if (r.status !== 200) return r;
  const code = await lastCode(email.toLowerCase());
  r = await c.post('auth/verify', { email, code });
  if (r.status === 200 && r.data.signupRequired) r = await c.post('auth/verify', { email, code, adult: true, terms: true, ...extra });
  return r;
}
const db = process.env.DATABASE_URL ? new pg.Pool({ connectionString: process.env.DATABASE_URL }) : null;
const expire = (uid, kind) =>
  db.query(`update subscriptions set current_period_end = now() - interval '1 minute' where user_id = $1 and kind = $2`, [uid, kind]);
const setRate = (usd) => fetch(`${MOCK}/__rate?usd=${usd}`);
const subOf = (st, kind, pid) => st && st.subs && st.subs.find((x) => x.kind === kind && (kind === 'plan' || x.pid === pid));
const rnd = () => Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) + 'abcdefgh';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

async function main() {
  console.log('API tests against', BASE);
  const anon = new Client('anon');

  // --- session / auth basics
  let r = await anon.get('session');
  check('session signed out', r.status === 200 && r.data.signedIn === false, r);
  r = await anon.get('state');
  check('state requires auth', r.status === 401, r);
  r = await anon.post('auth/request-code', { email: 'bad' });
  check('code rejects bad email', r.status === 400, r);
  r = await anon.post('auth/request-code', { email: `x${run}@example.test` }, { origin: 'https://evil.example' });
  check('cross-origin POST rejected', r.status === 403, r);
  r = await anon.req('POST', 'auth/verify', 'email=a', { 'content-type': 'application/x-www-form-urlencoded' });
  check('non-JSON POST rejected', r.status === 415, r);
  r = await anon.post('auth/request-code', { email: `refuse${run}@example.test` });
  check('provider refusal surfaces', r.status === 502 && r.data.error.code === 'email_refused', r);
  const xe = `x${run}@example.test`;
  r = await anon.post('auth/request-code', { email: xe });
  check('code sent', r.status === 200, r);
  r = await anon.post('auth/request-code', { email: xe });
  check('resend cooldown', r.status === 429, r);
  const xc = await lastCode(xe);
  check('email contains code', /^\d{6}$/.test(xc || ''), xc);
  r = await anon.post('auth/verify', { email: xe, code: '12345' });
  check('short code rejected', r.status === 400, r);
  const wrong = xc === '000000' ? '111111' : '000000';
  r = await anon.post('auth/verify', { email: xe, code: wrong });
  check('wrong code rejected', r.status === 400 && r.data.error.code === 'invalid_code', r);
  r = await anon.post('auth/verify', { email: xe, code: xc });
  check('new email needs name', r.status === 200 && r.data.signupRequired === true && !anon.cookie, r);
  r = await anon.post('auth/verify', { email: xe, code: xc, name: 'X', adult: false, terms: true });
  check('signup requires 18+', r.status === 400, r);
  r = await anon.post('auth/verify', { email: xe, code: xc, name: '', adult: true, terms: true });
  check('signup requires name', r.status === 200 && r.data.signupRequired === true, r);
  for (let i = 0; i < 4; i++) await anon.post('auth/verify', { email: xe, code: wrong });
  r = await anon.post('auth/verify', { email: xe, code: xc, name: 'X', adult: true, terms: true });
  check('locked after 5 wrong tries', r.status === 400 && r.data.error.code === 'too_many_attempts', r);

  // --- only members get a code, and nothing shows who is one
  const timed = async (email) => { const t = Date.now(); const res = await anon.post('auth/request-code', { email }); return { ...res, ms: Date.now() - t }; };
  const se = `stranger${run}@example.test`;
  const [sr, mr] = [await timed(se), await timed(`member${run}@example.test`)];
  check('a stranger gets the same reply as a member', sr.status === 200 && JSON.stringify(sr.data) === JSON.stringify(mr.data), { sr, mr });
  check('and after about the same wait', sr.ms >= 1500 && mr.ms >= 1500 && Math.abs(sr.ms - mr.ms) < 400, { stranger: sr.ms, member: mr.ms });
  check('but only the member is emailed', !(await lastCode(se)) && /^\d{6}$/.test((await lastCode(`member${run}@example.test`)) || ''));
  r = await anon.post('auth/request-code', { email: se });
  check('asking again: the same cooldown', r.status === 429, r);
  r = await anon.post('auth/verify', { email: se, code: '123456' });
  check('a guessed code: the same message', r.status === 400 && r.data.error.code === 'invalid_code', r);
  r = await anon.post('auth/request-code', { email: `outage${run}@example.test` });
  check('no answer about membership: no code', r.status === 502 && r.data.error.code === 'membership_unavailable' && !(await lastCode(`outage${run}@example.test`)), r);

  // --- the welcome email: only closedcaptions.vip can ask for one (tests/welcome.test.mjs covers the rest)
  const we = `welcome${run}@example.test`;
  for (const headers of [{}, { authorization: 'Bearer abc' }]) {
    r = await anon.post('members/welcome', { email: we }, headers);
    check('nobody else can send a welcome', r.status === 401 && r.data.error.code === 'unauthorized', r);
  }
  check('so none is sent', !(await (await fetch(MOCK + '/__emails?to=' + encodeURIComponent(we))).json()).length);

  r = await anon.get('nope');
  check('unknown route 404', r.status === 404, r);

  // --- creator A
  const A = new Client('A');
  const aEmail = `creator${run}@example.test`;
  r = await signin(A, aEmail.toUpperCase(), { name: 'Ava Creator', role: 'collected' });
  check('A signup', r.status === 200 && r.data.state && r.data.state.me.email === aEmail, r);
  check('A has session cookie', !!A.cookie);
  check('A role collected', r.data.state.prefs.role === 'collected', r.data.state.prefs);
  check('samples visible', r.data.state.profiles.filter((p) => p.sample).length === 6, r.data.state.profiles.length);
  const maya = r.data.state.profiles.find((p) => p.id === 'sample-maya');
  check('sample prices are in dollars (cents)', maya && maya.premiumPrice === 800 && maya.msgPrice === 0 && maya.customPrice === 2500, maya);
  check('sample has an avatar, background and posts', maya && maya.avatar && maya.avatar.t === 'art' && maya.media.length === 2 && maya.media.every((m) => m.tier === 'public') && maya.postCount === 2 && maya.premiumCount === 2, maya && { av: maya.avatar, m: maya.media.length, pc: maya.postCount, pr: maya.premiumCount });
  const mayaPub = maya ? maya.posts.filter((x) => x.tier === 'public') : [];
  check('sample public posts have text and art', mayaPub.length === 2 && mayaPub[0].text.startsWith('Golden hour') && mayaPub[0].media.length === 1 && mayaPub[1].media.length === 0, mayaPub);
  check('sample premium posts are locked for non-subscribers', maya && maya.posts.filter((x) => x.tier === 'premium').every((x) => x.locked && x.text === '' && x.media.length === 1 && x.media.every((m) => m.locked && !m.id)), maya && maya.posts);
  check('state carries the live BTC rate', r.data.state.config.btcUsd && r.data.state.config.btcUsd.usd === 100000, r.data.state.config);
  const aId = r.data.state.me.id;
  const A2 = new Client('A2');
  r = await signin(A2, aEmail, { name: 'Dup' });
  check('existing email signs into same account', r.status === 200 && r.data.state.me.id === r.data.state.me.id && r.data.state.me.name === 'Ava Creator', r.data && r.data.state && r.data.state.me);
  r = await A2.post('auth/verify', { email: aEmail, code: await lastCode(aEmail) });
  check('code is single-use', r.status === 400, r);

  // --- uploads
  const p1 = `u/${aId}/${rnd()}.png`;
  const up1 = await A.upload(p1, PNG, 'image/png');
  check('A presigned upload ok', up1 && up1.pathname === p1, up1);
  r = await A.post('uploads', { pathname: p1 });
  check('A register upload', r.status === 200 && r.data.media && r.data.media.id && /^http:\/\/127\.0\.0\.1:4555\/u\//.test(r.data.media.url), r);
  const m1 = r.data.media.id;
  const signedUrl = r.data.media.url;
  const fetched = await fetch(signedUrl);
  check('signed media URL serves file', fetched.status === 200 && (await fetched.arrayBuffer()).byteLength === PNG.length, fetched.status);
  const tampered = await fetch(signedUrl.replace(/vercel-blob-signature=[^&]+/, 'vercel-blob-signature=xyz'));
  check('tampered URL rejected by store', tampered.status === 403, tampered.status);
  r = await A.post('uploads', { pathname: p1 });
  check('register is idempotent', r.status === 200 && r.data.media.id === m1, r);
  let err = null;
  try {
    await A.upload(`u/someoneelse/${rnd()}.png`, PNG, 'image/png');
  } catch (e) {
    err = e;
  }
  check('upload outside own folder refused', !!err);
  err = null;
  try {
    await A.upload(`u/${aId}/${rnd()}.exe`, PNG, 'application/octet-stream');
  } catch (e) {
    err = e;
  }
  check('unsupported type refused', !!err);
  err = null;
  try {
    await A.upload(`u/${aId}/${rnd()}.png`, PNG, 'image/jpeg');
  } catch (e) {
    err = e;
  }
  check('content-type mismatch refused by store', !!err);
  r = await A.post('uploads', { pathname: `u/${aId}/${rnd()}.png` });
  check('registering a missing upload fails', r.status === 400 && r.data.error.code === 'upload_missing', r);
  r = await anon.post('upload', { type: 'blob.generate-presigned-url', payload: { pathname: `u/x/${rnd()}.png`, multipart: false, clientPayload: null } });
  check('upload token requires auth', r.status === 401, r);

  // --- profile: a profile photo (avatar) and background media, both separate from posts
  const prof = { name: 'Ava', age: 25, city: 'Porto', bio: 'Hi there', interests: ['Art', 'Film'], premiumPrice: 1235, msgPrice: 300, customOn: true, customPrice: 2000, avatar: { art: 41 } };
  r = await A.put('profile', { ...prof, avatar: undefined, media: [{ id: m1 }] });
  check('profile needs a profile photo', r.status === 400 && r.data.error.code === 'no_avatar', r);
  r = await A.put('profile', { ...prof, media: [] });
  check('profile needs background media', r.status === 400 && r.data.error.code === 'no_media', r);
  r = await A.put('profile', { ...prof, avatar: { id: m1 }, media: [{ id: m1 }] });
  check('one upload cannot be both the avatar and the background', r.status === 400, r);
  const pv = `u/${aId}/${rnd()}.mp4`;
  await A.upload(pv, Buffer.from('not really a video'), 'video/mp4');
  r = await A.post('uploads', { pathname: pv });
  const mv = r.data.media && r.data.media.id;
  check('video upload registered', r.status === 200 && r.data.media.t === 'video', r.data);
  r = await A.put('profile', { ...prof, avatar: { id: mv }, media: [{ id: m1 }] });
  check('a video cannot be the profile photo', r.status === 400 && r.data.error.code === 'avatar_video', r);
  r = await A.put('profile', { ...prof, age: 17, media: [{ id: m1, tier: 'public' }] });
  check('profile rejects under 18', r.status === 400, r);
  r = await A.put('profile', { ...prof, interests: ['a', 'b', 'c', 'd', 'e', 'f'], media: [{ id: m1, tier: 'public' }] });
  check('profile rejects >5 interests', r.status === 400, r);
  r = await A.put('profile', { ...prof, media: [{ id: 'm_doesnotexist000', tier: 'public' }] });
  check('profile rejects unknown media', r.status === 400, r);
  r = await A.put('profile', { ...prof, premiumPrice: 0, media: [{ id: m1, tier: 'public' }] });
  check('profile rejects a $0 premium price', r.status === 400, r);
  r = await A.put('profile', { ...prof, premiumPrice: 99, media: [{ id: m1, tier: 'public' }] });
  check('profile rejects premium below $1', r.status === 400 && r.data.error.message.includes('from $1 to $500 a month'), r.data);
  r = await A.put('profile', { ...prof, premiumPrice: 50001, media: [{ id: m1, tier: 'public' }] });
  check('profile rejects premium above $500', r.status === 400, r);
  r = await A.put('profile', { ...prof, premiumPrice: 1234.5, media: [{ id: m1, tier: 'public' }] });
  check('profile rejects fractional cents', r.status === 400, r);
  r = await A.put('profile', { ...prof, customPrice: 100001, media: [{ id: m1, tier: 'public' }] });
  check('profile rejects custom above $1,000', r.status === 400 && r.data.error.message.includes('$1,000'), r);
  r = await A.put('profile', { ...prof, media: [{ id: m1 }, { art: 5, tier: 'premium' }, { id: mv }] });
  check('A profile saved', r.status === 200, r);
  let aProf = r.data && r.data.state.profiles.find((p) => p.id === aId);
  check('A profile in own state', aProf && aProf.media.length === 3 && aProf.premiumPrice === 1235 && aProf.msgPrice === 300 && aProf.customPrice === 2000, aProf);
  check('background media is always public', aProf && aProf.media.every((m) => m.tier === 'public' && !m.locked) && aProf.media[2].t === 'video', aProf && aProf.media);
  check('avatar saved separately', aProf && aProf.avatar && aProf.avatar.t === 'art' && aProf.avatar.seed === 41 && aProf.avatar.id && aProf.posts.length === 0 && aProf.postCount === 0, aProf && aProf.avatar);
  const avArt = aProf.avatar.id;
  r = await A.put('profile', { ...prof, avatar: { id: avArt }, media: aProf.media.map((m) => ({ id: m.id })) });
  check('saving again keeps the same avatar and background', r.status === 200 && r.data.state.profiles.find((p) => p.id === aId).avatar.id === avArt && r.data.state.profiles.find((p) => p.id === aId).media.length === 3, r.data);
  const pa = `u/${aId}/${rnd()}.png`;
  await A.upload(pa, PNG, 'image/png');
  const ma = (await A.post('uploads', { pathname: pa })).data.media.id;
  r = await A.put('profile', { ...prof, avatar: { id: ma }, media: aProf.media.map((m) => ({ id: m.id })) });
  aProf = r.data.state.profiles.find((p) => p.id === aId);
  check('an uploaded photo becomes the avatar and the old one is removed', r.status === 200 && aProf.avatar.id === ma && /^http/.test(aProf.avatar.url), r.data);
  r = await A.put('profile', { ...prof, avatar: { id: avArt }, media: aProf.media.map((m) => ({ id: m.id })) });
  check('a replaced avatar cannot be reused', r.status === 400 && r.data.error.code === 'media_missing', r);

  // --- posts: text with up to 4 photos or videos, public or premium
  r = await A.post('posts', { text: '   ', items: [] });
  check('an empty post is refused', r.status === 400 && r.data.error.code === 'empty_post', r);
  r = await A.post('posts', { text: 'x'.repeat(281) });
  check('post text over 280 characters is refused', r.status === 400, r);
  r = await A.post('posts', { text: 'Too many', items: Array.from({ length: 5 }, (_, i) => ({ art: i })) });
  check('more than 4 photos or videos is refused', r.status === 400, r);
  r = await A.post('posts', { text: 'Uses a background photo', items: [{ id: m1 }] });
  check('background media cannot be reused in a post', r.status === 400 && r.data.error.code === 'media_missing', r);
  r = await A.post('posts', { text: 'First post\nwith a line break', tier: 'public' });
  aProf = r.data && r.data.state.profiles.find((p) => p.id === aId);
  check('text-only public post', r.status === 200 && aProf.posts.length === 1 && aProf.posts[0].text === 'First post\nwith a line break' && aProf.posts[0].media.length === 0 && aProf.postCount === 1, aProf && aProf.posts);
  const pp = `u/${aId}/${rnd()}.png`;
  await A.upload(pp, PNG, 'image/png');
  const mp = (await A.post('uploads', { pathname: pp })).data.media.id;
  r = await A.post('posts', { text: 'Premium set', tier: 'premium', items: [{ id: mp }, { art: 6 }] });
  aProf = r.data && r.data.state.profiles.find((p) => p.id === aId);
  check('premium post with 2 photos', r.status === 200 && aProf.premiumCount === 1 && aProf.posts[0].tier === 'premium' && aProf.posts[0].text === 'Premium set' && aProf.posts[0].media.length === 2 && /^http/.test(aProf.posts[0].media[0].url), aProf && aProf.posts);
  check('newest post first', aProf.posts[1].text.startsWith('First post'), aProf.posts.map((x) => x.text));

  // --- collector B
  const B = new Client('B');
  r = await signin(B, `collector${run}@example.test`, { name: 'Ben Collector', role: 'collector' });
  check('B signup', r.status === 200, r);
  const bId = r.data.state.me.id;
  let bView = r.data.state.profiles.find((p) => p.id === aId);
  check('B sees A', !!bView, r.data.state.profiles.map((p) => p.id));
  const bPrem = bView && bView.posts.find((x) => x.tier === 'premium');
  check('A premium post locked for B', bPrem && bPrem.locked === true && bPrem.text === '' && bPrem.media.length === 2 && bPrem.media.every((m) => m.locked && !m.url && !m.id), bPrem);
  check('A public post visible to B', bView && bView.posts.some((x) => x.tier === 'public' && x.text.startsWith('First post') && !x.locked), bView && bView.posts);
  check('A avatar and background have URLs for B', bView && /^http/.test(bView.avatar.url) && /^http/.test(bView.media[0].url) && bView.media.length === 3, bView && { av: bView.avatar, m: bView.media });

  r = await B.post('collect', { pid: aId, on: true });
  check('B collects A', r.status === 200 && r.data.state.myCollects.some(([p]) => p === aId), r.data && r.data.state && r.data.state.myCollects);
  r = await B.post('collect', { pid: bId, on: true });
  check('cannot collect self', r.status === 400, r);
  r = await B.post('like', { pid: aId, on: true });
  check('likes are gone: no like endpoint', r.status === 404, r.status);
  r = await A.get('state');
  check('A sees collector B', r.data.collectors.some(([c]) => c === bId) && r.data.names[bId] === 'Ben Collector', { c: r.data.collectors, n: r.data.names });
  check('likes are gone: no like data in state', !('likesOnMe' in r.data) && !('myLikes' in r.data) && r.data.profiles.every((p) => !('likes' in p)), Object.keys(r.data));

  // --- wallet & purchases
  await setRate(100000);
  r = await B.post('purchases', { pid: aId, kind: 'premium', price: 1235, sats: 12350 });
  check('insufficient funds 402', r.status === 402, r);
  r = await B.post('wallet/topup', { amount: 25 });
  check('odd top-up rejected', r.status === 400, r);
  r = await B.post('wallet/topup', { amount: 25000 });
  check('top-up 25,000 sats, worth $25 at the time', r.status === 200 && r.data.added === 25000 && r.data.usd === 25 && r.data.state.wallet.balance === 25000 && r.data.state.wallet.topups[0].usd === 25 && r.data.state.config.currency === 'BTC', r.data && r.data.state && r.data.state.wallet);
  r = await B.post('purchases', { pid: aId, kind: 'premium', price: 500, sats: 5000 });
  check('stale dollar price 409', r.status === 409 && r.data.error.code === 'price_changed' && r.data.error.message.includes('$12.35') && r.data.state, r.data);
  r = await B.post('purchases', { pid: aId, kind: 'premium', price: 1235, sats: 11000 });
  check('bitcoin amount off by more than 2% is refused', r.status === 409 && r.data.error.code === 'price_changed' && r.data.error.message.includes('₿0.0001235') && r.data.state && r.data.state.wallet.balance === 25000, r.data);
  r = await B.post('purchases', { pid: aId, kind: 'premium', price: 1235 });
  check('a payment needs the bitcoin amount', r.status === 409, r);
  r = await B.post('purchases', { pid: aId, kind: 'premium', price: 1235, sats: 12350 });
  check('buy premium: $12.35 paid as 12,350 sats', r.status === 200 && r.data.state.wallet.balance === 12650 && r.data.purchaseId, r.data && r.data.state && r.data.state.wallet);
  const pb = r.data.state.buys.find((b) => b.kind === 'premium');
  check('purchase records the dollar price and the sats', pb && pb.usd === 12.35 && pb.amount === 12350, pb);
  bView = r.data.state.profiles.find((p) => p.id === aId);
  const bOpen = bView.posts.find((x) => x.tier === 'premium');
  check('premium unlocked for B', bOpen && !bOpen.locked && bOpen.text === 'Premium set' && bOpen.media.length === 2 && bOpen.media[0].id && /^http/.test(bOpen.media[0].url), bOpen);
  r = await B.post('purchases', { pid: aId, kind: 'premium', price: 1235, sats: 12350 });
  check('premium not charged twice', r.status === 200 && r.data.already === true && r.data.state.wallet.balance === 12650, r.data && { a: r.data.already, w: r.data.state && r.data.state.wallet });
  r = await B.post('purchases', { pid: bId, kind: 'premium', price: 1235, sats: 12350 });
  check('cannot buy from self', r.status === 400, r);
  let capHit = null;
  for (let i = 0; i < 40; i++) {
    const t = await B.post('wallet/topup', { amount: 1000000 });
    if (t.status !== 200) {
      capHit = t;
      break;
    }
  }
  check('wallet cap enforced', capHit && capHit.status === 400 && capHit.data.error.code === 'wallet_limit', capHit);
  r = await B.get('state');
  check('wallet never above ₿0.05', r.data.wallet.balance <= 5000000 && r.data.wallet.balance > 4000000, r.data.wallet.balance);

  // --- messaging rules
  r = await B.post('messages', { to: aId, text: 'Hi Ava!' });
  check('B cannot message A before unlocking', r.status === 403, r);
  r = await A.post('messages', { to: bId, text: 'Thanks for collecting me' });
  check('A can message collector B', r.status === 200 && r.data.thread.length === 1, r);
  r = await B.post('messages', { to: aId, text: 'Hi Ava!' });
  check('B can reply once A wrote', r.status === 200 && r.data.thread.length === 2 && r.data.thread[1].me === true, r);
  r = await B.post('messages', { to: aId, text: '   ' });
  check('empty message rejected', r.status === 400, r);
  r = await B.post('messages', { to: aId, text: 'x'.repeat(501) });
  check('long message rejected', r.status === 400, r);
  r = await B.get('thread/' + aId);
  check('thread endpoint', r.status === 200 && r.data.thread.length === 2, r);
  r = await B.post('purchases', { pid: aId, kind: 'msg', price: 300, sats: 3000 });
  check('buy messaging', r.status === 200 && r.data.state.buys.some((b) => b.kind === 'msg' && b.pid === aId), r.status);

  // --- custom request & delivery
  r = await B.post('purchases', { pid: aId, kind: 'custom', price: 2000, sats: 19800, note: 'hey', mt: 'video' });
  check('custom needs a real note', r.status === 400, r);
  r = await B.post('purchases', { pid: aId, kind: 'custom', price: 2000, sats: 19800, note: 'A sunset photo please', mt: 'photo' });
  check('custom request bought for the shown amount (within 2%)', r.status === 200 && r.data.purchaseId && r.data.state.buys.find((b) => b.id === r.data.purchaseId).amount === 19800, r);
  const reqId = r.data.purchaseId;
  r = await B.post('deliveries', { purchaseId: reqId, items: [{ art: 3 }] });
  check('buyer cannot deliver', r.status === 404, r);
  r = await A.post('deliveries', { purchaseId: reqId, items: [{ id: m1 }] });
  check('cannot deliver media already on profile', r.status === 400, r);
  const p2 = `u/${aId}/${rnd()}.png`;
  await A.upload(p2, PNG, 'image/png');
  r = await A.post('uploads', { pathname: p2 });
  const m2 = r.data.media.id;
  r = await A.post('deliveries', { purchaseId: reqId, items: [{ id: m2 }, { art: 77 }], note: 'Enjoy' });
  check('A delivers', r.status === 200 && r.data.state.delivBy[reqId] && r.data.state.delivBy[reqId].media.length === 2, r.status);
  r = await A.post('deliveries', { purchaseId: reqId, items: [{ art: 1 }] });
  check('cannot deliver twice', r.status === 409, r);
  r = await B.get('state');
  const dv = r.data.delivTo[reqId];
  check('B receives delivery', dv && dv.pid === aId && dv.note === 'Enjoy' && dv.media.length === 2 && /^http/.test(dv.media[0].url), dv);

  // --- earnings
  r = await A.get('state');
  const salesTotal = r.data.sales.reduce((s, x) => s + x.amount, 0);
  const salesUsd = r.data.sales.reduce((s, x) => s + x.usd, 0);
  check('A sales recorded in sats with their dollar prices', r.data.sales.length === 3 && salesTotal === 35150 && Math.abs(salesUsd - 35.35) < 1e-9, r.data.sales);
  r = await A.post('wallet/payout', {});
  const po = r.data && r.data.state.wallet.payouts[0];
  check('A payout', r.status === 200 && r.data.state.wallet.payouts.length === 1 && po.amount === 9880 + 2400 + 15840 && po.usd === 28.12, r.data && r.data.state && r.data.state.wallet);
  r = await A.post('wallet/payout', {});
  check('no double payout', r.status === 400, r);

  // --- premium posts are a monthly subscription
  if (!db) throw new Error('DATABASE_URL is needed for the subscription tests');
  r = await B.get('state');
  let bBal = r.data.wallet.balance;
  let bSub = subOf(r.data, 'premium', aId);
  check('premium is a monthly subscription', bSub && bSub.active && bSub.autoRenew && bSub.period === 'month' && bSub.price === 12350 && bSub.usd === 12.35 && bSub.end > Date.now() + 27 * 864e5, bSub);
  r = await A.get('state');
  check('creator sees 1 subscriber', r.data.subscribers === 1, r.data.subscribers);
  r = await B.post('subscriptions/renewal', { kind: 'premium', pid: aId, on: false });
  bSub = r.data && subOf(r.data.state, 'premium', aId);
  check('cancel renewal keeps access to the end', r.status === 200 && bSub.autoRenew === false && bSub.active && r.data.state.profiles.find((p) => p.id === aId).posts.some((x) => x.tier === 'premium' && !x.locked), r.data);
  r = await B.post('purchases', { pid: aId, kind: 'premium', price: 1235, sats: 12350 });
  bSub = r.data && subOf(r.data.state, 'premium', aId);
  check('subscribing while canceled resumes without a charge', r.status === 200 && r.data.already === true && bSub.autoRenew === true && r.data.state.wallet.balance === bBal, r.data);
  await expire(bId, 'premium');
  r = await B.get('state');
  bSub = subOf(r.data, 'premium', aId);
  check('premium renews from the wallet when the period ends', bSub.active && bSub.end > Date.now() + 27 * 864e5 && r.data.wallet.balance === bBal - 12350 && r.data.buys.filter((b) => b.kind === 'premium').length === 2 && r.data.buys.some((b) => b.kind === 'premium' && b.renewal), { bSub, bal: r.data.wallet.balance, bBal });
  bBal -= 12350;
  await setRate(125000); // $12.35 = 9,880 sats
  await expire(bId, 'premium');
  r = await A.get('state');
  const lastSale = r.data.sales.filter((x) => x.kind === 'premium').sort((a, b) => b.at - a.at)[0];
  check('renewal also settles when the creator loads, in sats at the rate of the day', r.data.sales.filter((x) => x.kind === 'premium').length === 3 && r.data.sales.filter((x) => x.renewal).length === 2 && lastSale.amount === 9880 && lastSale.usd === 12.35, r.data.sales);
  bBal -= 9880;
  await setRate(100000);
  aProf = r.data.profiles.find((p) => p.id === aId);
  r = await A.put('profile', { ...prof, premiumPrice: 1300, avatar: { id: aProf.avatar.id }, media: aProf.media.map((m) => ({ id: m.id })) });
  check('creator raises the premium price', r.status === 200, r);
  await expire(bId, 'premium');
  r = await B.get('state');
  bSub = subOf(r.data, 'premium', aId);
  bView = r.data.profiles.find((p) => p.id === aId);
  check('a price rise ends the subscription instead of charging', !bSub.active && bSub.reason === 'price_up' && r.data.wallet.balance === bBal && bView.posts.filter((x) => x.tier === 'premium').every((x) => x.locked), { bSub, bal: r.data.wallet.balance, bBal });
  r = await B.post('purchases', { pid: aId, kind: 'premium', price: 1300, sats: 13000 });
  check('resubscribe at the new price', r.status === 200 && r.data.already === false && r.data.state.wallet.balance === bBal - 13000 && subOf(r.data.state, 'premium', aId).active && subOf(r.data.state, 'premium', aId).usd === 13, r.data);
  await db.query('update users set balance_sats = 5 where id = $1', [bId]);
  await expire(bId, 'premium');
  r = await B.get('state');
  bSub = subOf(r.data, 'premium', aId);
  check('a short wallet ends the subscription', !bSub.active && bSub.reason === 'insufficient_funds' && r.data.wallet.balance === 5, bSub);
  r = await B.post('subscriptions/renewal', { kind: 'premium', pid: aId, on: true });
  check('an ended subscription cannot be resumed', r.status === 404, r);
  r = await B.post('wallet/topup', { amount: 500000 });
  check('top-up any whole-sat amount', r.status === 200 && r.data.state.wallet.balance === 500005, r.data && r.data.state && r.data.state.wallet);
  r = await B.post('wallet/topup', { usd: 50 });
  check('dollar top-ups start at $1', r.status === 400, r);
  r = await B.post('wallet/topup', { usd: 1000 });
  check('top up $10 of bitcoin at the live rate', r.status === 200 && r.data.added === 10000 && r.data.usd === 10 && r.data.state.wallet.balance === 510005 && r.data.state.wallet.topups[r.data.state.wallet.topups.length - 1].usd === 10, r.data && { added: r.data.added, w: r.data.state && r.data.state.wallet.topups });

  // --- premium account: needed for Available, priced in USD, paid in BTC at the live rate
  const Q = new Client('Q');
  await setRate(100000);
  r = await A.post('availability', { on: true });
  check('Available needs the premium account', r.status === 402 && r.data.error.code === 'plan_required', r);
  r = await Q.get('plan/quote');
  const quote = r.data && r.data.quote;
  check('plan quote at the live rate', r.status === 200 && quote.btcUsd === 100000 && quote.week.usd === 125 && quote.week.sats === 125000 && quote.month.usd === 395 && quote.month.sats === 395000, r.data);
  r = await A.post('plan', { period: 'week', price: 125000 });
  check('plan needs funds', r.status === 402, r);
  r = await A.post('wallet/topup', { amount: 200000 });
  const aBal = r.data.state.wallet.balance;
  r = await A.post('plan', { period: 'week', price: 100000 });
  check('a stale plan quote is refused', r.status === 409 && r.data.error.code === 'price_changed', r);
  await setRate(125000);
  r = await A.post('plan', { period: 'week', price: 125000 });
  check('the quote is checked against the live rate', r.status === 409, r);
  r = await A.post('plan', { period: 'week', price: 100500 });
  let aPlan = r.data && subOf(r.data.state, 'plan');
  check('weekly premium account charged at the live rate (within 2%)', r.status === 200 && r.data.charged === true && aPlan.active && aPlan.period === 'week' && aPlan.usd === 125 && aPlan.end > Date.now() + 6.9 * 864e5 && aPlan.end < Date.now() + 7.1 * 864e5 && r.data.state.wallet.balance === aBal - 100500 && r.data.state.wallet.plans.length === 1 && r.data.state.wallet.plans[0].usd === 125, r.data && { aPlan, w: r.data.state && r.data.state.wallet });
  r = await A.post('availability', { on: true });
  check('Available on with the premium account', r.status === 200 && r.data.state.profiles.find((p) => p.id === aId).available === true, r);
  r = await B.get('state');
  check('collector sees them available', r.data.profiles.find((p) => p.id === aId).available === true, r.status);
  r = await A.post('plan', { period: 'month' });
  aPlan = r.data && subOf(r.data.state, 'plan');
  check('switching to monthly costs nothing now', r.status === 200 && r.data.charged === false && aPlan.period === 'month' && r.data.state.wallet.balance === aBal - 100500, r.data);
  r = await A.post('subscriptions/renewal', { kind: 'plan', on: false });
  check('cancel plan renewal keeps Available until the end', r.status === 200 && subOf(r.data.state, 'plan').autoRenew === false && r.data.state.profiles.find((p) => p.id === aId).available === true, r.data);
  r = await A.post('subscriptions/renewal', { kind: 'plan', on: true });
  check('resume plan renewal', r.status === 200 && subOf(r.data.state, 'plan').autoRenew === true, r.data);
  await expire(aId, 'plan'); // $395 at $125,000/BTC = 316,000 sats, more than the wallet holds
  r = await A.get('state');
  aPlan = subOf(r.data, 'plan');
  check('a short wallet ends the plan and switches Available off', !aPlan.active && aPlan.reason === 'insufficient_funds' && r.data.profiles.find((p) => p.id === aId).available === false && r.data.wallet.balance === aBal - 100500, { aPlan, bal: r.data.wallet.balance });
  r = await B.get('state');
  check('collector no longer sees them available', r.data.profiles.find((p) => p.id === aId).available === false, r.status);
  r = await A.post('availability', { on: true });
  check('Available refused once the plan ends', r.status === 402, r);
  r = await A.post('wallet/topup', { amount: 900000 });
  const aBal2 = r.data.state.wallet.balance;
  await setRate(100000);
  r = await A.post('plan', { period: 'month', price: 395000 });
  check('monthly premium account', r.status === 200 && r.data.charged === true && r.data.state.wallet.balance === aBal2 - 395000 && subOf(r.data.state, 'plan').end > Date.now() + 27 * 864e5, r.data);
  await setRate(200000); // $395 = 197,500 sats
  await expire(aId, 'plan');
  r = await A.get('state');
  aPlan = subOf(r.data, 'plan');
  check('renewal is charged at the rate of the day', aPlan.active && aPlan.period === 'month' && r.data.wallet.plans[r.data.wallet.plans.length - 1].amount === 197500 && r.data.wallet.balance === aBal2 - 395000 - 197500, { aPlan, w: r.data.wallet });
  await fetch(`${MOCK}/__rate?fail=1`);
  r = await Q.get('plan/quote');
  check('quote falls back to the last good rate when the feed is down', r.status === 200 && r.data.quote.btcUsd === 200000, r.data);
  await setRate(100000);
  r = await A.post('availability', { on: true });
  check('availability on', r.status === 200 && r.data.state.profiles.find((p) => p.id === aId).available === true, r.status);

  // --- places: where someone shows on the map while Available, besides their city
  r = await A.post('locations', { name: '  Bairro   Alto ' });
  const aLocs = r.data && r.data.state && r.data.state.profiles.find((p) => p.id === aId).places;
  const l0 = aLocs && aLocs[0];
  check('add a place', r.status === 200 && aLocs.length === 1 && l0.name === 'Bairro Alto' && l0.pos.x >= 0.1 && l0.pos.x <= 0.9 && l0.pos.y >= 0.12 && l0.pos.y <= 0.56, r.data && (aLocs || r.data));
  r = await A.post('locations', { name: 'bairro alto' });
  check('the same place twice is refused', r.status === 400 && r.data.error.code === 'duplicate', r);
  r = await A.post('locations', { name: 'PORTO' });
  check('the profile city is refused as a place', r.status === 400 && r.data.error.code === 'duplicate', r);
  r = await A.post('locations', { name: 'x' });
  check('a place needs a name', r.status === 400, r);
  for (const n of ['Belém', 'Alfama', 'Cascais']) r = await A.post('locations', { name: n });
  check('up to four places', r.status === 200 && r.data.state.profiles.find((p) => p.id === aId).places.length === 4, r.status);
  r = await A.post('locations', { name: 'Sintra' });
  check('a fifth place is refused', r.status === 400 && r.data.error.code === 'too_many', r);
  r = await B.get('state');
  let bA = r.data.profiles.find((p) => p.id === aId);
  check('collector sees every place while A is available', bA.available === true && bA.places.map((l) => l.name).join() === 'Bairro Alto,Belém,Alfama,Cascais', bA.places);
  r = await B.post('locations', { name: 'Somewhere' });
  check('places need a profile', r.status === 400 && r.data.error.code === 'no_profile', r);
  r = await B.post('locations/delete', { id: l0.id });
  check('cannot remove someone else’s place', r.status === 404, r);
  r = await A.post('locations/delete', { id: l0.id });
  check('remove a place', r.status === 200 && r.data.state.profiles.find((p) => p.id === aId).places.length === 3, r.status);
  r = await A.post('locations', { name: 'Bairro Alto' });
  const again = r.data && r.data.state.profiles.find((p) => p.id === aId).places.find((l) => l.name === 'Bairro Alto');
  check('a place keeps its spot on the map', again && again.pos.x === l0.pos.x && again.pos.y === l0.pos.y, { again, l0 });

  r = await A.post('availability', { on: false });
  check('availability off', r.status === 200 && r.data.state.profiles.find((p) => p.id === aId).available === false, r.status);
  check('A still sees own places when not available', r.data.state.profiles.find((p) => p.id === aId).places.length === 4, r.status);
  r = await B.get('state');
  bA = r.data.profiles.find((p) => p.id === aId);
  check('places are hidden from others while A is not available', bA.available === false && bA.places.length === 0, bA.places);

  // --- deleting posts
  aProf = (await A.get('state')).data.profiles.find((p) => p.id === aId);
  const premPost = aProf.posts.find((x) => x.tier === 'premium');
  r = await B.post('posts/delete', { id: premPost.id });
  check('cannot delete someone else’s post', r.status === 404, r);
  const blobsBefore = (await db.query('select count(*)::int as n from media where post_id = $1', [premPost.id])).rows[0].n;
  r = await A.post('posts/delete', { id: premPost.id });
  aProf = r.data && r.data.state.profiles.find((p) => p.id === aId);
  const left = (await db.query('select count(*)::int as n from media where post_id = $1', [premPost.id])).rows[0].n;
  check('delete a post and its photos', r.status === 200 && blobsBefore === 2 && left === 0 && !aProf.posts.some((x) => x.id === premPost.id) && aProf.premiumCount === 0 && aProf.postCount === 1, { s: r.status, blobsBefore, left });
  const stats = await (await fetch(MOCK + '/__stats')).json();
  check('the deleted post’s upload is removed from storage', !stats.pathnames.includes(pp) && stats.pathnames.includes(pa), stats.pathnames.length);
  r = await A.post('posts/delete', { id: premPost.id });
  check('deleting it again is 404', r.status === 404, r);

  // --- prefs
  r = await B.post('prefs', { role: 'collected' });
  check('prefs role', r.status === 200 && r.data.state.prefs.role === 'collected', r.status);
  r = await B.post('prefs', { role: 'admin' });
  check('prefs invalid role', r.status === 400, r);
  r = await B.post('prefs', { readAt: { [aId]: Date.now() }, seenAlertsAt: Date.now() });
  check('prefs readAt', r.status === 200 && r.data.state.prefs.readAt[aId] > 0 && r.data.state.prefs.seenAlertsAt > 0, r.status);

  // --- reports & admin
  r = await B.post('reports', { uid: aId, reason: 'spam', details: 'test report' });
  check('B reports A', r.status === 200, r);
  r = await B.post('reports', { uid: aId, reason: 'nonsense' });
  check('report needs valid reason', r.status === 400, r);
  r = await B.get('admin/reports');
  check('non-admin blocked from admin', r.status === 403, r);
  const Adm = new Client('admin');
  r = await signin(Adm, 'admin@example.test', { name: 'Admin' });
  check('admin signed in', r.status === 200 && r.data.state.me.isAdmin === true, r.status);
  r = await Adm.get('admin/reports');
  const rep = r.data && r.data.reports.find((x) => x.target === aId);
  check('admin sees report', r.status === 200 && rep && rep.reason === 'spam', r.data);
  r = await Adm.post('admin/action', { action: 'hide', uid: aId });
  check('admin hides A', r.status === 200, r);
  r = await B.get('state');
  check('hidden profile gone for B', !r.data.profiles.some((p) => p.id === aId), r.data.profiles.map((p) => p.id));
  r = await A.get('state');
  check('A sees own hidden flag', r.data.profiles.find((p) => p.id === aId).hidden === true, r.status);
  r = await B.post('collect', { pid: aId, on: true });
  check('cannot collect hidden profile', r.status === 404, r);
  r = await Adm.post('admin/action', { action: 'unhide', uid: aId });
  check('admin unhides A', r.status === 200, r);
  r = await Adm.get('admin/reports');
  check('report resolved after action', !r.data.reports.some((x) => x.target === aId), r.data.reports);

  // --- blocks
  r = await B.post('blocks', { uid: aId, on: true });
  check('B blocks A', r.status === 200 && r.data.state.blocked.includes(aId) && !r.data.state.profiles.some((p) => p.id === aId) && !r.data.state.threads[aId], r.status);
  r = await A.get('state');
  check('A no longer sees B', !r.data.collectors.some(([c]) => c === bId) && !r.data.threads[bId], { c: r.data.collectors, t: Object.keys(r.data.threads) });
  r = await A.post('messages', { to: bId, text: 'hello?' });
  check('A cannot message blocker', r.status === 403, r);
  r = await B.post('blocks', { uid: aId, on: false });
  check('B unblocks A', r.status === 200 && r.data.state.profiles.some((p) => p.id === aId), r.status);

  // --- sessions
  r = await A.post('auth/logout', {});
  check('logout', r.status === 200 && !A.cookie, r);
  r = await A.get('state');
  check('logged out state 401', r.status === 401, r);
  r = await signin(A, aEmail);
  check('sign back in with code', r.status === 200 && r.data.state.me.id === aId, r.status);

  // --- banned accounts
  const C = new Client('C');
  r = await signin(C, `spam${run}@example.test`, { name: 'Spammer' });
  const cId = r.data.state.me.id;
  r = await Adm.post('admin/action', { action: 'ban', uid: cId });
  check('admin bans C', r.status === 200, r);
  r = await C.get('state');
  check('banned session dropped', r.status === 401 || r.status === 403, r);
  r = await signin(C, `spam${run}@example.test`);
  check('banned cannot log in', r.status === 403, r);

  // --- rate limiting
  let limited = false;
  for (let i = 0; i < 8; i++) {
    const t = await anon.post('auth/request-code', { email: `nobody${i}${run}@example.test` });
    if (t.status === 429) { limited = true; break; }
  }
  for (let i = 0; i < 25 && !limited; i++) {
    const t = await anon.post('auth/request-code', { email: `flood${i}${run}@example.test` });
    if (t.status === 429) limited = true;
  }
  check('login attempts rate limited', limited);

  // --- account deletion
  const statsBefore = await (await fetch(MOCK + '/__stats')).json();
  r = await A.post('account/delete', { confirm: 'yes' });
  check('delete needs DELETE', r.status === 400, r);
  r = await A.post('account/delete', { confirm: 'DELETE' });
  check('A deleted', r.status === 200, r);
  const statsAfter = await (await fetch(MOCK + '/__stats')).json();
  check('A blobs removed', !statsAfter.pathnames.some((p) => p.startsWith(`u/${aId}/`)), { before: statsBefore.pathnames.length, after: statsAfter.pathnames });
  r = await B.get('state');
  check('B purchases kept without seller', r.data.buys.length >= 3 && r.data.buys.every((b) => b.pid === null), r.data.buys);
  check('A gone from B view', !r.data.profiles.some((p) => p.id === aId) && !r.data.threads[aId], r.status);
  r = await A.get('state');
  check('deleted account signed out', r.status === 401, r);

  if (db) await db.end();
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log(failures.map((f) => ' - ' + f).join('\n'));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
