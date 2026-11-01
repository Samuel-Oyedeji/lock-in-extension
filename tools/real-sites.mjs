// Checks the lock overlay on real, heavy sites: covers the page, stays on top, pauses media, keeps
// keyboard focus, and the full cancel flow works with the real mouse and keyboard.
// Today's usage is seeded so each site is already over its limit.
//
//   cd tools && node real-sites.mjs

import puppeteer from 'puppeteer-core';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME } from './chrome-path.mjs';
import { hashPassword } from '../extension/lib/password.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../extension');
const SHOTS = path.join(here, 'shots/real');
mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SITES = [
  ['youtube.com', 'https://www.youtube.com/'],
  ['reddit.com', 'https://www.reddit.com/r/programming/'],
  ['x.com', 'https://x.com/'],
  ['wikipedia.org', 'https://en.wikipedia.org/wiki/Procrastination'],
  ['github.com', 'https://github.com/trending'],
];

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

const profile = mkdtempSync(path.join(os.tmpdir(), 'lockin-real-'));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  userDataDir: profile,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: { width: 1400, height: 900 },
});

try {
  const dashTarget = await browser.waitForTarget((t) => t.url().includes('/dashboard/dashboard.html'), { timeout: 15000 });
  const dash = await dashTarget.page();
  await dash.waitForSelector('#setup[open]');
  const pw = await hashPassword('lockin123');
  await dash.evaluate(async (pw, sites) => {
    const d = new Date();
    const k = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    const dom = sites.map((s) => s[0]);
    const t = Object.fromEntries(dom.map((_, i) => [i, 600]));
    const limits = Object.fromEntries(dom.map((h) => [h, 5]));
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ dom, ['t:' + k]: t, settings: { ...(settings || {}), pw, limits } });
  }, pw, SITES);

  const inOverlay = (page, fn, arg) =>
    page.evaluate((src, arg) => new Function('r', 'arg', src)(document.querySelector('lock-in-overlay').shadowRoot, arg), fn, arg);
  const center = (page, sel) =>
    inOverlay(page, 'const r2 = r.querySelector(arg).getBoundingClientRect(); return { x: r2.x + r2.width / 2, y: r2.y + r2.height / 2 };', sel);

  for (const [host, url] of SITES) {
    const page = await browser.newPage();
    await page.bringToFront();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } catch (e) {
      check(`${host}: page loads`, false, e.message);
      continue;
    }
    const landed = new URL(page.url()).hostname.replace(/^www\./, '');
    if (landed !== host && !landed.endsWith('.' + host)) {
      console.log(`SKIP  ${host}: the site redirected to ${landed} (bot check or login wall), nothing to lock`);
      await page.close();
      continue;
    }
    const ok = await page
      .waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'), { timeout: 15000 })
      .then(() => true, () => false);
    check(`${host}: overlay appears on load`, ok);
    if (!ok) continue;
    await sleep(3000); // let the site finish hydrating and try to grab focus / autoplay
    const st = await page.evaluate(() => {
      const host = document.querySelector('lock-in-overlay');
      const top = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      return {
        onTop: top === host,
        covers: host.getBoundingClientRect().width >= innerWidth - 1,
        playing: [...document.querySelectorAll('video,audio')].filter((m) => !m.paused).length,
        bodyInert: document.body.inert,
        focus: host.shadowRoot.activeElement?.className || null,
        text: host.shadowRoot.querySelector('.lede').textContent,
      };
    });
    check(`${host}: overlay on top and covering`, st.onTop && st.covers);
    check(`${host}: no media playing`, st.playing === 0);
    check(`${host}: page underneath is inert`, st.bodyInert);
    check(`${host}: lock screen keeps focus`, st.focus === 'primary', st.focus);
    check(`${host}: message`, /You spent 10m on this site today, and you only wanted to spend 5m/.test(st.text), st.text);
    await page.screenshot({ path: `${SHOTS}/${host}.png` });

    // Page shortcuts must not fire: press "k" (YouTube play/pause) and "/" (search focus on many sites).
    await page.keyboard.press('k');
    await page.keyboard.press('/');
    await sleep(300);
    const after = await page.evaluate(() => ({
      playing: [...document.querySelectorAll('video,audio')].filter((m) => !m.paused).length,
      active: document.activeElement?.tagName,
    }));
    check(`${host}: site shortcuts blocked`, after.playing === 0 && after.active === 'LOCK-IN-OVERLAY', JSON.stringify(after));

    if (host !== 'youtube.com') {
      await page.close();
      continue;
    }

    // Full cancel flow with the real mouse and keyboard on YouTube.
    await page.waitForFunction(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway').dataset.state === 'on', { timeout: 6000 });
    await sleep(250);
    let c = await center(page, '[data-act="cancel"]');
    await page.mouse.click(c.x, c.y);
    for (let n = 0; n < 5; n++) {
      await sleep(6300);
      c = await center(page, '[data-act="next"]');
      await page.mouse.click(c.x, c.y);
      await sleep(200);
    }
    const f = await inOverlay(page, 'return r.activeElement?.tagName;');
    check('youtube.com: password field focused after step 5', f === 'INPUT', f);
    check('youtube.com: password step offers the 24-hour reset', !!(await inOverlay(page, 'return !!r.querySelector(".forgot [data-act=dashboard]");')));
    await page.keyboard.type('nope');
    await page.keyboard.press('Enter');
    await page
      .waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot.querySelector('.error')?.textContent, { timeout: 6000 })
      .catch(() => {});
    const err = await inOverlay(page, 'return r.querySelector(".error")?.textContent;');
    check('youtube.com: wrong password typed on the keyboard is rejected', /Wrong password/.test(err || ''), err);
    await page.screenshot({ path: `${SHOTS}/youtube-wrong-password.png` });
    await page.keyboard.type('lockin123');
    await page.keyboard.press('Enter');
    const gone = await page.waitForFunction(() => !document.querySelector('lock-in-overlay'), { timeout: 8000 }).then(() => true, () => false);
    check('youtube.com: right password typed on the keyboard unlocks', gone);
    check('youtube.com: page interactive again', gone && !(await page.evaluate(() => document.body.inert)));
    await page.close();
  }
} catch (e) {
  failures++;
  console.error('ERROR', e);
} finally {
  await Promise.race([browser.close(), sleep(5000)]);
  browser.process()?.kill('SIGKILL');
  rmSync(profile, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll real-site checks passed');
process.exit(failures ? 1 : 0);
