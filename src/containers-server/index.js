#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CONTAINER_COLORS, ContainerVault } from '../cdp-hub/container-vault.js';
import { checkHubHealth, ensureHubDaemon, hubHttpRequest } from '../cdp-hub/launcher.js';
import { isMainModule } from '../util/is-main.js';

export const CONTAINER_TOOL_DEFINITIONS = [
  {
    name: 'list_containers',
    description:
      'List all Firefox-style Multi-Account Container profiles in deterministic order, including their mapped chrome-devtools isolatedContext ID (isolated-context-N), color badge, cookie count, and active tabs.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'create_container',
    description:
      'Create or ensure a named persistent Multi-Account Container (e.g., "acc-1", "acc-2") and reserve it in the ChromeTether Hub so the next new_page(isolatedContext) call binds to this container.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Container name (e.g., "acc-1", "acc-2", "work", "personal")'
        },
        color: {
          type: 'string',
          enum: CONTAINER_COLORS,
          description: 'Optional Chrome Tab Group color badge'
        }
      },
      required: ['name']
    }
  },
  {
    name: 'open_container_page',
    description:
      'Open a new isolated Container Tab in the SAME Chrome window with visual Tab Group badge, isolated Cookie jar (DNR tabIds) and isolated localStorage/sessionStorage, then navigate to url.',
    inputSchema: {
      type: 'object',
      properties: {
        container: {
          type: 'string',
          description: 'Container name (e.g., "acc-1", "acc-2")'
        },
        url: {
          type: 'string',
          description: 'Target URL to open inside the container tab'
        },
        color: {
          type: 'string',
          enum: CONTAINER_COLORS,
          description: 'Optional Chrome Tab Group color'
        },
        background: {
          type: 'boolean',
          description: 'Whether to open the tab in the background without stealing focus'
        }
      },
      required: ['container', 'url']
    }
  },
  {
    name: 'clear_container',
    description:
      'Clear all stored cookies, localStorage, sessionStorage, and active DNR session rules for a named container.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Container name to clear'
        }
      },
      required: ['name']
    }
  },
  {
    name: 'delete_container',
    description:
      'Delete a named container from the vault, close its Chrome Tab Group / container tabs, and sync deletion between the Extension and CDP Hub.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Container name to delete'
        },
        closeTabs: {
          type: 'boolean',
          description: 'Whether to close active tabs belonging to this container (default: true)'
        }
      },
      required: ['name']
    }
  }
];

export const VAULT_FALLBACK_WARNING =
  'ChromeTether hub is not reachable, so this change was applied to the local vault file directly; the hub loads it the next time it starts.';
export const VAULT_READ_FALLBACK_WARNING =
  'ChromeTether hub is not reachable, so this list was read from the local vault file.';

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

async function hubOrVaultFile(d, hubCall, vaultCall, warning = VAULT_FALLBACK_WARNING) {
  try {
    return await hubCall();
  } catch (err) {
    if (!(err instanceof HubUnreachableError)) throw err;
    // Last check right before touching the file: a running hub would overwrite it on its next save.
    if (await d.checkHubHealth()) {
      throw new Error(`ChromeTether hub became reachable during the request; retry. (${err.message})`);
    }
    return { ...vaultCall(d.createVault()), source: 'vault-file', warning };
  }
}

export async function handleContainerToolCall(name, args = {}, deps = {}) {
  const d = resolveDeps(deps);
  switch (name) {
    case 'list_containers':
      return hubOrVaultFile(
        d,
        () => requestHub(d, '/containers', { method: 'GET' }),
        vault => ({ ok: true, containers: vault.listContainers(), pendingReservations: [] }),
        VAULT_READ_FALLBACK_WARNING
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

export function createContainersMcpServer() {
  const server = new Server(
    { name: 'tether-containers', version: '2.0.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: CONTAINER_TOOL_DEFINITIONS
  }));

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const { name, arguments: args = {} } = request.params;
    try {
      const result = await handleContainerToolCall(name, args);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error.message || String(error) }]
      };
    }
  });

  return server;
}

export async function startContainersMcpServer() {
  const server = createContainersMcpServer();
  await server.connect(new StdioServerTransport());
  return server;
}

if (isMainModule(import.meta.url)) {
  startContainersMcpServer().catch(error => {
    console.error('Failed to start tether-containers:', error);
    process.exitCode = 1;
  });
}
