import { readdirSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Chrome for Testing (branded Chrome no longer accepts --load-extension). Override with CHROME=/path/to/chrome.
function find() {
  if (process.env.CHROME) return process.env.CHROME;
  const base = path.join(os.homedir(), '.cache/puppeteer/chrome');
  if (!existsSync(base)) return null;
  for (const dir of readdirSync(base).sort().reverse()) {
    const p = path.join(base, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    if (existsSync(p)) return p;
    const x = path.join(base, dir, 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    if (existsSync(x)) return x;
    const l = path.join(base, dir, 'chrome-linux64/chrome');
    if (existsSync(l)) return l;
  }
  return null;
}
export const CHROME = find();
if (!CHROME) throw new Error('Chrome for Testing not found. Run: npx @puppeteer/browsers install chrome@stable');
