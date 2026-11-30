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
