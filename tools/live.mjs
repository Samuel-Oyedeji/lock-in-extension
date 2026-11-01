// Live test: a visible Chrome window, real sites, no stubs. Nothing attaches to the service worker,
// so it suspends and wakes exactly like it would for a real user. Reads state through the dashboard page.
//
//   cd tools && node live.mjs

import puppeteer from 'puppeteer-core';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME } from './chrome-path.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../extension');
const SHOTS = path.join(here, 'shots/live');
mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s]`, ...a);

let failures = 0;
const check = (name, cond, extra = '') => {
  log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

const profile = mkdtempSync(path.join(os.tmpdir(), 'lockin-live-'));
const stderr = [];
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: false,
  userDataDir: profile,
  defaultViewport: null,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--window-size=1400,950', '--enable-logging=stderr', '--v=0', '--autoplay-policy=no-user-gesture-required'],
  dumpio: false,
});
browser.process().stderr.on('data', (d) => stderr.push(String(d)));

try {
  const dashTarget = await browser.waitForTarget((t) => t.url().includes('/dashboard/dashboard.html'), { timeout: 15000 });
  const dash = await dashTarget.page();
  const base = `chrome-extension://${new URL(dashTarget.url()).host}`;
  log('extension', base);

  // Helpers that run inside the dashboard page (an extension page with full chrome.* access).
  const today = () => dash.evaluate(() => { const d = new Date(); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); });
  const store = (keys) => dash.evaluate((k) => chrome.storage.local.get(k), keys);
  const bank = () => dash.evaluate(() => chrome.runtime.sendMessage({ type: 'refresh' }));
  const totals = async () => {
    const k = await today();
    const s = await store(['dom', 't:' + k, 's:' + k, 'o:' + k]);
    const by = {};
    for (const [i, v] of Object.entries(s['t:' + k] || {})) by[s.dom[i]] = v;
    const open = {};
    for (const [i, v] of Object.entries(s['o:' + k] || {})) open[s.dom[i]] = v;
    return { by, open, sessions: s['s:' + k] || [] };
  };
  const sum = (by, re) => Object.entries(by).filter(([h]) => re.test(h)).reduce((a, [, v]) => a + v, 0);

  // ---- setup through the real UI ----
  await dash.waitForSelector('#setup[open]');
  await dash.type('#setup-pw', 'lockin123');
  await dash.type('#setup-pw2', 'lockin123');
  await dash.click('#setup-form button[type=submit]');
  await dash.waitForFunction(() => !document.querySelector('#setup').open);
  check('password set through the setup dialog', true);
  const idleNow = await dash.evaluate(() => new Promise((r) => chrome.idle.queryState(60, r)));
  log('machine idle state (60s threshold):', idleNow);

  // ---- Phase A: nobody at the keyboard -> nothing should count ----
  const yt = await browser.newPage();
  await yt.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded' });
  await yt.bringToFront();
  await sleep(35000);
  await bank();
  let tt = await totals();
  log('after 35s on YouTube with real idle detection:', tt.by, 'open:', tt.open);
  if (idleNow !== 'active') check('idle machine: active time not counted', sum(tt.by, /youtube/) <= 2, `${sum(tt.by, /youtube/)}s`);
  check('open-tab time still counted while idle', sum(tt.open, /youtube/) >= 25, `${sum(tt.open, /youtube/)}s`);

  // ---- Phase B: raise the idle threshold via Settings so the away machine counts as "active" ----
  await dash.bringToFront();
  await dash.click('#idle', { clickCount: 3 });
  await dash.type('#idle', '3600');
  await dash.keyboard.press('Tab');
  await sleep(500);
  const st = (await store('settings')).settings;
  check('idle setting saved from the dashboard', st.idleSeconds === 3600);
  const before = sum((await totals()).by, /youtube/);
  await yt.bringToFront();
  await sleep(45000); // long enough for the worker to be suspended and woken by the heartbeat alarm
  await bank();
  tt = await totals();
  const ytGain = sum(tt.by, /youtube/) - before;
  check('real focus + heartbeat: ~45s counted on YouTube', ytGain >= 38 && ytGain <= 50, `${ytGain}s`);
  log('     focused window check — totals', tt.by);

  const rd = await browser.newPage();
  await rd.goto('https://www.reddit.com/', { waitUntil: 'domcontentloaded' });
  await rd.bringToFront();
  await sleep(20000);
  await bank();
  const tt2 = await totals();
  const rdGain = sum(tt2.by, /reddit/);
  const ytGain2 = sum(tt2.by, /youtube/) - sum(tt.by, /youtube/);
  check('switching tabs moves the clock to Reddit', rdGain >= 15 && rdGain <= 25, `${rdGain}s`);
  check('YouTube stops counting while in a background tab', ytGain2 <= 2, `+${ytGain2}s`);

  // ---- Phase C: limit through the real form, lock on a real site ----
  await dash.bringToFront();
  await dash.evaluate(() => (document.querySelector('#limit-domain').value = ''));
  await dash.type('#limit-domain', 'https://www.youtube.com/feed');
  await dash.click('#limit-h', { clickCount: 3 });
  await dash.type('#limit-h', '0');
  await dash.click('#limit-m', { clickCount: 3 });
  await dash.type('#limit-m', '2');
  await dash.click('#add-limit button[type=submit]');
  await sleep(800);
  const limits = (await store('settings')).settings.limits;
  check('URL typed into the limit form is normalised to youtube.com', limits['youtube.com'] === 2, JSON.stringify(limits));
  await dash.screenshot({ path: `${SHOTS}/01-dashboard-with-limit.png` });

  await yt.bringToFront();
  await yt.goto('https://www.youtube.com/watch?v=jNQXAC9IVRw', { waitUntil: 'domcontentloaded' });
  const lockAt = Date.now();
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'), { timeout: 150000, polling: 1000 });
  log(`locked after ${((Date.now() - lockAt) / 1000).toFixed(0)}s on the video page`);
  const used = sum((await totals()).by, /youtube/);
  check('locks at the 2 minute limit', used >= 118 && used <= 135, `${used}s used`);
  await sleep(1500);
  await yt.screenshot({ path: `${SHOTS}/02-youtube-locked.png` });
  const media = await yt.evaluate(() => [...document.querySelectorAll('video')].map((v) => ({ paused: v.paused, t: v.currentTime })));
  check('YouTube video paused under the overlay', media.every((m) => m.paused), JSON.stringify(media));
  const z = await yt.evaluate(() => {
    const host = document.querySelector('lock-in-overlay');
    const r = host.getBoundingClientRect();
    const top = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    return { covers: r.width >= innerWidth - 1 && r.height >= innerHeight - 1, topIsOverlay: top === host };
  });
  check('overlay covers the viewport and is on top of YouTube', z.covers && z.topIsOverlay, JSON.stringify(z));

  const notes = await dash.evaluate(() => new Promise((r) => chrome.notifications.getAll(r)));
  check('system notifications fired (warning + lock)', Object.keys(notes).some((k) => k.startsWith('lock:youtube.com')), Object.keys(notes).join(', '));

  // New tab on a locked site locks on load.
  const yt2 = await browser.newPage();
  await yt2.goto('https://m.youtube.com/', { waitUntil: 'domcontentloaded' });
  await yt2.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'), { timeout: 15000 });
  check('subdomain m.youtube.com locks on load too', true);

  // Time on the locked site doesn't count.
  const lockedUsed = sum((await totals()).by, /youtube/);
  await sleep(31000);
  await bank();
  const lockedUsed2 = sum((await totals()).by, /youtube/);
  check('no time counted while locked', lockedUsed2 - lockedUsed <= 1, `${lockedUsed} -> ${lockedUsed2}`);

  // SPA navigation inside YouTube keeps the overlay.
  await yt.bringToFront();
  await yt.evaluate(() => history.pushState({}, '', '/feed/trending'));
  await sleep(1000);
  check('overlay survives in-app navigation', !!(await yt.$('lock-in-overlay')));

  // ---- real mouse clicks through the overlay ----
  const clickShadow = async (page, sel) => {
    const box = await page.evaluate((sel) => {
      const el = document.querySelector('lock-in-overlay').shadowRoot.querySelector(sel);
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, disabled: el.disabled };
    }, sel);
    await page.mouse.click(box.x, box.y);
    return box;
  };
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway').dataset.state === 'on', { timeout: 6000 });
  await sleep(250);
  await clickShadow(yt, '[data-act="cancel"]');
  for (let n = 0; n < 5; n++) {
    const b = await clickShadow(yt, '[data-act="next"]'); // clicking too early must do nothing
    check(`step ${n + 1}: early click ignored`, b.disabled);
    await sleep(6300);
    if (n === 4) await yt.screenshot({ path: `${SHOTS}/03-step5.png` });
    await clickShadow(yt, '[data-act="next"]');
    await sleep(300);
  }
  const focused = await yt.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.activeElement?.tagName);
  check('password field has focus on YouTube', focused === 'INPUT', focused);
  await yt.keyboard.type('nope');
  const typed = await yt.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('input').value);
  check('real keystrokes reach the password field', typed === 'nope', JSON.stringify(typed));
  await yt.keyboard.press('Enter');
  await sleep(2500);
  const err = await yt.evaluate(() => document.querySelector('lock-in-overlay')?.shadowRoot.querySelector('.error')?.textContent);
  check('typing a wrong password with the real keyboard is rejected', /Wrong password/.test(err || ''), err);
  await yt.screenshot({ path: `${SHOTS}/04-wrong-password.png` });
  await yt.reload({ waitUntil: 'domcontentloaded' });
  await yt.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'), { timeout: 15000 });
  await sleep(300);
  check('reloading shows the lock screen again', /lock in/i.test(await yt.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('h1').textContent)));

  await clickShadow(yt, '[data-act="extend"]');
  await yt.waitForFunction(() => !document.querySelector('lock-in-overlay'), { timeout: 8000 });
  await yt2.waitForFunction(() => !document.querySelector('lock-in-overlay'), { timeout: 8000 });
  check('15 more minutes unlocks every YouTube tab', true);

  // ---- popup & dashboard with real data ----
  await dash.bringToFront();
  await dash.reload();
  await dash.waitForSelector('.lane');
  await sleep(800);
  await dash.screenshot({ path: `${SHOTS}/05-dashboard.png` });
  const pop = await browser.newPage();
  await pop.setViewport({ width: 340, height: 560 });
  await pop.goto(`${base}/popup/popup.html`);
  await sleep(800);
  await pop.screenshot({ path: `${SHOTS}/06-popup.png` });
  await pop.close();

  const tf = await totals();
  log('final totals', tf.by, 'sessions', tf.sessions.length / 3);
} catch (e) {
  failures++;
  console.error('ERROR', e);
} finally {
  const errs = stderr.join('').split('\n').filter((l) => /CONSOLE|Uncaught|lock-in/i.test(l) && /chrome-extension:\/\//.test(l));
  writeFileSync(path.join(SHOTS, 'extension-console.txt'), errs.join('\n'));
  log(`extension console lines: ${errs.length}`);
  for (const l of errs.slice(0, 15)) console.log('   ', l.slice(0, 300));
  await Promise.race([browser.close(), sleep(5000)]);
  browser.process()?.kill('SIGKILL');
  rmSync(profile, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll live checks passed');
process.exit(failures ? 1 : 0);
