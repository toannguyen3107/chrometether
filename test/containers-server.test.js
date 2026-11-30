import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ContainerVault } from '../src/cdp-hub/container-vault.js';
import {
  VAULT_FALLBACK_WARNING,
  VAULT_READ_FALLBACK_WARNING,
  handleContainerToolCall
} from '../src/containers-server/index.js';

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
    assert.equal(listed.warning, VAULT_READ_FALLBACK_WARNING, 'a read must not claim a change was applied');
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
