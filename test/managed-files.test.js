import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  MANAGED_BEGIN,
  MANAGED_END,
  installFileWithBackup,
  installManagedMarkdown,
  installSkills,
  upsertManagedBlock
} from '../src/installer/managed-files.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tether-managed-'));
}

test('upsertManagedBlock appends, refreshes in place and never touches user text', () => {
  const first = upsertManagedBlock('', 'v1');
  assert.equal(first, `${MANAGED_BEGIN}\nv1\n${MANAGED_END}\n`);

  const user = '# My rules\nBe concise.\n';
  const appended = upsertManagedBlock(user, 'v1');
  assert.ok(appended.startsWith(`${user}\n${MANAGED_BEGIN}`));

  const surrounded = `${appended}\n## After\nkeep me\n`;
  const refreshed = upsertManagedBlock(surrounded, 'v2 costs $& and $1');
  assert.ok(refreshed.startsWith(user));
  assert.ok(refreshed.endsWith('## After\nkeep me\n'));
  assert.ok(refreshed.includes('v2 costs $& and $1'), 'replacement patterns are inserted literally');
  assert.equal(refreshed.split(MANAGED_BEGIN).length, 2, 'exactly one managed block');
});

test('installManagedMarkdown keeps user text, backs it up once, and is idempotent', () => {
  const dir = tmpDir();
  try {
    const source = path.join(dir, 'source.md');
    const target = path.join(dir, 'home', 'AGENTS.md');
    fs.writeFileSync(source, '# ChromeTether\nUse the browser tools.\n');

    assert.deepEqual(installManagedMarkdown(source, target), { action: 'created', backup: null });
    assert.match(fs.readFileSync(target, 'utf8'), /Use the browser tools/);

    fs.writeFileSync(target, '# Mine\nAlways answer in Vietnamese.\n');
    const updated = installManagedMarkdown(source, target);
    assert.equal(updated.action, 'updated');
    assert.equal(fs.readFileSync(updated.backup, 'utf8'), '# Mine\nAlways answer in Vietnamese.\n');
    const content = fs.readFileSync(target, 'utf8');
    assert.ok(content.startsWith('# Mine\nAlways answer in Vietnamese.\n'));
    assert.match(content, /Use the browser tools/);

    assert.deepEqual(installManagedMarkdown(source, target), { action: 'unchanged', backup: null });
    assert.equal(fs.readdirSync(path.dirname(target)).filter(f => f.endsWith('.bak')).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installManagedMarkdown converts a legacy full-file copy without duplicating it', () => {
  const dir = tmpDir();
  try {
    const source = path.join(dir, 'source.md');
    const target = path.join(dir, 'AGENTS.md');
    fs.writeFileSync(source, '# ChromeTether\nUse the browser tools.\n');
    fs.writeFileSync(target, '# ChromeTether\r\nUse the browser tools.\r\n'); // old installer copy, CRLF
    installManagedMarkdown(source, target);
    const content = fs.readFileSync(target, 'utf8');
    assert.equal(content.match(/Use the browser tools/g).length, 1);
    assert.ok(content.startsWith(MANAGED_BEGIN));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installFileWithBackup backs up a different file and skips an identical one', () => {
  const dir = tmpDir();
  try {
    const source = path.join(dir, 'browser.md');
    const target = path.join(dir, 'commands', 'browser.md');
    fs.writeFileSync(source, 'new command');
    assert.equal(installFileWithBackup(source, target).action, 'created');
    assert.equal(installFileWithBackup(source, target).action, 'unchanged');
    fs.writeFileSync(target, 'user edited');
    const res = installFileWithBackup(source, target);
    assert.equal(res.action, 'updated');
    assert.equal(fs.readFileSync(res.backup, 'utf8'), 'user edited');
    assert.equal(fs.readFileSync(target, 'utf8'), 'new command');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installSkills replaces a modified skill folder and keeps the backup outside the skills root', () => {
  const dir = tmpDir();
  try {
    const src = path.join(dir, 'src-skills');
    const dst = path.join(dir, 'home', '.claude', 'skills');
    const backupDir = path.join(dir, 'home', '.chrometether', 'backups', 'claude-skills');
    fs.mkdirSync(path.join(src, 'chrome-devtools'), { recursive: true });
    fs.writeFileSync(path.join(src, 'chrome-devtools', 'SKILL.md'), 'official');
    fs.mkdirSync(path.join(dst, 'chrome-devtools'), { recursive: true });
    fs.writeFileSync(path.join(dst, 'chrome-devtools', 'SKILL.md'), 'user tweak');
    fs.mkdirSync(path.join(dst, 'my-own-skill'), { recursive: true });

    const [res] = installSkills(src, dst, { backupDir });
    assert.equal(res.name, 'chrome-devtools');
    assert.equal(res.action, 'updated');
    assert.ok(res.backup.startsWith(backupDir));
    assert.equal(fs.readFileSync(path.join(res.backup, 'SKILL.md'), 'utf8'), 'user tweak');
    assert.equal(fs.readFileSync(path.join(dst, 'chrome-devtools', 'SKILL.md'), 'utf8'), 'official');
    assert.deepEqual(fs.readdirSync(dst).sort(), ['chrome-devtools', 'my-own-skill'], 'no backup folders inside the skills root');
    assert.equal(installSkills(src, dst, { backupDir })[0].action, 'unchanged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
