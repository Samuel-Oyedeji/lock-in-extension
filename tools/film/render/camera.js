// The fly-over camera and every timed value in the film, as pure functions of time.
// Shared by the WebGL film page and the Node planner, so it has no DOM or GL in it.
//
// World: the page lies on the floor plane z = 0, x to the right, y down the page, z up toward the lens,
// all in page CSS px. The camera always looks at L = (720, Ly, 0), which sits at the frame centre; it
// hangs `dist` away from L, tilted `tilt` off straight down, on the side further down the page.

export const W = 1440;
export const H = 1152;
export const F = 1880; // focal length, px
export const TILT = (56 * Math.PI) / 180;
export const DURATION = 14.5;
export const FLOOR_BOTTOM = H - 42; // the page's bottom edge settles here in the rise
export const CARD_W = 1018; // the hero's width as the end card
export const CARD_TOP = 283;

export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const smooth = (x) => ((x = clamp(x)), x * x * (3 - 2 * x));
export const smoother = (x) => ((x = clamp(x)), x * x * x * (x * (x * 6 - 15) + 10));
export const range = (t, a, b) => clamp((t - a) / (b - a));
export const mix = (a, b, u) => a + (b - a) * u;
export const easeOutQuad = (x) => ((x = clamp(x)), 1 - (1 - x) * (1 - x));
export const easeInOutQuad = (x) => ((x = clamp(x)), x < 0.5 ? 2 * x * x : 1 - 2 * (1 - x) * (1 - x));

// Speed down the page as a share of cruise.
export function speed(t) {
  if (t < 0.6) return 0.5 * smooth(t / 0.6);
  if (t < 1.25) return 0.5;
  if (t < 1.6) return 0.5 + 0.5 * smooth(range(t, 1.25, 1.6));
  if (t < 7.3) return 1 + 0.03 * Math.sin((t - 1.6) * 1.1) * smooth(range(t, 1.6, 2.4)) * (1 - smooth(range(t, 6.6, 7.3)));
  if (t < 8.3) return 1 - 0.88 * smooth(range(t, 7.3, 8.3));
  return 0.12;
}

// ∫ speed, tabulated at 1 ms.
const STEP = 0.001;
const TABLE = (() => {
  const n = Math.ceil(DURATION / STEP) + 2;
  const a = new Float64Array(n);
  for (let i = 1; i < n; i++) a[i] = a[i - 1] + ((speed((i - 1) * STEP) + speed(i * STEP)) / 2) * STEP;
  return a;
})();
export function travelled(t) {
  const x = clamp(t, 0, DURATION) / STEP;
  const i = Math.floor(x);
  return mix(TABLE[i], TABLE[i + 1], x - i);
}

// The rise's zoom-out speed: a smooth trapezoid, normalised so its integral is 1.
function trap(t) {
  if (t < 7.75 || t > 9.25) return 0;
  if (t < 8.35) return smooth(range(t, 7.75, 8.35));
  if (t < 8.95) return 1;
  return 1 - smooth(range(t, 8.95, 9.25));
}
const RISE = (() => {
  const n = Math.ceil(DURATION / STEP) + 2;
  const a = new Float64Array(n);
  for (let i = 1; i < n; i++) a[i] = a[i - 1] + ((trap((i - 1) * STEP) + trap(i * STEP)) / 2) * STEP;
  const total = a[n - 1];
  for (let i = 0; i < n; i++) a[i] /= total;
  return a;
})();
function rise(t) {
  const x = clamp(t, 0, DURATION) / STEP;
  const i = Math.floor(x);
  return mix(RISE[i], RISE[i + 1], x - i);
}

export function tiltAt(t) {
  return TILT * (1 - smooth(range(t, 8.15, 8.95)));
}

// The film's camera for one page. `marks` are page y values from layout.json.
export function makeCamera(layout) {
  const PH = layout.pageH;
  const heroH = layout.marks.heroH;
  // Glide: Ly = Ly0 + cruise * travelled(t). Pin the dashboard title to 1.6s and the footer title to 8.0s.
  const s16 = travelled(1.6);
  const s80 = travelled(8.0);
  const cruise = (layout.marks.footerTitle - layout.marks.dashTitle) / (s80 - s16);
  const Ly0 = layout.marks.dashTitle - cruise * s16;

  const distFlight = (t) => 1360 + 340 * easeOutQuad(t / 8.2);
  const dOver = (F * PH) / (FLOOR_BOTTOM - (H - FLOOR_BOTTOM)); // whole page as one centred strip
  const riseLog = Math.log(dOver / distFlight(9.25));
  const d947 = dOver * 0.965;
  const dEnd = (F * W) / CARD_W;

  function dist(t) {
    if (t < 9.25) return Math.exp(Math.log(distFlight(t)) + riseLog * rise(t));
    if (t < 9.47) return Math.exp(mix(Math.log(dOver), Math.log(d947), smooth(range(t, 9.25, 9.47))));
    if (t < 9.97) return Math.exp(mix(Math.log(d947), Math.log(dEnd), easeInOutQuad(range(t, 9.47, 9.97))));
    return dEnd * Math.exp(Math.log(0.98) * smooth(range(t, 9.97, DURATION)));
  }
  const glide = (t) => Ly0 + cruise * travelled(t);
  // Look-at that puts the page's bottom edge on FLOOR_BOTTOM for this distance and tilt.
  function pinBottom(D, th) {
    const k = FLOOR_BOTTOM - H / 2;
    return PH - (k * D) / (F * Math.cos(th) + k * Math.sin(th));
  }
  const yTop947 = H / 2 - (F * (PH / 2)) / d947;
  function lookY(t) {
    const D = dist(t);
    const th = tiltAt(t);
    if (t < 8.3) return glide(t);
    if (t < 8.65) return mix(glide(t), pinBottom(D, th), smooth(range(t, 8.3, 8.65)));
    if (t < 9.25) return pinBottom(D, th);
    if (t < 9.47) return PH / 2;
    if (t < 9.97) {
      // Dive: the page's top edge stays pinned while it grows, then drops to CARD_TOP.
      const u = range(t, 9.47, 9.97);
      const yTop = mix(yTop947, CARD_TOP, smooth(range(u, 0.45, 1)));
      return ((H / 2 - yTop) * D) / F;
    }
    return ((H / 2 - CARD_TOP) * dEnd) / F;
  }

  function at(t) {
    const D = dist(t);
    const th = tiltAt(t);
    const Ly = lookY(t);
    const s = Math.sin(th);
    const c = Math.cos(th);
    const L = [W / 2, Ly, 0];
    const C = [L[0], L[1] + D * s, D * c];
    return {
      t,
      dist: D,
      tilt: th,
      look: L,
      eye: C,
      fwd: [0, -s, -c],
      up: [0, -c, s],
      right: [1, 0, 0],
      focus: D,
    };
  }
  // Page y to screen y on the floor, for checks.
  function project(cam, p) {
    const d = [p[0] - cam.eye[0], p[1] - cam.eye[1], p[2] - cam.eye[2]];
    const zc = d[0] * cam.fwd[0] + d[1] * cam.fwd[1] + d[2] * cam.fwd[2];
    const xc = d[0];
    const yc = d[1] * cam.up[1] + d[2] * cam.up[2];
    return [W / 2 + (F * xc) / zc, H / 2 - (F * yc) / zc, zc];
  }
  return { at, project, glide, dist, lookY, cruise, Ly0, dOver, dEnd, PH, heroH, pinBottom };
}
