// Renders the fly-over film from film/render/film.html in Chrome for Testing on the real GPU.
//
//   cd tools && node film/render.mjs stills [--sub=16] [--t=0,1.6,2.5]
//   cd tools && node film/render.mjs video [--fps=60] [--sub=16] [--out=../dist/film/lock-in-flyover.mp4]
//
// Stills go to tools/shots/film/stills/. The video is H.264, yuv420p.

import puppeteer from 'puppeteer-core';
import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME } from '../chrome-path.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..'); // tools/
const args = Object.fromEntries(process.argv.slice(3).map((a) => a.replace(/^--/, '').split('=')));
const mode = process.argv[2] || 'stills';
const sub = Number(args.sub || 16);

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png' };
const server = http.createServer((q, r) => {
  const f = path.join(ROOT, decodeURIComponent(new URL(q.url, 'http://x').pathname));
  if (!f.startsWith(ROOT) || !existsSync(f) || statSync(f).isDirectory()) return r.writeHead(404).end();
  r.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
  createReadStream(f).pipe(r);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 600000,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--hide-scrollbars', '--force-color-profile=srgb'],
});
try {
  const page = await browser.newPage();
  page.on('console', (m) => console.log('[page]', m.text()));
  page.on('pageerror', (e) => console.log('[page error]', e.message));
  await page.setViewport({ width: 1440, height: 1152, deviceScaleFactor: 1 });
  const qs = new URLSearchParams({ sub: String(sub), ...(args.line1 ? { line1: args.line1 } : {}), ...(args.line2 ? { line2: args.line2 } : {}) });
  await page.goto(`http://127.0.0.1:${port}/film/render/film.html?${qs}`);
  await page.waitForFunction(() => window.filmReady, { timeout: 120000 });
  await page.evaluate(() => document.fonts.ready);
  console.log('GPU:', JSON.stringify(await page.evaluate(() => window.glInfo)));
  const clip = { x: 0, y: 0, width: 1440, height: 1152 };

  if (mode === 'stills') {
    const OUT = path.join(ROOT, 'shots/film/stills');
    mkdirSync(OUT, { recursive: true });
    const times = (args.t || '0,1.6,2.5,5,6.5,9.3,11').split(',').map(Number);
    for (const t of times) {
      const t0 = Date.now();
      await page.evaluate((t) => window.seek(t), t);
      const f = path.join(OUT, `t${t.toFixed(2)}.png`);
      await page.screenshot({ path: f, clip });
      console.log('still', t, '→', f, `${Date.now() - t0}ms`);
    }
  } else {
    const fps = Number(args.fps || 60);
    const out = path.resolve(ROOT, args.out || '../dist/film/lock-in-flyover.mp4');
    mkdirSync(path.dirname(out), { recursive: true });
    const frames = Math.round(14.5 * fps);
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-', '-c:v', 'libx264', '-preset', 'slow', '-crf', '14', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] });
    const t0 = Date.now();
    for (let i = 0; i < frames; i++) {
      await page.evaluate((t) => window.seek(t), i / fps);
      const buf = await page.screenshot({ clip, type: 'png' });
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
      if (i % 30 === 0) console.log(`frame ${i}/${frames}  ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    }
    ff.stdin.end();
    await new Promise((r) => ff.on('close', r));
    console.log('video →', out);
  }
} catch (e) {
  console.error('ERROR', e);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
