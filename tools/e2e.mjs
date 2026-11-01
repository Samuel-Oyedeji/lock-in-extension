// End-to-end test: loads the real extension into Chrome for Testing, browses two local "sites",
// and checks tracking, the lock overlay, extensions, the 3-step override + password, compaction,
// and that the dashboard/popup render. Screenshots land in tools/shots/.
//
//   cd tools && npm install && npm test
//
// The machine's real idle state is stubbed to "active" inside the worker so the test passes
// even if nobody is touching the keyboard.

import puppeteer from 'puppeteer-core';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME } from './chrome-path.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = process.env.EXT ? path.resolve(process.env.EXT) : path.resolve(here, '../extension');
const SHOTS = path.join(here, 'shots');
mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
}

// ---- two local sites: 127.0.0.1 and localhost ----
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(`<!doctype html><title>${req.headers.host}</title>
    <body style="font:20px system-ui;padding:40px;background:linear-gradient(135deg,#fde,#def);min-height:200vh">
    <h1>Feed on ${req.headers.host}</h1>${'<p>Endless scrolling content. '.repeat(40)}</p></body>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const SITE_A = `http://127.0.0.1:${PORT}/feed`;
const SITE_B = `http://localhost:${PORT}/feed`;

const profile = mkdtempSync(path.join(os.tmpdir(), 'lockin-e2e-'));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  userDataDir: profile,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--window-size=1280,900'],
  defaultViewport: { width: 1280, height: 900 },
});

try {
  const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'));
  const sw = await swTarget.worker();
  const extId = new URL(swTarget.url()).host;
  const base = `chrome-extension://${extId}`;
  console.log('extension id', extId);

  for (let n = 0; n < 50 && !(await sw.evaluate(() => !!self.lockIn && !!chrome.idle).catch(() => false)); n++) await sleep(100);

  // Stub machine idle state + window focus (headless windows may report unfocused).
  const stub = () =>
    sw.evaluate(() => {
      chrome.idle.queryState = async () => 'active';
      const orig = chrome.windows.getLastFocused.bind(chrome.windows);
      chrome.windows.getLastFocused = async (o) => ({ ...(await orig(o)), focused: true });
      return true;
    });
  check('worker APIs stubbable', await stub());

  const store = (keys) => sw.evaluate((k) => chrome.storage.local.get(k), keys);
  const setStore = (obj) => sw.evaluate((o) => chrome.storage.local.set(o), obj);
  const reconcile = () => sw.evaluate(() => self.lockIn.reconcile());
  const today = await sw.evaluate(() => {
    const d = new Date();
    return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  });

  // ---- 1. first run opens the dashboard with the password setup ----
  const dashTarget = await browser.waitForTarget((t) => t.url().startsWith(base + '/dashboard/'), { timeout: 10000 });
  const dash = await dashTarget.page();
  await dash.setViewport({ width: 1280, height: 900 });
  await dash.waitForSelector('#setup[open]', { timeout: 5000 });
  check('setup dialog shows on first run', true);
  await dash.screenshot({ path: `${SHOTS}/01-setup.png` });
  await dash.type('#setup-pw', 'lockin123');
  await dash.type('#setup-pw2', 'nope');
  await dash.click('#setup-form button[type=submit]');
  check('mismatched passwords rejected', (await dash.$eval('#setup-error', (e) => e.textContent)).includes("don't match"));
  await dash.click('#setup-pw2', { clickCount: 3 });
  await dash.type('#setup-pw2', 'lockin123');
  await dash.click('#setup-form button[type=submit]');
  await dash.waitForFunction(() => !document.querySelector('#setup').open);
  const { settings } = await store('settings');
  check('password stored as salted hash', settings?.pw?.hash && !JSON.stringify(settings).includes('lockin123'));

  // ---- 2. active-time tracking across two sites ----
  const a = await browser.newPage();
  await a.goto(SITE_A);
  await a.bringToFront();
  await reconcile();
  await sleep(6000);
  await reconcile();
  const b = await browser.newPage();
  await b.goto(SITE_B);
  await b.bringToFront();
  await reconcile();
  await sleep(4000);
  await reconcile();

  let s = await store(['dom', 't:' + today, 's:' + today, 'o:' + today]);
  const idxA = s.dom.indexOf('127.0.0.1');
  const idxB = s.dom.indexOf('localhost');
  const tA = s['t:' + today]?.[idxA] || 0;
  const tB = s['t:' + today]?.[idxB] || 0;
  console.log('    dom', s.dom, 'totals', s['t:' + today], 'sessions', s['s:' + today], 'open', s['o:' + today]);
  check('site A active time ≈ 6s', tA >= 5 && tA <= 8, `${tA}s`);
  check('site B active time ≈ 4s', tB >= 3 && tB <= 6, `${tB}s`);
  check('background tab (A) keeps accruing open time, not active time', (s['o:' + today]?.[idxA] || 0) >= tA + 3);
  check('sessions stored as flat int triples', Array.isArray(s['s:' + today]) && s['s:' + today].length % 3 === 0);

  // ---- 2b. Disk full: every save fails with the error Chrome gives; nothing may be lost ----
  const tOf = async (i) => ((await store('t:' + today))['t:' + today] || {})[i] || 0;
  const savedBefore = await tOf(idxB);
  await sw.evaluate(() => {
    self.__realSet = chrome.storage.local.set.bind(chrome.storage.local);
    chrome.storage.local.set = () =>
      Promise.reject(new Error('IO error: .../000003.log: FILE_ERROR_NO_SPACE (ChromeMethodBFE: 3::WritableFileAppend::8)'));
  });
  await b.bringToFront();
  await reconcile();
  await sleep(5000);
  await reconcile();
  await sleep(4000);
  await reconcile();
  const held = await sw.evaluate(() => chrome.storage.session.get(['saveError', 'pending']));
  check('disk full: nothing reaches disk', (await tOf(idxB)) === savedBefore);
  check('disk full: unsaved time held in memory', held.saveError === 'disk-full' && (held.pending?.['t:' + today]?.[idxB] || 0) >= savedBefore + 8, `${savedBefore}s saved, ${held.pending?.['t:' + today]?.[idxB]}s held`);
  check('disk full: "!" badge on the toolbar icon', (await sw.evaluate(() => chrome.action.getBadgeText({}))) === '!');
  await dash.bringToFront();
  await dash.waitForFunction(() => !document.querySelector('#save-alert').hidden, { timeout: 5000 }).catch(() => {});
  const alertText = await dash.$eval('#save-alert', (e) => (e.hidden ? '' : e.textContent));
  check('disk full: dashboard explains it', /disk is full/.test(alertText), alertText);
  await dash.screenshot({ path: `${SHOTS}/02z-disk-full.png` });
  await sw.evaluate(() => (chrome.storage.local.set = self.__realSet));
  await b.bringToFront();
  await reconcile();
  const savedAfter = await tOf(idxB);
  check('space back: held time is saved', savedAfter >= savedBefore + 8, `${savedBefore}s -> ${savedAfter}s`);
  check('space back: warning cleared', (await sw.evaluate(() => chrome.action.getBadgeText({}))) === '' && !(await sw.evaluate(() => chrome.storage.session.get('saveError'))).saveError);
  check('space back: nothing left in memory', Object.keys((await sw.evaluate(() => chrome.storage.session.get('pending'))).pending || {}).length === 0);

  // ---- 3. limit hit -> overlay ----
  await a.bringToFront();
  await reconcile();
  await setStore({ settings: { ...(await store('settings')).settings, limits: { '127.0.0.1': 0.15 } } }); // 9 seconds
  await sleep(500);
  await reconcile();
  await sleep(4000);
  await reconcile();
  await a.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'), { timeout: 8000 });
  const overlayText = await a.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.card').innerText);
  check('overlay shows "Bro, you have to lock in."', /bro, you have to lock in/i.test(overlayText));
  check('overlay says time spent vs wanted', /You spent .+ on this site today, and you only wanted to spend 9s/.test(overlayText), overlayText.split('\n').slice(2, 3).join(''));
  check('page scrolling disabled', (await a.evaluate(() => getComputedStyle(document.documentElement).overflow)) === 'hidden');
  await a.screenshot({ path: `${SHOTS}/02-overlay.png` });
  await a.setViewport({ width: 390, height: 780 });
  await a.screenshot({ path: `${SHOTS}/02b-overlay-mobile.png` });
  await a.setViewport({ width: 1280, height: 900 });

  const before = (await store('t:' + today))['t:' + today][idxA];
  await sleep(3000);
  await reconcile();
  const after = (await store('t:' + today))['t:' + today][idxA];
  check('time on a locked site does not count', after === before, `${before}s -> ${after}s`);

  // ---- 4. Give me 15 more minutes ----
  const clickInOverlay = (page, sel) =>
    page.evaluate((sel) => document.querySelector('lock-in-overlay').shadowRoot.querySelector(sel).click(), sel);
  await clickInOverlay(a, '[data-act="extend"]');
  await a.waitForFunction(() => !document.querySelector('lock-in-overlay'), { timeout: 5000 });
  let ls = (await store('ls:' + today))['ls:' + today]['127.0.0.1'];
  check('extension unlocks the site', true);
  check('extension recorded (15 min from now)', ls.n === 1 && ls.x > 14.9, JSON.stringify(ls));
  check('scrolling restored', (await a.evaluate(() => getComputedStyle(document.documentElement).overflow)) !== 'hidden');

  // ---- 5. Re-lock, then the hide-and-seek cancel button, 5 steps + password ----
  // Use up the extra time: the site locks again, and this time there is no extension on offer.
  await setStore({ ['ls:' + today]: { '127.0.0.1': { ...ls, x: 0 } } });
  await reconcile();
  await a.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'), { timeout: 8000 });
  check('re-locks when the extra time is gone', true);
  const second = await a.evaluate(() => {
    const r = document.querySelector('lock-in-overlay').shadowRoot;
    return { extend: !!r.querySelector('[data-act="extend"]'), note: r.querySelector('.note')?.textContent || '' };
  });
  check('only one extension per day: button gone the second time', !second.extend, second.note);
  check('says the extra minutes are used up', /already used your 15 extra minutes/.test(second.note));
  await a.screenshot({ path: `${SHOTS}/02c-no-more-extensions.png` });
  const hunt = await a.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.hunt')?.textContent || '');
  check('lock screen says you have to find the cancel button', /you have to find the cancel button/.test(hunt), hunt);
  const runState = () =>
    a.evaluate(() => {
      const b = document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway');
      const r = b.getBoundingClientRect();
      return { on: b.dataset.state === 'on', visible: getComputedStyle(b).visibility === 'visible', x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
  check('cancel button starts hidden', !(await runState()).visible);
  // Clicking it while hidden does nothing.
  await clickInOverlay(a, '[data-act="cancel"]');
  check('hidden cancel button cannot be clicked', !!(await a.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.hunt'))));
  // Watch it for a few cycles: ~2s on, ~2.5s off, in a different corner each time.
  const timeline = [];
  const watchStart = Date.now();
  let last = null;
  while (Date.now() - watchStart < 14000) {
    const st = await runState();
    if (!last || st.on !== last.on) timeline.push({ t: Date.now() - watchStart, ...st });
    last = st;
    await sleep(50);
  }
  const ons = timeline.filter((e) => e.on);
  const offs = timeline.filter((e) => !e.on);
  const onDur = ons.map((e) => (timeline[timeline.indexOf(e) + 1]?.t ?? NaN) - e.t).filter(Number.isFinite);
  const offDur = offs.slice(1).map((e) => (timeline[timeline.indexOf(e) + 1]?.t ?? NaN) - e.t).filter(Number.isFinite);
  const corner = (e) => `${e.y < 450 ? 't' : 'b'}${e.x < 640 ? 'l' : 'r'}`;
  console.log('    runaway', ons.map((e) => `${(e.t / 1000).toFixed(1)}s@${corner(e)}`).join(' '), 'on', onDur, 'off', offDur);
  check('appears for about 2 seconds', onDur.length >= 2 && onDur.every((d) => d > 1800 && d < 2400), onDur.join(','));
  check('disappears for about 2.5 seconds', offDur.length >= 1 && offDur.every((d) => d > 2300 && d < 2900), offDur.join(','));
  check('moves to a different corner each time', ons.every((e, k) => k === 0 || corner(e) !== corner(ons[k - 1])), ons.map(corner).join(' '));
  await a.screenshot({ path: `${SHOTS}/02d-hunt.png` });
  await a.waitForFunction(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.runaway').dataset.state === 'on', { timeout: 6000 });
  await sleep(250);
  await a.screenshot({ path: `${SHOTS}/02e-cancel-visible.png` });
  const at = await runState();
  await a.mouse.click(at.x, at.y);
  await sleep(200);
  const steps = [];
  for (let n = 0; n < 5; n++) {
    const info = await a.evaluate(() => {
      const r = document.querySelector('lock-in-overlay').shadowRoot;
      return { h: r.querySelector('h1').textContent, lede: r.querySelector('.lede').textContent, disabled: r.querySelector('[data-act="next"]').disabled };
    });
    steps.push(info);
    check(`step ${n + 1}: confirm button starts disabled`, info.disabled, info.h);
    await a.screenshot({ path: `${SHOTS}/03-step${n + 1}.png` });
    await a.waitForFunction(() => !document.querySelector('lock-in-overlay').shadowRoot.querySelector('[data-act="next"]').disabled, { timeout: 8000 });
    await clickInOverlay(a, '[data-act="next"]');
  }
  check('step 1 asks if you are sure', /are you sure you actually want to remove this block/i.test(steps[0].h));
  check('step 2: you wanted to lock in', /you wanted to lock in/i.test(steps[1].h) && /now you want to remove it/i.test(steps[1].lede));
  check('step 3: your future depends on it', /you have to lock in/i.test(steps[2].h) && /future depends/i.test(steps[2].lede));
  check('step 4: habits', /habits are formed by what you do repeatedly/i.test(steps[3].h));
  check('step 5: last chance before the password', /last chance/i.test(steps[4].lede));
  const hasInput = await a.evaluate(() => !!document.querySelector('lock-in-overlay').shadowRoot.querySelector('input[type=password]'));
  check('password prompt after 5 steps', hasInput);

  const typePw = (pw) =>
    a.evaluate((pw) => {
      const r = document.querySelector('lock-in-overlay').shadowRoot;
      r.querySelector('input').value = pw;
      r.querySelector('form').requestSubmit();
    }, pw);
  await typePw('wrong');
  await a.waitForFunction(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.error').textContent, { timeout: 5000 });
  check('wrong password keeps the block', !!(await a.$('lock-in-overlay')));
  await a.screenshot({ path: `${SHOTS}/04-password.png` });
  await typePw('lockin123');
  await a.waitForFunction(() => !document.querySelector('lock-in-overlay'), { timeout: 5000 });
  ls = (await store('ls:' + today))['ls:' + today]['127.0.0.1'];
  check('right password removes the block for today', ls.o === 1);

  // ---- 6. Keyboard can't reach the page while locked ----
  await setStore({ ['ls:' + today]: {} });
  await reconcile();
  await a.waitForSelector('lock-in-overlay');
  await a.evaluate(() => {
    window.__keys = 0;
    window.addEventListener('keydown', () => window.__keys++);
  });
  await a.keyboard.press('j');
  check('page key handlers blocked under overlay', (await a.evaluate(() => window.__keys)) === 0);
  // Page tries to remove the overlay: it comes back.
  await a.evaluate(() => document.querySelector('lock-in-overlay').remove());
  await sleep(100);
  check('overlay re-attaches if a page removes it', !!(await a.$('lock-in-overlay')));

  // "You're right. I'll lock in" inside the steps closes the tab, it doesn't go back to the lock screen.
  await a.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot.querySelector('.runaway').dataset.state === 'on', { timeout: 6000 });
  await clickInOverlay(a, '[data-act="cancel"]');
  await sleep(200);
  check('step screen offers "You\'re right. I\'ll lock in"', /I'll lock in/i.test(await a.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.primary').textContent)));
  const closed = new Promise((r) => a.once('close', () => r(true)));
  await clickInOverlay(a, '.primary');
  check('"You\'re right. I\'ll lock in" closes the tab', await Promise.race([closed, sleep(4000).then(() => false)]));

  // ---- 7. Seed realistic history, compact old days ----
  await sw.evaluate(async (today) => {
    const keyOf = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    const { dom = [] } = await chrome.storage.local.get('dom');
    const sites = ['youtube.com', 'github.com', 'x.com', 'docs.google.com', 'reddit.com', 'mail.google.com', 'news.ycombinator.com', 'figma.com', 'chatgpt.com', 'linear.app'];
    for (const h of sites) if (!dom.includes(h)) dom.push(h);
    const idx = Object.fromEntries(dom.map((h, i) => [h, i]));
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const out = { dom };
    for (let back = 1; back <= 120; back++) {
      const d = new Date();
      d.setDate(d.getDate() - back);
      const k = keyOf(d);
      const ses = [];
      const t = {};
      const o = {};
      let clock = Math.floor(7 * 3600 + rnd() * 2 * 3600);
      let end = 0;
      while (clock < 23.5 * 3600) {
        const h = sites[Math.floor(Math.pow(rnd(), 1.6) * sites.length)];
        const dur = Math.floor(30 + rnd() * (h === 'youtube.com' ? 2400 : 1100));
        ses.push(idx[h], clock - end, dur);
        end = clock + dur;
        t[idx[h]] = (t[idx[h]] || 0) + dur;
        o[idx[h]] = (o[idx[h]] || 0) + dur * 3;
        clock = end + Math.floor(rnd() * 2400);
      }
      out['s:' + k] = ses;
      out['t:' + k] = t;
      out['o:' + k] = o;
    }
    // Today too, so the punch card has something to show.
    const s = (await chrome.storage.local.get('s:' + today))['s:' + today] || [];
    const tt = (await chrome.storage.local.get('t:' + today))['t:' + today] || {};
    const fresh = [];
    let end = 0;
    const nowSec = (Date.now() - new Date().setHours(0, 0, 0, 0)) / 1000;
    for (let clock = 8 * 3600; clock < Math.min(nowSec - 1800, 22 * 3600); ) {
      const h = sites[Math.floor(Math.pow(rnd(), 1.6) * sites.length)];
      const dur = Math.floor(60 + rnd() * 1500);
      fresh.push(idx[h], clock - end, dur);
      end = clock + dur;
      tt[idx[h]] = (tt[idx[h]] || 0) + dur;
      clock = end + Math.floor(rnd() * 1800);
    }
    // Keep the real test sessions (they happened "now") after the seeded ones.
    let realEnd = 0;
    const real = [];
    for (let p = 0; p < s.length; p += 3) {
      const st = realEnd + s[p + 1];
      realEnd = st + s[p + 2];
      real.push([s[p], st, s[p + 2]]);
    }
    for (const [i, st, dur] of real) {
      if (st >= end) {
        fresh.push(i, st - end, dur);
        end = st + dur;
      }
    }
    out['s:' + today] = fresh;
    out['t:' + today] = tt;
    await chrome.storage.local.set(out);
  }, today);

  const bytesBefore = await sw.evaluate(() => chrome.storage.local.getBytesInUse(null));
  await sw.evaluate(() => self.lockIn.compact());
  const after120 = await sw.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all);
    return {
      s: keys.filter((k) => k.startsWith('s:')).length,
      h: keys.filter((k) => k.startsWith('h:')).length,
      t: keys.filter((k) => k.startsWith('t:')).length,
      sample: all[keys.find((k) => k.startsWith('h:'))]?.slice(0, 12),
    };
  });
  const bytesAfter = await sw.evaluate(() => chrome.storage.local.getBytesInUse(null));
  console.log('    storage', { bytesBefore, bytesAfter, ...after120 });
  check('days older than 90 rolled up to hourly buckets', after120.h >= 29 && after120.s <= 92, `${after120.h} rolled, ${after120.s} detailed`);
  check('daily totals kept for every day', after120.t >= 121);
  check('compaction shrinks storage', bytesAfter < bytesBefore, `${bytesBefore} -> ${bytesAfter} bytes`);

  // ---- 8. Dashboard renders ----
  await setStore({ settings: { ...(await store('settings')).settings, limits: { 'youtube.com': 60, '127.0.0.1': 0.15, 'reddit.com': 20 } } });
  await reconcile();
  await dash.bringToFront();
  await dash.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await dash.reload();
  await dash.waitForSelector('.lane');
  await sleep(400);
  const hero = await dash.$eval('#hero', (e) => e.textContent);
  check('dashboard hero sentence', /You spent .+ actually on the web today/.test(hero), hero);
  await dash.screenshot({ path: `${SHOTS}/05-dashboard-today.png`, fullPage: true });

  await dash.click('[data-range="7d"]');
  await dash.waitForSelector('.days');
  await sleep(300);
  await dash.click('.site');
  await dash.waitForSelector('#detail .mini');
  await sleep(300);
  await dash.screenshot({ path: `${SHOTS}/06-dashboard-7d.png`, fullPage: true });

  await dash.click('[data-range="all"]');
  await dash.waitForFunction(() => /since/.test(document.querySelector('#hero').textContent), { timeout: 5000 }).catch(() => {});
  const allHero = await dash.$eval('#hero', (e) => e.textContent);
  check('"All time" includes compacted days', /since/.test(allHero), allHero);

  await dash.click('[data-range="custom"]');
  await dash.evaluate(() => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    d.setHours(9, 0, 0, 0);
    const f = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    document.querySelector('#from').value = f(d.getTime());
    document.querySelector('#to').value = f(d.getTime() + 8 * 3600000);
    document.querySelector('#custom').requestSubmit();
  });
  await dash.waitForFunction(() => /between/.test(document.querySelector('#hero').textContent));
  await sleep(300);
  const customHero = await dash.$eval('#hero', (e) => e.textContent);
  check('custom A→B range', /between .+ and .+/.test(customHero), customHero);
  await dash.screenshot({ path: `${SHOTS}/07-dashboard-custom.png` });

  // Edit and Remove on a limit: 3 "are you sure" steps, then the password.
  await dash.click('[data-range="today"]');
  await dash.waitForSelector('.limit [data-remove]');
  const limitCount = async () => Object.keys((await store('settings')).settings.limits).length;
  // The list re-renders whenever stored data changes (every heartbeat), so a button can be swapped out
  // between finding it and clicking it. Retry.
  const clickLimit = async (sel) => {
    for (let n = 0; ; n++) {
      try {
        return await dash.click(sel);
      } catch (e) {
        if (n > 4 || !/detached|not clickable|No element/.test(e.message)) throw e;
        await sleep(250);
      }
    }
  };
  const passFriction = async (label) => {
    for (let n = 0; n < 3; n++) {
      await dash.waitForSelector('#friction[open]');
      const st = await dash.evaluate(() => ({
        step: document.querySelector('#fr-step').textContent,
        title: document.querySelector('#fr-title').textContent,
        disabled: document.querySelector('#fr-yes').disabled,
      }));
      check(`${label} step ${n + 1}: confirm starts disabled`, st.disabled, `${st.step}: ${st.title}`);
      if (n === 1) await dash.screenshot({ path: `${SHOTS}/07b-limit-${label}-step2.png` });
      await dash.waitForFunction(() => !document.querySelector('#fr-yes').disabled, { timeout: 5000 });
      await dash.click('#fr-yes');
    }
    await dash.waitForSelector('#pw[open]');
    check(`${label}: password asked after the 3 steps`, true);
  };
  const enterPw = async (pw) => {
    await dash.click('#pw-input', { clickCount: 3 });
    await dash.type('#pw-input', pw);
    await dash.click('#pw-form button[type=submit]');
  };

  // Backing out on step 1 changes nothing.
  await clickLimit('.limit [data-remove]');
  await dash.waitForSelector('#friction[open]');
  await dash.click('#fr-no');
  await sleep(300);
  check('backing out of the steps keeps the limit', (await limitCount()) === 3 && !(await dash.$('#pw[open]')));

  // Edit: the form only opens after steps + password.
  await clickLimit('.limit [data-edit]');
  check('edit form hidden until confirmed', !(await dash.$('.limit .edit-row')));
  await passFriction('edit');
  await enterPw('wrong');
  await sleep(300);
  check('edit: wrong password refused', (await dash.$eval('#pw-error', (e) => e.textContent)) === 'Wrong password.');
  await enterPw('lockin123');
  await dash.waitForSelector('.limit .edit-row');
  check('edit form opens after steps + password', true);
  const editing = await dash.$eval('.limit:has(.edit-row)', (e) => e.dataset.domain);
  await dash.$eval('.limit .edit-row [name=m]', (e) => (e.value = '45'));
  await dash.$eval('.limit .edit-row [name=h]', (e) => (e.value = '0'));
  await dash.click('.limit .edit-row button[type=submit]');
  await sleep(600);
  check('edited limit saved', (await store('settings')).settings.limits[editing] === 45, `${editing} = ${(await store('settings')).settings.limits[editing]}`);

  // Remove.
  await clickLimit('.limit [data-remove]');
  await passFriction('remove');
  await enterPw('lockin123');
  await dash.waitForFunction(() => !document.querySelector('#pw').open);
  await sleep(500);
  check('limit removed after steps + password', (await limitCount()) === 2, `${await limitCount()} left`);

  // Delete all data is password-gated too.
  await dash.click('#wipe');
  await dash.waitForSelector('#pw[open]');
  check('"Delete all tracking data" asks for the password', true);
  await dash.click('#pw-cancel');
  await sleep(200);
  check('cancelling keeps the data', (await store('dom')).dom?.length > 0);

  // ---- 9. Block completely, weekdays-only, CSV, forgotten password, Incognito, sync ----
  const addLimit = async (domain, h, m, weekdays = false) => {
    await dash.$eval('#limit-domain', (e) => (e.value = ''));
    await dash.type('#limit-domain', domain);
    await dash.$eval('#limit-h', (e, v) => (e.value = v), String(h));
    await dash.$eval('#limit-m', (e, v) => (e.value = v), String(m));
    const box = await dash.$('#limit-weekdays');
    if ((await box.evaluate((e) => e.checked)) !== weekdays) await box.click();
    await dash.click('#add-limit button[type=submit]');
    await sleep(600);
  };

  // Block completely: 0h 0m locks the site straight away.
  await addLimit('localhost', 0, 0);
  check('0h 0m saves a full block', (await store('settings')).settings.limits.localhost === 0);
  await reconcile();
  await b.waitForFunction(() => document.querySelector('lock-in-overlay')?.shadowRoot?.querySelector('h1'), { timeout: 8000 });
  const blockedText = await b.evaluate(() => document.querySelector('lock-in-overlay').shadowRoot.querySelector('.card').innerText);
  check('blocked site shows the block message', /You blocked this site completely/.test(blockedText));
  await b.bringToFront();
  await b.screenshot({ path: `${SHOTS}/11-blocked.png` });
  await dash.bringToFront();
  const blockRow = await dash.$eval('.limit[data-domain="localhost"]', (e) => e.innerText);
  check('limit list says Blocked', /Blocked/.test(blockRow), blockRow.replace(/\s+/g, ' '));

  // Weekdays only: added through the form, enforced by the worker (it's off on Saturday and Sunday).
  await addLimit('example.org', 0, 5, true);
  const weekend = [0, 6].includes(new Date().getDay());
  check('weekdays-only saved', (await store('settings')).settings.weekdays['example.org'] === true);
  const wdRow = await dash.$eval('.limit[data-domain="example.org"]', (e) => ({ text: e.innerText, off: e.classList.contains('off') }));
  check('limit list tags it Mon–Fri', /Mon–Fri/i.test(wdRow.text));
  check(`weekdays-only limit is ${weekend ? 'off' : 'on'} today`, wdRow.off === weekend);
  {
    const st = (await store('settings')).settings;
    await setStore({ settings: { ...st, weekdays: { ...st.weekdays, localhost: true } } });
    await reconcile();
    await sleep(1500);
    const stillLocked = !!(await b.$('lock-in-overlay'));
    check(`making the block weekdays-only ${weekend ? 'lifts it on a weekend' : 'keeps it on a weekday'}`, stillLocked === !weekend);
    const st2 = (await store('settings')).settings;
    delete st2.weekdays.localhost;
    await setStore({ settings: st2 });
    await reconcile();
  }

  // CSV export downloads a file with one row per site per day.
  const dl = path.join(SHOTS, 'downloads');
  rmSync(dl, { recursive: true, force: true });
  mkdirSync(dl, { recursive: true });
  const bcdp = await browser.target().createCDPSession();
  await bcdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl });
  await dash.click('#export-csv');
  let csv = '';
  for (let n = 0; n < 30 && !csv; n++) {
    await sleep(200);
    const f = readdirSync(dl).find((x) => x.endsWith('.csv'));
    if (f) csv = readFileSync(path.join(dl, f), 'utf8');
  }
  const csvLines = csv.trim().split('\n');
  check('CSV export has the header', csvLines[0] === 'date,site,active_minutes,tab_open_minutes', csvLines[0]);
  check('CSV export has history rows', csvLines.length > 100 && csvLines.some((l) => /^\d{4}-\d\d-\d\d,youtube\.com,\d+\.\d,/.test(l)), `${csvLines.length} lines, e.g. ${csvLines[1]}`);

  // Forgotten password: request, wait 24 hours, set a new one.
  dash.on('dialog', (d) => d.accept());
  await dash.click('#change-pw [data-forgot]');
  await sleep(500);
  const resetAt = (await store('settings')).settings.pwReset;
  check('forgot password starts a reset', typeof resetAt === 'number');
  const pendingText = await dash.$eval('#reset-alert', (e) => (e.hidden ? '' : e.innerText));
  check('dashboard says when the reset is ready', /Password reset requested/.test(pendingText), pendingText.split('\n')[0]);
  await dash.screenshot({ path: `${SHOTS}/12-reset-pending.png` });
  await setStore({ settings: { ...(await store('settings')).settings, pwReset: Date.now() - 25 * 3600000 } });
  await sleep(1200);
  await dash.waitForSelector('#reset-alert [data-reset="set"]');
  await dash.click('#reset-alert [data-reset="set"]');
  await dash.waitForSelector('#setup[open]');
  check('reset opens "Set a new password"', /Set a new password/.test(await dash.$eval('#setup-h', (e) => e.textContent)));
  await dash.type('#setup-pw', 'newpass99');
  await dash.type('#setup-pw2', 'newpass99');
  await dash.click('#setup-form button[type=submit]');
  await dash.waitForFunction(() => !document.querySelector('#setup').open);
  await sleep(500);
  check('reset cleared once the new password is set', (await store('settings')).settings.pwReset === null);
  await dash.click('#tracking'); // pausing needs the password
  await dash.waitForSelector('#pw[open]');
  await enterPw('lockin123');
  await sleep(1500);
  check('old password no longer works', (await dash.$eval('#pw-error', (e) => e.textContent)) === 'Wrong password.');
  await enterPw('newpass99');
  await dash.waitForFunction(() => !document.querySelector('#pw').open);
  await sleep(400);
  check('new password works', (await store('settings')).settings.tracking === false);
  await dash.click('#tracking');
  await sleep(500);
  check('tracking back on', (await store('settings')).settings.tracking === true);

  // Incognito isn't allowed in the test profile, so the dashboard explains how to close that gap.
  check('Incognito notice shown', !(await dash.$eval('#incognito-alert', (e) => e.hidden)));
  await dash.click('#incognito-dismiss');
  await dash.reload();
  await dash.waitForSelector('.limit');
  check('Incognito notice stays dismissed', await dash.$eval('#incognito-alert', (e) => e.hidden));

  // Sync. Another computer already synced: reddit.com 5m (stricter than ours) and news.example 30m.
  const syncGet = () => sw.evaluate(() => chrome.storage.sync.get('settings').then((r) => r.settings));
  const localNow = (await store('settings')).settings;
  await sw.evaluate((pw) => chrome.storage.sync.set({ settings: { limits: { 'reddit.com': 5, 'news.example': 30 }, weekdays: {}, pw, extendMinutes: 15, idleSeconds: 120, detailDays: 90, pwReset: null } }), localNow.pw);
  const beforeSync = localNow.limits;
  await dash.click('#sync');
  await dash.waitForFunction(() => /Sync is on/.test(document.querySelector('#sync-msg').textContent), { timeout: 5000 });
  const merged = (await store('settings')).settings.limits;
  check('turning sync on merges limits, keeping the stricter one', merged['news.example'] === 30 && merged['reddit.com'] === Math.min(5, beforeSync['reddit.com'] ?? 5) && merged.localhost === 0, JSON.stringify(merged));
  check('merged settings pushed back to sync', JSON.stringify((await syncGet())?.limits) === JSON.stringify(merged));
  await sw.evaluate(async () => {
    const { settings } = await chrome.storage.sync.get('settings');
    await chrome.storage.sync.set({ settings: { ...settings, limits: { ...settings.limits, 'tiktok.com': 10 } } });
  });
  await sleep(800);
  check('a change from another computer arrives', (await store('settings')).settings.limits['tiktok.com'] === 10);
  await addLimit('instagram.com', 0, 20);
  await sleep(500);
  check('a change made here is synced out', (await syncGet())?.limits['instagram.com'] === 20);
  check('privacy note mentions sync', /sync through your Chrome account/.test(await dash.$eval('#privacy-meta', (e) => e.textContent)));
  check('tracking on/off is not synced', !('tracking' in ((await syncGet()) || {})));
  await dash.screenshot({ path: `${SHOTS}/13-settings-sync.png`, fullPage: true });
  await dash.click('#sync');
  await sleep(500);
  check('sync can be turned off', (await store('syncOn')).syncOn === false);

  await dash.setViewport({ width: 390, height: 844 });
  await sleep(300);
  await dash.screenshot({ path: `${SHOTS}/08-dashboard-mobile.png`, fullPage: true });
  const overflow = await dash.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  check('no horizontal scroll at phone width', !overflow);

  // Dark mode
  await dash.setViewport({ width: 1280, height: 900 });
  await dash.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await sleep(200);
  await dash.screenshot({ path: `${SHOTS}/09-dashboard-dark.png` });

  // Popup
  const pop = await browser.newPage();
  await pop.bringToFront();
  await pop.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await pop.setViewport({ width: 340, height: 520 });
  await pop.goto(`${base}/popup/popup.html`);
  await pop.waitForSelector('#top li');
  await sleep(300);
  await pop.screenshot({ path: `${SHOTS}/10-popup.png` });
  check('popup renders top sites', (await pop.$$('#top li')).length > 0);

  const errors = [];
  for (const p of [dash, pop]) p.on('pageerror', (e) => errors.push(e.message));
  await dash.reload();
  await sleep(800);
  check('no page errors on dashboard reload', errors.length === 0, errors.join(' | '));
} catch (e) {
  failures++;
  console.error('ERROR', e);
} finally {
  await Promise.race([browser.close(), sleep(5000)]);
  browser.process()?.kill('SIGKILL');
  server.close();
  rmSync(profile, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
