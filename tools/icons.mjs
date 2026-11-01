// Renders the toolbar icon from SVG at every size the manifest needs.
import puppeteer from 'puppeteer-core';
import { CHROME } from './chrome-path.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension/icons');
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <rect x="4" y="4" width="120" height="120" rx="26" fill="#1b2e4b"/>
  <path d="M42 58V44a22 22 0 0 1 44 0v14" fill="none" stroke="#e7eee4" stroke-width="12" stroke-linecap="round"/>
  <rect x="28" y="56" width="72" height="54" rx="9" fill="#e7eee4"/>
  <rect x="58" y="70" width="12" height="24" rx="6" fill="#c8342b"/>
</svg>`;

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
const page = await browser.newPage();
for (const size of [16, 32, 48, 128]) {
  await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
  await page.setContent(`<style>html,body{margin:0;background:transparent}</style><img src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}" width="${size}" height="${size}">`);
  await page.screenshot({ path: `${out}/icon${size}.png`, omitBackground: true });
}
await browser.close();
console.log('icons written to', out);
