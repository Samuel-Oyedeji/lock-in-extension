import { dayKey, hostOf, matches, fmtDur, fmtLimit, getSettings, saveSettings, limitState, REVIEW_URL, DAY_MS } from '../lib/core.js';
import { checkPassword } from '../lib/password.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const favicon = (host) => `${chrome.runtime.getURL('/_favicon/')}?pageUrl=${encodeURIComponent('https://' + host)}&size=32`;
const dashboard = (hash = '') => chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html') + hash });

let settings;

async function render() {
  settings = await getSettings();
  const day = dayKey(Date.now());
  const raw = await chrome.storage.local.get(['dom', 't:' + day, 'ls:' + day]);
  const dom = raw.dom || [];
  const tot = raw['t:' + day] || {};
  const ls = raw['ls:' + day] || {};
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const host = hostOf(tab?.url);

  const { saveError } = await chrome.storage.session.get('saveError');
  $('#save-alert').hidden = !saveError;
  $('#save-alert').textContent = saveError === 'disk-full' ? "Your disk is full, so Chrome can't save Lock In's data. Your time is held in memory and saved as soon as you free up some space." : "Lock In couldn't save your latest data. It keeps retrying every 30 seconds.";

  $('#tracking').checked = settings.tracking;
  $('#tracking-label').textContent = settings.tracking ? 'Tracking on' : 'Tracking paused';

  const rows = Object.entries(tot)
    .map(([i, s]) => ({ host: dom[i], s }))
    .filter((r) => r.host)
    .sort((a, b) => b.s - a.s);
  $('#today-total').textContent = fmtDur(rows.reduce((a, r) => a + r.s, 0));
  $('#top').innerHTML = rows.length
    ? rows
        .slice(0, 5)
        .map((r) => `<li><img class="fav" src="${favicon(r.host)}" alt=""><span>${esc(r.host)}</span><b>${fmtDur(r.s)}</b></li>`)
        .join('')
    : `<li class="empty">Nothing yet today.</li>`;

  const cur = $('#current');
  if (!host) {
    cur.hidden = true;
    return;
  }
  cur.hidden = false;
  const here = rows.filter((r) => r.host === host).reduce((a, r) => a + r.s, 0);
  const l = limitState(settings, Date.now(), dom, tot, ls).find((x) => matches(host, x.domain));
  let body = `<div class="host"><img class="fav" src="${favicon(host)}" alt=""><span>${esc(host)}</span></div>`;
  cur.className = 'current';
  if (l) {
    const left = l.allowed - l.used;
    if (l.locked) cur.classList.add('locked');
    else if (left <= 300 && !l.overridden && !l.off) cur.classList.add('near');
    const note = l.off
      ? 'Weekdays-only limit. Off today.'
      : l.locked
        ? l.limit === 0
          ? 'Blocked all day. Lock in, bro.'
          : 'Locked. Lock in, bro.'
        : l.overridden
          ? 'Unlocked with your password today.'
          : `${fmtDur(left)} left today.`;
    body += `<p class="big">${fmtDur(l.used)} <small>${l.limit === 0 ? 'blocked site' : `of ${fmtLimit(l.limit)}`}</small></p>
      <div class="meter"><i style="width:${(l.limit ? Math.min(100, (l.used / (l.limit * 60)) * 100) : 100).toFixed(1)}%"></i></div>
      <p class="note">${note}</p>`;
  } else {
    body += `<p class="big">${fmtDur(here)} <small>today</small></p>
      <p class="note">No limit on this site. <button class="linkbtn" type="button" id="set-limit">Set one</button></p>`;
  }
  cur.innerHTML = body;
  $('#set-limit')?.addEventListener('click', () => dashboard('#limit=' + encodeURIComponent(host)));
}

$('#tracking').addEventListener('change', async (e) => {
  if (!e.target.checked && settings.pw && Object.keys(settings.limits).length) {
    e.target.checked = true;
    $('#pause').hidden = false;
    $('#pause-pw').focus();
    return;
  }
  await saveSettings({ tracking: e.target.checked });
  render();
});
$('#pause').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!(await checkPassword($('#pause-pw').value, settings.pw))) {
    $('#pause-error').textContent = 'Wrong password. Still tracking.';
    $('#pause-pw').select();
    return;
  }
  $('#pause').hidden = true;
  await saveSettings({ tracking: false });
  render();
});
$('#pause-cancel').addEventListener('click', () => {
  $('#pause').hidden = true;
  $('#pause-error').textContent = '';
});
$('#open').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'openDashboard' }).then(() => window.close()));

// Ask for a rating once, after a few days of use. "Not now" asks again in two weeks; rating or a
// second "Not now" stops it for good. State lives in storage.local under `rate`.
const RATE_AFTER = 5 * DAY_MS;
const RATE_SNOOZE = 14 * DAY_MS;
async function setRate(patch) {
  const { rate } = await chrome.storage.local.get('rate');
  await chrome.storage.local.set({ rate: { ...rate, ...patch } });
}
async function initRate() {
  const now = Date.now();
  let { rate } = await chrome.storage.local.get('rate');
  if (!rate?.since) {
    rate = { since: now, ...rate };
    await chrome.storage.local.set({ rate });
  }
  $('#rate').hidden = !!rate.done || now - rate.since < RATE_AFTER || now < (rate.snooze || 0);
}
async function openReviews() {
  await setRate({ done: true });
  await chrome.tabs.create({ url: REVIEW_URL });
  window.close();
}
$('#rate-go').addEventListener('click', openReviews);
$('#rate-link').addEventListener('click', (e) => {
  e.preventDefault();
  openReviews();
});
$('#rate-later').addEventListener('click', async () => {
  const { rate } = await chrome.storage.local.get('rate');
  await setRate(rate?.snooze ? { done: true } : { snooze: Date.now() + RATE_SNOOZE });
  $('#rate').hidden = true;
});
initRate();

// Bank the running segment first so the numbers are current.
chrome.runtime.sendMessage({ type: 'refresh' }).finally(render);
render();
