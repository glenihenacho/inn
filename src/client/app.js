import { uploadPresigned } from '@vercel/blob/client';
import { openCheckout, bankToken, uploadDocument } from './card.js';

let started = false;

export function start(root) {
  if (started || !root) return;
  started = true;
  const app = root;

  const FEE = 0.2, MAXMEDIA = 12, MAXPOST = 4, POST_MAX = 280, MB = 1024 * 1024;
  // Prices are US dollars in whole cents. Payments, balances and earnings are whole satoshis
  // (1 BTC = 100,000,000 sats), paid at the live BTC/USD rate. Limits mirror src/server/money.js.
  const SATS = 1e8, PRICE_MIN = 100, PRICE_MAX = 50000, CUSTOM_MAX = 100000, WALLET_CAP = 5000000, MAX_PLACES = 4;
  const PREM_DEF = 800, MSG_DEF = 500, CUS_DEF = 2500, TOPUPS = [1000, 2500, 5000, 10000], TOPUP_BTC = 25000;
  const ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,video/quicktime';
  const INTERESTS = ['Photography', 'Coffee', 'Live music', 'Food', 'Vinyl', 'Cycling', 'Dance', 'Swimming', 'Travel', 'Design', 'Jazz', 'Sketching', 'Books', 'Running', 'Markets', 'Art', 'Hiking', 'Film', 'Yoga', 'Karaoke'];
  const REASONS = {spam: 'Spam or scam', fake: 'Fake profile or impersonation', inappropriate: 'Inappropriate photos or videos', underage: 'May be under 18', harassment: 'Harassment or hate', other: 'Something else'};
  const blankState = () => ({
    ts: 0, profiles: new Map(), myCollects: new Map(), collectors: new Map(),
    buys: [], sales: [], delivTo: new Map(), delivBy: new Map(), threads: new Map(), names: {}, blocked: new Set(),
    prefs: {role: null, seenAlertsAt: 0, readAt: {}}, wallet: {balance: 0, topups: [], payouts: [], plans: []}, subs: [], subscribers: 0, savedCard: null, payout: null
  });
  const S = Object.assign(blankState(), {
    uid: null, me: null, ready: false, pending: 0, config: {storage: false, blobAccess: 'private'},
    feedTab: 'explore', filter: {tag: '', custom: false, free: false}, muted: true, mIdx: {}, busy: false, lastBuy: null
  });

  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const now = () => Date.now();
  const r2 = n => Math.round((+n || 0) * 100) / 100;
  const btcStr = n => (Math.abs(Math.round(+n || 0)) / SATS).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
  const money = n => '₿' + btcStr(n);
  const usdC = c => { const n = Math.round(+c || 0); return (n < 0 ? '−' : '') + '$' + (Math.abs(n) / 100).toLocaleString('en-US', {minimumFractionDigits: n % 100 ? 2 : 0, maximumFractionDigits: 2}); };
  const usd = d => usdC(Math.round((+d || 0) * 100));
  const rate = () => { const r = S.config.btcUsd; return r && +r.usd > 0 ? +r.usd : 0; };
  const toSats = c => rate() ? Math.round((c / 100 / rate()) * SATS) : 0; // same rounding as the server
  const satsUsd = n => rate() ? Math.round(n / SATS * rate() * 100) : null; // cents at today's rate, or null
  const approx = n => { const c = satsUsd(n); return c == null ? '' : '≈ ' + usdC(c); };
  const card = () => S.config.stripe || ''; // Stripe's publishable key when payments are by card, '' for the demo wallet
  const BRANDS = {visa: 'Visa', mastercard: 'Mastercard', amex: 'Amex', discover: 'Discover', diners: 'Diners Club', jcb: 'JCB', unionpay: 'UnionPay', link: 'Link'};
  const cardName = c => c.last4 ? `${BRANDS[c.brand] || 'Card'} •••• ${c.last4}` : BRANDS[c.brand] || 'Saved card';
  const cardExpired = c => !!c.year && new Date(c.year, c.month) <= new Date(); // good to the end of its month
  const PAYDAY = 'Friday at 3 PM Eastern';
  const net = n => Math.floor(Math.round(+n || 0) * (100 - Math.round(FEE * 100)) / 100); // seller's share, same as the server
  const usdOf = x => x.usd != null ? +x.usd : (satsUsd(x.amount) || 0) / 100; // dollar price of a payment
  const netUsd = x => x.refunded ? 0 : x.card ? x.card.cents / 100 : Math.round(usdOf(x) * (100 - Math.round(FEE * 100))) / 100;
  const cents = v => { const m = /^\s*\$?\s*(\d{1,6})(?:[.,](\d{0,2}))?\s*$/.exec(String(v)); return m ? +m[1] * 100 + +((m[2] || '').padEnd(2, '0')) : NaN; };
  const dollarStr = c => c % 100 ? (c / 100).toFixed(2) : String(c / 100);
  const listJoin = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
  const clamp = (v, a, b, d) => Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d;
  const str = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : '';
  const DF = o => new Intl.DateTimeFormat(undefined, o);
  const fT = DF({hour: 'numeric', minute: '2-digit'}), fD = DF({month: 'short', day: 'numeric'}), fW = DF({weekday: 'short', month: 'short', day: 'numeric'}), fM = DF({month: 'long', year: 'numeric'});
  const fmtTime = t => fT.format(t);
  const fmtDT = t => fD.format(t) + ', ' + fT.format(t);
  const dayKey = t => new Date(t).toDateString();
  const fmtDay = t => dayKey(t) === dayKey(now()) ? 'Today' : dayKey(t) === dayKey(now() - 864e5) ? 'Yesterday' : fW.format(t);
  const ago = t => { const s = (now() - t) / 1000; return s < 60 ? 'now' : s < 3600 ? Math.floor(s / 60) + 'm' : s < 86400 ? Math.floor(s / 3600) + 'h' : s < 172800 ? 'Yesterday' : fD.format(t); };
  const fmtMonth = t => fM.format(t);
  const monthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); };
  const txId = at => 'C-' + Math.floor(at / 1000 % 2176782336).toString(36).toUpperCase().padStart(6, '0');
  const safeUrl = u => typeof u === 'string' && (/^https:\/\//.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(u)) ? u : null;
  const initials = name => esc(String(name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0] || '').join('').toUpperCase() || '?');

  const P = {
    back: '<path d="M15 5l-7 7 7 7"/>', close: '<path d="M6 6l12 12M18 6L6 18"/>', search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
    filter: '<path d="M4 7h16M7 12h10M10 17h4"/>', home: '<path d="M3 11l9-7 9 7v9h-6v-6H9v6H3z"/>', bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
    pin: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>', tack: '<path d="M8.5 3h7M9.5 3v6.2L6.5 13v1h11v-1l-3-3.8V3M12 14v7"/>', chat: '<path d="M4 5h16v11H9l-5 4z"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4.5 4.5-6 8-6s7 1.5 8 6"/>', wallet: '<path d="M4 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a1 1 0 0 1-1-1z"/><path d="M4 7l11-3v3"/><path d="M16 13.5h4"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>', lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>', plus: '<path d="M12 5v14M5 12h14"/>',
    send: '<path d="M12 19V5M6 11l6-6 6 6"/>', mute: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 9l4 6M21 9l-4 6"/>', sound: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 8.5a5 5 0 0 1 0 7"/>',
    card: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M3 10h18"/>',
    bank: '<path d="M3 10l9-6 9 6M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18"/>', chev: '<path d="M9 6l6 6-6 6"/>', image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/>',
    mark: '<path d="M6 3h12v18l-6-4-6 4z"/>', dollar: '<path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>', swap: '<path d="M7 7h12l-3-3M17 17H5l3 3"/>', play: '<path d="M8 5l11 7-11 7z"/>', spark: '<path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z"/>',
    flag: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>', ban: '<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>', out: '<path d="M14 4h5v16h-5M10 8l-4 4 4 4M6 12h10"/>',
    shield: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/>', key: '<circle cx="8" cy="15" r="3.5"/><path d="M10.5 12.5L19 4M16 7l2.5 2.5"/>',
    doc: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/>', hist: '<path d="M4 12a8 8 0 1 0 2.6-5.9"/><path d="M4 4.5v4h4"/><path d="M12 8v4.3l2.8 1.7"/>', trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'
  };
  const ic = (n, s = 22, w = 2) => n === 'more'
    ? `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>`
    : `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="${n === 'play' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[n]}</svg>`;

  const PAL = [
    ['#2b1b3d', '#f0876a', '#ffd29d', '#8a3d57', '#5a2446', '#2a1230'],
    ['#0b3d5c', '#86cfdc', '#fff2c4', '#2a7f99', '#175a73', '#0a3347'],
    ['#e8894a', '#ffe0a3', '#fff7e0', '#d06a35', '#a94b25', '#6e2f16'],
    ['#18382a', '#a6cfa9', '#f4f1c9', '#3b6e48', '#244b31', '#13291c'],
    ['#0d0f26', '#3d43a0', '#eef0ff', '#2a2d63', '#1b1d45', '#0b0c1f'],
    ['#f3b3bd', '#fde8d6', '#ffffff', '#e08d9b', '#c06b79', '#8f4653']
  ];
  function art(seed) {
    seed = Math.abs(Math.floor(+seed || 0));
    let s = (seed * 9301 + 49297) % 2147483647 || 1;
    const r = () => (s = s * 16807 % 2147483647) / 2147483647;
    const k = seed % PAL.length, p = PAL[k], g = 'ag' + seed, f = v => v.toFixed(1);
    const sun = `<circle cx="${f(60 + r() * 180)}" cy="${f(110 + r() * 170)}" r="${f(28 + r() * 42)}" fill="${p[2]}" opacity=".92"/>`;
    let L = '';
    if (k === 4) {
      [[p[3], 150, 230], [p[5], 60, 120]].forEach(([c, hmin, hr]) => {
        let x = -6;
        while (x < 306) {
          const w = 16 + r() * 30, h = hmin + r() * hr;
          L += `<rect x="${f(x)}" y="${f(534 - h)}" width="${f(w)}" height="${f(h)}" fill="${c}"/>`;
          for (let j = 0; j < 5; j++) if (r() > .5) L += `<rect x="${f(x + 3 + r() * (w - 8))}" y="${f(534 - h + 8 + r() * (h - 20))}" width="3" height="5" fill="#ffd98a" opacity=".8"/>`;
          x += w + 2 + r() * 5;
        }
      });
    } else {
      for (let i = 0; i < 3; i++) {
        let y = 300 + i * 78 + r() * 28, d = `M0 534L0 ${f(y)}`;
        for (let x = 0; x < 300; x += 75) { const ny = y + (r() - .5) * 46; d += `Q${x + 37.5} ${f(y - 22 - r() * 48)} ${x + 75} ${f(ny)}`; y = ny; }
        L += `<path d="${d}L300 534Z" fill="${p[3 + i]}"/>`;
      }
    }
    return `<svg viewBox="0 0 300 534" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><defs><linearGradient id="${g}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${p[0]}"/><stop offset="1" stop-color="${p[1]}"/></linearGradient></defs><rect width="300" height="534" fill="url(#${g})"/>${sun}${L}</svg>`;
  }
  // Videos start a hair past zero. Without that, Safari on iPhone never loads a paused video, so a thumbnail
  // stays blank; with it, every browser fetches the start and shows the first frame.
  const vsrc = u => u + '#t=0.001';
  function mediaHtml(m, o = {}) {
    if (!m) return '<div class="ph"></div>';
    if (m.t === 'art') return art(m.seed);
    const u = safeUrl(m.url);
    if (!u) return '<div class="ph"></div>';
    if (m.t === 'video') return `<video src="${esc(vsrc(u))}" muted playsinline loop preload="metadata"${o.play ? ' autoplay' : ''}></video>`;
    return `<img src="${esc(u)}" alt="" loading="lazy" decoding="async">`;
  }
  const MAPBG = (() => {
    let g = '';
    for (let x = 0; x <= 400; x += 40) g += `<path d="M${x} 0V800" stroke="#151c22"/>`;
    for (let y = 0; y <= 800; y += 40) g += `<path d="M0 ${y}H400" stroke="#151c22"/>`;
    return `<svg viewBox="0 0 400 800" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><rect width="400" height="800" fill="#0f1418"/>${g}<path d="M250 120h90v70h-90zM40 420h80v90H40z" fill="#13261c"/><path d="M-20 560C80 520 140 600 230 560S360 470 430 500" stroke="#11314a" stroke-width="34" fill="none"/><path d="M-10 260L410 200M120 -10L170 810M300 -10L260 810M-10 470L410 430" stroke="#232d36" stroke-width="12" fill="none"/><path d="M-10 360L410 340M60 -10L40 810M220 -10L215 810" stroke="#1b242c" stroke-width="6" fill="none"/></svg>`;
  })();

  function normMedia(arr, max = MAXMEDIA) {
    return (Array.isArray(arr) ? arr : []).slice(0, max).map(m => {
      if (!m || typeof m !== 'object') return null;
      const t = m.t === 'video' || m.t === 'art' ? m.t : 'image';
      return {t, id: typeof m.id === 'string' ? m.id : null, seed: Math.abs(Math.floor(+m.seed || 0)), at: +m.at || 0, cap: str(m.cap, 140), tier: m.tier === 'premium' ? 'premium' : 'public', url: typeof m.url === 'string' ? m.url : null, locked: m.locked === true};
    }).filter(Boolean);
  }
  function normPosts(arr) {
    return (Array.isArray(arr) ? arr : []).slice(0, 60).filter(x => x && typeof x.id === 'string').map(x => ({
      id: x.id, at: +x.at || 0, tier: x.tier === 'premium' ? 'premium' : 'public', locked: x.locked === true,
      text: typeof x.text === 'string' ? x.text.replace(/\r\n?/g, '\n').trim().slice(0, POST_MAX) : '', media: normMedia(x.media, MAXPOST)}));
  }
  function normProfile(p) {
    const pos = p.pos && typeof p.pos === 'object' ? p.pos : {};
    return {id: String(p.id), name: str(p.name, 40) || 'Someone', age: clamp(parseInt(p.age, 10), 18, 99, 18), city: str(p.city, 40), bio: str(p.bio, 220),
      interests: (Array.isArray(p.interests) ? p.interests : []).filter(x => typeof x === 'string' && x.trim()).slice(0, 5).map(x => x.trim().slice(0, 24)),
      premiumPrice: clamp(Math.round(+p.premiumPrice), PRICE_MIN, PRICE_MAX, PREM_DEF), msgPrice: clamp(Math.round(+p.msgPrice), 0, PRICE_MAX, 0),
      customOn: p.customOn === true, customPrice: clamp(Math.round(+p.customPrice), PRICE_MIN, CUSTOM_MAX, CUS_DEF), media: normMedia(p.media),
      avatar: normMedia(p.avatar ? [p.avatar] : [], 1)[0] || null, posts: normPosts(p.posts),
      postCount: Math.max(0, Math.floor(+p.postCount || 0)), premiumCount: Math.max(0, Math.floor(+p.premiumCount || 0)),
      availableUntil: +p.availableUntil || 0, availableSince: +p.availableSince || 0, sample: p.sample === true,
      pos: {x: clamp(+pos.x, .08, .92, .5), y: clamp(+pos.y, .1, .58, .3)}, createdAt: +p.createdAt || 0, updatedAt: +p.updatedAt || 0,
      hidden: p.hidden === true, payable: p.payable !== false,
      places: (Array.isArray(p.places) ? p.places : []).filter(l => l && l.id).slice(0, 8).map(l => { const q = l.pos && typeof l.pos === 'object' ? l.pos : {}; return {id: String(l.id), name: str(l.name, 40) || 'A place', pos: {x: clamp(+q.x, .08, .92, .5), y: clamp(+q.y, .1, .58, .3)}}; })};
  }
  // A profile has a separate avatar, a background (media: the full-screen photos and videos in the feed and on the
  // profile cover, always public) and posts (text with up to four photos or videos, public or premium).
  const pub = p => p.media;
  const pubPosts = p => p.posts.filter(x => x.tier !== 'premium');
  const premPosts = p => p.posts.filter(x => x.tier === 'premium');
  const postOf = (pid, id) => { const p = S.profiles.get(pid); return p ? p.posts.find(x => x.id === id) || null : null; };
  const snip = (t, n) => { const v = String(t || '').replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n - 1).trimEnd() + '…' : v; };
  const mcount = ms => { const v = ms.filter(m => m.t === 'video').length, ph = ms.length - v; return [ph ? `${ph} ${ph === 1 ? 'photo' : 'photos'}` : '', v ? `${v} ${v === 1 ? 'video' : 'videos'}` : ''].filter(Boolean).join(' and '); };

  // ---- server state ---------------------------------------------------------------------------
  const maxId = list => list.reduce((n, m) => Math.max(n, +m.id || 0), 0);
  function applyState(st, force) {
    if (!st || typeof st !== 'object' || !st.me) return;
    if (!force && +st.ts < S.ts) return;
    S.ts = +st.ts || 0;
    S.me = st.me; S.uid = st.me.id;
    S.config = Object.assign({storage: false, blobAccess: 'private'}, st.config || {});
    const pr = st.prefs || {};
    S.prefs = {role: pr.role === 'collector' || pr.role === 'collected' ? pr.role : null, seenAlertsAt: +pr.seenAlertsAt || 0, readAt: Object.assign({}, S.prefs.readAt, pr.readAt || {})};
    for (const [k, v] of Object.entries(pr.readAt || {})) S.prefs.readAt[k] = Math.max(+v || 0, +S.prefs.readAt[k] || 0);
    const w = st.wallet || {};
    S.wallet = {balance: Math.max(0, Math.round(+w.balance || 0)), topups: Array.isArray(w.topups) ? w.topups : [], payouts: Array.isArray(w.payouts) ? w.payouts : [], plans: Array.isArray(w.plans) ? w.plans : []};
    S.subs = (Array.isArray(st.subs) ? st.subs : []).filter(x => x && (x.kind === 'plan' || x.kind === 'premium')).map(x => ({kind: x.kind, pid: x.pid ? String(x.pid) : null, period: x.period === 'week' ? 'week' : 'month', price: Math.round(+x.price || 0), usd: x.usd == null ? null : +x.usd, autoRenew: x.autoRenew === true, end: +x.end || 0, reason: typeof x.reason === 'string' ? x.reason : null, since: +x.since || 0}));
    S.savedCard = st.savedCard && st.savedCard.id ? st.savedCard : null;
    S.payout = st.payout || null;
    S.subscribers = Math.max(0, Math.floor(+st.subscribers || 0));
    S.profiles = new Map((st.profiles || []).filter(p => p && p.id).map(p => [String(p.id), normProfile(p)]));
    S.myCollects = new Map(st.myCollects || []);
    S.collectors = new Map(st.collectors || []);
    S.buys = (st.buys || []).filter(x => x && x.id);
    S.sales = (st.sales || []).filter(x => x && x.id).sort((a, b) => b.at - a.at);
    S.delivTo = new Map(Object.entries(st.delivTo || {}).map(([k, d]) => [k, {pid: d.pid, at: +d.at || 0, note: str(d.note, 140), media: normMedia(d.media, 6)}]));
    S.delivBy = new Map(Object.entries(st.delivBy || {}).map(([k, d]) => [k, {buyer: d.buyer, at: +d.at || 0, note: str(d.note, 140), media: normMedia(d.media, 6)}]));
    const threads = new Map();
    for (const [oid, list] of Object.entries(st.threads || {})) {
      const local = S.threads.get(oid);
      threads.set(oid, local && maxId(local) > maxId(list) ? local : list);
    }
    S.threads = threads;
    S.names = st.names || {};
    S.blocked = new Set(st.blocked || []);
    changed();
  }
  function mergeThread(oid, list) {
    if (!oid || !Array.isArray(list)) return;
    const local = S.threads.get(oid) || [];
    if (maxId(list) >= maxId(local) || local.some(m => m.id < 0)) {
      if (list.length || S.threads.has(oid)) S.threads.set(oid, list);
      changed();
    }
  }

  const isCol = pid => S.myCollects.has(pid);
  const myItems = () => [...S.myCollects].map(([pid, at]) => ({pid, at: +at || 0}));
  const collectedMe = oid => S.collectors.has(oid);
  const myCollectors = () => [...S.collectors].map(([cid, at]) => ({cid, at: +at || 0}));
  const myBuys = () => S.buys;
  const unlocked = (pid, kind) => S.buys.some(x => x.pid === pid && x.kind === kind && !x.refunded);
  const sales = () => S.sales;
  const delivTo = (pid, reqId) => { const d = S.delivTo.get(reqId); return d && d.pid === pid ? d : null; };
  const delivItem = reqId => S.delivBy.get(reqId) || null;
  const myDelivered = reqId => S.delivBy.has(reqId);
  const avNow = p => !!p && p.availableUntil > now();
  const hasProfile = () => !!S.uid && S.profiles.has(S.uid);
  const nameOf = id => !id ? 'A deleted account' : (S.profiles.get(id) || {}).name || S.names[id] || 'Someone';
  function thumbOf(id) { const p = S.profiles.get(id); if (p && (p.avatar || p.media.length)) return mediaHtml(p.avatar || p.media[0]); return `<span class="ini">${initials(nameOf(id))}</span>`; }
  const AVAIL = '<span class="av"><i></i>Available now</span>';
  const subOf = (kind, pid) => S.subs.find(x => x.kind === kind && (kind === 'plan' || x.pid === pid)) || null;
  const subActive = x => !!x && x.end > now();
  const planOn = () => subActive(subOf('plan'));
  const premiumOpen = pid => pid === S.uid || subActive(subOf('premium', pid));
  const where = p => avNow(p) && p.places.length ? `${p.city} +${p.places.length}` : p.city;
  const ENDED = {card_failed: 'Ended: the card payment failed at renewal', refunded: 'Ended: the payment was refunded', insufficient_funds: 'Ended: the wallet was short at renewal', price_up: 'Ended: the price went up', unavailable: 'Ended: the profile is no longer available'};
  const subLine = x => !x ? '' : subActive(x) ? `${x.autoRenew ? 'Renews' : 'Ends'} ${fD.format(x.end)}` : (ENDED[x.reason] || `Ended ${fD.format(x.end)}`);
  const saleText = x => x.kind === 'premium' ? (x.renewal ? 'renewed their premium subscription' : 'subscribed to your premium posts') : x.kind === 'msg' ? 'unlocked messaging with you' : `requested a custom ${x.mt === 'video' ? 'video' : 'photo'}`;
  const buyText = x => x.kind === 'premium' ? `${x.renewal ? 'Renewed' : 'Subscribed to'} ${esc(nameOf(x.pid))}’s premium` : x.kind === 'msg' ? `Unlocked messaging with ${esc(nameOf(x.pid))}` : `Custom ${x.mt === 'video' ? 'video' : 'photo'} from ${esc(nameOf(x.pid))}`;

  const threadIds = () => [...S.threads.keys()].filter(id => id !== S.uid);
  const thread = oid => S.threads.get(oid) || [];
  const unreadOf = oid => { const r = (S.prefs.readAt || {})[oid] || 0; return thread(oid).filter(m => !m.me && m.t > r).length; };
  function canMessage(oid) {
    if (!oid || oid === S.uid || S.blocked.has(oid)) return false;
    const t = thread(oid);
    if (t.some(m => !m.me)) return true;
    const p = S.profiles.get(oid);
    if (p) return p.msgPrice === 0 || unlocked(oid, 'msg');
    return collectedMe(oid) || sales().some(x => x.buyer === oid) || t.length > 0;
  }
  function alerts() {
    const out = [];
    if (hasProfile()) {
      for (const c of myCollectors()) out.push({k: 'collect', who: c.cid, at: c.at});
      for (const x of sales()) out.push({k: 'sale', who: x.buyer, at: x.at, x});
    }
    for (const c of myItems()) {
      const p = S.profiles.get(c.pid);
      if (!p) continue;
      if (avNow(p)) out.push({k: 'avail', pid: c.pid, at: Math.max(p.availableSince, c.at)});
      for (const x of p.posts) if (x.at > c.at && !x.locked) out.push({k: 'post', pid: c.pid, at: x.at, post: x});
    }
    for (const b of myBuys()) if (b.kind === 'custom') { const dv = delivTo(b.pid, b.id); if (dv) out.push({k: 'deliv', pid: b.pid, at: dv.at, b}); }
    return out.sort((a, b) => b.at - a.at).slice(0, 80);
  }
  const unseenAlerts = () => { const s = S.prefs.seenAlertsAt || 0; return alerts().filter(a => a.at > s).length; };
  const unreadMsgs = () => threadIds().reduce((n, id) => n + unreadOf(id), 0);
  const filtering = () => !!(S.filter.tag || S.filter.custom || S.filter.free);
  function feedList(tab) {
    let list = [...S.profiles.values()].filter(p => p.id !== S.uid && pub(p).length);
    if (tab === 'available') list = list.filter(avNow);
    if (S.filter.custom) list = list.filter(p => p.customOn);
    if (S.filter.free) list = list.filter(p => p.msgPrice === 0);
    if (S.filter.tag) list = list.filter(p => p.interests.includes(S.filter.tag));
    return list.sort((a, b) => (a.sample - b.sample) || (avNow(b) - avNow(a)) || (b.updatedAt - a.updatedAt));
  }

  // ---- network ----------------------------------------------------------------------------------
  async function api(method, path, body) {
    const opts = {method, credentials: 'same-origin', cache: 'no-store', headers: {}};
    if (method !== 'GET') { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body || {}); }
    let res;
    try { res = await fetch('/api/' + path, opts); }
    catch (e) { const err = new Error('You seem to be offline. Check your connection and try again.'); err.code = 'offline'; err.status = 0; throw err; }
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      const err = new Error((data && data.error && data.error.message) || 'Something went wrong. Try again.');
      err.code = data && data.error && data.error.code; err.status = res.status; err.data = data;
      throw err;
    }
    return data || {};
  }
  async function mutate(path, body, o = {}) {
    S.pending++;
    try {
      const r = await api(o.method || 'POST', path, body);
      if (r && r.state) applyState(r.state);
      return r;
    } catch (e) {
      if (e.data && e.data.state) applyState(e.data.state);
      if (e.status === 401 || e.code === 'banned') { signedOut(e.message); return null; }
      if (!o.quiet) toast(e.message);
      return null;
    } finally { S.pending--; }
  }
  let pollT = 0, polling = false;
  function schedule(ms = 15000) { clearTimeout(pollT); if (!S.uid || document.hidden) return; pollT = setTimeout(poll, ms); }
  async function poll() {
    if (!S.uid || document.hidden) return;
    if (S.pending || polling) { schedule(2500); return; }
    polling = true;
    try { const st = await api('GET', 'state'); if (!S.pending && S.uid) applyState(st); }
    catch (e) { if (e.status === 401 || e.code === 'banned') { polling = false; signedOut(e.message); return; } }
    finally { polling = false; }
    schedule();
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.uid) poll(); });

  function canAct() { if (!S.uid) { toast('Sign in first.'); return false; } return true; }
  function setPrefs(patch) { S.prefs = {...S.prefs, ...patch}; changed(); return mutate('prefs', patch, {quiet: true}); }
  function markRead(oid, t) {
    if (!oid || t <= ((S.prefs.readAt || {})[oid] || 0)) return;
    S.prefs.readAt = {...S.prefs.readAt, [oid]: t};
    mutate('prefs', {readAt: {[oid]: t}}, {quiet: true});
  }
  // {usd: cents} buys that many dollars of bitcoin at the live rate; {amount: sats} adds an exact amount.
  async function topup(body) {
    if (!canAct() || !(body.usd > 0 || body.amount > 0)) return;
    const r = await mutate('wallet/topup', body);
    drawSheet();
    if (r) toast(`Added ${r.usd != null ? `${usd(r.usd)} of bitcoin (${money(r.added)})` : money(r.added)} to your wallet`);
  }
  // Shows the card form for a payment the server has started. Returns the confirmed payment, or null.
  let PAY = null;
  async function cardForm(o) {
    PAY = openCheckout(app, {key: card(), ...o});
    try { return await PAY.promise; } finally { PAY = null; }
  }
  // Stripe has told the browser it's done. Our server checks, and this waits for its answer.
  async function settled(path, body, late) {
    for (let i = 0; i < 4; i++) {
      if (i) await new Promise(f => setTimeout(f, 1000 * 2 ** i));
      try {
        const r = await api('POST', path, body);
        if (r.state) applyState(r.state);
        if (r.status === 'succeeded') return r;
        if (r.status === 'processing') break;
      } catch (e) { if (e.status === 401) { signedOut(e.message); return null; } }
    }
    toast(late);
    return null;
  }
  async function payByCard(pay, o) {
    const confirm = () => settled('payments/confirm', {paymentId: pay.paymentId}, 'Your payment is still being processed. It’ll show here once it’s done.');
    if (pay.done) return confirm();
    const c = S.savedCard;
    return cardForm({secret: pay.clientSecret, confirm, saved: c && !cardExpired(c) ? {id: c.id, label: cardName(c)} : null, ...o});
  }
  // Saves a first card, or replaces the saved one.
  async function updateCard() {
    if (!canAct() || !card() || S.busy) return;
    const had = !!S.savedCard;
    S.busy = true; changed();
    try {
      const r = await mutate('card/setup', {});
      const done = r && await cardForm({secret: r.clientSecret, title: had ? 'Update payment method' : 'Add payment method',
        note: had ? 'This card replaces the one you saved. Your subscriptions renew on it from now on.' : 'Used when you pay and for subscription renewals. You aren’t charged now.',
        confirm: () => settled('card/save', {setupId: r.setupId}, 'We couldn’t save that card. Try again.')});
      if (done) toast(had ? 'Payment method updated' : 'Payment method added');
    } finally { S.busy = false; changed(); }
  }
  const notReady = p => `<p class="note">${esc(p.name)} hasn’t finished setting up payments yet.</p>`;
  async function buyByCard(p, kind, price, extra) {
    if (!(price > 0) || (!p.payable && !(kind === 'premium' && premiumOpen(p.id)))) return false;
    S.busy = true; drawSheet();
    const r = await mutate('purchases', {pid: p.id, kind, price, ...extra});
    const done = r && (r.already ? r : await payByCard(r.pay, {
      title: kind === 'premium' ? `Subscribe to ${p.name}` : kind === 'msg' ? 'Unlock messaging' : 'Custom request', price: usdC(price),
      note: kind === 'premium' ? `${usdC(price)} a month on this card until you cancel.` : `One payment of ${usdC(price)} to ${p.name}.`}));
    S.busy = false;
    if (done && done.purchaseId) S.lastBuy = done.purchaseId;
    drawSheet(); changed();
    return !!done;
  }
  async function doBuy(pid, kind, extra = {}) {
    const p = S.profiles.get(pid);
    if (!p || pid === S.uid || S.busy || !canAct()) return false;
    if (kind === 'msg' && unlocked(pid, kind)) return true;
    if (kind === 'premium' && premiumOpen(pid) && subOf('premium', pid).autoRenew) return true;
    const price = kind === 'premium' ? p.premiumPrice : kind === 'msg' ? p.msgPrice : p.customPrice; // dollars, in cents
    if (card()) return buyByCard(p, kind, price, extra);
    const resume = kind === 'premium' && premiumOpen(pid); // active but canceled: turning renewal on charges nothing now
    const sats = toSats(price); // what the app shows; the server charges it if the rate hasn't moved more than 2%
    if (!(price > 0) || (!resume && (!sats || S.wallet.balance < sats))) return false;
    S.busy = true; drawSheet();
    const r = await mutate('purchases', {pid, kind, price, sats, ...extra});
    S.busy = false;
    if (r && r.purchaseId) S.lastBuy = r.purchaseId;
    drawSheet(); changed();
    return !!r;
  }
  async function toggleCollect(pid, onlyAdd) {
    if (!pid || pid === S.uid || !S.profiles.has(pid) || !canAct()) return;
    const has = isCol(pid);
    if (has && onlyAdd) return;
    if (has) S.myCollects.delete(pid); else S.myCollects.set(pid, now());
    changed();
    const r = await mutate('collect', {pid, on: !has});
    if (r) toast(has ? `Unpinned ${nameOf(pid)}` : `Pinned ${nameOf(pid)}`);
  }
  async function sendMsg(oid, text) {
    text = String(text).trim().slice(0, 500);
    if (!text || !canAct()) return false;
    const list = [...thread(oid), {id: -now(), t: now(), m: text, me: true}];
    S.threads.set(oid, list); changed();
    S.pending++;
    try {
      const r = await api('POST', 'messages', {to: oid, text});
      S.threads.set(oid, []);
      mergeThread(r.oid, r.thread);
      return true;
    } catch (e) {
      S.threads.set(oid, thread(oid).filter(m => m.id >= 0)); changed();
      if (e.status === 401) signedOut(e.message); else toast(e.message);
      return false;
    } finally { S.pending--; }
  }
  function toggleAvail(from = '') {
    const p = S.profiles.get(S.uid);
    if (!p || !canAct()) return;
    const on = !avNow(p);
    if (on && !planOn()) { openPlan(true, from); return; }
    setAvail(on);
  }
  function setAvail(on) {
    const p = S.profiles.get(S.uid);
    if (!p) return;
    p.availableUntil = on ? now() + 4 * 3600e3 : 0;
    if (on) p.availableSince = now();
    changed();
    mutate('availability', {on});
  }

  // ---- uploads --------------------------------------------------------------------------------------
  const EXT = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov'};
  function guessType(n) { const e = (String(n).split('.').pop() || '').toLowerCase(); return {jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime'}[e] || ''; }
  const fileType = f => { const t = String(f.type || '').toLowerCase(); return EXT[t] ? t : guessType(f.name); };
  function randomName() {
    const b = new Uint8Array(16); crypto.getRandomValues(b);
    return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  // Re-encodes photos: smaller files, and it strips location data (EXIF) phones embed.
  async function prepareImage(file, type) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('decode')); i.src = url; });
      const w0 = img.naturalWidth, h0 = img.naturalHeight;
      if (!w0 || !h0) throw new Error('decode');
      const scale = Math.min(1, 2048 / Math.max(w0, h0));
      if (type === 'image/png' && scale === 1 && file.size < 1.5 * MB) return {blob: file, type};
      const w = Math.max(1, Math.round(w0 * scale)), h = Math.max(1, Math.round(h0 * scale));
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#0b0b0d'; ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.86));
      if (!blob) throw new Error('encode');
      return {blob, type: 'image/jpeg'};
    } finally { URL.revokeObjectURL(url); }
  }
  async function uploadFile(f) {
    if (!S.config.storage) { toast('Photo and video uploads aren’t switched on yet. Add sample art for now.'); return null; }
    let type = fileType(f);
    if (!EXT[type]) { toast('Use JPEG, PNG, WebP, GIF, MP4, WebM or MOV.'); return null; }
    const isVideo = type.startsWith('video/');
    if (f.size > (isVideo ? 50 : 20) * MB) { toast(isVideo ? 'That video is over 50 MB.' : 'That photo is over 20 MB.'); return null; }
    let body = f;
    if (!isVideo && type !== 'image/gif') {
      try { const out = await prepareImage(f, type); body = out.blob; type = out.type; }
      catch (e) { toast('That photo couldn’t be read. Try a JPEG or PNG.'); return null; }
    }
    const pathname = `u/${S.uid}/${randomName()}.${EXT[type]}`;
    try {
      // No progress callback: with one, the SDK streams the body, which Chrome only allows over HTTP/2.
      const res = await uploadPresigned(pathname, body, {access: S.config.blobAccess === 'public' ? 'public' : 'private', handleUploadUrl: '/api/upload', contentType: type, multipart: false});
      const reg = await api('POST', 'uploads', {pathname: res.pathname || pathname});
      return reg.media || null;
    } catch (e) {
      const m = String((e && e.message) || '');
      if (e && e.status === 401) { signedOut(e.message); return null; }
      toast(e && e.status ? m : /too large|cannot be greater/i.test(m) ? 'That file is too large.' : /content ?type/i.test(m) ? 'Use JPEG, PNG, WebP, GIF, MP4, WebM or MOV.' : 'Upload failed. Check your connection and try again.');
      return null;
    }
  }
  const pickerControls = id => (S.config.storage ? `<label class="btn sec wide" for="${id}">${ic('image')}Choose photos or videos</label><input class="vh" type="file" id="${id}" accept="${ACCEPT}" multiple tabindex="-1">` : '<p class="note">Photo and video uploads aren’t switched on yet. You can add sample art for now.</p>') + `<button type="button" class="btn gh" data-s="art">${ic('plus', 18)}Add sample art instead</button>`;
  function picker(el, items, max, onChange, empty = '<p class="mut">Pick one or more photos or videos.</p>') {
    const pv = el.querySelector('.prev');
    const draw = () => {
      pv.innerHTML = items.length ? items.map((x, i) => `<div class="tile">${x.art != null ? art(x.art) : x.t === 'video' ? `<video src="${esc(x.url)}" muted playsinline preload="metadata"></video>` : `<img src="${esc(x.url)}" alt="">`}<span class="n">${i + 1}</span><button type="button" class="rm" data-s="rm" data-i="${i}" aria-label="Remove">${ic('close', 15, 2.6)}</button></div>`).join('') : empty;
      if (onChange) onChange();
    };
    el.addEventListener('click', e => {
      const t = e.target.closest('[data-s]');
      if (!t || t.disabled) return;
      if (t.dataset.s === 'rm') { const x = items.splice(+t.dataset.i, 1)[0]; if (x && x.url) URL.revokeObjectURL(x.url); draw(); }
      else if (t.dataset.s === 'art') { if (items.length < max()) { items.push({art: Math.floor(Math.random() * 1e6)}); draw(); } else toast('That’s the most you can add here.'); }
    });
    const fi = el.querySelector('input[type=file]');
    if (fi) fi.addEventListener('change', e => {
      for (const f of [...e.target.files]) {
        if (items.length >= max()) { toast('That’s the most you can add here.'); break; }
        const type = fileType(f);
        if (!EXT[type]) { toast('Use JPEG, PNG, WebP, GIF, MP4, WebM or MOV.'); continue; }
        items.push({file: f, url: URL.createObjectURL(f), t: type.startsWith('video/') ? 'video' : 'image'});
      }
      e.target.value = ''; draw();
    });
    draw();
    return {cleanup() { for (const x of items) if (x.url) URL.revokeObjectURL(x.url); }};
  }
  async function uploadItems(items, status) {
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const x = items[i];
      if (status) status.textContent = `Uploading ${i + 1} of ${items.length}…`;
      if (x.art != null) out.push({art: x.art});
      else {
        const m = await uploadFile(x.file);
        if (m && m.id) out.push({id: m.id});
      }
    }
    if (status) status.textContent = '';
    return out;
  }

  // ---- chrome -----------------------------------------------------------------------------------------
  let tT = 0;
  function toast(msg) {
    if (!msg) return;
    let t = app.querySelector('.toast');
    if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); app.appendChild(t); }
    t.textContent = msg; clearTimeout(tT); tT = setTimeout(() => t.remove(), 3600);
  }
  let sheet = null;
  function openSheet(render, live = false, after = null) {
    closeSheet();
    const ov = document.createElement('div'); ov.className = 'ov';
    ov.addEventListener('click', e => { if (e.target === ov) closeSheet(); });
    app.appendChild(ov); sheet = {el: ov, render, live, after}; drawSheet();
    return ov;
  }
  function drawSheet() {
    if (!sheet) return;
    const old = sheet.el.firstElementChild, st = old ? old.scrollTop : 0, a = document.activeElement;
    const fid = a && sheet.el.contains(a) && a.id ? a.id : null, sel = fid && typeof a.selectionStart === 'number' ? [a.selectionStart, a.selectionEnd] : null;
    sheet.el.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">${sheet.render()}</div>`;
    if (sheet.after) sheet.after(sheet.el);
    sheet.el.firstElementChild.scrollTop = st;
    if (fid) { const n = sheet.el.querySelector('#' + CSS.escape(fid)); if (n) { n.focus(); if (sel) { try { n.setSelectionRange(sel[0], sel[1]); } catch (e) {} } } }
  }
  function closeSheet() { if (PAY) PAY.close(); if (sheet) { sheet.el.remove(); sheet = null; } }

  function scopeList(pid, sc) {
    const p = S.profiles.get(pid);
    if (!sc) return [];
    if (sc.startsWith('custom:')) { const d = delivTo(pid, sc.slice(7)); return d ? d.media : []; }
    if (sc.startsWith('dlv:')) { const d = pid === S.uid ? delivItem(sc.slice(4)) : null; return d ? d.media : []; }
    if (!p) return [];
    if (sc === 'public') return pub(p);
    if (sc.startsWith('post:')) { const x = postOf(pid, sc.slice(5)); return x && !x.locked ? x.media : []; }
    return [];
  }
  let VW = null;
  function openViewer(pid, sc, i) {
    closeViewer();
    const list = scopeList(pid, sc);
    if (!list[i]) { const x = sc.startsWith('post:') ? postOf(pid, sc.slice(5)) : null; if (x && x.locked) openBuy(pid, 'premium'); return; }
    const el = document.createElement('div'); el.className = 'vw'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Photo or video');
    app.appendChild(el); VW = {el, pid, sc, i, arm: false}; drawViewer();
  }
  function drawViewer() {
    if (!VW) return;
    const list = scopeList(VW.pid, VW.sc);
    if (!list.length) return closeViewer();
    VW.i = Math.min(VW.i, list.length - 1);
    const m = list[VW.i], post = VW.sc.startsWith('post:') ? postOf(VW.pid, VW.sc.slice(5)) : null, cap = post ? post.text : m.cap;
    const sig = [VW.pid, VW.sc, VW.i, m.id || m.seed, m.url, list.length, cap].join('|');
    if (VW.sig === sig) return;
    VW.sig = sig;
    // Videos get a plain interface: tap to pause or play, a thin progress line you can drag, and a sound button.
    const vid = m.t === 'video' && !!safeUrl(m.url), many = list.length > 1;
    const steps = many ? '<button class="tz l" data-act="vstep" data-d="-1" aria-label="Previous"></button><button class="tz r" data-act="vstep" data-d="1" aria-label="Next"></button>' : '';
    VW.el.classList.toggle('vid', vid); VW.el.classList.remove('paused');
    VW.held = false; VW.t0 = performance.now();
    VW.el.innerHTML = `<div class="bar"><button class="ib" data-act="vclose" aria-label="Close">${ic('close')}</button><span class="sm mut">${post && post.tier === 'premium' ? 'Premium' + (many ? ' · ' : '') : ''}${many ? `${VW.i + 1} of ${list.length}` : ''}</span>${vid ? `<button class="ib" data-act="vmute" aria-label="${S.muted ? 'Turn sound on' : 'Turn sound off'}">${ic(S.muted ? 'mute' : 'sound', 20)}</button>` : '<span style="width:44px"></span>'}</div><div class="md">${mediaHtml(m, {play: true})}${vid ? `<button class="vtap" data-act="vplay" aria-label="Pause"></button><span class="vpi" aria-hidden="true">${ic('play', 30)}</span><div class="vpr" aria-hidden="true"><i></i></div>` : ''}${steps}</div>${cap ? `<p class="cap">${esc(cap)}</p>` : ''}`;
    const v = VW.el.querySelector('video');
    if (v) { v.controls = false; v.muted = S.muted; }
    adoptIn(VW.el.querySelector('.md'));
    const pr = VW.el.querySelector('.vpr');
    if (pr) pr.addEventListener('pointerdown', e => {
      const seek = ev => { const x = VW && VW.el.querySelector('.md>video'), r = pr.getBoundingClientRect(); if (x && isFinite(x.duration) && r.width) x.currentTime = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * x.duration; };
      seek(e);
      try { pr.setPointerCapture(e.pointerId); } catch (err) {}
      const end = () => { pr.removeEventListener('pointermove', seek); pr.removeEventListener('pointerup', end); pr.removeEventListener('pointercancel', end); };
      pr.addEventListener('pointermove', seek); pr.addEventListener('pointerup', end); pr.addEventListener('pointercancel', end);
    });
    cancelAnimationFrame(VW.raf || 0);
    VW.raf = vid ? requestAnimationFrame(vidTick) : 0;
    warmAround(list, VW.i);
  }
  // Keeps the progress line and the paused look in step with the video while it's on screen.
  function vidTick() {
    if (!VW) return;
    VW.raf = 0;
    const v = VW.el.querySelector('.md>video'), bar = VW.el.querySelector('.vpr i'), b = VW.el.querySelector('.vtap');
    if (!v || !bar) return;
    const d = v.duration;
    bar.style.transform = `scaleX(${d > 0 && isFinite(d) ? Math.min(1, v.currentTime / d) : 0})`;
    // A video that hasn't started yet isn't shown as paused straight away, so autoplay doesn't flash the play sign.
    const paused = v.paused && (VW.held || performance.now() - VW.t0 > 700);
    if (VW.el.classList.contains('paused') !== paused) { VW.el.classList.toggle('paused', paused); if (b) b.setAttribute('aria-label', paused ? 'Play' : 'Pause'); }
    VW.raf = requestAnimationFrame(vidTick);
  }
  function closeViewer() {
    if (!VW) return;
    cancelAnimationFrame(VW.raf || 0);
    const synced = VW.mut;
    VW.el.remove(); VW = null;
    if (synced && cur && cur.api.play) cur.api.play(); // the sound setting changed in here: bring the feed's button up to date
  }
  function stepViewer(d) {
    if (!VW) return;
    const list = scopeList(VW.pid, VW.sc), n = VW.i + d;
    if (n < 0 || n >= list.length) return;
    VW.i = n;
    if (VW.sc === 'public') { S.mIdx[VW.pid] = n; changed(); }
    drawViewer();
  }

  // ---- posts: text with up to four photos or videos, laid out in a rounded grid below the text ---------------
  let pdelArm = '', pdelT = 0;
  function postHtml(p, x, own) {
    const n = x.media.length, isPrem = x.tier === 'premium';
    const del = own ? `<button class="pdel${pdelArm === x.id ? ' arm' : ''}" data-act="pdel" data-id="${esc(x.id)}">${pdelArm === x.id ? 'Tap again to delete' : 'Delete'}</button>` : '';
    const head = `<div class="phd"><b>${esc(p.name)}</b><span class="mut">· ${esc(ago(x.at))}</span>${isPrem ? `<span class="pmt">${ic('lock', 11, 2.6)}Premium</span>` : ''}${del}</div>`;
    const body = x.locked
      ? `<button class="plk" data-act="buy" data-pid="${esc(p.id)}" data-k="premium">${ic('lock', 20, 2.2)}<span><b>Premium post</b><small>${n ? esc(mcount(x.media)) + ' · ' : ''}Subscribe to see it</small></span></button>`
      : (x.text ? `<p class="ptx">${esc(x.text)}</p>` : '') + (n ? `<div class="pg n${n}">${x.media.map((m, i) => `<button class="pgi" data-act="view" data-pid="${esc(p.id)}" data-sc="post:${esc(x.id)}" data-i="${i}" aria-label="Open ${m.t === 'video' ? 'video' : 'photo'} ${i + 1} of ${n}">${mediaHtml(m)}${m.t === 'video' ? `<span class="vi">${ic('play', 14)}</span>` : ''}</button>`).join('')}</div>` : '');
    return `<article class="post" data-post="${esc(x.id)}"><span class="pav2">${thumbOf(p.id)}</span><div class="pc2">${head}${body}</div></article>`;
  }
  const postsSig = p => p.posts.map(x => x.id + (x.locked ? 'L' : '') + x.text.length + ':' + x.media.map(m => m.url || m.seed).join('.')).join(',') + (p.avatar ? (p.avatar.id || p.avatar.seed) + (p.avatar.url || '') : '') + pdelArm;
  async function delPost(id) {
    clearTimeout(pdelT);
    if (pdelArm !== id) { pdelArm = id; changed(); pdelT = setTimeout(() => { pdelArm = ''; changed(); }, 4000); return; }
    pdelArm = ''; changed();
    if (await mutate('posts/delete', {id})) toast('Post deleted');
  }

  function navHtml(on) {
    const a = unseenAlerts(), m = unreadMsgs();
    const t = (k, l, i, n) => `<button class="${on === k ? 'on' : ''}" data-act="tab" data-v="${k}"${on === k ? ' aria-current="page"' : ''}>${ic(i, 24, on === k ? 2.2 : 1.8)}${l}${n ? `<span class="bd">${n > 9 ? '9+' : n}</span>` : ''}</button>`;
    const live = S.prefs.role === 'collected' && avNow(S.profiles.get(S.uid));
    const mid = S.prefs.role === 'collected'
      ? `<button class="mid${live ? ' live' : ''}" data-act="availsheet" aria-label="Available now${live ? ', on' : ''}">${ic('pin', 22, 2.2)}</button>`
      : `<button class="mid${on === 'map' ? ' on' : ''}" data-act="tab" data-v="map" aria-label="Map"${on === 'map' ? ' aria-current="page"' : ''}>${ic('pin', 22, 2.2)}</button>`;
    return `<nav class="tabs" aria-label="Main">${t('home', 'Home', 'home')}${t('alerts', 'Alerts', 'bell', a)}${mid}${t('inbox', 'Inbox', 'chat', m)}${t('me', 'Me', 'user')}</nav>`;
  }
  const ftabs = on => [['collected', 'Pinned'], ['explore', 'Explore'], ['available', 'Available']].map(([k, l]) => `<button role="tab" aria-selected="${k === on}" class="${k === on ? 'on' : ''}" data-act="ftab" data-v="${k}">${l}</button>`).join('');
  // Repaint a view, keeping where it was scrolled to, including how far each row of filter pills was scrolled sideways.
  function paint(el, html) {
    const s = el.querySelector('.scr'), t = s ? s.scrollTop : 0, onOf = x => { const o = x.querySelector('.sc.on'); return o ? o.dataset.v : ''; };
    const rows = [...el.querySelectorAll('.segc')].map(x => ({l: x.scrollLeft, on: onOf(x)}));
    el.innerHTML = html;
    const n = el.querySelector('.scr'); if (n && t) n.scrollTop = t;
    el.querySelectorAll('.segc').forEach((x, i) => { const r = rows[i]; if (r) x.scrollLeft = r.l; if (!r || r.on !== onOf(x)) pillInView(x); });
  }
  // When a row of pills is wider than the screen, bring the chosen one fully into view.
  function pillInView(row) {
    const o = row.querySelector('.sc.on');
    if (!o || row.scrollWidth <= row.clientWidth) return;
    const a = row.getBoundingClientRect(), b = o.getBoundingClientRect();
    if (b.left < a.left + 16) row.scrollLeft -= a.left + 16 - b.left;
    else if (b.right > a.right - 16) row.scrollLeft += b.right - (a.right - 16);
  }
  const tileHtml = (pid, sc, m, i, badge) => `<button class="tile" data-act="view" data-pid="${esc(pid)}" data-sc="${esc(sc)}" data-i="${i}" aria-label="Open">${mediaHtml(m)}${m.t === 'video' ? `<span class="vi">${ic('play', 14)}</span>` : ''}${badge && m.tier === 'premium' ? `<span class="pmb">${ic('lock', 11, 2.6)}Premium</span>` : ''}</button>`;

  let cur = null;
  const hist = [];
  const V = {};
  const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  function newView(cls) { const el = document.createElement('div'); el.className = 'view' + (cls ? ' ' + cls : ''); return el; }
  function mount(name, prm, el) {
    cur = {name, params: prm, el, api: {}};
    try { cur.api = V[name](el, prm) || {}; }
    catch (e) { console.error(e); el.innerHTML = `<div class="msg"><h2>Something went wrong</h2><p>Try another tab.</p></div>${S.uid ? navHtml('') : ''}`; }
    return cur;
  }
  function unmount(v) { if (v && v.api && v.api.unmount) { try { v.api.unmount(); } catch (e) {} } }
  // A view can sit over another one that stays mounted beneath it (a profile over the feed's media): `under`.
  function cover(v, under) { v.under = under; under.el.classList.add('under'); under.el.inert = true; }
  function show(name, prm = {}) {
    closeSheet(); closeViewer();
    if (cur) { unmount(cur.under); unmount(cur); }
    [...app.querySelectorAll('.view')].forEach(x => x.remove());
    let under = null;
    if (prm.over) { const u = newView(); app.prepend(u); under = mount(prm.over.name, prm.over.params, u); }
    const el = newView(under ? 'over' : '');
    if (under) under.el.after(el); else app.prepend(el);
    const v = mount(name, prm, el);
    if (under) cover(v, under);
    schedule();
  }
  // Views reached from both Home and Me light the tab they were opened from.
  const fromTab = d => { const h = hist[hist.length - 1]; return h && h.name === 'dash' ? 'home' : d; };
  function go(name, prm) { if (cur) hist.push({name: cur.name, params: cur.params}); if (hist.length > 30) hist.shift(); show(name, prm); }
  // Slide `name` up over the current view, which stays where it is underneath (the feed keeps its media in place).
  function rise(name, prm) {
    closeSheet(); closeViewer();
    app.querySelectorAll('.view.out').forEach(x => x.remove());
    const under = cur;
    under.params.at = prm.pid;
    hist.push({name: under.name, params: {...under.params}}); if (hist.length > 30) hist.shift();
    const el = newView('over');
    under.el.after(el);
    const v = mount(name, {...prm, over: {name: under.name, params: {...under.params}}}, el);
    cover(v, under);
    const sh = el.querySelector('.psh');
    if (sh && !calm()) {
      el.style.setProperty('--rise', Math.max(0, el.clientHeight - sh.offsetTop) + 'px');
      el.classList.add('in');
      sh.addEventListener('animationend', () => el.classList.remove('in'), {once: true});
    }
    schedule();
  }
  // Slide the top view back down and hand over to the view underneath, as it was left.
  function sink() {
    const v = cur, u = v.under, el = v.el;
    closeSheet(); closeViewer();
    unmount(v);
    cur = u;
    u.el.classList.remove('under'); u.el.inert = false;
    refresh();
    const sh = el.querySelector('.psh');
    if (!sh || calm()) { el.remove(); return; }
    el.style.setProperty('--sink', Math.max(0, el.getBoundingClientRect().bottom - sh.getBoundingClientRect().top) + 'px');
    el.classList.remove('in'); el.classList.add('out');
    setTimeout(() => el.remove(), 300);
  }
  function back() {
    if (cur && cur.under) { const h = hist[hist.length - 1]; if (h && h.name === cur.under.name) hist.pop(); sink(); return; }
    const h = hist.pop(); if (h) show(h.name, h.params); else if (S.uid) goTab('home'); else show('welcome');
  }
  function goTab(v) {
    hist.length = 0;
    if (!S.uid) { show('welcome'); return; }
    if (v === 'home') { if (S.prefs.role === 'collected') show('dash'); else show(S.feedTab === 'collected' ? 'collection' : 'feed', {tab: S.feedTab}); }
    else if (v === 'me') show(S.prefs.role === 'collected' ? 'cme' : 'me');
    else if (V[v]) show(v);
  }
  let rq = 0;
  function changed() { if (!rq) rq = requestAnimationFrame(() => { rq = 0; refresh(); }); }
  function refresh() {
    if (!S.ready || !cur) return;
    if (cur.api && cur.api.update) { try { cur.api.update(); } catch (e) { console.error(e); } }
    if (cur.under && cur.under.api.focus) { try { cur.under.api.focus(); } catch (e) { console.error(e); } }
    const nav = cur.el.querySelector('nav.tabs');
    if (nav) nav.outerHTML = navHtml(cur.api.nav || '');
    if (sheet && sheet.live) drawSheet();
    if (VW) drawViewer();
  }

  // Which background item is in focus for a profile: shared by the feed carousel, the profile cover and the viewer.
  const focusOf = pid => { const p = S.profiles.get(pid), n = p ? pub(p).length : 0; return Math.max(0, Math.min(S.mIdx[pid] || 0, n - 1)); };
  function slideHtml(p) {
    const L = pub(p), i = focusOf(p.id), n = p.premiumCount;
    return `<section class="slide" data-pid="${esc(p.id)}" data-i="${i}" aria-label="${esc(p.name)}"><div class="md">${mediaHtml(L[i])}</div><div class="st"></div><div class="sh"></div>
<div class="segs">${L.length > 1 ? L.map((_, j) => `<i class="${j === i ? 'on' : ''}"></i>`).join('') : ''}</div>${p.sample ? '<span class="tag">Sample profile</span>' : ''}
<button class="tz l" data-act="tap" data-d="-1" aria-label="Previous photo or video"></button><button class="tz r" data-act="tap" data-d="1" aria-label="Next photo or video"></button>
<div class="info"><div class="nmr"><h2 class="nm">${esc(p.name)}, ${p.age}</h2><span class="cb">${collectPill(p)}</span></div>
<div class="meta">${ic('pin', 15)}<span class="wh">${esc(where(p))}</span><span class="avs">${avNow(p) ? AVAIL : ''}</span></div>
${p.bio ? `<p class="bio">${esc(p.bio)}</p>` : ''}${p.interests.length ? `<div class="chips">${p.interests.map(x => `<span class="chip">${esc(x)}</span>`).join('')}</div>` : ''}
<div class="irow"><button class="lnk" data-act="profile" data-pid="${esc(p.id)}">View full profile</button>${n ? `<button class="pm" data-act="profile" data-pid="${esc(p.id)}" data-tab="Premium">${ic('lock', 15, 2.2)}${n} premium</button>` : ''}</div></div></section>`;
  }
  const collectPill = p => isCol(p.id)
    ? `<button class="pill on" data-act="profile" data-pid="${esc(p.id)}">${ic('tack', 16, 2.4)}Pinned</button>`
    : `<button class="pill" data-act="collect" data-pid="${esc(p.id)}">${ic('tack', 16, 2.4)}Pin</button>`;
  function emptyFeed(tab) {
    if (filtering()) return '<div class="empty"><h2>No one matches these filters</h2><button class="btn pri" data-act="fclear">Clear filters</button></div>';
    if (tab === 'available') return '<div class="empty"><h2>Nobody’s available right now</h2><p>People show up here when they switch on Available.</p><button class="btn pri" data-act="ftab" data-v="explore">Browse Explore</button></div>';
    const setup = S.prefs.role === 'collected' && !hasProfile();
    return `<div class="empty"><h2>No profiles yet</h2><p>${setup ? 'Set up your profile and be the first one here.' : 'Profiles appear here as people set them up.'}</p>${setup ? '<button class="btn pri" data-act="go" data-v="setup">Set up your profile</button>' : ''}</div>`;
  }
  function tap(t) {
    const s = t.closest('.slide');
    if (s) stepMedia(s, s.dataset.pid, +t.dataset.d);
  }
  function stepMedia(s, pid, d) {
    const p = S.profiles.get(pid);
    if (!p || !s.isConnected) return;
    const L = pub(p), was = focusOf(pid), i = Math.max(0, Math.min(L.length - 1, was + d));
    if (i === was) return;
    S.mIdx[pid] = i;
    showItem(s, L, i);
    if (cur && cur.api.play) cur.api.play();
  }
  function showItem(s, L, i) {
    s.dataset.i = i;
    const md = s.querySelector('.md');
    md.innerHTML = mediaHtml(L[i]);
    adoptIn(md);
    s.querySelectorAll('.segs i').forEach((x, j) => x.classList.toggle('on', j === i));
  }

  // The photos and videos either side of the one showing load ahead of time (a few are kept). When one comes up,
  // its loaded element moves on screen instead of a fresh copy, so stepping to it shows it at once, not black first.
  const WARM = new Map();
  function warm(m) {
    const u0 = m && m.t !== 'art' ? safeUrl(m.url) : null;
    if (!u0) return null;
    const u = m.t === 'video' ? vsrc(u0) : u0; // the same src the on-screen copy has, so it can be swapped in
    let w = WARM.get(u);
    if (w) WARM.delete(u);
    else if (m.t === 'video') {
      w = document.createElement('video');
      w.defaultMuted = w.muted = w.loop = true;
      w.setAttribute('playsinline', '');
      w.preload = 'auto';
      w.src = u;
    } else {
      w = new Image();
      w.alt = ''; w.decoding = 'async'; w.src = u;
      w.decode().catch(() => {});
    }
    WARM.set(u, w);
    for (const [k, x] of WARM) {
      if (WARM.size <= 12) break;
      if (!x.isConnected) { WARM.delete(k); if (x.tagName === 'VIDEO') { x.removeAttribute('src'); x.load(); } }
    }
    return w;
  }
  const warmAround = (L, i) => { warm(L[i - 1]); warm(L[i + 1]); };
  // Put a loaded element in place of a just-rendered one for the same photo or video, keeping how that one plays.
  function adopt(f, w) {
    if (!f || !w || f === w || f.tagName !== w.tagName || f.getAttribute('src') !== w.getAttribute('src')) return false;
    w.removeAttribute('style');
    if (w.tagName === 'VIDEO') { w.controls = f.controls; w.autoplay = f.autoplay; w.muted = f.muted; }
    f.replaceWith(w);
    if (w.tagName === 'VIDEO') { if (w.autoplay) w.play().catch(() => {}); else w.pause(); }
    return true;
  }
  function adoptIn(box) {
    const f = box && box.firstElementChild, w = f && WARM.get(f.getAttribute('src'));
    if (w && !w.isConnected) adopt(f, w);
  }

  // A sideways swipe steps the media on a profile's cover (or the feed media showing through it) and in the
  // full-screen viewer, with the next or previous item sliding in beside it. The feed itself steps by tapping only.
  // Up-and-down moves are left to scrolling.
  function swipeOn(t) {
    if (t.closest && t.closest('.vpr')) return null; // dragging the progress line seeks instead
    const v = t.closest && t.closest('.vw .md');
    if (v && VW) {
      const L = scopeList(VW.pid, VW.sc);
      return L.length > 1 ? {L, i: VW.i, el: () => VW && VW.el.querySelector('.md>:first-child'), step: stepViewer} : null;
    }
    const c = t.closest && t.closest('.cov[data-pid]');
    if (c) {
      const pid = c.dataset.pid, p = S.profiles.get(pid), L = p ? pub(p) : [], view = c.closest('.view'), under = cur && cur.el === view ? cur.under : null;
      const el = c.classList.contains('see')
        ? () => under && under.el.querySelector(`.slide[data-pid="${CSS.escape(pid)}"] .md>:first-child`)
        : () => view.querySelector('.cov>:first-child');
      return L.length > 1 ? {L, i: focusOf(pid), el, step: d => { S.mIdx[pid] = Math.max(0, Math.min(L.length - 1, focusOf(pid) + d)); refresh(); }} : null;
    }
    return null;
  }
  // The item coming in: its loaded element when that's free, or else a fresh copy.
  function peekOf(m) {
    let k = warm(m);
    if (!k || k.isConnected) {
      const d = document.createElement('div');
      d.innerHTML = mediaHtml(m);
      k = d.firstElementChild;
      if (k.tagName === 'IMG') k.loading = 'eager';
    }
    k.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
    return k;
  }
  const unpeek = k => { if (k) { if (k.tagName === 'VIDEO') k.pause(); k.remove(); k.removeAttribute('style'); } };
  const slideTo = (n, x, ms) => {
    if (!n) return;
    n.style.willChange = 'transform';
    n.style.transition = ms ? `transform ${ms}ms cubic-bezier(.2,.8,.2,1)` : 'none';
    n.style.transform = x;
  };
  let sw = null, swallow = false, settle = null;
  app.addEventListener('pointerdown', e => {
    if (settle) settle();
    sw = null;
    if (!e.isPrimary || e.button > 0) return;
    const o = swipeOn(e.target);
    if (o) sw = Object.assign(o, {id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, dx: 0, on: false, m: null, k: null, kd: 0, w: app.clientWidth});
  });
  addEventListener('pointermove', e => {
    if (!sw || e.pointerId !== sw.id) return;
    const dx = e.clientX - sw.x, dy = e.clientY - sw.y;
    if (!sw.on) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (Math.abs(dy) > Math.abs(dx)) { sw = null; return; }
      sw.on = true;
      sw.m = sw.el();
    }
    sw.dx = dx;
    if (!sw.m) return;
    const d = dx < 0 ? 1 : dx > 0 ? -1 : sw.kd || 1, j = sw.i + d, has = j >= 0 && j < sw.L.length;
    // The next or previous item sits right beside the one going out and moves with it.
    if (sw.kd !== d) {
      unpeek(sw.k);
      sw.k = null; sw.kd = d;
      if (has && sw.m.isConnected) {
        const k = sw.k = peekOf(sw.L[j]);
        sw.m.after(k);
        if (k.tagName === 'VIDEO') { k.muted = true; k.play().catch(() => {}); }
      }
    }
    const x = has ? dx : dx / 4;
    slideTo(sw.m, `translateX(${x}px)`, 0);
    slideTo(sw.k, `translateX(calc(${d * 100}% + ${x}px))`, 0);
  });
  function lift(e) {
    const s = sw;
    if (!s || e.pointerId !== s.id) return;
    sw = null;
    if (!s.on) return;
    // A mouse drag ends with a click on whatever it started on, dispatched right after this in the same task.
    if (e.pointerType !== 'touch') { swallow = true; setTimeout(() => { swallow = false; }); }
    const a = Math.abs(s.dx), d = s.kd, k = s.k;
    const ok = e.type === 'pointerup' && !!k && -Math.sign(s.dx) === d && (a > Math.min(90, s.w * .22) || (a > 30 && a / Math.max(1, e.timeStamp - s.t) > .45));
    const ms = calm() ? 0 : ok ? Math.round(Math.max(140, 260 * (1 - a / Math.max(1, s.w)))) : 200;
    let tm = 0;
    const done = () => {
      settle = null; clearTimeout(tm);
      if (ok) {
        s.step(d);
        // The item that slid in stays on screen as the one in focus.
        const f = s.el();
        if (f !== k && !adopt(f, k)) unpeek(k);
      } else unpeek(k);
      if (s.m && s.m !== k) s.m.removeAttribute('style');
    };
    if (ok) { slideTo(s.m, `translateX(${-d * 100}%)`, ms); slideTo(k, 'translateX(0)', ms); }
    else { slideTo(s.m, 'translateX(0)', ms); slideTo(k, `translateX(${d * 100}%)`, ms); }
    settle = done;
    if (ms) tm = setTimeout(done, ms); else done();
  }
  addEventListener('pointerup', lift);
  addEventListener('pointercancel', lift);
  // ...and that click shouldn't also step or open anything.
  document.addEventListener('click', e => { if (swallow) { swallow = false; e.preventDefault(); e.stopPropagation(); } }, true);
  app.addEventListener('dragstart', e => { if (swipeOn(e.target)) e.preventDefault(); });

  // Top-ups that cover a payment of `sats`: the exact shortfall (rounded up to 1,000 sats) and dollar amounts above it.
  function topupBtns(sats) {
    const room = WALLET_CAP - S.wallet.balance, short = sats - S.wallet.balance, exact = Math.min(room, Math.ceil(short / 1000) * 1000);
    if (short <= 0 || exact < short) return '';
    const out = [`<button class="sc" data-act="topup" data-v="${exact}">Add ${rate() ? usdC(Math.ceil(exact / SATS * rate() * 100)) : money(exact)}</button>`];
    for (const c of rate() ? TOPUPS : []) { const n = toSats(c); if (n > exact && n <= room && out.length < 3) out.push(`<button class="sc" data-act="topusd" data-v="${c}">Add ${usdC(c)}</button>`); }
    return out.join('');
  }
  // What a dollar price costs in bitcoin, the wallet balance, and top-ups if it's short.
  const payBlock = (sats, c, r = rate()) => `<div class="payrow">${ic('wallet')}<span>You pay in bitcoin</span><b>${money(sats)}</b></div>
<p class="sm mut">${r ? `${usdC(c)} at ${usd(Math.round(r))} per BTC. ` : ''}Wallet balance: ${money(S.wallet.balance)}${rate() ? ' ' + approx(S.wallet.balance) : ''}.</p>
${S.wallet.balance < sats ? `<div class="col" style="gap:8px"><span class="lab">Add funds to continue</span><div class="wrap">${topupBtns(sats) || '<span class="sm mut">Your demo wallet is near its limit.</span>'}</div></div>` : ''}`;
  const NORATE = '<p class="note">We can’t get the bitcoin price right now, so payments are paused. Try again in a minute.</p>';
  const receipt = b => !b.amount && b.usd != null ? `<div class="rcpt">${[['Price', usd(b.usd)], ['Paid with', 'Card'], ['Date', fmtDT(b.at)]].map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div>` : `<div class="rcpt">${[b.usd != null ? ['Price', usd(b.usd)] : null, ['Paid in bitcoin', money(b.amount)], ['Paid with', 'Demo wallet'], ['Date', fmtDT(b.at)], ['Transaction', txId(b.at)]].filter(Boolean).map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div>`;
  const FINE = () => card() ? '' : '<p class="fine ctr">Demo payments: no bitcoin moves.</p>';
  // What stands between a price and its button: the wallet and rate in the demo, nothing for a card.
  const payBit = (sats, c, p) => card() ? (p.payable ? '' : notReady(p)) : sats ? payBlock(sats, c) : NORATE;
  const cantPay = (sats, p) => card() ? !p.payable : !sats || S.wallet.balance < sats;
  const inBtc = () => card() ? '' : ', paid in bitcoin';
  function openBuy(pid, kind) {
    const p = S.profiles.get(pid);
    if (!p || pid === S.uid) return;
    if (kind === 'msg' && p.msgPrice === 0) { go('chat', {pid}); return; }
    openSheet(() => buySheet(pid, kind), true);
  }
  function buySheet(pid, kind) {
    const p = S.profiles.get(pid);
    if (!p) return '<div class="grab"></div><p class="mut">This profile is no longer available.</p><button class="btn gh wide" data-act="close">Close</button>';
    const L = pub(p), b = myBuys().filter(x => x.pid === pid && x.kind === kind && !x.refunded).pop();
    if (kind === 'premium') return premiumSheet(pid, p, L, b);
    if (b) return `<div class="grab"></div><div class="okc">${ic('check', 30, 3)}</div><h3 class="ctr">${kind === 'premium' ? 'Premium unlocked' : 'Messaging unlocked'}</h3><p class="mut ctr">${kind === 'premium' ? `All of ${esc(p.name)}’s premium posts are yours to see, including new ones.` : `You can message ${esc(p.name)} any time.`}</p>${receipt(b)}${kind === 'premium' ? `<button class="btn pri wide" data-act="profile" data-pid="${esc(pid)}" data-tab="Premium">See premium posts</button>` : `<button class="btn pri wide" data-act="chat" data-pid="${esc(pid)}">Send a message</button>`}<button class="btn gh wide" data-act="close">Done</button>`;
    const price = p.msgPrice, sats = toSats(price);
    const perks = [`Message ${esc(p.name)} directly`, 'One payment opens the conversation', `${esc(p.name)} can reply any time`];
    return `<div class="grab"></div><div class="who"><span class="th t56">${thumbOf(p.id)}</span><span><h3>Unlock messaging</h3><span class="sm mut">${esc(p.name)}, ${p.age}, ${esc(p.city)}</span></span></div>
<div class="price"><span class="big">${usdC(price)}</span><span class="mut">one-time${inBtc()}</span></div>
<ul class="perks">${perks.map(x => `<li>${ic('check', 18, 2.6)}${x}</li>`).join('')}</ul>
${payBit(sats, price, p)}
<button class="btn pri wide" data-act="pay" data-pid="${esc(pid)}" data-k="msg"${cantPay(sats, p) || S.busy ? ' disabled' : ''}>${S.busy ? 'Unlocking…' : 'Unlock for ' + usdC(price)}</button>
<button class="btn gh wide" data-act="close">Not now</button>${FINE()}`;
  }
  function premiumSheet(pid, p, L, b) {
    const x = subOf('premium', pid), n = p.premiumCount;
    if (subActive(x) && x.autoRenew) return `<div class="grab"></div><div class="okc">${ic('check', 30, 3)}</div><h3 class="ctr">You’re subscribed</h3><p class="mut ctr">All of ${esc(p.name)}’s premium posts are yours to see while you’re subscribed. Renews ${fD.format(x.end)} for ${x.usd != null ? usd(x.usd) : money(x.price)}${card() ? ' on your card' : ' in bitcoin from your wallet'}. Cancel anytime.</p>${b ? receipt(b) : ''}<button class="btn pri wide" data-act="profile" data-pid="${esc(pid)}" data-tab="Premium">See premium posts</button><button class="btn gh wide" data-act="close">Done</button>`;
    const price = p.premiumPrice, resume = subActive(x), sats = toSats(price), short = cantPay(sats, p);
    const perks = [`${n} premium ${n === 1 ? 'post' : 'posts'} now`, 'Everything they add to premium while you’re subscribed', card() ? 'Renews monthly on your card. Cancel anytime' : 'Renews monthly in bitcoin from your wallet. Cancel anytime'];
    return `<div class="grab"></div><div class="who"><span class="th t56">${thumbOf(p.id)}</span><span><h3>Subscribe to premium</h3><span class="sm mut">${esc(p.name)}, ${p.age}, ${esc(p.city)}</span></span></div>
<div class="price"><span class="big">${usdC(price)}</span><span class="mut">per month${inBtc()}</span></div>
${x && !resume && x.reason === 'price_up' ? `<p class="note">The price changed since your last subscription, so it didn’t renew automatically.</p>` : ''}
<ul class="perks">${perks.map(t => `<li>${ic('check', 18, 2.6)}${t}</li>`).join('')}</ul>
${resume ? `<p class="note">Your subscription ends ${fD.format(x.end)}. Turning renewal back on costs nothing now.</p>` : payBit(sats, price, p)}
<button class="btn pri wide" data-act="pay" data-pid="${esc(pid)}" data-k="premium"${(!resume && short) || S.busy ? ' disabled' : ''}>${S.busy ? 'Subscribing…' : resume ? 'Turn renewal back on' : `Subscribe for ${usdC(price)}/month`}</button>
<button class="btn gh wide" data-act="close">Not now</button>${FINE()}`;
  }
  // ---- provider payouts: our own form for whatever Stripe asks --------------------------------------------
  const dueFields = () => (S.payout ? S.payout.fields : []).filter(f => f.due);
  const payoutsOk = () => !!S.payout && S.payout.ready && S.payout.bank;
  const payoutLine = () => !S.payout || !S.payout.started ? 'Set up' : dueFields().length ? 'Action needed' : payoutsOk() ? 'Every Friday' : 'In review';
  function openPayouts() {
    if (!canAct() || !card()) return;
    const st = {v: {}, err: '', busy: false, bank: false};
    openSheet(() => payoutSheet(st), false, el => el.querySelectorAll('[data-f]').forEach(i => i.addEventListener('change', () => payoutInput(st, i))));
    sheet.st = st;
    if (S.payout && S.payout.started) payoutCall(st, 'payouts/setup');
  }
  function payoutSheet(st) {
    const y = S.payout || {}, dis = st.busy ? ' disabled' : '', close = '<button class="btn gh wide" data-act="close">Close</button>';
    const head = `<div class="grab"></div><h3>Payouts</h3>`, err = `<p class="err" role="alert">${esc(st.err)}</p>`;
    if (!y.started) return `${head}<p class="mut">Get your ${100 - FEE * 100}% share sent to your bank every ${PAYDAY}. Clients can pay you once this is set up. US bank accounts only.</p>${err}<button class="btn pri wide" data-act="payoutgo"${dis}>${st.busy ? 'Starting…' : 'Set up payouts'}</button>${close}`;
    const fields = [...y.fields].sort((a, b) => b.due - a.due), stuck = fields.some(f => f.type === 'blocked' && f.due);
    if (st.bank && !fields.some(f => f.type === 'bank')) fields.push({key: 'bank', type: 'bank', label: 'Bank account', due: true});
    const inp = (f, k, type, extra = '') => `<input data-f="${esc(k)}" type="${type}" value="${esc(st.v[k] || '')}" autocomplete="off" ${extra}${dis}>`;
    const row = f => {
      const e = f.error ? `<span class="err">${esc(f.error)}</span>` : '', opt = f.due ? '' : ', optional for now';
      if (f.type === 'blocked') return '';
      if (f.type === 'bank') return `<label class="fld">Routing number${inp(f, 'routing', 'text', 'inputmode="numeric"')}</label><label class="fld">Account number${inp(f, 'account', 'text', 'inputmode="numeric"')}${e}</label>`;
      if (f.type === 'tos') return `<label class="chk"><input data-f="${esc(f.key)}" type="checkbox"${st.v[f.key] ? ' checked' : ''}${dis}><span>I agree to the <a href="https://stripe.com/connect-account/legal/full" target="_blank" rel="noopener">Stripe Connected Account Agreement</a>. Stripe handles these details under its <a href="https://stripe.com/privacy" target="_blank" rel="noopener">Privacy Policy</a>.</span></label>`;
      if (f.type === 'file') return `<label class="fld">${esc(f.label)}${opt}<input data-f="${esc(f.key)}" type="file" accept="image/jpeg,image/png,application/pdf"${dis}>${st.v[f.key] ? '<span class="sm">Uploaded</span>' : ''}${e}</label>`;
      return `<label class="fld">${esc(f.label)}${opt}${inp(f, f.key, f.type)}${e}</label>`;
    };
    const form = fields.map(row).join(''), wait = !dueFields().length && !payoutsOk();
    return `${head}${payoutsOk() ? `<p class="mut">You’re set up. Your share of cleared sales is sent every ${PAYDAY}.</p>` : wait ? '<p class="mut">Stripe is checking your details. This usually takes a few minutes.</p>' : '<p class="mut">Stripe needs these details before you can be paid.</p>'}
${stuck ? '<p class="note">Stripe also needs an identity check that this app can’t collect yet. Contact support to finish it.</p>' : ''}${form}${err}
${form ? `<button class="btn pri wide" data-act="payoutsave"${dis}>${st.busy ? 'Saving…' : 'Save'}</button>` : ''}${payoutsOk() && !st.bank ? `<button class="btn sec wide" data-act="payoutbank"${dis}>Change bank account</button>` : ''}${wait ? `<button class="btn sec wide" data-act="payoutgo"${dis}>Check again</button>` : ''}${close}`;
  }
  async function payoutInput(st, i) {
    if (i.type !== 'file') { st.v[i.dataset.f] = i.type === 'checkbox' ? i.checked : i.value; return; }
    if (!i.files[0]) return;
    st.busy = true; st.err = ''; drawSheet();
    try { st.v[i.dataset.f] = await uploadDocument(card(), i.files[0]); } catch (e) { st.err = e.message; }
    st.busy = false; if (sheet && sheet.st === st) drawSheet();
  }
  async function payoutCall(st, path, body) {
    st.busy = true; st.err = ''; drawSheet();
    let ok = false;
    try { const r = await api('POST', path, body); applyState(r.state); ok = true; }
    catch (e) { if (e.status === 401) return signedOut(e.message); st.err = e.message; }
    st.busy = false; if (sheet && sheet.st === st) drawSheet();
    return ok;
  }
  async function payoutSave() {
    const st = sheet && sheet.st;
    if (!st || st.busy) return;
    sheet.el.querySelectorAll('[data-f]').forEach(i => { if (i.type !== 'file' && i.type !== 'checkbox') st.v[i.dataset.f] = i.value; });
    const {routing = '', account = '', ...values} = st.v;
    if (routing.trim() || account.trim()) {
      st.busy = true; st.err = ''; drawSheet();
      try { values.bank = await bankToken(card(), {routing, account}); }
      catch (e) { st.busy = false; st.err = e.message; drawSheet(); return; }
    }
    if (await payoutCall(st, 'payouts/submit', {values})) { st.v = {}; st.bank = false; if (sheet && sheet.st === st) drawSheet(); toast('Saved'); }
  }
  function openSub(pid) { if (subOf('premium', pid)) openSheet(() => subSheet(pid), true); }
  function subSheet(pid) {
    const x = subOf('premium', pid), p = S.profiles.get(pid);
    if (!x) return '<div class="grab"></div><p class="mut">No subscription.</p><button class="btn gh wide" data-act="close">Close</button>';
    const on = subActive(x);
    return `<div class="grab"></div><div class="who"><span class="th t56">${thumbOf(pid)}</span><span><h3>${esc(nameOf(pid))}’s premium</h3><span class="sm mut">${esc(subLine(x))}</span></span></div>
<div class="rcpt">${[['Price', (x.usd != null ? usd(x.usd) : money(x.price)) + ' / month'], ['Last payment', x.price ? money(x.price) + ' in bitcoin' : usd(x.usd) + ' by card'], ['Status', on ? (x.autoRenew ? 'Active' : 'Canceled, access until ' + fD.format(x.end)) : 'Ended'], ['Subscribed since', fD.format(x.since)]].map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div>
${on && p && x.autoRenew && x.usd != null && p.premiumPrice > Math.round(x.usd * 100) ? `<p class="note">${esc(p.name)} raised the price to ${usdC(p.premiumPrice)}. Your subscription will end on ${fD.format(x.end)} instead of renewing at the new price.</p>` : ''}
${on ? (x.autoRenew ? `<button class="btn sec wide" data-act="subrenew" data-k="premium" data-pid="${esc(pid)}" data-on="0">Cancel renewal</button>` : `<button class="btn pri wide" data-act="subrenew" data-k="premium" data-pid="${esc(pid)}" data-on="1">Turn renewal back on</button>`)
      : p ? `<button class="btn pri wide" data-act="buy" data-pid="${esc(pid)}" data-k="premium">Subscribe again · ${usdC(p.premiumPrice)}/month</button>` : ''}
${p ? `<button class="btn gh wide" data-act="profile" data-pid="${esc(pid)}" data-tab="Premium">View profile</button>` : ''}<button class="btn gh wide" data-act="close">Close</button>`;
  }
  async function setRenewal(kind, pid, on) {
    if (!canAct() || S.busy) return;
    const x = subOf(kind, pid);
    S.busy = true; drawSheet();
    const r = await mutate('subscriptions/renewal', {kind, pid: pid || undefined, on});
    S.busy = false; drawSheet(); changed();
    if (r) toast(on ? 'Renewal is back on' : `Renewal canceled. You keep access until ${x ? fD.format(x.end) : 'the period ends'}.`);
  }

  // ---- premium account (unlocks Available) ---------------------------------------------------------
  const PLAN_USD = () => Object.assign({week: {usd: 125}, month: {usd: 395}}, S.config.plans || {});
  const SAVE = () => { const P = PLAN_USD(); return Math.round((1 - P.month.usd / (P.week.usd * 52 / 12)) * 100); };
  function openPlan(thenAvail = false, from = '') {
    if (!canAct()) return;
    const sp = subOf('plan');
    const st = {quote: null, period: sp ? sp.period : 'month', err: '', busy: false, thenAvail, from};
    openSheet(() => planSheet(st), true);
    sheet.st = st;
    if (!card()) loadQuote(st);
  }
  async function loadQuote(st) {
    try { const r = await api('GET', 'plan/quote'); st.quote = r.quote || null; st.err = ''; }
    catch (e) { st.err = e.message; }
    if (sheet && sheet.st === st) drawSheet();
  }
  function planSheet(st) {
    const x = subOf('plan'), on = subActive(x), P = PLAN_USD(), q = st.quote;
    const head = `<div class="grab"></div><div class="who"><span class="th t56 ico">${ic('spark', 26)}</span><span><h3>Premium account</h3><span class="sm mut">${on ? esc(subLine(x)) : 'Unlocks Available'}</span></span></div>`;
    const opt = per => `<button class="sc${st.period === per ? ' on' : ''}" data-act="pper" data-v="${per}" aria-pressed="${st.period === per}">${per === 'week' ? 'Weekly' : 'Monthly'}</button>`;
    const btcLine = per => q ? `≈ ${money(q[per].sats)} at ${usd(Math.round(q.btcUsd))} per BTC` : st.err ? '' : 'Getting the bitcoin price…';
    if (card()) return cardPlan(st, x, on, P, head, opt);
    const err = st.err ? `<p class="err">${esc(st.err)}</p><button class="btn sec wide" data-act="pquote">Try again</button>` : '';
    if (on) {
      const last = S.wallet.plans[S.wallet.plans.length - 1];
      const rows = [['Plan', `${x.period === 'week' ? 'Weekly' : 'Monthly'}, ${usd(P[x.period].usd)} per ${x.period}`], ['Status', x.autoRenew ? 'Renews ' + fD.format(x.end) : 'Canceled, active until ' + fD.format(x.end)]];
      if (last) rows.push(['Last payment', `${usd(last.usd)} as ${money(last.amount)}, ${fD.format(last.at)}`]);
      const switchTo = st.period !== x.period;
      return `${head}<div class="rcpt">${rows.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div>
${x.autoRenew ? `<div class="col" style="gap:8px"><span class="lab">Billing from your next renewal</span><div class="wrap">${opt('week')}${opt('month')}</div></div>
<p class="sm mut">Next renewal: ${usd(P[x.period].usd)} in bitcoin at the rate on ${fD.format(x.end)}${q ? ` (${btcLine(x.period).replace('≈ ', 'about ')})` : ''}, from your wallet balance of ${money(S.wallet.balance)}.</p>
${switchTo ? `<button class="btn pri wide" data-act="psub"${st.busy ? ' disabled' : ''}>Switch to ${st.period === 'week' ? 'weekly' : 'monthly'} billing</button>` : ''}
<button class="btn sec wide" data-act="subrenew" data-k="plan" data-on="0"${S.busy ? ' disabled' : ''}>Cancel renewal</button>`
        : `<p class="note">Available stays unlocked until ${fD.format(x.end)}. Turn renewal back on to keep it after that. Nothing is charged now.</p><button class="btn pri wide" data-act="subrenew" data-k="plan" data-on="1"${S.busy ? ' disabled' : ''}>Turn renewal back on</button>`}
${err}<button class="btn gh wide" data-act="close">Close</button>${FINE()}`;
    }
    const sats = q ? q[st.period].sats : 0, per = st.period;
    return `${head}<div class="wrap">${opt('week')}${opt('month')}</div>
<div class="price"><span class="big">${usd(P[per].usd)}</span><span class="mut">per ${per}${per === 'month' ? `, save ${SAVE()}%` : ''}</span></div>
<p class="sm mut">${btcLine(per)}</p>
${x && x.reason && ENDED[x.reason] ? `<p class="note">Your last premium account ${ENDED[x.reason].replace('Ended: ', 'ended because ')}.</p>` : ''}
<ul class="perks"><li>${ic('check', 18, 2.6)}Switch on Available to show in Available and on the map</li><li>${ic('check', 18, 2.6)}Priced in dollars, paid in bitcoin at the live rate</li><li>${ic('check', 18, 2.6)}Renews automatically from your wallet. Cancel anytime</li></ul>
${q ? payBlock(sats, P[per].usd * 100, 0) : ''}${err}
<button class="btn pri wide" data-act="psub"${!q || S.wallet.balance < sats || st.busy ? ' disabled' : ''}>${st.busy ? 'Subscribing…' : `Subscribe for ${usd(P[per].usd)}/${per}`}</button>
<button class="btn gh wide" data-act="close">Not now</button>${FINE()}`;
  }
  function cardPlan(st, x, on, P, head, opt) {
    const per = st.period, busy = S.busy || st.busy ? ' disabled' : '';
    if (on) return `${head}<div class="rcpt">${[['Plan', `${x.period === 'week' ? 'Weekly' : 'Monthly'}, ${usd(P[x.period].usd)} per ${x.period}`], ['Status', `${x.autoRenew ? 'Renews on your card' : 'Canceled, active until'} ${fD.format(x.end)}`]].map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div>
${x.autoRenew ? `<div class="col" style="gap:8px"><span class="lab">Billing from your next renewal</span><div class="wrap">${opt('week')}${opt('month')}</div></div>
${per !== x.period ? `<button class="btn pri wide" data-act="psub"${busy}>Switch to ${per === 'week' ? 'weekly' : 'monthly'} billing</button>` : ''}<button class="btn sec wide" data-act="subrenew" data-k="plan" data-on="0"${busy}>Cancel renewal</button>`
      : `<button class="btn pri wide" data-act="subrenew" data-k="plan" data-on="1"${busy}>Turn renewal back on</button>`}<button class="btn gh wide" data-act="close">Close</button>`;
    return `${head}<div class="wrap">${opt('week')}${opt('month')}</div>
<div class="price"><span class="big">${usd(P[per].usd)}</span><span class="mut">per ${per}${per === 'month' ? `, save ${SAVE()}%` : ''}</span></div>
${x && ENDED[x.reason] ? `<p class="note">Your last premium account ${ENDED[x.reason].replace('Ended: ', 'ended because ')}.</p>` : ''}
<ul class="perks"><li>${ic('check', 18, 2.6)}Switch on Available to show in Available and on the map</li><li>${ic('check', 18, 2.6)}Renews on your card. Cancel anytime</li></ul>
<button class="btn pri wide" data-act="psub"${busy}>${st.busy ? 'Subscribing…' : `Subscribe for ${usd(P[per].usd)}/${per}`}</button><button class="btn gh wide" data-act="close">Not now</button>`;
  }
  async function planSubscribe() {
    const st = sheet && sheet.st;
    if (!st || st.busy || !canAct()) return;
    const x = subOf('plan'), on = subActive(x);
    if (card()) {
      const cost = usd(PLAN_USD()[st.period].usd);
      st.busy = true; drawSheet();
      const r = await mutate('plan', {period: st.period});
      const done = r && (r.already ? r : await payByCard(r.pay, {title: 'Premium account', price: cost, note: `${cost} a ${st.period} on this card until you cancel.`}));
      st.busy = false;
      if (!done || on || !st.thenAvail) { if (done) toast(on ? `You’ll be billed ${st.period === 'week' ? 'weekly' : 'monthly'} from ${fD.format(x.end)}` : 'Premium account is active'); drawSheet(); return; }
      closeSheet(); setAvail(true); if (st.from === 'avail') openAvail();
      return;
    }
    const price = !on && st.quote ? st.quote[st.period].sats : undefined;
    if (!on && (!price || S.wallet.balance < price)) return;
    st.busy = true; drawSheet();
    const r = await mutate('plan', {period: st.period, price});
    st.busy = false;
    if (!r) { if (sheet && sheet.st === st) loadQuote(st); return; }
    if (on) { toast(`You’ll be billed ${st.period === 'week' ? 'weekly' : 'monthly'} from ${fD.format(x.end)}`); drawSheet(); return; }
    toast('Premium account is active');
    if (st.thenAvail) { closeSheet(); setAvail(true); if (st.from === 'avail') openAvail(); } else drawSheet();
  }

  // ---- Available now: the switch, and the places where the person shows on the map ------------------------
  function openAvail() {
    if (!canAct()) return;
    if (!hasProfile()) { go('setup'); return; }
    const st = {name: '', err: '', busy: false};
    openSheet(() => availSheet(st), true, el => {
      const f = el.querySelector('#plf'), i = el.querySelector('#plname');
      if (i) i.addEventListener('input', () => { st.name = i.value; });
      if (f) f.addEventListener('submit', e => { e.preventDefault(); addPlace(st); });
    });
    sheet.st = st;
  }
  function availSheet(st) {
    const p = S.profiles.get(S.uid);
    if (!p) return '<div class="grab"></div><p class="mut">Set up your profile first.</p><button class="btn gh wide" data-act="close">Close</button>';
    const on = avNow(p), pOn = planOn(), pins = [{name: p.city, pos: p.pos}, ...p.places], n = pins.length;
    const at = n === 1 ? 'in ' + esc(p.city) : `at ${n} places`;
    const map = `<div class="mmap" role="img" aria-label="Your places on the map">${MAPBG}${pins.map(l => `<span class="mpin${on ? ' on' : ''}" style="left:calc(56px + ${((l.pos.x - .08) / .84).toFixed(3)} * (100% - 112px));top:calc(40px + ${((l.pos.y - .1) / .48).toFixed(3)} * (100% - 48px))">${ic('pin', 16, 2.4)}<b>${esc(l.name)}</b></span>`).join('')}</div>`;
    const row = (name, sub, act) => `<div class="li"><span class="th ico">${ic('pin', 20)}</span><span class="t"><span class="a">${esc(name)}</span>${sub ? `<span class="b">${sub}</span>` : ''}</span>${act || ''}</div>`;
    return `<div class="grab"></div><h3>Available now</h3>
<div class="avrow"><span class="t"><b>Available</b><span class="sm mut">${on ? `Showing ${at} until ${esc(fmtTime(p.availableUntil))}` : pOn ? `Switch on to show ${at} for 4 hours` : `Part of the premium account, from ${usd(PLAN_USD().week.usd)} a week`}</span></span><button class="sw" role="switch" aria-checked="${on}" aria-label="Available" data-act="avail" data-from="avail"><i></i></button></div>
${map}
<span class="lab">Your places</span>
<div class="menu">${row(p.city, 'Your city. Change it in Edit profile.')}${p.places.map(l => row(l.name, '', `<button class="sc" data-act="plrm" data-id="${esc(l.id)}" aria-label="Remove ${esc(l.name)}"${st.busy ? ' disabled' : ''}>Remove</button>`)).join('')}</div>
${p.places.length < MAX_PLACES ? `<form class="plf" id="plf" novalidate><label class="fld" for="plname">Add a place<input id="plname" maxlength="40" placeholder="A neighbourhood, venue or city" autocomplete="off" value="${esc(st.name)}"></label><button class="btn sec" type="submit"${st.busy ? ' disabled' : ''}>Add</button></form>` : `<p class="sm mut">You can add up to ${MAX_PLACES} places besides your city.</p>`}
${st.err ? `<p class="err" role="alert">${esc(st.err)}</p>` : ''}
<p class="fine">While you’re available, you show at all of your places at once. Map positions are illustrative, not real locations.</p>
<button class="btn gh wide" data-act="close">Done</button>`;
  }
  async function addPlace(st) {
    const name = st.name.replace(/\s+/g, ' ').trim();
    if (name.length < 2) { st.err = 'Enter the name of a place.'; drawSheet(); return; }
    if (st.busy || !canAct()) return;
    st.busy = true; st.err = ''; drawSheet();
    try { const r = await api('POST', 'locations', {name}); applyState(r.state); st.name = ''; toast(`Added ${name}`); }
    catch (e) { if (e.status === 401) { signedOut(e.message); return; } st.err = e.message; }
    st.busy = false; drawSheet();
  }
  async function removePlace(lid) {
    const st = sheet && sheet.st, p = S.profiles.get(S.uid), l = p && p.places.find(x => x.id === lid);
    if (!l || (st && st.busy)) return;
    if (st) { st.busy = true; drawSheet(); }
    const r = await mutate('locations/delete', {id: lid});
    if (st) { st.busy = false; drawSheet(); }
    if (r) toast(`Removed ${l.name}`);
  }

  function openCustom(pid) {
    const p = S.profiles.get(pid);
    if (!p || pid === S.uid) return;
    if (!p.customOn) { toast(`${p.name} isn’t taking custom requests right now.`); return; }
    const st = {mt: 'photo', note: '', err: '', sent: null};
    openSheet(() => customSheet(pid, st), true, el => { const ta = el.querySelector('#cnote'); if (ta) ta.addEventListener('input', () => { st.note = ta.value; }); });
    sheet.st = st;
  }
  function customSheet(pid, st) {
    const p = S.profiles.get(pid);
    if (!p) return '<div class="grab"></div><p class="mut">This profile is no longer available.</p><button class="btn gh wide" data-act="close">Close</button>';
    const L = pub(p);
    if (st.sent) {
      const b = myBuys().find(x => x.id === st.sent);
      return `<div class="grab"></div><div class="okc">${ic('check', 30, 3)}</div><h3 class="ctr">Request sent</h3><p class="mut ctr">${esc(p.name)} will deliver your custom ${st.mt} to the Custom tab on their profile. Only you can see it there.</p>${b ? receipt(b) : ''}<button class="btn pri wide" data-act="profile" data-pid="${esc(pid)}" data-tab="Custom">View request</button><button class="btn gh wide" data-act="close">Done</button>`;
    }
    const sats = toSats(p.customPrice), short = cantPay(sats, p);
    return `<div class="grab"></div><div class="who"><span class="th t56">${thumbOf(p.id)}</span><span><h3>Request a custom</h3><span class="sm mut">From ${esc(p.name)}, ${usdC(p.customPrice)} per request${inBtc()}</span></span></div>
<div class="wrap">${['photo', 'video'].map(v => `<button class="sc${st.mt === v ? ' on' : ''}" data-act="cmt" data-v="${v}" aria-pressed="${st.mt === v}">${v === 'photo' ? 'Photo' : 'Video'}</button>`).join('')}</div>
<label class="fld" for="cnote">What would you like?<textarea id="cnote" rows="4" maxlength="300" placeholder="Describe the ${st.mt} you’d like. The more specific, the better.">${esc(st.note)}</textarea></label>
<p class="err">${esc(st.err)}</p>
${payBit(sats, p.customPrice, p)}
<button class="btn pri wide" data-act="creq" data-pid="${esc(pid)}"${short || S.busy ? ' disabled' : ''}>${S.busy ? 'Sending…' : 'Send request for ' + usdC(p.customPrice)}</button>
<button class="btn gh wide" data-act="close">Not now</button>${FINE()}`;
  }
  async function sendCustom(pid) {
    const st = sheet && sheet.st;
    if (!st) return;
    const ta = sheet.el.querySelector('#cnote');
    if (ta) st.note = ta.value;
    const note = st.note.trim();
    if (note.length < 5) { st.err = 'Describe what you’d like in a sentence or two.'; drawSheet(); return; }
    st.err = '';
    const ok = await doBuy(pid, 'custom', {note: note.slice(0, 300), mt: st.mt});
    if (ok && sheet && sheet.st === st) { st.sent = S.lastBuy; drawSheet(); }
  }
  function filtersSheet() {
    const tags = [...new Set([...S.profiles.values()].flatMap(p => p.interests))].slice(0, 18), n = feedList(S.feedTab === 'available' ? 'available' : 'explore').length;
    return `<div class="grab"></div><h3>Filters</h3><div class="wrap"><button class="sc${S.filter.custom ? ' on' : ''}" data-act="fset" data-v="custom" aria-pressed="${S.filter.custom}">Takes custom requests</button><button class="sc${S.filter.free ? ' on' : ''}" data-act="fset" data-v="free" aria-pressed="${S.filter.free}">Free to message</button></div>
${tags.length ? `<span class="lab">Interest</span><div class="wrap">${tags.map(x => `<button class="sc${S.filter.tag === x ? ' on' : ''}" data-act="ftag" data-v="${esc(x)}">${esc(x)}</button>`).join('')}</div>` : ''}
<div class="row2"><button class="btn sec" data-act="fclear">Clear</button><button class="btn pri" data-act="close">Show ${n} ${n === 1 ? 'profile' : 'profiles'}</button></div>`;
  }
  function filtersChanged() { if (cur && cur.name === 'feed') cur.api.update(); drawSheet(); }
  function openSearch() {
    const ov = openSheet(() => '<div class="grab"></div><label class="fld" for="q">Search people<input id="q" type="search" placeholder="Name, city or interest" autocomplete="off"></label><div class="qres" id="qres"></div>');
    const q = ov.querySelector('#q'), res = ov.querySelector('#qres');
    const run = () => {
      const s = q.value.trim().toLowerCase();
      const list = [...S.profiles.values()].filter(p => p.id !== S.uid && pub(p).length && (!s || p.name.toLowerCase().includes(s) || p.city.toLowerCase().includes(s) || p.interests.some(x => x.toLowerCase().includes(s)))).slice(0, 30);
      res.innerHTML = list.length ? list.map(p => `<button class="li" data-act="profile" data-pid="${esc(p.id)}"><span class="th">${thumbOf(p.id)}</span><span class="t"><span class="a">${esc(p.name)}, ${p.age}</span><span class="b">${esc([p.city, ...p.interests].filter(Boolean).join(', '))}</span></span>${avNow(p) ? '<span class="av"><i></i></span>' : ''}</button>`).join('') : '<p class="mut pad">No one matches that.</p>';
    };
    q.addEventListener('input', run); run(); setTimeout(() => q.focus(), 60);
  }
  function openMore() {
    openSheet(() => {
      const r = S.prefs.role === 'collected';
      const it = (act, v, icon, a, b) => `<button class="li" data-act="${act}" data-v="${v}">${ic(icon)}<span class="t"><span class="a">${a}</span>${b ? `<span class="b">${b}</span>` : ''}</span></button>`;
      const payMethod = it('go', 'wallet', 'card', 'Payment method', S.savedCard ? esc(cardName(S.savedCard)) : 'Add a card');
      return `<div class="grab"></div><h3>Options</h3><div class="menu">${r ? it('go', 'setup', 'user', hasProfile() ? 'Edit profile' : 'Set up profile') + it('go', 'requests', 'mark', 'Custom requests') + it('go', 'earnings', 'bank', 'Earnings') + it('plan', '', 'spark', 'Premium account', planOn() ? esc(subLine(subOf('plan'))) : 'Unlocks Available') + (card() ? payMethod : it('go', 'wallet', 'wallet', 'Wallet')) : card() ? payMethod : it('go', 'wallet', 'wallet', 'Wallet', S.subs.some(x => x.kind === 'premium' && subActive(x)) ? 'Balance and subscriptions' : '')}${it('role', r ? 'collector' : 'collected', 'swap', r ? 'Switch to Client' : 'Switch to Provider', r ? 'Browse, pin and unlock people' : hasProfile() ? 'Your profile, posts and earnings' : 'Set up a profile and start earning')}${S.me && S.me.isAdmin ? it('go', 'admin', 'shield', 'Reports', 'Review reported profiles') : ''}${it('account', '', 'key', 'Account', S.me ? esc(S.me.email || '') : '')}${it('welcome', '', 'home', 'Show the welcome screen')}</div>`;
    });
  }
  function chooseRole(v) {
    if (v !== 'collector' && v !== 'collected') return;
    if (!S.uid) { go('auth', {role: v}); return; }
    setPrefs({role: v}); hist.length = 0;
    if (v === 'collected') show(hasProfile() ? 'cme' : 'setup'); else show('feed', {tab: 'explore'});
  }

  // ---- safety & account sheets --------------------------------------------------------------------------
  function openPerson(uid) {
    if (!uid || uid === S.uid) return;
    const name = esc(nameOf(uid));
    openSheet(() => `<div class="grab"></div><h3>${name}</h3><div class="menu"><button class="li" data-act="report" data-uid="${esc(uid)}">${ic('flag')}<span class="t"><span class="a">Report ${name}</span><span class="b">Tell us about a problem with this profile</span></span></button><button class="li" data-act="block" data-uid="${esc(uid)}">${ic('ban')}<span class="t"><span class="a">Block ${name}</span><span class="b">You won’t see each other or be able to message</span></span></button></div><button class="btn gh wide" data-act="close">Cancel</button>`);
  }
  function openReport(uid) {
    const name = esc(nameOf(uid));
    openSheet(() => `<div class="grab"></div><h3>Report ${name}</h3><form id="rf" class="col" novalidate><div class="rad" role="radiogroup" aria-label="Reason">${Object.entries(REASONS).map(([v, l], i) => `<label><input type="radio" name="reason" value="${v}"${i === 0 ? ' checked' : ''}>${l}</label>`).join('')}</div><label class="fld" for="rdet">Details, optional<textarea id="rdet" rows="3" maxlength="500" placeholder="What happened?"></textarea></label><p class="err" id="rerr" role="alert"></p><button class="btn pri wide" type="submit" id="rsend">Send report</button></form><button class="btn gh wide" data-act="close">Cancel</button>`, false, el => {
      const f = el.querySelector('#rf');
      f.addEventListener('submit', async e => {
        e.preventDefault();
        const btn = el.querySelector('#rsend'), reason = (f.querySelector('input[name=reason]:checked') || {}).value;
        btn.disabled = true;
        try { await api('POST', 'reports', {uid, reason, details: el.querySelector('#rdet').value}); closeSheet(); toast('Thanks. We’ll review this report.'); }
        catch (err) { if (err.status === 401) return signedOut(err.message); el.querySelector('#rerr').textContent = err.message; btn.disabled = false; }
      });
    });
  }
  function openBlock(uid) {
    const name = esc(nameOf(uid));
    openSheet(() => `<div class="grab"></div><h3>Block ${name}?</h3><p class="mut">You won’t see each other in the feed, on the map or in messages, and neither of you can message the other. You can unblock from Me, Options, Account.</p><button class="btn pri wide" data-act="doblock" data-uid="${esc(uid)}">Block</button><button class="btn gh wide" data-act="close">Cancel</button>`);
  }
  async function doBlock(uid) {
    const name = nameOf(uid);
    const r = await mutate('blocks', {uid, on: true});
    if (!r) return;
    closeSheet(); toast(`Blocked ${name}`);
    if (cur && (cur.params.pid === uid)) goTab('home');
  }
  function openAccount() {
    openSheet(() => {
      const it = (act, icon, a, b) => `<button class="li" data-act="${act}">${ic(icon)}<span class="t"><span class="a">${a}</span>${b ? `<span class="b">${b}</span>` : ''}</span></button>`;
      const bl = [...S.blocked];
      return `<div class="grab"></div><h3>Account</h3><p class="sm mut" style="margin-top:-8px">${esc(S.me ? S.me.name : '')}${S.me && S.me.email ? ' · ' + esc(S.me.email) : ''}</p><div class="menu">${it('signout', 'out', 'Sign out')}${it('delopen', 'trash', 'Delete account', 'Removes your profile, posts and messages')}</div>${bl.length ? `<span class="lab">Blocked</span><div class="menu">${bl.map(id => `<div class="li"><span class="th t40"><span class="ini">${initials(nameOf(id))}</span></span><span class="t"><span class="a">${esc(nameOf(id))}</span></span><button class="sc" data-act="unblock" data-uid="${esc(id)}">Unblock</button></div>`).join('')}</div>` : ''}<p class="fine"><a href="/terms" target="_blank" rel="noopener">Terms</a> · <a href="/privacy" target="_blank" rel="noopener">Privacy</a></p>`;
    }, true);
  }
  function openDelete() {
    openSheet(() => `<div class="grab"></div><h3>Delete your account?</h3><p class="mut">This permanently removes your profile, photos, videos, messages and pins. It can’t be undone.</p><form id="df" class="col" novalidate><label class="fld" for="dconf">Type DELETE to confirm<input id="dconf" autocomplete="off" autocapitalize="characters" spellcheck="false"></label><p class="err" id="derr2" role="alert"></p><button class="btn wide" style="background:var(--hi);color:#fff" type="submit" id="dgo">Delete account</button></form><button class="btn gh wide" data-act="close">Cancel</button>`, false, el => {
      el.querySelector('#df').addEventListener('submit', async e => {
        e.preventDefault();
        const btn = el.querySelector('#dgo'), v = el.querySelector('#dconf').value.trim();
        if (v !== 'DELETE') { el.querySelector('#derr2').textContent = 'Type DELETE in capitals to confirm.'; return; }
        btn.disabled = true;
        try { await api('POST', 'account/delete', {confirm: 'DELETE'}); closeSheet(); signedOut('Your account was deleted.'); }
        catch (err) { el.querySelector('#derr2').textContent = err.message; btn.disabled = false; }
      });
    });
  }
  async function signOut() {
    try { await api('POST', 'auth/logout', {}); } catch (e) {}
    signedOut('Signed out');
  }

  // ---- views ------------------------------------------------------------------------------------------------
  V.welcome = el => {
    el.innerHTML = `<div class="wel"><div class="wp">
<h1 class="brand">Welcome</h1><p class="lede">Full-screen profiles, one person at a time. Choose who you want to meet.</p>
<button class="choice a" data-act="role" data-v="collected">${ic('image', 26)}<span class="ct"><b>Provider</b><small>Post media, earn, and have fun.</small></span>${ic('chev', 20)}</button>
<button class="choice b" data-act="role" data-v="collector">${ic('dollar', 26)}<span class="ct"><b>Client</b><small>Browse people and unlock what you love.</small></span>${ic('chev', 20)}</button>
${S.uid ? '<p class="fine">You can switch sides any time.</p>' : `<p class="fine ctr">Already have an account? <button class="lk2" data-act="signin">Sign in</button></p>`}
<p class="fine ctr legal"><a href="/terms" target="_blank" rel="noopener">Terms</a> · <a href="/privacy" target="_blank" rel="noopener">Privacy</a> · 18+ only</p></div></div>`;
    return {};
  };

  V.auth = (el, prm) => {
    const st = {step: 'email', email: '', code: '', busy: false, sentAt: 0};
    const LEGAL = 'I’m 18 or older and I agree to the <a href="/terms" target="_blank" rel="noopener">Terms</a> and <a href="/privacy" target="_blank" rel="noopener">Privacy Policy</a>.';
    const render = () => {
      const title = st.step === 'name' ? 'Create your account' : 'Sign in';
      const body = st.step === 'email'
        ? `<p class="sm mut">innuendo.cc is for approved members with a verified identity. Enter the email from your membership application and we’ll send you a 6-digit code.</p><label class="fld" for="a-email">Email<input id="a-email" type="email" autocomplete="email" inputmode="email" autocapitalize="off" spellcheck="false" maxlength="254" value="${esc(st.email)}"></label>`
        : st.step === 'code'
          ? `<p class="sm mut">If <b style="color:var(--ink)">${esc(st.email)}</b> belongs to an approved member with a verified identity, we’ve sent it a code. It expires in 10 minutes.</p><label class="fld" for="a-code">6-digit code<input id="a-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]*" placeholder="123456" value="${esc(st.code)}"></label><div class="wrap"><button type="button" class="lk2" data-s="resend">Send a new code</button><button type="button" class="lk2" data-s="change">Use a different email</button></div>`
          : `<p class="sm mut">${prm.role === 'collected' ? 'Last step. Next, you’ll set up your profile.' : 'Last step. Pinning people is always free.'}</p><label class="fld" for="a-name">Your name<input id="a-name" maxlength="40" autocomplete="name"></label><label class="chk" for="a-adult"><input type="checkbox" id="a-adult"><span>${LEGAL}</span></label>`;
      const label = st.step === 'email' ? 'Send code' : st.step === 'code' ? 'Continue' : 'Create account';
      el.innerHTML = `<div class="hd bk"><button class="ib" data-act="back" aria-label="Back">${ic('back')}</button><h1>${title}</h1></div>
<form class="scr form" id="af" novalidate><section>${body}</section><p class="err" id="aerr" role="alert"></p></form>
<div class="foot"><button class="btn pri wide" type="submit" form="af" id="asub">${label}</button></div>`;
      const f = el.querySelector(st.step === 'email' ? '#a-email' : st.step === 'code' ? '#a-code' : '#a-name');
      setTimeout(() => { if (f && f.isConnected) f.focus(); }, 60);
    };
    const $ = s => el.querySelector(s);
    const setErr = m => { const e = $('#aerr'); if (e) e.textContent = m || ''; };
    const busy = (on, text) => { st.busy = on; const b = $('#asub'); if (b) { b.disabled = on; if (text) b.textContent = text; } };
    const sendCode = async () => {
      busy(true, 'Sending…');
      try { await api('POST', 'auth/request-code', {email: st.email}); st.busy = false; st.step = 'code'; st.code = ''; st.sentAt = now(); render(); toast('Check your email.'); }
      catch (x) { busy(false, st.step === 'email' ? 'Send code' : 'Continue'); setErr(x.message); }
    };
    const verify = async extra => {
      busy(true, extra ? 'Creating account…' : 'Checking…');
      try {
        const r = await api('POST', 'auth/verify', {email: st.email, code: st.code, role: prm.role || null, ...(extra || {})});
        if (r.signupRequired) { st.busy = false; st.step = 'name'; render(); return; }
        applyState(r.state, true);
        enterApp(extra ? prm.role : null);
      } catch (x) {
        if (x.code === 'code_expired' || x.code === 'too_many_attempts') { st.busy = false; st.step = 'code'; st.code = ''; render(); }
        busy(false, extra ? 'Create account' : 'Continue'); setErr(x.message);
      }
    };
    el.addEventListener('click', e => {
      const t = e.target.closest('[data-s]');
      if (!t || st.busy) return;
      if (t.dataset.s === 'change') { st.step = 'email'; render(); }
      else if (t.dataset.s === 'resend') { if (now() - st.sentAt < 30000) { setErr('Wait 30 seconds before asking for another code.'); return; } sendCode(); }
    });
    el.addEventListener('submit', e => {
      e.preventDefault();
      if (st.busy) return;
      setErr('');
      if (st.step === 'email') {
        st.email = $('#a-email').value.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(st.email)) return setErr('Enter a valid email address.');
        sendCode();
      } else if (st.step === 'code') {
        st.code = $('#a-code').value.replace(/\D/g, '');
        if (st.code.length !== 6) return setErr('Enter the 6-digit code from the email.');
        verify();
      } else {
        const name = $('#a-name').value.trim();
        if (!name) return setErr('Add your name.');
        if (!$('#a-adult').checked) return setErr('Confirm you’re 18 or older and agree to the Terms.');
        verify({name, adult: true, terms: true});
      }
    });
    el.addEventListener('input', e => {
      if (e.target.id === 'a-code' && e.target.value.replace(/\D/g, '').length === 6 && !st.busy) { st.code = e.target.value.replace(/\D/g, ''); verify(); }
    });
    render();
    return {};
  };

  V.feed = (el, prm) => {
    const tab = prm.tab === 'available' ? 'available' : 'explore';
    S.feedTab = tab;
    el.innerHTML = `<div class="fw"><div class="feed"></div><div class="topb"><button class="ib" data-act="filters" aria-label="Filters"></button><div class="ftabs" role="tablist" aria-label="Feed">${ftabs(tab)}</div><button class="ib" data-act="search" aria-label="Search">${ic('search')}</button></div><button class="ib mute" data-act="mute" aria-label="Turn sound on" hidden></button></div>${navHtml('home')}`;
    const feed = el.querySelector('.feed'), muteB = el.querySelector('.mute'), fb = el.querySelector('[data-act=filters]');
    let sig = null, curPid = prm.at || null;
    const slideOf = pid => pid ? feed.querySelector(`.slide[data-pid="${CSS.escape(pid)}"]`) : null;
    const play = () => {
      const cs = slideOf(curPid);
      for (const v of feed.querySelectorAll('video')) { v.muted = S.muted; if (cs && v.closest('.slide') === cs) v.play().catch(() => {}); else v.pause(); }
      muteB.hidden = !(cs && cs.querySelector('.md video'));
      muteB.innerHTML = ic(S.muted ? 'mute' : 'sound', 20);
      muteB.setAttribute('aria-label', S.muted ? 'Turn sound on' : 'Turn sound off');
      const p = curPid && S.profiles.get(curPid);
      if (p) warmAround(pub(p), focusOf(p.id));
    };
    const io = new IntersectionObserver(es => { for (const e of es) if (e.isIntersecting) { curPid = prm.at = e.target.dataset.pid; play(); } }, {root: feed, threshold: .6});
    // Keep each slide on its focused item when the focus moves elsewhere (stepping the viewer from a profile).
    const focus = () => {
      let moved = false;
      for (const s of feed.querySelectorAll('.slide')) {
        const p = S.profiles.get(s.dataset.pid), i = p ? focusOf(p.id) : 0;
        if (p && +s.dataset.i !== i) { showItem(s, pub(p), i); moved = true; }
      }
      if (moved) play();
    };
    const update = () => {
      fb.innerHTML = ic('filter') + (filtering() ? '<span class="fdot"></span>' : '');
      const list = feedList(tab), ns = list.map(p => p.id + ':' + p.updatedAt + ':' + p.media.length + ':' + pub(p).map(m => m.id || m.seed).join(',')).join('|');
      if (ns !== sig) {
        sig = ns;
        const keep = curPid;
        io.disconnect();
        feed.innerHTML = list.length ? list.map(slideHtml).join('') : emptyFeed(tab);
        for (const s of feed.querySelectorAll('.slide')) io.observe(s);
        const s = slideOf(keep);
        feed.scrollTop = s ? s.offsetTop : 0;
        if (!s) curPid = list.length ? list[0].id : null;
        play();
      } else {
        for (const p of list) {
          const s = slideOf(p.id);
          if (!s) continue;
          s.querySelector('.cb').innerHTML = collectPill(p);
          s.querySelector('.avs').innerHTML = avNow(p) ? AVAIL : '';
          s.querySelector('.wh').textContent = where(p);
        }
        focus();
      }
    };
    update();
    return {update, play, focus, nav: 'home', unmount() { io.disconnect(); for (const v of feed.querySelectorAll('video')) v.pause(); }};
  };

  V.collection = el => {
    let sort = 'recent';
    const render = () => {
      const items = myItems(), at = {};
      for (const x of items) at[x.pid] = x.at;
      const list = items.map(x => S.profiles.get(x.pid)).filter(Boolean).sort((a, b) => sort === 'az' ? a.name.localeCompare(b.name) : at[b.id] - at[a.id]);
      paint(el, `<div class="ctb"><span style="width:44px"></span><div class="ftabs" role="tablist" aria-label="Feed">${ftabs('collected')}</div><button class="ib" data-act="search" aria-label="Search">${ic('search')}</button></div>
<div class="scr">${list.length ? `<div class="hd2"><span class="sm mut">${list.length} pinned</span><button class="sc" data-act="set" data-v="sort">${sort === 'az' ? 'A to Z' : 'Recently pinned'}</button></div><div class="g2">${list.map(p => `<button class="pc" data-act="profile" data-pid="${esc(p.id)}"><span class="im">${mediaHtml(pub(p)[0])}${avNow(p) ? '<span class="badge"><i></i>Available</span>' : ''}</span><b>${esc(p.name)}, ${p.age}</b><span class="sm mut">${esc(where(p))}${subActive(subOf('premium', p.id)) ? ', subscribed' : ''}</span></button>`).join('')}</div>` : '<div class="msg" style="min-height:80%"><h2>No one pinned yet</h2><p>Pinning is free. People you pin land here, and you get an alert when they’re available.</p><button class="btn pri" data-act="ftab" data-v="explore">Browse Explore</button></div>'}</div>${navHtml('home')}`);
    };
    render();
    return {update: render, nav: 'home', set: () => { sort = sort === 'az' ? 'recent' : 'az'; render(); }};
  };

  function reqCard(p, x) {
    const dv = delivTo(p.id, x.id);
    return `<div class="rq"><div class="top"><span class="th ico">${ic(x.mt === 'video' ? 'play' : 'image', 18)}</span><span class="t"><span class="a">Custom ${x.mt === 'video' ? 'video' : 'photo'}</span><span class="b">${fmtDT(x.at)}, ${usd(usdOf(x))}</span></span><span class="${dv ? 'st-ok' : 'st-w'} sm">${dv ? 'Delivered' : 'Waiting'}</span></div><p class="note">${esc(x.note)}</p>${dv ? `${dv.note ? `<p class="sm mut">${esc(p.name)}: ${esc(dv.note)}</p>` : ''}<div class="g3">${dv.media.map((m, i) => tileHtml(p.id, 'custom:' + x.id, m, i)).join('')}</div>` : ''}</div>`;
  }
  V.profile = (el, prm) => {
    // Over the feed, the cover is see-through: the feed's media shows behind it, unmoved, without the position bars.
    const pid = prm.pid, over = !!prm.over;
    const tabOf = t => t === 'Public' ? 'Posts' : ['Posts', 'Premium', 'Custom'].includes(t) ? t : 'Posts';
    let tab = tabOf(prm.tab), sig = '';
    const render = force => {
      const p = S.profiles.get(pid);
      if (!p) { sig = ''; return paint(el, `<div class="hd bk"><button class="ib" data-act="back" aria-label="Back">${ic('back')}</button></div><div class="msg"><h2>Profile not found</h2><p>It may have been removed.</p></div>`); }
      const own = pid === S.uid, col = isCol(pid), L = pub(p), ci = focusOf(pid), PP = pubPosts(p), R = premPosts(p), open = premiumOpen(pid), psub = own ? null : subOf('premium', pid), mOpen = own || canMessage(pid);
      const reqs = own ? [] : myBuys().filter(x => x.kind === 'custom' && x.pid === pid).sort((a, b) => b.at - a.at);
      const ns = [p.updatedAt, col, ci, avNow(p), tab, open, subLine(psub), p.premiumPrice, mOpen, p.places.map(l => l.id).join('.'), p.media.map(m => (m.id || m.seed) + (m.url || '')).join(','), postsSig(p), p.postCount, p.premiumCount, reqs.map(x => x.id + (delivTo(pid, x.id) ? 'd' : '')).join('.')].join();
      if (ns === sig && !force) return;
      sig = ns;
      let content;
      const latest = (total, shown) => total > shown ? `<p class="fine pad16">Showing the latest ${shown} posts.</p>` : '';
      if (tab === 'Posts') content = PP.length ? `<div class="tline">${PP.map(x => postHtml(p, x, own)).join('')}</div>${latest(p.postCount, PP.length)}` : `<p class="mut pad">${own ? 'You haven’t posted yet. Posts show here, below your details.' : 'No posts yet.'}</p>`;
      else if (tab === 'Premium') {
        const n = p.premiumCount;
        if (!n) content = `<p class="mut pad">${own ? 'You haven’t posted anything to premium yet. Choose Premium when you post.' : 'No premium posts yet.'}</p>`;
        else if (open) content = (psub ? `<button class="rowb" data-act="subman" data-pid="${esc(pid)}" style="margin:0 16px 12px">${ic('check')}<span>Subscribed</span><span class="sm mut" style="flex:none">${esc(subLine(psub))}</span>${ic('chev', 18)}</button>` : '') + `<div class="tline">${R.map(x => postHtml(p, x, own)).join('')}</div>${latest(n, R.length)}`;
        else content = `<div class="pw"><div class="pwh">${ic('lock', 20)}<b>${n} premium ${n === 1 ? 'post' : 'posts'}</b></div><p class="mut">Subscribe to see everything ${esc(p.name)} posts as premium. Monthly, cancel anytime.</p><button class="btn pri wide" data-act="buy" data-pid="${esc(pid)}" data-k="premium">Subscribe · ${usdC(p.premiumPrice)}/month</button></div><div class="tline">${R.map(x => postHtml(p, x, false)).join('')}</div>`;
      } else if (own) {
        content = `<div class="pw">${p.customOn ? `<b>Custom requests are on</b><p class="mut">Clients can request a photo or video made for them for ${usdC(p.customPrice)}${inBtc()}. Requests arrive in Me.</p><button class="btn sec wide" data-act="go" data-v="requests">See requests</button>` : '<b>Custom requests are off</b><p class="mut">Turn them on in Edit profile to take paid requests.</p><button class="btn sec wide" data-act="go" data-v="setup">Edit profile</button>'}</div>`;
      } else {
        content = (p.customOn ? `<div class="pw"><div class="pwh">${ic('spark', 20)}<b>Request a custom</b></div><p class="mut">A photo or video ${esc(p.name)} makes just for you. Only you can see it.</p><div class="price"><span class="big">${usdC(p.customPrice)}</span><span class="mut">per request${inBtc()}</span></div><button class="btn pri wide" data-act="custom" data-pid="${esc(pid)}">Request custom</button></div>` : `<p class="mut pad">${esc(p.name)} isn’t taking custom requests right now.</p>`)
          + (reqs.length ? `<div class="sec-t">Your requests</div>${reqs.map(x => reqCard(p, x)).join('')}` : '');
      }
      paint(el, `<div class="scr"><div class="cov${over ? ' see' : ''}" data-pid="${esc(pid)}">${over ? '' : mediaHtml(L[ci], {play: true})}${!over && L.length > 1 ? `<div class="segs">${L.map((_, j) => `<i class="${j === ci ? 'on' : ''}"></i>`).join('')}</div>` : ''}${L.length ? `<button class="covb" data-act="view" data-pid="${esc(pid)}" data-sc="public" data-i="${ci}" aria-label="Open ${esc(p.name)}’s photos and videos, ${ci + 1} of ${L.length}"></button>` : ''}<button class="ib fl" style="left:10px" data-act="back" aria-label="Back">${ic('back')}</button>${p.sample ? '<span class="tag" style="top:calc(22px + var(--sat));left:64px">Sample profile</span>' : ''}${own ? '' : `<button class="ib fl" style="right:10px" data-act="person" data-uid="${esc(pid)}" aria-label="More options">${ic('more')}</button>`}</div><div class="psh">
<div class="pb"><div class="pav">${thumbOf(p.id)}</div>
<div><h1 class="pn">${esc(p.name)}, ${p.age}</h1><div class="meta mut" style="margin-top:6px">${ic('pin', 15)}<span>${esc(p.city)}</span>${avNow(p) ? AVAIL : ''}</div>${avNow(p) && p.places.length ? `<p class="sm mut" style="margin-top:6px">Available in ${esc(listJoin([p.city, ...p.places.map(l => l.name)]))}</p>` : ''}</div>
<div class="kv"><div><b>${p.postCount + p.premiumCount}</b><span>Posts</span></div></div>
${p.bio ? `<p class="txt">${esc(p.bio)}</p>` : ''}${p.interests.length ? `<div class="chips">${p.interests.map(x => `<span class="chip">${esc(x)}</span>`).join('')}</div>` : ''}
${own ? `<p class="note">This is how clients see your profile.${p.hidden ? ' It’s hidden from others while a report is reviewed.' : ''}</p>` : `<div class="row2">${col ? `<button class="btn go" data-act="ctoggle" data-pid="${esc(pid)}" aria-pressed="true">${ic('tack', 18, 2.4)}Pinned</button>` : `<button class="btn pri" data-act="ctoggle" data-pid="${esc(pid)}" aria-pressed="false">${ic('tack', 18, 2.4)}Pin</button>`}<button class="btn sec" data-act="chat" data-pid="${esc(pid)}">${mOpen ? 'Message' : `${ic('lock', 16)}Message · ${usdC(p.msgPrice)}`}</button></div>`}</div>
<div class="ptabs" role="tablist">${['Posts', 'Premium', 'Custom'].map(t => `<button role="tab" aria-selected="${t === tab}" class="${t === tab ? 'on' : ''}" data-act="set" data-v="${t}">${t === 'Premium' && !open && p.premiumCount ? ic('lock', 14, 2.4) + ' ' : ''}${t}</button>`).join('')}</div>
${content}<div style="height:16px"></div></div></div>`);
      if (!over) adoptIn(el.querySelector('.cov'));
      warmAround(L, ci);
    };
    render(true);
    return {update: () => render(false), set: v => { tab = tabOf(v); render(true); }};
  };

  V.map = el => {
    let only = true;
    const render = () => {
      const all = [...S.profiles.values()].filter(p => p.id !== S.uid && pub(p).length), list = only ? all.filter(avNow) : all, n = list.length;
      // Someone who's available shows at their city and at each of their other places.
      const pins = list.flatMap(p => [{p, name: p.city, pos: p.pos}, ...(avNow(p) ? p.places.map(l => ({p, name: l.name, pos: l.pos})) : [])]);
      paint(el, `<div class="map">${MAPBG}${pins.map(({p, name, pos}) => `<button class="pin${avNow(p) ? ' on' : ''}" style="left:${(pos.x * 100).toFixed(1)}%;top:${(pos.y * 100).toFixed(1)}%" data-act="profile" data-pid="${esc(p.id)}" aria-label="${esc(p.name)}, ${esc(name)}">${thumbOf(p.id)}</button>`).join('')}<span class="you" role="img" aria-label="You"></span>
<div class="mtop"><h1>Nearby</h1><button class="sc${only ? ' on' : ''}" data-act="set" data-v="only" aria-pressed="${only}">Available only</button></div>
<div class="msh"><div class="grab"></div><div class="mrow"><h2>${n} ${n === 1 ? 'person' : 'people'}${only ? ' available' : ''}</h2>${n ? `<button class="btn gh" data-act="ftab" data-v="${only ? 'available' : 'explore'}">View as feed</button>` : ''}</div>
<div class="hs">${n ? list.map(p => `<button class="mc" data-act="profile" data-pid="${esc(p.id)}"><span class="im">${mediaHtml(pub(p)[0])}</span><b>${esc(p.name)}, ${p.age}</b><span class="c">${esc(where(p))}</span></button>`).join('') : `<p class="sm mut">${only ? 'No one is available right now.' : 'No profiles yet.'}</p>`}</div>
<p class="fine pad16">Pin positions are illustrative, not real locations. People who are available show at each of their places.</p></div></div>${navHtml('map')}`);
    };
    render();
    return {update: render, nav: 'map', set: () => { only = !only; render(); }};
  };

  function alertRow(a, n) {
    const cls = 'li' + (n ? ' new' : '');
    if (a.k === 'collect') return `<div class="${cls}"><span class="th">${thumbOf(a.who)}</span><span class="t"><span class="a2"><b>${esc(nameOf(a.who))}</b> pinned you</span><span class="b">${ago(a.at)}</span></span><button class="sc" data-act="chat" data-pid="${esc(a.who)}">Message</button></div>`;
    if (a.k === 'sale') {
      const x = a.x, todo = x.kind === 'custom' && !myDelivered(x.id) && !!x.buyer;
      return `<div class="${cls}"><span class="th">${thumbOf(a.who)}</span><span class="t"><span class="a2"><b>${esc(nameOf(a.who))}</b> ${saleText(x)}</span><span class="b">${ago(a.at)}, you earned ${usd(netUsd(x))}</span></span>${todo ? `<button class="sc on" data-act="deliver" data-id="${esc(x.id)}">Deliver</button>` : x.buyer ? `<button class="sc" data-act="chat" data-pid="${esc(a.who)}">Message</button>` : ''}</div>`;
    }
    if (a.k === 'deliv') return `<button class="${cls}" data-act="profile" data-pid="${esc(a.pid)}" data-tab="Custom"><span class="th">${thumbOf(a.pid)}</span><span class="t"><span class="a2"><b>${esc(nameOf(a.pid))}</b> delivered your custom ${a.b.mt === 'video' ? 'video' : 'photo'}</span><span class="b">${ago(a.at)}</span></span>${ic('chev', 18)}</button>`;
    if (a.k === 'avail') return `<button class="${cls}" data-act="profile" data-pid="${esc(a.pid)}"><span class="thw"><span class="th">${thumbOf(a.pid)}</span><span class="dot"></span></span><span class="t"><span class="a2"><b>${esc(nameOf(a.pid))}</b> is available now</span><span class="b">${ago(a.at)}</span></span></button>`;
    const x = a.post, m = x.media[0], isPrem = x.tier === 'premium';
    return `<button class="${cls}" data-act="profile" data-pid="${esc(a.pid)}" data-tab="${isPrem ? 'Premium' : 'Posts'}"><span class="th">${thumbOf(a.pid)}</span><span class="t"><span class="a2"><b>${esc(nameOf(a.pid))}</b> posted${isPrem ? ' to premium' : ''}${x.text ? ': ' + esc(snip(x.text, 70)) : ''}</span><span class="b">${ago(a.at)}</span></span>${m ? `<span class="th sq">${mediaHtml(m)}</span>` : ''}</button>`;
  }
  V.alerts = el => {
    const seen = S.prefs.seenAlertsAt || 0, kinds = {Pins: ['collect'], Sales: ['sale'], Available: ['avail'], Activity: ['post', 'deliv']};
    let f = 'All';
    const all0 = alerts();
    if (all0.some(a => a.at > seen)) setPrefs({seenAlertsAt: Math.max(now(), ...all0.map(a => a.at))});
    const render = () => {
      const list = alerts().filter(a => f === 'All' || kinds[f].includes(a.k));
      paint(el, `<div class="hd"><h1>Alerts</h1></div><div class="segc">${['All', 'Pins', 'Sales', 'Available', 'Activity'].map(x => `<button class="sc${x === f ? ' on' : ''}" data-act="set" data-v="${x}">${x}</button>`).join('')}</div>
<div class="scr" style="margin-top:10px">${list.length ? list.map(a => alertRow(a, a.at > seen)).join('') : `<p class="mut pad">${S.prefs.role === 'collected' && !hasProfile() ? 'Set up your profile to get alerts when people pin you or buy from you.' : 'Nothing here yet. Pins, sales, new posts, deliveries and who’s available show up here.'}</p>`}</div>${navHtml('alerts')}`);
    };
    render();
    return {update: render, nav: 'alerts', set: v => { f = v; render(); }};
  };

  V.inbox = el => {
    el.innerHTML = `<div class="hd"><h1>Inbox</h1></div><div class="pad16"><label class="srch" for="iq">${ic('search', 18)}<input id="iq" type="search" placeholder="Search messages" autocomplete="off"></label></div><div class="scr" style="margin-top:4px"></div>${navHtml('inbox')}`;
    const q = el.querySelector('#iq'), box = el.querySelector('.scr');
    const render = () => {
      const s = q.value.trim().toLowerCase();
      const av = myItems().map(x => S.profiles.get(x.pid)).filter(p => p && avNow(p));
      const th = threadIds().map(id => ({id, msgs: thread(id)})).filter(x => x.msgs.length).map(x => ({...x, last: x.msgs[x.msgs.length - 1], un: unreadOf(x.id)})).sort((a, b) => b.last.t - a.last.t).filter(x => !s || nameOf(x.id).toLowerCase().includes(s));
      const st = box.scrollTop;
      box.innerHTML = `${av.length && !s ? `<div class="sec-t">Available now</div><div class="hs">${av.map(p => `<button class="avb" data-act="chat" data-pid="${esc(p.id)}"><span class="thw"><span class="th t62">${thumbOf(p.id)}</span><span class="dot"></span></span><span class="nm2">${esc(p.name)}</span></button>`).join('')}</div>` : ''}
<div class="sec-t">Messages</div>${th.length ? th.map(x => { const p = S.profiles.get(x.id); return `<button class="li" data-act="chat" data-pid="${esc(x.id)}"><span class="thw"><span class="th t52">${thumbOf(x.id)}</span>${avNow(p) ? '<span class="dot"></span>' : ''}</span><span class="t"><span class="a">${esc(nameOf(x.id))}</span><span class="b${x.un ? ' un' : ''}">${x.last.me ? 'You: ' : ''}${esc(x.last.m)}</span></span><span class="amt"><small>${ago(x.last.t)}</small>${x.un ? `<span class="cnt">${x.un}</span>` : ''}</span></button>`; }).join('') : `<p class="mut pad">${s ? 'No conversations match that.' : S.prefs.role === 'collected' ? 'Clients who message you show up here.' : 'Message someone from their profile to start a conversation.'}</p>`}`;
      box.scrollTop = st;
    };
    q.addEventListener('input', render);
    render();
    return {update: render, nav: 'inbox'};
  };

  V.chat = (el, prm) => {
    const pid = prm.pid;
    el.innerHTML = `<div class="hd bk"><button class="ib" data-act="back" aria-label="Back">${ic('back')}</button><button class="who2" data-act="${S.profiles.has(pid) ? 'profile' : 'noop'}" data-pid="${esc(pid)}"><span class="th t40">${thumbOf(pid)}</span><span class="t"><span class="a"></span><span class="b"></span></span></button><button class="ib" data-act="person" data-uid="${esc(pid)}" aria-label="More options">${ic('more')}</button></div><div class="msgs" aria-live="polite"></div><div class="cf"></div>`;
    const ms = el.querySelector('.msgs'), cf = el.querySelector('.cf'), nm = el.querySelector('.who2 .a'), st = el.querySelector('.who2 .b');
    let last = null, mode = null;
    const render = () => {
      const p = S.profiles.get(pid);
      nm.textContent = p ? `${p.name}, ${p.age}` : nameOf(pid);
      st.textContent = p ? (avNow(p) ? 'Available now' : p.city) : collectedMe(pid) ? 'Pinned you' : 'Client';
      st.className = 'b' + (avNow(p) ? ' go' : '');
      const msgs = thread(pid), sm = msgs.length + ':' + (msgs.length ? msgs[msgs.length - 1].t + ':' + msgs[msgs.length - 1].id : 0);
      const allow = canMessage(pid);
      if (sm !== last) {
        const near = last === null || ms.scrollHeight - ms.scrollTop - ms.clientHeight < 90;
        last = sm;
        let day = '';
        ms.innerHTML = (p && p.sample ? '<p class="day">This is a sample profile. It won’t reply.</p>' : '') + (msgs.length ? '' : `<p class="day">${allow ? 'Say hi to ' + esc(nameOf(pid)) : 'No messages yet'}</p>`) + msgs.map(m => { const dk = fmtDay(m.t), sep = dk !== day ? `<p class="day">${dk}</p>` : ''; day = dk; return `${sep}<div class="bub ${m.me ? 'me' : 'them'}${m.id < 0 ? ' sending' : ''}" title="${esc(fmtTime(m.t))}">${esc(m.m)}</div>`; }).join('');
        if (near) ms.scrollTop = ms.scrollHeight;
      }
      const md = allow + ':' + (p ? p.msgPrice : '');
      if (md !== mode) {
        mode = md;
        cf.innerHTML = allow ? `<form class="comp"><input id="cin" maxlength="500" placeholder="Message" aria-label="Message" autocomplete="off" enterkeyhint="send"><button class="send" aria-label="Send">${ic('send', 20, 2.4)}</button></form>`
          : `<div class="comp">${p && p.msgPrice > 0 ? `<button class="btn pri wide" data-act="buy" data-pid="${esc(pid)}" data-k="msg">${ic('lock', 16)}Unlock messaging · ${usdC(p.msgPrice)}</button>` : '<p class="sm mut pad">You can reply once they message you.</p>'}</div>`;
        const f = cf.querySelector('form');
        if (f) f.addEventListener('submit', async e => {
          e.preventDefault();
          const i = f.querySelector('input'), v = i.value;
          if (!v.trim()) return;
          i.value = '';
          if (!(await sendMsg(pid, v)) && !i.value) i.value = v;
        });
      }
      const lastIn = msgs.filter(m => !m.me).pop();
      if (lastIn) markRead(pid, lastIn.t);
    };
    render();
    const tick = async () => {
      if (document.hidden || S.pending || !S.uid) return;
      try { const r = await api('GET', 'thread/' + encodeURIComponent(pid)); if (!S.pending) mergeThread(r.oid, r.thread); } catch (e) {}
    };
    const iv = setInterval(tick, 3500);
    return {update: render, unmount() { clearInterval(iv); }};
  };

  V.me = el => {
    let f = 'All';
    const kinds = {Premium: 'premium', Messages: 'msg', Custom: 'custom'};
    const render = () => {
      const buys = myBuys(), cols = myItems();
      const tops = S.wallet.topups.map(t => ({at: +(t && t.at) || 0, amount: +(t && t.amount) || 0, usd: t && t.usd != null ? +t.usd : null}));
      const plans = S.wallet.plans.map(t => ({at: +(t && t.at) || 0, amount: +(t && t.amount) || 0, period: t && t.period === 'week' ? 'week' : 'month', usd: +(t && t.usd) || 0}));
      const all = [...buys.map(b => ({k: 'buy', at: b.at, b})), ...tops.map(t => ({k: 'top', ...t})), ...plans.map(t => ({k: 'plan', ...t}))].sort((a, b) => b.at - a.at);
      const spends = [...buys.filter(b => !b.refunded), ...plans], ms = monthStart(), spentM = spends.filter(x => x.at >= ms).reduce((s, x) => s + usdOf(x), 0), spentAll = spends.reduce((s, x) => s + usdOf(x), 0);
      const first = Math.min(now(), (S.me && S.me.createdAt) || now());
      const shown = all.filter(x => f === 'All' || (f === 'Top-ups' ? x.k === 'top' : f === 'Premium' ? x.k === 'plan' || (x.k === 'buy' && x.b.kind === 'premium') : x.k === 'buy' && x.b.kind === kinds[f]));
      let mon = '', rows = '';
      for (const x of shown) {
        const m = fmtMonth(x.at);
        if (m !== mon) { rows += `<div class="sec-t">${m}</div>`; mon = m; }
        if (x.k === 'buy') {
          const b = x.b, st = b.refunded ? 'Refunded' : b.kind === 'custom' ? (delivTo(b.pid, b.id) ? 'Delivered' : 'Waiting') : 'Completed';
          rows += `<button class="li" data-act="${b.pid && S.profiles.has(b.pid) ? 'profile' : 'noop'}" data-pid="${esc(b.pid || '')}" data-tab="${b.kind === 'custom' ? 'Custom' : b.kind === 'premium' ? 'Premium' : 'Posts'}"><span class="th">${thumbOf(b.pid)}</span><span class="t"><span class="a">${buyText(b)}</span><span class="b">${fmtDT(b.at)}${b.amount ? ' · ' + money(b.amount) : ''}</span></span><span class="amt">−${usd(usdOf(b))}<small>${st}</small></span></button>`;
        } else if (x.k === 'plan') rows += `<button class="li" data-act="plan"><span class="th ico">${ic('spark', 20)}</span><span class="t"><span class="a">Premium account, 1 ${x.period}</span><span class="b">${fmtDT(x.at)}${x.amount ? ' · ' + money(x.amount) : ''}</span></span><span class="amt">−${usd(x.usd)}<small>Completed</small></span></button>`;
        else rows += `<div class="li"><span class="th ico">${ic('plus', 20)}</span><span class="t"><span class="a">Added bitcoin</span><span class="b">${fmtDT(x.at)}${x.usd != null ? ' · ' + money(x.amount) : ''}</span></span><span class="amt pos">+${x.usd != null ? usd(x.usd) : money(x.amount)}<small>Completed</small></span></div>`;
      }
      paint(el, `<div class="hd"><h1>${esc((S.me && S.me.name) || 'You')}</h1><button class="ib" data-act="go" data-v="wallet" aria-label="${card() ? 'Payment method' : 'Wallet'}">${ic(card() ? 'card' : 'wallet')}</button><button class="ib" data-act="more" aria-label="More options">${ic('more')}</button></div>
<div class="scr"><p class="sm mut pad16" style="margin:-4px 0 14px">Client since ${fmtMonth(first)}</p>
<div class="card"><div class="spl"><div><div class="lab">Spent this month</div><div class="big">${usd(spentM)}</div></div><button class="btn gh" data-act="tab" data-v="collection">View pinned</button></div><div class="kv"><div><b>${cols.length}</b><span>Pinned, free</span></div><div><b>${buys.length}</b><span>Purchases</span></div><div><b>${usd(spentAll)}</b><span>All-time spend</span></div></div></div>
<button class="rowb" data-act="go" data-v="wallet">${ic(card() ? 'card' : 'wallet')}${card() ? `<span>Payment method</span><span class="sm mut" style="flex:none">${S.savedCard ? esc(cardName(S.savedCard)) : 'Add a card'}</span>` : `<span>Wallet balance</span><b>${money(S.wallet.balance)}</b>${rate() ? `<span class="sm mut" style="flex:none">${approx(S.wallet.balance)}</span>` : ''}`}${ic('chev', 18)}</button>
<div class="hd2"><h2>Transaction history</h2></div>
<div class="segc">${['All', 'Premium', 'Messages', 'Custom', ...(card() ? [] : ['Top-ups'])].map(x => `<button class="sc${x === f ? ' on' : ''}" data-act="set" data-v="${x}">${x}</button>`).join('')}</div>
${rows || '<p class="mut pad">No transactions yet. Pinning is free; subscriptions, paid messages and custom requests show up here.</p>'}<div style="height:20px"></div></div>${navHtml('me')}`);
    };
    render();
    return {update: render, nav: 'me', set: v => { f = v; render(); }};
  };

  V.wallet = el => {
    let amt = TOPUPS[1]; // dollars of bitcoin, in cents
    const cardBox = () => {
      const c = S.savedCard, exp = c && c.year ? `${cardExpired(c) ? 'Expired' : 'Expires'} ${String(c.month).padStart(2, '0')}/${c.year}` : '';
      return `<div class="card"><div>${c ? `<div class="lab">Saved card</div><div class="big">${esc(cardName(c))}</div>${exp ? `<div class="sm ${cardExpired(c) ? 'err' : 'mut'}">${exp}</div>` : ''}` : '<div class="lab">No card saved</div><div class="sm mut">Save a card to check out faster and keep subscriptions renewing.</div>'}</div><button class="btn pri wide" data-act="cardset"${S.busy ? ' disabled' : ''}>${c ? 'Update payment method' : 'Add payment method'}</button></div>`;
    };
    const render = () => {
      const ms = monthStart(), spent = myBuys().filter(x => x.at >= ms && !x.refunded).reduce((s, x) => s + usdOf(x), 0) + S.wallet.plans.filter(x => x.at >= ms).reduce((s, x) => s + usdOf(x), 0);
      const subs = [...S.subs].sort((a, b) => subActive(b) - subActive(a) || b.end - a.end).slice(0, 30);
      const subRow = x => x.kind === 'plan'
        ? `<button class="li" data-act="plan"><span class="th ico">${ic('spark', 20)}</span><span class="t"><span class="a">Premium account</span><span class="b">${esc(subLine(x))}</span></span><span class="amt">${usd(x.usd)}<small>per ${x.period}</small></span></button>`
        : `<button class="li" data-act="subman" data-pid="${esc(x.pid)}"><span class="th">${thumbOf(x.pid)}</span><span class="t"><span class="a">${esc(nameOf(x.pid))}’s premium</span><span class="b">${esc(subLine(x))}</span></span><span class="amt">${x.usd != null ? usd(x.usd) : money(x.price)}<small>per month</small></span></button>`;
      paint(el, `<div class="hd bk"><button class="ib" data-act="back" aria-label="Back">${ic('back')}</button><h1>${card() ? 'Payment method' : 'Wallet'}</h1></div><div class="scr">
${card() ? cardBox() : `<div class="card"><div><div class="lab">Balance</div><div class="big">${money(S.wallet.balance)}</div>${rate() ? `<div class="sm mut">${approx(S.wallet.balance)} at ${usd(Math.round(rate()))} per BTC</div>` : ''}</div>${rate()
  ? `<div class="amts">${TOPUPS.map(c => `<button class="sc${c === amt ? ' on' : ''}" data-act="set" data-v="${c}">${usdC(c)}</button>`).join('')}</div><button class="btn pri wide" data-act="topusd" data-v="${amt}">Add ${usdC(amt)} of bitcoin</button>`
  : `<p class="sm mut">We can’t get the bitcoin price right now, so dollar top-ups are paused.</p><button class="btn pri wide" data-act="topup" data-v="${TOPUP_BTC}">Add ${money(TOPUP_BTC)}</button>`}</div>
<p class="fine pad16" style="margin-top:10px">Prices are in dollars and paid in bitcoin at the live rate. Demo wallet: no bitcoin is sent and nothing real moves. Balances hold up to ${money(WALLET_CAP)}${rate() ? ` (${approx(WALLET_CAP)})` : ''}.</p>
<div class="sec-t">Payment method</div><div class="rowb">${ic('wallet')}<span>Demo bitcoin wallet</span><span class="sm mut" style="flex:none">Default</span></div>`}
${subs.length ? `<div class="sec-t">Subscriptions</div>${subs.map(subRow).join('')}<p class="fine pad16" style="margin-top:6px">${card() ? 'Subscriptions renew on your saved card. Subscribing with another card saves that one instead. If a payment fails, the subscription ends.' : 'Subscriptions renew from this balance. If it’s short at renewal, the subscription ends.'}</p>` : ''}
<div class="sec-t">This month</div><div class="rowb">${ic('mark')}<span>Spent on subscriptions, unlocks and requests</span><b>${usd(spent)}</b></div>
<button class="rowb" data-act="tab" data-v="me">${ic('chat')}<span>Transaction history</span>${ic('chev', 18)}</button><div style="height:20px"></div></div>${navHtml('me')}`);
    };
    render();
    return {update: render, nav: 'me', set: v => { amt = +v; render(); }};
  };

  // The collected side's Home: a summary of what you earn and who supports you most over a chosen time.
  const RANGES = [['week', 'Week', 'this week'], ['month', 'Month', 'this month'], ['year', 'Year', 'this year'], ['all', 'All time', 'so far']];
  let drange = 'month';
  // The first day of the week where the viewer is (0 = Sunday), Monday where the browser can't say.
  const weekDay = () => { try { const l = new Intl.Locale(navigator.language || 'en-US'), w = l.getWeekInfo ? l.getWeekInfo() : l.weekInfo; if (w && w.firstDay) return w.firstDay % 7; } catch (e) {} return 1; };
  function rangeStart(k) {
    const d = new Date(now()); d.setHours(0, 0, 0, 0);
    if (k === 'week') d.setDate(d.getDate() - (d.getDay() - weekDay() + 7) % 7);
    else if (k === 'month') d.setDate(1);
    else if (k === 'year') d.setMonth(0, 1);
    else return 0;
    return d.getTime();
  }
  // Everyone who bought from you since `from`, most support first. Purchases by deleted accounts count as one.
  function supporters(from) {
    const m = new Map();
    for (const x of sales()) {
      if (x.at < from) continue;
      const k = x.buyer || '', s = m.get(k) || {id: x.buyer || null, usd: 0, n: 0, kinds: new Set(), last: 0};
      s.usd += netUsd(x); s.n++; s.kinds.add(x.kind); s.last = Math.max(s.last, x.at);
      m.set(k, s);
    }
    return [...m.values()].map(s => ({...s, usd: r2(s.usd)})).sort((a, b) => b.usd - a.usd || b.n - a.n || b.last - a.last);
  }
  const KINDS = [['premium', 'premium'], ['msg', 'messaging'], ['custom', 'custom']];
  const kindsText = set => { const t = listJoin(KINDS.filter(([k]) => set.has(k)).map(([, l]) => l)); return t.charAt(0).toUpperCase() + t.slice(1); };
  V.dash = el => {
    let last = '';
    const render = () => {
      const p = S.profiles.get(S.uid), coll = myCollectors(), ss = sales(), ms = monthStart(), earnedM = ss.filter(x => x.at >= ms).reduce((s, x) => s + netUsd(x), 0);
      const [, , when] = RANGES.find(r => r[0] === drange), list = supporters(rangeStart(drange)), total = r2(list.reduce((s, x) => s + x.usd, 0)), top = list.length ? list[0].usd : 0;
      const row = (x, i) => {
        const inner = `<span class="rk">${i + 1}</span><span class="th">${thumbOf(x.id)}</span><span class="t"><span class="a">${esc(nameOf(x.id))}</span><span class="b">${x.n} ${x.n === 1 ? 'purchase' : 'purchases'} · ${kindsText(x.kinds)}</span><span class="bar"><i style="width:${top > 0 ? Math.max(3, Math.round(x.usd / top * 100)) : 0}%"></i></span></span><span class="amt pos">${usd(x.usd)}<small>${total > 0 ? Math.round(x.usd / total * 100) : 0}%</small></span>`;
        return x.id ? `<button class="li sup" data-act="chat" data-pid="${esc(x.id)}">${inner}</button>` : `<div class="li sup">${inner}</div>`;
      };
      const body = !p
        ? `<div class="msg"><h2>Set up your profile</h2><p>Your earnings and top supporters show up here once clients can find you.</p><button class="btn pri" data-act="go" data-v="setup">Set up profile</button></div>`
        : `<div class="scr dsh">${p.hidden ? '<p class="banner">Your profile is hidden from others while our team reviews a report.</p>' : ''}
<button class="card earn" data-act="go" data-v="earnings"><span class="t"><span class="lab">Earned this month</span><span class="big">${usd(earnedM)}</span></span><span class="k"><b>${coll.length}</b><span>${coll.length === 1 ? 'client' : 'clients'}</span></span>${ic('chev', 18)}</button>
<div class="hd2"><h2>Top supporters</h2></div>
<div class="segc" role="group" aria-label="Time period">${RANGES.map(([k, l]) => `<button class="sc${k === drange ? ' on' : ''}" data-act="set" data-v="${k}" aria-pressed="${k === drange}">${l}</button>`).join('')}</div>
${list.length ? `<p class="sm mut sums">${usd(total)} from ${list.length} ${list.length === 1 ? 'supporter' : 'supporters'} ${when}</p><div class="sups">${list.map(row).join('')}</div>`
    : `<p class="mut pad">${ss.length ? `No purchases ${when}.` : 'No one has bought from you yet. Clients who subscribe to premium, pay to message you or request a custom show up here, ranked by what they spend.'}</p>`}
<div style="height:20px"></div></div>`;
      const html = `<div class="hd dash"><button class="ib" data-act="go" data-v="earnings" aria-label="Transaction history">${ic('hist', 24)}</button><h1>Home</h1><button class="ib" data-act="go" data-v="upload" aria-label="New post">${ic('plus', 24, 2.2)}</button></div>${body}${navHtml('home')}`;
      if (html !== last) { last = html; paint(el, html); }
    };
    render();
    const iv = setInterval(render, 60000);
    return {update: render, nav: 'home', set: v => { if (RANGES.some(r => r[0] === v)) { drange = v; render(); } }, unmount() { clearInterval(iv); }};
  };

  V.cme = el => {
    let sig = '';
    const render = force => {
      const p = S.profiles.get(S.uid);
      if (!p) { sig = ''; return paint(el, `<div class="hd"><h1>Me</h1><button class="ib" data-act="more" aria-label="More options">${ic('more')}</button></div><div class="msg"><h2>Set up your profile</h2><p>Add a profile photo, background photos or videos, a few details and how you want to earn, so clients can find you.</p><button class="btn pri" data-act="go" data-v="setup">Set up profile</button></div>${navHtml('me')}`); }
      const L = pub(p), ss = sales(), on = avNow(p), np = p.places.length + 1;
      const pending = ss.filter(x => x.kind === 'custom' && !myDelivered(x.id) && x.buyer && !x.refunded).length;
      const psub = subOf('plan'), pOn = planOn();
      const ns = [p.updatedAt, ss.length, pending, on, p.media.length, p.hidden, pOn, card() && payoutLine(), subLine(psub), S.subscribers, np, p.media.map(m => (m.id || m.seed) + (m.url || '')).join(','), postsSig(p), p.postCount, p.premiumCount].join();
      if (ns === sig && !force) return;
      sig = ns;
      paint(el, `<div class="scr"><div class="cov c210">${mediaHtml(L[0], {play: true})}<button class="ib fl" style="right:10px" data-act="more" aria-label="More options">${ic('more')}</button></div>
<div class="pb"><div class="pav">${thumbOf(p.id)}${on ? '<span class="dot"></span>' : ''}</div>
${p.hidden ? '<p class="banner">Your profile is hidden from others while our team reviews a report.</p>' : ''}
<div class="nrow"><div class="nmb"><h1 class="pn">${esc(p.name)}, ${p.age}</h1><div class="meta mut" style="margin-top:6px">${ic('pin', 15)}<span>${esc(p.city)}</span></div></div><button class="btn pri sm npost" data-act="go" data-v="upload">${ic('plus', 16, 2.6)}New post</button></div>
<div class="kv"><div><b>${p.postCount + p.premiumCount}</b><span>Posts</span></div><div><b>${S.subscribers}</b><span>${S.subscribers === 1 ? 'Subscriber' : 'Subscribers'}</span></div></div>
${p.customOn || pending ? `<button class="rowb in" data-act="go" data-v="requests">${ic('spark')}<span>Custom requests</span>${pending ? `<b class="cntw">${pending} to deliver</b>` : '<span class="sm mut" style="flex:none">None waiting</span>'}${ic('chev', 18)}</button>` : ''}
<div class="avrow"><span class="t"><b>Available</b><span class="sm mut">${on ? `Showing in Available and on the map${np > 1 ? ` at ${np} places` : ''} until ` + esc(fmtTime(p.availableUntil)) : pOn ? 'Switch on to show in Available and on the map for 4 hours' : `Part of the premium account, from ${usd(PLAN_USD().week.usd)} a week`}</span></span><button class="sw" role="switch" aria-checked="${on}" aria-label="Available" data-act="avail"><i></i></button></div>
<button class="rowb in" data-act="availsheet">${ic('pin')}<span>Your places</span><span class="sm mut" style="flex:none">${np === 1 ? esc(p.city) : `${esc(p.city)} +${np - 1}`}</span>${ic('chev', 18)}</button>
${card() ? `<button class="rowb in" data-act="payouts">${ic('bank')}<span>Payouts</span><span class="sm mut" style="flex:none">${payoutLine()}</span>${ic('chev', 18)}</button>` : ''}
<button class="rowb in" data-act="plan">${ic('spark')}<span>Premium account</span><span class="sm mut" style="flex:none">${pOn ? esc(subLine(psub)) : 'Not active'}</span>${ic('chev', 18)}</button>
<div class="row2"><button class="btn sec" data-act="go" data-v="setup">Edit profile</button><button class="btn sec" data-act="profile" data-pid="${esc(S.uid)}">Preview</button></div></div>
<div class="hd2"><h2>My posts</h2><span class="sm mut">${p.postCount} public, ${p.premiumCount} premium</span></div>
${p.posts.length ? `<div class="tline">${p.posts.map(x => postHtml(p, x, true)).join('')}</div>` : '<p class="mut pad">Nothing posted yet. Posts show on your profile below your details, as public or premium.</p>'}<div style="height:24px"></div></div>${navHtml('me')}`);
    };
    render(true);
    const iv = setInterval(() => render(false), 30000);
    return {update: () => render(false), nav: 'me', unmount() { clearInterval(iv); }};
  };

  V.setup = el => {
    const p0 = S.profiles.get(S.uid);
    const d = {avatar: p0 && p0.avatar ? {...p0.avatar} : null, avUp: false, media: p0 ? p0.media.map(m => ({...m})) : [], tags: new Set(p0 ? p0.interests : []), up: 0, msgOn: p0 ? p0.msgPrice > 0 : false, cusOn: p0 ? p0.customOn : true, saving: false};
    el.innerHTML = `<div class="hd bk"><button class="ib" data-act="back" aria-label="Back">${ic('back')}</button><h1>${p0 ? 'Edit profile' : 'Set up your profile'}</h1></div>
<form class="scr form" id="sf" novalidate>
<section><h2>Profile photo</h2><p class="sm mut">Shown next to your name on your posts, in messages, in alerts and on the map.</p>
<div class="avp"><span class="avc" id="avc"></span><div class="avb">${S.config.storage ? `<label class="btn sec" for="afile">${ic('image', 18)}Choose photo</label>` : ''}<button type="button" class="btn gh" data-s="avart">${ic('plus', 18)}Use sample art</button></div></div>
<input class="vh" type="file" id="afile" accept="image/png,image/jpeg,image/webp,image/gif" tabindex="-1"></section>
<section><h2>Background</h2><p class="sm mut">Photos and videos shown full screen in the feed and at the top of your profile. Everyone can see them. The first one is your cover. Add up to ${MAXMEDIA}.</p><div class="g3" id="slots"></div>
<input class="vh" type="file" id="sfile" accept="${ACCEPT}" multiple tabindex="-1">
${S.config.storage ? '' : '<p class="note">Photo and video uploads aren’t switched on yet. You can add sample art for now.</p>'}
<button type="button" class="btn gh" data-s="art" style="align-self:flex-start">${ic('plus', 18)}Add sample art</button></section>
<section><label class="fld" for="f-name">Display name<input id="f-name" maxlength="40" autocomplete="nickname"></label>
<div class="row2 r-age"><label class="fld" for="f-age">Age<input id="f-age" type="number" inputmode="numeric" min="18" max="99"></label><label class="fld" for="f-city">City<input id="f-city" maxlength="40" autocomplete="address-level2"></label></div>
<label class="fld" for="f-bio">Bio<textarea id="f-bio" rows="3" maxlength="200" placeholder="A line or two about you"></textarea></label></section>
<section><h2>Interests</h2><p class="sm mut">Pick up to five.</p><div class="wrap" id="tags"></div></section>
<section class="pricebox"><h2>Earning</h2><p class="sm mut">Pinning you is always free. You earn from these. Set prices in US dollars${card() ? '' : '; clients pay in bitcoin at the live rate'}.</p>
<label class="fld" for="f-prem">Premium subscription, $ per month<input id="f-prem" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="8"><span class="sm mut" data-sats="f-prem"></span></label>
<div class="trow"><span class="t"><b>Charge to message</b><span class="sm mut">Clients pay once to open a conversation with you.</span></span><button type="button" class="sw" role="switch" id="msw" aria-label="Charge to message" data-s="msw"><i></i></button></div>
<label class="fld" for="f-msg" id="msgf">Message price, $<input id="f-msg" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="5"><span class="sm mut" data-sats="f-msg"></span></label>
<div class="trow"><span class="t"><b>Custom requests</b><span class="sm mut">Clients pay you to make a photo or video just for them.</span></span><button type="button" class="sw" role="switch" id="csw" aria-label="Custom requests" data-s="csw"><i></i></button></div>
<label class="fld" for="f-cus" id="cusf">Custom request price, $<input id="f-cus" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="25"><span class="sm mut" data-sats="f-cus"></span></label>
<p class="sm mut">You keep ${100 - FEE * 100}% of every sale after the ${FEE * 100}% platform fee.${card() ? '' : ' Payments are demo-only for now.'}</p></section>
<p class="err" id="serr" role="alert"></p></form>
<div class="foot"><button class="btn pri wide" type="submit" form="sf" id="ssave">${p0 ? 'Save changes' : 'Save and go live'}</button></div>`;
    const $ = s => el.querySelector(s);
    $('#f-name').value = p0 ? p0.name : ((S.me && S.me.name) || ''); $('#f-age').value = p0 ? p0.age : ''; $('#f-city').value = p0 ? p0.city : ''; $('#f-bio').value = p0 ? p0.bio : '';
    $('#f-prem').value = dollarStr(p0 ? p0.premiumPrice : PREM_DEF); $('#f-msg').value = dollarStr(p0 && p0.msgPrice > 0 ? p0.msgPrice : MSG_DEF); $('#f-cus').value = dollarStr(p0 ? p0.customPrice : CUS_DEF);
    const satHint = i => { const c = cents(i.value), h = el.querySelector(`[data-sats="${i.id}"]`); if (h) h.textContent = !Number.isFinite(c) ? 'Enter a dollar amount like 8 or 7.50' : card() ? '' : rate() ? `Paid in bitcoin: about ${money(toSats(c))} today` : 'Paid in bitcoin at the live rate'; };
    for (const i of ['#f-prem', '#f-msg', '#f-cus']) { const n = $(i); satHint(n); n.addEventListener('input', () => satHint(n)); }
    const drawAv = () => { $('#avc').innerHTML = d.avUp ? '<span class="spin"></span>' : d.avatar ? mediaHtml(d.avatar) : `<span class="ini">${initials($('#f-name').value.trim() || ((S.me && S.me.name) || '?'))}</span>`; };
    const slots = () => {
      $('#slots').innerHTML = d.media.map((m, i) => `<div class="tile">${mediaHtml(m)}${i === 0 ? '<span class="cvt">Cover</span>' : ''}<button type="button" class="rm" data-s="rm" data-i="${i}" aria-label="Remove">${ic('close', 15, 2.6)}</button></div>`).join('')
        + '<div class="tile up"><div class="spin"></div></div>'.repeat(d.up)
        + (S.config.storage && d.media.length + d.up < MAXMEDIA ? `<label class="tile add" for="sfile">${ic('plus', 24)}Add</label>` : '');
    };
    const tags = () => { $('#tags').innerHTML = [...new Set([...INTERESTS, ...d.tags])].map(x => `<button type="button" class="sc${d.tags.has(x) ? ' on' : ''}" data-s="tag" data-v="${esc(x)}" aria-pressed="${d.tags.has(x)}">${esc(x)}</button>`).join(''); };
    const sws = () => { $('#msw').setAttribute('aria-checked', d.msgOn); $('#csw').setAttribute('aria-checked', d.cusOn); $('#msgf').hidden = !d.msgOn; $('#cusf').hidden = !d.cusOn; };
    slots(); tags(); sws(); drawAv();
    $('#f-name').addEventListener('input', () => { if (!d.avatar && !d.avUp) drawAv(); });
    el.addEventListener('click', e => {
      const t = e.target.closest('[data-s]');
      if (!t) return;
      const k = t.dataset.s;
      if (k === 'rm') { d.media.splice(+t.dataset.i, 1); slots(); }
      else if (k === 'art') { if (d.media.length + d.up < MAXMEDIA) { d.media.push({t: 'art', id: null, seed: Math.floor(Math.random() * 1e6), at: now(), cap: '', tier: 'public'}); slots(); } else toast('That’s the most you can add here.'); }
      else if (k === 'avart') { if (!d.avUp) { d.avatar = {t: 'art', id: null, seed: Math.floor(Math.random() * 1e6), at: now(), cap: '', tier: 'public'}; drawAv(); } }
      else if (k === 'tag') { const v = t.dataset.v; if (d.tags.has(v)) d.tags.delete(v); else if (d.tags.size < 5) d.tags.add(v); else toast('Pick up to five interests.'); tags(); }
      else if (k === 'msw') { d.msgOn = !d.msgOn; sws(); }
      else if (k === 'csw') { d.cusOn = !d.cusOn; sws(); }
    });
    $('#sfile').addEventListener('change', async e => {
      const files = [...e.target.files].slice(0, Math.max(0, MAXMEDIA - d.media.length - d.up));
      e.target.value = '';
      for (const f of files) { d.up++; slots(); const m = await uploadFile(f); d.up--; if (m && el.isConnected) d.media.push({...m, tier: 'public'}); if (el.isConnected) slots(); }
    });
    $('#afile').addEventListener('change', async e => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f || d.avUp) return;
      if (fileType(f).startsWith('video/')) { toast('Use a photo for your profile picture.'); return; }
      d.avUp = true; drawAv();
      const m = await uploadFile(f);
      d.avUp = false;
      if (m && el.isConnected) d.avatar = m;
      if (el.isConnected) drawAv();
    });
    $('#sf').addEventListener('submit', async e => {
      e.preventDefault();
      if (d.saving) return;
      const name = $('#f-name').value.trim(), age = parseInt($('#f-age').value, 10), city = $('#f-city').value.trim(), bio = $('#f-bio').value.trim();
      const pp = cents($('#f-prem').value), mp = cents($('#f-msg').value), cp = cents($('#f-cus').value);
      const errs = [];
      if (!name) errs.push('Add a display name.');
      if (!(age >= 18 && age <= 99)) errs.push('You need to be 18 or over.');
      if (!city) errs.push('Add your city.');
      if (!d.avatar) errs.push('Add a profile photo.');
      if (!d.media.length) errs.push('Add at least one background photo, video or sample art.');
      if (!(pp >= PRICE_MIN && pp <= PRICE_MAX)) errs.push(`Set a premium subscription price from ${usdC(PRICE_MIN)} to ${usdC(PRICE_MAX)} a month.`);
      if (d.msgOn && !(mp >= PRICE_MIN && mp <= PRICE_MAX)) errs.push(`Set a message price from ${usdC(PRICE_MIN)} to ${usdC(PRICE_MAX)}.`);
      if (d.cusOn && !(cp >= PRICE_MIN && cp <= CUSTOM_MAX)) errs.push(`Set a custom price from ${usdC(PRICE_MIN)} to ${usdC(CUSTOM_MAX)}.`);
      if (d.up || d.avUp) errs.push('Wait for uploads to finish.');
      $('#serr').textContent = errs.join(' ');
      if (errs.length || !canAct()) return;
      const payload = {name, age, city, bio, interests: [...d.tags].slice(0, 5), premiumPrice: pp, msgPrice: d.msgOn ? mp : 0, customOn: d.cusOn, customPrice: d.cusOn ? cp : null,
        avatar: d.avatar.id ? {id: d.avatar.id} : {art: d.avatar.seed}, media: d.media.slice(0, MAXMEDIA).map(m => m.id ? {id: m.id} : {art: m.seed})};
      const btn = $('#ssave');
      d.saving = true; btn.disabled = true;
      S.pending++;
      let ok = false;
      try { const r = await api('PUT', 'profile', payload); applyState(r.state); ok = true; }
      catch (x) { if (x.status === 401) return signedOut(x.message); $('#serr').textContent = x.message; }
      finally { if (S.pending > 0) S.pending--; d.saving = false; btn.disabled = false; }
      if (!ok) return;
      toast(p0 ? 'Profile saved' : 'You’re live. Clients can find you now.');
      hist.length = 0; show('cme');
    });
    return {};
  };

  V.upload = el => {
    if (!hasProfile()) { setTimeout(() => show('setup'), 0); return {}; }
    const items = [];
    let tier = 'public', posting = false;
    el.innerHTML = `<div class="hd bk"><button class="ib" data-act="back" aria-label="Close">${ic('close')}</button><h1>New post</h1><button class="btn pri sm" id="upost" disabled>Post</button></div>
<div class="scr"><div class="cmp"><span class="pav2">${thumbOf(S.uid)}</span><label class="cmpt" for="utext"><span class="vh">Post text</span><textarea id="utext" rows="4" maxlength="${POST_MAX}" placeholder="What’s happening?"></textarea></label></div>
<div class="col pad16"><div class="prev pprev"></div>
${pickerControls('ufile')}
<div class="fld"><span>Who can see it</span><div class="wrap" id="tiers"></div></div>
<p class="sm mut" id="uleft"></p><p class="err" id="uerr" role="status"></p></div></div>`;
    const $ = s => el.querySelector(s), ta = $('#utext');
    const tiers = () => { $('#tiers').innerHTML = [['public', 'Public'], ['premium', 'Premium']].map(([v, l]) => `<button type="button" class="sc${tier === v ? ' on' : ''}" data-s="tier" data-v="${v}" aria-pressed="${tier === v}">${v === 'premium' ? ic('lock', 14, 2.4) + ' ' : ''}${l}</button>`).join('') + `<p class="sm mut" style="flex-basis:100%;font-weight:400">${tier === 'premium' ? 'Only your premium subscribers can see it.' : 'Everyone can see it on your profile.'}</p>`; };
    const sync = () => {
      const left = POST_MAX - ta.value.length;
      $('#upost').disabled = posting || !(ta.value.trim() || items.length);
      $('#uleft').textContent = `${left} ${left === 1 ? 'character' : 'characters'} left · ${items.length} of ${MAXPOST} photos or videos`;
    };
    tiers();
    el.addEventListener('click', e => { const t = e.target.closest('[data-s=tier]'); if (t) { tier = t.dataset.v; tiers(); } });
    ta.addEventListener('input', sync);
    setTimeout(() => { if (ta.isConnected) ta.focus(); }, 60);
    const pk = picker(el, items, () => MAXPOST, sync, '');
    $('#upost').addEventListener('click', async () => {
      const words = ta.value.trim();
      if ((!words && !items.length) || !canAct() || posting) return;
      const btn = $('#upost');
      posting = true; btn.disabled = true; $('#uerr').textContent = '';
      const out = items.length ? await uploadItems(items, $('#uerr')) : [];
      if (out.length < items.length) { $('#uerr').textContent = 'Some photos or videos didn’t upload. Remove them or try again.'; posting = false; sync(); return; }
      const r = await mutate('posts', {text: words, tier, items: out});
      posting = false;
      if (r) { toast(tier === 'premium' ? 'Posted to premium' : 'Posted'); hist.length = 0; show('cme'); }
      else sync();
    });
    return {unmount: pk.cleanup};
  };

  V.requests = el => {
    const render = () => {
      const reqs = sales().filter(x => x.kind === 'custom' && !x.refunded), todo = reqs.filter(x => !myDelivered(x.id)), done = reqs.filter(x => myDelivered(x.id));
      const card = (x, isDone) => {
        const dv = isDone ? delivItem(x.id) : null;
        return `<div class="rq"><div class="top"><span class="th">${thumbOf(x.buyer)}</span><span class="t"><span class="a">${esc(nameOf(x.buyer))}</span><span class="b">Custom ${x.mt === 'video' ? 'video' : 'photo'}, ${fmtDT(x.at)}</span></span><span class="amt pos">+${usd(netUsd(x))}</span></div><p class="note">${esc(x.note)}</p>${dv ? `<div class="g3">${dv.media.map((m, i) => tileHtml(S.uid, 'dlv:' + x.id, m, i)).join('')}</div><span class="st-ok sm">Delivered ${esc(fmtDT(dv.at))}</span>` : x.buyer ? `<div class="row2"><button class="btn pri" data-act="deliver" data-id="${esc(x.id)}">Deliver</button><button class="btn sec" data-act="chat" data-pid="${esc(x.buyer)}">Message</button></div>` : '<p class="sm mut">This person deleted their account.</p>'}</div>`;
      };
      const p = S.profiles.get(S.uid);
      paint(el, `<div class="hd bk"><button class="ib" data-act="back" aria-label="Back">${ic('back')}</button><h1>Custom requests</h1></div><div class="scr">${reqs.length ? `${todo.length ? `<div class="sec-t">To deliver</div>${todo.map(x => card(x, false)).join('')}` : ''}${done.length ? `<div class="sec-t">Delivered</div>${done.map(x => card(x, true)).join('')}` : ''}` : `<p class="mut pad">No requests yet. ${p && !p.customOn ? 'Turn on custom requests in Edit profile to start taking them.' : 'Clients can request a custom from the Custom tab on your profile.'}</p>`}<div style="height:20px"></div></div>${navHtml('me')}`);
    };
    render();
    return {update: render, nav: 'me'};
  };

  V.deliver = (el, prm) => {
    const req = sales().find(x => x.id === prm.id && x.kind === 'custom');
    if (!req || myDelivered(req.id) || !req.buyer) {
      el.innerHTML = `<div class="hd bk"><button class="ib" data-act="back" aria-label="Back">${ic('back')}</button><h1>Deliver custom</h1></div><div class="msg"><h2>${req ? (req.buyer ? 'Already delivered' : 'Can’t deliver this one') : 'Request not found'}</h2><p>${req ? (req.buyer ? 'You can see it under Delivered in your requests.' : 'The person who asked for it deleted their account.') : 'It may have been removed.'}</p><button class="btn pri" data-act="go" data-v="requests">See requests</button></div>`;
      return {};
    }
    const items = [];
    let sending = false;
    el.innerHTML = `<div class="hd bk"><button class="ib" data-act="back" aria-label="Close">${ic('close')}</button><h1>Deliver custom</h1><button class="btn pri sm" id="dsend" disabled>Send</button></div>
<div class="scr"><div class="rq" style="margin-top:4px"><div class="top"><span class="th">${thumbOf(req.buyer)}</span><span class="t"><span class="a">${esc(nameOf(req.buyer))}</span><span class="b">Custom ${req.mt === 'video' ? 'video' : 'photo'}, ${fmtDT(req.at)}</span></span><span class="amt pos">+${usd(netUsd(req))}</span></div><p class="note">${esc(req.note)}</p></div>
<div class="prev"></div><div class="col pad16">${pickerControls('dfile')}<label class="fld" for="dnote">Note to ${esc(nameOf(req.buyer))}, optional<input id="dnote" maxlength="140" placeholder="Thanks for the request"></label><p class="sm mut">Only ${esc(nameOf(req.buyer))} sees what you send here. It doesn’t go on your profile.</p><p class="err" id="derr" role="status"></p></div></div>`;
    const $ = s => el.querySelector(s);
    const pk = picker(el, items, () => 6, () => { $('#dsend').disabled = !items.length || sending; });
    $('#dsend').addEventListener('click', async () => {
      if (!items.length || !canAct() || sending) return;
      const btn = $('#dsend');
      sending = true; btn.disabled = true;
      const media = await uploadItems(items, $('#derr'));
      if (!media.length) { $('#derr').textContent = 'Nothing was sent.'; sending = false; btn.disabled = false; return; }
      const r = await mutate('deliveries', {purchaseId: req.id, items: media, note: $('#dnote').value.trim().slice(0, 140)});
      sending = false;
      if (r) { toast(`Delivered to ${nameOf(req.buyer)}`); back(); }
      else btn.disabled = false;
    });
    return {unmount: pk.cleanup};
  };

  V.earnings = el => {
    let tab = 'Sales', arm = false, busy = false;
    const tabv = fromTab('me');
    const calc = () => {
      const ss = sales(), pays = S.wallet.payouts.map(x => ({at: +(x && x.at) || 0, amount: +(x && x.amount) || 0, usd: x && x.usd != null ? +x.usd : null})).sort((a, b) => b.at - a.at);
      const earned = ss.reduce((s, x) => s + net(x.amount), 0), paid = pays.reduce((s, x) => s + x.amount, 0);
      return {ss, pays, earned, earnedUsd: ss.reduce((s, x) => s + netUsd(x), 0), avail: Math.max(0, earned - paid)};
    };
    const render = () => {
      const {ss, pays, earnedUsd, avail} = calc(), ms = monthStart(), m = ss.filter(x => x.at >= ms).reduce((s, x) => s + netUsd(x), 0), by = card();
      const next = ss.filter(x => x.card && !x.card.sent && !x.refunded && (x.kind !== 'custom' || myDelivered(x.id))).reduce((s, x) => s + netUsd(x), 0), list = (S.payout && S.payout.list) || [];
      const PST = {paid: 'Paid', failed: 'Failed', canceled: 'Canceled'};
      const rows = tab === 'Sales'
        ? (ss.length ? ss.map(x => `<div class="li"><span class="th">${thumbOf(x.buyer)}</span><span class="t"><span class="a2"><b>${esc(nameOf(x.buyer))}</b> ${saleText(x)}</span><span class="b">${fmtDT(x.at)}${x.refunded ? ' · Refunded' : x.card ? (x.card.sent ? ' · Sent' : '') : ` · ${money(net(x.amount))}`}</span></span><span class="amt pos">+${usd(netUsd(x))}<small>${!x.buyer ? '' : x.kind === 'custom' && !x.refunded && !myDelivered(x.id) ? `<button class="tl" data-act="deliver" data-id="${esc(x.id)}">Deliver</button>` : `<button class="tl" data-act="chat" data-pid="${esc(x.buyer)}">Say hi</button>`}</small></span></div>`).join('') : '<p class="mut pad">No sales yet. Post to premium, or switch on custom requests or paid messages in Edit profile.</p>')
        : by ? (list.length ? list.map(x => `<div class="li"><span class="th ico">${ic('bank', 20)}</span><span class="t"><span class="a">Payout to your bank</span><span class="b">${fmtDT(x.at)}${x.failure ? ' · ' + esc(x.failure) : ''}</span></span><span class="amt">${usdC(x.cents)}<small>${PST[x.status] || 'On its way'}</small></span></div>`).join('') : '<p class="mut pad">No payouts yet.</p>')
        : (pays.length ? pays.map(x => `<div class="li"><span class="th ico">${ic('bank', 20)}</span><span class="t"><span class="a">Payout (demo)</span><span class="b">${fmtDT(x.at)}${x.usd != null ? ' · ' + money(x.amount) : ''}</span></span><span class="amt">−${x.usd != null ? usd(x.usd) : money(x.amount)}<small>Completed</small></span></div>`).join('') : '<p class="mut pad">No payouts yet.</p>');
      paint(el, `<div class="hd bk"><button class="ib" data-act="back" aria-label="Back">${ic('back')}</button><h1>Earnings</h1></div><div class="scr">
<div class="card">${by ? `<div><div class="lab">Waiting for payout</div><div class="big">${usd(next)}</div><div class="sm mut">Sent every ${PAYDAY}, once each payment has cleared</div></div>` : `<div><div class="lab">Available to withdraw</div><div class="big">${money(avail)}</div>${rate() && avail ? `<div class="sm mut">${approx(avail)} at today’s rate</div>` : ''}</div>`}<div class="kv"><div><b>${usd(m)}</b><span>This month</span></div><div><b>${myCollectors().length}</b><span>Clients</span></div><div><b>${usd(earnedUsd)}</b><span>All time</span></div></div>
${by ? '' : `<button class="btn pri wide" data-act="withdraw"${avail > 0 && !busy ? '' : ' disabled'}>${arm ? 'Tap again to withdraw ' + money(avail) : 'Withdraw'}</button>`}</div>
${by ? `<button class="rowb" data-act="payouts">${ic('bank')}<span>Payouts</span><span class="sm mut" style="flex:none">${payoutLine()}</span>${ic('chev', 18)}</button>` : `<div class="rowb">${ic('bank')}<span>Demo payouts: no bitcoin is sent</span></div>`}
<p class="fine pad16" style="margin-top:10px">Pinning you is free. You earn from premium subscriptions, paid messages and custom requests, and keep ${100 - FEE * 100}% after a ${FEE * 100}% platform fee.${by ? ' Custom requests are paid after you deliver them.' : ' Sales are listed at their dollar price; you’re paid in bitcoin. Payments and payouts are demo-only for now.'}</p>
<div class="segc" style="margin-top:18px">${['Sales', 'Payouts'].map(x => `<button class="sc${x === tab ? ' on' : ''}" data-act="set" data-v="${x}">${x}</button>`).join('')}</div>
<div style="margin-top:8px">${rows}</div><div style="height:20px"></div></div>${navHtml(tabv)}`);
    };
    render();
    return {update: render, nav: tabv, set: v => { tab = v; render(); }, withdraw: async () => {
      const {avail} = calc();
      if (!(avail > 0) || !canAct() || busy) return;
      if (!arm) { arm = true; render(); return; }
      arm = false; busy = true; render();
      const r = await mutate('wallet/payout', {});
      busy = false; render();
      if (r) toast(`${money(avail)} withdrawn (demo)`);
    }};
  };

  V.admin = el => {
    let data = null, err = '', busy = false;
    const load = async () => {
      try { data = await api('GET', 'admin/reports'); err = ''; }
      catch (e) { if (e.status === 401) return signedOut(e.message); err = e.message; }
      if (el.isConnected) render();
    };
    const render = () => {
      const body = !data ? (err ? `<p class="err pad">${esc(err)}</p>` : '<div class="msg"><div class="spin"></div></div>')
        : (data.reports.length ? data.reports.map(r => `<div class="adm"><div class="spl"><b>${esc(r.targetName)}</b><span class="sm mut">${ago(r.at)}</span></div><span class="sm mut">${esc(REASONS[r.reason] || r.reason)} · reported by ${esc(r.reporterName)}${r.targetEmail ? ' · ' + esc(r.targetEmail) : ''}${r.targetCity ? ' · ' + esc(r.targetCity) : ''}</span>${r.details ? `<p class="note">${esc(r.details)}</p>` : ''}<div class="wrap">${S.profiles.has(r.target) ? `<button class="sc" data-act="profile" data-pid="${esc(r.target)}">View profile</button>` : ''}${r.targetHidden ? '' : `<button class="sc" data-act="admact" data-a="hide" data-uid="${esc(r.target)}">Hide profile</button>`}${r.targetBanned ? '' : `<button class="sc" data-act="admact" data-a="ban" data-uid="${esc(r.target)}">Suspend account</button>`}<button class="sc" data-act="admact" data-a="dismiss" data-rid="${esc(r.id)}">Dismiss</button></div></div>`).join('') : '<p class="mut pad">No open reports.</p>')
          + (data.hidden.length ? `<div class="sec-t">Hidden or suspended</div>${data.hidden.map(h => `<div class="li"><span class="t"><span class="a">${esc(h.name)}</span><span class="b">${esc(h.city)} · ${h.banned ? 'suspended' : 'hidden'}</span></span><button class="sc" data-act="admact" data-a="${h.banned ? 'unban' : 'unhide'}" data-uid="${esc(h.uid)}">Restore</button></div>`).join('')}` : '');
      paint(el, `<div class="hd bk"><button class="ib" data-act="back" aria-label="Back">${ic('back')}</button><h1>Reports</h1></div><div class="scr">${body}<div style="height:20px"></div></div>${navHtml('me')}`);
    };
    render(); load();
    return {nav: 'me', act: async t => {
      if (busy) return;
      busy = true;
      try { await api('POST', 'admin/action', {action: t.dataset.a, uid: t.dataset.uid || undefined, reportId: t.dataset.rid || undefined}); toast('Done'); poll(); }
      catch (e) { toast(e.message); }
      busy = false; load();
    }};
  };

  const ACT = {
    back: () => back(),
    tab: t => { const v = t.dataset.v; hist.length = 0; if (v === 'collection') { S.feedTab = 'collected'; show('collection'); } else goTab(v); },
    ftab: t => { const v = t.dataset.v; hist.length = 0; if (v === 'collected') { S.feedTab = 'collected'; show('collection'); } else show('feed', {tab: v}); },
    go: t => go(t.dataset.v),
    profile: t => {
      const pid = t.dataset.pid, tab = t.dataset.tab;
      if (!S.profiles.has(pid)) return;
      if (cur && cur.name === 'profile' && cur.params.pid === pid) { closeSheet(); closeViewer(); if (tab && cur.api.set) cur.api.set(tab); return; }
      // From the feed, the profile slides up over that person's media, which stays exactly where it is.
      const s = t.closest('.slide');
      if (cur && cur.name === 'feed' && !cur.under && s && s.dataset.pid === pid) return rise('profile', {pid, tab});
      go('profile', {pid, tab});
    },
    chat: t => {
      const pid = t.dataset.pid;
      if (!pid || pid === S.uid) return;
      if (!canMessage(pid)) { const p = S.profiles.get(pid); if (p && p.msgPrice > 0) return openBuy(pid, 'msg'); toast('You can message people who pinned you or bought from you.'); return; }
      go('chat', {pid});
    },
    collect: t => toggleCollect(t.dataset.pid, true),
    ctoggle: t => toggleCollect(t.dataset.pid),
    buy: t => openBuy(t.dataset.pid, t.dataset.k),
    pay: t => doBuy(t.dataset.pid, t.dataset.k),
    custom: t => openCustom(t.dataset.pid),
    cmt: t => { if (sheet && sheet.st) { sheet.st.mt = t.dataset.v; drawSheet(); } },
    creq: t => sendCustom(t.dataset.pid),
    deliver: t => go('deliver', {id: t.dataset.id}),
    topup: t => topup({amount: +t.dataset.v}),
    topusd: t => topup({usd: +t.dataset.v}),
    close: () => closeSheet(),
    tap: t => tap(t),
    mute: () => { S.muted = !S.muted; if (cur && cur.api.play) cur.api.play(); },
    filters: () => openSheet(filtersSheet, true),
    fset: t => { const k = t.dataset.v; S.filter[k] = !S.filter[k]; filtersChanged(); },
    ftag: t => { S.filter.tag = S.filter.tag === t.dataset.v ? '' : t.dataset.v; filtersChanged(); },
    fclear: () => { S.filter = {tag: '', custom: false, free: false}; filtersChanged(); },
    search: () => openSearch(),
    set: t => { if (cur && cur.api.set) cur.api.set(t.dataset.v); },
    view: t => openViewer(t.dataset.pid, t.dataset.sc || 'public', +t.dataset.i || 0),
    vclose: () => closeViewer(),
    vstep: t => stepViewer(+t.dataset.d),
    vplay: () => { const v = VW && VW.el.querySelector('.md>video'); if (!v) return; VW.held = true; if (v.paused) v.play().catch(() => {}); else v.pause(); },
    vmute: t => {
      S.muted = !S.muted;
      const v = VW && VW.el.querySelector('.md>video');
      if (VW) VW.mut = true;
      if (v) { v.muted = S.muted; if (v.paused && !VW.held) v.play().catch(() => {}); }
      t.innerHTML = ic(S.muted ? 'mute' : 'sound', 20); t.setAttribute('aria-label', S.muted ? 'Turn sound on' : 'Turn sound off');
    },
    pdel: t => delPost(t.dataset.id),
    role: t => chooseRole(t.dataset.v),
    more: () => openMore(),
    avail: t => toggleAvail(t.dataset.from || ''),
    availsheet: () => openAvail(),
    plrm: t => removePlace(t.dataset.id),
    plan: () => openPlan(false),
    pper: t => { if (sheet && sheet.st) { sheet.st.period = t.dataset.v === 'week' ? 'week' : 'month'; drawSheet(); } },
    pquote: () => { if (sheet && sheet.st) { sheet.st.err = ''; drawSheet(); loadQuote(sheet.st); } },
    psub: () => planSubscribe(),
    subman: t => openSub(t.dataset.pid),
    subrenew: t => setRenewal(t.dataset.k, t.dataset.pid || null, t.dataset.on === '1'),
    cardset: () => updateCard(),
    payouts: () => openPayouts(),
    payoutgo: () => { if (sheet && sheet.st) return payoutCall(sheet.st, 'payouts/setup'); },
    payoutsave: () => payoutSave(),
    payoutbank: () => { if (sheet && sheet.st) { sheet.st.bank = true; drawSheet(); } },
    withdraw: () => { if (cur && cur.api.withdraw) cur.api.withdraw(); },
    welcome: () => { hist.length = 0; show('welcome'); },
    signin: () => go('auth', {}),
    person: t => openPerson(t.dataset.uid),
    report: t => openReport(t.dataset.uid),
    block: t => openBlock(t.dataset.uid),
    doblock: t => doBlock(t.dataset.uid),
    unblock: async t => { const name = nameOf(t.dataset.uid); if (await mutate('blocks', {uid: t.dataset.uid, on: false})) toast(`Unblocked ${name}`); },
    account: () => openAccount(),
    delopen: () => openDelete(),
    signout: () => signOut(),
    admact: t => { if (cur && cur.api.act) cur.api.act(t); },
    reload: () => location.reload(),
    noop: () => {}
  };
  app.addEventListener('click', e => {
    const t = e.target.closest('[data-act]');
    if (!t || !app.contains(t) || t.disabled) return;
    const f = ACT[t.dataset.act];
    if (!f) return;
    e.preventDefault();
    try { const r = f(t, e); if (r && typeof r.catch === 'function') r.catch(err => console.error(err)); } catch (err) { console.error(err); }
  });
  app.addEventListener('error', e => {
    const t = e.target;
    if (t && (t.tagName === 'IMG' || t.tagName === 'VIDEO')) { const d = document.createElement('div'); d.className = 'ph'; t.replaceWith(d); }
  }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { if (PAY) PAY.close(); else if (VW) closeViewer(); else if (sheet) closeSheet(); else if (cur && cur.under) back(); } });

  function status(h) { closeSheet(); closeViewer(); if (cur) { unmount(cur.under); unmount(cur); } [...app.querySelectorAll('.view')].forEach(x => x.remove()); const el = document.createElement('div'); el.className = 'view'; el.innerHTML = `<div class="msg">${h}</div>`; app.prepend(el); cur = null; }
  function enterApp(role) {
    S.ready = true;
    hist.length = 0;
    if (role === 'collected' && !hasProfile()) show('setup');
    else if (!S.prefs.role) show('welcome');
    else goTab('home');
    schedule();
  }
  function signedOut(message) {
    clearTimeout(pollT);
    Object.assign(S, blankState(), {uid: null, me: null, ready: false, pending: 0, busy: false, lastBuy: null, mIdx: {}, filter: {tag: '', custom: false, free: false}, feedTab: 'explore'});
    hist.length = 0;
    show('welcome');
    if (message) toast(message);
  }
  async function boot() {
    status('<div class="spin"></div><p>Loading…</p>');
    let r;
    try { r = await api('GET', 'session'); }
    catch (e) {
      if (e.code === 'setup_required') return status('<h2>Almost live</h2><p>This app isn’t connected to its database yet. Check back soon.</p>');
      return status(`<h2>Can’t connect</h2><p>${esc(e.message)}</p><button class="btn pri" data-act="reload">Try again</button>`);
    }
    if (r.setupRequired) return status('<h2>Almost live</h2><p>This app isn’t connected to its database yet. Check back soon.</p>');
    S.config.storage = !!r.storage;
    if (!r.signedIn) { signedOut(r.banned ? 'This account has been suspended.' : ''); return; }
    applyState(r.state, true);
    enterApp();
  }
  boot();
}
