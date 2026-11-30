import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('a running hub pins the build it loaded while computeHubBuildId follows the files on disk', () => {
  // Long-running MCP servers compare against computeHubBuildId(); if they compared against the id they
  // loaded, a server started before a code update would stop every newer hub it meets.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-buildid-pin-'));
  try {
    const hubDir = path.join(root, 'src', 'cdp-hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.copyFileSync(new URL('../src/cdp-hub/version.js', import.meta.url), path.join(hubDir, 'version.js'));
    fs.writeFileSync(path.join(hubDir, 'server.js'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module', version: '1.0.0' }));
    const probe = path.join(root, 'probe.mjs');
    fs.writeFileSync(
      probe,
      [
        "import fs from 'node:fs';",
        "const mod = await import('./src/cdp-hub/version.js');",
        'const loaded = mod.getHubBuildId();',
        "fs.writeFileSync(new URL('./src/cdp-hub/server.js', import.meta.url), 'export const v = 2;\\n');",
        'const afterEdit = mod.computeHubBuildId();',
        "fs.writeFileSync(new URL('./package.json', import.meta.url), JSON.stringify({ type: 'module', version: '1.0.1' }));",
        'const afterBump = mod.computeHubBuildId();',
        'console.log(JSON.stringify({ loaded, pinned: mod.getHubBuildId(), afterEdit, afterBump }));'
      ].join('\n')
    );
    const res = spawnSync(process.execPath, [probe], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const ids = JSON.parse(res.stdout);
    assert.equal(ids.pinned, ids.loaded, 'a running hub keeps reporting the code it loaded');
    assert.notEqual(ids.afterEdit, ids.loaded, 'computeHubBuildId sees edited hub code');
    assert.notEqual(ids.afterBump, ids.afterEdit, 'computeHubBuildId sees a version bump without a restart');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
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
