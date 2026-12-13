// The Lock In fly-over film. Every frame is computed from time inside seek(t): no timers, no CSS
// transitions. The page is a textured quad on the floor, each lifted piece its own quad at its height,
// drawn lowest first with no depth buffer; depth of field and motion blur are post passes.

import { makeCamera, W, H, F, DURATION, clamp, smooth, smoother, range, mix, easeOutQuad } from './camera.js';

const params = new URLSearchParams(location.search);
const LINE1 = params.get('line1') || 'You have to lock in.';
const LINE2 = params.get('line2') || 'The you that set this limit was right.';
const SUBFRAMES = Number(params.get('sub') || 16);
const SHUTTER = 0.7 / 60;
const ROOT = '../../shots/film/page/';

const layout = await (await fetch(ROOT + 'layout.json')).json();
const cam = makeCamera(layout);
const PH = layout.pageH;
const HERO = layout.marks.heroH;
const PAD = layout.pad;

// ---------------------------------------------------------------- GL setup
const canvas = document.getElementById('gl');
const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, preserveDrawingBuffer: true, premultipliedAlpha: true });
if (!gl) throw new Error('WebGL2 unavailable');
if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('EXT_color_buffer_float unavailable');
const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
const dbg = gl.getExtension('WEBGL_debug_renderer_info');
window.glInfo = {
  renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
  maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE),
};

function compile(vs, fs) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) + '\n' + src);
    gl.attachShader(p, s);
  }
  gl.bindAttribLocation(p, 0, 'aPos');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    u[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, info.name);
  }
  return { p, u };
}

const COMMON = `#version 300 es
precision highp float;
uniform vec3 uEye, uFwd, uUp;
uniform vec2 uRes;
uniform float uF;
const vec3 INK = vec3(0.106, 0.180, 0.294);
vec3 floorCol(vec2 frag) {
  vec2 p = frag / uRes - 0.5;
  p.x *= uRes.x / uRes.y;
  float r = length(p) / 0.82;
  return mix(vec3(0.957, 0.973, 0.949), vec3(0.890, 0.918, 0.875), smoothstep(0.0, 1.0, r));
}
float sdRound(vec2 p, vec4 r, float rad) {
  vec2 c = (r.xy + r.zw) * 0.5;
  vec2 h = (r.zw - r.xy) * 0.5;
  vec2 q = abs(p - c) - h + rad;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rad;
}
`;

const QUAD_VS = `${COMMON}
layout(location = 0) in vec2 aPos;
uniform vec3 uOrigin, uAx, uAy;
out vec2 vUv;
out float vDepth;
out vec3 vWorld;
void main() {
  vec3 P = uOrigin + uAx * aPos.x + uAy * aPos.y;
  vec3 d = P - uEye;
  float zc = dot(d, uFwd);
  vUv = aPos;
  vDepth = zc;
  vWorld = P;
  gl_Position = vec4(uF * d.x / (uRes.x * 0.5), uF * dot(d, uUp) / (uRes.y * 0.5), 0.0, zc);
}`;

const FULL_VS = `#version 300 es
layout(location = 0) in vec2 aPos;
void main() { gl_Position = vec4(aPos * 2.0 - 1.0, 0.0, 1.0); }`;

// Floor: the studio gradient, with its true depth so the blur treats it like everything else.
const FLOOR = compile(FULL_VS, `${COMMON}
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
void main() {
  vec3 right = vec3(1.0, 0.0, 0.0);
  vec2 s = gl_FragCoord.xy - uRes * 0.5;
  vec3 dir = uFwd * uF + right * s.x + uUp * s.y;
  float depth = dir.z < -1e-4 ? (-uEye.z / dir.z) * uF : 60000.0;
  o0 = vec4(floorCol(gl_FragCoord.xy), 1.0);
  o1 = vec4(min(depth, 60000.0), 0.0, 0.0, 1.0);
}`);

// The page: rounded-rect mask (morphs to the hero in the dive), content below the hero fades to the floor.
const PAGE = compile(QUAD_VS, `${COMMON}
in vec2 vUv; in float vDepth; in vec3 vWorld;
uniform sampler2D uTex;
uniform vec4 uMask;
uniform float uRadius, uFade, uFadeY;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
void main() {
  float d = sdRound(vWorld.xy, uMask, uRadius);
  float aa = max(fwidth(d), 1e-3);
  float a = 1.0 - smoothstep(-0.5 * aa, 0.5 * aa, d);
  vec3 c = texture(uTex, vUv).rgb;
  float f = uFade * smoothstep(uFadeY, uFadeY + 60.0, vWorld.y);
  c = mix(c, floorCol(gl_FragCoord.xy), f);
  o0 = vec4(c * a, a);
  o1 = vec4(vDepth * a, 0.0, 0.0, a);
}`);

// The soft wide shadow around the page.
const PAGE_SHADOW = compile(QUAD_VS, `${COMMON}
in vec2 vUv; in float vDepth; in vec3 vWorld;
uniform vec4 uMask;
uniform float uRadius, uAmount;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
void main() {
  float d = sdRound(vWorld.xy - vec2(0.0, 22.0), uMask, uRadius);
  float a = uAmount * (exp(-max(d + 12.0, 0.0) / 46.0) * 0.75 + exp(-max(d + 4.0, 0.0) / 12.0) * 0.25);
  o0 = vec4(INK * a, a);
  o1 = vec4(0.0);
}`);

// A lifted piece (premultiplied texture). Fading pieces go to the haze colour before they go transparent.
const LAYER = compile(QUAD_VS, `${COMMON}
in vec2 vUv; in float vDepth; in vec3 vWorld;
uniform sampler2D uTex;
uniform float uOpacity, uHaze;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
void main() {
  vec4 c = texture(uTex, vUv);
  c.rgb = mix(c.rgb, floorCol(gl_FragCoord.xy) * c.a, uHaze);
  c *= uOpacity;
  o0 = c;
  o1 = vec4(vDepth * c.a, 0.0, 0.0, c.a);
}`);

// A piece's shadow: the same picture in flat ink, blurred from the mip chain.
const SHADOW = compile(QUAD_VS, `${COMMON}
in vec2 vUv; in float vDepth; in vec3 vWorld;
uniform sampler2D uTex;
uniform vec4 uUvMap; // tex uv = vUv * zw + xy
uniform float uBlurUv, uLod, uAmount;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
float tap(vec2 uv) {
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;
  return textureLod(uTex, uv, uLod).a;
}
void main() {
  vec2 uv = vUv * uUvMap.zw + uUvMap.xy;
  float s = 0.0;
  for (int j = -2; j <= 2; j++)
    for (int i = -2; i <= 2; i++) {
      vec2 o = vec2(float(i), float(j)) * 0.5;
      s += tap(uv + o * uBlurUv) * exp(-dot(o, o) * 1.2);
    }
  s /= 9.42;
  float a = s * uAmount;
  o0 = vec4(INK * a, a);
  o1 = vec4(0.0);
}`);

// Depth of field: per-pixel circle of confusion, 40 taps on a golden-angle disc, each from a matched mip.
const DOF = compile(FULL_VS, `${COMMON}
uniform sampler2D uCol, uDep;
uniform float uFocus, uWeight;
out vec4 o;
float coc(float d) {
  return d < uFocus ? min(120.0, 75.0 * (uFocus - d) / d) : min(120.0, 6.0 * (d - uFocus) / d);
}
float lodFor(float c) { return clamp(log2(max(c * 0.28, 1.0)) + 1.0, 1.0, 8.0); } // source is 2x: lod 1 = this pixel
void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  float dC = texture(uDep, uv).r;
  float cC = coc(dC);
  float dN = textureLod(uDep, uv, 6.0).r;
  float cN = dN < uFocus ? coc(dN) : 0.0;
  float R = max(cC, cN);
  if (R < 0.6) { o = textureLod(uCol, uv, 1.0) * uWeight; return; }
  vec4 acc = vec4(0.0);
  float lodC = lodFor(cC);
  for (int i = 0; i < 40; i++) {
    float fi = float(i) + 0.5;
    float r = R * sqrt(fi / 40.0);
    float th = fi * 2.39996323;
    vec2 off = r * vec2(cos(th), sin(th));
    vec2 p = uv + off / uRes;
    float dT = textureLod(uDep, p, 0.0).r;
    float cT = coc(dT);
    if (dT < dC * 0.985 && cT >= r - 0.5) {
      acc += textureLod(uCol, p, lodFor(cT));           // a nearer, blurrier piece spreads over this pixel
    } else {
      vec2 q = uv + off * min(1.0, cC / max(r, 1e-3)) / uRes; // otherwise: this pixel's own disc
      acc += textureLod(uCol, q, lodC);
    }
  }
  o = acc / 40.0 * uWeight;
}`);

const OUT = compile(FULL_VS, `${COMMON}
uniform sampler2D uAcc;
out vec4 o;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec3 c = texture(uAcc, gl_FragCoord.xy / uRes).rgb;
  c += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
  o = vec4(c, 1.0);
}`);

const quad = gl.createVertexArray();
gl.bindVertexArray(quad);
const vbo = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

// Scene target is 2x the frame so the blur reads from a sharp source; DOF and accumulation run at 1x.
const SW = W * 2;
const SH = H * 2;
function target(w, h, n, mips) {
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  const texs = [];
  for (let i = 0; i < n; i++) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    const levels = mips ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1;
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA16F, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
    texs.push(t);
  }
  gl.drawBuffers(texs.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('framebuffer incomplete');
  return { fb, texs, w, h };
}
const scene = target(SW, SH, 2, true);
const accum = target(W, H, 1, false);

async function loadTex(url) {
  const blob = await (await fetch(url)).blob();
  const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none', imageOrientation: 'none' });
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(16, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  const out = { tex: t, w: bmp.width, h: bmp.height };
  bmp.close();
  return out;
}

const pageTex = await loadTex(ROOT + 'page.png');
const tileTex = await loadTex(ROOT + 'layers/tile.png');
const layerTex = {};
await Promise.all(layout.layers.filter((l) => !l.tile).map(async (l) => (layerTex[l.name] = await loadTex(ROOT + `layers/${l.name}.png`))));
const byName = Object.fromEntries(layout.layers.map((l) => [l.name, l]));

// ---------------------------------------------------------------- timing of the pieces
const deg = Math.PI / 180;
// Explicit lifts: [start, end] of the lift, peak height (px), stand-up angle, resting height, drift.
const LIFTS = {
  button: { win: [0.2, 1.2], z: 22, a: 10 },
  'chip-a': { win: [0.1, 1.2], z: 62, a: 30 },
  'chip-b': { win: [0.18, 1.28], z: 72, a: 30 },
  'chip-c': { win: [0.26, 1.35], z: 80, a: 30 },
  popup: { win: [0.25, 1.7], z: 64, a: 16, z0: 22 },
  'strip-card': { win: [1.35, 2.45], z: 108, a: 46 },
  'week-card': { win: [1.45, 2.6], z: 118, a: 46 },
  'hours-card': { win: [1.55, 2.7], z: 130, a: 46 },
  stamp: { win: [1.5, 2.5], z: 200, a: 54, dx: 240 },
  'yt-chip': { win: [1.5, 2.5], z: 200, a: 54, dx: -240 },
  'step-3': { win: [5.45, 6.3], z: 112, a: 30, z0: 22 },
};
// Everything after the dashboard lifts a little as it comes up through the frame.
const NEAR = {
  'limit-0': [26, 14], 'limit-1': [30, 14], 'limit-2': [24, 14], 'limit-3': [28, 14],
  'sites-card': [30, 10], 'lock-card': [40, 18], cancel: [36, 24],
  'step-1': [24, 12], 'step-2': [34, 12], 'step-4': [36, 12], 'step-5': [22, 12],
  'fact-a': [26, 12], 'fact-b': [32, 12], 'fact-c': [28, 12], 'store-pill': [40, 22], 'footer-button': [22, 8],
};
const BASE_Z = 6;

function layerState(L, t, Ly) {
  const s = { x: L.x, y: L.y, w: L.w, h: L.h, z: BASE_Z, a: 0, opacity: 1, haze: 0, scale: 1 };
  const e = LIFTS[L.name];
  if (e) {
    const u = smoother(range(t, e.win[0], e.win[1]));
    const z0 = e.z0 ?? BASE_Z;
    s.z = mix(z0, e.z, u);
    s.a = e.a * deg * u;
    if (e.dx) {
      // The two chips that fly out past the frame edges are gone once they've passed.
      s.x += e.dx * smoother(range(t, e.win[0], e.win[1] + 0.3));
      s.haze = smooth(range(t, 2.8, 3.3));
      s.opacity = 1 - smooth(range(t, 3.2, 3.4));
    }
  } else if (NEAR[L.name]) {
    const [z, a] = NEAR[L.name];
    const cy = L.y + L.h / 2;
    const u = smoother((Ly - (cy - 1000)) / 750);
    s.z = mix(BASE_Z, z, u);
    s.a = a * deg * u;
  }
  // The dive: hero pieces settle back onto the card; everything below the hero fades into the haze.
  const settle = smoother(range(t, 9.47, 9.92));
  if (L.y < HERO) {
    s.z = mix(s.z, BASE_Z, settle);
    s.a = mix(s.a, 0, settle);
  } else {
    const f = smooth(range(t, 9.47, 9.78));
    s.haze = f;
    s.opacity = 1 - smooth(range(t, 9.72, 9.86));
  }
  return s;
}

// The four padlock tiles. Their hang and end positions are set where they should land in the frame
// (screen x, screen y, height above the page, size on screen) and turned into world positions once.
function unproject(c, sx, sy, z, sizePx) {
  const dir = [0, 0, 0];
  for (let k = 0; k < 3; k++) dir[k] = c.fwd[k] * F + c.right[k] * (sx - W / 2) + c.up[k] * (H / 2 - sy);
  const s = (z - c.eye[2]) / dir[2];
  return [c.eye[0] + dir[0] * s, c.eye[1] + dir[1] * s, z, (sizePx * s * F) / F];
}
const HANG_AT = cam.at(1.35);
const TILE_HANG = [
  [70, 230, 150, 150],
  [210, 128, 250, 190],
  [1376, 206, 170, 160],
  [1226, 116, 280, 200],
].map(([sx, sy, z, px]) => unproject(HANG_AT, sx, sy, z, px));
const END_AT = cam.at(10.5);
const TILE_END = [
  [222, 292, 40, 118],
  [96, 1060, 1650, 430],
  [1402, 650, 60, 108],
  [1350, 1090, 1650, 450],
].map(([sx, sy, z, px]) => unproject(END_AT, sx, sy, z, px));
const TILE_END_FROM = [
  [-160, 120, 300, 200],
  [-200, 1500, 1650, 430],
  [1640, 760, 60, 108],
  [1700, 1500, 1650, 450],
].map(([sx, sy, z, px]) => unproject(END_AT, sx, sy, z, px));
function tileStates(t, c) {
  const out = [];
  for (let i = 0; i < 4; i++) {
    const L = byName[`tile-${i}`];
    let x, y, z, size, opacity = 1;
    if (t < 3.4) {
      const u = smoother(range(t, 0.1 + i * 0.05, 1.35));
      const [hx, hy, hz, hs] = TILE_HANG[i];
      const trail = 300 * smoother(range(t, 1.2, 2.4));
      const bob = Math.sin(t * 1.3 + i * 1.7) * 6 * u;
      x = mix(L.x + L.w / 2, hx, u);
      y = mix(L.y + L.h / 2, hy, u) + trail + bob;
      z = mix(4, hz, u);
      size = mix(L.w, hs, u);
    } else if (i === 1 && t > 4.9 && t < 5.9) {
      // A tile drifts past the left edge, close to the lens and out of focus, at 5.4.
      const u = range(t, 4.9, 5.9);
      x = mix(470, 130, u);
      y = c.look[1] + 300;
      z = 450;
      size = 150;
    } else if (t >= 9.5) {
      // The corner tiles arrive with the dive; the two big blurs only drift in once the card has landed.
      const u = i % 2 ? smoother(range(t, 9.95, 10.75)) : smoother(range(t, 9.55, 10.15));
      if (i % 2 && t < 9.95) continue;
      const e = TILE_END[i];
      const f = TILE_END_FROM[i];
      const drift = smooth(range(t, 10, DURATION));
      x = mix(f[0], e[0], u) + Math.sin(t * 0.7 + i) * 3 * drift;
      y = mix(f[1], e[1], u) + Math.cos(t * 0.6 + i * 2) * 3 * drift;
      z = mix(f[2], e[2], u);
      size = mix(f[3], e[3], u);
    } else continue;
    // The texture is the bare tile; draw it 256/240 bigger so the rounded square itself is `size` wide.
    const full = size * (256 / 240);
    out.push({ tile: true, x: x - full / 2, y: y - full / 2, w: full, h: full, z, a: 0, opacity, haze: 0, scale: 1, pad: 0 });
  }
  return out;
}

// The LOCKED stamp slams onto the end card's top-right corner on the hit.
function endStamp(t) {
  if (t < 9.97) return null;
  const u = range(t, 9.97, 10.09);
  const L = byName.stamp;
  const scale = mix(1.15, 1, 1 - (1 - u) * (1 - u)) * 1.2;
  const w = L.w * scale;
  const h = L.h * scale;
  return { name: 'stamp', x: 1408 - w / 2, y: 14 - h / 2, w, h, z: 10, a: 0, opacity: smooth(range(t, 9.97, 10.0)), haze: 0, pad: PAD * scale, noShadow: true };
}

// ---------------------------------------------------------------- drawing
function setCam(prog, c) {
  gl.uniform3fv(prog.u.uEye, c.eye);
  gl.uniform3fv(prog.u.uFwd, c.fwd);
  gl.uniform3fv(prog.u.uUp, c.up);
  gl.uniform2f(prog.u.uRes, SW, SH);
  gl.uniform1f(prog.u.uF, F * 2);
}
// A flat-or-standing quad: (x, y, w, h) is the piece's rect on the page, `pad` the transparent margin
// baked into its texture; it turns about its own middle so the top edge rises toward the lens.
function quadAxes(s, pad) {
  const ca = Math.cos(s.a);
  const sa = Math.sin(s.a);
  const w = s.w + pad * 2;
  const h = s.h + pad * 2;
  const cx = s.x + s.w / 2;
  const cy = s.y + s.h / 2;
  const ax = [w, 0, 0];
  const ay = [0, h * ca, -h * sa];
  const origin = [cx - w / 2, cy - (h / 2) * ca, s.z + (h / 2) * sa];
  return { origin, ax, ay };
}
function drawQuad(prog, origin, ax, ay) {
  gl.uniform3fv(prog.u.uOrigin, origin);
  gl.uniform3fv(prog.u.uAx, ax);
  gl.uniform3fv(prog.u.uAy, ay);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

function renderScene(t) {
  const c = cam.at(t);
  gl.bindFramebuffer(gl.FRAMEBUFFER, scene.fb);
  gl.viewport(0, 0, SW, SH);
  gl.disable(gl.BLEND);

  gl.useProgram(FLOOR.p);
  setCam(FLOOR, c);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  // The page's outline: full page → the hero in the dive, 24px → 54px corners (38px on screen).
  const m = smooth(range(t, 9.6, 9.97));
  const mask = [0, 0, W, mix(PH, HERO, m)];
  const radius = mix(24, 54, smooth(range(t, 9.47, 9.97)));

  gl.useProgram(PAGE_SHADOW.p);
  setCam(PAGE_SHADOW, c);
  gl.uniform4fv(PAGE_SHADOW.u.uMask, mask);
  gl.uniform1f(PAGE_SHADOW.u.uRadius, radius);
  gl.uniform1f(PAGE_SHADOW.u.uAmount, 0.17);
  drawQuad(PAGE_SHADOW, [-400, -400, 0], [W + 800, 0, 0], [0, PH + 800, 0]);

  gl.useProgram(PAGE.p);
  setCam(PAGE, c);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, pageTex.tex);
  gl.uniform1i(PAGE.u.uTex, 0);
  gl.uniform4fv(PAGE.u.uMask, mask);
  gl.uniform1f(PAGE.u.uRadius, radius);
  gl.uniform1f(PAGE.u.uFade, smooth(range(t, 9.47, 9.78)));
  gl.uniform1f(PAGE.u.uFadeY, HERO - 30);
  drawQuad(PAGE, [0, 0, 0], [W, 0, 0], [0, PH, 0]);

  // Pieces, lowest first: each one's shadow, then the piece.
  const items = [];
  for (const L of layout.layers) {
    if (L.tile) continue;
    const s = layerState(L, t, c.look[1]);
    if (s.opacity <= 0.001) continue;
    items.push({ ...s, name: L.name, pad: PAD });
  }
  items.push(...tileStates(t, c));
  const st = endStamp(t);
  if (st) items.push(st);
  items.sort((a, b) => a.z - b.z);

  for (const s of items) {
    const tex = s.tile ? tileTex : layerTex[s.name];
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex.tex);
    if (!s.noShadow && !s.tile) {
      // Shadow: offset (0.10z, 4 + 0.36z), blurred 7 + 0.5z, 26%, on the floor under the footprint.
      const blur = 7 + 0.5 * s.z;
      const margin = blur * 1.5;
      const ca = Math.cos(s.a);
      const fw = s.w + PAD * 2;
      const fh = (s.h + PAD * 2) * ca;
      const ox = s.x + s.w / 2 - fw / 2 + 0.1 * s.z;
      const oy = s.y + s.h / 2 - fh / 2 + 4 + 0.36 * s.z;
      gl.useProgram(SHADOW.p);
      setCam(SHADOW, c);
      gl.uniform1i(SHADOW.u.uTex, 0);
      const qw = fw + margin * 2;
      const qh = fh + margin * 2;
      gl.uniform4f(SHADOW.u.uUvMap, -margin / fw, -margin / fh, qw / fw, qh / fh);
      gl.uniform1f(SHADOW.u.uBlurUv, blur / fw);
      gl.uniform1f(SHADOW.u.uLod, clamp(Math.log2(blur * 2 * (tex.w / (fw * 2))) - 0.5, 0, 9));
      gl.uniform1f(SHADOW.u.uAmount, 0.26 * s.opacity * (1 - s.haze));
      drawQuad(SHADOW, [ox - margin, oy - margin, 0.5], [qw, 0, 0], [0, qh, 0]);
    }
    gl.useProgram(LAYER.p);
    setCam(LAYER, c);
    gl.uniform1i(LAYER.u.uTex, 0);
    gl.uniform1f(LAYER.u.uOpacity, s.opacity);
    gl.uniform1f(LAYER.u.uHaze, s.haze);
    const q = quadAxes(s, s.pad);
    drawQuad(LAYER, q.origin, q.ax, q.ay);
  }
  gl.disable(gl.BLEND);
  return c;
}

function dof(c, weight) {
  for (const t of scene.texs) {
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.generateMipmap(gl.TEXTURE_2D);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, accum.fb);
  gl.viewport(0, 0, W, H);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE);
  gl.useProgram(DOF.p);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, scene.texs[0]);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, scene.texs[1]);
  gl.uniform1i(DOF.u.uCol, 0);
  gl.uniform1i(DOF.u.uDep, 1);
  gl.uniform2f(DOF.u.uRes, W, H);
  gl.uniform1f(DOF.u.uFocus, c.focus);
  gl.uniform1f(DOF.u.uWeight, weight);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.disable(gl.BLEND);
  gl.activeTexture(gl.TEXTURE0);
}

// ---------------------------------------------------------------- titles
function words(el, text) {
  el.innerHTML = '';
  return text.split(' ').map((w, i, a) => {
    const s = document.createElement('span');
    s.className = 'w';
    s.textContent = w + (i < a.length - 1 ? ' ' : '');
    el.append(s);
    return s;
  });
}
const w1 = words(document.getElementById('line1'), LINE1);
const w2 = words(document.getElementById('line2'), LINE2);
const badge = document.getElementById('badge');
function titles(t) {
  const b = smooth(range(t, 10.02, 10.32));
  badge.style.opacity = b;
  badge.style.transform = `translateX(-50%) translateY(${(1 - b) * 8}px)`;
  const word = (el, start) => {
    const u = easeOutQuad(range(t, start, start + 0.34));
    el.style.opacity = smooth(u * 1.4);
    el.style.transform = `translateY(${(1 - u) * 16}px)`;
    el.style.filter = u >= 1 ? 'none' : `blur(${(1 - u) * 12}px)`;
  };
  w1.forEach((el, i) => word(el, 10.12 + i * 0.06));
  w2.forEach((el, i) => word(el, 10.36 + i * 0.05));
}

// ---------------------------------------------------------------- seek
window.seek = async (t, sub = SUBFRAMES) => {
  t = clamp(t, 0, DURATION);
  gl.bindFramebuffer(gl.FRAMEBUFFER, accum.fb);
  gl.viewport(0, 0, W, H);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  for (let i = 0; i < sub; i++) {
    const ts = sub > 1 ? t + (i / (sub - 1) - 0.5) * SHUTTER : t;
    const c = renderScene(clamp(ts, 0, DURATION));
    dof(c, 1 / sub);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, W, H);
  gl.useProgram(OUT.p);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, accum.texs[0]);
  gl.uniform1i(OUT.u.uAcc, 0);
  gl.uniform2f(OUT.u.uRes, W, H);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  titles(t);
  const px = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); // waits for the GPU
  await new Promise((r) => requestAnimationFrame(() => r()));
  return t;
};
window.camAt = (t) => cam.at(t);
window.filmReady = true;
