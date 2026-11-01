// Captures real footage of Lock In for the promo video: stills (2x) and screen recordings of the
// extension running in Chrome for Testing. Output goes straight into launch-film's assets.
//
//   cd tools && node capture.mjs [outDir] [--portrait]
//
// --portrait records a 540x960 window at 2x (1080x1920 frames) for the 9:16 cut; the dashboard and
// the lock screen both switch to their narrow layouts.

import puppeteer from 'puppeteer-core';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME } from './chrome-path.mjs';
import { hashPassword } from '../extension/lib/password.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../extension');
const args = process.argv.slice(2);
const PORTRAIT = args.includes('--portrait');
const OUT = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(here, 'shots/capture'));
const VW = PORTRAIT ? 540 : 1920;
const VH = PORTRAIT ? 960 : 1080;
const CLIP_DPR = PORTRAIT ? 2 : 1;
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('·', ...a);

const profile = mkdtempSync(path.join(os.tmpdir(), 'lockin-capture-'));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  userDataDir: profile,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--hide-scrollbars', '--force-color-profile=srgb'],
  defaultViewport: { width: VW, height: VH, deviceScaleFactor: CLIP_DPR },
});

// Record a clip and convert it to a 60fps H.264 mp4 that Remotion can seek precisely.
async function record(page, name, fn) {
  const webm = path.join(OUT, `${name}.webm`);
  const rec = await page.screencast({ path: webm });
  await sleep(300);
  await fn();
  await rec.stop();
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-r', '60', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '16', path.join(OUT, `${name}.mp4`)]);
  rmSync(webm);
  log('clip', name);
}
async function still(page, name, opts = {}) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), ...opts });
  log('still', name);
}
const light = (p) => p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

try {
  const dashTarget = await browser.waitForTarget((t) => t.url().includes('/dashboard/dashboard.html'), { timeout: 15000 });
  const base = `chrome-extension://${new URL(dashTarget.url()).host}`;
  const dash = await dashTarget.page();
  await light(dash);
  await dash.waitForSelector('#setup[open]');
  await dash.setViewport({ width: VW, height: VH, deviceScaleFactor: CLIP_DPR });
  await still(dash, 'setup');

  // ---- Seed 30 days of believable browsing + today's state ----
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
    const day = (back, startH, endH) => {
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
      const r = day(back, weekend ? 10 : 7.5, weekend ? 23.5 : 23);
      out['s:' + k] = r.ses;
      out['t:' + k] = r.t;
      out['o:' + k] = r.o;
    }
    // Today: YouTube already over its 30m limit, the others under theirs.
    const k = keyOf(new Date());
    out['t:' + k] = { 0: 31 * 60 + 12, 1: 9 * 60 + 40, 2: 12 * 60 + 5, 3: 48 * 60, 4: 22 * 60 };
    const { settings } = await chrome.storage.local.get('settings');
    out.settings = { ...(settings || {}), pw, limits: { 'youtube.com': 30, 'x.com': 15 } };
    await chrome.storage.local.set(out);
  }, pw);
  await dash.reload();
  await dash.waitForSelector('#setup');
  await dash.evaluate(() => document.querySelector('#setup').open && document.querySelector('#setup').close());

  // ---- Dashboard stills ----
  await dash.setViewport({ width: VW, height: VH, deviceScaleFactor: 2 });
  await dash.click('[data-range="yesterday"]');
  await dash.waitForSelector('.lane');
  await sleep(800);
  await still(dash, 'dash-yesterday');
  await still(dash, 'dash-yesterday-full', { fullPage: true });
  const strip = await dash.$('.timecard');
  await strip.screenshot({ path: path.join(OUT, 'dash-timecard.png') });
  await dash.click('[data-range="7d"]');
  await dash.waitForSelector('.days');
  await sleep(800);
  await strip.screenshot({ path: path.join(OUT, 'dash-7d-card.png') });
  await (await dash.$('.grid')).screenshot({ path: path.join(OUT, 'dash-sites-limits.png') });
  await dash.click('.site');
  await dash.waitForSelector('#detail .mini');
  await sleep(600);
  await (await dash.$('.grid .panel')).screenshot({ path: path.join(OUT, 'dash-site-detail.png') });
  await dash.click('.site');
  await dash.click('[data-range="today"]');
  await sleep(800);
  await (await dash.$('#limits-panel')).screenshot({ path: path.join(OUT, 'dash-limits.png') });
  await (await dash.$('.settings')).screenshot({ path: path.join(OUT, 'dash-settings.png') });
  log('dashboard stills');

  // ---- Clip: adding a limit ----
  await dash.setViewport({ width: VW, height: VH, deviceScaleFactor: CLIP_DPR });
  await dash.evaluate(() => document.querySelector('#limits-panel').scrollIntoView({ block: 'center' }));
  await sleep(500);
  await record(dash, 'clip-add-limit', async () => {
    await sleep(600);
    await dash.click('#limit-domain');
    await dash.type('#limit-domain', 'instagram.com', { delay: 70 });
    await sleep(300);
    await dash.click('#limit-m', { clickCount: 3 });
    await dash.type('#limit-m', '20', { delay: 120 });
    await sleep(400);
    await dash.click('#add-limit button[type=submit]');
    await sleep(1800);
  });

  // ---- Popup ----
  const pop = await browser.newPage();
  await light(pop);
  await pop.setViewport({ width: 340, height: 470, deviceScaleFactor: 3 });
  await pop.goto(`${base}/popup/popup.html`);
  await sleep(900);
  await still(pop, 'popup');
  await pop.close();

  // ---- Friction dialog on Remove ----
  await dash.setViewport({ width: VW, height: VH, deviceScaleFactor: 2 });
  await dash.click('.limit [data-remove]');
  await dash.waitForSelector('#friction[open]');
  await sleep(1200);
  await still(dash, 'dash-friction-1');
  await dash.click('#fr-no');

  // ---- The lock, on YouTube ----
  // Start under the limit so the page loads normally, then cross it on camera.
  await dash.evaluate(async () => {
    const d = new Date();
    const k = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    const s = await chrome.storage.local.get('t:' + k);
    await chrome.storage.local.set({ ['t:' + k]: { ...s['t:' + k], 0: 29 * 60 } });
    await chrome.runtime.sendMessage({ type: 'refresh' });
  });
  const yt = await browser.newPage();
  await yt.setViewport({ width: VW, height: VH, deviceScaleFactor: CLIP_DPR });
  await yt.goto('https://www.youtube.com/@YouTube/videos', { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
  // Cookie consent: take the privacy-preserving choice so the page behind the lock is the real grid.
  const rejected = await yt.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => /^\s*Reject all\s*$/i.test(x.innerText || x.getAttribute('aria-label') || ''));
    b?.click();
    return !!b;
  });
  if (rejected) await yt.waitForNetworkIdle({ idleTime: 800, timeout: 20000 }).catch(() => {});
  const landed = new URL(yt.url()).hostname;
  log('youtube landed on', landed, rejected ? '(rejected cookies)' : '');
  await sleep(2500);
  await yt.bringToFront();
  await still(yt, 'youtube-before');
  const overLimit = () =>
    dash.evaluate(async () => {
      const d = new Date();
      const k = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
      const s = await chrome.storage.local.get('t:' + k);
      await chrome.storage.local.set({ ['t:' + k]: { ...s['t:' + k], 0: 30 * 60 + 4 } });
      await chrome.runtime.sendMessage({ type: 'refresh' });
    });
  await record(yt, 'clip-lock-slam', async () => {
    await sleep(1500);
    await overLimit();
    await yt.waitForSelector('lock-in-overlay');
    await sleep(3500);
  });
  await yt.setViewport({ width: VW, height: VH, deviceScaleFactor: 2 });
  await sleep(500);
  await still(yt, 'lock-main');

  // ---- Clip: the cancel button playing hide and seek ----
  await yt.setViewport({ width: VW, height: VH, deviceScaleFactor: CLIP_DPR });
  await yt.reload({ waitUntil: 'domcontentloaded' });
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'));
  await record(yt, 'clip-hunt', async () => {
    await sleep(14000);
  });

  // ---- Clip: catch it, then the 5 steps ----
  const onState = () => yt.waitForFunction(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway').dataset.state === 'on', { timeout: 8000 });
  const center = (sel) =>
    yt.evaluate((sel) => {
      const r = document.querySelector('lock-in-overlay').shadowRoot.querySelector(sel).getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, sel);
  await yt.reload({ waitUntil: 'domcontentloaded' });
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'));
  await record(yt, 'clip-steps', async () => {
    await onState();
    await sleep(500);
    const c = await center('.runaway');
    await yt.mouse.click(c.x, c.y);
    for (let n = 0; n < 5; n++) {
      await yt.waitForFunction(() => !document.querySelector('lock-in-overlay').shadowRoot.querySelector('[data-act="next"]').disabled, { timeout: 9000 });
      await sleep(400);
      const b = await center('[data-act="next"]');
      await yt.mouse.click(b.x, b.y);
    }
    await sleep(700);
    await yt.keyboard.type('letmeout', { delay: 90 });
    await yt.keyboard.press('Enter');
    await sleep(2600);
  });

  // ---- Stills of each step (2x) ----
  await yt.setViewport({ width: VW, height: VH, deviceScaleFactor: 2 });
  await yt.reload({ waitUntil: 'domcontentloaded' });
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'));
  await onState();
  await sleep(300);
  await still(yt, 'lock-hunt-visible');
  let c = await center('.runaway');
  await yt.mouse.click(c.x, c.y);
  for (let n = 0; n < 5; n++) {
    await sleep(350);
    await still(yt, `step-${n + 1}`);
    await yt.waitForFunction(() => !document.querySelector('lock-in-overlay').shadowRoot.querySelector('[data-act="next"]').disabled, { timeout: 9000 });
    c = await center('[data-act="next"]');
    await yt.mouse.click(c.x, c.y);
  }
  await sleep(300);
  await yt.keyboard.type('nope');
  await yt.keyboard.press('Enter');
  await sleep(2200);
  await still(yt, 'password-wrong');

  // ---- Extension button, then the "no more extensions" lock ----
  await yt.reload({ waitUntil: 'domcontentloaded' });
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'));
  await sleep(1200);
  await still(yt, 'lock-with-extend');
  c = await center('[data-act="extend"]');
  await yt.setViewport({ width: VW, height: VH, deviceScaleFactor: CLIP_DPR });
  await yt.reload({ waitUntil: 'domcontentloaded' });
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'));
  await record(yt, 'clip-extend', async () => {
    await sleep(1200);
    const e = await center('[data-act="extend"]');
    await yt.mouse.click(e.x, e.y);
    await yt.waitForFunction(() => !document.querySelector('lock-in-overlay'), { timeout: 8000 });
    await sleep(1800);
  });
  // Burn the 15 minutes: it locks again, with no extension on offer.
  await dash.evaluate(async () => {
    const d = new Date();
    const k = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    const s = await chrome.storage.local.get('t:' + k);
    await chrome.storage.local.set({ ['t:' + k]: { ...s['t:' + k], 0: 46 * 60 } });
    await chrome.runtime.sendMessage({ type: 'refresh' });
  });
  await yt.waitForSelector('lock-in-overlay', { timeout: 10000 });
  await yt.setViewport({ width: VW, height: VH, deviceScaleFactor: 2 });
  await sleep(1500);
  await still(yt, 'lock-no-extend');
} catch (e) {
  console.error('ERROR', e);
  process.exitCode = 1;
} finally {
  await Promise.race([browser.close(), sleep(5000)]);
  browser.process()?.kill('SIGKILL');
  rmSync(profile, { recursive: true, force: true });
}
