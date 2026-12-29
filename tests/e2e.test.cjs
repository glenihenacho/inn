// Browser end-to-end test: a creator, a collector and a moderator use the app side by side.
// Run with the server on BASE and the mock Blob API on MOCK: node tests/e2e.test.cjs
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const BASE = process.env.BASE || 'http://127.0.0.1:3100';
const MOCK = process.env.MOCK || 'http://127.0.0.1:4555';
const SHOTS = process.env.SHOTS || path.join(__dirname, '..', 'test-results');
const FIX = path.join(__dirname, 'fixtures');
const run = Date.now().toString(36);
fs.mkdirSync(SHOTS, { recursive: true });

const problems = [];
let steps = 0;
function watch(page, label) {
  page.on('pageerror', (e) => problems.push(`[${label}] page error: ${e.message}`));
  page.on('console', (m) => {
    // 400/401s are expected when a test enters a wrong code; the UI shows its own message.
    if (m.type() === 'error' && !/status of 400/.test(m.text())) problems.push(`[${label}] console error: ${m.text()}`);
  });
  page.on('response', (r) => {
    const u = r.url();
    if (u.startsWith(BASE + '/api/') && r.status() >= 500) problems.push(`[${label}] ${r.status()} ${u}`);
  });
}
async function step(name, fn) {
  steps++;
  const t = Date.now();
  try {
    await fn();
    console.log(`  ✓ ${name} (${Date.now() - t}ms)`);
  } catch (e) {
    console.log(`  ✗ ${name}\n    ${e.message.split('\n').slice(0, 6).join('\n    ')}`);
    throw e;
  }
}
const same = (got, want) => { got = String(got).replace(/\s+/g, ' ').trim(); if (got !== want) throw new Error(`expected "${want}", got "${got}"`); };
const toast = (page, re) => page.locator('.toast').filter({ hasText: re }).waitFor({ timeout: 10000 });
async function tab(page, v) {
  // Full-screen views (profile, chat, wallet...) have no tab bar; go back until one shows.
  // A profile opened from the feed covers the feed, whose tab bar is hidden underneath it until the profile closes.
  const bar = page.locator('.view:not(.under) nav.tabs');
  await page.locator('.view:not(.under) nav.tabs, [data-act="back"]').first().waitFor();
  for (let i = 0; i < 6 && !(await bar.count()); i++) {
    await page.locator('[data-act="back"]').first().click();
  }
  await page.locator(`nav.tabs [data-v="${v}"]`).click();
}
// Every row of filter pills on screen: no pill is squeezed narrower than its label and padding, and all are one height.
async function pillsOk(page) {
  const rows = await page.evaluate(() => [...document.querySelectorAll('.view:not(.under) .segc')].map((r) => ({
    cw: r.clientWidth, sw: r.scrollWidth,
    pills: [...r.children].map((c) => {
      const range = document.createRange(), cs = getComputedStyle(c);
      range.selectNodeContents(c);
      const room = c.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      return { t: c.textContent, squeezed: room + 0.5 < range.getBoundingClientRect().width, h: Math.round(c.getBoundingClientRect().height), pad: parseFloat(cs.paddingLeft) };
    }),
  })));
  if (!rows.length) throw new Error('no pill rows on screen');
  for (const r of rows) {
    const bad = r.pills.filter((p) => p.squeezed || p.pad < 15 || p.h !== r.pills[0].h);
    if (bad.length) throw new Error('squeezed pills: ' + JSON.stringify(r));
  }
  return rows;
}
// Sideways swipes: a mouse drag, or real touch input through the browser's own gesture handling.
async function drag(page, x0, y0, x1, y1) { await page.mouse.move(x0, y0); await page.mouse.down(); await page.mouse.move(x1, y1, { steps: 8 }); await page.mouse.up(); }
// `mid` runs halfway through the swipe, with the finger still down.
async function touchSwipe(page, x0, y0, x1, y1, mid) {
  const cdp = await page.context().newCDPSession(page), pt = (k) => [{ x: x0 + (x1 - x0) * k, y: y0 + (y1 - y0) * k }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(0) });
  for (let k = 1; k <= 10; k++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(k / 10) });
    await page.waitForTimeout(15);
    if (k === 5 && mid) await mid();
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  await page.waitForTimeout(350);
}
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name + '.png') });

async function lastCode(email) {
  for (let i = 0; i < 20; i++) {
    const list = await (await fetch(MOCK + '/__emails?to=' + encodeURIComponent(email))).json();
    if (list.length) return /(\d{6})/.exec(list[list.length - 1].subject)[1];
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('no code email for ' + email);
}
// Email + one-time code. Name and the 18+ box are only asked for new accounts.
async function codeSignIn(page, email, name) {
  await page.locator('#a-email').fill(email);
  await page.locator('#asub').click();
  await page.locator('#a-code').waitFor();
  const before = (await (await fetch(MOCK + '/__emails?to=' + encodeURIComponent(email))).json()).length;
  if (!before) throw new Error('code email not sent');
  await page.locator('#a-code').fill(await lastCode(email));
  if (name) {
    await page.locator('#a-name').waitFor();
    await page.locator('#a-name').fill(name);
    await page.locator('#asub').click();
    await page.locator('#aerr').filter({ hasText: /18 or older/ }).waitFor();
    await page.locator('#a-adult').check();
    await page.locator('#asub').click();
  }
}
async function signup(page, role, name, email) {
  await page.goto(BASE);
  await codeSignIn(page, email, name);
  await page.locator(`button.choice[data-v="${role === 'collected' ? 'collected' : 'collector'}"]`).click();
}

(async () => {
  const browser = await chromium.launch();
  const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: false };
  const ctxA = await browser.newContext(phone);
  const ctxB = await browser.newContext(phone);
  const ctxM = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const A = await ctxA.newPage();
  const B = await ctxB.newPage();
  const M = await ctxM.newPage();
  watch(A, 'A');
  watch(B, 'B');
  watch(M, 'M');
  const aName = `Ava${run.slice(-3)}`;
  let aId = '';

  try {
    await step('signed-out visitors get the email sign-in first, not the welcome screen', async () => {
      await A.goto(BASE);
      await A.locator('h1', { hasText: 'Sign in' }).waitFor();
      await A.locator('#a-email').waitFor();
      same(await A.locator('button.choice, [data-act="back"]').count(), '0');
      await A.locator('.legal a[href="/terms"]').waitFor();
      await shot(A, '01-sign-in');
    });

    await step('terms and privacy pages load', async () => {
      const p = await ctxM.newPage();
      for (const u of ['/terms', '/privacy']) {
        const r = await p.goto(BASE + u);
        if (r.status() !== 200) throw new Error(`${u} -> ${r.status()}`);
        await p.locator('h1').waitFor();
      }
      await p.close();
    });

    await step('creator signs up (18+ required) and then sees the welcome screen', async () => {
      await A.goto(BASE);
      await codeSignIn(A, `ava${run}@example.test`, 'Ava Creator');
      await A.locator('h1.brand', { hasText: 'Welcome' }).waitFor();
      same((await A.locator('.wp .lede').textContent()), 'Full-screen profiles, one person at a time. Choose who you want to meet.');
      same((await A.locator('button.choice .ct').allInnerTexts()).join(' | '), 'Provider Post media, earn, and have fun. | Client Browse people and unlock what you love.');
      same((await A.locator('button.choice').evaluateAll(bs => bs.map(b => b.dataset.v))).join(), 'collected,collector');
      same(await A.locator('.wel :is(svg, img, video):not(button svg)').count(), '0'); // no media preview
      await shot(A, '01b-welcome');
    });

    await step('leaving before choosing a side comes back to the welcome screen; provider goes to setup', async () => {
      await A.reload();
      await A.locator('button.choice[data-v="collected"]').click();
      await A.locator('h1', { hasText: 'Set up your profile' }).waitFor();
    });

    await step('creator adds a profile photo, then background photos and a video', async () => {
      await A.locator('#avc .ini').waitFor();
      await A.locator('#afile').setInputFiles(path.join(FIX, 'photo.jpg'));
      await A.locator('#avc img').waitFor({ timeout: 20000 });
      await A.locator('#sfile').setInputFiles([path.join(FIX, 'photo.jpg'), path.join(FIX, 'clip.webm')]);
      await A.locator('#slots .tile img').first().waitFor({ timeout: 20000 });
      await A.locator('#slots .tile video').first().waitFor({ timeout: 20000 });
      await A.locator('#slots .tile.up').waitFor({ state: 'detached', timeout: 20000 });
      await A.locator('section >> button[data-s="art"]').click();
      const tiles = A.locator('#slots .tile:not(.add)');
      if ((await tiles.count()) !== 3) throw new Error('expected 3 tiles, got ' + (await tiles.count()));
      await tiles.first().locator('.cvt', { hasText: 'Cover' }).waitFor();
      if (await A.locator('#slots [data-s="tier"]').count()) throw new Error('background media should have no public/premium switch');
      // The uploaded photo must have been downscaled and stripped of EXIF location data.
      const stats = await (await fetch(MOCK + '/__stats')).json();
      const jpgs = stats.pathnames.filter((p) => p.endsWith('.jpg'));
      if (!jpgs.length) throw new Error('photo not stored as jpg: ' + stats.pathnames.join(','));
      const buf = Buffer.from(await (await fetch(MOCK + '/__blob?pathname=' + encodeURIComponent(jpgs[jpgs.length - 1]))).arrayBuffer());
      if (buf.includes(Buffer.from('Exif'))) throw new Error('EXIF data was not stripped');
      let i = 2, dims = null;
      while (i < buf.length) {
        if (buf[i] !== 0xff) break;
        const marker = buf[i + 1], len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xc3) { dims = { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) }; break; }
        i += 2 + len;
      }
      if (!dims || Math.max(dims.w, dims.h) > 2048 || dims.h <= dims.w) throw new Error('photo not downscaled/oriented: ' + JSON.stringify(dims));
    });

    await step('creator fills details and goes live', async () => {
      if ((await A.locator('#f-name').inputValue()) !== 'Ava Creator') throw new Error('name not prefilled');
      await A.locator('#f-name').fill(aName);
      await A.locator('#f-age').fill('26');
      await A.locator('#f-city').fill('Porto');
      await A.locator('#f-bio').fill('Painter <b>not bold</b> & tea lover');
      await A.locator('#tags [data-v="Art"]').click();
      await A.locator('#tags [data-v="Film"]').click();
      await A.locator('#msw').click();
      // Prices are in dollars; the mock price feed says $100,000 per BTC, so $1 = ₿0.00001.
      if ((await A.locator('#f-prem').inputValue()) !== '8') throw new Error('premium default should be $8');
      await A.locator('#f-msg').fill('4');
      await A.locator('[data-sats="f-msg"]', { hasText: 'Paid in bitcoin: about ₿0.00004 today' }).waitFor();
      await A.locator('#f-cus').fill('16');
      await A.locator('#f-prem').fill('0.50');
      await A.locator('#ssave').click();
      await A.locator('#serr', { hasText: 'Set a premium subscription price from $1 to $500 a month.' }).waitFor();
      await A.locator('#f-prem').fill('10');
      await shot(A, '02-setup');
      await A.locator('#ssave').click();
      await toast(A, /You’re live/);
      await A.locator('.pn', { hasText: aName }).waitFor();
      await A.locator('.pav img').waitFor();
      await A.locator('.cov img').waitFor();
      // New post sits at the far right of the name row.
      const nb = await A.locator('.nrow .npost').boundingBox(), nm = await A.locator('.nrow .pn').boundingBox(), vw = A.viewportSize().width;
      if (!nb || !nm || nb.x + nb.width < vw - 24 || nb.x < nm.x + nm.width || Math.abs((nb.y + nb.height / 2) - (nm.y + nm.height / 2)) > 30) throw new Error('New post button is not beside the name: ' + JSON.stringify({ nb, nm }));
      if (await A.locator('.btn.wide', { hasText: 'New post' }).count()) throw new Error('old New post button is still shown');
      if (await A.locator('.kv', { hasText: 'Likes' }).count()) throw new Error('likes are still shown on Me');
      if (await A.locator('.card.earn').count()) throw new Error('the earnings card should be on Home, not Me');
      await shot(A, '03-creator-me');
    });

    await step('Available needs the premium account; creator subscribes weekly', async () => {
      await A.locator('.avrow', { hasText: 'Part of the premium account, from $125 a week' }).waitFor();
      await A.locator('[data-act="avail"]').click();
      await A.locator('.sheet h3', { hasText: 'Premium account' }).waitFor();
      // The mock price feed says $100,000 per BTC: $395 = ₿0.00395, $125 = ₿0.00125.
      await A.locator('.sheet p', { hasText: '≈ ₿0.00395 at $100,000 per BTC' }).waitFor();
      await A.locator('.sheet .price', { hasText: 'save 27%' }).waitFor();
      await A.locator('.sheet [data-act="pper"][data-v="week"]').click();
      await A.locator('.sheet p', { hasText: '≈ ₿0.00125 at $100,000 per BTC' }).waitFor();
      await A.locator('.sheet [data-act="psub"][disabled]').waitFor();
      await A.locator('.sheet .payrow', { hasText: 'You pay in bitcoin₿0.00125' }).waitFor();
      await A.locator('.sheet [data-act="topup"][data-v="125000"]', { hasText: 'Add $125' }).click();
      await toast(A, /Added \$125 of bitcoin \(₿0\.00125\)/);
      await shot(A, '03b-plan');
      await A.locator('.sheet [data-act="psub"]:not([disabled])', { hasText: 'Subscribe for $125/week' }).click();
      await toast(A, /Premium account is active/);
      await A.locator('[data-act="avail"][aria-checked="true"]').waitFor();
      await A.locator('.avrow', { hasText: 'Showing in Available' }).waitFor();
      await A.locator('[data-act="plan"]', { hasText: 'Renews' }).waitFor();
    });

    await step('creator manages the premium account', async () => {
      await A.locator('.rowb[data-act="plan"]').click();
      await A.locator('.sheet .rcpt', { hasText: 'Weekly, $125 per week' }).waitFor();
      await A.locator('.sheet [data-act="pper"][data-v="month"]').click();
      await A.locator('.sheet [data-act="psub"]', { hasText: 'Switch to monthly billing' }).click();
      await toast(A, /billed monthly/);
      await A.locator('.sheet .rcpt', { hasText: 'Monthly, $395 per month' }).waitFor();
      await A.locator('.sheet [data-act="subrenew"][data-on="0"]').click();
      await toast(A, /Renewal canceled/);
      await A.locator('.sheet [data-act="subrenew"][data-on="1"]').click();
      await toast(A, /Renewal is back on/);
      await A.locator('.sheet [data-act="close"]').last().click();
      await A.locator('[data-act="avail"][aria-checked="true"]').waitFor();
    });

    await step('creator opens Available now from the pin button and manages places', async () => {
      await A.locator('nav.tabs .mid.live[data-act="availsheet"]').click();
      await A.locator('.sheet h3', { hasText: 'Available now' }).waitFor();
      await A.locator('.sheet .avrow', { hasText: 'Showing in Porto until' }).waitFor();
      await A.locator('.sheet .li', { hasText: 'Your city' }).filter({ hasText: 'Porto' }).waitFor();
      await A.locator('#plname').fill('Ribeira');
      await A.locator('#plf button[type="submit"]').click();
      await toast(A, /Added Ribeira/);
      await A.locator('.sheet .mpin.on', { hasText: 'Ribeira' }).waitFor();
      await A.locator('.sheet .avrow', { hasText: 'Showing at 2 places until' }).waitFor();
      await A.locator('#plname').fill('Foz');
      await A.locator('#plname').press('Enter');
      await toast(A, /Added Foz/);
      await A.locator('.sheet .li', { hasText: 'Foz' }).waitFor();
      await A.locator('.sheet [data-act="plrm"][aria-label="Remove Foz"]').click();
      await toast(A, /Removed Foz/);
      if (await A.locator('.sheet .li', { hasText: 'Foz' }).count()) throw new Error('Foz not removed');
      await A.locator('.sheet [data-act="avail"]').click();
      await A.locator('.sheet [data-act="avail"][aria-checked="false"]').waitFor();
      await A.locator('nav.tabs .mid[data-act="availsheet"]:not(.live)').waitFor();
      await A.locator('.sheet [data-act="avail"]').click();
      await A.locator('.sheet [data-act="avail"][aria-checked="true"]').waitFor();
      await A.locator('nav.tabs .mid.live').waitFor();
      await shot(A, '03c-available-now');
      await A.locator('.sheet [data-act="close"]').last().click();
      await A.locator('.rowb[data-act="availsheet"]', { hasText: 'Porto +1' }).waitFor();
      await A.locator('.avrow', { hasText: 'at 2 places' }).waitFor();
    });

    await step('creator writes a text post, then a premium post with photos and a video', async () => {
      await A.locator('[data-act="go"][data-v="upload"]').click();
      await A.locator('#upost[disabled]').waitFor();
      await A.locator('#utext').fill('Hello from Porto.\nNew work this week.');
      await A.locator('#uleft', { hasText: '243 characters left · 0 of 4 photos or videos' }).waitFor();
      await A.locator('#upost:not([disabled])').click();
      await toast(A, /^Posted$/);
      await A.locator('.post .ptx', { hasText: 'Hello from Porto.' }).waitFor();
      await A.locator('[data-act="go"][data-v="upload"]').click();
      await A.locator('#tiers [data-v="premium"]').click();
      await A.locator('#ufile').setInputFiles(path.join(FIX, 'clip.mp4'));
      await A.locator('.prev .tile').first().waitFor();
      await A.locator('.col button[data-s="art"]').click();
      await A.locator('.col button[data-s="art"]').click();
      await A.locator('#utext').fill('Studio day');
      await shot(A, '03c-new-post');
      await A.locator('#upost').click();
      await toast(A, /Posted to premium/);
      await A.locator('.hd2', { hasText: '1 public, 1 premium' }).waitFor();
      const prem = A.locator('.post', { hasText: 'Studio day' });
      await prem.locator('.pmt', { hasText: 'Premium' }).waitFor();
      await prem.locator('.pg.n3 .pgi').nth(2).waitFor();
      await prem.locator('.pg.n3 .pgi video').waitFor({ state: 'attached' });
      await shot(A, '03d-my-posts');
    });

    await step('collector signs up and sees the creator first in the feed', async () => {
      await signup(B, 'collector', 'Ben Collector', `ben${run}@example.test`);
      await B.locator('.feed .slide').first().waitFor();
      const first = B.locator('.feed .slide').first();
      await first.locator('.nm', { hasText: aName }).waitFor();
      aId = await first.getAttribute('data-pid');
      await first.locator('.bio', { hasText: 'Painter <b>not bold</b> & tea lover' }).waitFor();
      await first.locator('.av', { hasText: 'Available now' }).waitFor();
      await first.locator('.pm', { hasText: '1 premium' }).waitFor();
      await shot(B, '04-feed');
    });

    await step('feed shows sample profiles too', async () => {
      await B.locator('.slide .tag', { hasText: 'Sample profile' }).first().waitFor({ state: 'attached' });
      const n = await B.locator('.feed .slide').count();
      if (n < 7) throw new Error('expected creator + 6 samples, got ' + n);
    });

    await step('client pins the provider', async () => {
      const slide = B.locator(`.slide[data-pid="${aId}"]`);
      same(await slide.locator('.pill[data-act="collect"]').innerText(), 'Pin');
      await slide.locator('.pill[data-act="collect"]').click();
      await toast(B, new RegExp(`Pinned ${aName}`));
      await slide.locator('.pill.on', { hasText: 'Pinned' }).waitFor();
    });

    await step('collector steps through photos with a tap', async () => {
      const slide = B.locator(`.slide[data-pid="${aId}"]`);
      await slide.locator('.segs i').nth(0).and(B.locator('.segs i.on')).waitFor();
      await slide.locator('.tz.r').click();
      await slide.locator('.segs i').nth(1).and(B.locator('.segs i.on')).waitFor();
      await slide.locator('.md video').waitFor({ state: 'attached' });
    });

    await step('the feed steps by tap only; a swiped cover slides in the next item, already loaded', async () => {
      // A real touchscreen, through the browser's own gesture handling.
      const ctxT = await browser.newContext({ ...phone, hasTouch: true, isMobile: true, storageState: await ctxB.storageState() });
      const T = await ctxT.newPage();
      watch(T, 'T');
      const vids = [];
      T.on('requestfinished', async (r) => { const res = await r.response().catch(() => null); if (res && /^video\//.test(res.headers()['content-type'] || '')) vids.push(r.url()); });
      await T.goto(BASE);
      const ts = T.locator(`.slide[data-pid="${aId}"]`), ton = (i) => ts.locator('.segs i').nth(i).and(ts.locator('.segs i.on')).waitFor();
      await ts.waitFor();
      await T.locator('.feed').evaluate((f, pid) => { f.scrollTop = f.querySelector(`.slide[data-pid="${pid}"]`).offsetTop; }, aId);
      await ton(0);
      // Sideways swipes on the feed do nothing: the media neither moves with the finger nor steps.
      let moved = false;
      await touchSwipe(T, 320, 400, 80, 405, async () => { moved = await ts.locator('.md > *').evaluate((m) => !!m.style.transform || m.parentNode.children.length > 1); });
      await touchSwipe(T, 70, 400, 330, 400);
      if (moved) throw new Error('the feed media moved with a sideways swipe');
      if ((await ts.getAttribute('data-i')) !== '0') throw new Error('a sideways swipe stepped the feed');
      // While the photo shows, the next item (the video) loads ahead, so tapping shows it at once, already playable.
      for (let n = 0; !vids.length; n++) { if (n > 100) throw new Error('the next video was not loaded ahead'); await T.waitForTimeout(100); }
      await T.waitForTimeout(400);
      const rs = await T.evaluate((pid) => { const s = document.querySelector(`.slide[data-pid="${pid}"]`); s.querySelector('.tz.r').click(); const v = s.querySelector('.md video'); return v ? v.readyState : -1; }, aId);
      if (rs < 2) throw new Error('tapping showed a video that was not loaded yet, readyState ' + rs);
      await ton(1);
      // An upward swipe still scrolls to the next person.
      const top = await T.locator('.feed').evaluate((f) => f.scrollTop);
      await touchSwipe(T, 200, 600, 205, 200);
      await T.waitForFunction((t) => document.querySelector('.feed').scrollTop > t + 300, top);
      await T.locator('.feed').evaluate((f, pid) => { f.scrollTop = f.querySelector(`.slide[data-pid="${pid}"]`).offsetTop; }, aId);
      await ton(1);
      // A profile opened on its own (not over the feed): swiping its cover brings the next or previous item in right
      // beside the one going out, already loaded, and that same element stays on as the one in focus.
      await T.locator('.ftabs [data-v="collected"]').click();
      await T.locator('.pc', { hasText: aName }).click();
      const cov = T.locator('.cov:not(.see)'), con = (i) => cov.locator('.segs i').nth(i).and(cov.locator('.segs i.on')).waitFor();
      await con(1);
      let mark = 0, seen = null;
      const peek = async () => {
        seen = await T.evaluate((n) => {
          const c = document.querySelector('.cov:not(.see)'), [m, k] = c.querySelectorAll(':scope > :is(img, video, svg, .ph)');
          if (!m || !k) return { none: true };
          k.__mark = n;
          const r = c.getBoundingClientRect(), a = m.getBoundingClientRect(), b = k.getBoundingClientRect();
          return { tag: k.tagName.toLowerCase(), loaded: k.tagName === 'IMG' ? k.complete && k.naturalWidth > 0 : k.tagName === 'VIDEO' ? k.readyState >= 2 : true,
            beside: Math.abs((a.left < b.left ? b.left - a.right : a.left - b.right)) < 1.5, both: a.left < r.right && a.right > r.left && b.left < r.right && b.right > r.left };
        }, ++mark);
      };
      const kept = async (i) => {
        await con(i);
        const r = await cov.evaluate((c, n) => { const ms = c.querySelectorAll(':scope > :is(img, video, svg, .ph)'); return { n: ms.length, same: ms[0] && ms[0].__mark === n, style: ms[0] && ms[0].style.cssText }; }, mark);
        if (r.n !== 1 || !r.same || r.style) throw new Error('the item that slid in was not kept on screen: ' + JSON.stringify(r));
      };
      for (const [x0, x1, want, tag] of [[320, 80, 2, 'svg'], [70, 330, 1, 'video'], [70, 330, 0, 'img']]) {
        await touchSwipe(T, x0, 150, x1, 150, peek);
        if (!seen || seen.none || seen.tag !== tag || !seen.loaded || !seen.beside || !seen.both) throw new Error(`mid-swipe to ${want}: ` + JSON.stringify(seen));
        await kept(want);
      }
      // Past the first item there's nothing to bring in: the cover stretches a little and springs back.
      await touchSwipe(T, 70, 150, 330, 150, peek);
      if (!seen.none) throw new Error('something slid in before the first item: ' + JSON.stringify(seen));
      await con(0);
      await T.waitForFunction(() => { const ms = document.querySelectorAll('.cov:not(.see) > :is(img, video, svg, .ph)'); return ms.length === 1 && !ms[0].style.transform; });
      if (await T.locator('.vw').count()) throw new Error('swiping the cover opened the viewer');
      await ctxT.close();
    });

    await step('collector opens profile over the media, which stays put; premium is locked', async () => {
      const slide = B.locator(`.slide[data-pid="${aId}"]`), before = await slide.locator('.md').boundingBox();
      await slide.locator('.lnk').click();
      await B.locator('.view.over .pn', { hasText: aName }).waitFor();
      await B.locator('.view.over.in').waitFor({ state: 'detached' });
      // The profile slides up over the feed: the media in focus (the second item, a video) stays exactly where it was,
      // the profile's cover is see-through with no media of its own and no position bars, and the feed's controls hide.
      const after = await slide.locator('.md').boundingBox();
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('media moved: ' + JSON.stringify({ before, after }));
      await slide.locator('.md video').waitFor({ state: 'attached' });
      if (await B.locator('.view.over .cov > :is(img, video, svg, .segs)').count()) throw new Error('the profile cover has its own media or position bars');
      await B.locator('.view.over .cov .covb[data-i="1"]').waitFor();
      await B.locator('.topb').waitFor({ state: 'hidden' });
      if (!(await B.locator('.view.under').evaluate((e) => e.inert))) throw new Error('the feed under the profile is still interactive');
      await B.locator('.kv', { hasText: '2Posts' }).waitFor();
      if (await B.locator('.kv', { hasText: 'Likes' }).count()) throw new Error('likes are still shown');
      await B.locator('.pav img').waitFor();
      await B.locator('.ptabs [data-v="Posts"][aria-selected="true"]').waitFor();
      await B.locator('.post .ptx', { hasText: 'New work this week.' }).waitFor();
      await shot(B, '05a-profile-posts');
      await B.locator('.ptabs [data-v="Premium"]').click();
      await B.locator('.post .plk').first().waitFor();
      if ((await B.locator('.post .plk').count()) !== 1) throw new Error('expected 1 locked premium post');
      await B.locator('.plk', { hasText: '2 photos and 1 video · Subscribe to see it' }).waitFor();
      if (await B.locator('.post', { hasText: 'Studio day' }).count()) throw new Error('locked premium text is visible');
      await shot(B, '05-profile-locked');
    });

    await step('stepping the background viewer moves the media behind the profile; back slides the profile away', async () => {
      await B.locator('.cov .covb').click();
      await B.locator('.vw .bar', { hasText: '2 of 3' }).waitFor();
      await B.locator('.vw .tz.r').click();
      await B.locator('.vw .bar', { hasText: '3 of 3' }).waitFor();
      await drag(B, 60, 400, 330, 400);
      await B.locator('.vw .bar', { hasText: '2 of 3' }).waitFor();
      await drag(B, 330, 400, 60, 400);
      await B.locator('.vw .bar', { hasText: '3 of 3' }).waitFor();
      if ((await B.locator('.vw .md > :is(img, video, svg, .ph)').count()) !== 1) throw new Error('the viewer kept more than one item');
      await B.locator('.vw [data-act="vclose"]').click();
      const slide = B.locator(`.slide[data-pid="${aId}"]`);
      await B.locator(`.slide[data-pid="${aId}"][data-i="2"]`).waitFor();
      await B.locator('.view.over .cov .covb[data-i="2"]').waitFor();
      // Swiping the see-through cover steps the feed's media behind it, without opening the viewer.
      await drag(B, 60, 150, 330, 150);
      await B.locator(`.slide[data-pid="${aId}"][data-i="1"]`).waitFor();
      await B.locator('.view.over .cov .covb[data-i="1"]').waitFor();
      await drag(B, 330, 150, 60, 150);
      await B.locator(`.slide[data-pid="${aId}"][data-i="2"]`).waitFor();
      await B.locator('.view.over .cov .covb[data-i="2"]').waitFor();
      if (await B.locator('.vw').count()) throw new Error('swiping the cover opened the viewer');
      const left = await slide.locator('.md').evaluate((m) => [...m.children].map((c) => c.tagName.toLowerCase() + (c.style.length ? ' ' + c.style.cssText : '')));
      if (left.length !== 1 || left[0].includes(' ')) throw new Error('the feed media kept more than one item, or a moved one: ' + JSON.stringify(left));
      await B.locator('[data-act="back"]').first().click();
      await B.locator('.view.over').waitFor({ state: 'detached' });
      await B.locator('.topb').waitFor();
      if (await B.locator('.view').count() !== 1) throw new Error('the profile did not close');
      await slide.locator('.segs i').nth(2).and(slide.locator('.segs i.on')).waitFor();
      if (Math.abs((await slide.boundingBox()).y) > 1) throw new Error('the feed moved off this person');
      await slide.locator('.irow .pm').click();
      await B.locator('.ptabs [data-v="Premium"][aria-selected="true"]').waitFor();
      await B.locator('.view.over .cov .covb[data-i="2"]').waitFor();
    });

    await step('collector tops up and unlocks premium', async () => {
      await B.locator('.pw [data-act="buy"][data-k="premium"]').click();
      await B.locator('.sheet h3', { hasText: 'Subscribe to premium' }).waitFor();
      await B.locator('.sheet .price', { hasText: 'per month' }).waitFor();
      await B.locator('.sheet .price', { hasText: '$10' }).waitFor();
      await B.locator('.sheet [data-act="pay"][disabled]', { hasText: 'Subscribe for $10/month' }).waitFor();
      await B.locator('.sheet .payrow', { hasText: '₿0.0001' }).waitFor();
      await B.locator('.sheet [data-act="topup"][data-v="10000"]', { hasText: 'Add $10' }).waitFor();
      await B.locator('.sheet [data-act="topusd"][data-v="2500"]').click();
      await toast(B, /Added \$25 of bitcoin \(₿0\.00025\)/);
      await B.locator('.sheet [data-act="pay"]:not([disabled])').click();
      await B.locator('.sheet h3', { hasText: 'You’re subscribed' }).waitFor();
      await B.locator('.sheet .rcpt', { hasText: '$10' }).filter({ hasText: /₿0\.0001(?!\d)/ }).waitFor();
      await shot(B, '06-unlocked');
      await B.locator('.sheet [data-act="profile"][data-tab="Premium"]').click();
      await B.locator('.post', { hasText: 'Studio day' }).locator('.pgi').first().waitFor();
      if ((await B.locator('.post .pgi[data-sc^="post:"]').count()) !== 3) throw new Error('premium photos not visible');
      await B.locator(`[data-act="subman"][data-pid="${aId}"]`, { hasText: 'Renews' }).waitFor();
    });

    await step('viewer opens premium media and steps through', async () => {
      // A video thumbnail loads its first frame (iPhones leave a paused video blank unless its src starts past zero).
      await B.waitForFunction(() => { const v = document.querySelector('.post .pgi video'); return v && /#t=0\.001$/.test(v.getAttribute('src')) && v.readyState >= 2; });
      await B.locator('.post .pgi[data-sc^="post:"]').first().click();
      await B.locator('.vw .bar', { hasText: 'Premium · 1 of 3' }).waitFor();
      await B.locator('.vw .cap', { hasText: 'Studio day' }).waitFor();
      // The video has a plain interface: no browser controls; tap to pause and play, a progress line, a sound button.
      await B.locator('.vw.vid .md > video').waitFor();
      if (await B.locator('.vw video').evaluate(v => v.controls)) throw new Error('the viewer shows the browser’s video controls');
      await B.locator('.vw .vpr').waitFor();
      await B.waitForFunction(() => { const v = document.querySelector('.vw .md > video'); return v && !v.paused && v.currentTime > 0; });
      await B.locator('.vw .vtap').click();
      await B.locator('.vw.paused .vtap[aria-label="Play"]').waitFor();
      if (!(await B.locator('.vw video').evaluate(v => v.paused))) throw new Error('tapping the video didn’t pause it');
      await shot(B, '06b-video-paused');
      await B.locator('.vw .vtap').click();
      await B.waitForFunction(() => { const v = document.querySelector('.vw .md > video'); return v && !v.paused && !document.querySelector('.vw.paused'); });
      const snd = await B.locator('.vw [data-act="vmute"]').getAttribute('aria-label');
      await B.locator('.vw [data-act="vmute"]').click();
      const snd2 = await B.locator('.vw [data-act="vmute"]').getAttribute('aria-label');
      if (snd === snd2 || (await B.locator('.vw video').evaluate(v => v.muted)) !== (snd2 === 'Turn sound on')) throw new Error('the sound button didn’t switch the sound');
      await B.locator('.vw [data-act="vmute"]').click();
      await B.locator('.vw .tz.r').click();
      await B.locator('.vw .bar', { hasText: '2 of 3' }).waitFor();
      if (await B.locator('.vw.vid, .vw .vpr, .vw [data-act="vmute"]').count()) throw new Error('video controls showed on a photo');
      await B.locator('.vw [data-act="vclose"]').click();
    });

    await step('collector pays to message and sends a message', async () => {
      await B.locator('.row2 [data-act="chat"]').click();
      await B.locator('.sheet h3', { hasText: 'Unlock messaging' }).waitFor();
      await B.locator('.sheet [data-act="pay"]', { hasText: 'Unlock for $4' }).click();
      await B.locator('.sheet h3', { hasText: 'Messaging unlocked' }).waitFor();
      await B.locator('.sheet [data-act="chat"]').click();
      await B.locator('#cin').fill('Hi Ava! Love your work.');
      await B.locator('.comp .send').click();
      await B.locator('.bub.me:not(.sending)', { hasText: 'Love your work' }).waitFor();
      await shot(B, '07-chat');
      await B.locator('[data-act="back"]').first().click();
      // Back from the chat returns to the profile, still over the same person's media in the feed.
      await B.locator('.view.over .pn', { hasText: aName }).waitFor();
      await B.locator(`.view.under .slide[data-pid="${aId}"]`).waitFor();
      if (Math.abs((await B.locator(`.slide[data-pid="${aId}"]`).boundingBox()).y) > 1) throw new Error('the feed under the profile is on someone else');
    });

    await step('collector requests a custom photo', async () => {
      await B.locator('.ptabs [data-v="Custom"]').click();
      await B.locator('[data-act="custom"]').click();
      await B.locator('#cnote').fill('A painting of the river at dusk, please');
      await B.locator('.sheet [data-act="creq"][disabled]').waitFor();
      await B.locator('.sheet [data-act="creq"]', { hasText: 'Send request for $16' }).waitFor();
      await B.locator('.sheet [data-act="topup"][data-v="5000"]', { hasText: 'Add $5' }).waitFor();
      await B.locator('.sheet [data-act="topusd"][data-v="1000"]').click();
      await toast(B, /Added \$10 of bitcoin \(₿0\.0001\)/);
      if ((await B.locator('#cnote').inputValue()) !== 'A painting of the river at dusk, please') throw new Error('note lost on redraw');
      await B.locator('.sheet [data-act="creq"]:not([disabled])').click();
      await B.locator('.sheet h3', { hasText: 'Request sent' }).waitFor();
      await B.locator('.sheet [data-act="close"]').click();
      await B.locator('.rq', { hasText: 'Waiting' }).waitFor();
    });

    await step('creator sees collect and sales in Alerts', async () => {
      await A.reload();
      await tab(A, 'alerts');
      await A.locator('.li', { hasText: 'pinned you' }).waitFor();
      same(await A.locator('.segc').first().innerText(), 'All Pins Sales Available Activity');
      await A.locator('.li', { hasText: 'subscribed to your premium posts' }).waitFor();
      await A.locator('.li', { hasText: 'requested a custom photo' }).waitFor();
      await pillsOk(A);
      await shot(A, '08-alerts');
      // On a narrow phone the pills keep their size and the row scrolls; the chosen one stays fully in view.
      await A.setViewportSize({ width: 320, height: 844 });
      try {
        const [row] = await pillsOk(A);
        if (!(row.sw > row.cw)) throw new Error('the Alerts pills should scroll at 320px ' + JSON.stringify(row));
        await A.locator('.segc .sc[data-v="Activity"]').click();
        await A.locator('.segc .sc.on[data-v="Activity"]').waitFor();
        const vis = await A.evaluate(() => { const r = document.querySelector('.segc').getBoundingClientRect(), b = document.querySelector('.segc .sc.on').getBoundingClientRect(); return b.left >= r.left && b.right <= r.right; });
        if (!vis) throw new Error('the chosen pill scrolled out of view');
        await pillsOk(A);
        await shot(A, '08b-alerts-narrow');
        await A.locator('.segc .sc[data-v="All"]').click();
        await A.locator('.segc .sc.on[data-v="All"]').waitFor();
      } finally {
        await A.setViewportSize({ width: 390, height: 844 });
      }
    });

    await step('creator replies in the inbox; collector receives it live', async () => {
      await B.locator('.row2 [data-act="chat"]').click();
      await B.locator('.bub.me', { hasText: 'Love your work' }).waitFor();
      await tab(A, 'inbox');
      await A.locator('.li', { hasText: 'Love your work' }).click();
      await A.locator('#cin').fill('Thank you, Ben!');
      await A.locator('.comp .send').click();
      await A.locator('.bub.me', { hasText: 'Thank you, Ben!' }).waitFor();
      await B.locator('.bub.them', { hasText: 'Thank you, Ben!' }).waitFor({ timeout: 12000 });
      await B.locator('[data-act="back"]').first().click();
      await A.locator('[data-act="back"]').first().click();
      await A.locator('h1', { hasText: 'Inbox' }).waitFor();
    });

    await step('creator delivers the custom request', async () => {
      await tab(A, 'me');
      await A.locator('.rowb', { hasText: '1 to deliver' }).click();
      await A.locator('.rq [data-act="deliver"]').click();
      await A.locator('#dfile').setInputFiles(path.join(FIX, 'delivery.png'));
      await A.locator('#dnote').fill('Hope you like it');
      await A.locator('#dsend').click();
      await toast(A, /Delivered to Ben Collector/);
      await A.locator('.sec-t', { hasText: 'Delivered' }).waitFor();
    });

    await step('creator Home is a dashboard: earnings, clients and top supporters by time', async () => {
      await A.locator('[data-act="back"]').first().click();
      await tab(A, 'home');
      await A.locator('.hd.dash h1', { hasText: 'Home' }).waitFor();
      if (await A.locator('.feed').count()) throw new Error('creator Home still shows the feed');
      // Transaction history at the top left, add at the top right.
      const hb = await A.locator('.hd.dash [aria-label="Transaction history"]').boundingBox(), ab = await A.locator('.hd.dash [aria-label="New post"]').boundingBox(), vw = A.viewportSize().width;
      if (!hb || !ab || hb.x > 16 || ab.x + ab.width < vw - 16 || hb.y > 20 || Math.abs(hb.y - ab.y) > 1) throw new Error('header buttons are misplaced ' + JSON.stringify({ hb, ab }));
      const earn = A.locator('.dsh .card.earn');
      await earn.filter({ hasText: 'Earned this month' }).filter({ hasText: '$24' }).filter({ hasText: /1\s*client/ }).waitFor(); // 80% of $10 + $4 + $16
      // This month is picked by default and matches the card; Ben is the top supporter with everything.
      await A.locator('.dsh .sc.on[aria-pressed="true"]', { hasText: 'Month' }).waitFor();
      await A.locator('.sums', { hasText: '$24 from 1 supporter this month' }).waitFor();
      const ben = A.locator('.li.sup', { hasText: 'Ben Collector' });
      await ben.filter({ hasText: '3 purchases · Premium, messaging and custom' }).filter({ hasText: '$24' }).filter({ hasText: '100%' }).waitFor();
      if ((await ben.locator('.rk').innerText()) !== '1') throw new Error('Ben is not ranked first');
      for (const [k, when] of [['week', 'this week'], ['year', 'this year'], ['all', 'so far']]) {
        await A.locator(`.dsh .sc[data-v="${k}"]`).click();
        await A.locator(`.dsh .sc.on[data-v="${k}"]`).waitFor();
        await A.locator('.sums', { hasText: `$24 from 1 supporter ${when}` }).waitFor();
      }
      await pillsOk(A);
      await shot(A, '09a-dashboard');
      // A supporter opens the conversation with them.
      await ben.click();
      await A.locator('.bub', { hasText: 'Thank you, Ben!' }).waitFor();
      await A.locator('[data-act="back"]').first().click();
      await A.locator('.dsh .sc.on[data-v="all"]').waitFor(); // the chosen time is kept
      // Add opens a new post.
      await A.locator('.hd.dash [aria-label="New post"]').click();
      await A.locator('h1', { hasText: 'New post' }).waitFor();
      await A.locator('[data-act="back"]').first().click();
      await A.locator('.hd.dash').waitFor();
      // Me no longer has the earnings card.
      await tab(A, 'me');
      await A.locator('.nrow').waitFor();
      if (await A.locator('.card.earn').count()) throw new Error('the earnings card is still on Me');
      await tab(A, 'home');
    });

    await step('older purchases drop out of shorter time ranges', async () => {
      // A second session for the creator, with its clock 10 days and then 400 days ahead.
      const ctx = await browser.newContext(phone);
      const T = await ctx.newPage();
      watch(T, 'T');
      try {
        await T.clock.setFixedTime(new Date(Date.now() + 10 * 864e5));
        await T.goto(BASE);
          await codeSignIn(T, `ava${run}@example.test`);
        await T.locator('.hd.dash').waitFor();
        await T.locator('.dsh .sc[data-v="week"]').click();
        await T.locator('.dsh p', { hasText: 'No purchases this week.' }).waitFor();
        if (await T.locator('.li.sup').count()) throw new Error('last week’s purchases show under this week');
        await T.locator('.dsh .sc[data-v="all"]').click();
        await T.locator('.li.sup', { hasText: 'Ben Collector' }).filter({ hasText: '$24' }).waitFor();
        await T.clock.setFixedTime(new Date(Date.now() + 400 * 864e5));
        await T.locator('.dsh .sc[data-v="year"]').click();
        await T.locator('.dsh p', { hasText: 'No purchases this year.' }).waitFor();
        await T.locator('.dsh .sc[data-v="month"]').click();
        await T.locator('.dsh p', { hasText: 'No purchases this month.' }).waitFor();
        await T.locator('.dsh .card.earn', { hasText: '$0' }).waitFor();
      } finally {
        await ctx.close();
      }
    });

    await step('creator sees earnings and withdraws (demo)', async () => {
      await A.locator('.hd.dash [aria-label="Transaction history"]').click();
      await A.locator('h1', { hasText: 'Earnings' }).waitFor();
      await A.locator('nav.tabs [data-v="home"][aria-current="page"]').waitFor();
      await pillsOk(A);
      await A.locator('.card .big', { hasText: /₿0\.00024(?!\d)/ }).waitFor();
      await A.locator('.card .kv', { hasText: '$24' }).waitFor(); // 80% of $10 + $4 + $16
      await A.locator('.li', { hasText: 'requested a custom photo' }).filter({ hasText: '+$12.80' }).waitFor();
      await A.locator('[data-act="withdraw"]').click();
      await A.locator('[data-act="withdraw"]', { hasText: 'Tap again' }).click();
      await toast(A, /₿0\.00024 withdrawn/);
      await A.locator('.card .big', { hasText: /^₿0$/ }).waitFor();
      await shot(A, '09-earnings');
    });

    await step('collector gets the delivery', async () => {
      await B.reload();
      await tab(B, 'alerts');
      await B.locator('.li', { hasText: 'delivered your custom photo' }).click();
      await B.locator('.rq', { hasText: 'Delivered' }).waitFor();
      await B.locator('.rq .g3 .tile img').first().waitFor();
      await B.locator('.rq', { hasText: 'Hope you like it' }).waitFor();
    });

    await step('collector history and wallet are right', async () => {
      await tab(B, 'me');
      await B.locator('.rowb', { hasText: /₿0\.00005(?!\d)/ }).waitFor();
      await B.locator('.li', { hasText: `Custom photo from ${aName}` }).waitFor();
      await B.locator('.card .big', { hasText: '$30' }).waitFor();
      await B.locator('.li', { hasText: `Custom photo from ${aName}` }).filter({ hasText: '−$16' }).filter({ hasText: '₿0.00016' }).waitFor();
      await B.locator('.li', { hasText: 'Added bitcoin' }).filter({ hasText: '+$25' }).waitFor();
      await shot(B, '10-collector-me');
    });

    await step('collector manages the premium subscription from the wallet', async () => {
      await B.locator('.rowb[data-act="go"][data-v="wallet"]').click();
      await B.locator('.sec-t', { hasText: 'Subscriptions' }).waitFor();
      await B.locator(`.li[data-act="subman"][data-pid="${aId}"]`, { hasText: 'Renews' }).click();
      await B.locator('.sheet h3', { hasText: `${aName}’s premium` }).waitFor();
      await B.locator('.sheet [data-act="subrenew"][data-on="0"]').click();
      await toast(B, /Renewal canceled/);
      await B.locator(`.li[data-act="subman"][data-pid="${aId}"]`, { hasText: 'Ends' }).waitFor();
      await B.locator('.sheet [data-act="subrenew"][data-on="1"]').click();
      await toast(B, /Renewal is back on/);
      await shot(B, '10b-subscription');
      await B.locator('.sheet [data-act="close"]').last().click();
      await B.locator(`.li[data-act="subman"][data-pid="${aId}"]`, { hasText: 'Renews' }).waitFor();
    });

    await step('collector reports the creator', async () => {
      await tab(B, 'home');
      await B.locator(`.slide[data-pid="${aId}"] .lnk`).click();
      await B.locator('[data-act="person"]').click();
      await B.locator('.sheet [data-act="report"]').click();
      await B.locator('.rad input[value="fake"]').check();
      await B.locator('#rdet').fill('Testing the report flow');
      await B.locator('#rsend').click();
      await toast(B, /Thanks/);
    });

    await step('moderator reviews and dismisses the report', async () => {
      await M.goto(BASE);
      await M.locator('#a-email').fill('admin@example.test');
      await M.locator('#asub').click();
      await M.locator('#a-code').waitFor();
      await M.locator('#a-code').fill(await lastCode('admin@example.test'));
      await M.locator('#a-name, nav.tabs, button.choice').first().waitFor();
      if (await M.locator('#a-name').count()) {
        await M.locator('#a-name').fill('Admin');
        await M.locator('#a-adult').check();
        await M.locator('#asub').click();
      }
      await M.locator('button.choice, nav.tabs').first().waitFor();
      if (await M.locator('button.choice').count()) await M.locator('button.choice[data-v="collector"]').click();
      await M.locator('nav.tabs').waitFor();
      await tab(M, 'me');
      await M.locator('[data-act="more"]').first().click();
      await M.locator('.sheet [data-v="admin"]').click();
      const card = M.locator('.adm', { hasText: aName }).filter({ hasText: 'Testing the report flow' });
      await card.waitFor();
      await shot(M, '11-admin');
      await card.locator('[data-a="dismiss"]').click();
      await card.waitFor({ state: 'detached' });
    });

    await step('collector blocks the creator, then unblocks', async () => {
      await B.locator('[data-act="person"]').click();
      await B.locator('.sheet [data-act="block"]').click();
      await B.locator('.sheet [data-act="doblock"]').click();
      await toast(B, new RegExp(`Blocked ${aName}`));
      await B.locator('.feed .slide').first().waitFor();
      if (await B.locator(`.slide[data-pid="${aId}"]`).count()) throw new Error('blocked profile still in feed');
      await tab(B, 'me');
      await B.locator('[data-act="more"]').first().click();
      await B.locator('.sheet [data-act="account"]').click();
      await B.locator('.sheet [data-act="unblock"]').click();
      await toast(B, /Unblocked/);
      await B.keyboard.press('Escape');
      await tab(B, 'home');
      await B.locator(`.slide[data-pid="${aId}"]`).waitFor();
    });

    await step('map shows available people', async () => {
      await tab(B, 'map');
      await B.locator(`.pin[data-pid="${aId}"]`).first().waitFor();
      await B.locator('.mrow h2', { hasText: 'available' }).waitFor();
      // Available at the city and at one more place: a pin at each.
      if ((await B.locator(`.pin[data-pid="${aId}"]`).count()) !== 2) throw new Error('expected a pin at Porto and one at Ribeira');
      await B.locator(`.mc[data-pid="${aId}"]`, { hasText: 'Porto +1' }).waitFor();
      await shot(B, '12-map');
      await B.locator(`.pin[aria-label="${aName}, Ribeira"]`).click();
      await B.locator('.pb p', { hasText: 'Available in Porto and Ribeira' }).waitFor();
      await B.locator('[data-act="back"]').first().click();
      await B.locator('.mtop h1', { hasText: 'Nearby' }).waitFor();
    });

    await step('filters and search work', async () => {
      await tab(B, 'home');
      await B.locator('[data-act="filters"]').click();
      await B.locator('.sheet [data-act="ftag"][data-v="Art"]').click();
      await B.locator('.sheet [data-act="close"]', { hasText: 'Show 1 profile' }).click();
      if ((await B.locator('.feed .slide').count()) !== 1) throw new Error('filter did not narrow feed');
      await B.locator('[data-act="filters"]').click();
      await B.locator('.sheet [data-act="fclear"]').click();
      await B.keyboard.press('Escape');
      await B.locator('[data-act="search"]').click();
      await B.locator('#q').fill('lisbon');
      await B.locator('#qres .li', { hasText: 'Maya' }).waitFor();
      await B.locator('#q').press('Escape');
    });

    await step('Pinned tab lists pinned people; the profile button unpins and pins again', async () => {
      same(await B.locator('.ftabs').first().innerText(), 'Pinned Explore Available');
      await B.locator('.ftabs [data-v="collected"]').click();
      await B.locator('.pc', { hasText: aName }).waitFor();
      same(await B.locator('.ftabs [aria-selected="true"]').innerText(), 'Pinned');
      await B.locator('.hd2', { hasText: /^\d+ pinned/ }).waitFor();
      await B.locator('.pc', { hasText: aName }).click();
      const btn = B.locator('[data-act="ctoggle"]');
      same(await btn.innerText(), 'Pinned');
      same(await btn.getAttribute('aria-pressed'), 'true');
      await btn.click();
      await toast(B, new RegExp(`Unpinned ${aName}`));
      await B.locator('[data-act="ctoggle"][aria-pressed="false"]', { hasText: 'Pin' }).waitFor();
      await B.locator('[data-act="ctoggle"]').click();
      await toast(B, new RegExp(`Pinned ${aName}`));
      await B.locator('[data-act="ctoggle"][aria-pressed="true"]', { hasText: 'Pinned' }).waitFor();
    });

    await step('sign out and back in keeps data', async () => {
      await tab(B, 'me');
      await B.locator('[data-act="more"]').first().click();
      await B.locator('.sheet [data-act="account"]').click();
      await B.locator('.sheet [data-act="signout"]').click();
      await B.locator('#a-email').waitFor();
      await B.reload();
      await B.locator('#a-email').fill(`ben${run}@example.test`);
      await B.locator('#asub').click();
      await B.locator('#a-code').waitFor();
      await B.waitForTimeout(400);
      await B.locator('#a-code').fill('000000');
      await B.locator('#aerr', { hasText: 'isn’t right' }).waitFor();
      await B.locator('#a-code').fill(await lastCode(`ben${run}@example.test`));
      await B.locator('.feed .slide').first().waitFor();
      await tab(B, 'me');
      await B.locator('.rowb', { hasText: /₿0\.00005(?!\d)/ }).waitFor();
    });

    await step('session survives a reload', async () => {
      await A.reload();
      await A.locator('nav.tabs').waitFor();
    });

    await step('creator deletes a post from their timeline', async () => {
      await tab(A, 'me');
      const before = await A.locator('.post').count();
      const post = A.locator('.post', { hasText: 'Hello from Porto.' });
      await post.locator('[data-act="pdel"]').click();
      await post.locator('[data-act="pdel"]', { hasText: 'Tap again to delete' }).click();
      await toast(A, /Post deleted/);
      await A.waitForFunction((n) => document.querySelectorAll('.post').length === n - 1, before);
      await A.locator('.hd2', { hasText: '0 public, 1 premium' }).waitFor();
    });

    await step('collector deletes their account', async () => {
      await B.locator('[data-act="more"]').first().click();
      await B.locator('.sheet [data-act="account"]').click();
      await B.locator('.sheet [data-act="delopen"]').click();
      await B.locator('#dconf').fill('DELETE');
      await B.locator('#dgo').click();
      await toast(B, /deleted/);
      await B.locator('#a-email').waitFor();
      await B.reload();
      await B.locator('#a-email').waitFor();
    });

    await step('on notched phones media runs behind the status bar, controls stay clear', async () => {
      const cdp = await A.context().newCDPSession(A);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } });
      try {
        await A.locator('nav.tabs [data-v="me"]').click();
        await A.locator('.nrow').waitFor();
        const cov = await A.locator('.cov').boundingBox(), more = await A.locator('.cov .ib.fl').boundingBox(), tabs = await A.locator('nav.tabs').boundingBox(), vh = A.viewportSize().height;
        if (cov.y !== 0 || cov.height !== 210 + 47) throw new Error('cover does not run behind the status bar ' + JSON.stringify(cov));
        if (more.y < 47) throw new Error('more button is under the status bar ' + JSON.stringify(more));
        if (Math.round(tabs.y + tabs.height) !== vh || tabs.height !== 62 + 34) throw new Error('tab bar does not clear the home indicator ' + JSON.stringify(tabs));
        await A.locator('nav.tabs [data-v="home"]').click();
        await A.locator('.hd.dash').waitFor();
        const hb = await A.locator('.hd.dash .ib').first().boundingBox();
        if (hb.y < 47) throw new Error('Home header buttons are under the status bar ' + JSON.stringify(hb));
        await shot(A, '12b-notch-home');
      } finally {
        await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: {} });
        await cdp.detach();
      }
      const cdpM = await M.context().newCDPSession(M);
      await cdpM.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } });
      try {
        await tab(M, 'home');
        await M.locator('.feed .slide').first().waitFor();
        const md = await M.locator('.feed .slide .md').first().boundingBox(), top = await M.locator('.topb').boundingBox();
        if (md.y !== 0) throw new Error('feed media does not start at the top edge ' + JSON.stringify(md));
        if (top.y < 47) throw new Error('feed tabs are under the status bar ' + JSON.stringify(top));
        await shot(M, '12c-notch-feed');
      } finally {
        await cdpM.send('Emulation.setSafeAreaInsetsOverride', { insets: {} });
        await cdpM.detach();
      }
    });

    await step('desktop layout centers the phone column', async () => {
      await M.goto(BASE);
      await M.locator('nav.tabs').waitFor();
      const box = await M.locator('#app').boundingBox();
      if (!(box.width <= 440 && box.x > 300)) throw new Error('unexpected desktop layout ' + JSON.stringify(box));
      await shot(M, '13-desktop');
    });
  } catch (e) {
    problems.push('step failed: ' + e.message.split('\n')[0]);
    await shot(A, 'fail-A').catch(() => {});
    await shot(B, 'fail-B').catch(() => {});
    await shot(M, 'fail-M').catch(() => {});
  } finally {
    await browser.close();
  }
  console.log(`\n${steps} steps run`);
  if (problems.length) {
    console.log('PROBLEMS:\n' + [...new Set(problems)].map((p) => ' - ' + p).join('\n'));
    process.exit(1);
  }
  console.log('E2E passed with no console errors');
})();
