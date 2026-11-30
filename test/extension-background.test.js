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
