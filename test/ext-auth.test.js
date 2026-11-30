import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as extAuth from '../extension/hub-auth.js';
import * as hubAuth from '../src/cdp-hub/ext-auth.js';

const TOKEN = 'f'.repeat(48);
const HUB_NONCE = '1a'.repeat(32);
const EXT_NONCE = '2b'.repeat(32);

test('extension WebCrypto MAC equals the hub node:crypto MAC for both roles', async () => {
  for (const role of ['ext', 'hub']) {
    assert.equal(
      await extAuth.computeAuthMac(TOKEN, role, HUB_NONCE, EXT_NONCE),
      hubAuth.computeAuthMac(TOKEN, role, HUB_NONCE, EXT_NONCE)
    );
  }
  assert.notEqual(
    hubAuth.computeAuthMac(TOKEN, 'ext', HUB_NONCE, EXT_NONCE),
    hubAuth.computeAuthMac(TOKEN, 'hub', HUB_NONCE, EXT_NONCE)
  );
});

test('extension accepts the hub proof and rejects reflected, foreign or malformed proofs', async () => {
  const hubProof = hubAuth.computeAuthMac(TOKEN, 'hub', HUB_NONCE, EXT_NONCE);
  assert.equal(await extAuth.verifyAuthMac(TOKEN, 'hub', HUB_NONCE, EXT_NONCE, hubProof), true);
  const reflected = hubAuth.computeAuthMac(TOKEN, 'ext', HUB_NONCE, EXT_NONCE);
  assert.equal(await extAuth.verifyAuthMac(TOKEN, 'hub', HUB_NONCE, EXT_NONCE, reflected), false);
  const foreign = hubAuth.computeAuthMac('e'.repeat(48), 'hub', HUB_NONCE, EXT_NONCE);
  assert.equal(await extAuth.verifyAuthMac(TOKEN, 'hub', HUB_NONCE, EXT_NONCE, foreign), false);
  for (const bad of ['', 'zz', hubProof.slice(0, 10), `${hubProof}00`, null, undefined]) {
    assert.equal(await extAuth.verifyAuthMac(TOKEN, 'hub', HUB_NONCE, EXT_NONCE, bad), false);
  }
});

test('hub helpers: nonces, constant-time compare, role validation', () => {
  const nonce = hubAuth.createNonce();
  assert.match(nonce, /^[0-9a-f]{64}$/);
  assert.notEqual(nonce, hubAuth.createNonce());
  assert.equal(hubAuth.isValidNonce(nonce), true);
  assert.equal(hubAuth.isValidNonce('xyz'), false);
  assert.equal(hubAuth.isValidNonce('ab'.repeat(8)), false);
  assert.match(extAuth.createNonce(), /^[0-9a-f]{64}$/);
  const mac = hubAuth.computeAuthMac(TOKEN, 'ext', HUB_NONCE, EXT_NONCE);
  assert.equal(hubAuth.safeEqualHex(mac, mac), true);
  assert.equal(hubAuth.safeEqualHex(mac, `${mac.slice(0, -1)}${mac.endsWith('0') ? '1' : '0'}`), false);
  assert.equal(hubAuth.safeEqualHex(mac, 'zz'), false);
  assert.equal(hubAuth.safeEqualHex(mac, undefined), false);
  assert.throws(() => hubAuth.computeAuthMac(TOKEN, 'admin', HUB_NONCE, EXT_NONCE), /Invalid auth role/);
});

test('parsePairing validates the token and the port', () => {
  assert.deepEqual(extAuth.parsePairing({ token: ` ${TOKEN} `, port: 19333 }), { token: TOKEN, port: 19333 });
  assert.deepEqual(extAuth.parsePairing({ token: TOKEN }), { token: TOKEN, port: 19222 });
  assert.deepEqual(extAuth.parsePairing({ token: TOKEN, port: 70000 }), { token: TOKEN, port: 19222 });
  assert.equal(extAuth.parsePairing({ token: 'short' }), null);
  assert.equal(extAuth.parsePairing(null), null);
});

test('writeExtensionPairingFile writes only into an extension folder, atomically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-pairing-'));
  try {
    assert.equal(hubAuth.writeExtensionPairingFile({ token: TOKEN, port: 19222 }, dir), null);
    assert.equal(fs.existsSync(path.join(dir, 'hub-token.json')), false);
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
    const file = hubAuth.writeExtensionPairingFile({ token: TOKEN, port: 19222 }, dir);
    assert.equal(file, path.join(dir, 'hub-token.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { token: TOKEN, port: 19222 });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extension/hub-token.json is git-ignored and not web-accessible', () => {
  const gitignore = fs.readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(gitignore, /^extension\/hub-token\.json$/m);
  const manifest = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.ok(!JSON.stringify(manifest.web_accessible_resources || []).includes('hub-token'));
});
