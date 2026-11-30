import fs from 'node:fs';
import path from 'node:path';

export const MANAGED_BEGIN =
  '<!-- chrometether:begin (managed by the ChromeTether installer; edits inside this block are overwritten) -->';
export const MANAGED_END = '<!-- chrometether:end -->';

const BLOCK_RE = /<!-- chrometether:begin[^>]*-->[\s\S]*?<!-- chrometether:end -->/;

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function normalizeEol(text) {
  return String(text).replace(/\r\n/g, '\n');
}

function backupFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const backup = `${filePath}.${timestamp()}.bak`;
  fs.copyFileSync(filePath, backup);
  return backup;
}

export function renderManagedBlock(content) {
  return `${MANAGED_BEGIN}\n${normalizeEol(content).replace(/\s+$/, '')}\n${MANAGED_END}`;
}

/** Insert or refresh the ChromeTether block without touching the user's own text. */
export function upsertManagedBlock(existing, content) {
  const block = renderManagedBlock(content);
  if (!existing) return `${block}\n`;
  if (BLOCK_RE.test(existing)) return existing.replace(BLOCK_RE, () => block);
  const separator = existing.endsWith('\n') ? '\n' : '\n\n';
  return `${existing}${separator}${block}\n`;
}

/**
 * Install `sourcePath` into `targetPath` as a managed block.
 * Missing target: created. Target identical to the source (a legacy full-file install): replaced by the
 * managed version. Anything else: backed up, then the block is inserted or refreshed.
 */
export function installManagedMarkdown(sourcePath, targetPath) {
  const source = fs.readFileSync(sourcePath, 'utf8');
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (!fs.existsSync(targetPath)) {
    fs.writeFileSync(targetPath, upsertManagedBlock('', source), 'utf8');
    return { action: 'created', backup: null };
  }
  const existing = fs.readFileSync(targetPath, 'utf8');
  const legacyCopy = normalizeEol(existing).trim() === normalizeEol(source).trim();
  const next = legacyCopy ? upsertManagedBlock('', source) : upsertManagedBlock(existing, source);
  if (next === existing) return { action: 'unchanged', backup: null };
  const backup = backupFile(targetPath);
  fs.writeFileSync(targetPath, next, 'utf8');
  return { action: 'updated', backup };
}

/** Copy a whole file (e.g. a slash-command definition), backing up a different existing file first. */
export function installFileWithBackup(sourcePath, targetPath) {
  const source = fs.readFileSync(sourcePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) {
    if (fs.readFileSync(targetPath).equals(source)) return { action: 'unchanged', backup: null };
    const backup = backupFile(targetPath);
    fs.writeFileSync(targetPath, source);
    return { action: 'updated', backup };
  }
  fs.writeFileSync(targetPath, source);
  return { action: 'created', backup: null };
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function dirsEqual(a, b) {
  const fa = listFiles(a);
  const fb = listFiles(b);
  if (fa.length !== fb.length || fa.some((f, i) => f !== fb[i])) return false;
  return fa.every(rel => fs.readFileSync(path.join(a, rel)).equals(fs.readFileSync(path.join(b, rel))));
}

/**
 * Install every skill folder of `sourceRoot` into `targetRoot`. A different existing skill folder is
 * moved to `backupDir` first; backups never live inside `targetRoot` (agents would load them as skills).
 * Skill folders that ChromeTether does not ship are left alone.
 */
export function installSkills(sourceRoot, targetRoot, { backupDir }) {
  const results = [];
  for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const src = path.join(sourceRoot, entry.name);
    const dst = path.join(targetRoot, entry.name);
    if (fs.existsSync(dst)) {
      if (dirsEqual(src, dst)) {
        results.push({ name: entry.name, action: 'unchanged', backup: null });
        continue;
      }
      const backup = path.join(backupDir, `${entry.name}.${timestamp()}`);
      fs.mkdirSync(backupDir, { recursive: true });
      fs.cpSync(dst, backup, { recursive: true });
      fs.rmSync(dst, { recursive: true, force: true });
      fs.cpSync(src, dst, { recursive: true });
      results.push({ name: entry.name, action: 'updated', backup });
      continue;
    }
    fs.mkdirSync(targetRoot, { recursive: true });
    fs.cpSync(src, dst, { recursive: true });
    results.push({ name: entry.name, action: 'created', backup: null });
  }
  return results;
}
