import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isAttachableTabUrl } from '../src/cdp-hub/server.js';
import { isMainModule } from '../src/util/is-main.js';

test('isMainModule matches entry paths containing spaces and non-ASCII characters', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether ismain Nguyễn '));
  try {
    const file = path.join(dir, 'entry.mjs');
    fs.writeFileSync(file, '');
    const url = pathToFileURL(file).href;
    assert.match(url, /%20/, 'the URL is percent-encoded, which broke the old pathname comparison');
    assert.equal(isMainModule(url, file), true);
    assert.equal(isMainModule(url, path.join(dir, 'other.mjs')), false);
    assert.equal(isMainModule(url, undefined), false);
    assert.equal(isMainModule('', file), false);
    if (process.platform === 'win32') {
      assert.equal(isMainModule(url, file.toUpperCase()), true, 'Windows paths compare case-insensitively');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a script using isMainModule runs its main block from a folder with spaces and non-ASCII', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether main Nguyễn '));
  try {
    const helperUrl = new URL('../src/util/is-main.js', import.meta.url).href;
    const script = path.join(dir, 'probe.mjs');
    fs.writeFileSync(
      script,
      `import { isMainModule } from ${JSON.stringify(helperUrl)};\nif (isMainModule(import.meta.url)) console.log('MAIN');\n`
    );
    const res = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), 'MAIN');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isAttachableTabUrl rejects view-source: URLs', () => {
  assert.equal(isAttachableTabUrl('view-source:https://example.com/'), false);
  assert.equal(isAttachableTabUrl('  VIEW-SOURCE:https://example.com/'), false);
  assert.equal(isAttachableTabUrl('https://example.com/'), true);
});
