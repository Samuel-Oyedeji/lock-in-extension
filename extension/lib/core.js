// Shared helpers used by the background worker, dashboard and popup.
//
// Storage layout (chrome.storage.local) — designed to be small:
//   dom          string[]              every hostname ever seen, stored once; everything else refers to it by index
//   settings     object                see DEFAULT_SETTINGS
//   t:YYYYMMDD   {idx: seconds}        active seconds per host for that day (kept forever)
//   o:YYYYMMDD   {idx: seconds}        seconds a tab was open on that host (kept forever)
//   s:YYYYMMDD   [idx, gap, dur, ...]  detailed sessions, flat int triples; gap = seconds since the previous
//                                      session ended (first one: since local midnight). Delta-encoding keeps
//                                      numbers short. Rolled up to h: after `detailDays`.
//   h:YYYYMMDD   [idx, hour, secs, ...] hourly buckets that replace old s: entries
//   ls:YYYYMMDD  {domain: {x, n, o, w, k}}  limit state for the day: extra minutes granted, number of
//                                      extensions, overridden, warned, lock-notified

export const DAY_MS = 86400000;

// The Chrome Web Store listing. Reviews live on the store page, not in the extension.
export const STORE_ID = 'ofangcmjfljinopjplfhclaanabfiajf';
export const REVIEW_URL = `https://chromewebstore.google.com/detail/${STORE_ID}/reviews`;

export const DEFAULT_SETTINGS = {
  tracking: true,
  idleSeconds: 120,
  detailDays: 90,
  extendMinutes: 15,
  limits: {}, // {domain: minutes per day}; 0 blocks the site completely
  weekdays: {}, // {domain: true} when that limit only applies Monday to Friday
  pw: null,
  pwReset: null, // when a forgotten-password reset was requested (ms)
};

// A forgotten password can be replaced, but only after this long.
export const RESET_WAIT_MS = 24 * 3600 * 1000;

// Settings that follow you to other computers when sync is on. Tracking on/off stays per computer.
export const SYNCED_KEYS = ['limits', 'weekdays', 'extendMinutes', 'idleSeconds', 'detailDays', 'pw', 'pwReset'];

export function dayKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

export function dayStart(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function nextDayStart(ms) {
  const d = new Date(ms);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

export function keyToStart(key) {
  key = Number(key);
  return new Date(Math.floor(key / 10000), (Math.floor(key / 100) % 100) - 1, key % 100).getTime();
}

export function hostOf(url) {
  if (!url) return null;
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!h) return null;
  return h.startsWith('www.') ? h.slice(4) : h;
}

// Turns whatever the user typed ("https://www.YouTube.com/watch?v=1", "youtube.com") into a bare domain.
export function normalizeDomain(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return null;
  if (!/^[a-z]+:\/\//.test(s)) s = 'https://' + s;
  const h = hostOf(s);
  if (!h || !/^[a-z0-9.-]+$/.test(h) || !/[a-z0-9]/.test(h)) return null;
  return h;
}

// A limit on "youtube.com" also covers "m.youtube.com" and "music.youtube.com".
export function matches(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return {
    ...DEFAULT_SETTINGS,
    ...(settings || {}),
    limits: { ...(settings?.limits || {}) },
    weekdays: { ...(settings?.weekdays || {}) },
  };
}

export async function saveSettings(patch) {
  const cur = await getSettings();
  const next = { ...cur, ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

// [idx, gap, dur, ...] -> [{i, s, e, d}] with s/e as absolute ms.
export function decodeSessions(arr, dayStartMs) {
  const out = [];
  let end = 0;
  for (let p = 0; p + 2 < arr.length; p += 3) {
    const start = end + arr[p + 1];
    end = start + arr[p + 2];
    out.push({ i: arr[p], s: dayStartMs + start * 1000, e: dayStartMs + end * 1000, d: arr[p + 2] });
  }
  return out;
}

export function fmtDur(sec, { seconds = false } = {}) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  if (m) return seconds && s ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

export function fmtLimit(minutes) {
  return fmtDur(minutes * 60);
}

export const isWeekend = (ms) => [0, 6].includes(new Date(ms).getDay());

// Today's state of every limit. `tot` and `ls` are that day's t: and ls: records; `dom` maps indexes to hosts.
// A weekdays-only limit is `off` on Saturday and Sunday.
export function limitState(settings, ms, dom, tot, ls) {
  const weekend = isWeekend(ms);
  return Object.entries(settings.limits).map(([domain, limit]) => {
    let used = 0;
    for (const [i, s] of Object.entries(tot || {})) if (dom[i] && matches(dom[i], domain)) used += s;
    const st = (ls || {})[domain] || {};
    const extra = st.x || 0;
    const allowed = Math.round((limit + extra) * 60);
    const off = weekend && !!settings.weekdays[domain];
    const overridden = !!st.o;
    return {
      domain,
      limit,
      used,
      extra,
      allowed,
      ext: st.n || 0,
      overridden,
      weekdaysOnly: !!settings.weekdays[domain],
      off,
      locked: !off && !overridden && used >= allowed,
    };
  });
}

export function fmtLimitShort(minutes) {
  return minutes === 0 ? 'Blocked' : fmtLimit(minutes);
}

// JSON with sorted keys, so two copies of the same settings compare equal.
export function stableJSON(v) {
  if (Array.isArray(v)) return `[${v.map(stableJSON).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJSON(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
