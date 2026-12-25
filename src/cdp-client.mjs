// Chrome 159 DevToolsActivePort parser and strict loopback-only CDP WebSocket client.
// Loopback addresses (127.0.0.1 / localhost) are always connected directly and NEVER
// routed through HTTP_PROXY, while any non-loopback CDP URL is rejected.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import WebSocket from 'ws';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

export function parseDevToolsActivePort(rawText) {
  if (typeof rawText !== 'string') {
    throw new Error('DevToolsActivePort content must be a string');
  }
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw new Error('DevToolsActivePort must contain a port line and a browser WebSocket path line');
  }
  const port = Number.parseInt(lines[0], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== lines[0]) {
    throw new Error(`Invalid DevToolsActivePort port: ${lines[0]}`);
  }
  const wsPath = lines[1];
  if (!wsPath.startsWith('/')) {
    throw new Error(`Invalid DevToolsActivePort WebSocket path: ${wsPath}`);
  }
  return {
    port,
    wsPath,
    wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
  };
}

export function assertLoopbackWsUrl(wsUrl) {
  if (typeof wsUrl !== 'string' || !wsUrl.trim()) {
    throw new Error('CDP WebSocket URL must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(wsUrl);
  } catch {
    throw new Error(`Invalid CDP WebSocket URL: ${wsUrl}`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Unsupported CDP WebSocket protocol: ${parsed.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-loopback CDP WebSocket host "${parsed.hostname}". Only 127.0.0.1 or localhost is allowed.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing CDP WebSocket URL containing credentials');
  }
}

function defaultActivePortFile() {
  const localAppData =
    process.env.LOCALAPPDATA ||
    path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort');
}

function loopbackDebuggerUrl(port) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/json/version',
        timeout: 5000,
        // No proxy agent: direct loopback connection only.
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
              reject(new Error('Chrome /json/version did not return webSocketDebuggerUrl'));
              return;
            }
            assertLoopbackWsUrl(parsed.webSocketDebuggerUrl);
            resolve({ wsUrl: parsed.webSocketDebuggerUrl, port });
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Timed out querying loopback Chrome debugger on 127.0.0.1:${port}`));
    });
    req.on('error', (err) => reject(err));
  });
}

export async function resolveCdpWsUrl(options = {}) {
  if (options.ws) {
    assertLoopbackWsUrl(options.ws);
    let port = null;
    try {
      const parsed = new URL(options.ws);
      port = parsed.port ? Number.parseInt(parsed.port, 10) : null;
    } catch {
      port = null;
    }
    return { wsUrl: options.ws, port, source: 'cli-ws' };
  }

  if (options.port !== undefined && options.port !== null) {
    const port = Number(options.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid --port value: ${options.port}`);
    }
    try {
      const resolved = await loopbackDebuggerUrl(port);
      return { wsUrl: resolved.wsUrl, port, source: 'cli-port' };
    } catch (err) {
      throw new Error(
        `Unable to discover Chrome CDP WebSocket on loopback port ${port}: ${err.message}. ` +
          'Ensure Chrome remote debugging is enabled via chrome://inspect/#remote-debugging.',
      );
    }
  }

  const activePortFile = options.activePortFile || defaultActivePortFile();
  if (!fs.existsSync(activePortFile)) {
    throw new Error(
      `Chrome DevToolsActivePort not found at ${activePortFile}. ` +
        'Open chrome://inspect/#remote-debugging in Chrome 159 and toggle remote debugging ON (step 1), ' +
        'then re-run and click Chrome\'s native Allow prompt (step 2).',
    );
  }
  let raw;
  try {
    raw = fs.readFileSync(activePortFile, 'utf8');
  } catch (err) {
    throw new Error(
      `Failed to read ${activePortFile}: ${err.message}. ` +
        'Enable remote debugging via chrome://inspect/#remote-debugging.',
    );
  }
  const parsed = parseDevToolsActivePort(raw);
  assertLoopbackWsUrl(parsed.wsUrl);
  return { wsUrl: parsed.wsUrl, port: parsed.port, source: 'DevToolsActivePort' };
}

export class CdpClient {
  constructor() {
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closeListeners = new Set();
    this.connected = false;
    this.closed = false;
    this.closeEmitted = false;
  }

  connect(wsUrl, options = {}) {
    const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 60000;
    // Enforce loopback BEFORE ever constructing the WebSocket. Do not pass any HTTP proxy agent.
    assertLoopbackWsUrl(wsUrl);
    if (this.ws) {
      throw new Error('CdpClient is already connected');
    }
    this.closed = false;
    this.closeEmitted = false;
    const log = typeof options.logger === 'function' ? options.logger : (...args) => console.error(...args);
    log(
      `[cdp] Connecting to loopback Chrome CDP at ${wsUrl}. ` +
        'If Chrome shows its native "Allow remote debugging" dialog, click Allow within ' +
        `${Math.round(handshakeTimeoutMs / 1000)}s.`,
    );
    return new Promise((resolve, reject) => {
      let settled = false;
      let socket;
      try {
        // ws does NOT use HTTP_PROXY unless an explicit agent is supplied. Passing no agent keeps
        // ws://127.0.0.1 / ws://localhost strictly direct so HTTP_PROXY cannot hijack loopback CDP.
        socket = new WebSocket(wsUrl, {
          handshakeTimeout: handshakeTimeoutMs,
          perMessageDeflate: false,
          followRedirects: false,
        });
      } catch (err) {
        reject(err);
        return;
      }
      this.ws = socket;

      const fail = (err) => {
        if (settled) return;
        settled = true;
        this.connected = false;
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      socket.once('open', () => {
        if (settled) return;
        settled = true;
        this.connected = true;
        resolve();
      });

      socket.once('unexpected-response', (req, res) => {
        const msg = `Chrome CDP WebSocket unexpected HTTP response ${res.statusCode} ${res.statusMessage || ''}`.trim();
        fail(new Error(msg));
        try {
          req.destroy();
        } catch {
          // ignore
        }
      });

      socket.on('error', (err) => {
        if (!settled) {
          const hint =
            /timeout|timed out/i.test(err.message || '')
              ? ' Handshake timed out waiting for Chrome native Allow confirmation.'
              : '';
          fail(new Error(`CDP WebSocket error: ${err.message}.${hint}`));
        } else {
          this.#rejectAllPending(new Error(`CDP WebSocket error: ${err.message}`));
        }
      });

      socket.on('message', (data) => {
        this.#handleMessage(data);
      });

      socket.on('close', (code, reason) => {
        this.connected = false;
        this.closed = true;
        const reasonText = reason ? reason.toString() : '';
        const err = new Error(`CDP WebSocket closed (code ${code}${reasonText ? `: ${reasonText}` : ''})`);
        if (!settled) fail(err);
        this.#rejectAllPending(err);
        if (!this.closeEmitted) {
          this.#emitClose({ code, reason: reasonText });
        }
      });
    });
  }

  #emitClose(info) {
    this.closeEmitted = true;
    for (const handler of Array.from(this.closeListeners)) {
      try {
        handler(info);
      } catch (err) {
        console.error(`[cdp] close handler threw: ${err?.message || err}`);
      }
    }
  }

  #rejectAllPending(err) {
    for (const { reject } of this.pending.values()) {
      reject(err);
    }
    this.pending.clear();
  }

  #handleMessage(data) {
    let text;
    if (typeof data === 'string') {
      text = data;
    } else if (Buffer.isBuffer(data)) {
      text = data.toString('utf8');
    } else if (Array.isArray(data)) {
      text = Buffer.concat(data).toString('utf8');
    } else {
      text = Buffer.from(data).toString('utf8');
    }
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(
          `CDP ${entry.method} failed: ${msg.error.message || 'Unknown CDP error'}` +
            (msg.error.code !== undefined ? ` (code ${msg.error.code})` : ''),
        );
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method) {
      const handlers = this.listeners.get(msg.method);
      if (!handlers) return;
      for (const handler of Array.from(handlers)) {
        try {
          handler(msg.params ?? {}, msg.sessionId);
        } catch (err) {
          console.error(`[cdp] handler for ${msg.method} threw: ${err.message}`);
        }
      }
    }
  }

  send(method, params = {}, sessionId) {
    if (!this.ws || !this.connected || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Cannot send CDP method ${method}: not connected`));
    }
    const id = this.nextId++;
    const payload = { id, method, params: params || {} };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this.ws.send(JSON.stringify(payload), (err) => {
          if (err) {
            const entry = this.pending.get(id);
            if (entry) {
              this.pending.delete(id);
              reject(err);
            }
          }
        });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) {
      this.listeners.set(method, new Set());
    }
    this.listeners.get(method).add(handler);
    return () => {
      const set = this.listeners.get(method);
      if (!set) return;
      set.delete(handler);
      if (set.size === 0) this.listeners.delete(method);
    };
  }

  onClose(handler) {
    this.closeListeners.add(handler);
    return () => this.closeListeners.delete(handler);
  }

  isConnected() {
    return Boolean(
      this.connected &&
        !this.closed &&
        (!this.ws || this.ws.readyState === WebSocket.OPEN),
    );
  }

  async getTargets() {
    const result = await this.send('Target.getTargets');
    return Array.isArray(result.targetInfos) ? result.targetInfos : [];
  }

  async openWorkingTab(url = 'about:blank') {
    const created = await this.send('Target.createTarget', { url });
    const targetId = created.targetId;
    if (!targetId) throw new Error('Target.createTarget did not return a targetId');
    const attached = await this.send('Target.attachToTarget', { targetId, flatten: true });
    if (!attached.sessionId) {
      throw new Error('Target.attachToTarget did not return a sessionId');
    }
    return { targetId, sessionId: attached.sessionId };
  }

  async closeWorkingTab(targetId) {
    if (!targetId) return;
    try {
      await this.send('Target.closeTarget', { targetId });
    } catch {
      // The temporary tab may already be gone; never fail cleanup because of it.
    }
  }

  async close() {
    if (!this.ws) {
      this.connected = false;
      if (!this.closeEmitted) {
        this.#emitClose({ code: null, reason: 'client_closed' });
      }
      return;
    }
    const socket = this.ws;
    this.ws = null;
    this.connected = false;
    this.closed = true;
    const err = new Error('CDP client closed');
    this.#rejectAllPending(err);
    if (!this.closeEmitted) {
      this.#emitClose({ code: null, reason: 'client_closed' });
    }
    if (socket.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      socket.once('close', finish);
      try {
        socket.close();
      } catch {
        finish();
        return;
      }
      setTimeout(() => {
        try {
          if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
        } catch {
          // ignore
        }
        finish();
      }, 2000).unref?.();
    });
  }
}
