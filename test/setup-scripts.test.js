import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const setupPs1 = fileURLToPath(new URL('../scripts/setup.ps1', import.meta.url));

test('scripts/setup.ps1 is pure ASCII (Windows PowerShell 5.1 reads BOM-less files as ANSI)', () => {
  const bytes = fs.readFileSync(setupPs1);
  const offsets = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] > 0x7f) offsets.push(i);
  }
  assert.deepEqual(offsets.slice(0, 5), [], 'non-ASCII bytes found');
});

test('setup.ps1 checks native exit codes and rejects unknown menu choices', () => {
  const text = fs.readFileSync(setupPs1, 'utf8');
  assert.match(text, /& npm install[\s\S]{0,200}\$LASTEXITCODE/);
  const defaultBlock = text.match(/Default\s*\{([\s\S]*?)\n\s*\}/);
  assert.ok(defaultBlock, 'the switch has a Default branch');
  assert.doesNotMatch(defaultBlock[1], /install/i);
  assert.match(defaultBlock[1], /exit 1/);
  assert.match(text, /exit \$exitCode/);
});

test('setup.ps1 parses cleanly in Windows PowerShell', { skip: process.platform !== 'win32' }, () => {
  const escaped = setupPs1.replace(/'/g, "''");
  const script = [
    '$tokens = $null; $errs = $null;',
    `[void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$tokens, [ref]$errs);`,
    'if ($errs.Count -gt 0) { $errs | ForEach-Object { $_.Message }; exit 1 }'
  ].join(' ');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
});
