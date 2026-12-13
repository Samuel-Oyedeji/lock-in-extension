// Captures the film page: the full page with every [data-layer] hidden, then each layer alone on
// transparency with 28px padding, plus layout.json with every layer's page position.
//
//   cd tools && node film/capture-page.mjs [--footer-pad=260]

import puppeteer from 'puppeteer-core';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHROME } from '../chrome-path.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(here, '../shots/film/page');
const PAD = 28;
const footerPad = (process.argv.find((a) => a.startsWith('--footer-pad=')) || '').split('=')[1];
rmSync(OUT, { recursive: true, force: true });
mkdirSync(path.join(OUT, 'layers'), { recursive: true });

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--hide-scrollbars', '--force-color-profile=srgb'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await page.goto(pathToFileURL(path.join(here, 'page/index.html')).href, { waitUntil: 'networkidle0' });
  if (footerPad) await page.evaluate((v) => document.documentElement.style.setProperty('--footer-pad', v + 'px'), footerPad);
  await page.evaluate(() => document.fonts.ready);
  const din = await page.evaluate(() => document.fonts.check('700 100px "DIN Condensed"'));
  const fam = await page.evaluate(() => {
    const c = document.createElement('canvas').getContext('2d');
    const w = (f) => ((c.font = `700 100px ${f}`), c.measureText('LOCK IN WWW').width);
    return { din: w('"DIN Condensed"'), fallback: w('monospace') };
  });
  if (!din || Math.abs(fam.din - fam.fallback) < 1) throw new Error('DIN Condensed did not load');
  // Scroll once to the bottom so anything lazy settles.
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 800) (window.scrollTo(0, y), await new Promise((r) => setTimeout(r, 30)));
    window.scrollTo(0, 0);
  });

  const layout = await page.evaluate(() => {
    const r = (el) => {
      const b = el.getBoundingClientRect();
      return { x: b.left + scrollX, y: b.top + scrollY, w: b.width, h: b.height };
    };
    const lineMid = (el) => {
      const b = el.getBoundingClientRect();
      const lh = parseFloat(getComputedStyle(el).fontSize) * 0.9;
      return b.top + scrollY + lh / 2;
    };
    return {
      pageW: document.body.scrollWidth,
      pageH: document.documentElement.scrollHeight,
      layers: [...document.querySelectorAll('[data-layer]')].map((el) => ({ name: el.dataset.layer, tile: el.hasAttribute('data-tile'), ...r(el) })),
      marks: {
        heroH: r(document.querySelector('#hero')).h,
        dashTitle: lineMid(document.querySelector('#dash-title')),
        footerTitle: lineMid(document.querySelector('#footer-title')),
        sections: Object.fromEntries([...document.querySelectorAll('section')].map((s) => [s.id, r(s)])),
      },
    };
  });
  layout.pad = PAD;

  // Chrome wraps very tall screenshots, so every grab shifts the body up and shoots near the top of a
  // short viewport instead of relying on captureBeyondViewport.
  await page.addStyleTag({ content: 'body{transform:translateY(calc(var(--shift,0) * -1px))}' });
  async function grab(x, y, w, h, file, transparent) {
    const shift = Math.max(0, Math.floor(y) - 10);
    await page.setViewport({ width: 1440, height: Math.ceil(h + 40), deviceScaleFactor: 2 });
    await page.evaluate((v) => document.body.style.setProperty('--shift', v), shift);
    await page.screenshot({ path: file, omitBackground: transparent, clip: { x, y: y - shift, width: w, height: h } });
  }

  // The page with every layer hidden, in 1500px chunks stitched together.
  await page.addStyleTag({ content: '[data-layer]{visibility:hidden!important}' });
  const chunks = [];
  for (let y = 0; y < layout.pageH; y += 1500) {
    const f = path.join(OUT, `chunk-${chunks.length}.png`);
    await grab(0, y, 1440, Math.min(1500, layout.pageH - y), f, false);
    chunks.push(f);
  }
  execFileSync('python3', ['-c', `
import sys
from PIL import Image
Image.MAX_IMAGE_PIXELS = None
ims = [Image.open(f).convert('RGB') for f in sys.argv[2:]]
out = Image.new('RGB', (ims[0].width, sum(i.height for i in ims)))
y = 0
for i in ims:
    out.paste(i, (0, y)); y += i.height
out.save(sys.argv[1])
`, path.join(OUT, 'page.png'), ...chunks]);
  for (const f of chunks) rmSync(f);
  await page.evaluate(() => [...document.querySelectorAll('style')].pop().remove());

  // Each layer alone.
  await page.addStyleTag({ content: 'html,body,section{background:transparent!important} body *{visibility:hidden!important} .__keep,.__keep *{visibility:visible!important}' });
  for (const L of layout.layers) {
    if (L.tile) continue;
    await page.evaluate((n) => document.querySelector(`[data-layer="${n}"]`).classList.add('__keep'), L.name);
    await grab(L.x - PAD, L.y - PAD, L.w + PAD * 2, L.h + PAD * 2, path.join(OUT, 'layers', `${L.name}.png`), true);
    await page.evaluate((n) => document.querySelector(`[data-layer="${n}"]`).classList.remove('__keep'), L.name);
    console.log('·', L.name, Math.round(L.w) + 'x' + Math.round(L.h), '@', Math.round(L.x) + ',' + Math.round(L.y));
  }
  // One big padlock tile texture shared by all four tiles (they grow to ~200px).
  await page.evaluate(() => {
    const d = document.createElement('div');
    d.className = '__keep';
    d.style.cssText = 'position:absolute;left:0;top:0;width:256px;height:256px';
    d.innerHTML = document.querySelector('#padlock').outerHTML.replace('<symbol', '<svg width="256" height="256"').replace('</symbol>', '</svg>');
    document.body.prepend(d);
  });
  await grab(0, 0, 256, 256, path.join(OUT, 'layers', 'tile.png'), true);

  writeFileSync(path.join(OUT, 'layout.json'), JSON.stringify(layout, null, 2));
  console.log('page', layout.pageW + 'x' + layout.pageH, 'marks', JSON.stringify(layout.marks.dashTitle), JSON.stringify(layout.marks.footerTitle));
} catch (e) {
  console.error('ERROR', e);
  process.exitCode = 1;
} finally {
  await browser.close();
}
