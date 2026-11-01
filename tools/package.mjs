// Builds the zip to upload to the Chrome Web Store: dist/lock-in-<version>.zip, containing only the
// extension folder (no .DS_Store or other junk), after checking the manifest against the store's limits.
//
//   cd tools && npm run package

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../extension');
const DIST = path.resolve(here, '../dist');
const m = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));

const problems = [];
if (m.manifest_version !== 3) problems.push('manifest_version must be 3');
if (!/^\d+(\.\d+){0,3}$/.test(m.version)) problems.push(`version "${m.version}" isn't 1-4 dot-separated numbers`);
if (m.name.length > 75) problems.push('name is over 75 characters');
if (m.description.length > 132) problems.push(`description is ${m.description.length} characters (max 132)`);
for (const size of ['16', '48', '128']) if (!m.icons?.[size]) problems.push(`missing ${size}px icon`);
if (problems.length) {
  console.error('Not packaged:\n- ' + problems.join('\n- '));
  process.exit(1);
}

mkdirSync(DIST, { recursive: true });
const zip = path.join(DIST, `lock-in-${m.version}.zip`);
rmSync(zip, { force: true });
execFileSync('zip', ['-r', '-X', '-q', zip, '.', '-x', '*.DS_Store', '-x', '__MACOSX*'], { cwd: EXT });
const files = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n');
console.log(`${path.relative(process.cwd(), zip)}  ${(statSync(zip).size / 1024).toFixed(1)} KB, ${files.length} files`);
