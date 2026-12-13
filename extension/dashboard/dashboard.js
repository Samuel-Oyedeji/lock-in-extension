import {
  DAY_MS,
  dayKey,
  dayStart,
  nextDayStart,
  keyToStart,
  decodeSessions,
  fmtDur,
  fmtLimit,
  normalizeDomain,
  matches,
  getSettings,
  saveSettings,
  limitState,
  fmtLimitShort,
  RESET_WAIT_MS,
  REVIEW_URL,
} from '../lib/core.js';
import { hashPassword, checkPassword } from '../lib/password.js';

const $ = (sel, el = document) => el.querySelector(sel);

$('#rate-link').href = REVIEW_URL;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => ({}));
const COLORS = 7;
const LANES = 6;
const SITES_SHOWN = 25;

const state = {
  range: 'today',
  from: 0,
  to: 0,
  data: null,
  settings: null,
  openHost: null,
  showAll: false,
  editing: null,
  rank: new Map(),
};

// ---------- formatting ----------

const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDay = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
const fmtStamp = (ms) => `${fmtDay(ms)}, ${fmtTime(ms)}`;
const fmtHour = (h) => new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' });
const fmtBytes = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(2)} MB`);
const toLocalInput = (ms) => {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
};
const favicon = (host) =>
  `${chrome.runtime.getURL('/_favicon/')}?pageUrl=${encodeURIComponent('https://' + host)}&size=32`;
const colorOf = (i) => {
  const r = state.rank.get(i);
  return r !== undefined && r < COLORS ? `var(--c${r})` : 'var(--c-other)';
};

// ---------- data ----------

async function firstDay() {
  const keys = chrome.storage.local.getKeys
    ? await chrome.storage.local.getKeys()
    : Object.keys(await chrome.storage.local.get(null));
  const days = keys.filter((k) => k.startsWith('t:')).map((k) => Number(k.slice(2)));
  return days.length ? keyToStart(Math.min(...days)) : dayStart(Date.now());
}

async function bounds() {
  const now = Date.now();
  const today = dayStart(now);
  switch (state.range) {
    case 'yesterday':
      return [dayStart(today - 1), today];
    case '7d':
      return [dayStart(today - 6 * DAY_MS + 3600000), now];
    case '30d':
      return [dayStart(today - 29 * DAY_MS + 3600000), now];
    case 'all':
      return [await firstDay(), now];
    case 'custom':
      return [state.customFrom, state.customTo];
    default:
      return [today, now];
  }
}

// Reads every day touched by [from, to) and clips sessions to the exact range.
async function loadRange(from, to) {
  const days = [];
  for (let d = dayStart(from); d < to; d = nextDayStart(d)) days.push(dayKey(d));
  const keys = ['dom'];
  for (const k of days) keys.push('s:' + k, 'h:' + k, 'o:' + k, 't:' + k);
  const raw = await chrome.storage.local.get(keys);
  const dom = raw.dom || [];
  const now = Date.now();

  const hosts = new Map();
  const hourly = new Array(24).fill(0);
  const daily = [];
  const sessions = [];
  let total = 0;
  let partialOpen = false;
  let longest = null;

  const bump = (i, field, v) => {
    let h = hosts.get(i);
    if (!h) hosts.set(i, (h = { i, host: dom[i] ?? '?', active: 0, open: 0 }));
    h[field] += v;
  };

  for (const k of days) {
    const ds = keyToStart(k);
    const de = nextDayStart(ds);
    const day = { key: k, start: ds, total: 0, by: new Map() };
    const credit = (i, sec, hour) => {
      bump(i, 'active', sec);
      day.total += sec;
      day.by.set(i, (day.by.get(i) || 0) + sec);
      hourly[hour] += sec;
      total += sec;
    };

    if (raw['s:' + k]) {
      for (const s of decodeSessions(raw['s:' + k], ds)) {
        const a = Math.max(s.s, from);
        const b = Math.min(s.e, to);
        if (b <= a) continue;
        let x = a;
        while (x < b) {
          const hourEnd = new Date(x);
          hourEnd.setMinutes(60, 0, 0);
          const y = Math.min(b, hourEnd.getTime());
          credit(s.i, (y - x) / 1000, new Date(x).getHours());
          x = y;
        }
        const seg = { i: s.i, s: a, e: b };
        sessions.push(seg);
        if (!longest || b - a > longest.e - longest.s) longest = seg;
      }
    } else if (raw['h:' + k]) {
      // Compressed day: hourly buckets, pro-rated if the range cuts through an hour.
      const h = raw['h:' + k];
      for (let p = 0; p + 2 < h.length; p += 3) {
        const a = ds + h[p + 1] * 3600000;
        const frac = Math.max(0, Math.min(a + 3600000, to) - Math.max(a, from)) / 3600000;
        if (frac > 0) credit(h[p], h[p + 2] * frac, new Date(a).getHours());
      }
    } else if (raw['t:' + k] && from <= ds && to >= de) {
      for (const [i, sec] of Object.entries(raw['t:' + k])) credit(+i, sec, 12);
    }

    const o = raw['o:' + k];
    if (o) {
      if (from > ds || to < Math.min(de, now) - 60000) partialOpen = true;
      for (const [i, sec] of Object.entries(o)) bump(+i, 'open', sec);
    }
    daily.push(day);
  }

  const list = [...hosts.values()].sort((a, b) => b.active - a.active || b.open - a.open);
  return { dom, hosts: list, hourly, daily, sessions, total, partialOpen, longest };
}

async function todayLimits() {
  const now = Date.now();
  const day = dayKey(now);
  const raw = await chrome.storage.local.get(['t:' + day, 'ls:' + day, 'dom']);
  return limitState(state.settings, now, raw.dom || [], raw['t:' + day], raw['ls:' + day]).sort((a, b) =>
    a.domain.localeCompare(b.domain)
  );
}

// ---------- rendering ----------

async function refresh(bank) {
  if (bank) await send({ type: 'refresh' });
  state.settings = await getSettings();
  [state.from, state.to] = await bounds();
  state.data = await loadRange(state.from, state.to);
  state.rank = new Map(state.data.hosts.map((h, r) => [h.i, r]));
  state.limits = await todayLimits();
  renderHero();
  renderStrip();
  renderSites();
  renderHours();
  renderLimits();
  renderTracking();
  renderSaveAlert();
  renderReset();
  renderIncognito();
  renderSync();
  renderPrefs();
  renderStorage();
}

let pending;
function scheduleRefresh() {
  clearTimeout(pending);
  pending = setTimeout(() => refresh(false), 700);
}

function rangePhrase() {
  const { from, to } = state;
  switch (state.range) {
    case 'today':
      return 'today';
    case 'yesterday':
      return 'yesterday';
    case '7d':
      return 'in the last 7 days';
    case '30d':
      return 'in the last 30 days';
    case 'all':
      return `since ${fmtDay(from)}`;
    default:
      return `between ${fmtStamp(from)} and ${fmtStamp(to)}`;
  }
}

function renderHero() {
  const d = state.data;
  if (!d.total) {
    $('#hero').innerHTML = `Nothing tracked ${esc(rangePhrase())}.`;
    $('#sub').textContent = state.settings.tracking
      ? 'Time shows up here as you browse. Only the tab you are actually looking at counts.'
      : 'Tracking is paused. Switch it back on at the top right.';
    return;
  }
  $('#hero').innerHTML = `You spent <em>${fmtDur(d.total)}</em> actually on the web ${esc(rangePhrase())}.`;
  const top = d.hosts[0];
  const openTotal = d.hosts.reduce((s, h) => s + h.open, 0);
  const parts = [`Most of it on <b>${esc(top.host)}</b> (${fmtDur(top.active)}).`];
  const n = d.hosts.filter((h) => h.active >= 1).length;
  parts.push(`${n} site${n === 1 ? '' : 's'}.`);
  if (d.longest) parts.push(`Longest stretch: ${fmtDur((d.longest.e - d.longest.s) / 1000)} on ${esc(d.dom[d.longest.i])}.`);
  if (openTotal) parts.push(`Tabs were open for ${fmtDur(openTotal)} in total${d.partialOpen ? ' (counted by whole day)' : ''}.`);
  $('#sub').innerHTML = parts.join(' ');
}

function renderStrip() {
  const el = $('#strip');
  const d = state.data;
  if (!d.total) {
    el.innerHTML = '';
    return;
  }
  if (state.to - state.from <= 36 * 3600000 && d.sessions.length) renderLanes(el);
  else renderDays(el);
}

function renderLanes(el) {
  const d = state.data;
  const wholeDay = state.range === 'today' || state.range === 'yesterday';
  const a = wholeDay ? dayStart(state.from) : state.from;
  const b = wholeDay ? nextDayStart(a) : state.to;
  const pct = (x) => (((x - a) / (b - a)) * 100).toFixed(3);

  const top = d.hosts.filter((h) => h.active > 0).slice(0, LANES);
  const laneOf = new Map(top.map((h, n) => [h.i, n]));
  const lanes = top.map((h) => ({ label: h.host, color: colorOf(h.i), total: h.active, blocks: [] }));
  const other = { label: 'Everything else', color: 'var(--c-other)', total: 0, blocks: [] };
  for (const s of d.sessions) {
    const n = laneOf.get(s.i);
    if (n === undefined) {
      other.blocks.push(s);
      other.total += (s.e - s.s) / 1000;
    } else lanes[n].blocks.push(s);
  }
  if (other.blocks.length) lanes.push(other);

  const now = Date.now();
  const nowMark = now > a && now < b ? `<span class="now" style="left:${pct(now)}%"></span>` : '';
  const rows = lanes.map(
    (l, n) => `
      <div class="lane">
        <span class="lane-label"><i class="swatch" style="background:${l.color}"></i><span>${esc(l.label)}</span></span>
        <div class="lane-track">${n === 0 ? nowMark : ''}${l.blocks
          .map(
            (s) =>
              `<span class="blk" style="left:${pct(s.s)}%;width:${pct(a + s.e - s.s)}%;background:${l.color}" data-tip="${esc(
                d.dom[s.i]
              )} · ${fmtTime(s.s)}–${fmtTime(s.e)} · ${fmtDur((s.e - s.s) / 1000, { seconds: true })}"></span>`
          )
          .join('')}</div>
        <span class="lane-total">${fmtDur(l.total)}</span>
      </div>`
  );

  let ticks;
  if (wholeDay) {
    ticks = [0, 3, 6, 9, 12, 15, 18, 21, 24].map((h) => {
      const t = new Date(a);
      t.setHours(h, 0, 0, 0);
      return `<span style="left:${pct(h === 24 ? b : t.getTime())}%">${h === 24 ? '24' : String(h).padStart(2, '0')}</span>`;
    });
  } else {
    ticks = Array.from({ length: 6 }, (_, k) => {
      const t = a + ((b - a) * k) / 5;
      return `<span style="left:${pct(t)}%">${fmtTime(t)}</span>`;
    });
  }
  el.innerHTML = `<div class="lanes">${rows.join('')}
    <div class="lane"><span></span><div class="axis">${ticks.join('')}</div><span></span></div></div>`;
}

function renderDays(el) {
  const d = state.data;
  const days = d.daily;
  const max = Math.max(...days.map((x) => x.total), 1);
  const top = d.hosts.slice(0, COLORS).map((h) => h.i);
  const cols = days.map((day) => {
    const segs = top.map((i) => [i, day.by.get(i) || 0]).filter(([, v]) => v > 0);
    const rest = day.total - segs.reduce((s, [, v]) => s + v, 0);
    const tipTop = segs
      .slice(0, 3)
      .map(([i, v]) => `${d.dom[i]} ${fmtDur(v)}`)
      .join(' · ');
    return `<div class="day" data-tip="${esc(fmtDay(day.start))} · ${fmtDur(day.total)}${tipTop ? ' — ' + esc(tipTop) : ''}">
      <div class="day-stack" style="height:${((day.total / max) * 100).toFixed(2)}%">
        ${segs.map(([i, v]) => `<i style="flex:${v};background:${colorOf(i)}"></i>`).join('')}
        ${rest > 1 ? `<i style="flex:${rest};background:var(--c-other)"></i>` : ''}
      </div></div>`;
  });
  const every = days.length <= 14 ? 1 : days.length <= 62 ? 7 : 30;
  const labels = days.map((day, n) => {
    const dt = new Date(day.start);
    const show = n % every === 0;
    const text = days.length <= 14 ? dt.toLocaleDateString([], { weekday: 'short', day: 'numeric' }) : dt.toLocaleDateString([], { day: 'numeric', month: 'short' });
    return `<span>${show ? esc(text) : ''}</span>`;
  });
  const legend = d.hosts
    .slice(0, COLORS)
    .filter((h) => h.active > 0)
    .map((h) => `<span><i class="swatch" style="background:${colorOf(h.i)}"></i>${esc(h.host)}</span>`);
  el.innerHTML = `<div class="days"><span class="days-max">${fmtDur(max)}</span>${cols.join('')}</div>
    <div class="day-labels">${labels.join('')}</div>
    <div class="legend">${legend.join('')}<span><i class="swatch" style="background:var(--c-other)"></i>Everything else</span></div>`;
}

function limitFor(host) {
  return state.limits.find((l) => matches(host, l.domain));
}

function renderSites() {
  const d = state.data;
  const el = $('#sites');
  const rows = d.hosts.filter((h) => h.active >= 1 || h.open >= 1);
  $('#sites-meta').textContent = rows.length ? `${rows.length} site${rows.length === 1 ? '' : 's'}` : '';
  $('#host-suggestions').innerHTML = d.hosts
    .slice(0, 30)
    .map((h) => `<option value="${esc(h.host)}"></option>`)
    .join('');
  if (!rows.length) {
    el.innerHTML = `<p class="empty">No sites in this range yet.</p>`;
    return;
  }
  const max = Math.max(rows[0].active, 1);
  const shown = state.showAll ? rows : rows.slice(0, SITES_SHOWN);
  const html = shown.map((h) => {
    const l = limitFor(h.host);
    const chip = l
      ? `<span class="chip ${l.locked ? 'locked' : ''}">${l.locked ? 'Locked' : l.limit === 0 ? 'Blocked' : 'Limit ' + fmtLimit(l.limit)}</span>`
      : '';
    const open = state.openHost === h.host;
    return `<div class="site ${open ? 'open' : ''}" data-host="${esc(h.host)}" data-i="${h.i}" role="button" tabindex="0" aria-expanded="${open}">
        <img class="fav" src="${favicon(h.host)}" alt="" loading="lazy">
        <span class="site-host"><span>${esc(h.host)}</span>${chip}</span>
        <span class="site-bar"><i style="width:${((h.active / max) * 100).toFixed(1)}%;background:${colorOf(h.i)}"></i></span>
        <span class="site-active">${fmtDur(h.active)}</span>
        <span class="site-open" title="Time a tab was open on this site">${h.open ? fmtDur(h.open) : '–'}</span>
      </div>${open ? '<div class="detail" id="detail"></div>' : ''}`;
  });
  el.innerHTML = `<div class="site-head"><span></span><span>Site</span><span></span><span>Active</span><span>Tab open</span></div>
    ${html.join('')}
    ${rows.length > SITES_SHOWN ? `<button class="btn ghost small more" id="more">${state.showAll ? 'Show fewer' : `Show all ${rows.length}`}</button>` : ''}`;
  if (state.openHost) {
    const row = el.querySelector(`.site[data-host="${CSS.escape(state.openHost)}"]`);
    if (row) renderDetail(state.openHost, Number(row.dataset.i));
  }
}

async function renderDetail(host, i) {
  const now = Date.now();
  const days = [];
  for (let d = dayStart(now), n = 0; n < 14; n++, d = dayStart(d - 1)) days.unshift(d);
  const raw = await chrome.storage.local.get(days.map((x) => 't:' + dayKey(x)));
  const vals = days.map((x) => (raw['t:' + dayKey(x)] || {})[i] || 0);
  const max = Math.max(...vals, 1);
  const el = $('#detail');
  if (!el) return;
  const sessions = state.data.sessions.filter((s) => s.i === i).reverse();
  const l = limitFor(host);
  const avg = vals.reduce((a, b) => a + b, 0) / 14;
  el.innerHTML = `
    <div>
      <h3>Last 14 days</h3>
      <div class="mini">${vals
        .map((v, n) => `<i style="height:${((v / max) * 100).toFixed(1)}%;background:${colorOf(i)}" data-tip="${esc(fmtDay(days[n]))} · ${fmtDur(v)}"></i>`)
        .join('')}</div>
      <div class="mini-labels"><span>${esc(fmtDay(days[0]))}</span><span>Today</span></div>
    </div>
    <div>
      <h3>Sessions in this range</h3>
      ${
        sessions.length
          ? `<ul class="sessions">${sessions
              .slice(0, 60)
              .map((s) => `<li><span>${state.to - state.from > DAY_MS ? esc(fmtDay(s.s)) + ' ' : ''}${fmtTime(s.s)} – ${fmtTime(s.e)}</span><span>${fmtDur((s.e - s.s) / 1000, { seconds: true })}</span></li>`)
              .join('')}</ul>`
          : `<p class="empty">Only hourly totals are kept for this range.</p>`
      }
    </div>
    <div class="detail-foot">
      <span>Averaging ${fmtDur(avg)} a day over the last two weeks.</span>
      ${
        l
          ? `<span>${l.limit === 0 ? 'Blocked' : `Limit: ${fmtLimit(l.limit)} a day`}${l.weekdaysOnly ? ', weekdays only' : ''}${
              l.domain !== host ? ` (via ${esc(l.domain)})` : ''
            }</span>`
          : `<button class="btn small" type="button" data-limit-host="${esc(host)}">Set a daily limit</button>`
      }
    </div>`;
}

function renderHours() {
  const h = state.data.hourly;
  const max = Math.max(...h, 1);
  const peak = h.indexOf(Math.max(...h));
  const el = $('#hours');
  if (!state.data.total) {
    el.innerHTML = '';
    $('#hours-meta').textContent = '';
    el.nextElementSibling?.classList.contains('hour-labels') && el.nextElementSibling.remove();
    return;
  }
  $('#hours-meta').textContent = `Peak: ${fmtHour(peak)}`;
  el.innerHTML = h
    .map(
      (v, n) =>
        `<i class="${n === peak ? 'peak' : ''}" style="height:${((v / max) * 100).toFixed(1)}%" data-tip="${fmtHour(n)}–${fmtHour((n + 1) % 24)} · ${fmtDur(v)}"></i>`
    )
    .join('');
  if (!el.nextElementSibling) {
    el.insertAdjacentHTML('afterend', `<div class="hour-labels"><span>12a</span><span>6a</span><span>12p</span><span>6p</span><span>12a</span></div>`);
  }
}

function renderLimits() {
  if (state.editing) return;
  const el = $('#limits');
  if (!state.limits.length) {
    el.innerHTML = `<li class="empty">No limits yet. Pick a site you lose time to and give it a daily budget.</li>`;
    return;
  }
  el.innerHTML = state.limits
    .map((l) => {
      const pct = l.limit ? Math.min(100, (l.used / (l.limit * 60)) * 100) : 100;
      const left = l.allowed - l.used;
      const cls = l.off ? 'off' : l.locked ? 'locked' : left <= 300 && !l.overridden ? 'near' : '';
      let status;
      if (l.off) status = 'Off today. Weekends are free';
      else if (l.locked) status = l.limit === 0 ? 'Blocked all day' : 'Locked for the rest of today';
      else if (l.overridden) status = 'Unlocked with your password today';
      else status = `${fmtDur(left)} left`;
      if (l.ext && !l.overridden && !l.off) status += ` · extra ${fmtLimit(state.settings.extendMinutes)} used`;
      return `<li class="limit ${cls}" data-domain="${esc(l.domain)}">
        ${l.locked ? `<span class="limit-stamp">${l.limit === 0 ? 'Blocked' : 'Locked'}</span>` : ''}
        <div class="limit-top"><img class="fav" src="${favicon(l.domain)}" alt=""><b>${esc(l.domain)}</b>
          ${l.weekdaysOnly ? '<span class="tag">Mon–Fri</span>' : ''}
          <span class="limit-nums">${l.limit === 0 ? 'Blocked' : `${fmtDur(l.used)} / ${fmtLimit(l.limit)}`}</span></div>
        <div class="meter"><i style="width:${pct.toFixed(1)}%"></i></div>
        <div class="limit-foot"><span class="limit-status">${status}</span>
          <span><button class="linkbtn" type="button" data-edit>Edit</button><button class="linkbtn danger" type="button" data-remove>Remove</button></span></div>
      </li>`;
    })
    .join('');
}

async function renderSaveAlert() {
  const { saveError } = await chrome.storage.session.get('saveError');
  const el = $('#save-alert');
  el.hidden = !saveError;
  el.textContent = saveError === 'disk-full' ? "Your disk is full, so Chrome can't save Lock In's data. Your time is held in memory and saved as soon as you free up some space." : "Lock In couldn't save your latest data. It keeps retrying every 30 seconds.";
}

function renderReset() {
  const el = $('#reset-alert');
  const at = state.settings.pwReset;
  el.hidden = !at;
  if (!at) return;
  const ready = Date.now() >= at + RESET_WAIT_MS;
  el.innerHTML = ready
    ? `<p><b>Your password reset is ready.</b> Set a new password to finish.</p>
       <div class="notice-actions"><button class="btn small" type="button" data-reset="set">Set a new password</button>
       <button class="linkbtn" type="button" data-reset="cancel">Cancel reset</button></div>`
    : `<p><b>Password reset requested.</b> You can set a new password after ${esc(fmtStamp(at + RESET_WAIT_MS))}.
       Your limits and locks keep working until then.</p>
       <div class="notice-actions"><button class="linkbtn" type="button" data-reset="cancel">Cancel reset</button></div>`;
}

async function renderIncognito() {
  let allowed = true;
  try {
    allowed = await chrome.extension.isAllowedIncognitoAccess();
  } catch {}
  let dismissed = false;
  try {
    dismissed = localStorage.getItem('incognitoDismissed') === '1';
  } catch {}
  $('#incognito-alert').hidden = allowed || dismissed;
}

async function renderSync() {
  const { syncOn } = await chrome.storage.local.get('syncOn');
  const { syncError } = await chrome.storage.session.get('syncError');
  $('#sync').checked = !!syncOn;
  $('#privacy-meta').textContent = syncOn
    ? 'Your history stays in this browser. Limits and settings sync through your Chrome account.'
    : 'Everything stays in this browser. Nothing is sent anywhere.';
  if (syncError) {
    $('#sync-msg').className = 'error';
    $('#sync-msg').textContent = `Couldn't sync: ${syncError}`;
  }
}

function startReset() {
  const ok = confirm(
    'Reset your password?\n\nFor your own good, this takes 24 hours. Your limits and locks keep working until then, and you can cancel any time.'
  );
  if (!ok) return;
  saveSettings({ pwReset: Date.now() }).then(() => refresh(false));
}

async function exportCSV() {
  const all = await chrome.storage.local.get(null);
  const dom = all.dom || [];
  const days = Object.keys(all)
    .filter((k) => k.startsWith('t:') || k.startsWith('o:'))
    .map((k) => k.slice(2))
    .filter((k, n, a) => a.indexOf(k) === n)
    .sort();
  const min = (sec) => (sec ? (sec / 60).toFixed(1) : '0');
  const lines = ['date,site,active_minutes,tab_open_minutes'];
  for (const k of days) {
    const t = all['t:' + k] || {};
    const o = all['o:' + k] || {};
    const date = `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}`;
    const idx = [...new Set([...Object.keys(t), ...Object.keys(o)])].sort((a, b) => (t[b] || 0) - (t[a] || 0));
    for (const i of idx) if (dom[i]) lines.push(`${date},${dom[i]},${min(t[i])},${min(o[i])}`);
  }
  download(lines.join('\n') + '\n', `lock-in-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv');
}

function download(text, name, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function renderTracking() {
  $('#tracking').checked = state.settings.tracking;
  $('#tracking-label').textContent = state.settings.tracking ? 'Tracking on' : 'Tracking paused';
}

function renderPrefs() {
  for (const [id, key] of [
    ['idle', 'idleSeconds'],
    ['extend', 'extendMinutes'],
    ['detail', 'detailDays'],
  ]) {
    const input = $('#' + id);
    if (document.activeElement !== input) input.value = state.settings[key];
  }
}

async function renderStorage() {
  const bytes = await chrome.storage.local.getBytesInUse(null);
  const keys = chrome.storage.local.getKeys ? await chrome.storage.local.getKeys() : Object.keys(await chrome.storage.local.get(null));
  const days = keys.filter((k) => k.startsWith('t:')).length;
  const detailed = keys.filter((k) => k.startsWith('s:')).length;
  const { dom } = await chrome.storage.local.get('dom');
  $('#store').textContent = `${fmtBytes(bytes)} stored locally`;
  $('#data-stats').innerHTML = [
    `${fmtBytes(bytes)} on disk`,
    `${days} day${days === 1 ? '' : 's'} of history (${detailed} with full sessions)`,
    `${(dom || []).length} sites seen`,
    days ? `~${fmtBytes(Math.round(bytes / days))} per day` : '',
  ]
    .filter(Boolean)
    .join('<br>');
}

// ---------- password gate ----------

function askPassword(title, body) {
  if (!state.settings.pw) return Promise.resolve(true);
  const dlg = $('#pw');
  $('#pw-title').textContent = title;
  $('#pw-body').textContent = body;
  $('#pw-error').textContent = '';
  $('#pw-input').value = '';
  dlg.showModal();
  $('#pw-input').focus();
  return new Promise((resolve) => {
    const form = $('#pw-form');
    const done = (ok) => {
      form.onsubmit = null;
      $('#pw-cancel').onclick = null;
      dlg.oncancel = null;
      dlg.close();
      resolve(ok);
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (await checkPassword($('#pw-input').value, state.settings.pw)) return done(true);
      $('#pw-error').textContent = 'Wrong password.';
      $('#pw-input').select();
    };
    $('#pw-cancel').onclick = () => done(false);
    dlg.querySelector('[data-forgot]').onclick = () => {
      done(false);
      startReset();
    };
    dlg.oncancel = (e) => {
      e.preventDefault();
      done(false);
    };
  });
}

// Three "are you sure" screens, each with a short wait on the confirm button. Resolves false the moment
// you back out.
const FRICTION_WAIT = 3;

function limitSteps(domain, verb) {
  const minutes = state.settings.limits[domain];
  return [
    {
      title: `Bro, are you sure you want to ${verb} this limit?`,
      body: minutes === 0 ? `You blocked ${domain} for a reason.` : `You gave ${domain} ${fmtLimit(minutes)} a day for a reason.`,
      yes: `Yes, ${verb} it`,
    },
    {
      title: 'You wanted to lock in. This limit is how you lock in.',
      body: `And now you want to ${verb} it?`,
      yes: "I'm sure",
    },
    {
      title: 'Habits are formed by what you do repeatedly.',
      body: "Every limit you loosen makes the next one easier to loosen. Last chance. After this it's the password.",
      yes: 'Let me through',
    },
  ];
}

function friction(steps) {
  const dlg = $('#friction');
  const yes = $('#fr-yes');
  let timer;
  return new Promise((resolve) => {
    const done = (ok) => {
      clearInterval(timer);
      $('#fr-no').onclick = yes.onclick = dlg.oncancel = null;
      dlg.close();
      resolve(ok);
    };
    const show = (n) => {
      const step = steps[n];
      $('#fr-step').textContent = `Step ${n + 1} of ${steps.length}`;
      $('#fr-dots').innerHTML = steps.map((_, k) => `<i class="${k <= n ? 'on' : ''}"></i>`).join('');
      $('#fr-title').textContent = step.title;
      $('#fr-body').textContent = step.body;
      let left = FRICTION_WAIT;
      const tick = () => {
        yes.textContent = left ? `${step.yes} (${left})` : step.yes;
        yes.disabled = left > 0;
        if (left-- <= 0) clearInterval(timer);
      };
      clearInterval(timer);
      tick();
      timer = setInterval(tick, 1000);
      $('#fr-no').focus();
      yes.onclick = () => (n + 1 < steps.length ? show(n + 1) : done(true));
    };
    $('#fr-no').onclick = () => done(false);
    dlg.oncancel = (e) => {
      e.preventDefault();
      done(false);
    };
    dlg.showModal();
    show(0);
  });
}

// The full gate for loosening a limit: three steps, then the password.
async function guardLimit(domain, verb) {
  if (!(await friction(limitSteps(domain, verb)))) return false;
  return askPassword(
    verb === 'remove' ? `Remove the limit on ${domain}?` : `Change the limit on ${domain}?`,
    'Enter your lock-in password to finish.'
  );
}

// First-run setup, or finishing a password reset (which can be put off with Escape).
function runSetup(reset = false) {
  const dlg = $('#setup');
  $('#setup-eyebrow').textContent = reset ? 'Password reset' : 'Before anything else';
  $('#setup-h').textContent = reset ? 'Set a new password' : 'Set your lock-in password';
  if (reset) $('#setup-text').textContent = "Your 24 hours are up. Pick a new password, and this time one you'll remember.";
  $('#setup-error').textContent = '';
  $('#setup-form').reset();
  dlg.oncancel = (e) => {
    if (!reset) e.preventDefault();
  };
  dlg.showModal();
  return new Promise((resolve) => {
    $('#setup-form').onsubmit = async (e) => {
      e.preventDefault();
      const a = $('#setup-pw').value;
      const b = $('#setup-pw2').value;
      const err = $('#setup-error');
      if (a.length < 4) return (err.textContent = 'Use at least 4 characters.');
      if (a !== b) return (err.textContent = "Those don't match. Type the same password twice.");
      state.settings = await saveSettings({ pw: await hashPassword(a), pwReset: null });
      dlg.close();
      resolve();
    };
  });
}

// ---------- events ----------

function bind() {
  document.querySelector('.ranges').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-range]');
    if (!btn) return;
    for (const b of document.querySelectorAll('.ranges button')) b.setAttribute('aria-pressed', String(b === btn));
    state.range = btn.dataset.range;
    const custom = $('#custom');
    custom.hidden = state.range !== 'custom';
    if (state.range === 'custom') {
      if (!state.customFrom) {
        state.customFrom = dayStart(Date.now());
        state.customTo = Date.now();
      }
      $('#from').value = toLocalInput(state.customFrom);
      $('#to').value = toLocalInput(state.customTo);
    }
    state.openHost = null;
    refresh(false);
  });

  $('#custom').addEventListener('submit', (e) => {
    e.preventDefault();
    const a = new Date($('#from').value).getTime();
    const b = new Date($('#to').value).getTime();
    if (!(a < b)) {
      $('#to').setCustomValidity('"To" has to be after "From".');
      $('#to').reportValidity();
      return;
    }
    $('#to').setCustomValidity('');
    state.customFrom = a;
    state.customTo = b;
    refresh(false);
  });
  $('#to').addEventListener('input', () => $('#to').setCustomValidity(''));

  $('#sites').addEventListener('click', (e) => {
    const limitBtn = e.target.closest('[data-limit-host]');
    if (limitBtn) return prefillLimit(limitBtn.dataset.limitHost);
    if (e.target.closest('#more')) {
      state.showAll = !state.showAll;
      return renderSites();
    }
    if (e.target.closest('#detail')) return;
    const row = e.target.closest('.site');
    if (!row) return;
    state.openHost = state.openHost === row.dataset.host ? null : row.dataset.host;
    renderSites();
  });
  $('#sites').addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('site')) {
      e.preventDefault();
      e.target.click();
    }
  });

  $('#add-limit').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#limit-error');
    err.textContent = '';
    const domain = normalizeDomain($('#limit-domain').value);
    const minutes = (Number($('#limit-h').value) || 0) * 60 + (Number($('#limit-m').value) || 0);
    const weekdaysOnly = $('#limit-weekdays').checked;
    if (!domain) return (err.textContent = 'Enter a site like youtube.com.');
    if (minutes < 0) return (err.textContent = 'Minutes can’t be negative.');
    if (minutes > 1440) return (err.textContent = 'A day only has 24 hours.');
    // Re-adding a site that already has a limit is an edit, so it goes through the same gate.
    const existing = state.settings.limits[domain];
    const changed = minutes !== existing || weekdaysOnly !== !!state.settings.weekdays[domain];
    if (existing !== undefined && changed && !(await guardLimit(domain, 'change'))) return;
    await saveSettings({
      limits: { ...state.settings.limits, [domain]: minutes },
      weekdays: withWeekdays(domain, weekdaysOnly),
    });
    $('#limit-domain').value = '';
    $('#limit-weekdays').checked = false;
    await refresh(true);
  });

  $('#limits').addEventListener('click', async (e) => {
    const li = e.target.closest('.limit');
    if (!li) return;
    const domain = li.dataset.domain;
    const current = state.settings.limits[domain];
    if (e.target.closest('[data-remove]')) {
      if (!(await guardLimit(domain, 'remove'))) return;
      const limits = { ...state.settings.limits };
      delete limits[domain];
      await saveSettings({ limits, weekdays: withWeekdays(domain, false) });
      return refresh(true);
    }
    if (e.target.closest('[data-edit]')) {
      if (!(await guardLimit(domain, 'change'))) return;
      state.editing = domain;
      // The list may have re-rendered while the dialogs were open.
      const row = $('#limits').querySelector(`.limit[data-domain="${CSS.escape(domain)}"]`);
      const foot = row.querySelector('.limit-foot');
      foot.innerHTML = `<form class="edit-row">
          <input type="number" min="0" max="23" value="${Math.floor(current / 60)}" aria-label="Hours" name="h"> h
          <input type="number" min="0" max="59" value="${current % 60}" aria-label="Minutes" name="m"> m
          <label class="check"><input type="checkbox" name="wd" ${state.settings.weekdays[domain] ? 'checked' : ''}> Mon–Fri only</label>
          <button class="btn small" type="submit">Save</button>
          <button class="linkbtn" type="button" data-cancel>Cancel</button></form>`;
      foot.querySelector('input').focus();
      return;
    }
    if (e.target.closest('[data-cancel]')) {
      state.editing = null;
      return renderLimits();
    }
  });
  $('#limits').addEventListener('submit', async (e) => {
    e.preventDefault();
    const li = e.target.closest('.limit');
    const domain = li.dataset.domain;
    const minutes = (Number(e.target.h.value) || 0) * 60 + (Number(e.target.m.value) || 0);
    if (minutes < 0 || minutes > 1440) return;
    state.editing = null; // already through the 3 steps and password when Edit was clicked
    await saveSettings({
      limits: { ...state.settings.limits, [domain]: minutes },
      weekdays: withWeekdays(domain, e.target.wd.checked),
    });
    refresh(true);
  });

  $('#tracking').addEventListener('change', async (e) => {
    const on = e.target.checked;
    if (!on && Object.keys(state.settings.limits).length) {
      const ok = await askPassword('Pause tracking?', 'While tracking is paused, nothing counts toward your limits. That needs your password.');
      if (!ok) {
        e.target.checked = true;
        return;
      }
    }
    await saveSettings({ tracking: on });
    refresh(true);
  });

  $('#prefs').addEventListener('change', async (e) => {
    const input = e.target;
    const v = Math.round(Number(input.value));
    const min = Number(input.min);
    const max = Number(input.max);
    if (!Number.isFinite(v) || v < min || v > max) {
      input.value = state.settings[{ idle: 'idleSeconds', extend: 'extendMinutes', detail: 'detailDays' }[input.id]];
      return;
    }
    if (input.id === 'extend' && v > state.settings.extendMinutes) {
      const ok = await askPassword('Longer extensions?', 'Making extensions longer loosens your limits, so it needs your password.');
      if (!ok) return renderPrefs();
    }
    const key = { idle: 'idleSeconds', extend: 'extendMinutes', detail: 'detailDays' }[input.id];
    state.settings = await saveSettings({ [key]: v });
    if (key === 'detailDays') send({ type: 'compact' }).then(renderStorage);
  });

  $('#change-pw').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('#pw-change-msg');
    msg.className = 'error';
    const [cur, a, b] = ['#pw-cur', '#pw-new', '#pw-new2'].map((s) => $(s).value);
    if (!(await checkPassword(cur, state.settings.pw))) return (msg.textContent = 'Your current password is wrong.');
    if (a.length < 4) return (msg.textContent = 'Use at least 4 characters.');
    if (a !== b) return (msg.textContent = "The new passwords don't match.");
    state.settings = await saveSettings({ pw: await hashPassword(a) });
    e.target.reset();
    msg.className = 'error ok';
    msg.textContent = 'Password changed.';
  });

  document.addEventListener('click', (e) => {
    if (e.target.closest('#change-pw [data-forgot]')) startReset();
    const r = e.target.closest('[data-reset]');
    if (r?.dataset.reset === 'cancel') saveSettings({ pwReset: null }).then(() => refresh(false));
    if (r?.dataset.reset === 'set') runSetup(true).then(() => refresh(false));
  });

  $('#incognito-open').addEventListener('click', () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }));
  $('#incognito-dismiss').addEventListener('click', () => {
    try {
      localStorage.setItem('incognitoDismissed', '1');
    } catch {}
    $('#incognito-alert').hidden = true;
  });

  $('#sync').addEventListener('change', async (e) => {
    const msg = $('#sync-msg');
    msg.className = 'error ok';
    msg.textContent = '';
    if (!e.target.checked) {
      await send({ type: 'syncDisable' });
      msg.textContent = 'Sync is off. This computer keeps its own copy of your limits.';
      return renderSync();
    }
    const r = await send({ type: 'syncEnable' });
    if (!r.ok) {
      e.target.checked = false;
      msg.className = 'error';
      msg.textContent = `Couldn't turn on sync: ${r.error || 'unknown error'}`;
      await send({ type: 'syncDisable' });
      return;
    }
    msg.textContent = r.adopted
      ? `Sync is on. Limits from your other computers were merged in, keeping the stricter one wherever they differed.${
          r.pwChanged ? ' Your password is now the one from your other computer.' : ''
        }`
      : 'Sync is on. Your other computers will pick up these limits once you turn sync on there.';
    refresh(false);
  });

  $('#export-csv').addEventListener('click', exportCSV);

  $('#export').addEventListener('click', async () => {
    const all = await chrome.storage.local.get(null);
    const blob = new Blob([JSON.stringify(all)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `lock-in-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('#import').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const msg = $('#data-msg');
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      msg.textContent = "That file isn't valid JSON.";
      return;
    }
    if (!confirm('Importing replaces everything Lock In has stored in this browser, including your limits and password. Continue?')) return;
    const r = await send({ type: 'import', data });
    msg.className = r.ok ? 'error ok' : 'error';
    msg.textContent = r.ok ? 'Imported.' : r.error || 'Import failed.';
    refresh(true);
  });
  $('#wipe').addEventListener('click', async () => {
    const ok = await askPassword('Delete all tracking data?', 'Every recorded minute goes. Your limits and password stay. This cannot be undone.');
    if (!ok) return;
    await send({ type: 'wipe' });
    const msg = $('#data-msg');
    msg.className = 'error ok';
    msg.textContent = 'All tracking data deleted.';
    refresh(false);
  });

  // Tooltip
  const tip = $('#tip');
  document.addEventListener('mouseover', (e) => {
    const t = e.target.closest('[data-tip]');
    if (!t) return (tip.hidden = true);
    tip.textContent = t.dataset.tip;
    tip.hidden = false;
  });
  document.addEventListener('mousemove', (e) => {
    if (tip.hidden) return;
    const x = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8);
    tip.style.left = x + 'px';
    tip.style.top = e.clientY + 18 + 'px';
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') scheduleRefresh();
    if (area === 'session' && changes.saveError) renderSaveAlert();
    if (area === 'session' && changes.syncError) renderSync();
  });
  setInterval(() => {
    if (document.visibilityState === 'visible' && state.to >= Date.now() - 60000) send({ type: 'refresh' });
  }, 20000);
  window.addEventListener('hashchange', readHash);
}

function withWeekdays(domain, on) {
  const weekdays = { ...state.settings.weekdays };
  if (on) weekdays[domain] = true;
  else delete weekdays[domain];
  return weekdays;
}

function prefillLimit(host) {
  $('#limit-domain').value = host;
  $('#limits-panel').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('#limit-m').focus({ preventScroll: true });
}

function readHash() {
  const m = location.hash.match(/limit=([^&]+)/);
  if (m) prefillLimit(decodeURIComponent(m[1]));
}

async function init() {
  state.settings = await getSettings();
  bind();
  await refresh(true);
  if (!state.settings.pw) await runSetup();
  readHash();
}

init();
