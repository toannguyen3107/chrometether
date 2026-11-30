import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HUB_SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HUB_SRC_DIR, '..', '..');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');
// Modules outside src/cdp-hub that the hub process also loads.
const HUB_EXTRA_FILES = [
  'src/util/is-main.js',
  'extension/cookie-domain.js',
  'extension/vendor/tldts.esm.min.js'
].map(rel => path.join(REPO_ROOT, rel));

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Release version of the hub, taken from package.json. */
export const HUB_VERSION = readPackageVersion();

function hashFile(hash, label, filePath) {
  hash.update(`${label}\n`);
  try {
    hash.update(fs.readFileSync(filePath));
  } catch {
    hash.update('unreadable');
  }
  hash.update('\n');
}

/**
 * Fingerprint of the hub code currently on disk: the package.json version (re-read on every call),
 * every `.js` file in the hub source folder (sorted by name) and the modules the hub loads from
 * elsewhere in the repo. Processes started from the same checkout compute the same id; editing any of
 * those files or bumping the version produces a new id, so `ensureHubDaemon` can replace a stale daemon.
 */
export function computeHubBuildId(
  srcDir = HUB_SRC_DIR,
  version = readPackageVersion(),
  extraFiles = srcDir === HUB_SRC_DIR ? HUB_EXTRA_FILES : []
) {
  const hash = crypto.createHash('sha256');
  hash.update(`version:${version}\n`);
  let files = [];
  try {
    files = fs.readdirSync(srcDir).filter(f => f.endsWith('.js')).sort();
  } catch {
    files = [];
  }
  for (const file of files) {
    hashFile(hash, `file:${file}`, path.join(srcDir, file));
  }
  for (const file of extraFiles) {
    hashFile(hash, `extra:${path.relative(REPO_ROOT, file).split(path.sep).join('/')}`, file);
  }
  return hash.digest('hex').slice(0, 12);
}

// Build id of the code this process loaded, computed once at startup: a long-running hub keeps
// reporting the code it actually runs even after the files on disk change.
const LOADED_BUILD_ID = computeHubBuildId();

export function getHubBuildId() {
  return LOADED_BUILD_ID;
}
