// Shared-secret mutual authentication with the local ChromeTether hub.
// Pure functions (no chrome.* APIs) so Node tests can check parity with src/cdp-hub/ext-auth.js.

export const HUB_AUTH_PROTOCOL = 1;
const DEFAULT_HUB_PORT = 19222;
const encoder = new TextEncoder();

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function authMessage(role, hubNonce, extNonce) {
  return encoder.encode(`chrometether-${role}-auth|${hubNonce}|${extNonce}`);
}

function importHmacKey(token, usages) {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(String(token)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages
  );
}

export function createNonce() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

export async function computeAuthMac(token, role, hubNonce, extNonce) {
  const key = await importHmacKey(token, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, authMessage(role, hubNonce, extNonce)));
}

/** Constant-time check of a peer's proof (WebCrypto verify). */
export async function verifyAuthMac(token, role, hubNonce, extNonce, macHex) {
  const signature = fromHex(macHex);
  if (!signature || signature.length !== 32) return false;
  const key = await importHmacKey(token, ['verify']);
  return crypto.subtle.verify('HMAC', key, signature, authMessage(role, hubNonce, extNonce));
}

export function parsePairing(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  if (token.length < 16) return null;
  const port = Number.isInteger(raw.port) && raw.port > 0 && raw.port <= 65535 ? raw.port : DEFAULT_HUB_PORT;
  return { token, port };
}
