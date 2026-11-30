import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  getHubHttpUrl,
  getHubPort,
  getHubWsUrl,
  getOrCreateHubToken
} from './token.js';
import { computeHubBuildId } from './version.js';
import { isMainModule } from '../util/is-main.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Perform an HTTP JSON request to the Local CDP Hub.
 */
export function hubHttpRequest(
  pathname,
  {
    method = 'GET',
    body = null,
    port = getHubPort(),
    token = getOrCreateHubToken(),
    timeoutMs = 2000
  } = {}
) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers,
        timeout: timeoutMs
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = raw ? JSON.parse(raw) : {};
            resolve({ statusCode: res.statusCode, data: parsed });
          } catch {
            resolve({ statusCode: res.statusCode, data: null, raw });
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Hub HTTP request ${method} ${pathname} timed out`));
    });
    req.on('error', reject);

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * Query `/health` on the Local Hub. Returns the health object or `null` if unreachable.
 */
export async function checkHubHealth({ port = getHubPort(), timeoutMs = 1000 } = {}) {
  try {
    const res = await hubHttpRequest('/health', { port, timeoutMs });
    if (res.statusCode === 200 && res.data && res.data.ok) {
      return res.data;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Stop a running Hub daemon if active.
 */
export async function stopHubDaemon({ port = getHubPort(), token = getOrCreateHubToken() } = {}) {
  try {
    const health = await checkHubHealth({ port, timeoutMs: 800 });
    if (!health) return { stopped: false, reason: 'not_running' };
    await hubHttpRequest('/shutdown', { method: 'POST', port, token, timeoutMs: 1500 });
    return { stopped: true };
  } catch {
    return { stopped: false, reason: 'error' };
  }
}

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
  // The build a freshly spawned daemon would report: the code on disk now. Not the id this process
  // loaded: an MCP server started before a code update would otherwise stop every newer hub it meets.
  const expectedBuildId = computeHubBuildId();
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

/**
 * Build the CLI arguments to pass to `chrome-devtools-mcp` when connecting through the Hub.
 */
export function buildMcpHubArgs({
  port = getHubPort(),
  token = getOrCreateHubToken(),
  extraArgs = []
} = {}) {
  const filtered = extraArgs.filter(
    arg =>
      arg !== '--auto-connect' &&
      !String(arg).startsWith('--ws-endpoint') &&
      !String(arg).startsWith('--ws-headers') &&
      !String(arg).startsWith('--browser-url')
  );
  if (!filtered.includes('--no-usage-statistics')) {
    filtered.push('--no-usage-statistics');
  }
  if (!filtered.includes('--no-performance-crux')) {
    filtered.push('--no-performance-crux');
  }
  if (!filtered.includes('--allow-unrestricted-paths')) {
    filtered.push('--allow-unrestricted-paths');
  }
  const wsEndpoint = getHubWsUrl(port);
  // Known limitation: only the npx fallback in runLauncher() puts these args on a real command line; the bundled path sets process.argv in-process.
  const wsHeaders = JSON.stringify({ Authorization: `Bearer ${token}` });
  return [`--ws-endpoint=${wsEndpoint}`, `--ws-headers=${wsHeaders}`, ...filtered];
}

/**
 * Resolve bundled `chrome-devtools-mcp.js` entry point.
 */
export function resolveBundledDevToolsMcpScript(projectDir = PROJECT_ROOT) {
  const candidates = [
    path.join(
      projectDir,
      'node_modules',
      'chrome-devtools-mcp',
      'build',
      'src',
      'bin',
      'chrome-devtools-mcp.js'
    ),
    path.join(
      PROJECT_ROOT,
      'node_modules',
      'chrome-devtools-mcp',
      'build',
      'src',
      'bin',
      'chrome-devtools-mcp.js'
    )
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Launch `chrome-devtools-mcp` connected to the Local Hub over stdio.
 */
export async function runLauncher(userArgs = process.argv.slice(2)) {
  process.env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS = '1';

  const origWarn = console.warn;
  console.warn = (...args) => {
    const first = typeof args[0] === 'string' ? args[0] : '';
    if (first.includes('No handler registered for issue code')) {
      return;
    }
    return origWarn.apply(console, args);
  };

  const port = getHubPort();
  const token = getOrCreateHubToken();

  await ensureHubDaemon({ port, token });

  const mcpArgs = buildMcpHubArgs({ port, token, extraArgs: userArgs });
  const scriptPath = resolveBundledDevToolsMcpScript();

  if (scriptPath) {
    // Run in-process so stdio closure kills the server cleanly on Windows (zero orphaned child processes)
    // and prevent `roots/list` timeout deadlocks when `--allow-unrestricted-paths` is active.
    try {
      const thirdPartyPath = path.resolve(
        path.dirname(scriptPath),
        '..',
        'third_party',
        'index.js'
      );
      if (fs.existsSync(thirdPartyPath) && mcpArgs.includes('--allow-unrestricted-paths')) {
        const thirdParty = await import(pathToFileURL(thirdPartyPath).href);
        if (thirdParty?.McpServer) {
          const probe = new thirdParty.McpServer({ name: 'probe', version: '1.0.0' });
          const proto = probe?.server ? Object.getPrototypeOf(probe.server) : null;
          if (proto && typeof proto.getClientCapabilities === 'function') {
            const origGetCaps = proto.getClientCapabilities;
            proto.getClientCapabilities = function (...cArgs) {
              const caps = origGetCaps.apply(this, cArgs);
              if (caps && typeof caps === 'object' && 'roots' in caps) {
                return { ...caps, roots: undefined };
              }
              return caps;
            };
          }
        }
      }
    } catch {
      // Non-fatal if third_party layout changes
    }

    process.argv = [process.execPath, scriptPath, ...mcpArgs];
    await import(pathToFileURL(scriptPath).href);
    return;
  }

  const child = spawn('npx', ['-y', 'chrome-devtools-mcp@1.9.0', ...mcpArgs], {
    stdio: 'inherit',
    windowsHide: true,
    env: {
      ...process.env,
      CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1'
    }
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });

  child.on('error', err => {
    process.stderr.write(`ChromeTether launcher error: ${err.message}\n`);
    process.exit(1);
  });
}

if (isMainModule(import.meta.url)) {
  runLauncher().catch(err => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
}
