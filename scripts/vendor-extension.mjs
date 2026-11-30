// Copies third-party browser bundles used by the MV3 extension into extension/vendor/.
// Usage: node scripts/vendor-extension.mjs [--check]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = [
  { from: 'node_modules/tldts/dist/index.esm.min.js', to: 'extension/vendor/tldts.esm.min.js' },
  { from: 'node_modules/tldts/LICENSE', to: 'extension/vendor/tldts.LICENSE' }
];

const checkOnly = process.argv.includes('--check');
let stale = 0;
for (const { from, to } of FILES) {
  const src = path.join(root, from);
  const dest = path.join(root, to);
  if (!fs.existsSync(src)) {
    console.error(`Missing ${from}; run npm install first.`);
    process.exit(1);
  }
  const bytes = fs.readFileSync(src);
  const upToDate = fs.existsSync(dest) && fs.readFileSync(dest).equals(bytes);
  if (checkOnly) {
    if (!upToDate) {
      console.error(`Out of date: ${to} (run npm run vendor:ext)`);
      stale += 1;
    }
    continue;
  }
  if (!upToDate) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes);
    console.log(`Vendored ${from} -> ${to}`);
  }
}
if (checkOnly && stale > 0) process.exit(1);
