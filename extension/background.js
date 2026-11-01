// Lock In — background service worker.
//
// How tracking works: there is exactly one "current segment" at a time — the host of the active tab in the
// focused Chrome window, while you are not idle (an audible tab still counts while idle, e.g. a video).
// Every browser event and a 30s heartbeat call reconcile(), which banks the time since the last call into
// today's totals and session log, then decides what to count next. Everything is serialized through one
// queue so concurrent events can never double-count. State that must survive the worker being suspended
// lives in chrome.storage.session.

import {
  DAY_MS,
  dayKey,
  dayStart,
  nextDayStart,
  hostOf,
  matches,
  getSettings,
  fmtDur,
  fmtLimit,
  limitState,
  SYNCED_KEYS,
  stableJSON,
} from './lib/core.js';
import { checkPassword } from './lib/password.js';

const HEARTBEAT_MS = 30000;
const GAP_MS = 95000; // no reconcile for this long means the machine slept or Chrome was frozen: don't count the gap
const MERGE_GAP_SEC = 10; // back-to-back sessions on the same host closer than this are stored as one
const WARN_SEC = 300;
const MAX_EXTENSIONS = 1; // per site, per day
const DASHBOARD = 'dashboard/dashboard.html';

// ---------- serial queue ----------

let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(fn);
  chain = p.catch((e) => console.error('[lock-in]', e));
  return p;
}
const kick = () => serial(reconcile);
let limitTimer;

// ---------- host dictionary ----------

let doms = [];
let domIdx = new Map();

async function loadDoms() {
  const { dom: saved } = await chrome.storage.local.get('dom');
  const { pending } = await chrome.storage.session.get('pending');
  const dom = pending?.dom || saved;
  doms = Array.isArray(dom) ? dom : [];
  domIdx = new Map(doms.map((h, i) => [h, i]));
}

const ready = (async () => {
  await loadDoms();
  await ensureAlarms();
  const s = await getSettings();
  chrome.idle.setDetectionInterval(Math.max(15, s.idleSeconds));
  updateBadge(s);
})();

// ---------- tiny write-batching transaction ----------
//
// If a save fails (e.g. the disk is full), the unsaved values wait in chrome.storage.session, which lives in
// memory, and go out with the next successful save. Reads see them in the meantime, so no time is lost.

function tx() {
  const cache = new Map();
  const dirty = new Set();
  const pending = chrome.storage.session.get('pending').then((r) => r.pending || {});
  return {
    async get(key, init) {
      if (!cache.has(key)) {
        const p = await pending;
        if (key in p) cache.set(key, p[key]);
        else {
          const r = await chrome.storage.local.get(key);
          cache.set(key, r[key] ?? init());
        }
      }
      return cache.get(key);
    },
    touch(key, value) {
      if (value !== undefined) cache.set(key, value);
      dirty.add(key);
    },
    async commit() {
      const p = await pending;
      const held = Object.keys(p).length > 0;
      if (!dirty.size && !held) return;
      const out = { ...p };
      for (const k of dirty) out[k] = cache.get(k);
      dirty.clear();
      try {
        await chrome.storage.local.set(out);
      } catch (e) {
        await chrome.storage.session.set({ pending: out });
        reportSaveError(e);
        return;
      }
      if (held || saveError) {
        await chrome.storage.session.set({ pending: {} });
        clearSaveError();
      }
    },
  };
}

let saveError = null;

function reportSaveError(e) {
  const msg = String(e?.message || e);
  const kind = /NO_SPACE|QUOTA|space/i.test(msg) ? 'disk-full' : 'failed';
  if (saveError !== kind) console.warn(`[lock-in] Couldn't save (${msg}). Holding the data in memory and retrying.`);
  saveError = kind;
  chrome.storage.session.set({ saveError: kind });
  chrome.action.setBadgeBackgroundColor({ color: '#c8342b' });
  chrome.action.setBadgeText({ text: '!' });
  chrome.action.setTitle({
    title:
      kind === 'disk-full'
        ? "Lock In can't save: your disk is full. Your time is held in memory until there's space."
        : "Lock In couldn't save your time. It keeps retrying.",
  });
}

function clearSaveError() {
  saveError = null;
  chrome.storage.session.set({ saveError: null });
  chrome.action.setTitle({ title: 'Lock In' });
  getSettings().then(updateBadge);
}

function indexOf(t, host) {
  let i = domIdx.get(host);
  if (i === undefined) {
    i = doms.length;
    doms.push(host);
    domIdx.set(host, i);
    t.touch('dom', doms);
  }
  return i;
}

// ---------- crediting time ----------

function appendSession(arr, i, start, dur) {
  let end = 0;
  let last = -1;
  for (let p = 0; p + 2 < arr.length; p += 3) {
    end += arr[p + 1] + arr[p + 2];
    last = p;
  }
  const gap = Math.max(0, start - end);
  if (last >= 0 && arr[last] === i && gap <= MERGE_GAP_SEC) arr[last + 2] += dur;
  else arr.push(i, gap, dur);
}

// Splits [a, b) at local midnights so every second lands on the right day.
async function creditActive(t, host, a, b) {
  const i = indexOf(t, host);
  while (a < b) {
    const end = Math.min(b, nextDayStart(a));
    const k = dayKey(a);
    const sec = Math.round((end - a) / 1000);
    if (sec > 0) {
      const tot = await t.get('t:' + k, () => ({}));
      tot[i] = (tot[i] || 0) + sec;
      t.touch('t:' + k);
      const ses = await t.get('s:' + k, () => []);
      appendSession(ses, i, Math.round((a - dayStart(a)) / 1000), sec);
      t.touch('s:' + k);
    }
    a = end;
  }
}

async function creditOpen(t, host, a, b) {
  const i = indexOf(t, host);
  while (a < b) {
    const end = Math.min(b, nextDayStart(a));
    const k = dayKey(a);
    const sec = Math.round((end - a) / 1000);
    if (sec > 0) {
      const tot = await t.get('o:' + k, () => ({}));
      tot[i] = (tot[i] || 0) + sec;
      t.touch('o:' + k);
    }
    a = end;
  }
}

// ---------- limits ----------

// Limits in force today (weekdays-only limits drop out on the weekend), keyed by domain.
async function limitStatus(t, settings, day) {
  const tot = await t.get('t:' + day, () => ({}));
  const ls = await t.get('ls:' + day, () => ({}));
  const out = {};
  for (const l of limitState(settings, Date.now(), doms, tot, ls)) if (!l.off) out[l.domain] = l;
  return out;
}

const lockedFor = (host, lim) => Object.values(lim).find((l) => l.locked && matches(host, l.domain)) || null;

// Incognito browsing is only recorded for sites that have a limit, so Incognito can't dodge a lock but
// the rest of it stays unrecorded.
const isLimited = (host, settings) => Object.keys(settings.limits).some((d) => matches(host, d));

// ---------- the core loop ----------

async function detectTarget(settings) {
  if (!settings.tracking) return null;
  let win;
  try {
    win = await chrome.windows.getLastFocused({ windowTypes: ['normal', 'popup'] });
  } catch {
    return null;
  }
  if (!win || !win.focused) return null;
  const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
  const host = hostOf(tab?.url);
  if (!host) return null;
  if (tab.incognito && !isLimited(host, settings)) return null;
  const state = await chrome.idle.queryState(Math.max(15, settings.idleSeconds));
  if (state === 'locked') return null;
  if (state === 'idle' && !tab.audible) return null;
  return { host, tabId: tab.id };
}

async function reconcile() {
  await ready;
  const now = Date.now();
  const settings = await getSettings();
  const ss = await chrome.storage.session.get(['cur', 'opens', 'seen', 'locked']);
  const t = tx();
  const seen = ss.seen || now;
  const until = now - seen > GAP_MS ? seen + HEARTBEAT_MS : now;

  // 1. Bank the active segment that was running. Only whole seconds are banked; the remainder carries over.
  const cur = ss.cur || null;
  let carry = null;
  if (cur) {
    const whole = Math.floor(Math.max(0, until - cur.start) / 1000) * 1000;
    if (whole > 0) await creditActive(t, cur.host, cur.start, cur.start + whole);
    if (until === now) carry = cur.start + whole;
  }

  // 2. Bank open-tab time for every tab.
  const tabs = await chrome.tabs.query({});
  const opens = ss.opens || {};
  const nextOpens = {};
  for (const tab of tabs) {
    const h = settings.tracking ? hostOf(tab.url) : null;
    if (!h || (tab.incognito && !isLimited(h, settings))) continue;
    const prev = opens[tab.id];
    if (prev && prev[0] === h) {
      const whole = Math.floor(Math.max(0, until - prev[1]) / 1000) * 1000;
      if (whole > 0) await creditOpen(t, h, prev[1], prev[1] + whole);
      nextOpens[tab.id] = [h, until === now ? prev[1] + whole : now];
    } else {
      nextOpens[tab.id] = [h, now];
    }
  }
  for (const [id, prev] of Object.entries(opens)) {
    if (nextOpens[id] && nextOpens[id][0] === prev[0]) continue;
    if (prev[1] < until) await creditOpen(t, prev[0], prev[1], until);
  }

  // 3. Limits, then decide what to count from now on. Time on a locked site is not counted.
  const day = dayKey(now);
  const lim = await limitStatus(t, settings, day);
  const ls = await t.get('ls:' + day, () => ({}));
  const target = await detectTarget(settings);
  let next = null;
  if (target && !lockedFor(target.host, lim)) {
    next = { host: target.host, start: cur && carry !== null && cur.host === target.host ? carry : now };
  }

  // 4. Lock / unlock tabs whose state changed, and notify.
  const lockedNow = Object.values(lim).filter((l) => l.locked).map((l) => l.domain);
  const prevLocked = ss.locked || [];
  for (const d of lockedNow) {
    if (prevLocked.includes(d)) continue;
    const st = ls[d] || (ls[d] = {});
    // A fully blocked site is locked from midnight on; no point announcing that every day.
    const blocked = lim[d].limit === 0 && !lim[d].ext;
    if (st.k !== lim[d].allowed && !blocked) {
      st.k = lim[d].allowed;
      t.touch('ls:' + day);
      notify(
        'lock:' + d,
        `${d} is locked`,
        `You spent ${fmtDur(lim[d].used)} there today. You only wanted ${fmtLimit(lim[d].limit)}. Lock in.`
      );
    }
    refreshDomain(d);
  }
  for (const d of prevLocked) if (!lockedNow.includes(d)) refreshDomain(d);

  // 5. Warn 5 minutes out, and wake up exactly when the next warning/lock is due.
  let soonest = Infinity;
  if (next) {
    for (const l of Object.values(lim)) {
      if (l.locked || !matches(next.host, l.domain)) continue;
      const rem = l.allowed - l.used;
      if (rem <= WARN_SEC) {
        const st = ls[l.domain] || (ls[l.domain] = {});
        if (st.w !== l.allowed) {
          st.w = l.allowed;
          t.touch('ls:' + day);
          notify('warn:' + l.domain, `${fmtDur(rem)} left on ${l.domain}`, 'Wrap it up, bro. The lock is coming.');
        }
      }
      soonest = Math.min(soonest, rem > WARN_SEC ? rem - WARN_SEC : rem);
    }
  }
  // Alarms can't fire sooner than 30s out, so the last stretch is timed in-worker (it stays awake that long).
  clearTimeout(limitTimer);
  if (soonest < Infinity) {
    chrome.alarms.create('limit', { when: now + soonest * 1000 + 300 });
    if (soonest <= 30) limitTimer = setTimeout(kick, soonest * 1000 + 300);
  } else chrome.alarms.clear('limit');

  await t.commit();
  await chrome.storage.session.set({ cur: next, opens: nextOpens, seen: now, locked: lockedNow });
}

// ---------- talking to tabs ----------

async function sendToTab(tabId, msg) {
  try {
    await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    // No content script yet (tab was open before install): inject it. It asks for its status on load.
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content/overlay.js'] });
    } catch {}
  }
}

async function refreshDomain(domain) {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  for (const tab of tabs) {
    const h = hostOf(tab.url);
    if (h && matches(h, domain)) sendToTab(tab.id, { type: 'refresh' });
  }
}

function notify(id, title, message) {
  chrome.notifications.create(id + ':' + Date.now(), {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title,
    message,
    priority: 2,
  });
}

function updateBadge(settings) {
  if (saveError) return; // the "!" stays until saving works again
  chrome.action.setBadgeBackgroundColor({ color: '#7d8a99' });
  chrome.action.setBadgeText({ text: settings.tracking ? '' : 'OFF' });
}

async function openDashboard() {
  const url = chrome.runtime.getURL(DASHBOARD);
  const [tab] = await chrome.tabs.query({ url: url + '*' });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

// ---------- actions from the overlay / dashboard ----------

async function statusFor(url) {
  const host = hostOf(url);
  if (!host) return { locked: false };
  const settings = await getSettings();
  const lim = await limitStatus(tx(), settings, dayKey(Date.now()));
  const l = lockedFor(host, lim);
  if (!l) return { locked: false };
  return {
    locked: true,
    host,
    domain: l.domain,
    used: l.used,
    limit: l.limit,
    ext: l.ext,
    blocked: l.limit === 0,
    canExtend: l.ext < MAX_EXTENSIONS,
    extendMinutes: settings.extendMinutes,
    hasPassword: !!settings.pw,
  };
}

async function extend(url) {
  const host = hostOf(url);
  if (!host) return { ok: false };
  const settings = await getSettings();
  const day = dayKey(Date.now());
  const t = tx();
  const l = lockedFor(host, await limitStatus(t, settings, day));
  if (!l) return { ok: true };
  if (l.ext >= MAX_EXTENSIONS) return { ok: false };
  const ls = await t.get('ls:' + day, () => ({}));
  const st = ls[l.domain] || (ls[l.domain] = {});
  // Measured from where you are now, so "15 more minutes" is really 15 more minutes.
  st.x = Math.round((l.used / 60 - l.limit + settings.extendMinutes) * 100) / 100;
  st.n = (st.n || 0) + 1;
  t.touch('ls:' + day);
  await t.commit();
  await reconcile();
  return { ok: true };
}

async function overrideLock(url, password) {
  const host = hostOf(url);
  const settings = await getSettings();
  if (settings.pw && !(await checkPassword(password, settings.pw))) {
    await new Promise((r) => setTimeout(r, 1200));
    return { ok: false };
  }
  return serial(async () => {
    const day = dayKey(Date.now());
    const t = tx();
    const s = await getSettings();
    const l = host && lockedFor(host, await limitStatus(t, s, day));
    if (l) {
      const ls = await t.get('ls:' + day, () => ({}));
      (ls[l.domain] || (ls[l.domain] = {})).o = 1;
      t.touch('ls:' + day);
      await t.commit();
      await reconcile();
    }
    return { ok: true };
  });
}

async function wipe() {
  const all = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(Object.keys(all).filter((k) => k !== 'settings' && k !== 'syncOn'));
  await chrome.storage.session.set({ pending: {}, cur: null, opens: {}, seen: Date.now(), locked: [] });
  await loadDoms();
  await reconcile();
  return { ok: true };
}

const IMPORT_KEY = /^(dom|settings|[tsoh]:\d{8}|ls:\d{8})$/;

async function importData(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.dom)) return { ok: false, error: 'That file is not a Lock In export.' };
  const clean = {};
  for (const [k, v] of Object.entries(data)) if (IMPORT_KEY.test(k)) clean[k] = v;
  const all = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(Object.keys(all));
  await chrome.storage.local.set({ ...clean, syncOn: !!all.syncOn });
  await chrome.storage.session.set({ pending: {}, cur: null, opens: {}, seen: Date.now(), locked: [] });
  await loadDoms();
  await reconcile();
  return { ok: true, keys: Object.keys(clean).length };
}

// Old detailed sessions become hourly buckets: ~5-10x smaller, still answers "how long, and roughly when".
function rollup(arr) {
  const buckets = new Map();
  let end = 0;
  for (let p = 0; p + 2 < arr.length; p += 3) {
    const i = arr[p];
    let s = end + arr[p + 1];
    end = s + arr[p + 2];
    while (s < end) {
      const hour = Math.floor(s / 3600);
      const e = Math.min(end, (hour + 1) * 3600);
      buckets.set(i * 32 + hour, (buckets.get(i * 32 + hour) || 0) + e - s);
      s = e;
    }
  }
  const out = [];
  for (const [k, v] of [...buckets].sort((a, b) => a[0] - b[0])) out.push(Math.floor(k / 32), k % 32, v);
  return out;
}

async function compact() {
  await ready;
  const settings = await getSettings();
  const now = Date.now();
  const detailCutoff = settings.detailDays ? dayKey(now - settings.detailDays * DAY_MS) : 0;
  const lsCutoff = dayKey(now - 14 * DAY_MS);
  const all = await chrome.storage.local.get(null);
  const set = {};
  const remove = [];
  for (const [k, v] of Object.entries(all)) {
    const day = Number(k.slice(k.indexOf(':') + 1));
    if (k.startsWith('s:') && day < detailCutoff) {
      set['h:' + day] = rollup(v);
      remove.push(k);
    } else if (k.startsWith('ls:') && day < lsCutoff) {
      remove.push(k);
    }
  }
  if (Object.keys(set).length) await chrome.storage.local.set(set);
  if (remove.length) await chrome.storage.local.remove(remove);
  return { ok: true, rolled: Object.keys(set).length };
}

// ---------- settings sync (opt-in) ----------
//
// Only settings travel (limits, password hash, preferences) through chrome.storage.sync. Browsing history
// never leaves this computer.

const pick = (s) => Object.fromEntries(SYNCED_KEYS.map((k) => [k, s?.[k] ?? null]));

async function pushSync() {
  const { syncOn } = await chrome.storage.local.get('syncOn');
  if (!syncOn) return { ok: true };
  const data = pick(await getSettings());
  const { settings: remote } = await chrome.storage.sync.get('settings');
  if (remote && stableJSON(pick(remote)) === stableJSON(data)) return { ok: true };
  try {
    await chrome.storage.sync.set({ settings: data });
    await chrome.storage.session.set({ syncError: null });
    return { ok: true };
  } catch (e) {
    const error = String(e?.message || e);
    console.warn('[lock-in] sync failed:', error);
    await chrome.storage.session.set({ syncError: error });
    return { ok: false, error };
  }
}

async function pullSync(remote) {
  const { syncOn } = await chrome.storage.local.get('syncOn');
  if (!syncOn || !remote) return;
  const local = await getSettings();
  const next = { ...local, ...pick(remote) };
  if (stableJSON(pick(next)) === stableJSON(pick(local))) return;
  await chrome.storage.local.set({ settings: next });
}

// Turning sync on when another computer already synced: keep the stricter of each limit, so switching
// sync on can never loosen anything. The other computer's password wins.
async function enableSync() {
  const local = await getSettings();
  const { settings: remote } = await chrome.storage.sync.get('settings');
  let merged = local;
  const adopted = !!(remote && (remote.pw || Object.keys(remote.limits || {}).length));
  if (adopted) {
    const rl = remote.limits || {};
    const rw = remote.weekdays || {};
    const limits = { ...rl };
    for (const [d, m] of Object.entries(local.limits)) limits[d] = d in limits ? Math.min(limits[d], m) : m;
    const weekdays = {};
    for (const d of Object.keys(limits)) {
      if ((!(d in local.limits) || local.weekdays[d]) && (!(d in rl) || rw[d])) weekdays[d] = true;
    }
    merged = { ...local, ...pick(remote), limits, weekdays, pw: remote.pw || local.pw };
  }
  await chrome.storage.local.set({ settings: merged, syncOn: true });
  const r = await pushSync();
  return { ...r, adopted, pwChanged: adopted && !!remote.pw && remote.pw.hash !== local.pw?.hash };
}

async function handle(msg, sender) {
  switch (msg?.type) {
    case 'status':
      await serial(reconcile);
      return statusFor(sender.tab?.url);
    case 'extend':
      return serial(() => extend(sender.tab?.url));
    case 'override':
      return overrideLock(sender.tab?.url, msg.password);
    case 'closeTab':
      if (sender.tab) await chrome.tabs.remove(sender.tab.id);
      return { ok: true };
    case 'openDashboard':
      await openDashboard();
      return { ok: true };
    case 'refresh':
      await serial(reconcile);
      return { ok: true };
    case 'wipe':
      return serial(wipe);
    case 'import':
      return serial(() => importData(msg.data));
    case 'compact':
      return serial(compact);
    case 'syncEnable':
      return serial(enableSync);
    case 'syncDisable':
      await chrome.storage.local.set({ syncOn: false });
      await chrome.storage.session.set({ syncError: null });
      return { ok: true };
    default:
      return { error: 'unknown message' };
  }
}

// ---------- wiring ----------

async function ensureAlarms() {
  if (!(await chrome.alarms.get('heartbeat'))) chrome.alarms.create('heartbeat', { periodInMinutes: HEARTBEAT_MS / 60000 });
  if (!(await chrome.alarms.get('compact'))) chrome.alarms.create('compact', { delayInMinutes: 1, periodInMinutes: 360 });
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  handle(msg, sender).then(respond, (e) => respond({ error: String(e?.message || e) }));
  return true;
});

chrome.alarms.onAlarm.addListener((a) => (a.name === 'compact' ? serial(compact) : kick()));
chrome.tabs.onActivated.addListener(kick);
chrome.tabs.onUpdated.addListener((id, info) => {
  if (info.url || 'audible' in info || info.status === 'complete') kick();
});
chrome.tabs.onRemoved.addListener(kick);
chrome.tabs.onReplaced.addListener(kick);
chrome.windows.onFocusChanged.addListener(kick);
chrome.idle.onStateChanged.addListener(kick);
chrome.runtime.onStartup.addListener(kick);
chrome.notifications.onClicked.addListener(() => openDashboard());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync') {
    if (changes.settings?.newValue) serial(() => pullSync(changes.settings.newValue));
    return;
  }
  if (area !== 'local') return;
  // Someone other than this worker rewrote the host list: drop the in-memory copy.
  if (changes.dom && JSON.stringify(changes.dom.newValue || []) !== JSON.stringify(doms)) serial(loadDoms);
  if (!changes.settings) return;
  pushSync();
  getSettings().then((s) => {
    chrome.idle.setDetectionInterval(Math.max(15, s.idleSeconds));
    updateBadge(s);
  });
  kick();
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  // Tabs that were already open don't have the overlay script yet.
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  for (const tab of tabs) chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/overlay.js'] }).catch(() => {});
  if (reason === 'install') openDashboard();
  // 1.1: the idle default went from 60s to 120s. Move anyone still on the old default.
  if (reason === 'update') {
    const { settings } = await chrome.storage.local.get('settings');
    if (settings && settings.idleSeconds === 60 && !settings.idleMigrated) {
      await chrome.storage.local.set({ settings: { ...settings, idleSeconds: 120, idleMigrated: true } });
    }
  }
  kick();
});

// Handy from the service worker console: lockIn.reconcile(), lockIn.compact()
self.lockIn = { reconcile: kick, compact: () => serial(compact) };
