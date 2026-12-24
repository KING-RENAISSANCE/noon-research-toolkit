// Dedicated isolated Chrome lifecycle manager (default port 9333) and CDP resolver.
// Never touches the user's default Chrome profile, never reads Cookies/Login Data,
// never passes --no-proxy-server, and only connects to loopback CDP endpoints.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { assertLoopbackWsUrl, resolveCdpWsUrl } from '../cdp-client.mjs';
import { ERROR_CODES, NoonToolError } from './errors.mjs';

export const DEFAULT_ISOLATED_PORT = 9333;

export function getNoonHome(override) {
  return override || process.env.NOON_HOME || path.join(os.homedir(), '.noon-cli');
}

export function getChromeProfileDir(noonHome) {
  return path.join(getNoonHome(noonHome), 'chrome-profile');
}

function browserStateFile(noonHome) {
  return path.join(getNoonHome(noonHome), 'browser.json');
}

function existingFile(candidate) {
  if (!candidate) return null;
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  } catch {
    // ignore probing errors
  }
  return null;
}

function findOnPath(binaryNames) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const name of binaryNames) {
      for (const ext of exts) {
        const candidate = path.join(dir, process.platform === 'win32' && !name.toLowerCase().endsWith(ext.toLowerCase()) ? `${name}${ext}` : name);
        const found = existingFile(candidate);
        if (found) return found;
      }
    }
  }
  return null;
}

export function findChromeExecutable(override) {
  const explicit = override || process.env.NOON_CHROME_PATH;
  if (explicit) {
    return existingFile(explicit);
  }

  if (process.platform === 'win32') {
    const roots = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.PROGRAMW6432,
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    const suffixPaths = [
      ['Google', 'Chrome', 'Application', 'chrome.exe'],
      ['Google', 'Chrome Beta', 'Application', 'chrome.exe'],
      ['Chromium', 'Application', 'chrome.exe'],
      ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ];
    for (const root of roots) {
      for (const suffix of suffixPaths) {
        const found = existingFile(path.join(root, ...suffix));
        if (found) return found;
      }
    }
    return findOnPath(['chrome', 'chromium', 'msedge']);
  }

  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
    ];
    for (const candidate of candidates) {
      const found = existingFile(candidate);
      if (found) return found;
    }
    return findOnPath(['google-chrome', 'chromium']);
  }

  const linuxCandidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
  for (const candidate of linuxCandidates) {
    const found = existingFile(candidate);
    if (found) return found;
  }
  return findOnPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']);
}

export function buildChromeLaunchArgs({ profileDir, port, startUrl, proxyServer } = {}) {
  if (!profileDir) {
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'profileDir is required to build Chrome launch args.');
  }
  const numericPort = Number(port ?? DEFAULT_ISOLATED_PORT);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, `Invalid Chrome debugging port: ${port}`);
  }
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${numericPort}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
  ];
  if (proxyServer) {
    args.push(`--proxy-server=${proxyServer}`);
  }
  if (startUrl) {
    args.push(String(startUrl));
  }
  // Defense in depth: this product must never bypass the system/compliant proxy.
  if (args.some((arg) => /^--no-proxy-server$/i.test(arg))) {
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Refusing to build Chrome args with --no-proxy-server.');
  }
  return args;
}

export function queryLoopbackDebuggerVersion(port, timeoutMs = 2000) {
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = http.get(
        {
          hostname: '127.0.0.1',
          port: numericPort,
          path: '/json/version',
          timeout: timeoutMs,
          agent: false,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            try {
              const parsed = JSON.parse(body);
              if (!parsed.webSocketDebuggerUrl) {
                finish(null);
                return;
              }
              assertLoopbackWsUrl(parsed.webSocketDebuggerUrl);
              finish({
                wsUrl: parsed.webSocketDebuggerUrl,
                browser: parsed.Browser || parsed.browser || null,
                port: numericPort,
              });
            } catch {
              finish(null);
            }
          });
        },
      );
    } catch {
      finish(null);
      return;
    }
    req.on('timeout', () => {
      try {
        req.destroy();
      } catch {
        // ignore
      }
      finish(null);
    });
    req.on('error', () => finish(null));
  });
}

function readBrowserState(noonHome) {
  try {
    const raw = fs.readFileSync(browserStateFile(noonHome), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeBrowserState(noonHome, state) {
  const file = browserStateFile(noonHome);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
}

function removeBrowserState(noonHome) {
  try {
    fs.rmSync(browserStateFile(noonHome), { force: true });
  } catch {
    // ignore
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolvePort(options = {}) {
  const raw = options.port ?? process.env.NOON_CDP_PORT ?? DEFAULT_ISOLATED_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, `Invalid CDP port: ${raw}`);
  }
  return port;
}

export async function startManagedBrowser(options = {}) {
  const noonHome = getNoonHome(options.noonHome);
  const profileDir = getChromeProfileDir(noonHome);
  const port = resolvePort(options);
  const existing = await queryLoopbackDebuggerVersion(port, options.probeTimeoutMs ?? 1500);
  if (existing) {
    const state = readBrowserState(noonHome);
    return {
      status: 'running',
      pid: state && state.port === port ? state.pid ?? null : null,
      port,
      wsUrl: existing.wsUrl,
      browser: existing.browser,
      profileDir,
      alreadyRunning: true,
    };
  }

  const executable = findChromeExecutable(options.chromePath);
  if (!executable) {
    throw new NoonToolError(
      ERROR_CODES.CHROME_NOT_FOUND,
      'Google Chrome executable was not found on this machine.',
      'Install Google Chrome or set NOON_CHROME_PATH (or pass --chrome-path) to its executable.',
    );
  }

  fs.mkdirSync(profileDir, { recursive: true });
  const proxyServer = options.proxyServer || process.env.NOON_PROXY_URL || undefined;
  const args = buildChromeLaunchArgs({
    profileDir,
    port,
    startUrl: options.startUrl,
    proxyServer,
  });

  let child;
  try {
    child = spawn(executable, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
  } catch (err) {
    throw new NoonToolError(
      ERROR_CODES.CHROME_NOT_READY,
      `Failed to launch Chrome: ${err.message}`,
      'Run "noon browser start" after verifying Google Chrome is installed.',
      { executable, args },
    );
  }

  const startedAtUtc = new Date().toISOString();
  const pid = child.pid ?? null;
  writeBrowserState(noonHome, { pid, port, profileDir, startedAtUtc });

  const timeoutMs = options.timeoutMs ?? 15000;
  const deadline = Date.now() + timeoutMs;
  let ready = null;
  while (Date.now() < deadline) {
    ready = await queryLoopbackDebuggerVersion(port, 1000);
    if (ready) break;
    await sleep(250);
  }
  if (!ready) {
    throw new NoonToolError(
      ERROR_CODES.CHROME_NOT_READY,
      `Chrome did not expose loopback CDP on 127.0.0.1:${port} within ${Math.round(timeoutMs / 1000)}s.`,
      'Run "noon browser start" again, or check that port 9333 is free and Chrome can launch.',
      { port, profileDir, pid },
    );
  }
  return {
    status: 'running',
    pid,
    port,
    wsUrl: ready.wsUrl,
    browser: ready.browser,
    profileDir,
    alreadyRunning: false,
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another privilege context.
    return err?.code === 'EPERM';
  }
}

export async function getManagedBrowserStatus(options = {}) {
  const noonHome = getNoonHome(options.noonHome);
  const profileDir = getChromeProfileDir(noonHome);
  const port = resolvePort(options);
  const version = await queryLoopbackDebuggerVersion(port, options.probeTimeoutMs ?? 1500);
  const state = readBrowserState(noonHome);
  let pid = state && state.port === port ? state.pid ?? null : null;
  if (!version && pid && !isPidAlive(pid)) {
    removeBrowserState(noonHome);
    pid = null;
  }
  return {
    running: Boolean(version),
    port,
    wsUrl: version ? version.wsUrl : null,
    browser: version ? version.browser : null,
    profileDir,
    pid,
  };
}

export async function stopManagedBrowser(options = {}) {
  const noonHome = getNoonHome(options.noonHome);
  const state = readBrowserState(noonHome);
  const port = state?.port ? Number(state.port) : resolvePort(options);
  const pid = state?.pid ? Number(state.pid) : null;
  let stopped = false;
  if (pid && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid);
      stopped = true;
    } catch {
      stopped = false;
    }
  }
  removeBrowserState(noonHome);
  return { stopped, pid, port };
}

export async function resolveOrLaunchCdp(options = {}) {
  const wsOption = options.ws || options.cdpWs || process.env.NOON_CDP_WS;
  if (wsOption) {
    try {
      assertLoopbackWsUrl(wsOption);
    } catch (err) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        err.message,
        'Pass a loopback CDP WebSocket URL (ws://127.0.0.1:<port>/devtools/browser/...).',
      );
    }
    let port = null;
    try {
      const parsed = new URL(wsOption);
      port = parsed.port ? Number.parseInt(parsed.port, 10) : null;
    } catch {
      port = null;
    }
    return { wsUrl: wsOption, port, source: 'cdp-ws', autoLaunched: false };
  }

  const explicitPort = options.port ?? process.env.NOON_CDP_PORT;
  if (explicitPort !== undefined && explicitPort !== null && explicitPort !== '') {
    const port = Number(explicitPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, `Invalid --cdp-port value: ${explicitPort}`);
    }
    const version = await queryLoopbackDebuggerVersion(port, options.probeTimeoutMs ?? 1500);
    if (!version) {
      throw new NoonToolError(
        ERROR_CODES.CHROME_NOT_READY,
        `No loopback Chrome CDP endpoint is listening on 127.0.0.1:${port}.`,
        `Start Chrome with remote debugging on port ${port}, or run "noon browser start".`,
        { port },
      );
    }
    return { wsUrl: version.wsUrl, port, source: 'cdp-port', autoLaunched: false };
  }

  if (options.attachDefault) {
    try {
      const resolved = await resolveCdpWsUrl({
        activePortFile: options.activePortFile,
      });
      return {
        wsUrl: resolved.wsUrl,
        port: resolved.port,
        source: 'default-browser',
        autoLaunched: false,
      };
    } catch (err) {
      throw new NoonToolError(
        ERROR_CODES.CHROME_NOT_READY,
        err.message,
        'Enable remote debugging in Chrome (chrome://inspect/#remote-debugging) or use the managed isolated browser via "noon browser start".',
      );
    }
  }

  const managedPort = Number(options.managedPort ?? DEFAULT_ISOLATED_PORT);
  const running = await queryLoopbackDebuggerVersion(managedPort, options.probeTimeoutMs ?? 1500);
  if (running) {
    return {
      wsUrl: running.wsUrl,
      port: managedPort,
      source: 'managed',
      autoLaunched: false,
    };
  }
  if (options.autoLaunch === false) {
    throw new NoonToolError(
      ERROR_CODES.CHROME_NOT_READY,
      `Managed isolated Chrome is not running on 127.0.0.1:${managedPort} and auto-launch is disabled.`,
      'Run "noon browser start" first, or omit --no-auto-launch.',
      { port: managedPort },
    );
  }
  const started = await startManagedBrowser({
    ...options,
    port: managedPort,
  });
  return {
    wsUrl: started.wsUrl,
    port: started.port,
    source: 'managed',
    autoLaunched: !started.alreadyRunning,
  };
}
