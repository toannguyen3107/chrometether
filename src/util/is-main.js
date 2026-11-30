import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function normalizeForCompare(p) {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Keep the resolved path when the file does not exist.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * True when the module identified by `importMetaUrl` is the process entry point.
 * Handles percent-encoded characters (spaces, non-ASCII), Windows drive letters and case,
 * and symlinked entry points.
 */
export function isMainModule(importMetaUrl, argv1 = process.argv[1]) {
  if (!importMetaUrl || !argv1) return false;
  let modulePath;
  try {
    modulePath = fileURLToPath(importMetaUrl);
  } catch {
    return false;
  }
  return normalizeForCompare(modulePath) === normalizeForCompare(argv1);
}
