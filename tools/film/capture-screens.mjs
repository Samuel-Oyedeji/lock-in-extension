// Captures the real Lock In screens the fly-over film is built from: the extension runs in Chrome for
// Testing with the same seeded history as capture.mjs, and every piece is saved at 2x, most of them
// alone on a transparent background so the film can lift them off the page.
//
//   cd tools && node film/capture-screens.mjs
//
// Output: tools/shots/film/screens/*.png and screens.json (each piece's CSS size).

import puppeteer from 'puppeteer-core';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME } from '../chrome-path.mjs';
import { hashPassword } from '../../extension/lib/password.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../../extension');
const OUT = path.resolve(here, '../shots/film/screens');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('·', ...a);
const meta = {};

// A neutral stand-in for a video site behind the lock: the overlay blurs it to coloured blocks anyway.
const SITE = `<!doctype html><html><head><title>Watch</title><style>
  html,body{margin:0;background:#262b35;font-family:system-ui}
  header{height:56px;display:flex;align-items:center;gap:16px;padding:0 24px}
  header i{display:block;height:20px;border-radius:10px;background:#4a5262}
  main{display:grid;grid-template-columns:repeat(4,1fr);gap:22px;padding:24px}
  figure{margin:0} figure div{aspect-ratio:16/9;border-radius:12px}
  figure p{height:12px;margin:12px 0 0;border-radius:6px;background:#4a5262;width:80%}
  figure p+p{width:50%;background:#3a414f}
</style></head><body><header><i style="width:110px;background:#b33a33"></i><i style="width:420px;margin-left:200px"></i></header><main>
${['#7a3b34', '#2f4f86', '#3c7a57', '#6b4b8f', '#a86a12', '#2c7d84', '#8f3f5c', '#4b6b2a', '#3d5a99', '#9a5a2c', '#5a3f7a', '#2f6f60']
  .map((c) => `<figure><div style="background:${c}"></div><p></p><p></p></figure>`)
  .join('')}</main></body></html>`;
const server = http.createServer((q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end(SITE));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

const profile = mkdtempSync(path.join(os.tmpdir(), 'lockin-film-'));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  userDataDir: profile,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--hide-scrollbars', '--force-color-profile=srgb'],
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
});
const light = (p) => p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

// Screenshot one element alone on transparency: everything else is hidden, the page background cleared.
async function alone(page, handle, name, { pad = 0, prep } = {}) {
  await page.evaluate(
    (el) => {
      const s = document.createElement('style');
      s.id = '__alone';
      s.textContent = `html,body{background:transparent!important} body *{visibility:hidden!important} .__keep,.__keep *{visibility:visible!important}`;
      document.head.append(s);
      el.classList.add('__keep');
      for (let p = el.parentElement; p; p = p.parentElement) p.style.setProperty('background', 'transparent', 'important');
    },
    handle,
  );
  if (prep) await prep();
  const box = await handle.boundingBox();
  await page.screenshot({
    path: path.join(OUT, `${name}.png`),
    omitBackground: true,
    clip: { x: box.x - pad, y: box.y - pad, width: box.width + pad * 2, height: box.height + pad * 2 },
    captureBeyondViewport: true,
  });
  meta[name] = { w: Math.round(box.width), h: Math.round(box.height), pad };
  await page.evaluate((el) => {
    document.querySelector('#__alone')?.remove();
    el.classList.remove('__keep');
    for (let p = el.parentElement; p; p = p.parentElement) p.style.removeProperty('background');
  }, handle);
  log(name, meta[name].w + 'x' + meta[name].h);
}
async function shot(handle, name) {
  const box = await handle.boundingBox();
  await handle.screenshot({ path: path.join(OUT, `${name}.png`) });
  meta[name] = { w: Math.round(box.width), h: Math.round(box.height), pad: 0 };
  log(name, meta[name].w + 'x' + meta[name].h);
}

try {
  const dashTarget = await browser.waitForTarget((t) => t.url().includes('/dashboard/dashboard.html'), { timeout: 15000 });
  const base = `chrome-extension://${new URL(dashTarget.url()).host}`;
  const dash = await dashTarget.page();
  await light(dash);
  await dash.waitForSelector('#setup[open]');

  // ---- Same seeded history as capture.mjs, plus a blocked site and a weekdays-only limit ----
  const pw = await hashPassword('lockin123');
  await dash.evaluate(async (pw) => {
    const keyOf = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    const sites = ['youtube.com', 'x.com', 'instagram.com', 'github.com', 'docs.google.com', 'reddit.com', 'chatgpt.com', 'mail.google.com', 'notion.so', 'linkedin.com', 'figma.com', 'news.ycombinator.com'];
    const weight = [9, 6, 5, 4, 3, 3, 3, 2, 2, 1.5, 1.5, 1];
    const wsum = weight.reduce((a, b) => a + b, 0);
    let seed = 42;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const pick = () => {
      let r = rnd() * wsum;
      for (let i = 0; i < sites.length; i++) if ((r -= weight[i]) <= 0) return i;
      return 0;
    };
    const out = { dom: sites };
    const day = (startH, endH) => {
      const ses = [];
      const t = {};
      const o = {};
      let clock = Math.floor(startH * 3600 + rnd() * 1800);
      let end = 0;
      while (clock < endH * 3600) {
        const i = pick();
        const dur = Math.floor(40 + rnd() * (i === 0 ? 2100 : i < 3 ? 1300 : 900));
        ses.push(i, clock - end, dur);
        end = clock + dur;
        t[i] = (t[i] || 0) + dur;
        o[i] = (o[i] || 0) + Math.floor(dur * (2 + rnd() * 3));
        clock = end + Math.floor(rnd() * (rnd() < 0.2 ? 3600 : 900));
      }
      return { ses, t, o };
    };
    for (let back = 1; back <= 30; back++) {
      const d = new Date();
      d.setDate(d.getDate() - back);
      const k = keyOf(d);
      const weekend = d.getDay() === 0 || d.getDay() === 6;
      const r = day(weekend ? 10 : 7.5, weekend ? 23.5 : 23);
      out['s:' + k] = r.ses;
      out['t:' + k] = r.t;
      out['o:' + k] = r.o;
    }
    const k = keyOf(new Date());
    // Today's sessions too, so the popup and today's lanes aren't empty.
    const r = day(8, 15);
    out['s:' + k] = r.ses;
    out['o:' + k] = r.o;
    out['t:' + k] = { 0: 31 * 60 + 12, 1: 4 * 60, 2: 12 * 60 + 5, 3: 48 * 60, 4: 22 * 60, 5: 14 * 60 };
    const { settings } = await chrome.storage.local.get('settings');
    out.settings = {
      ...(settings || {}),
      pw,
      limits: { 'youtube.com': 30, 'instagram.com': 20, 'x.com': 0, 'reddit.com': 25 },
      weekdays: { 'instagram.com': true },
    };
    await chrome.storage.local.set(out);
    await chrome.runtime.sendMessage({ type: 'refresh' });
  }, pw);
  await dash.reload();
  await dash.waitForSelector('#setup');
  await dash.evaluate(() => document.querySelector('#setup').open && document.querySelector('#setup').close());
  await sleep(600);

  // ---- Dashboard pieces ----
  await dash.click('[data-range="yesterday"]');
  await dash.waitForSelector('.lane');
  await sleep(900);
  meta.heroYesterday = await dash.$eval('#hero', (e) => e.innerHTML);
  meta.subYesterday = await dash.$eval('#sub', (e) => e.innerHTML);
  await shot(await dash.$('.timecard'), 'timecard-yesterday');
  await alone(dash, await dash.$('#strip'), 'strip-yesterday', { pad: 0 });
  await alone(dash, await dash.$('.top .wordmark'), 'wordmark', { pad: 6 });
  await alone(dash, await dash.$('.top-right'), 'topright', { pad: 6 });
  await dash.click('[data-range="7d"]');
  await dash.waitForSelector('.days');
  await sleep(900);
  meta.hero7d = await dash.$eval('#hero', (e) => e.innerHTML);
  await shot(await dash.$('.timecard'), 'timecard-7d');
  await alone(dash, await dash.$('#strip'), 'strip-7d', { pad: 0 });
  await dash.click('[data-range="today"]');
  await sleep(900);
  // Tall enough that every panel is inside the viewport (element clips outside it come back empty).
  await dash.setViewport({ width: 1440, height: await dash.evaluate(() => document.documentElement.scrollHeight), deviceScaleFactor: 2 });
  await sleep(500);
  await shot(await dash.$('#sites').then((h) => h.evaluateHandle((e) => e.closest('.panel'))), 'panel-sites');
  await shot(await dash.$('#limits-panel'), 'panel-limits');
  await shot(await dash.$('#hours').then((h) => h.evaluateHandle((e) => e.closest('.panel'))), 'panel-hours');
  const limits = await dash.$$('#limits > li');
  for (let i = 0; i < limits.length; i++) await alone(dash, limits[i], `limit-${i}`, { pad: 0 });
  meta.limitNames = await dash.$$eval('#limits > li', (els) => els.map((e) => e.innerText.split('\n')[0]));
  const sites = await dash.$$('#sites .site');
  for (let i = 0; i < Math.min(4, sites.length); i++) await alone(dash, sites[i], `site-${i}`, { pad: 0 });
  meta.siteNames = await dash.$$eval('#sites .site', (els) => els.slice(0, 4).map((e) => e.innerText.split('\n')[0]));
  await alone(dash, await dash.$('#store'), 'store-pill', { pad: 0 });
  meta.store = await dash.$eval('#store', (e) => e.innerText);

  // ---- Popup ----
  const pop = await browser.newPage();
  await light(pop);
  await pop.setViewport({ width: 340, height: 600, deviceScaleFactor: 3 });
  await pop.goto(`${base}/popup/popup.html`);
  await sleep(1200);
  const popH = await pop.evaluate(() => Math.ceil(document.querySelector('#open').getBoundingClientRect().bottom + 14));
  await pop.setViewport({ width: 340, height: popH, deviceScaleFactor: 3 });
  await sleep(300);
  await pop.screenshot({ path: path.join(OUT, 'popup.png') });
  meta.popup = { w: 340, h: popH, pad: 0 };
  log('popup', 340 + 'x' + popH);
  await pop.close();

  // ---- The lock, on a stand-in site at 127.0.0.1 ----
  await dash.evaluate(async () => {
    const d = new Date();
    const k = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    const s = await chrome.storage.local.get(['dom', 'settings', 't:' + k]);
    const dom = [...s.dom, '127.0.0.1'];
    const t = { ...s['t:' + k], [dom.length - 1]: 31 * 60 + 12 };
    await chrome.storage.local.set({ dom, ['t:' + k]: t, settings: { ...s.settings, limits: { ...s.settings.limits, '127.0.0.1': 30 } } });
    await chrome.runtime.sendMessage({ type: 'refresh' });
  });
  const site = await browser.newPage();
  await site.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await site.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await site.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'), { timeout: 15000 });
  await sleep(1500);
  const R = (sel) => site.evaluateHandle((sel) => document.querySelector('lock-in-overlay').shadowRoot.querySelector(sel), sel);
  // Show the site's real name for the film.
  await site.evaluate(() => {
    const e = document.querySelector('lock-in-overlay').shadowRoot.querySelector('.eyebrow');
    e.textContent = e.textContent.replace('127.0.0.1', 'youtube.com');
  });
  const hostStyle = (css) =>
    site.evaluate((css) => {
      const r = document.querySelector('lock-in-overlay').shadowRoot;
      let s = r.querySelector('#__film');
      if (!s) r.append((s = Object.assign(document.createElement('style'), { id: '__film' })));
      s.textContent = css;
    }, css);
  // The page behind the lock, card hidden (the film lifts the card off it).
  await hostStyle('.card,.runaway{visibility:hidden!important}');
  await site.screenshot({ path: path.join(OUT, 'lock-scene.png') });
  meta['lock-scene'] = { w: 1440, h: 900, pad: 0 };
  // Card alone: no scrim, no page, no baked shadow (the film draws its own).
  const bare = `.scrim{background:transparent!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;animation:none!important}
    .card{box-shadow:none!important} .stamp{animation:none!important}`;
  await site.evaluate(() => {
    document.documentElement.style.background = 'transparent';
    document.body.style.visibility = 'hidden';
    document.body.style.background = 'transparent';
  });
  await hostStyle(bare + '.runaway{visibility:hidden!important}');
  const cardBox = async () => (await R('.card')).boundingBox();
  let b = await cardBox();
  await site.screenshot({ path: path.join(OUT, 'lock-card.png'), omitBackground: true, clip: b });
  meta['lock-card'] = { w: Math.round(b.width), h: Math.round(b.height), pad: 0 };
  log('lock-card', meta['lock-card']);
  // The stamp alone.
  await hostStyle(bare + '.runaway,.card{visibility:hidden!important} .stamp{visibility:visible!important;mix-blend-mode:normal!important;opacity:1!important}');
  b = await (await R('.stamp')).boundingBox();
  await site.screenshot({ path: path.join(OUT, 'stamp.png'), omitBackground: true, clip: { x: b.x - 10, y: b.y - 10, width: b.width + 20, height: b.height + 20 } });
  meta.stamp = { w: Math.round(b.width + 20), h: Math.round(b.height + 20), pad: 10 };
  // The cancel button, caught while it's showing.
  await hostStyle(bare + '.card{visibility:hidden!important}');
  await site.waitForFunction(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway').dataset.state === 'on', { timeout: 8000 });
  await site.evaluate(() => {
    const r = document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway');
    r.style.transition = 'none';
  });
  b = await (await R('.runaway')).boundingBox();
  await site.screenshot({ path: path.join(OUT, 'cancel-button.png'), omitBackground: true, clip: b });
  meta['cancel-button'] = { w: Math.round(b.width), h: Math.round(b.height), pad: 0 };
  // The 5 "are you sure" steps, each caught mid-countdown.
  await hostStyle(bare + '.runaway{visibility:hidden!important}');
  await site.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway').click());
  for (let n = 0; n < 5; n++) {
    await sleep(250);
    b = await cardBox();
    await site.screenshot({ path: path.join(OUT, `step-${n + 1}.png`), omitBackground: true, clip: b });
    meta[`step-${n + 1}`] = { w: Math.round(b.width), h: Math.round(b.height), pad: 0 };
    log(`step-${n + 1}`, meta[`step-${n + 1}`]);
    await site.waitForFunction(() => !document.querySelector('lock-in-overlay').shadowRoot.querySelector('[data-act="next"]').disabled, { timeout: 9000 });
    await site.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('[data-act="next"]').click());
  }
  await sleep(300);
  b = await cardBox();
  await site.screenshot({ path: path.join(OUT, 'password.png'), omitBackground: true, clip: b });
  meta.password = { w: Math.round(b.width), h: Math.round(b.height), pad: 0 };

  writeFileSync(path.join(OUT, 'screens.json'), JSON.stringify(meta, null, 2));
  log('done →', OUT);
} catch (e) {
  console.error('ERROR', e);
  process.exitCode = 1;
} finally {
  server.close();
  await Promise.race([browser.close(), sleep(5000)]);
  browser.process()?.kill('SIGKILL');
  rmSync(profile, { recursive: true, force: true });
}
