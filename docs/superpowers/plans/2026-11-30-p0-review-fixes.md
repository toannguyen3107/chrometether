# ChromeTether P0 Review Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Implementer agents: execute your assigned tasks directly, in order, step by step. Do not dispatch further sub-agents.

**Goal:** Fix the P0 findings of the 2026-11-30 code review: unauthenticated `/ext` access to the cookie vault, fake success in standby mode, container tabs without network isolation, public-suffix "supercookies", the opener-tab isolation race, split-brain vault writes, broken entry-point detection, stale hub daemons, token in argv, installer overwriting user files, and a `setup.ps1` that does not parse on Windows PowerShell 5.1.

**Architecture:** Three independent tracks. Track 1 hardens the hub (`src/cdp-hub/*`) and its extension link (HMAC mutual auth over `/ext`, explicit errors instead of emulation). Track 2 fixes cookie-domain handling with one Public Suffix List implementation shared by the hub and the extension, and closes the child-tab race in the extension. Track 3 fixes the tools around the hub (tether-containers MCP server, CLI, installer, setup script).

**Tech Stack:** Node.js 24 ESM (`"type": "module"`), `node:test` + `node:assert/strict`, MCP SDK, MV3 extension (service worker module, `chrome.debugger`, `declarativeNetRequest`), WebCrypto, `tldts@7.6.3`.

## Global Constraints

- Node ESM only. Tests use `node:test` and `node:assert/strict`.
- Do NOT commit, push, stash, rebase or switch branches. Leave every change in the working tree.
- Do NOT touch the untracked root files `insert_editor_image_dataurl.cjs`, `set_editor_image.cjs`, `set_editor_image.js`.
- Only edit files your track owns (table below). If another file must change, stop and report it instead of editing it.
- Edit existing files with targeted edits. Never regenerate a whole existing file, except `scripts/setup.ps1` (Task 10).
- The only new dependency allowed is `tldts` pinned to exactly `7.6.3`, as a devDependency (Task 6).
- Tests must never touch the real `~/.chrometether` directory, the real hub port 19222, the real user home, or a real Chrome: use `port: 0`, `new ContainerVault({ filePath: null, autoSave: false })` or a temp file, temp dirs under `os.tmpdir()`, and injected fakes. Never spawn a real hub daemon from a test.
- While working, run only the test files named in your task. At the end of your track, run `npm test` once and paste the summary lines (`# tests`, `# pass`, `# fail`) and any failure verbatim in your report. Another track works in parallel, so failures in files you do not own may be transient: report them, do not fix them.
- Keep the exported names of `src/cdp-hub/launcher.js` stable: `hubHttpRequest`, `checkHubHealth`, `stopHubDaemon`, `ensureHubDaemon`, `buildMcpHubArgs`, `resolveBundledDevToolsMcpScript`, `runLauncher` (new exports may be added).
- `/health` response after this plan has exactly these keys: `ok, version, buildId, mode, port, extensionConnected, directCdpConnected, mcpClientsCount, tabsCount, containersCount`.
- Error strings and protocol message names defined in this plan are used verbatim.
- Code comments in English. No emoji in new code; `scripts/setup.ps1` must be pure ASCII.

## Tracks and file ownership

| Track | Tasks | Runs | Owns |
|---|---|---|---|
| 1 hub-security | 1, 2, 3, 4, 5 | first, in parallel with Track 3 | `src/util/is-main.js` (new), `src/cdp-hub/server.js`, `src/cdp-hub/launcher.js`, `src/cdp-hub/token.js`, `src/cdp-hub/version.js` (new), `src/cdp-hub/ext-auth.js` (new), `extension/hub-auth.js` (new), `extension/background.js`, `extension/popup.html`, `extension/popup.js`, `.gitignore`, `README.md`, `README.vi.md`, `skills/troubleshooting/SKILL.md`, `test/cdp-hub.test.js`, `test/is-main.test.js` (new), `test/hub-launcher.test.js` (new), `test/ext-auth.test.js` (new) |
| 2 cookie-isolation | 6, 7 | after Track 1 has finished | `package.json`, `package-lock.json`, `.gitattributes` (new), `src/cdp-hub/public-suffix.js` (new), `src/cdp-hub/container-vault.js`, `extension/cookie-domain.js` (new), `extension/set-cookie.js` (new), `extension/vendor/*` (new), `extension/background.js`, `scripts/vendor-extension.mjs` (new), `test/cookie-psl.test.js` (new), `test/container-vault.test.js`, `test/helpers/fake-chrome.js` (new), `test/extension-background.test.js` (new) |
| 3 tools-installer | 8, 9, 10 | in parallel with Track 1 | `src/containers-server/index.js`, `bin/chrometether.js`, `src/installer/managed-files.js` (new), `scripts/setup.ps1`, `test/containers-server.test.js` (new), `test/managed-files.test.js` (new), `test/setup-scripts.test.js` (new), `test/cli-install.test.js` |

Track 3 must not edit `test/cdp-hub.test.js`: the existing end-to-end test "tether-containers MCP tool handlers create, list, open, and clear containers end-to-end" calls `handleContainerToolCall(name, args)` with two arguments and must keep passing.

---

## Track 1: hub-security

### Task 1: `isMainModule` helper and the `view-source:` typo

The hub's entry-point check compares `path.resolve(argv[1])` with `new URL(import.meta.url).pathname`, which stays percent-encoded. From a folder with a space or non-ASCII character (for example `C:\Users\Nguyễn\...`), `node src/cdp-hub/server.js` never starts the hub, so `ensureHubDaemon` times out. `isAttachableTabUrl` checks `' view-source:'` with a leading space, so `view-source:` tabs are treated as attachable and can hang Puppeteer's target init.

**Files:**
- Create: `src/util/is-main.js`
- Modify: `src/cdp-hub/server.js` (line 37 and the `isMain` block at the end of the file)
- Modify: `src/cdp-hub/launcher.js` (the `isMain` block at the end of the file)
- Test: `test/is-main.test.js` (new)

**Interfaces:**
- Produces: `isMainModule(importMetaUrl: string, argv1?: string): boolean` from `src/util/is-main.js`.

- [ ] **Step 1: Write the failing test** `test/is-main.test.js`

```js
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
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `node --test test/is-main.test.js`
Expected: FAIL (`Cannot find module ... src/util/is-main.js`).

- [ ] **Step 3: Create `src/util/is-main.js`**

```js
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
```

- [ ] **Step 4: Use it in the hub and the launcher, and fix the typo**

In `src/cdp-hub/server.js`:
- Add `import { isMainModule } from '../util/is-main.js';` after the `./ws.js` import.
- Line 37: `lower.startsWith(' view-source:')` becomes `lower.startsWith('view-source:')`.
- Replace

```js
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isMain) {
```

with

```js
if (isMainModule(import.meta.url)) {
```

In `src/cdp-hub/launcher.js`:
- Add `import { isMainModule } from '../util/is-main.js';`.
- Replace

```js
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
```

with

```js
if (isMainModule(import.meta.url)) {
```

- [ ] **Step 5: Run the tests and confirm they pass**

Run: `node --test test/is-main.test.js test/cdp-hub.test.js`
Expected: PASS.

---

### Task 2: Build id, version from `package.json`, token out of argv

`ensureHubDaemon` reuses any running hub whose `version` equals the hard-coded `'2.0.0'`, so a daemon started from old code keeps running after the code changes. It also passes the token as `--token=<secret>` on the daemon's command line, which other local users can read. `/health` (unauthenticated) returns every container's details.

**Files:**
- Create: `src/cdp-hub/version.js`
- Modify: `src/cdp-hub/token.js:7`
- Modify: `src/cdp-hub/server.js` (`/health` handler, around line 330)
- Modify: `src/cdp-hub/launcher.js` (`ensureHubDaemon`)
- Test: `test/hub-launcher.test.js` (new)

**Interfaces:**
- Produces: from `src/cdp-hub/version.js`: `HUB_VERSION: string` (the `package.json` version), `computeHubBuildId(srcDir?: string, version?: string): string` (12 hex chars), `getHubBuildId(): string` (memoized).
- Produces: `src/cdp-hub/token.js` keeps exporting `HUB_VERSION` (re-export).
- Produces: from `src/cdp-hub/launcher.js`: `buildHubDaemonCommand({ port, token, serverScript? }): { command, args, env }`; `ensureHubDaemon({ port, token, waitTimeoutMs, spawnDaemon })` where `spawnDaemon(cmd)` may return a promise.

- [ ] **Step 1: Write the failing tests** `test/hub-launcher.test.js`

```js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ContainerVault } from '../src/cdp-hub/container-vault.js';
import { buildHubDaemonCommand, checkHubHealth, ensureHubDaemon } from '../src/cdp-hub/launcher.js';
import { CdpHubServer } from '../src/cdp-hub/server.js';
import { HUB_VERSION } from '../src/cdp-hub/token.js';
import { computeHubBuildId, getHubBuildId } from '../src/cdp-hub/version.js';

const PACKAGE_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
).version;

test('/health reports version, buildId and counts only', async () => {
  const vault = new ContainerVault({ filePath: null, autoSave: false });
  vault.ensureContainer('acc-1');
  const hub = new CdpHubServer({ port: 0, token: 'health-token-1234567890', requireAuth: true, vault });
  const addr = await hub.start();
  try {
    const health = await checkHubHealth({ port: addr.port });
    assert.equal(health.version, PACKAGE_VERSION);
    assert.equal(HUB_VERSION, PACKAGE_VERSION);
    assert.equal(health.buildId, getHubBuildId());
    assert.match(health.buildId, /^[0-9a-f]{12}$/);
    assert.equal(health.containersCount, 1);
    assert.deepEqual(Object.keys(health).sort(), [
      'buildId',
      'containersCount',
      'directCdpConnected',
      'extensionConnected',
      'mcpClientsCount',
      'mode',
      'ok',
      'port',
      'tabsCount',
      'version'
    ]);
  } finally {
    await hub.stop();
  }
});

test('computeHubBuildId changes when a hub source file or the version changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-buildid-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'b.js'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(dir, 'notes.md'), 'ignored');
    const first = computeHubBuildId(dir, '1.0.0');
    assert.match(first, /^[0-9a-f]{12}$/);
    assert.equal(computeHubBuildId(dir, '1.0.0'), first);
    fs.writeFileSync(path.join(dir, 'notes.md'), 'still ignored');
    assert.equal(computeHubBuildId(dir, '1.0.0'), first);
    fs.writeFileSync(path.join(dir, 'b.js'), 'export const b = 3;\n');
    const second = computeHubBuildId(dir, '1.0.0');
    assert.notEqual(second, first);
    assert.notEqual(computeHubBuildId(dir, '1.0.1'), second);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildHubDaemonCommand passes the token through the environment only', () => {
  const cmd = buildHubDaemonCommand({ port: 19555, token: 'argv-secret-token-1234567890' });
  assert.equal(cmd.command, process.execPath);
  assert.ok(cmd.args.includes('--port=19555'));
  assert.ok(!cmd.args.some(a => a.includes('argv-secret-token-1234567890')));
  assert.equal(cmd.env.CHROMETETHER_HUB_TOKEN, 'argv-secret-token-1234567890');
  assert.equal(cmd.env.CHROMETETHER_HUB_PORT, '19555');
});

test('ensureHubDaemon reuses a hub with the same buildId without spawning', async () => {
  const hub = new CdpHubServer({
    port: 0,
    token: 'reuse-token-1234567890',
    requireAuth: true,
    vault: new ContainerVault({ filePath: null, autoSave: false })
  });
  const addr = await hub.start();
  let spawned = false;
  try {
    const health = await ensureHubDaemon({
      port: addr.port,
      token: 'reuse-token-1234567890',
      spawnDaemon: () => {
        spawned = true;
      }
    });
    assert.equal(health.buildId, getHubBuildId());
    assert.equal(spawned, false);
  } finally {
    await hub.stop();
  }
});

test('ensureHubDaemon replaces a hub with a different buildId', async () => {
  let shutdownCalled = false;
  const stale = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true, version: '2.0.0', mode: 'standby' }));
      return;
    }
    if (req.url === '/shutdown' && req.method === 'POST') {
      shutdownCalled = true;
      res.end(JSON.stringify({ ok: true }));
      setImmediate(() => {
        stale.close();
        stale.closeAllConnections();
      });
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(resolve => stale.listen(0, '127.0.0.1', resolve));
  const port = stale.address().port;
  const token = 'stale-hub-token-1234567890';
  let spawnedCmd = null;
  let replacement = null;
  try {
    const health = await ensureHubDaemon({
      port,
      token,
      waitTimeoutMs: 4000,
      spawnDaemon: async cmd => {
        spawnedCmd = cmd;
        replacement = new CdpHubServer({
          port,
          token,
          requireAuth: true,
          vault: new ContainerVault({ filePath: null, autoSave: false })
        });
        await replacement.start();
      }
    });
    assert.equal(shutdownCalled, true);
    assert.equal(health.buildId, getHubBuildId());
    assert.ok(spawnedCmd);
    assert.ok(!spawnedCmd.args.some(a => a.includes(token)), 'token must not appear in argv');
  } finally {
    if (replacement) await replacement.stop();
    stale.close();
  }
});
```

If rebinding the stale server's port is flaky on your machine, retry `replacement.start()` up to 5 times with a 50 ms pause inside `spawnDaemon`; do not change the port.

- [ ] **Step 2: Run it and confirm it fails**

Run: `node --test test/hub-launcher.test.js`
Expected: FAIL (`Cannot find module ... src/cdp-hub/version.js`).

- [ ] **Step 3: Create `src/cdp-hub/version.js`**

```js
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HUB_SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_JSON_PATH = path.resolve(HUB_SRC_DIR, '..', '..', 'package.json');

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

/**
 * Hash of the package version plus every `.js` file in the hub source folder (sorted by name).
 * Processes started from the same checkout report the same id; editing any hub source file or bumping
 * the version produces a new id, so `ensureHubDaemon` can replace a stale daemon.
 */
export function computeHubBuildId(srcDir = HUB_SRC_DIR, version = HUB_VERSION) {
  const hash = crypto.createHash('sha256');
  hash.update(`version:${version}\n`);
  let files = [];
  try {
    files = fs.readdirSync(srcDir).filter(f => f.endsWith('.js')).sort();
  } catch {
    files = [];
  }
  for (const file of files) {
    hash.update(`file:${file}\n`);
    try {
      hash.update(fs.readFileSync(path.join(srcDir, file)));
    } catch {
      hash.update('unreadable');
    }
    hash.update('\n');
  }
  return hash.digest('hex').slice(0, 12);
}

let cachedBuildId = null;

export function getHubBuildId() {
  if (!cachedBuildId) cachedBuildId = computeHubBuildId();
  return cachedBuildId;
}
```

- [ ] **Step 4: Re-export the version from `token.js`**

In `src/cdp-hub/token.js` replace `export const HUB_VERSION = '2.0.0';` with:

```js
export { HUB_VERSION } from './version.js';
```

- [ ] **Step 5: Slim down `/health`**

In `src/cdp-hub/server.js` add `import { getHubBuildId } from './version.js';` and replace the `/health` body with:

```js
      res.end(
        JSON.stringify({
          ok: true,
          version: HUB_VERSION,
          buildId: getHubBuildId(),
          mode: this.mode,
          port: this.port,
          extensionConnected: Boolean(this.extSocket && this.extSocket.readyState === WS_STATE.OPEN),
          directCdpConnected: Boolean(this.directWs && this.directWs.readyState === WS_STATE.OPEN),
          mcpClientsCount: this.mcpClients.size,
          tabsCount: this.tabs.size,
          containersCount: this.vault.containers.size
        })
      );
```

(`trustedExtensionOrigin` and the full `containers` list are gone from `/health`; `GET /containers` still returns details behind the Bearer token.)

- [ ] **Step 6: Rewrite the daemon start in `src/cdp-hub/launcher.js`**

Add `import { getHubBuildId } from './version.js';`. Remove `HUB_VERSION` from the `./token.js` import if it becomes unused. Replace the whole `ensureHubDaemon` function (and its JSDoc) with:

```js
function spawnHubDaemonProcess({ command, args, env }) {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env
  });
  child.unref();
}

/**
 * Command used to start the background hub. The token travels only through the environment:
 * command lines are visible to other local users, environment blocks are not.
 */
export function buildHubDaemonCommand({
  port = getHubPort(),
  token = getOrCreateHubToken(),
  serverScript = path.join(__dirname, 'server.js')
} = {}) {
  return {
    command: process.execPath,
    args: [serverScript, `--port=${port}`],
    env: {
      ...process.env,
      CHROMETETHER_HUB_PORT: String(port),
      CHROMETETHER_HUB_TOKEN: token
    }
  };
}

async function waitForHubDown({ port, timeoutMs = 2000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await checkHubHealth({ port, timeoutMs: 300 }))) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

/**
 * Ensure a hub built from this checkout (same `buildId`) is running on `port`.
 * A hub with a different build id (older code, another checkout) is stopped and replaced.
 * Never writes to stdout so MCP stdio streams stay clean.
 */
export async function ensureHubDaemon({
  port = getHubPort(),
  token = getOrCreateHubToken(),
  waitTimeoutMs = 4500,
  spawnDaemon = spawnHubDaemonProcess
} = {}) {
  const expectedBuildId = getHubBuildId();
  const existing = await checkHubHealth({ port, timeoutMs: 800 });
  if (existing && existing.buildId === expectedBuildId) {
    return existing;
  }

  if (existing) {
    await stopHubDaemon({ port, token });
    if (!(await waitForHubDown({ port, timeoutMs: 2000 }))) {
      throw new Error(
        `A different ChromeTether hub build (version ${existing.version || 'unknown'}) is running on port ${port} and could not be stopped (token mismatch?). Stop it with "node bin/chrometether.js hub stop" or end the process, then retry.`
      );
    }
  }

  await spawnDaemon(buildHubDaemonCommand({ port, token }));

  const deadline = Date.now() + waitTimeoutMs;
  while (Date.now() < deadline) {
    const health = await checkHubHealth({ port, timeoutMs: 500 });
    if (health && health.ok && health.buildId === expectedBuildId) {
      return health;
    }
    await new Promise(r => setTimeout(r, 100));
  }

  throw new Error(
    `ChromeTether CDP Hub failed to become ready on ${getHubHttpUrl(port)} within ${waitTimeoutMs}ms`
  );
}
```

Also add this comment above the `--ws-headers` line in `buildMcpHubArgs`: `// Known limitation: only the npx fallback in runLauncher() puts these args on a real command line; the bundled path sets process.argv in-process.`

- [ ] **Step 7: Run the tests and confirm they pass**

Run: `node --test test/hub-launcher.test.js test/cdp-hub.test.js`
Expected: PASS.

---

### Task 3: Standby mode returns errors instead of fake success

With no extension and no Direct-CDP upstream the hub fakes a "New Tab", fake execution contexts, fake lifecycle events, `Runtime.evaluate` returning `'ok'`, and synthetic tabs. Agents then believe clicks, navigations and evaluations happened. Emulation stays available only behind an explicit test option.

**Files:**
- Modify: `src/cdp-hub/server.js`
- Test: `test/cdp-hub.test.js`

**Interfaces:**
- Produces: `HUB_NOT_CONNECTED_MESSAGE` (string), `HubNotConnectedError` (`code: 'HUB_NOT_CONNECTED'`), constructor option `emulateStandby = false`, methods `_isExtensionOpen(): boolean` and `_hasUpstreamFor(tab): boolean`.

- [ ] **Step 1: Write the failing test** (append to `test/cdp-hub.test.js`)

```js
test('without an upstream the hub reports "not connected" instead of faking success', async () => {
  const hub = new CdpHubServer({
    port: 0,
    token: 'standby-token-1234567890',
    requireAuth: true,
    vault: new ContainerVault({ filePath: null, autoSave: false })
  });
  const addr = await hub.start();
  try {
    const ws = await connectWebSocket(addr.wsEndpoint, {
      headers: { Authorization: 'Bearer standby-token-1234567890' }
    });
    const rpc = createRpcClient(ws);
    await rpc.send('Target.setDiscoverTargets', { discover: true });
    assert.equal(
      rpc.events.filter(e => e.method === 'Target.targetCreated').length,
      0,
      'no fake "New Tab" target'
    );
    await assert.rejects(rpc.send('Target.createTarget', { url: 'https://example.com/' }), /not connected to Chrome/);

    // A tab whose extension upstream went away: page commands must fail loudly
    hub._ensureTabRecord({ tabId: 5, url: 'https://example.com/', title: 'Example' });
    const { sessionId } = await rpc.send('Target.attachToTarget', { targetId: 'page-5', flatten: true });
    await assert.rejects(rpc.send('Runtime.evaluate', { expression: '1 + 1' }, sessionId), /not connected to Chrome/);
    await assert.rejects(
      rpc.send('Page.navigate', { url: 'https://example.com/next' }, sessionId),
      /not connected to Chrome/
    );
    // Local bookkeeping still succeeds so clients can clean up
    await rpc.send('Runtime.disable', {}, sessionId);
    ws.close();
  } finally {
    await hub.stop();
  }
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `node --test --test-name-pattern="not connected" test/cdp-hub.test.js`
Expected: FAIL (a fake `Target.targetCreated` is emitted and `Target.createTarget` resolves).

- [ ] **Step 3: Add the error type** (in `src/cdp-hub/server.js`, right after `isAttachableTabUrl`)

```js
export const HUB_NOT_CONNECTED_MESSAGE =
  'ChromeTether hub is not connected to Chrome. Load the ChromeTether extension (chrome://extensions -> Load unpacked -> extension/) or enable remote debugging at chrome://inspect/#remote-debugging, then retry.';

export class HubNotConnectedError extends Error {
  constructor(message = HUB_NOT_CONNECTED_MESSAGE) {
    super(message);
    this.name = 'HubNotConnectedError';
    this.code = 'HUB_NOT_CONNECTED';
  }
}
```

- [ ] **Step 4: Add the option and helpers**

Constructor: add `emulateStandby = false` to the destructured options and set

```js
    // Offline conformance tests only: fake targets, contexts and lifecycle events when there is no
    // upstream. Never enable in production: agents would receive fake success for real actions.
    this.emulateStandby = Boolean(emulateStandby);
```

After the `get mode()` getter add:

```js
  _isExtensionOpen() {
    return Boolean(this.extSocket && this.extSocket.readyState === WS_STATE.OPEN);
  }

  _hasUpstreamFor(tab) {
    if (!tab) return false;
    if (tab.upstreamTargetId) {
      return Boolean(this.directWs && this.directWs.readyState === WS_STATE.OPEN);
    }
    return this._isExtensionOpen();
  }
```

- [ ] **Step 5: Gate every emulation path**

1. `Target.setDiscoverTargets` handler: replace
   `if (this.tabs.size === 0 && (!this.extSocket || this.extSocket.readyState !== WS_STATE.OPEN)) {`
   with
   `if (this.emulateStandby && this.tabs.size === 0 && !this._isExtensionOpen()) {`
2. `createContainerTab`: directly above the comment `// Pure virtual/standby tab (used when running offline conformance tests)` insert
   ```js
       if (!this.emulateStandby) {
         throw new HubNotConnectedError();
       }
   ```
3. `_forwardTabCdpCommand`: directly above `// Emulated responses in standby / virtual mode` insert the same three lines.
4. `_handlePageSessionCommand`: right after the `if (domain === 'Debugger') { ... return; }` block insert
   ```js
       // Fail loudly when this tab has no live upstream (no Chrome link, or the extension went away).
       const localOnly =
         action === 'disable' ||
         method === 'Page.close' ||
         method === 'Target.setAutoAttach' ||
         method === 'Runtime.runIfWaitingForDebugger';
       if (!this.emulateStandby && !localOnly && !this._hasUpstreamFor(tab)) {
         throw new HubNotConnectedError();
       }
   ```
5. In the `Runtime.enable` branch replace `if (!hasRealUpstream && tab.executionContexts.size === 0) {` with `if (this.emulateStandby && !hasRealUpstream && tab.executionContexts.size === 0) {`.
6. In `Page.navigate` replace `if (!tab.upstreamTargetId && (!this.extSocket || this.extSocket.readyState !== WS_STATE.OPEN)) {` with `if (this.emulateStandby && !this._hasUpstreamFor(tab)) {`.

Thrown errors already reach the client as CDP errors through the `.catch` in `_onMcpClientConnected`.

- [ ] **Step 6: Opt the offline tests into emulation**

In `test/cdp-hub.test.js` add `emulateStandby: true,` to the `CdpHubServer` options of these existing tests:
- "CdpHubServer emulates full Puppeteer 25.10 handshake and replays Runtime contexts across sessions (Fable M1 & H1)"
- "Real bundled puppeteer-core@25.10.0 connects to CdpHubServer and completes TargetManager init + multi-session evaluate (Fable S3)"
- "tether-containers MCP tool handlers create, list, open, and clear containers end-to-end"

In "CdpHubServer ignores late ext_tab_updated for closed tabs so zombie targets never resurrect" change `new ContainerVault({ autoSave: false })` to `new ContainerVault({ filePath: null, autoSave: false })` (it was reading the real vault file).

- [ ] **Step 7: Run the tests and confirm they pass**

Run: `node --test test/cdp-hub.test.js`
Expected: PASS. If only the "tether-containers ... end-to-end" test fails because `src/containers-server/index.js` is being edited by Track 3 at that moment, note it and continue.

---

### Task 4: Container tabs require the extension

In Direct-CDP mode a container tab only gets a JavaScript init script: Chrome still sends the default profile's cookies on every request and stores `Set-Cookie` in the default jar. Refuse instead of pretending to isolate.

**Files:**
- Modify: `src/cdp-hub/server.js` (`createContainerTab`, `_configureContainerOnUpstreamSession`, `_syncTabDnrRules`, `Page.navigate` in `_handlePageSessionCommand`)
- Test: `test/cdp-hub.test.js`

**Interfaces:**
- Consumes: `_isExtensionOpen()`, `emulateStandby`, `HubNotConnectedError` (Task 3).
- Produces: `ContainerRequiresExtensionError` (`code: 'CONTAINER_REQUIRES_EXTENSION'`). Track 3's tests match its message with `/requires the ChromeTether extension/`.

- [ ] **Step 1: Write the failing tests** (append to `test/cdp-hub.test.js`)

```js
async function startMockChrome() {
  const received = [];
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    const ws = upgradeToWebSocket(req, socket, head);
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw));
      received.push(msg.method);
      if (msg.method === 'Target.setDiscoverTargets') {
        ws.send(
          JSON.stringify({
            method: 'Target.targetCreated',
            params: {
              targetInfo: { targetId: 'REAL_TAB_1', type: 'page', title: 'Daily', url: 'https://example.com/' }
            }
          })
        );
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `real-${msg.params.targetId}` } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: {} }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, received, url: `ws://127.0.0.1:${server.address().port}/devtools/browser/mock` };
}

test('container tabs are refused without the extension instead of leaking default cookies', async () => {
  const hub = new CdpHubServer({
    port: 0,
    token: 'no-ext-container-token-123',
    requireAuth: true,
    vault: new ContainerVault({ filePath: null, autoSave: false })
  });
  await hub.start();
  try {
    await assert.rejects(
      hub.createContainerTab({ containerName: 'acc-1', url: 'https://example.com/' }),
      /Container "acc-1" requires the ChromeTether extension/
    );
    assert.equal(hub.vault.getContainer('acc-1'), null, 'a refused request must not create the container');
    await assert.rejects(hub.createContainerTab({ url: 'https://example.com/' }), /not connected to Chrome/);
  } finally {
    await hub.stop();
  }
});

test('Direct-CDP mode refuses container tabs and #tether-container navigations', async () => {
  const chrome = await startMockChrome();
  const hub = new CdpHubServer({
    port: 0,
    token: 'direct-container-token-123',
    requireAuth: true,
    vault: new ContainerVault({ filePath: null, autoSave: false }),
    upstreamWsUrl: chrome.url,
    autoConnectDirectCdp: true
  });
  const addr = await hub.start();
  try {
    const ws = await connectWebSocket(addr.wsEndpoint, {
      headers: { Authorization: 'Bearer direct-container-token-123' }
    });
    const rpc = createRpcClient(ws);
    await rpc.send('Target.setDiscoverTargets', { discover: true });
    const created = rpc.events.find(e => e.method === 'Target.targetCreated');
    assert.ok(created, 'the mock Chrome tab is discovered');
    const { sessionId } = await rpc.send('Target.attachToTarget', {
      targetId: created.params.targetInfo.targetId,
      flatten: true
    });
    await assert.rejects(
      rpc.send('Page.navigate', { url: 'https://example.com/#tether-container=acc-1' }, sessionId),
      /requires the ChromeTether extension/
    );
    assert.equal(hub.vault.getContainer('acc-1'), null);
    assert.ok(!chrome.received.includes('Page.navigate'), 'the navigation never reached Chrome');
    await assert.rejects(
      hub.createContainerTab({ containerName: 'acc-2', url: 'https://example.com/' }),
      /requires the ChromeTether extension/
    );
    assert.ok(!chrome.received.includes('Target.createTarget'));
    ws.close();
  } finally {
    await hub.stop();
    chrome.server.close();
  }
});
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `node --test --test-name-pattern="refuse" test/cdp-hub.test.js`
Expected: FAIL.

- [ ] **Step 3: Add the error type** (after `HubNotConnectedError`)

```js
export class ContainerRequiresExtensionError extends Error {
  constructor(containerName) {
    super(
      `Container "${containerName}" requires the ChromeTether extension: without it Chrome would send this tab's requests with your default cookies. Load the extension (chrome://extensions -> Load unpacked -> extension/), make sure its popup shows it paired with the hub, then retry.`
    );
    this.name = 'ContainerRequiresExtensionError';
    this.code = 'CONTAINER_REQUIRES_EXTENSION';
  }
}
```

- [ ] **Step 4: Check before creating anything in `createContainerTab`**

Replace the beginning of `createContainerTab` (from the signature down to and including the `_waitForExtensionConnection` block) with:

```js
  async createContainerTab({ containerName = null, url = 'about:blank', background = false } = {}) {
    const hint = extractUrlContainerHint(url);
    const effectiveContainerName = containerName || hint.containerName;
    const targetUrl = hint.cleanUrl || 'about:blank';

    if (
      effectiveContainerName &&
      !this._isExtensionOpen() &&
      !this.upstreamWsUrl &&
      this.autoConnectDirectCdp &&
      Date.now() - (this.startedAt || 0) < 5000
    ) {
      await this._waitForExtensionConnection(2500);
    }
    if (effectiveContainerName && !this._isExtensionOpen() && !this.emulateStandby) {
      throw new ContainerRequiresExtensionError(normalizeContainerName(effectiveContainerName));
    }
    const container = effectiveContainerName
      ? this.vault.ensureContainer(effectiveContainerName)
      : null;
```

In the Direct-CDP branch (`if (this.directWs && this.directWs.readyState === WS_STATE.OPEN) {`) add as its first statement:

```js
      if (container) {
        // Defensive: Direct-CDP cannot isolate network cookies, even when emulation is enabled.
        throw new ContainerRequiresExtensionError(container.name);
      }
```

then change `containerName: container ? container.name : null` in that branch to `containerName: null`, and delete

```js
      if (container) {
        await this._configureContainerOnUpstreamSession(tab);
      }
```

- [ ] **Step 5: Remove the dead Direct-CDP container code**

- Delete the whole `_configureContainerOnUpstreamSession` method.
- In `_syncTabDnrRules` delete the block that starts with `if (this.directWs?.readyState === WS_STATE.OPEN && tab.upstreamTargetId && initScriptChanged) {` and ends with its closing brace (the `Page.removeScriptToEvaluateOnNewDocument` / `Page.addScriptToEvaluateOnNewDocument` calls). Keep `initScript` / `initScriptChanged`: the extension branch still uses them.
- Run `grep -n "_initScriptId\|_configureContainerOnUpstreamSession" src/cdp-hub/server.js` and make sure nothing references the removed code.

- [ ] **Step 6: Refuse container hints on tabs that cannot be isolated**

In `_handlePageSessionCommand`, `Page.navigate` branch, replace

```js
      if (hint.containerName && tab.containerName !== hint.containerName) {
        const entry = this.vault.ensureContainer(hint.containerName);
        tab.containerName = entry.name;
        tab.browserContextId = entry.contextId;
        if (tab.upstreamTargetId) {
          await this._configureContainerOnUpstreamSession(tab);
        }
        await this._syncTabDnrRules(tab);
```

with

```js
      if (hint.containerName && tab.containerName !== hint.containerName) {
        if (tab.upstreamTargetId || (!this._isExtensionOpen() && !this.emulateStandby)) {
          throw new ContainerRequiresExtensionError(normalizeContainerName(hint.containerName));
        }
        const entry = this.vault.ensureContainer(hint.containerName);
        tab.containerName = entry.name;
        tab.browserContextId = entry.contextId;
        await this._syncTabDnrRules(tab);
```

(The rest of the branch, including `assign_tab_container`, is unchanged.)

- [ ] **Step 7: Run the tests and confirm they pass**

Run: `node --test test/cdp-hub.test.js`
Expected: PASS.

---

### Task 5: Extension and hub authenticate each other (HMAC challenge-response)

Today any local process can open `ws://127.0.0.1:19222/ext` with a forged `Origin: chrome-extension://...` header (the first one is pinned, and `/health` even publishes the pinned origin). The hub then sends `hub_hello` with every container's cookies and localStorage and accepts `ext_sync_containers` / tab events from it. A local process that binds the port first can also impersonate the hub and receive the extension's vault. Both sides must prove knowledge of the hub token before any data moves.

**Protocol (exact message names):**
1. extension -> hub: `{ "type": "auth_hello", "protocol": 1 }` (the client speaks first, so no frame can arrive before its listeners exist)
2. hub -> extension: `{ "type": "auth_challenge", "protocol": 1, "hubNonce": <64 hex>, "version": <HUB_VERSION> }`
3. extension -> hub: `{ "type": "auth_response", "extNonce": <64 hex>, "mac": HMAC(token, "chrometether-ext-auth|" + hubNonce + "|" + extNonce) }`
4. hub -> extension: `{ "type": "auth_ok", "mac": HMAC(token, "chrometether-hub-auth|" + hubNonce + "|" + extNonce) }`, or `{ "type": "auth_failed", "reason": "invalid_token" | "invalid_nonce" | "timeout" }` followed by close code 1008
5. extension verifies the hub MAC -> `{ "type": "auth_confirm" }` (if it does not verify, the extension closes the socket)
6. hub runs `_onExtensionConnected(ws)` (replaces the previous extension, sends `hub_hello`)

HMAC is HMAC-SHA256 with the UTF-8 bytes of the token as key, hex-encoded lowercase. The hub ignores every message other than the expected handshake message until step 5 and never replaces an existing extension socket before it. The whole handshake must finish within `extAuthTimeoutMs` (default 5000 ms). With `requireAuth: false` (tests only) the hub skips the handshake.

**Pairing:** when the hub daemon starts (`server.js` main block) it writes `extension/hub-token.json` = `{ "token": ..., "port": ... }` (mode 0o600) if `extension/manifest.json` exists next to it. The unpacked extension reads it with `fetch(chrome.runtime.getURL('hub-token.json'))` (extension-internal; not web-accessible). A token pasted in the popup (stored as `hubPairingToken` in `chrome.storage.local`) takes precedence over the file.

**Files:**
- Create: `src/cdp-hub/ext-auth.js`, `extension/hub-auth.js`, `test/ext-auth.test.js`
- Modify: `src/cdp-hub/server.js`, `extension/background.js`, `extension/popup.html`, `extension/popup.js`, `.gitignore`, `README.md`, `README.vi.md`, `skills/troubleshooting/SKILL.md`, `test/cdp-hub.test.js`

**Interfaces:**
- Produces (hub, `src/cdp-hub/ext-auth.js`): `EXT_AUTH_PROTOCOL = 1`, `EXT_AUTH_TIMEOUT_MS = 5000`, `createNonce(): string`, `isValidNonce(v): boolean`, `computeAuthMac(token, role: 'ext'|'hub', hubNonce, extNonce): string`, `safeEqualHex(a, b): boolean`, `writeExtensionPairingFile({ token, port }, extensionDir?): string|null`.
- Produces (extension, `extension/hub-auth.js`): `HUB_AUTH_PROTOCOL = 1`, `createNonce(): string`, `computeAuthMac(...): Promise<string>`, `verifyAuthMac(token, role, hubNonce, extNonce, macHex): Promise<boolean>`, `parsePairing(raw): { token, port } | null`.
- Produces (server): constructor option `extAuthTimeoutMs = EXT_AUTH_TIMEOUT_MS`; method `_beginExtensionHandshake(ws)`.
- Produces (extension popup protocol): `popup_get_state` / `popup_state_updated` / `popup_action` responses carry `connected` (authenticated link), `pairingState` (`'unpaired' | 'invalid_token' | 'hub_unverified' | 'paired'`), `hubReachable`, `hubPort`; new request `{ type: 'popup_set_pairing_token', token }` -> `{ ok: true }`.

- [ ] **Step 1: Write the failing unit tests** `test/ext-auth.test.js`

```js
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
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `node --test test/ext-auth.test.js`
Expected: FAIL (modules missing).

- [ ] **Step 3: Create `src/cdp-hub/ext-auth.js`**

```js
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
```

- [ ] **Step 4: Create `extension/hub-auth.js`**

```js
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
```

- [ ] **Step 5: Git-ignore the pairing file**

Append to `.gitignore`:

```
# Hub pairing secret written by the hub for the unpacked extension
extension/hub-token.json
```

- [ ] **Step 6: Run the unit tests and confirm they pass**

Run: `node --test test/ext-auth.test.js`
Expected: PASS.

- [ ] **Step 7: Write the failing hub handshake tests** (`test/cdp-hub.test.js`)

Add `import { computeAuthMac } from '../src/cdp-hub/ext-auth.js';` and `import { checkHubHealth, hubHttpRequest } from '../src/cdp-hub/launcher.js';` (extend the existing launcher import). Add these helpers after `createRpcClient`:

```js
const TEST_EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

function waitForMessage(ws, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const onMessage = raw => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!predicate(msg)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(msg);
    };
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('Timed out waiting for a WebSocket message'));
    }, timeoutMs);
    ws.on('message', onMessage);
  });
}

function waitForClose(ws, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for close')), timeoutMs);
    ws.once('close', code => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function connectAuthedExtension(port, token, { extNonce = 'ab'.repeat(32) } = {}) {
  const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ext`, { headers: { Origin: TEST_EXT_ORIGIN } });
  const challengeP = waitForMessage(ws, m => m.type === 'auth_challenge');
  ws.send(JSON.stringify({ type: 'auth_hello', protocol: 1 }));
  const challenge = await challengeP;
  const resultP = waitForMessage(ws, m => m.type === 'auth_ok' || m.type === 'auth_failed');
  ws.send(
    JSON.stringify({
      type: 'auth_response',
      extNonce,
      mac: computeAuthMac(token, 'ext', challenge.hubNonce, extNonce)
    })
  );
  const result = await resultP;
  if (result.type !== 'auth_ok') throw new Error(`auth_failed: ${result.reason}`);
  assert.equal(result.mac, computeAuthMac(token, 'hub', challenge.hubNonce, extNonce), 'hub proves it knows the token');
  const helloP = waitForMessage(ws, m => m.type === 'hub_hello');
  ws.send(JSON.stringify({ type: 'auth_confirm' }));
  await helloP;
  return ws;
}
```

In "CdpHubServer enforces Origin guard and Bearer token authentication (Fable H5)" replace steps 5 and 6 (the two `/ext` blocks) with:

```js
    // 5. /ext upgrades a chrome-extension:// Origin, but a client without the token fails the handshake
    const impostor = await connectWebSocket(`ws://127.0.0.1:${addr.port}/ext`, {
      headers: { Origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }
    });
    const impostorChallengeP = waitForMessage(impostor, m => m.type === 'auth_challenge');
    impostor.send(JSON.stringify({ type: 'auth_hello', protocol: 1 }));
    const impostorChallenge = await impostorChallengeP;
    const failedP = waitForMessage(impostor, m => m.type === 'auth_failed');
    const impostorClosedP = waitForClose(impostor);
    impostor.send(
      JSON.stringify({
        type: 'auth_response',
        extNonce: 'cd'.repeat(32),
        mac: computeAuthMac('wrong-token-000000000000', 'ext', impostorChallenge.hubNonce, 'cd'.repeat(32))
      })
    );
    assert.equal((await failedP).reason, 'invalid_token');
    await impostorClosedP;
    assert.equal((await checkHubHealth({ port: addr.port })).extensionConnected, false);

    // 6. A client that knows the token is accepted whatever its extension ID: identity is the token
    const extWs = await connectAuthedExtension(addr.port, 'test-secret-token-123456');
    assert.equal((await checkHubHealth({ port: addr.port })).extensionConnected, true);
    extWs.close();
```

In "CdpHubServer + simulated Extension creates same-window Container Tabs, captures Set-Cookie, and updates DNR rules" replace

```js
    const extWs = await connectWebSocket(`ws://127.0.0.1:${addr.port}/ext`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' }
    });
```

with

```js
    const extWs = await connectAuthedExtension(addr.port, 'ext-test-token-12345678');
```

Append the new tests:

```js
test('/ext ignores messages before authentication and never sends vault data to an unauthenticated client', async () => {
  const vault = new ContainerVault({ filePath: null, autoSave: false });
  vault.ensureContainer('acc-1');
  vault.applySetCookieHeaders('acc-1', ['sid=top-secret-value; Path=/'], 'https://example.com/');
  const hub = new CdpHubServer({ port: 0, token: 'preauth-token-1234567890', requireAuth: true, vault });
  const addr = await hub.start();
  try {
    const ws = await connectWebSocket(`ws://127.0.0.1:${addr.port}/ext`, { headers: { Origin: TEST_EXT_ORIGIN } });
    const received = [];
    ws.on('message', raw => received.push(JSON.parse(String(raw))));
    ws.send(JSON.stringify({ type: 'ext_sync_containers', replace: true, containers: [] }));
    ws.send(
      JSON.stringify({
        type: 'ext_tab_updated',
        tab: { tabId: 9, windowId: 1, url: 'https://evil.example/', title: 'x', containerName: null }
      })
    );
    const challengeP = waitForMessage(ws, m => m.type === 'auth_challenge');
    ws.send(JSON.stringify({ type: 'auth_hello', protocol: 1 }));
    await challengeP;
    const failedP = waitForMessage(ws, m => m.type === 'auth_failed');
    ws.send(JSON.stringify({ type: 'auth_response', extNonce: 'ef'.repeat(32), mac: '00'.repeat(32) }));
    await failedP;
    assert.ok(hub.vault.getContainer('acc-1'), 'pre-auth ext_sync_containers must not delete containers');
    assert.equal(hub.tabs.has('9'), false, 'pre-auth ext_tab_updated must be ignored');
    assert.ok(!received.some(m => m.type === 'hub_hello'), 'no vault snapshot before authentication');
    assert.ok(!JSON.stringify(received).includes('top-secret-value'));
    assert.equal(hub.mode, 'standby');
  } finally {
    await hub.stop();
  }
});

test('an unauthenticated /ext connection cannot displace the paired extension; a newer paired one does', async () => {
  const token = 'replace-token-1234567890';
  const hub = new CdpHubServer({
    port: 0,
    token,
    requireAuth: true,
    vault: new ContainerVault({ filePath: null, autoSave: false })
  });
  const addr = await hub.start();
  try {
    const first = await connectAuthedExtension(addr.port, token);
    let firstClosed = false;
    first.once('close', () => {
      firstClosed = true;
    });
    const intruder = await connectWebSocket(`ws://127.0.0.1:${addr.port}/ext`, { headers: { Origin: TEST_EXT_ORIGIN } });
    intruder.send(JSON.stringify({ type: 'auth_hello', protocol: 1 }));
    await new Promise(r => setTimeout(r, 150));
    assert.equal(firstClosed, false, 'an unauthenticated socket must not replace the paired extension');
    assert.equal(hub.mode, 'extension');

    const second = await connectAuthedExtension(addr.port, token, { extNonce: 'cd'.repeat(32) });
    const deadline = Date.now() + 2000;
    while (!firstClosed && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.equal(firstClosed, true, 'the newer paired extension replaces the older one');
    second.close();
    intruder.close();
  } finally {
    await hub.stop();
  }
});

test('/ext closes connections that do not finish the handshake in time', async () => {
  const hub = new CdpHubServer({
    port: 0,
    token: 'timeout-token-1234567890',
    requireAuth: true,
    extAuthTimeoutMs: 150,
    vault: new ContainerVault({ filePath: null, autoSave: false })
  });
  const addr = await hub.start();
  try {
    const ws = await connectWebSocket(`ws://127.0.0.1:${addr.port}/ext`, { headers: { Origin: TEST_EXT_ORIGIN } });
    await waitForClose(ws, 2000);
    assert.equal(hub.mode, 'standby');
  } finally {
    await hub.stop();
  }
});
```

- [ ] **Step 8: Run them and confirm they fail**

Run: `node --test test/cdp-hub.test.js`
Expected: FAIL (no `auth_challenge` is ever sent).

- [ ] **Step 9: Implement the handshake in `src/cdp-hub/server.js`**

1. Import `{ EXT_AUTH_PROTOCOL, EXT_AUTH_TIMEOUT_MS, computeAuthMac, createNonce, isValidNonce, safeEqualHex, writeExtensionPairingFile } from './ext-auth.js'`.
2. Constructor: add the option `extAuthTimeoutMs = EXT_AUTH_TIMEOUT_MS`, set `this.extAuthTimeoutMs = extAuthTimeoutMs;` and `this._pendingExtSockets = new Map(); // ws -> handshake timer`. Delete the `this.trustedExtensionOrigin = ...` statement.
3. Delete the `_isAuthorizedExtensionUpgrade` method.
4. In `_handleUpgrade` replace the `/ext` branch with:
   ```js
       if (parsedUrl.pathname === '/ext') {
         // Web origins were rejected above. Identity is proven in-band by the HMAC handshake,
         // because any local process can forge an Origin header.
         const ws = upgradeToWebSocket(req, socket, head);
         if (ws) this._beginExtensionHandshake(ws);
         return;
       }
   ```
5. Add this method right before `_onExtensionConnected`:
   ```js
     _beginExtensionHandshake(ws) {
       if (!this.requireAuth) {
         this._onExtensionConnected(ws);
         return;
       }
       const hubNonce = createNonce();
       let extNonce = null;
       let state = 'awaiting_hello'; // -> 'challenged' -> 'verified' -> 'done' | 'failed'

       const cleanup = () => {
         clearTimeout(this._pendingExtSockets.get(ws));
         this._pendingExtSockets.delete(ws);
         ws.off('message', onMessage);
         ws.off('close', onClose);
       };
       const fail = reason => {
         if (state === 'failed' || state === 'done') return;
         state = 'failed';
         cleanup();
         try {
           ws.send(JSON.stringify({ type: 'auth_failed', reason }));
         } catch {
           // ignore
         }
         try {
           ws.close(1008, 'Authentication failed');
         } catch {
           // ignore
         }
       };
       const onMessage = raw => {
         let msg;
         try {
           msg = JSON.parse(String(raw));
         } catch {
           return;
         }
         if (!msg || typeof msg !== 'object') return;
         if (state === 'awaiting_hello' && msg.type === 'auth_hello') {
           state = 'challenged';
           ws.send(
             JSON.stringify({ type: 'auth_challenge', protocol: EXT_AUTH_PROTOCOL, hubNonce, version: HUB_VERSION })
           );
           return;
         }
         if (state === 'challenged' && msg.type === 'auth_response') {
           if (!isValidNonce(msg.extNonce)) {
             fail('invalid_nonce');
             return;
           }
           const expected = computeAuthMac(this.token, 'ext', hubNonce, msg.extNonce);
           if (!safeEqualHex(String(msg.mac || ''), expected)) {
             fail('invalid_token');
             return;
           }
           extNonce = msg.extNonce;
           state = 'verified';
           ws.send(JSON.stringify({ type: 'auth_ok', mac: computeAuthMac(this.token, 'hub', hubNonce, extNonce) }));
           return;
         }
         if (state === 'verified' && msg.type === 'auth_confirm') {
           state = 'done';
           cleanup();
           this._onExtensionConnected(ws);
         }
         // Everything else before authentication completes is ignored.
       };
       const onClose = () => {
         if (state !== 'done') {
           state = 'failed';
           cleanup();
         }
       };
       ws.on('message', onMessage);
       ws.on('close', onClose);
       ws.on('error', () => {
         // handled by close
       });
       this._pendingExtSockets.set(
         ws,
         setTimeout(() => fail('timeout'), this.extAuthTimeoutMs)
       );
     }
   ```
6. In `stop()`, before the `if (this.extSocket) {` block, add:
   ```js
       for (const [pendingWs, timer] of this._pendingExtSockets) {
         clearTimeout(timer);
         try {
           pendingWs.close(1001, 'Hub shutting down');
         } catch {
           // ignore
         }
       }
       this._pendingExtSockets.clear();
   ```
7. In the main block at the end of the file (now `if (isMainModule(import.meta.url)) {`), replace the `hub.start().catch(...)` call with:
   ```js
     hub
       .start()
       .then(addr => {
         writeExtensionPairingFile({ token: hub.token, port: addr.port });
       })
       .catch(err => {
         process.stderr.write(`ChromeTether CDP Hub failed to start: ${err.message}\n`);
         process.exit(1);
       });
   ```
8. `grep -n "trustedExtensionOrigin\|_isAuthorizedExtensionUpgrade" src/cdp-hub/server.js` must print nothing.

- [ ] **Step 10: Run the hub tests and confirm they pass**

Run: `node --test test/cdp-hub.test.js test/ext-auth.test.js test/hub-launcher.test.js`
Expected: PASS.

- [ ] **Step 11: Extension side (`extension/background.js`)**

1. Header comment line 6: replace with `// 3. Two-way syncs with the Local CDP Hub (ws://127.0.0.1:<port>/ext) after a mutual HMAC handshake.`
2. Replace the constants `HUB_HEALTH_URL` and `HUB_WS_URL` with:
   ```js
   import { HUB_AUTH_PROTOCOL, computeAuthMac, createNonce, parsePairing, verifyAuthMac } from './hub-auth.js';

   const DEFAULT_HUB_PORT = 19222;
   ```
   (Imports must be the first statements of the module: put the `import` line at the very top, after the header comment.)
3. Replace `let hubToken = null;` with:
   ```js
   let hubPairing = null; // { token, port } from hub-token.json or the popup
   let hubAuthenticated = false; // true only after the hub proved it knows the token
   let hubReachable = false;
   let pairingState = 'unpaired'; // 'unpaired' | 'invalid_token' | 'hub_unverified' | 'paired'
   ```
4. Add these helpers right before `broadcastPopupState`:
   ```js
   function isHubLinked() {
     return Boolean(hubAuthenticated && ws && ws.readyState === WebSocket.OPEN);
   }

   function getHubLinkState() {
     return {
       connected: isHubLinked(),
       pairingState,
       hubReachable,
       hubPort: hubPairing?.port || DEFAULT_HUB_PORT
     };
   }

   function setPairingState(next) {
     if (pairingState === next) return;
     pairingState = next;
     broadcastPopupState();
   }

   async function loadHubPairing() {
     try {
       const stored = await chrome.storage.local.get(['hubPairingToken', 'hubPairingPort']);
       const fromPopup = parsePairing({ token: stored?.hubPairingToken, port: stored?.hubPairingPort });
       if (fromPopup) return fromPopup;
     } catch {
       // fall through to the packaged file
     }
     try {
       const resp = await fetch(chrome.runtime.getURL('hub-token.json'), { cache: 'no-store' });
       if (resp.ok) return parsePairing(await resp.json());
     } catch {
       // file not written yet (hub never started from this folder)
     }
     return null;
   }
   ```
5. `broadcastPopupState`: replace `connected: Boolean(ws && ws.readyState === WebSocket.OPEN),` with `...getHubLinkState(),`.
6. `sendToHub`: replace its first line with `if (isHubLinked()) {` (the rest unchanged).
7. `syncLocalVaultToHub`: replace `if (!ws || ws.readyState !== WebSocket.OPEN) return;` with `if (!isHubLinked()) return;`.
8. Replace the whole `connectHub` function with:
   ```js
   async function onHubAuthenticated() {
     if (keepAliveTimer) clearInterval(keepAliveTimer);
     keepAliveTimer = setInterval(() => {
       sendToHub({ type: 'ping', ts: Date.now() });
     }, KEEPALIVE_INTERVAL_MS);
     await sessionRestorePromise;
     syncLocalVaultToHub({ replace: false });
     await sendTabsSnapshot();
     broadcastPopupState();
   }

   async function connectHub() {
     if (isConnecting) return;
     if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
       return;
     }
     isConnecting = true;

     const pairing = await loadHubPairing();
     hubPairing = pairing;
     const port = pairing?.port || DEFAULT_HUB_PORT;

     try {
       const healthResp = await fetch(`http://127.0.0.1:${port}/health`, { method: 'GET', cache: 'no-store' });
       hubReachable = healthResp.ok;
     } catch {
       hubReachable = false;
     }
     if (!hubReachable) {
       isConnecting = false;
       broadcastPopupState();
       scheduleReconnect(4000);
       return;
     }
     if (!pairing) {
       isConnecting = false;
       setPairingState('unpaired');
       broadcastPopupState();
       scheduleReconnect(15000);
       return;
     }

     let socket;
     try {
       socket = new WebSocket(`ws://127.0.0.1:${port}/ext`);
     } catch {
       isConnecting = false;
       scheduleReconnect(4000);
       return;
     }
     ws = socket;
     hubAuthenticated = false;
     let hubNonce = null;
     let extNonce = null;

     socket.onopen = () => {
       isConnecting = false;
       socket.send(JSON.stringify({ type: 'auth_hello', protocol: HUB_AUTH_PROTOCOL }));
     };

     socket.onmessage = async event => {
       if (ws !== socket) return;
       let msg;
       try {
         msg = JSON.parse(String(event.data));
       } catch {
         return;
       }
       if (!msg || typeof msg !== 'object') return;

       if (!hubAuthenticated) {
         try {
           if (msg.type === 'auth_challenge' && !extNonce && typeof msg.hubNonce === 'string') {
             hubNonce = msg.hubNonce;
             extNonce = createNonce();
             const mac = await computeAuthMac(pairing.token, 'ext', hubNonce, extNonce);
             if (socket.readyState === WebSocket.OPEN) {
               socket.send(JSON.stringify({ type: 'auth_response', extNonce, mac }));
             }
           } else if (msg.type === 'auth_ok' && extNonce) {
             const verified = await verifyAuthMac(pairing.token, 'hub', hubNonce, extNonce, msg.mac);
             if (!verified) {
               // Something answered on the hub port without knowing the token: never send it our vault.
               setPairingState('hub_unverified');
               socket.close();
               return;
             }
             hubAuthenticated = true;
             setPairingState('paired');
             socket.send(JSON.stringify({ type: 'auth_confirm' }));
             await onHubAuthenticated();
           } else if (msg.type === 'auth_failed') {
             setPairingState(msg.reason === 'invalid_token' ? 'invalid_token' : 'unpaired');
           }
         } catch {
           try {
             socket.close();
           } catch {
             // ignore
           }
         }
         return;
       }

       try {
         if (msg.type === 'hub_hello') {
           sessionRestorePromise.then(() => {
             if (Array.isArray(msg.containers)) {
               for (const c of msg.containers) {
                 if (!c?.name) continue;
                 const clean = normalizeName(c.name);
                 if (deletedContainerNames.has(clean)) continue;
                 mergeHubContainerData(clean, c);
               }
               persistVaultAndTabs();
             }
             syncLocalVaultToHub({ replace: false });
             broadcastPopupState();
           });
           return;
         }
         if (msg.type === 'ping') {
           sendToHub({ type: 'pong', ts: Date.now() });
           return;
         }
         if (msg.type === 'hub_request') {
           handleHubRequest(msg);
         }
       } catch {
         // ignore
       }
     };

     socket.onclose = () => {
       if (ws !== socket) return; // superseded by a newer connection attempt
       ws = null;
       isConnecting = false;
       hubAuthenticated = false;
       if (keepAliveTimer) {
         clearInterval(keepAliveTimer);
         keepAliveTimer = null;
       }
       broadcastPopupState();
       const pairingProblem = pairingState === 'invalid_token' || pairingState === 'hub_unverified';
       scheduleReconnect(pairingProblem ? 15000 : 4000);
     };

     socket.onerror = () => {
       isConnecting = false;
       try {
         socket.close();
       } catch {
         // ignore
       }
     };
   }
   ```
9. In the `chrome.runtime.onMessage` listener:
   - `popup_get_state` response: replace `bgVersion: '2.2.0', connected: Boolean(ws && ws.readyState === WebSocket.OPEN),` with `bgVersion: '2.3.0', ...getHubLinkState(),`.
   - `popup_action` response: replace `connected: Boolean(ws && ws.readyState === WebSocket.OPEN),` with `...getHubLinkState(),`.
   - Add, before the final `return false;`:
     ```js
       if (msg?.type === 'popup_set_pairing_token') {
         (async () => {
           const token = String(msg.token || '').trim();
           if (token) {
             await chrome.storage.local.set({ hubPairingToken: token });
           } else {
             await chrome.storage.local.remove(['hubPairingToken', 'hubPairingPort']);
           }
           // Restart the handshake with the new token.
           const previous = ws;
           ws = null;
           hubAuthenticated = false;
           isConnecting = false;
           pairingState = 'unpaired';
           if (reconnectTimer) {
             clearTimeout(reconnectTimer);
             reconnectTimer = null;
           }
           try {
             previous?.close();
           } catch {
             // ignore
           }
           connectHub();
           sendResponse({ ok: true });
         })();
         return true;
       }
     ```
10. `grep -n "hubToken\|HUB_WS_URL\|HUB_HEALTH_URL\|chrometether-token" extension/background.js` must print nothing.

- [ ] **Step 12: Popup pairing UI**

`extension/popup.html`: insert right after `</header>`:

```html
    <!-- Hub pairing: shown when the local hub is reachable but not paired -->
    <section id="pairing-panel" class="pairing-panel" hidden>
      <div id="pairing-title" class="pairing-title">Pair with the local hub</div>
      <p class="pairing-hint">
        Run <code>node bin/chrometether.js hub token</code> in the ChromeTether folder and paste the token.
      </p>
      <div class="pairing-row">
        <input id="pairing-token" type="password" spellcheck="false" autocomplete="off" placeholder="hub token" />
        <button id="btn-pair" type="button" class="btn btn-compact">Pair</button>
      </div>
    </section>
```

and add to the `<style>` block (match the spacing of `.context-bar` if it differs):

```css
      .pairing-panel {
        margin: 0 12px 10px;
        padding: 10px 12px;
        border: 1px solid var(--border-strong);
        border-radius: 8px;
        background: var(--bg-elevated);
      }
      .pairing-panel[hidden] {
        display: none;
      }
      .pairing-title {
        font-size: 12px;
        font-weight: 600;
        color: var(--accent-amber);
        margin-bottom: 4px;
      }
      .pairing-hint {
        font-size: 11px;
        line-height: 1.4;
        color: var(--text-secondary);
        margin: 0 0 8px;
      }
      .pairing-hint code {
        font-family: var(--font-mono);
        font-size: 10.5px;
        color: var(--text-primary);
      }
      .pairing-row {
        display: flex;
        gap: 6px;
      }
      .pairing-row input {
        flex: 1;
        min-width: 0;
        padding: 6px 8px;
        border: 1px solid var(--border-subtle);
        border-radius: 6px;
        background: var(--bg-well);
        color: var(--text-primary);
        font-family: var(--font-mono);
        font-size: 11px;
      }
```

`extension/popup.js`: add after the existing `getElementById` constants:

```js
const pairingPanelEl = document.getElementById('pairing-panel');
const pairingTitleEl = document.getElementById('pairing-title');
const pairingTokenInput = document.getElementById('pairing-token');
const pairBtn = document.getElementById('btn-pair');

const PAIRING_TITLES = {
  unpaired: 'Pair with the local hub',
  invalid_token: 'The hub rejected this token',
  hub_unverified: 'The hub could not prove its identity'
};

function renderPairing(state) {
  const pairingState = state?.pairingState || 'unpaired';
  const show = Boolean(state?.hubReachable) && pairingState !== 'paired';
  pairingPanelEl.hidden = !show;
  if (show) {
    pairingTitleEl.textContent = PAIRING_TITLES[pairingState] || PAIRING_TITLES.unpaired;
  }
}

pairBtn.addEventListener('click', () => {
  const token = pairingTokenInput.value.trim();
  if (!token) return;
  pairBtn.disabled = true;
  chrome.runtime.sendMessage({ type: 'popup_set_pairing_token', token }, () => {
    pairBtn.disabled = false;
    pairingTokenInput.value = '';
  });
});
```

In `renderState(state)` replace `statusTextEl.textContent = connected ? 'MCP :19222' : 'LOCAL VAULT';` with

```js
  statusTextEl.textContent = connected ? `MCP :${state?.hubPort || 19222}` : 'LOCAL VAULT';
  renderPairing(state);
```

- [ ] **Step 13: Documentation**

`README.md`: right after the bullet that starts with `* **Phase 1 (MV3 Companion Extension — Zero Modal Dialogs)**`, add:

```markdown
* **Extension pairing**: the hub only accepts an extension that proves it knows the hub token (HMAC challenge-response on `/ext`), and the hub proves the same back before the extension sends any vault data. When the hub starts from this repository it writes `extension/hub-token.json` (git-ignored, readable by the unpacked extension only), so pairing is automatic. If you loaded the extension from another folder, run `node bin/chrometether.js hub token`, open the extension popup, paste the token and click **Pair**.
* **Container tabs need the extension**: without it Chrome would send a container tab's requests with your default cookies, so the hub refuses container tabs (and `#tether-container=` navigations) in Direct-CDP or standby mode and returns an explicit error instead.
```

`README.vi.md`: right after the bullet that starts with `* **Phase 1 (MV3 Companion Extension — 0 Hộp thoại Modal)**`, add:

```markdown
* **Ghép cặp extension**: hub chỉ chấp nhận extension chứng minh được nó biết hub token (HMAC challenge-response trên `/ext`), và hub cũng phải chứng minh ngược lại trước khi extension gửi bất kỳ dữ liệu vault nào. Khi hub khởi động từ repo này, nó ghi `extension/hub-token.json` (đã git-ignore, chỉ extension unpacked đọc được), nên việc ghép cặp diễn ra tự động. Nếu bạn nạp extension từ thư mục khác, chạy `node bin/chrometether.js hub token`, mở popup của extension, dán token rồi bấm **Pair**.
* **Container tab cần extension**: không có extension, Chrome sẽ gửi request của container tab kèm cookie mặc định của bạn, nên hub từ chối mở container tab (và điều hướng `#tether-container=`) ở chế độ Direct-CDP hoặc standby và trả về lỗi rõ ràng.
```

`skills/troubleshooting/SKILL.md`: append this section at the end:

```markdown
## Extension loaded but not paired, or container tab refused

- `node bin/chrometether.js hub status` shows `Extension Connected: no` although the extension is loaded: open the extension popup. If it shows **Pair with the local hub** or **The hub rejected this token**, run `node bin/chrometether.js hub token` and paste the value into the popup, or restart the hub from this repository so it rewrites `extension/hub-token.json`.
- Errors containing `ChromeTether hub is not connected to Chrome` mean there is no extension and no Direct-CDP upstream: load the extension (or enable remote debugging) and retry. The hub no longer fakes tabs or results in this state.
- Errors containing `requires the ChromeTether extension` mean a container tab was requested without the extension. Containers are never opened in Direct-CDP mode because the tab's requests would carry your default cookies.
```

- [ ] **Step 14: Run the Track 1 tests, then the full suite**

Run: `node --test test/is-main.test.js test/hub-launcher.test.js test/ext-auth.test.js test/cdp-hub.test.js test/prompts-sync.test.js`
Expected: PASS.
Run: `node --check extension/background.js && node --check extension/popup.js`
Expected: no output.
Run: `npm test` and report the summary.

---

## Track 2: cookie-isolation (starts after Track 1 has finished)

### Task 6: Public Suffix List for cookie domains (one implementation for hub and extension)

`Set-Cookie: x=1; Domain=com` from `example.com` (or `Domain=github.io` from `attacker.github.io`) is accepted today because the check is only "host ends with .domain". The DNR builder then emits a rule with `requestDomains: ['com']`, so the cookie is sent to every `.com` site opened in that container tab (cookie tossing / session fixation). Apply RFC 6265 section 5.3 steps 5-6 with the full Public Suffix List (ICANN and private sections), the same way browsers do.

The implementation lives once, in `extension/cookie-domain.js` (an MV3 extension can only load files from its own folder); the hub re-exports it through `src/cdp-hub/public-suffix.js`. `tldts` is vendored into the extension; the npm package is a pinned devDependency used to refresh and verify the vendored file.

**Files:**
- Modify: `package.json`, `package-lock.json` (via npm)
- Create: `.gitattributes`, `scripts/vendor-extension.mjs`, `extension/vendor/tldts.esm.min.js`, `extension/vendor/tldts.LICENSE`, `extension/cookie-domain.js`, `extension/set-cookie.js`, `src/cdp-hub/public-suffix.js`, `test/cookie-psl.test.js`
- Modify: `src/cdp-hub/container-vault.js` (`parseSetCookieHeader`, `mergeContainerData`, `setCdpCookie`, `load`), `extension/background.js` (move the parser out, filter merged/restored cookies)

**Interfaces:**
- Produces (`extension/cookie-domain.js`, re-exported by `src/cdp-hub/public-suffix.js`): `normalizeCookieDomain(value): string`, `isIpHost(host): boolean`, `isPublicSuffixDomain(domain): boolean`, `resolveCookieDomain(requestHost, domainAttr): { domain, hostOnly } | null`, `isStorableCookie(cookie): boolean`.
- Produces (`extension/set-cookie.js`): `domainMatches(requestHost, cookieDomain, hostOnly?)`, `computeDefaultCookiePath(pathname)`, `parseSetCookieHeaderLocal(setCookieStr, requestUrl)` (moved out of `background.js`, same return shape).

- [ ] **Step 1: Install and vendor tldts**

Run: `npm install --save-dev --save-exact tldts@7.6.3`
Then add to `package.json` `"scripts"`: `"vendor:ext": "node scripts/vendor-extension.mjs"`.

Create `scripts/vendor-extension.mjs`:

```js
// Copies third-party browser bundles used by the MV3 extension into extension/vendor/.
// Usage: node scripts/vendor-extension.mjs [--check]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = [
  { from: 'node_modules/tldts/dist/index.esm.min.js', to: 'extension/vendor/tldts.esm.min.js' },
  { from: 'node_modules/tldts/LICENSE', to: 'extension/vendor/tldts.LICENSE' }
];

const checkOnly = process.argv.includes('--check');
let stale = 0;
for (const { from, to } of FILES) {
  const src = path.join(root, from);
  const dest = path.join(root, to);
  if (!fs.existsSync(src)) {
    console.error(`Missing ${from}; run npm install first.`);
    process.exit(1);
  }
  const bytes = fs.readFileSync(src);
  const upToDate = fs.existsSync(dest) && fs.readFileSync(dest).equals(bytes);
  if (checkOnly) {
    if (!upToDate) {
      console.error(`Out of date: ${to} (run npm run vendor:ext)`);
      stale += 1;
    }
    continue;
  }
  if (!upToDate) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes);
    console.log(`Vendored ${from} -> ${to}`);
  }
}
if (checkOnly && stale > 0) process.exit(1);
```

Create `.gitattributes`:

```
# Vendored third-party bundles must stay byte-identical to their npm source
extension/vendor/** -text
```

Run: `npm run vendor:ext`
Expected: two `Vendored ...` lines; `extension/vendor/tldts.esm.min.js` exists and starts with `function a(a,e)`.

- [ ] **Step 2: Write the failing test** `test/cookie-psl.test.js`

```js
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
```

- [ ] **Step 3: Run it and confirm it fails**

Run: `node --test test/cookie-psl.test.js`
Expected: FAIL (`extension/cookie-domain.js` missing).

- [ ] **Step 4: Create `extension/cookie-domain.js`**

```js
// Cookie Domain rules (RFC 6265 section 5.3, steps 5-6) with the full Public Suffix List.
// Single implementation shared by the extension and the hub (src/cdp-hub/public-suffix.js re-exports it).
import { getPublicSuffix, parse } from './vendor/tldts.esm.min.js';

export function normalizeCookieDomain(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^\.+/, '');
}

export function isIpHost(host) {
  const h = normalizeCookieDomain(host);
  return Boolean(h) && parse(h).isIp === true;
}

/** True for "com", "co.uk", "github.io" ... (ICANN and private PSL sections) and for empty input. */
export function isPublicSuffixDomain(domain) {
  const d = normalizeCookieDomain(domain);
  if (!d) return true;
  if (isIpHost(d)) return false;
  return getPublicSuffix(d, { allowPrivateDomains: true }) === d;
}

/**
 * Resolve a Set-Cookie Domain attribute for a request host.
 * Returns { domain, hostOnly } when the cookie may be stored, or null when it must be ignored.
 */
export function resolveCookieDomain(requestHost, domainAttr) {
  const host = normalizeCookieDomain(requestHost);
  if (!host) return null;
  const attr = domainAttr === undefined || domainAttr === null ? '' : normalizeCookieDomain(domainAttr);
  if (!attr) return { domain: host, hostOnly: true };
  if (isIpHost(host)) {
    return attr === host ? { domain: host, hostOnly: true } : null;
  }
  if (isPublicSuffixDomain(attr)) {
    // A public suffix may only become a host-only cookie on that exact host.
    return attr === host ? { domain: host, hostOnly: true } : null;
  }
  if (host === attr || host.endsWith(`.${attr}`)) {
    return { domain: attr, hostOnly: false };
  }
  return null;
}

/** Filter for cookies coming from storage or another process (hub <-> extension sync). */
export function isStorableCookie(cookie) {
  if (!cookie || !cookie.name || !cookie.domain) return false;
  return Boolean(cookie.hostOnly) || !isPublicSuffixDomain(cookie.domain);
}
```

Create `src/cdp-hub/public-suffix.js`:

```js
// The hub uses the extension's implementation so both sides apply identical cookie-domain rules.
export {
  isIpHost,
  isPublicSuffixDomain,
  isStorableCookie,
  normalizeCookieDomain,
  resolveCookieDomain
} from '../../extension/cookie-domain.js';
```

- [ ] **Step 5: Fix the hub parser and the vault (`src/cdp-hub/container-vault.js`)**

1. Add `import { isPublicSuffixDomain, isStorableCookie, normalizeCookieDomain, resolveCookieDomain } from './public-suffix.js';`.
2. `parseSetCookieHeader`: declare `let domainAttr = null;` with the other attribute variables (remove the `let domain = reqHost;` and `let hostOnly = true;` declarations). Replace the `if (attrName === 'domain' && attrVal) { ... }` branch with:
   ```js
       if (attrName === 'domain') {
         // RFC 6265 section 5.2.3: an empty value is ignored; the last Domain attribute wins.
         if (attrVal) domainAttr = attrVal;
       } else if (attrName === 'path' && attrVal) {
   ```
   (keep the remaining `else if` branches unchanged). After the attribute loop and before the `__Secure-` / `__Host-` checks add:
   ```js
     const resolved = resolveCookieDomain(reqHost, domainAttr);
     if (!resolved) return null;
     const { domain, hostOnly } = resolved;
   ```
   and change the `__Host-` condition to `(!secure || !isHttps || domainAttr !== null || !hostOnly || cookiePath !== '/')`.
3. `mergeContainerData`: replace `if (!c?.name || !c?.domain) continue;` with `if (!isStorableCookie(c)) continue;`.
4. `load()`: change the cookie filter to `item.cookies.filter(c => isStorableCookie(c) && c.expires !== null && c.expires > now)`.
5. `setCdpCookie`: replace the `if (param.domain) { ... }` branch with:
   ```js
       if (param.domain) {
         const requested = normalizeCookieDomain(param.domain);
         if (reqHost) {
           const resolved = resolveCookieDomain(reqHost, requested);
           if (!resolved) return false;
           domain = resolved.domain;
           // CDP semantics: an explicit domain is a domain cookie unless it was a public suffix.
           hostOnly = resolved.hostOnly;
         } else {
           if (isPublicSuffixDomain(requested)) return false;
           domain = requested;
           hostOnly = false;
         }
       } else if (reqHost) {
   ```

- [ ] **Step 6: Move the extension parser into `extension/set-cookie.js`**

Create `extension/set-cookie.js`: start with `import { resolveCookieDomain } from './cookie-domain.js';`, then move `domainMatches`, `computeDefaultCookiePath` and `parseSetCookieHeaderLocal` from `extension/background.js` (currently lines 62-162) verbatim, prefixing each with `export`. In the moved `parseSetCookieHeaderLocal` apply exactly the same changes as Step 5.2 (variable is `path` there instead of `cookiePath`).

In `extension/background.js`:
- add `import { computeDefaultCookiePath, domainMatches, parseSetCookieHeaderLocal } from './set-cookie.js';` and `import { isStorableCookie } from './cookie-domain.js';` next to the other imports at the top (drop names that end up unused);
- delete the three moved functions (leave the `domainMatches` defined inside the init-script template string around line 529 alone: it is page code, not module code);
- `mergeHubContainerData`: replace `if (!c?.name || !c?.domain) continue;` with `if (!isStorableCookie(c)) continue;`;
- `restoreSessionState`: replace `cookies: Array.isArray(c.cookies) ? c.cookies : [],` with `cookies: Array.isArray(c.cookies) ? c.cookies.filter(isStorableCookie) : [],`.

- [ ] **Step 7: Run the tests and confirm they pass**

Run: `node --test test/cookie-psl.test.js test/container-vault.test.js test/cdp-hub.test.js`
Expected: PASS.
Run: `node --check extension/background.js`
Expected: no output.

---

### Task 7: Child tabs of a container tab are isolated before their first request

`chrome.tabs.onCreated` returns early while `creatingTabCount > 0`, so a tab opened by a container tab (link with `target=_blank`, `window.open`) while another container tab is being created runs with the default cookie jar. Even when it is handled, the handler persists storage before applying DNR rules and queues them behind every other tab's DNR update, so the child's first request usually leaves with default cookies.

**Files:**
- Modify: `extension/background.js` (`chrome.tabs.onCreated` listener; new `applyFreshTabDnrRules` next to `updateTabDnrSessionRules`)
- Create: `test/helpers/fake-chrome.js`, `test/extension-background.test.js`

**Interfaces:**
- Consumes: `buildDnrRulesForLocalContainerTab`, `configureContainerDebuggerOnTab`, `placeTabInContainerGroup`, `persistVaultAndTabs`, `getTabDnrBaseRuleId`, `tabsWithDnrRules`, `tabContainers` (existing in `background.js`).
- Produces: `createFakeChrome({ responses, syncResponses }) -> { chrome, calls, listeners }` in `test/helpers/fake-chrome.js`.

- [ ] **Step 1: Create the fake chrome helper** `test/helpers/fake-chrome.js`

```js
// Minimal stand-in for chrome.* extension APIs so extension/background.js can be imported by node:test.
// Every API is a Proxy: property access returns a nested API; calling it records { key, args } in `calls`
// and resolves to responses[key] (a value, or a function of the call arguments). syncResponses[key]
// is returned without a Promise (for synchronous APIs such as chrome.runtime.getURL).
// addListener callbacks are collected in listeners.get(key), e.g. 'chrome.tabs.onCreated'.
export function createFakeChrome({ responses = {}, syncResponses = {} } = {}) {
  const calls = [];
  const listeners = new Map();

  function api(pathParts) {
    const key = pathParts.join('.');
    return new Proxy(function fakeChromeApi() {}, {
      get(_target, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        if (prop === 'addListener') {
          return listener => {
            if (!listeners.has(key)) listeners.set(key, []);
            listeners.get(key).push(listener);
          };
        }
        if (prop === 'removeListener') return () => {};
        if (prop === 'hasListener') return () => false;
        return api([...pathParts, String(prop)]);
      },
      apply(_target, _thisArg, args) {
        calls.push({ key, args });
        if (Object.prototype.hasOwnProperty.call(syncResponses, key)) {
          const sync = syncResponses[key];
          return typeof sync === 'function' ? sync(...args) : sync;
        }
        try {
          const responder = responses[key];
          return Promise.resolve(typeof responder === 'function' ? responder(...args) : responder);
        } catch (err) {
          return Promise.reject(err);
        }
      }
    });
  }

  return { chrome: api(['chrome']), calls, listeners };
}
```

- [ ] **Step 2: Write the failing test** `test/extension-background.test.js`

```js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakeChrome } from './helpers/fake-chrome.js';

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

test('a child tab of a container tab gets DNR rules before the debugger, even while another container tab is being created', async () => {
  const tabsById = new Map([[5, { id: 5, windowId: 1, url: 'https://example.com/', groupId: -1 }]]);
  const { chrome, calls, listeners } = createFakeChrome({
    syncResponses: { 'chrome.runtime.getURL': p => `chrome-extension://test/${p}` },
    responses: {
      'chrome.storage.local.get': {
        containersVault: [{ name: 'acc-1', color: 'blue', cookies: [], localStorage: {} }]
      },
      'chrome.storage.session.get': { tabContainers: { 5: { containerName: 'acc-1', color: 'blue' } } },
      'chrome.tabs.query': () => Array.from(tabsById.values()),
      'chrome.tabs.get': id => tabsById.get(id) || { id, windowId: 1, url: 'about:blank', groupId: -1 },
      'chrome.tabGroups.query': [],
      'chrome.declarativeNetRequest.getSessionRules': [],
      'chrome.debugger.sendCommand': (_target, method) =>
        method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'script-1' } : {},
      'chrome.tabs.group': 77,
      // Keep createContainerTabLocal() in flight so creatingTabCount stays above zero.
      'chrome.tabs.create': () => new Promise(() => {})
    }
  });
  globalThis.chrome = chrome;
  globalThis.fetch = () => new Promise(() => {}); // the hub never answers, so no reconnect timers
  globalThis.WebSocket = class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
  };

  await import('../extension/background.js');
  const onCreated = listeners.get('chrome.tabs.onCreated')?.[0];
  const onMessage = listeners.get('chrome.runtime.onMessage')?.[0];
  assert.equal(typeof onCreated, 'function', 'background.js registers tabs.onCreated');
  assert.equal(typeof onMessage, 'function', 'background.js registers runtime.onMessage');

  // restoreSessionState() re-applies DNR rules for the restored container tab 5
  await waitFor(() => calls.some(c => c.key === 'chrome.declarativeNetRequest.updateSessionRules'));

  // Start creating another container tab from the popup; chrome.tabs.create never resolves
  onMessage(
    { type: 'popup_action', payload: { action: 'open_container_tab', containerName: 'acc-2', color: 'orange' } },
    {},
    () => {}
  );
  await waitFor(() => calls.some(c => c.key === 'chrome.tabs.create'));

  const start = calls.length;
  tabsById.set(6, { id: 6, windowId: 1, url: 'https://example.com/next', groupId: -1, openerTabId: 5 });
  await onCreated({ id: 6, windowId: 1, openerTabId: 5, groupId: -1, url: '', pendingUrl: 'https://example.com/next' });

  const after = calls.slice(start);
  const dnrIdx = after.findIndex(
    c =>
      c.key === 'chrome.declarativeNetRequest.updateSessionRules' &&
      (c.args[0]?.addRules || []).length > 0 &&
      c.args[0].addRules.every(r => JSON.stringify(r.condition?.tabIds) === '[6]')
  );
  const attachIdx = after.findIndex(c => c.key === 'chrome.debugger.attach' && c.args[0]?.tabId === 6);
  const reloadIdx = after.findIndex(c => c.key === 'chrome.tabs.reload' && c.args[0] === 6);
  assert.notEqual(dnrIdx, -1, 'the child tab gets container DNR rules while another container tab is being created');
  assert.notEqual(attachIdx, -1, 'the child tab gets the debugger and init script');
  assert.ok(dnrIdx < attachIdx, 'DNR rules are applied before the debugger attaches');
  assert.ok(reloadIdx > attachIdx, 'a child tab that already started loading is reloaded after isolation');
});
```

If the import fails because `background.js` touches another global at load time, stub that global in the test (for example `globalThis.self = globalThis`) rather than changing `background.js` for the test.

- [ ] **Step 3: Run it and confirm it fails**

Run: `node --test test/extension-background.test.js`
Expected: FAIL on `the child tab gets container DNR rules ...` (the handler returns early while `creatingTabCount > 0`).

- [ ] **Step 4: Add the DNR fast path** (in `extension/background.js`, right after `updateTabDnrSessionRules`)

```js
// Fast path for a tab that has never had rules: apply them immediately instead of queueing behind
// other tabs' updates on dnrUpdateChain, so a newly opened child tab is isolated before its first
// request. Safe because each tab owns a disjoint rule-id range.
async function applyFreshTabDnrRules(tabId, rules) {
  const numericTabId = Number(tabId);
  const minId = getTabDnrBaseRuleId(numericTabId);
  if (!minId || !Array.isArray(rules) || rules.length === 0) return false;
  const removeRuleIds = [];
  for (let id = minId; id <= minId + 99; id++) removeRuleIds.push(id);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules: rules });
    tabsWithDnrRules.add(numericTabId);
    const info = tabContainers.get(numericTabId);
    if (info) info.appliedDnrRulesJson = JSON.stringify(rules);
    return true;
  } catch (err) {
    console.warn('DNR fast-path update failed for tab', numericTabId, err);
    await updateTabDnrSessionRules(numericTabId, rules);
    return false;
  }
}
```

- [ ] **Step 5: Rewrite the `chrome.tabs.onCreated` listener**

Replace the whole listener with:

```js
chrome.tabs.onCreated.addListener(async tab => {
  // Tabs created by createContainerTabLocal() have neither an opener nor a container group yet and are
  // registered by their creator. Do NOT skip tabs while creatingTabCount > 0: a child tab opened by a
  // container tab during that window would otherwise run with the default cookie jar.
  if (initializingTabs.has(tab.id) || tabContainers.has(tab.id)) return;

  let targetContainerName = null;
  let targetColor = 'blue';
  let targetBadge = COLOR_BADGES.blue;
  const openerInfo = tab.openerTabId ? tabContainers.get(tab.openerTabId) : null;
  if (openerInfo) {
    targetContainerName = openerInfo.containerName;
    targetColor = openerInfo.color;
    targetBadge = openerInfo.badge;
  } else if (tab.groupId > 0 && groupContainers.has(tab.groupId)) {
    targetContainerName = groupContainers.get(tab.groupId);
    const entry = localVault.get(targetContainerName);
    if (entry) {
      targetColor = entry.color;
      targetBadge = entry.badge;
    }
  }
  if (!targetContainerName) return;

  const entry = ensureContainerInLocalVault(targetContainerName, targetColor);
  const info = {
    containerName: entry.name,
    color: entry.color,
    badge: targetBadge || entry.badge,
    groupId: tab.groupId > 0 ? tab.groupId : undefined,
    groupingInProgress: true,
    initScript: buildInitScriptForLocalContainer(entry.name)
  };
  tabContainers.set(tab.id, info);

  // 1. Network isolation first.
  await applyFreshTabDnrRules(tab.id, buildDnrRulesForLocalContainerTab(entry.name, tab.id));
  // 2. Cookie and storage virtualization (debugger + init script). On failure this engages the
  //    fail-closed block rule, so no reload is needed.
  const configured = await configureContainerDebuggerOnTab(tab.id, info);
  // 3. The child may have started loading before steps 1-2 finished (window.open(url), target=_blank).
  //    Reload it so the document is fetched with container cookies and runs the init script.
  //    Known limit: the very first request can still leave in the few milliseconds before step 1.
  if (configured) {
    const current = await chrome.tabs.get(tab.id).catch(() => null);
    const loadingUrl = current?.pendingUrl || current?.url || tab.pendingUrl || tab.url || '';
    if (/^https?:/i.test(loadingUrl)) {
      await chrome.tabs.reload(tab.id).catch(() => {});
    }
  }

  await persistVaultAndTabs();
  await placeTabInContainerGroup(tab.id, tab.windowId, entry.name, info.color, info.badge);
  await persistVaultAndTabs();
  broadcastPopupState();
});
```

- [ ] **Step 6: Run the tests and confirm they pass**

Run: `node --test test/extension-background.test.js test/cookie-psl.test.js`
Expected: PASS.
Run: `node --check extension/background.js`, then `npm test` and report the summary.

---

## Track 3: tools-installer

### Task 8: tether-containers falls back to the vault file only when the hub is unreachable

`handleContainerToolCall` writes the vault file directly whenever the hub answers anything but `200 ok` (validation error, timeout, 500). A running hub keeps its own copy in memory and overwrites the file on its next save, so the change is silently lost, and the agent is told it succeeded. The CLI `containers` commands always write the file, even while the hub runs.

**Files:**
- Modify: `src/containers-server/index.js` (`handleContainerToolCall`)
- Modify: `bin/chrometether.js` (`handleContainers`, `hub status`, bottom `switch`)
- Test: `test/containers-server.test.js` (new)

**Interfaces:**
- Produces: `handleContainerToolCall(name, args = {}, deps = {})` where `deps` may override `ensureHubDaemon`, `hubHttpRequest`, `checkHubHealth`, `createVault`; `create_container` accepts `args.reserveNextContext` (default `true`); results that came from the file carry `source: 'vault-file'` and `warning: VAULT_FALLBACK_WARNING`.
- Produces: `VAULT_FALLBACK_WARNING` (exported string).
- Consumes: hub error messages such as `Container "acc-1" requires the ChromeTether extension ...` (Track 1) are passed through unchanged.

- [ ] **Step 1: Write the failing test** `test/containers-server.test.js`

```js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ContainerVault } from '../src/cdp-hub/container-vault.js';
import { VAULT_FALLBACK_WARNING, handleContainerToolCall } from '../src/containers-server/index.js';

function makeDeps({ ensure, request, health = async () => null, vaultFile = null } = {}) {
  const calls = { ensure: 0, request: [], vault: 0 };
  return {
    calls,
    deps: {
      ensureHubDaemon: async opts => {
        calls.ensure += 1;
        return ensure ? ensure(opts) : { ok: true };
      },
      hubHttpRequest: async (pathname, opts) => {
        calls.request.push({ pathname, opts });
        return request(pathname, opts);
      },
      checkHubHealth: health,
      createVault: () => {
        calls.vault += 1;
        return new ContainerVault({ filePath: vaultFile });
      }
    }
  };
}

async function withTempVault(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-containers-tool-'));
  try {
    await fn(path.join(dir, 'containers.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('hub error responses are reported, never silently written to the vault file', async () => {
  await withTempVault(async file => {
    const { deps, calls } = makeDeps({
      vaultFile: file,
      request: async () => ({ statusCode: 400, data: { error: 'Invalid container name' } }),
      health: async () => ({ ok: true })
    });
    await assert.rejects(handleContainerToolCall('create_container', { name: 'acc-1' }, deps), /Invalid container name/);
    assert.equal(calls.vault, 0);
    assert.equal(fs.existsSync(file), false);
  });
});

test('falls back to the vault file only when the hub is unreachable, and says so', async () => {
  await withTempVault(async file => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:19222'), { code: 'ECONNREFUSED' });
    const { deps } = makeDeps({
      vaultFile: file,
      request: async () => {
        throw refused;
      }
    });
    const created = await handleContainerToolCall('create_container', { name: 'acc-1', color: 'blue' }, deps);
    assert.equal(created.ok, true);
    assert.equal(created.source, 'vault-file');
    assert.equal(created.warning, VAULT_FALLBACK_WARNING);
    assert.equal(new ContainerVault({ filePath: file }).listContainers()[0].name, 'acc-1');
    const listed = await handleContainerToolCall('list_containers', {}, deps);
    assert.equal(listed.source, 'vault-file');
    assert.deepEqual(listed.containers.map(c => c.name), ['acc-1']);
  });
});

test('a hub daemon that cannot start counts as unreachable', async () => {
  await withTempVault(async file => {
    const { deps, calls } = makeDeps({
      vaultFile: file,
      ensure: async () => {
        throw new Error('ChromeTether CDP Hub failed to become ready');
      },
      request: async () => {
        throw new Error('must not be called');
      }
    });
    const res = await handleContainerToolCall('delete_container', { name: 'acc-9' }, deps);
    assert.equal(res.source, 'vault-file');
    assert.equal(res.deleted, false);
    assert.equal(calls.request.length, 0);
  });
});

test('a live but slow hub is an error, not a fallback', async () => {
  await withTempVault(async file => {
    const { deps, calls } = makeDeps({
      vaultFile: file,
      request: async () => {
        throw new Error('Hub HTTP request POST /containers/clear timed out');
      },
      health: async () => ({ ok: true })
    });
    await assert.rejects(handleContainerToolCall('clear_container', { name: 'acc-1' }, deps), /timed out/);
    assert.equal(calls.vault, 0);
  });
});

test('open_container_page surfaces the hub error and never falls back', async () => {
  const { deps, calls } = makeDeps({
    request: async () => ({
      statusCode: 500,
      data: { error: 'Container "acc-1" requires the ChromeTether extension: ...' }
    }),
    health: async () => ({ ok: true })
  });
  await assert.rejects(
    handleContainerToolCall('open_container_page', { container: 'acc-1', url: 'https://example.com/' }, deps),
    /requires the ChromeTether extension/
  );
  assert.equal(calls.vault, 0);
});

test('create_container forwards reserveNextContext (default true, false for CLI callers)', async () => {
  const { deps, calls } = makeDeps({
    request: async () => ({ statusCode: 200, data: { ok: true, container: { name: 'acc-1' } } })
  });
  await handleContainerToolCall('create_container', { name: 'acc-1', reserveNextContext: false }, deps);
  assert.equal(calls.request[0].opts.body.reserveNextContext, false);
  await handleContainerToolCall('create_container', { name: 'acc-1' }, deps);
  assert.equal(calls.request[1].opts.body.reserveNextContext, true);
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `node --test test/containers-server.test.js`
Expected: FAIL (`VAULT_FALLBACK_WARNING` is not exported).

- [ ] **Step 3: Rewrite `handleContainerToolCall`**

Make sure `checkHubHealth` is imported from `../cdp-hub/launcher.js` next to `ensureHubDaemon` and `hubHttpRequest`. Replace the whole `handleContainerToolCall` function with:

```js
export const VAULT_FALLBACK_WARNING =
  'ChromeTether hub is not reachable, so this change was applied to the local vault file directly; the hub loads it the next time it starts.';

class HubUnreachableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HubUnreachableError';
  }
}

function resolveDeps(deps = {}) {
  return {
    ensureHubDaemon: deps.ensureHubDaemon || ensureHubDaemon,
    hubHttpRequest: deps.hubHttpRequest || hubHttpRequest,
    checkHubHealth: deps.checkHubHealth || checkHubHealth,
    createVault: deps.createVault || (() => new ContainerVault())
  };
}

async function requestHub(d, pathname, { waitTimeoutMs = 2000, ...requestOptions } = {}) {
  try {
    await d.ensureHubDaemon({ waitTimeoutMs });
  } catch (err) {
    throw new HubUnreachableError(err.message);
  }
  let res;
  try {
    res = await d.hubHttpRequest(pathname, requestOptions);
  } catch (err) {
    if (!(await d.checkHubHealth())) throw new HubUnreachableError(err.message);
    throw err; // The hub is alive but this request failed (e.g. timeout): never fall back.
  }
  if (res?.statusCode === 200 && res.data?.ok) return res.data;
  throw new Error(res?.data?.error || `ChromeTether hub returned HTTP ${res?.statusCode} for ${pathname}`);
}

async function hubOrVaultFile(d, hubCall, vaultCall) {
  try {
    return await hubCall();
  } catch (err) {
    if (!(err instanceof HubUnreachableError)) throw err;
    // Last check right before touching the file: a running hub would overwrite it on its next save.
    if (await d.checkHubHealth()) {
      throw new Error(`ChromeTether hub became reachable during the request; retry. (${err.message})`);
    }
    return { ...vaultCall(d.createVault()), source: 'vault-file', warning: VAULT_FALLBACK_WARNING };
  }
}

export async function handleContainerToolCall(name, args = {}, deps = {}) {
  const d = resolveDeps(deps);
  switch (name) {
    case 'list_containers':
      return hubOrVaultFile(
        d,
        () => requestHub(d, '/containers', { method: 'GET' }),
        vault => ({ ok: true, containers: vault.listContainers(), pendingReservations: [] })
      );

    case 'create_container': {
      if (!args.name) throw new Error('Container name is required');
      const reserveNextContext = args.reserveNextContext !== false;
      return hubOrVaultFile(
        d,
        () =>
          requestHub(d, '/containers', {
            method: 'POST',
            body: { name: args.name, color: args.color, reserveNextContext }
          }),
        vault => {
          const entry = vault.ensureContainer(args.name, { color: args.color });
          const info = vault.listContainers().find(c => c.name === entry.name) || entry;
          return { ok: true, container: info };
        }
      );
    }

    case 'open_container_page': {
      const containerName = args.container || args.name;
      if (!containerName) throw new Error('container is required');
      if (!args.url) throw new Error('url is required');
      // Opening a tab needs a live hub and Chrome: there is no file fallback.
      return requestHub(d, '/containers/open-tab', {
        waitTimeoutMs: 3000,
        method: 'POST',
        timeoutMs: 15000,
        body: {
          container: containerName,
          url: args.url,
          color: args.color,
          background: Boolean(args.background)
        }
      });
    }

    case 'clear_container': {
      const containerName = args.name || args.container;
      if (!containerName) throw new Error('Container name is required');
      if (args.deleteContainer) {
        return handleContainerToolCall(
          'delete_container',
          { name: containerName, closeTabs: args.closeTabs !== false },
          deps
        );
      }
      return hubOrVaultFile(
        d,
        () =>
          requestHub(d, '/containers/clear', {
            method: 'POST',
            timeoutMs: 10000,
            body: { name: containerName, deleteContainer: false }
          }),
        vault => ({ ok: true, cleared: vault.clearContainer(containerName) })
      );
    }

    case 'delete_container': {
      const containerName = args.name || args.container;
      if (!containerName) throw new Error('Container name is required');
      return hubOrVaultFile(
        d,
        () =>
          requestHub(d, '/containers/delete', {
            method: 'POST',
            timeoutMs: 10000,
            body: { name: containerName, closeTabs: args.closeTabs !== false }
          }),
        vault => ({ ok: true, deleted: vault.deleteContainer(containerName) })
      );
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
```

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `node --test test/containers-server.test.js test/cdp-hub.test.js`
Expected: `test/containers-server.test.js` PASS. In `test/cdp-hub.test.js` the "tether-containers ... end-to-end" test must pass once Track 1 has added `emulateStandby: true` to it; if Track 1 has not reached that step yet, note it and continue.

- [ ] **Step 5: CLI uses the hub when it runs**

In `bin/chrometether.js`:
1. Add `import { handleContainerToolCall } from '../src/containers-server/index.js';`. Remove the `ContainerVault` import if it becomes unused.
2. `hub status`: replace `${health.containers?.length || 0}` with `${health.containersCount ?? health.containers?.length ?? 0}`.
3. Replace `handleContainers` with an `async` version that routes every subcommand through `handleContainerToolCall`, never starting a daemon:

```js
async function handleContainers(subArgs = []) {
  const sub = subArgs[0] || 'list';
  const asJson = subArgs.includes('--json');
  // Use a running hub, but never start one from the CLI: when no hub runs, the vault file is safe to edit.
  const deps = {
    ensureHubDaemon: async () => {
      if (!(await checkHubHealth())) throw new Error('ChromeTether hub is not running');
    }
  };
  const warnIfFile = res => {
    if (res?.warning) console.warn(`! ${res.warning}`);
  };

  if (sub === 'list') {
    const res = await handleContainerToolCall('list_containers', {}, deps);
    warnIfFile(res);
    const list = res.containers || [];
    if (asJson) {
      console.log(JSON.stringify(list, null, 2));
      return;
    }
    if (list.length === 0) {
      console.log('No containers configured yet. Create one with: node bin/chrometether.js containers create acc-1 blue');
      return;
    }
    for (const c of list) {
      console.log(
        `${c.badge} ${c.name.padEnd(16)} [MCP: ${c.mcpIsolatedContextName}] color=${c.color} cookies=${c.cookieCount} origins=${c.originsCount}`
      );
    }
    return;
  }

  if (sub === 'create') {
    const name = subArgs[1];
    const color = subArgs[2] && !subArgs[2].startsWith('-') ? subArgs[2] : undefined;
    if (!name) {
      console.error('Usage: node bin/chrometether.js containers create <name> [color]');
      process.exitCode = 1;
      return;
    }
    const res = await handleContainerToolCall('create_container', { name, color, reserveNextContext: false }, deps);
    warnIfFile(res);
    const info = res.container;
    if (asJson) {
      console.log(JSON.stringify(info, null, 2));
    } else {
      console.log(`✔ Container ready: ${info.badge || ''} ${info.name} (MCP isolatedContext: ${info.mcpIsolatedContextName})`);
    }
    return;
  }

  if (sub === 'clear' || sub === 'delete') {
    const name = subArgs[1];
    if (!name) {
      console.error(`Usage: node bin/chrometether.js containers ${sub} <name>`);
      process.exitCode = 1;
      return;
    }
    const res = await handleContainerToolCall(sub === 'clear' ? 'clear_container' : 'delete_container', { name }, deps);
    warnIfFile(res);
    const ok = sub === 'clear' ? res.cleared : res.deleted;
    console.log(
      ok ? `✔ ${sub === 'clear' ? 'Cleared' : 'Deleted'} container "${name}".` : `ℹ Container "${name}" not found.`
    );
    return;
  }

  showHelp();
}
```

4. Replace the bottom `switch (command) { ... }` with an awaited dispatcher:

```js
async function main() {
  switch (command) {
    case 'status':
      await handleStatus();
      break;
    case 'install': {
      const installArgs = args.slice(1);
      const nonFlagArgs = installArgs.filter(a => !a.startsWith('-'));
      const flagArgs = installArgs.filter(a => a.startsWith('-'));
      await handleInstall(nonFlagArgs[0] || 'all', flagArgs);
      break;
    }
    case 'hub':
      await handleHub(args.slice(1));
      break;
    case 'containers':
      await handleContainers(args.slice(1));
      break;
    case 'test':
      await import('./test-connection.js');
      break;
    case 'start-reader':
      await import('../src/reader-server/index.js');
      break;
    case 'start-containers':
      await import('../src/containers-server/index.js');
      break;
    case 'help':
    case '--help':
    case '-h':
    default:
      showHelp();
      break;
  }
}

main().catch(err => {
  console.error(`❌ ${err.message}`);
  process.exitCode = 1;
});
```

- [ ] **Step 6: Verify the CLI by hand against a temp home**

Run (PowerShell): `$env:CHROMETETHER_HOME = Join-Path $env:TEMP "tether-cli-check"; $env:CHROMETETHER_HUB_PORT = "19599"; node bin/chrometether.js containers create acc-1 blue; node bin/chrometether.js containers list; Remove-Item -Recurse -Force $env:CHROMETETHER_HOME; Remove-Item Env:CHROMETETHER_HOME; Remove-Item Env:CHROMETETHER_HUB_PORT`
Expected: the `! ChromeTether hub is not reachable ...` warning, `✔ Container ready: ... acc-1`, and `acc-1` in the list. No hub is started.

---

### Task 9: The installer never clobbers user files

`install` overwrites `~/.zcode/AGENTS.md` and `~/.dsh/AGENTS.md` (the user's global instructions) with `copyFileSync`, overwrites `~/.zcode/commands/browser.md`, merges `skills/` over existing skill folders with `cpSync`, swallows errors (`catch { // ignore }`), and prints "complete" with exit code 0 even when an agent failed.

**Files:**
- Create: `src/installer/managed-files.js`, `test/managed-files.test.js`
- Modify: `bin/chrometether.js` (`handleInstall`)
- Test: `test/cli-install.test.js` (add two tests)

**Interfaces:**
- Produces: `MANAGED_BEGIN`, `MANAGED_END`, `renderManagedBlock(content)`, `upsertManagedBlock(existing, content)`, `installManagedMarkdown(sourcePath, targetPath) -> { action, backup }`, `installFileWithBackup(sourcePath, targetPath) -> { action, backup }`, `installSkills(sourceRoot, targetRoot, { backupDir }) -> Array<{ name, action, backup }>`; `action` is `'created' | 'updated' | 'unchanged'`.

- [ ] **Step 1: Write the failing test** `test/managed-files.test.js`

```js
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
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `node --test test/managed-files.test.js`
Expected: FAIL (module missing).

- [ ] **Step 3: Create `src/installer/managed-files.js`**

```js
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
```

- [ ] **Step 4: Run the unit tests and confirm they pass**

Run: `node --test test/managed-files.test.js`
Expected: PASS.

- [ ] **Step 5: Write the failing CLI tests** (append to `test/cli-install.test.js`)

```js
test('install zcode keeps the user AGENTS.md text, backs it up once, and is idempotent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrometether-cli-zcode-'));
  try {
    const agentsPath = path.join(tmp, '.zcode', 'AGENTS.md');
    fs.mkdirSync(path.dirname(agentsPath), { recursive: true });
    fs.writeFileSync(agentsPath, '# My rules\nAlways answer in Vietnamese.\n');

    const first = runCli(['install', 'zcode'], tmp);
    assert.equal(first.status, 0, first.stderr);
    const after = fs.readFileSync(agentsPath, 'utf8');
    assert.ok(after.startsWith('# My rules\nAlways answer in Vietnamese.\n'));
    assert.match(after, /<!-- chrometether:begin/);
    assert.match(after, /<!-- chrometether:end -->/);
    const backups = fs.readdirSync(path.dirname(agentsPath)).filter(f => /^AGENTS\.md\..+\.bak$/.test(f));
    assert.equal(backups.length, 1);

    const second = runCli(['install', 'zcode'], tmp);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(fs.readFileSync(agentsPath, 'utf8'), after, 'reinstall is idempotent');
    const skillsRoot = path.join(tmp, '.zcode', 'skills');
    assert.ok(!fs.readdirSync(skillsRoot).some(name => /\.bak$|\d{4}-\d{2}-\d{2}T/.test(name)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install exits non-zero when an agent fails to install', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrometether-cli-fail-'));
  try {
    // A directory where the zcode config file should be makes the merge fail.
    fs.mkdirSync(path.join(tmp, '.zcode', 'cli', 'config.json'), { recursive: true });
    const res = runCli(['install', 'zcode'], tmp);
    assert.notEqual(res.status, 0);
    assert.doesNotMatch(res.stdout, /configuration complete!/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
```

- [ ] **Step 6: Run them and confirm they fail**

Run: `node --test test/cli-install.test.js`
Expected: FAIL (AGENTS.md is overwritten; the failing install exits 0).

- [ ] **Step 7: Use the managed installers in `handleInstall`**

In `bin/chrometether.js`:
1. Import `{ installFileWithBackup, installManagedMarkdown, installSkills } from '../src/installer/managed-files.js'`.
2. Make `handleInstall` `async` and add `let failures = 0;` at its top. Increment `failures` in every failure path: the Antigravity `!res.success` branch, the dsh `catch`, the `mergeMcpConfig` `else` branch, and the claude/zcode skill `catch` blocks (which must now print `❌ ... ${err.message}` instead of ignoring the error).
3. Add a helper inside `handleInstall`:
   ```js
     const skillsBackupDir = agentId => path.join(getHome(), '.chrometether', 'backups', `${agentId}-skills`);
     const reportSkills = (results, label) => {
       for (const r of results) {
         if (r.backup) console.log(`  ✔ Backed up your previous ${r.name} skill to ${r.backup}`);
       }
       console.log(`✔ Installed browser skills to ${label}`);
     };
   ```
4. dsh branch: replace `fs.cpSync(localSkillsDir, agent.skillsDir, { recursive: true });` (and the `mkdirSync` guard around it) with `reportSkills(installSkills(localSkillsDir, agent.skillsDir, { backupDir: skillsBackupDir('dsh') }), agent.skillsDir);` and replace `fs.copyFileSync(localAgentsMd, agent.agentsMd);` with:
   ```js
         const md = installManagedMarkdown(localAgentsMd, agent.agentsMd);
         if (md.backup) console.log(`  ✔ Backup saved: ${md.backup}`);
   ```
5. claude-code block: replace the `mkdirSync` + `fs.cpSync(localSkillsDir, claudeSkillsDir, { recursive: true });` with `reportSkills(installSkills(localSkillsDir, claudeSkillsDir, { backupDir: skillsBackupDir('claude-code') }), '~/.claude/skills/');`.
6. zcode block: skills the same way with `skillsBackupDir('zcode')`; `fs.copyFileSync(localBrowserCmd, path.join(zcodeCommandsDir, 'browser.md'))` becomes `installFileWithBackup(localBrowserCmd, path.join(zcodeCommandsDir, 'browser.md'))` (log the backup when present); `fs.copyFileSync(localAgentsMd, zcodeAgentsMd)` becomes `installManagedMarkdown(localAgentsMd, zcodeAgentsMd)` (log the backup when present). Update the log lines to say "Added ChromeTether instructions to ~/.zcode/AGENTS.md (your own text is kept)".
7. Replace the closing summary's first two lines with:
   ```js
     console.log('----------------------------------------------------');
     if (failures > 0) {
       console.error(`❌ ChromeTether MCP configuration finished with ${failures} error(s). See the messages above.`);
       process.exitCode = 1;
       return;
     }
     console.log('✔ ChromeTether MCP configuration complete!');
   ```
   (the remaining "Next step" lines stay after it).
8. `targets.forEach(agent => { ... })` may stay synchronous; only `handleInstall` itself becomes `async` so `main()` can await it.

- [ ] **Step 8: Run the tests and confirm they pass**

Run: `node --test test/cli-install.test.js test/managed-files.test.js test/config-merger.test.js test/agent-detector.test.js`
Expected: PASS.

---

### Task 10: `setup.ps1` parses on Windows PowerShell 5.1 and stops on errors

The script is UTF-8 without BOM and contains emoji. Windows PowerShell 5.1 reads BOM-less scripts in the ANSI code page, where the bytes of `✔` (`E2 9C 94`) decode to `âœ"` and the `"` (0x94, a curly quote) ends the string early, so the script fails to parse. It also ignores `npm install` and installer exit codes, and any unknown menu input runs `install all`.

**Files:**
- Rewrite: `scripts/setup.ps1`
- Test: `test/setup-scripts.test.js` (new)

- [ ] **Step 1: Write the failing test** `test/setup-scripts.test.js`

```js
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
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `node --test test/setup-scripts.test.js`
Expected: FAIL (non-ASCII bytes; on Windows the parse test also fails).

- [ ] **Step 3: Rewrite `scripts/setup.ps1`** (whole file, ASCII only)

```powershell
# ====================================================================
#  CHROMETETHER: Dual-Tier Browser & Live Chrome Automation Toolkit
#  Keep this file ASCII-only: Windows PowerShell 5.1 reads scripts
#  without a BOM in the ANSI code page, and UTF-8 symbols break parsing.
# ====================================================================

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectDir = Split-Path -Parent $ScriptDir
$Cli = Join-Path $ProjectDir "bin\chrometether.js"

Set-Location $ProjectDir

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "    CHROMETETHER: Live Chrome Automation & Web Reader       " -ForegroundColor Yellow
Write-Host "    (ZCode, OpenCode, Claude Code, Cursor, Windsurf, Cline) " -ForegroundColor Gray
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Check Node.js runtime
Write-Host "[1/4] Checking prerequisites..." -ForegroundColor White
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "  [X] Node.js is required but was not found in PATH." -ForegroundColor Red
    Write-Host "      Install Node.js from https://nodejs.org and run this script again." -ForegroundColor Yellow
    exit 1
}
$nodeVersion = & node -v
Write-Host "  [OK] Node.js detected: $nodeVersion" -ForegroundColor Green

# 2. Check dependencies
Write-Host "[2/4] Verifying dependencies..." -ForegroundColor White
if (-not (Test-Path (Join-Path $ProjectDir "node_modules"))) {
    Write-Host "  Installing project dependencies (npm install)..." -ForegroundColor Yellow
    & npm install
    $npmExit = $LASTEXITCODE
    if ($npmExit -ne 0) {
        Write-Host "  [X] npm install failed (exit code $npmExit)." -ForegroundColor Red
        exit $npmExit
    }
} else {
    Write-Host "  [OK] Dependencies already installed in node_modules." -ForegroundColor Green
}

# 3. Detect agents
Write-Host "[3/4] Scanning local AI Agent environments..." -ForegroundColor White
& node $Cli status
if ($LASTEXITCODE -ne 0) {
    Write-Host "  [!] Agent scan reported a problem (exit code $LASTEXITCODE); continuing." -ForegroundColor Yellow
}

Write-Host "------------------------------------------------------------" -ForegroundColor DarkGray
Write-Host "Select an installation action:" -ForegroundColor Yellow
Write-Host "  [1] Install to ALL detected Agent configurations (Recommended)" -ForegroundColor Cyan
Write-Host "  [2] Install to ZCode (Z.ai)" -ForegroundColor White
Write-Host "  [3] Install to OpenCode CLI" -ForegroundColor White
Write-Host "  [4] Install to Claude Code CLI" -ForegroundColor White
Write-Host "  [5] Install to Claude Desktop" -ForegroundColor White
Write-Host "  [6] Install to Cursor IDE" -ForegroundColor White
Write-Host "  [7] Install to Windsurf" -ForegroundColor White
Write-Host "  [8] Install to Roo Code / Cline (VS Code)" -ForegroundColor White
Write-Host "  [9] Run Diagnostics / Health Check" -ForegroundColor Green
Write-Host "  [0] Exit" -ForegroundColor Red
Write-Host ""

$choice = Read-Host "Enter your choice [0-9, default 1]"
if ([string]::IsNullOrWhiteSpace($choice)) { $choice = "1" }
$choice = $choice.Trim()

$exitCode = 0
switch ($choice) {
    "1" { & node $Cli install all; $exitCode = $LASTEXITCODE }
    "2" { & node $Cli install zcode; $exitCode = $LASTEXITCODE }
    "3" { & node $Cli install opencode; $exitCode = $LASTEXITCODE }
    "4" { & node $Cli install claude-code; $exitCode = $LASTEXITCODE }
    "5" { & node $Cli install claude-desktop; $exitCode = $LASTEXITCODE }
    "6" { & node $Cli install cursor; $exitCode = $LASTEXITCODE }
    "7" { & node $Cli install windsurf; $exitCode = $LASTEXITCODE }
    "8" {
        & node $Cli install roo-code
        $exitCode = $LASTEXITCODE
        & node $Cli install cline
        if ($LASTEXITCODE -ne 0) { $exitCode = $LASTEXITCODE }
    }
    "9" { & node $Cli test; $exitCode = $LASTEXITCODE }
    "0" {
        Write-Host "Installation canceled." -ForegroundColor Gray
        exit 0
    }
    Default {
        Write-Host "Invalid choice '$choice'. Run the script again and choose 0-9." -ForegroundColor Red
        exit 1
    }
}

Write-Host ""
if ($exitCode -ne 0) {
    Write-Host "[4/4] Finished with errors (exit code $exitCode). Review the messages above." -ForegroundColor Red
    exit $exitCode
}
Write-Host "[4/4] Installation process complete!" -ForegroundColor Green
Write-Host "Restart your target AI Agent to load the newly registered MCP servers." -ForegroundColor Yellow
Write-Host ""
```

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `node --test test/setup-scripts.test.js`
Expected: PASS (3 tests on Windows).
Then run `npm test` and report the summary.

---

## Out of scope (P1 and later)

- The unknown-browser-method fallback that answers `{}` (`_handleMcpClientCommand` end).
- Token in `--ws-headers` on the npx fallback command line (comment added in Task 2).
- `ContainerVault.load()` ignoring a corrupt file and the next save overwriting it.
- Unifying the hub and extension Set-Cookie parsers into one module (Task 6 only shares the domain rules).
- Splitting `server.js` / `background.js` into smaller modules.
