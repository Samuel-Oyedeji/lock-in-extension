// Generates the Chrome Web Store images at the exact sizes the store asks for:
//   store/images/screenshot-1..5.jpg   1280x800, no alpha
//   store/images/promo-small.jpg       440x280 small promo tile
//   store/images/promo-marquee.jpg     1400x560 marquee
//   store/images/store-icon-128.png    128x128 with the 96x96 artwork the store recommends
//
//   cd tools && node store-assets.mjs
//
// The lock screen is shown over a stand-in "video feed" page served locally (youtube.com is pointed at it),
// so no real site's content or branding ends up in the listing.

import puppeteer from 'puppeteer-core';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME } from './chrome-path.mjs';
import { hashPassword } from '../extension/lib/password.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../extension');
const OUT = path.resolve(here, '../store/images');
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = 1280;
const H = 800;
const tmp = mkdtempSync(path.join(os.tmpdir(), 'lockin-store-'));

// ---- a local HTTPS "feed" to sit behind the lock screen ----
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem')], { stdio: 'ignore' });
const hues = [12, 200, 140, 280, 40, 330, 180, 90, 250, 20, 160, 300];
const FEED = `<!doctype html><title>Feed</title><body style="margin:0;font:14px system-ui;background:#f6f6f6">
  <div style="height:56px;background:#fff;border-bottom:1px solid #e5e5e5;display:flex;align-items:center;gap:16px;padding:0 24px">
    <div style="width:90px;height:20px;border-radius:4px;background:#d33"></div>
    <div style="flex:1;max-width:560px;height:36px;border-radius:18px;background:#f0f0f0;margin:0 auto"></div></div>
  <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:20px;padding:24px">
  ${hues.map((h) => `<div><div style="aspect-ratio:16/9;border-radius:12px;background:linear-gradient(135deg,hsl(${h} 70% 60%),hsl(${h + 40} 70% 40%))"></div>
    <div style="height:12px;width:85%;background:#ddd;border-radius:6px;margin-top:10px"></div>
    <div style="height:10px;width:55%;background:#e6e6e6;border-radius:5px;margin-top:8px"></div></div>`).join('')}
  </div></body>`;
const server = https.createServer({ key: readFileSync(path.join(tmp, 'key.pem')), cert: readFileSync(path.join(tmp, 'cert.pem')) }, (req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(FEED);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  userDataDir: path.join(tmp, 'profile'),
  args: [
    `--disable-extensions-except=${EXT}`,
    `--load-extension=${EXT}`,
    '--no-first-run',
    '--hide-scrollbars',
    '--force-color-profile=srgb',
    '--ignore-certificate-errors',
    `--host-resolver-rules=MAP www.youtube.com 127.0.0.1:${PORT},MAP youtube.com 127.0.0.1:${PORT}`,
  ],
  defaultViewport: { width: W, height: H, deviceScaleFactor: 1 },
});
const light = (p) => p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
const shot = (page, name) => page.screenshot({ path: path.join(OUT, name), type: 'jpeg', quality: 92 });

try {
  const dashTarget = await browser.waitForTarget((t) => t.url().includes('/dashboard/dashboard.html'), { timeout: 15000 });
  const dash = await dashTarget.page();
  await light(dash);
  await dash.waitForSelector('#setup[open]');

  // ---- 30 days of believable browsing; today YouTube is just over its 30m limit ----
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
    for (let back = 1; back <= 30; back++) {
      const d = new Date();
      d.setDate(d.getDate() - back);
      const k = keyOf(d);
      const weekend = d.getDay() === 0 || d.getDay() === 6;
      const ses = [];
      const t = {};
      const o = {};
      let clock = Math.floor((weekend ? 10 : 7.5) * 3600 + rnd() * 1800);
      let end = 0;
      while (clock < (weekend ? 23.5 : 23) * 3600) {
        const i = pick();
        const dur = Math.floor(40 + rnd() * (i === 0 ? 2100 : i < 3 ? 1300 : 900));
        ses.push(i, clock - end, dur);
        end = clock + dur;
        t[i] = (t[i] || 0) + dur;
        o[i] = (o[i] || 0) + Math.floor(dur * (2 + rnd() * 3));
        clock = end + Math.floor(rnd() * (rnd() < 0.2 ? 3600 : 900));
      }
      out['s:' + k] = ses;
      out['t:' + k] = t;
      out['o:' + k] = o;
    }
    const k = keyOf(new Date());
    out['t:' + k] = { 0: 31 * 60 + 12, 1: 9 * 60 + 40, 2: 12 * 60 + 5, 3: 48 * 60, 4: 22 * 60 };
    const { settings } = await chrome.storage.local.get('settings');
    out.settings = {
      ...(settings || {}),
      pw,
      limits: { 'youtube.com': 30, 'x.com': 15, 'instagram.com': 20, 'reddit.com': 0 },
      weekdays: { 'instagram.com': true },
    };
    await chrome.storage.local.set(out);
    localStorage.setItem('incognitoDismissed', '1');
  }, pw);
  await dash.reload();
  await dash.waitForSelector('#setup');
  await dash.evaluate(() => document.querySelector('#setup').open && document.querySelector('#setup').close());

  // ---- 1. The lock screen ----
  const yt = await browser.newPage();
  await light(yt);
  await yt.bringToFront();
  await yt.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded' });
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'), { timeout: 15000 });
  // Wait until the runaway cancel button is hidden, so the card reads cleanly.
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway')?.dataset.state === 'off', { timeout: 10000 }).catch(() => {});
  await sleep(1200);
  await shot(yt, 'screenshot-1-lock.jpg');

  // ---- 4. Step 4 of the cancel flow ----
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway')?.dataset.state === 'on', { timeout: 15000 });
  await yt.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway').click());
  for (let n = 0; n < 3; n++) {
    await yt.waitForFunction(() => !document.querySelector('lock-in-overlay').shadowRoot.querySelector('[data-act="next"]')?.disabled, { timeout: 10000 });
    await yt.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('[data-act="next"]').click());
  }
  await sleep(1500);
  await shot(yt, 'screenshot-4-friction.jpg');
  await yt.close();

  // ---- 2. Yesterday's punch card ----
  await dash.bringToFront();
  await dash.click('[data-range="yesterday"]');
  await dash.waitForSelector('.lane');
  await sleep(900);
  await shot(dash, 'screenshot-2-dashboard.jpg');

  // ---- 3. Last 7 days, sites and limits ----
  await dash.click('[data-range="7d"]');
  await dash.waitForSelector('.days');
  await sleep(600);
  await dash.click('.site');
  await dash.waitForSelector('#detail .mini');
  await sleep(600);
  await dash.evaluate(() => window.scrollTo(0, document.querySelector('.grid').getBoundingClientRect().top + scrollY - 24));
  await sleep(400);
  await shot(dash, 'screenshot-3-sites-limits.jpg');

  // ---- 5. Settings: sync, export, password reset ----
  await dash.click('#sync');
  await dash.waitForFunction(() => /Sync is on/.test(document.querySelector('#sync-msg').textContent), { timeout: 5000 });
  await dash.evaluate(() => (document.querySelector('#sync-msg').textContent = ''));
  // Show the header and Settings on their own for this shot.
  await dash.evaluate(() => {
    for (const el of document.querySelectorAll('.timecard, .grid')) el.style.display = 'none';
    document.querySelector('.settings').style.marginTop = '0';
    window.scrollTo(0, 0);
  });
  await sleep(400);
  await shot(dash, 'screenshot-5-settings.jpg');

  // ---- Promo tiles and store icon ----
  const art = await browser.newPage();
  const tile = (w, h, big) => `<!doctype html><html><head><style>
    body { margin:0; width:${w}px; height:${h}px; overflow:hidden; display:flex; align-items:center; gap:${big ? 64 : 0}px;
      padding:0 ${big ? 90 : 34}px; box-sizing:border-box; font-family:'DIN Condensed','Arial Narrow',sans-serif; color:#1b2e4b;
      background: repeating-linear-gradient(to bottom, transparent 0 ${big ? 39 : 27}px, rgba(27,46,75,.08) ${big ? 39 : 27}px ${big ? 40 : 28}px), #e3ebe1; }
    .mark { font-weight:700; font-size:${big ? 26 : 17}px; letter-spacing:.1em; margin-bottom:${big ? 18 : 10}px; }
    .mark::before { content:''; display:inline-block; width:${big ? 13 : 9}px; height:${big ? 13 : 9}px; background:#c8342b; border-radius:2px; margin:0 ${big ? 10 : 7}px ${big ? 4 : 3}px 0; vertical-align:middle; }
    h1 { margin:0; font-weight:700; font-size:${big ? 92 : 46}px; line-height:.9; text-transform:uppercase; }
    p { margin:${big ? 22 : 12}px 0 0; font:500 ${big ? 26 : 15}px/1.3 -apple-system,system-ui,sans-serif; color:#55657a; }
    .stamp { flex:none; padding:${big ? '16px 22px 6px' : '8px 12px 2px'}; border:${big ? 6 : 4}px solid #c8342b; outline:${big ? 3 : 2}px solid #c8342b;
      outline-offset:${big ? 5 : 3}px; border-radius:8px; color:#c8342b; font-weight:700; font-size:${big ? 76 : 30}px; letter-spacing:.1em;
      transform:rotate(-9deg); opacity:.9; }
    .copy { flex:1; }
    ${big ? '' : '.stamp { position:absolute; right:22px; bottom:22px; }'}
  </style></head><body><div class="copy"><div class="mark">LOCK IN</div><h1>Bro, you have<br>to lock in.</h1>
    <p>${big ? 'Track the time you actually spend on each site.<br>Set daily limits that really lock.' : 'Daily site limits that really lock.'}</p></div>
    <div class="stamp">LOCKED</div></body></html>`;
  await art.setViewport({ width: 440, height: 280, deviceScaleFactor: 1 });
  await art.setContent(tile(440, 280, false));
  await art.screenshot({ path: path.join(OUT, 'promo-small.jpg'), type: 'jpeg', quality: 95 });
  await art.setViewport({ width: 1400, height: 560, deviceScaleFactor: 1 });
  await art.setContent(tile(1400, 560, true));
  await art.screenshot({ path: path.join(OUT, 'promo-marquee.jpg'), type: 'jpeg', quality: 95 });
  const icon = readFileSync(path.join(EXT, 'icons/icon128.png')).toString('base64');
  await art.setViewport({ width: 128, height: 128, deviceScaleFactor: 1 });
  await art.setContent(`<style>html,body{margin:0;background:transparent}</style><img src="data:image/png;base64,${icon}" width="96" height="96" style="margin:16px">`);
  await art.screenshot({ path: path.join(OUT, 'store-icon-128.png'), omitBackground: true });
  console.log('store images written to', OUT);
} finally {
  await Promise.race([browser.close(), sleep(5000)]);
  browser.process()?.kill('SIGKILL');
  server.close();
  rmSync(tmp, { recursive: true, force: true });
}
