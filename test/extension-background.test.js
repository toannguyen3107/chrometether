import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakeChrome } from './helpers/fake-chrome.js';

// All tests in this file share one imported extension/background.js (module state persists), so each
// scenario uses its own tab ids. Restored state: container tab 5 in acc-1 (group 11) and container
// tab 7 in acc-2 (group 22, the active tab). Each container holds one cookie, so the DNR rules show
// which container a tab was put in: acc-1 sends "sid=one", acc-2 sends "sid=two".

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

const cookie = value => ({
  name: 'sid',
  value,
  domain: 'example.com',
  hostOnly: true,
  path: '/',
  secure: false,
  httpOnly: false,
  sameSite: 'Lax',
  expires: null,
  createdAt: 1
});

let envPromise = null;
function getEnv() {
  envPromise ??= (async () => {
    const tabsById = new Map([
      [5, { id: 5, windowId: 1, url: 'https://example.com/', groupId: 11, active: false }],
      [7, { id: 7, windowId: 1, url: 'https://example.com/', groupId: 22, active: true }]
    ]);
    const groups = [
      { id: 11, windowId: 1, title: 'acc-1', color: 'blue' },
      { id: 22, windowId: 1, title: 'acc-2', color: 'orange' }
    ];
    let nextGroupId = 900;
    let nextScriptId = 1;
    const { chrome, calls, listeners } = createFakeChrome({
      syncResponses: { 'chrome.runtime.getURL': p => `chrome-extension://test/${p}` },
      responses: {
        'chrome.storage.local.get': {
          containersVault: [
            { name: 'acc-1', color: 'blue', cookies: [cookie('one')], localStorage: {} },
            { name: 'acc-2', color: 'orange', cookies: [cookie('two')], localStorage: {} }
          ]
        },
        'chrome.storage.session.get': {
          tabContainers: {
            5: { containerName: 'acc-1', color: 'blue', groupId: 11 },
            7: { containerName: 'acc-2', color: 'orange', groupId: 22 }
          }
        },
        'chrome.tabs.query': () => Array.from(tabsById.values()),
        'chrome.tabs.get': id => tabsById.get(id) || { id, windowId: 1, url: 'about:blank', groupId: -1 },
        'chrome.tabGroups.query': (q = {}) =>
          groups.filter(
            g => (q.title === undefined || g.title === q.title) && (q.windowId === undefined || g.windowId === q.windowId)
          ),
        'chrome.tabs.group': ({ groupId, tabIds = [], createProperties } = {}) => {
          const gid = groupId ?? nextGroupId++;
          if (groupId === undefined) groups.push({ id: gid, windowId: createProperties?.windowId ?? 1, title: '', color: 'grey' });
          for (const id of tabIds) {
            const tab = tabsById.get(id);
            if (tab) tab.groupId = gid;
          }
          return gid;
        },
        'chrome.declarativeNetRequest.getSessionRules': [],
        'chrome.debugger.sendCommand': (_target, method) =>
          method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: `script-${nextScriptId++}` } : {},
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
    const onNavTarget = listeners.get('chrome.webNavigation.onCreatedNavigationTarget')?.[0];
    const onMessage = listeners.get('chrome.runtime.onMessage')?.[0];
    assert.equal(typeof onCreated, 'function', 'background.js registers tabs.onCreated');
    assert.equal(typeof onNavTarget, 'function', 'background.js registers webNavigation.onCreatedNavigationTarget');
    assert.equal(typeof onMessage, 'function', 'background.js registers runtime.onMessage');

    // restoreSessionState() re-applies DNR rules for the restored container tabs 5 and 7
    const hasRulesFor = tabId =>
      calls.some(
        c =>
          c.key === 'chrome.declarativeNetRequest.updateSessionRules' &&
          (c.args[0]?.addRules || []).some(r => JSON.stringify(r.condition?.tabIds) === `[${tabId}]`)
      );
    await waitFor(() => hasRulesFor(5) && hasRulesFor(7));
    return { calls, tabsById, onCreated, onNavTarget, onMessage };
  })();
  return envPromise;
}

// DNR rules added for one tab, in call order (each entry is the rule list of one update).
function dnrUpdatesFor(calls, tabId) {
  return calls
    .filter(c => c.key === 'chrome.declarativeNetRequest.updateSessionRules')
    .map(c => (c.args[0]?.addRules || []).filter(r => JSON.stringify(r.condition?.tabIds) === `[${tabId}]`))
    .filter(rules => rules.length > 0);
}

function cookieHeaders(rules) {
  return rules.flatMap(r =>
    (r.action?.requestHeaders || []).filter(h => h.operation === 'set').map(h => h.value)
  );
}

function newTab(tabsById, tab) {
  const full = { windowId: 1, groupId: -1, url: '', active: true, ...tab };
  tabsById.set(full.id, full);
  return full;
}

test('a child tab of a container tab gets DNR rules before the debugger, even while another container tab is being created', async () => {
  const { calls, tabsById, onCreated, onNavTarget, onMessage } = await getEnv();

  // Start creating another container tab from the popup; chrome.tabs.create never resolves
  onMessage(
    { type: 'popup_action', payload: { action: 'open_container_tab', containerName: 'acc-3', color: 'green' } },
    {},
    () => {}
  );
  await waitFor(() => calls.some(c => c.key === 'chrome.tabs.create'));

  const start = calls.length;
  const tab = newTab(tabsById, { id: 6, pendingUrl: 'https://example.com/next', openerTabId: 5 });
  await onCreated({ ...tab, url: '' });
  await onNavTarget({ tabId: 6, sourceTabId: 5, sourceFrameId: 0, url: 'https://example.com/next' });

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
  assert.deepEqual(cookieHeaders(dnrUpdatesFor(after, 6).flat()), ['sid=one']);
});

test('a tab opened by a background container tab joins its source container, not the active tab container', async () => {
  const { calls, tabsById, onCreated, onNavTarget } = await getEnv();
  const start = calls.length;

  // Chrome 158: openerTabId is the ACTIVE tab (7, acc-2); the group is the source tab's group (11, acc-1).
  const tab = newTab(tabsById, { id: 8, groupId: 11, pendingUrl: 'https://example.com/child', openerTabId: 7 });
  await onCreated({ ...tab, url: '' });
  await onNavTarget({ tabId: 8, sourceTabId: 5, sourceFrameId: 0, url: 'https://example.com/child' });

  const updates = dnrUpdatesFor(calls.slice(start), 8);
  assert.ok(updates.length > 0, 'the child tab gets container DNR rules');
  assert.deepEqual([...new Set(cookieHeaders(updates.flat()))], ['sid=one'], 'only the source container cookie is ever sent');
  assert.ok(
    calls.slice(start).some(c => c.key === 'chrome.debugger.attach' && c.args[0]?.tabId === 8),
    'the child tab gets the debugger and init script'
  );
});

test('a popup window opened by a background container tab joins its source container', async () => {
  const { calls, tabsById, onCreated, onNavTarget } = await getEnv();
  const start = calls.length;

  // A popup window (OAuth sign-in, for example) has no tab group, so only webNavigation names its source.
  const tab = newTab(tabsById, { id: 9, windowId: 2, pendingUrl: 'https://example.com/login', openerTabId: 5 });
  await onCreated({ ...tab, url: '' });
  await onNavTarget({ tabId: 9, sourceTabId: 5, sourceFrameId: 0, url: 'https://example.com/login' });
  const updates = dnrUpdatesFor(calls.slice(start), 9);
  assert.ok(updates.length > 0, 'the popup tab gets container DNR rules');
  assert.deepEqual([...new Set(cookieHeaders(updates.flat()))], ['sid=one']);
  assert.ok(
    calls.slice(start).some(c => c.key === 'chrome.tabs.reload' && c.args[0] === 9),
    'the popup tab is reloaded with the container cookies'
  );
});

test('a tab that no page opened stays in the default jar while a container tab is active', async () => {
  const { calls, tabsById, onCreated } = await getEnv();
  const start = calls.length;

  // New tab button, Ctrl+T or Target.createTarget: openerTabId is the active container tab, no group,
  // and no webNavigation source.
  const tab = newTab(tabsById, { id: 10, pendingUrl: 'about:blank', openerTabId: 7 });
  await onCreated({ ...tab, url: '' });
  await new Promise(r => setTimeout(r, 50));

  const after = calls.slice(start);
  assert.equal(dnrUpdatesFor(after, 10).length, 0, 'no container DNR rules');
  assert.ok(!after.some(c => c.key === 'chrome.debugger.attach' && c.args[0]?.tabId === 10), 'no debugger');
  assert.ok(!after.some(c => c.key === 'chrome.tabs.group' && c.args[0]?.tabIds?.includes(10)), 'not grouped');
});

test('the real source tab wins over the tab group Chrome created the tab in', async () => {
  const { calls, tabsById, onCreated, onNavTarget } = await getEnv();
  const start = calls.length;

  // The group says acc-2, the real source is tab 5 in acc-1.
  const tab = newTab(tabsById, { id: 12, groupId: 22, pendingUrl: 'https://example.com/x', openerTabId: 7 });
  await onCreated({ ...tab, url: '' });
  const midway = calls.length;
  await onNavTarget({ tabId: 12, sourceTabId: 5, sourceFrameId: 0, url: 'https://example.com/x' });

  const updates = dnrUpdatesFor(calls.slice(start), 12);
  assert.deepEqual(cookieHeaders(updates[0]), ['sid=two'], 'first set up from the group');
  assert.deepEqual(cookieHeaders(updates[updates.length - 1]), ['sid=one'], 'then moved to the source container');

  const fix = calls.slice(midway);
  const removeIdx = fix.findIndex(
    c => c.key === 'chrome.debugger.sendCommand' && c.args[0]?.tabId === 12 && c.args[1] === 'Page.removeScriptToEvaluateOnNewDocument'
  );
  const addIdx = fix.findIndex(
    c => c.key === 'chrome.debugger.sendCommand' && c.args[0]?.tabId === 12 && c.args[1] === 'Page.addScriptToEvaluateOnNewDocument'
  );
  assert.ok(removeIdx !== -1 && addIdx > removeIdx, 'the acc-2 init script is replaced by the acc-1 one');
  const groupCalls = fix.filter(c => c.key === 'chrome.tabs.group' && c.args[0]?.tabIds?.includes(12));
  assert.equal(groupCalls.at(-1)?.args[0]?.groupId, 11, 'the tab is moved to the acc-1 group');
  assert.ok(fix.some(c => c.key === 'chrome.tabs.reload' && c.args[0] === 12), 'the tab is reloaded');
});

test('containers keep their color when their tabs are restored, set up and moved', async () => {
  const { calls } = await getEnv();
  // Runs after the scenarios above: tab 12 was set up in acc-2 (orange) and then moved out of it.
  const saved = calls
    .filter(c => c.key === 'chrome.storage.local.set' && Array.isArray(c.args[0]?.containersVault))
    .map(c => c.args[0].containersVault.find(v => v.name === 'acc-2')?.color);
  assert.ok(saved.length > 0, 'the vault was saved');
  assert.deepEqual([...new Set(saved)], ['orange']);
});

test('a source reported before tabs.onCreated is used and the tab is set up once', async () => {
  const { calls, tabsById, onCreated, onNavTarget } = await getEnv();
  const start = calls.length;

  const tab = newTab(tabsById, { id: 13, pendingUrl: 'https://example.com/early', openerTabId: 7 });
  await onNavTarget({ tabId: 13, sourceTabId: 5, sourceFrameId: 0, url: 'https://example.com/early' });
  await onCreated({ ...tab, url: '' });

  const after = calls.slice(start);
  assert.deepEqual([...new Set(cookieHeaders(dnrUpdatesFor(after, 13).flat()))], ['sid=one']);
  assert.equal(after.filter(c => c.key === 'chrome.debugger.attach' && c.args[0]?.tabId === 13).length, 1);
});
