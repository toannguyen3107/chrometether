import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as extDomain from '../extension/cookie-domain.js';
import { parseSetCookieHeaderLocal } from '../extension/set-cookie.js';
import { ContainerVault, parseSetCookieHeader } from '../src/cdp-hub/container-vault.js';
import * as hubDomain from '../src/cdp-hub/public-suffix.js';

// [label, Set-Cookie header, request URL, expected { domain, hostOnly } or null]
const CASES = [
  ['host-only cookie', 'a=1; Path=/', 'https://www.example.com/', { domain: 'www.example.com', hostOnly: true }],
  ['parent-domain cookie', 'a=1; Domain=example.com', 'https://www.example.com/', { domain: 'example.com', hostOnly: false }],
  ['leading dot ignored', 'a=1; Domain=.example.com', 'https://www.example.com/', { domain: 'example.com', hostOnly: false }],
  ['ICANN public suffix rejected', 'a=1; Domain=com', 'https://www.example.com/', null],
  ['multi-label public suffix rejected', 'a=1; Domain=co.uk', 'https://shop.example.co.uk/', null],
  ['private public suffix rejected', 'a=1; Domain=github.io', 'https://attacker.github.io/', null],
  ['public suffix equal to host becomes host-only', 'a=1; Domain=github.io', 'https://github.io/', { domain: 'github.io', hostOnly: true }],
  ['registrable domain under a private suffix allowed', 'a=1; Domain=attacker.github.io', 'https://www.attacker.github.io/', { domain: 'attacker.github.io', hostOnly: false }],
  ['unrelated domain rejected', 'a=1; Domain=other.com', 'https://example.com/', null],
  ['IP host with identical Domain is host-only', 'a=1; Domain=127.0.0.1', 'http://127.0.0.1:8080/', { domain: '127.0.0.1', hostOnly: true }],
  ['IP host with a suffix Domain rejected', 'a=1; Domain=0.0.1', 'http://127.0.0.1/', null],
  ['last Domain attribute wins', 'a=1; Domain=other.com; Domain=example.com', 'https://www.example.com/', { domain: 'example.com', hostOnly: false }],
  ['empty Domain attribute ignored', 'a=1; Domain=', 'https://www.example.com/', { domain: 'www.example.com', hostOnly: true }],
  ['localhost Domain equal to host is host-only', 'a=1; Domain=localhost', 'http://localhost:3000/', { domain: 'localhost', hostOnly: true }],
  ['__Host- with any Domain attribute rejected', '__Host-a=1; Path=/; Secure; Domain=github.io', 'https://github.io/', null],
  ['__Host- without Domain accepted', '__Host-a=1; Path=/; Secure', 'https://github.io/', { domain: 'github.io', hostOnly: true }]
];

for (const [label, header, url, expected] of CASES) {
  test(`Set-Cookie domain rules (hub and extension agree): ${label}`, () => {
    for (const [side, parse] of [['hub', parseSetCookieHeader], ['extension', parseSetCookieHeaderLocal]]) {
      const parsed = parse(header, url);
      const actual = parsed ? { domain: parsed.domain, hostOnly: parsed.hostOnly } : null;
      assert.deepEqual(actual, expected, `${side} parser`);
    }
  });
}

test('the hub uses the extension implementation (single source of truth)', () => {
  for (const name of ['normalizeCookieDomain', 'isIpHost', 'isPublicSuffixDomain', 'resolveCookieDomain', 'isStorableCookie']) {
    assert.equal(typeof extDomain[name], 'function', name);
    assert.equal(hubDomain[name], extDomain[name], name);
  }
});

test('isPublicSuffixDomain covers ICANN, private, IP and empty inputs', () => {
  for (const d of ['com', 'co.uk', 'github.io', '.com', 'COM', 'blogspot.com', '']) {
    assert.equal(extDomain.isPublicSuffixDomain(d), true, d);
  }
  for (const d of ['example.com', 'example.co.uk', 'attacker.github.io', '127.0.0.1']) {
    assert.equal(extDomain.isPublicSuffixDomain(d), false, d);
  }
});

test('vault merge, load and CDP setCookie drop public-suffix domain cookies', () => {
  const vault = new ContainerVault({ filePath: null, autoSave: false });
  vault.mergeContainerData('acc-1', {
    cookies: [
      { name: 'evil', value: '1', domain: 'com', hostOnly: false, path: '/' },
      { name: 'evil2', value: '1', domain: '.github.io', hostOnly: false, path: '/' },
      { name: 'ok', value: '1', domain: 'example.com', hostOnly: false, path: '/' },
      { name: 'local', value: '1', domain: 'localhost', hostOnly: true, path: '/' }
    ]
  });
  assert.deepEqual(vault.getContainer('acc-1').cookies.map(c => c.name).sort(), ['local', 'ok']);
  // 'localhost' is itself a public suffix in tldts, but a host-only cookie on it is legitimate.
  const targeted = vault.buildDnrSessionRulesForTab('acc-1', 42).flatMap(r => r.condition.requestDomains || []);
  assert.ok(!targeted.includes('com'), 'no rule targets the public suffix com');
  assert.ok(!targeted.includes('github.io'), 'no rule targets the public suffix github.io');
  assert.ok(targeted.includes('example.com'));

  assert.equal(vault.setCdpCookie('acc-1', { name: 'x', value: '1', domain: 'com', url: 'https://example.com/' }), false);
  assert.equal(vault.setCdpCookie('acc-1', { name: 'y', value: '1', domain: 'github.io' }), false);
  assert.equal(
    vault.setCdpCookie('acc-1', { name: 'z', value: '1', domain: '.example.com', url: 'https://www.example.com/' }),
    true
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-psl-load-'));
  try {
    const file = path.join(dir, 'containers.json');
    const future = Date.now() + 3600_000;
    fs.writeFileSync(
      file,
      JSON.stringify({
        containers: [
          {
            name: 'acc-1',
            color: 'blue',
            cookies: [
              { name: 'evil', value: '1', domain: 'com', hostOnly: false, path: '/', expires: future },
              { name: 'ok', value: '1', domain: 'example.com', hostOnly: false, path: '/', expires: future }
            ]
          }
        ]
      })
    );
    const loaded = new ContainerVault({ filePath: file, autoSave: false });
    assert.deepEqual(loaded.getContainer('acc-1').cookies.map(c => c.name), ['ok']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extension/vendor/tldts.esm.min.js is byte-identical to the pinned npm package', { skip: !fs.existsSync(new URL('../node_modules/tldts/dist/index.esm.min.js', import.meta.url)) }, () => {
  const vendored = fs.readFileSync(new URL('../extension/vendor/tldts.esm.min.js', import.meta.url));
  const upstream = fs.readFileSync(new URL('../node_modules/tldts/dist/index.esm.min.js', import.meta.url));
  assert.ok(vendored.equals(upstream), 'run npm run vendor:ext');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.devDependencies?.tldts, '7.6.3');
});
