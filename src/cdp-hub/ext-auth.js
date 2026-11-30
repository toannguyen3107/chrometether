import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXT_AUTH_PROTOCOL = 1;
export const EXT_AUTH_TIMEOUT_MS = 5000;

const NONCE_RE = /^[0-9a-f]{32,128}$/;
const HEX_RE = /^[0-9a-f]+$/;
const DEFAULT_EXTENSION_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'extension'
);

export function createNonce() {
  return crypto.randomBytes(32).toString('hex');
}

export function isValidNonce(value) {
  return typeof value === 'string' && NONCE_RE.test(value);
}

/**
 * HMAC proof that one side knows the hub token. The role label ('ext' or 'hub') keeps one side's
 * proof from being reflected back as the other side's proof.
 */
export function computeAuthMac(token, role, hubNonce, extNonce) {
  if (role !== 'ext' && role !== 'hub') {
    throw new Error(`Invalid auth role: ${role}`);
  }
  return crypto
    .createHmac('sha256', String(token))
    .update(`chrometether-${role}-auth|${hubNonce}|${extNonce}`)
    .digest('hex');
}

export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!HEX_RE.test(a) || !HEX_RE.test(b)) return false;
  if (a.length !== b.length || a.length % 2 !== 0) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/**
 * Write `hub-token.json` into the unpacked extension folder so the extension can read the shared
 * secret from its own package. Only writes when the folder contains a manifest.json.
 * Returns the file path, or null when nothing was written.
 */
export function writeExtensionPairingFile({ token, port }, extensionDir = DEFAULT_EXTENSION_DIR) {
  if (!token || !fs.existsSync(path.join(extensionDir, 'manifest.json'))) return null;
  const filePath = path.join(extensionDir, 'hub-token.json');
  const payload = `${JSON.stringify({ token, port }, null, 2)}\n`;
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === payload) return filePath;
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
    return filePath;
  } catch {
    return null;
  }
}
