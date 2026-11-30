import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ContainerVault } from '../src/cdp-hub/container-vault.js';
import { computeAuthMac } from '../src/cdp-hub/ext-auth.js';
import { checkHubHealth, hubHttpRequest } from '../src/cdp-hub/launcher.js';
import { CdpHubServer } from '../src/cdp-hub/server.js';
import { connectWebSocket, upgradeToWebSocket } from '../src/cdp-hub/ws.js';

function createRpcClient(ws) {
  let seq = 0;
  const pending = new Map();
  const events = [];

  ws.on('message', raw => {
    const msg = JSON.parse(String(raw));
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    } else if (msg.method) {
      events.push(msg);
    }
  });

  return {
    events,
    send(method, params = {}, sessionId = undefined) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        const payload = { id, method, params };
        if (sessionId) payload.sessionId = sessionId;
        ws.send(JSON.stringify(payload));
      });
    }
  };
}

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

test('CdpHubServer enforces Origin guard and Bearer token authentication (Fable H5)', async () => {
  const vault = new ContainerVault({ filePath: null, autoSave: false });
  const hub = new CdpHubServer({
    port: 0,
    token: 'test-secret-token-123456',
    requireAuth: true,
    vault
  });
  const addr = await hub.start();

  try {
    // 1. Web page Origin must be rejected with 403
    await assert.rejects(
      () =>
        connectWebSocket(addr.wsEndpoint, {
          headers: {
            Origin: 'https://malicious.example.com',
            Authorization: 'Bearer test-secret-token-123456'
          }
        }),
      /403/
    );

    // 2. Missing token must be rejected with 401
    await assert.rejects(() => connectWebSocket(addr.wsEndpoint), /401/);

    // 3. Valid Bearer token without web Origin succeeds
    const validWs = await connectWebSocket(addr.wsEndpoint, {
      headers: { Authorization: 'Bearer test-secret-token-123456' }
    });
    validWs.close();

    // 4. Control endpoint /cdp MUST reject chrome-extension:// Origin if Bearer token is missing
    await assert.rejects(
      () =>
        connectWebSocket(addr.wsEndpoint, {
          headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' }
        }),
      /401/
    );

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
  } finally {
    await hub.stop();
  }
});

test('CdpHubServer emulates full Puppeteer 25.10 handshake and replays Runtime contexts across sessions (Fable M1 & H1)', async () => {
  const vault = new ContainerVault({ filePath: null, autoSave: false });
  vault.ensureContainer('acc-1', { color: 'blue' });
  vault.ensureContainer('acc-2', { color: 'orange' });

  const hub = new CdpHubServer({
    port: 0,
    token: 'secret-token-abc123456789',
    requireAuth: true,
    emulateStandby: true,
    vault
  });
  const addr = await hub.start();

  try {
    const ws = await connectWebSocket(addr.wsEndpoint, {
      headers: { Authorization: 'Bearer secret-token-abc123456789' }
    });
    const rpc = createRpcClient(ws);

    // Step 1: Browser.getVersion
    const ver = await rpc.send('Browser.getVersion');
    assert.match(ver.product, /^Chrome\/149\./);

    // Step 2: Target.getBrowserContexts in deterministic creation order
    const ctxs = await rpc.send('Target.getBrowserContexts');
    assert.deepEqual(ctxs.browserContextIds, ['tether-ctx-acc-1', 'tether-ctx-acc-2']);

    // Step 3: Target.setDiscoverTargets emits Target.targetCreated before replying
    await rpc.send('Target.setDiscoverTargets', { discover: true });
    const createdEvents = rpc.events.filter(e => e.method === 'Target.targetCreated');
    assert.ok(createdEvents.length >= 1);

    // Step 4: Target.setAutoAttach emits `type: 'tab'` target
    await rpc.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true
    });
    const tabAttach = rpc.events.find(
      e => e.method === 'Target.attachedToTarget' && e.params?.targetInfo?.type === 'tab'
    );
    assert.ok(tabAttach);
    const tabSessionId = tabAttach.params.sessionId;

    // Step 5: Tab session `Target.setAutoAttach` emits child `type: 'page'` target
    await rpc.send('Target.setAutoAttach', { autoAttach: true, flatten: true }, tabSessionId);
    const pageAttach = rpc.events.find(
      e =>
        e.method === 'Target.attachedToTarget' &&
        e.sessionId === tabSessionId &&
        e.params?.targetInfo?.type === 'page'
    );
    assert.ok(pageAttach);
    const pageSession1 = pageAttach.params.sessionId;
    const pageTargetId = pageAttach.params.targetInfo.targetId;

    // Step 6: Primary page session enables Runtime and receives executionContextCreated
    await rpc.send('Runtime.enable', {}, pageSession1);
    const ctxEvent1 = rpc.events.find(
      e => e.method === 'Runtime.executionContextCreated' && e.sessionId === pageSession1
    );
    assert.ok(ctxEvent1);

    // Step 7: Secondary page session (like McpPage.#initDevToolsUniverseNoThrow) attaches to same page
    const attach2 = await rpc.send('Target.attachToTarget', {
      targetId: pageTargetId,
      flatten: true
    });
    const pageSession2 = attach2.sessionId;
    assert.notEqual(pageSession1, pageSession2);

    // Secondary session sends Runtime.enable -> Hub MUST replay Runtime.executionContextCreated!
    await rpc.send('Runtime.enable', {}, pageSession2);
    const ctxEvent2 = rpc.events.find(
      e => e.method === 'Runtime.executionContextCreated' && e.sessionId === pageSession2
    );
    assert.ok(ctxEvent2, 'Secondary session must receive replayed Runtime.executionContextCreated');

    // Disabling Runtime on session 2 must NOT remove session 1 from ref-count
    await rpc.send('Runtime.disable', {}, pageSession2);
    const tabRecord = hub.tabs.get('1');
    assert.equal(tabRecord.domainRefCounts.Runtime.has(pageSession1), true);
    assert.equal(tabRecord.domainRefCounts.Runtime.has(pageSession2), false);

    ws.close();
  } finally {
    await hub.stop();
  }
});

test('CdpHubServer + simulated Extension creates same-window Container Tabs, captures Set-Cookie, and updates DNR rules', async () => {
  const vault = new ContainerVault({ filePath: null, autoSave: false });
  const hub = new CdpHubServer({
    port: 0,
    token: 'ext-test-token-12345678',
    requireAuth: true,
    vault
  });
  const addr = await hub.start();

  try {
    const extWs = await connectAuthedExtension(addr.port, 'ext-test-token-12345678');

    const extReceivedRequests = [];
    let nextChromeTabId = 10;

    extWs.on('message', raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'hub_request') {
        extReceivedRequests.push(msg);
        if (msg.action === 'create_tab') {
          const tabId = ++nextChromeTabId;
          // Simulate premature chrome.tabs.onUpdated firing before create_tab finishes
          extWs.send(
            JSON.stringify({
              type: 'ext_tab_updated',
              tab: {
                tabId,
                windowId: 1,
                url: 'about:blank',
                title: '',
                containerName: null
              }
            })
          );
          extWs.send(
            JSON.stringify({
              type: 'hub_response',
              reqId: msg.reqId,
              result: {
                tabId,
                windowId: 1, // SAME window!
                url: msg.params.url,
                title: msg.params.url
              }
            })
          );
        } else {
          extWs.send(
            JSON.stringify({
              type: 'hub_response',
              reqId: msg.reqId,
              result: { ok: true }
            })
          );
        }
      }
    });

    // Reserve container `acc-1` via HTTP API (like `tether-containers` create_container)
    const reserveRes = await hubHttpRequest('/containers', {
      method: 'POST',
      port: addr.port,
      token: 'ext-test-token-12345678',
      body: { name: 'acc-1', color: 'blue', reserveNextContext: true }
    });
    assert.equal(reserveRes.statusCode, 200);
    assert.equal(reserveRes.data.container.name, 'acc-1');

    // Connect MCP client and call Target.createBrowserContext {} (bare, as chrome-devtools-mcp does)
    const mcpWs = await connectWebSocket(addr.wsEndpoint, {
      headers: { Authorization: 'Bearer ext-test-token-12345678' }
    });
    const rpc = createRpcClient(mcpWs);

    await rpc.send('Target.setDiscoverTargets', { discover: true });
    await rpc.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
    const createdCtx = await rpc.send('Target.createBrowserContext', {});
    assert.equal(createdCtx.browserContextId, 'tether-ctx-acc-1');

    // Call Target.createTarget with that browserContextId
    const targetRes = await rpc.send('Target.createTarget', {
      url: 'https://portal.example.com/dashboard',
      browserContextId: createdCtx.browserContextId
    });
    assert.equal(targetRes.targetId, 'page-11');

    // Verify Target.attachedToTarget was emitted only ONCE for tab-11 and with browserContextId: 'tether-ctx-acc-1'
    const tab11Attaches = rpc.events.filter(
      e => e.method === 'Target.attachedToTarget' && e.params?.targetInfo?.targetId === 'tab-11'
    );
    assert.equal(tab11Attaches.length, 1);
    assert.equal(tab11Attaches[0].params.targetInfo.browserContextId, 'tether-ctx-acc-1');

    // Verify Extension received create_tab in the same window with initScript and badge
    const createTabReq = extReceivedRequests.find(r => r.action === 'create_tab');
    assert.ok(createTabReq);
    assert.equal(createTabReq.params.containerName, 'acc-1');
    assert.equal(createTabReq.params.color, 'blue');
    assert.equal(createTabReq.params.badge, '🔵');
    assert.match(createTabReq.params.initScript, /__chrometetherContainerInitialized/);

    // Simulate Extension capturing a raw Set-Cookie header on tab 11
    extWs.send(
      JSON.stringify({
        type: 'ext_set_cookie_captured',
        tabId: 11,
        containerName: 'acc-1',
        url: 'https://portal.example.com/login',
        setCookieHeaders: ['session=acc1_live_token; Path=/; Secure; HttpOnly; Max-Age=3600']
      })
    );

    await new Promise(r => setTimeout(r, 80));

    // Verify Vault stored the cookie and Hub pushed updated DNR rules for tab 11
    assert.equal(
      vault.getCookieHeaderForUrl('acc-1', 'https://portal.example.com/dashboard'),
      'session=acc1_live_token'
    );
    const dnrUpdateReq = extReceivedRequests
      .filter(r => r.action === 'update_tab_dnr_rules')
      .pop();
    assert.ok(dnrUpdateReq);
    assert.equal(dnrUpdateReq.params.tabId, 11);
    const cookieSetRule = dnrUpdateReq.params.rules.find(
      r => r.action?.requestHeaders?.[0]?.operation === 'set'
    );
    assert.ok(cookieSetRule);
    assert.equal(cookieSetRule.action.requestHeaders[0].value, 'session=acc1_live_token');

    // Simulate a compromised script inside tab 11 (acc-1) trying to spoof container: 'acc-2'
    vault.ensureContainer('acc-2', { color: 'orange' });
    extWs.send(
      JSON.stringify({
        type: 'ext_cdp_event',
        tabId: 11,
        method: 'Runtime.bindingCalled',
        params: {
          name: '__chrometether_vault_sync',
          payload: JSON.stringify({
            container: 'acc-2',
            type: 'storageSet',
            session: false,
            origin: 'https://portal.example.com',
            key: 'hijack',
            value: 'spoofed'
          })
        }
      })
    );
    await new Promise(r => setTimeout(r, 50));

    // Must be written to acc-1 (tab 11's true container), NEVER to acc-2!
    assert.deepEqual(vault.getStorageSnapshot('acc-2', 'https://portal.example.com'), {});
    assert.deepEqual(vault.getStorageSnapshot('acc-1', 'https://portal.example.com'), {
      hijack: 'spoofed'
    });

    // Attach to page-11 (acc-1) and verify CDP Network.getCookies / Network.setCookie / Storage.getCookies
    // are isolated per container vault rather than leaking to Chrome's default CookieJar
    const attachAcc1 = await rpc.send('Target.attachToTarget', {
      targetId: 'page-11',
      flatten: true
    });
    const acc1Session = attachAcc1.sessionId;
    const getCookiesRes = await rpc.send(
      'Network.getCookies',
      { urls: ['https://portal.example.com/dashboard'] },
      acc1Session
    );
    assert.equal(getCookiesRes.cookies.length, 1);
    assert.equal(getCookiesRes.cookies[0].name, 'session');
    assert.equal(getCookiesRes.cookies[0].value, 'acc1_live_token');

    // Verify Storage.getCookies on acc-2's browserContextId returns empty (no bleed from acc-1)
    const acc2CookiesRes = await rpc.send('Storage.getCookies', {
      browserContextId: 'tether-ctx-acc-2'
    });
    assert.deepEqual(acc2CookiesRes.cookies, []);

    mcpWs.close();
    extWs.close();
  } finally {
    await hub.stop();
  }
});

test('Phase 0 Direct-CDP Multiplexer shares 1 upstream connection across multiple MCP clients', async () => {
  // Start a mock Chrome DevToolsActivePort WebSocket server
  let upstreamConnectionsCount = 0;
  const mockChromeServer = http.createServer();
  mockChromeServer.on('upgrade', (req, socket, head) => {
    upstreamConnectionsCount += 1;
    const ws = upgradeToWebSocket(req, socket, head);
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw));
      if (msg.method === 'Target.setDiscoverTargets') {
        ws.send(
          JSON.stringify({
            method: 'Target.targetCreated',
            params: {
              targetInfo: {
                targetId: 'REAL_TAB_1',
                type: 'page',
                title: 'Shared Daily Tab',
                url: 'https://example.com/'
              }
            }
          })
        );
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      } else if (msg.method === 'Target.attachToTarget') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { sessionId: `real-sess-${msg.params.targetId}` }
          })
        );
      } else {
        ws.send(
          JSON.stringify({
            id: msg.id,
            sessionId: msg.sessionId,
            result: {}
          })
        );
      }
    });
  });

  await new Promise(resolve => mockChromeServer.listen(0, '127.0.0.1', resolve));
  const chromePort = mockChromeServer.address().port;

  const vault = new ContainerVault({ filePath: null, autoSave: false });
  const hub = new CdpHubServer({
    port: 0,
    token: 'phase0-token-12345678',
    requireAuth: true,
    vault,
    upstreamWsUrl: `ws://127.0.0.1:${chromePort}/devtools/browser/mock-uuid`,
    autoConnectDirectCdp: true
  });
  const addr = await hub.start();

  try {
    // Connect TWO concurrent MCP clients
    const client1Ws = await connectWebSocket(addr.wsEndpoint, {
      headers: { Authorization: 'Bearer phase0-token-12345678' }
    });
    const client2Ws = await connectWebSocket(addr.wsEndpoint, {
      headers: { Authorization: 'Bearer phase0-token-12345678' }
    });
    const rpc1 = createRpcClient(client1Ws);
    const rpc2 = createRpcClient(client2Ws);

    await rpc1.send('Target.setDiscoverTargets', { discover: true });
    await rpc2.send('Target.setDiscoverTargets', { discover: true });

    // Both clients discovered REAL_TAB_1, while Chrome only received 1 connection!
    assert.equal(upstreamConnectionsCount, 1);
    assert.ok(
      rpc1.events.some(
        e => e.method === 'Target.targetCreated' && e.params?.targetInfo?.targetId === 'REAL_TAB_1'
      )
    );
    assert.ok(
      rpc2.events.some(
        e => e.method === 'Target.targetCreated' && e.params?.targetInfo?.targetId === 'REAL_TAB_1'
      )
    );

    client1Ws.close();
    client2Ws.close();
  } finally {
    await hub.stop();
    await new Promise(resolve => mockChromeServer.close(resolve));
  }
});

test('Real bundled puppeteer-core@25.10.0 connects to CdpHubServer and completes TargetManager init + multi-session evaluate (Fable S3)', async () => {
  const { puppeteer } = await import(
    '../node_modules/chrome-devtools-mcp/build/src/third_party/index.js'
  );
  const vault = new ContainerVault({ filePath: null, autoSave: false });
  vault.ensureContainer('acc-1', { color: 'blue' });

  const hub = new CdpHubServer({
    port: 0,
    token: 'pptr-conformance-token-999',
    requireAuth: true,
    emulateStandby: true,
    vault
  });
  const addr = await hub.start();

  try {
    const browser = await puppeteer.connect({
      browserWSEndpoint: addr.wsEndpoint,
      headers: {
        Authorization: 'Bearer pptr-conformance-token-999'
      },
      defaultViewport: null
    });

    const contexts = browser.browserContexts();
    // Default context + persistent acc-1 context
    assert.ok(contexts.length >= 2);

    const pages = await browser.pages();
    assert.ok(pages.length >= 1);

    // Reserve `acc-2` and create a new isolated BrowserContext + Page via Puppeteer
    hub.reserveNextContext('acc-2');
    const acc2Context = await browser.createBrowserContext();
    const acc2Page = await acc2Context.newPage();
    assert.ok(acc2Page);

    // Open a secondary CDP session on the same page (as McpPage.#initDevToolsUniverseNoThrow does)
    const secondarySession = await acc2Page.createCDPSession();
    await secondarySession.send('Runtime.enable');

    const evalRes = await acc2Page.evaluate(() => 'ok');
    assert.equal(evalRes, 'ok');

    await acc2Page.close();
    await browser.disconnect();
  } finally {
    await hub.stop();
  }
});

test('tether-containers MCP tool handlers create, list, open, and clear containers end-to-end', async () => {
  const { handleContainerToolCall } = await import('../src/containers-server/index.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-mcp-containers-'));
  const prevFile = process.env.CHROMETETHER_CONTAINERS_FILE;
  const prevPort = process.env.CHROMETETHER_HUB_PORT;
  const prevToken = process.env.CHROMETETHER_HUB_TOKEN;

  const vaultFile = path.join(tmpDir, 'containers.json');
  process.env.CHROMETETHER_CONTAINERS_FILE = vaultFile;
  process.env.CHROMETETHER_HUB_TOKEN = 'mcp-containers-token-12345';

  const vault = new ContainerVault({ filePath: vaultFile });
  const hub = new CdpHubServer({
    port: 0,
    token: 'mcp-containers-token-12345',
    requireAuth: true,
    emulateStandby: true,
    vault
  });
  const addr = await hub.start();
  process.env.CHROMETETHER_HUB_PORT = String(addr.port);

  try {
    const created = await handleContainerToolCall('create_container', {
      name: 'acc-1',
      color: 'blue'
    });
    assert.equal(created.ok, true);
    assert.equal(created.container.name, 'acc-1');
    assert.equal(created.container.mcpIsolatedContextName, 'isolated-context-1');

    const opened = await handleContainerToolCall('open_container_page', {
      container: 'acc-1',
      url: 'https://dashboard.example.com/home',
      background: true
    });
    assert.equal(opened.ok, true);
    assert.equal(opened.container, 'acc-1');
    assert.equal(opened.tab.url, 'https://dashboard.example.com/home');

    const listed = await handleContainerToolCall('list_containers', {});
    assert.equal(listed.ok, true);
    assert.equal(listed.containers.length, 1);
    assert.equal(listed.containers[0].tabs.length, 1);

    const cleared = await handleContainerToolCall('clear_container', { name: 'acc-1' });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.cleared, true);

    const deleted = await handleContainerToolCall('delete_container', { name: 'acc-1' });
    assert.equal(deleted.ok, true);
    assert.equal(deleted.deleted, true);

    const listedAfterDelete = await handleContainerToolCall('list_containers', {});
    assert.equal(listedAfterDelete.containers.length, 0);
  } finally {
    await hub.stop();
    if (prevFile === undefined) delete process.env.CHROMETETHER_CONTAINERS_FILE;
    else process.env.CHROMETETHER_CONTAINERS_FILE = prevFile;
    if (prevPort === undefined) delete process.env.CHROMETETHER_HUB_PORT;
    else process.env.CHROMETETHER_HUB_PORT = prevPort;
    if (prevToken === undefined) delete process.env.CHROMETETHER_HUB_TOKEN;
    else process.env.CHROMETETHER_HUB_TOKEN = prevToken;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CdpHubServer ignores late ext_tab_updated for closed tabs so zombie targets never resurrect', async () => {
  const vault = new ContainerVault({ filePath: null, autoSave: false });
  const hub = new CdpHubServer({
    port: 0,
    token: 'zombie-test-token',
    requireAuth: false,
    vault
  });
  await hub.start();
  try {
    hub._handleExtensionMessage({
      type: 'ext_tab_updated',
      tab: {
        tabId: 777,
        windowId: 1,
        url: 'https://www.expedia.com/',
        title: 'Expedia',
        containerName: 'acc-1'
      }
    });
    assert.equal(hub.tabs.has('777'), true);

    hub._handleExtensionMessage({
      type: 'ext_tab_removed',
      tabId: 777
    });
    assert.equal(hub.tabs.has('777'), false);

    // Simulate late async chrome.tabs.onUpdated({ groupId: -1 }) arriving after ext_tab_removed
    hub._handleExtensionMessage({
      type: 'ext_tab_updated',
      tab: {
        tabId: 777,
        windowId: 1,
        url: 'https://www.expedia.com/',
        title: 'Expedia',
        containerName: null
      }
    });
    assert.equal(hub.tabs.has('777'), false);
  } finally {
    await hub.stop();
  }
});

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
