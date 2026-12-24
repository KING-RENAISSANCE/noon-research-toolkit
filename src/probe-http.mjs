// Layer 3 standalone proxy HTTP verifier.
// Every request is forced through http://127.0.0.1:17897 via curl `-x`; no --noproxy,
// no cookies, no auth headers, one request per deduplicated endpoint.

import fs from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { isSensitiveHeader, sanitizeHeaders } from './sanitize.mjs';
import { detectBlockSignal } from './audit-noon.mjs';

export const DEFAULT_PROXY_URL = 'http://127.0.0.1:17897';
export const DEFAULT_TIMEOUT_SEC = 15;

const FORBIDDEN_CURL_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'accept-encoding',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'upgrade',
]);

function assertLocalProxyUrl(proxyUrl) {
  let parsed;
  try {
    parsed = new URL(proxyUrl);
  } catch {
    throw new Error(`Invalid proxy URL: ${proxyUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported proxy protocol: ${parsed.protocol}`);
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(`Refusing non-loopback proxy host "${parsed.hostname}"; use http://127.0.0.1:17897`);
  }
}

export function buildCurlArgs(endpoint, options = {}) {
  const proxyUrl = options.proxyUrl || DEFAULT_PROXY_URL;
  assertLocalProxyUrl(proxyUrl);
  const timeoutSec = Number(options.timeoutSec ?? DEFAULT_TIMEOUT_SEC);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    throw new Error(`Invalid timeoutSec: ${options.timeoutSec}`);
  }
  const url = endpoint && endpoint.url;
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new Error(`Endpoint URL must be an absolute http(s) URL: ${url}`);
  }
  const method = String(endpoint.method || 'GET').toUpperCase();
  const args = [
    '-sS',
    '-i',
    '-x',
    proxyUrl,
    '--max-time',
    String(timeoutSec),
    '--connect-timeout',
    String(Math.min(timeoutSec, 10)),
    '-X',
    method,
  ];

  const headers = endpoint.headers && typeof endpoint.headers === 'object' ? endpoint.headers : {};
  const sanitized = sanitizeHeaders(headers);
  let hasAccept = false;
  for (const [name, value] of Object.entries(sanitized)) {
    const lower = name.toLowerCase();
    if (isSensitiveHeader(name)) continue;
    if (value === '[REDACTED]' || value === '') continue;
    if (FORBIDDEN_CURL_HEADERS.has(lower) || lower.startsWith(':')) continue;
    if (lower === 'accept') hasAccept = true;
    args.push('-H', `${name}: ${value}`);
  }
  if (!hasAccept) {
    args.unshift('-H', 'Accept: application/json, text/plain, */*');
  }

  const hasBody =
    endpoint.postData !== null &&
    endpoint.postData !== undefined &&
    endpoint.postData !== '' &&
    method !== 'GET' &&
    method !== 'HEAD';
  if (hasBody) {
    args.push('--data-raw', String(endpoint.postData));
  }
  args.push(url);
  return args;
}

export function classifyEndpointUsability(layer1Ok, layer2Ok, layer3Result = {}) {
  const status = Number(layer3Result.status || 0);
  const standaloneOk =
    !layer3Result.blocked &&
    layer3Result.isJson === true &&
    status >= 200 &&
    status < 300;
  if (standaloneOk) return 'standalone_http_ok';
  if (layer2Ok) return 'browser_fetch_only';
  if (layer1Ok) return 'passive_capture_only';
  return 'blocked';
}

function parseCurlOutput(rawOutput) {
  if (typeof rawOutput !== 'string' || !rawOutput) {
    return { status: 0, headers: {}, body: '', parseError: 'empty curl output' };
  }
  let rest = rawOutput;
  let status = 0;
  let headers = {};
  let parsedAny = false;
  for (let guard = 0; guard < 6; guard += 1) {
    if (!/^HTTP\/\d/i.test(rest)) break;
    const idxCrlf = rest.indexOf('\r\n\r\n');
    const idxLf = rest.indexOf('\n\n');
    let sepIndex = -1;
    let sepLen = 0;
    if (idxCrlf >= 0 && (idxLf < 0 || idxCrlf < idxLf)) {
      sepIndex = idxCrlf;
      sepLen = 4;
    } else if (idxLf >= 0) {
      sepIndex = idxLf;
      sepLen = 2;
    } else {
      break;
    }
    const headerBlock = rest.slice(0, sepIndex);
    const lines = headerBlock.split(/\r?\n/);
    const statusMatch = lines[0].match(/^HTTP\/[\d.]+\s+(\d{3})/i);
    if (!statusMatch) break;
    status = Number(statusMatch[1]);
    headers = {};
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (!name) continue;
      if (headers[name] !== undefined) {
        headers[name] = `${headers[name]}, ${value}`;
      } else {
        headers[name] = value;
      }
    }
    rest = rest.slice(sepIndex + sepLen);
    parsedAny = true;
    // If the last status is a CONNECT tunnel response and another HTTP block follows, continue loop.
    if (!/^HTTP\/\d/i.test(rest)) break;
  }
  return parsedAny
    ? { status, headers, body: rest, parseError: null }
    : { status: 0, headers: {}, body: rawOutput, parseError: 'no HTTP status line in curl output' };
}

function pickAuditHeaders(headers) {
  const out = {};
  const sanitized = sanitizeHeaders(headers || {});
  for (const [name, value] of Object.entries(sanitized)) {
    if (isSensitiveHeader(name)) continue;
    const lower = name.toLowerCase();
    if (
      [
        'server',
        'content-type',
        'cf-ray',
        'date',
        'last-modified',
        'etag',
        'x-cache',
        'age',
        'via',
        'x-served-by',
        'location',
      ].includes(lower) ||
      lower.startsWith('x-akamai-') ||
      lower.startsWith('x-noon-')
    ) {
      out[name] = value;
    }
  }
  return out;
}

function safeBodyPreview(text) {
  if (typeof text !== 'string') return '';
  const withoutTags = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ');
  return withoutTags
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function topLevelJsonKeys(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.keys(parsed).slice(0, 40);
    }
    if (Array.isArray(parsed)) return [`[array:${parsed.length}]`];
  } catch {
    // not JSON
  }
  return [];
}

function looksLikeJson(bodyText, contentType) {
  if (typeof bodyText !== 'string' || !bodyText.trim()) return false;
  try {
    JSON.parse(bodyText);
    return true;
  } catch {
    return /application\/(?:[a-z0-9.+-]*\+)?json/i.test(String(contentType || ''));
  }
}

// Fallback transport for hosts where Windows Schannel cannot acquire local TLS credentials
// (curl exit 35). It still tunnels strictly through the same local HTTP CONNECT proxy and
// replays the exact same sanitized method/headers/body with zero cookies.
function nodeProxyRequest(endpoint, { proxyUrl, timeoutSec }) {
  return new Promise((resolve) => {
    const proxy = new URL(proxyUrl);
    const target = new URL(endpoint.url);
    const isHttps = target.protocol === 'https:';
    const targetPort = Number(target.port || (isHttps ? 443 : 80));
    const method = String(endpoint.method || 'GET').toUpperCase();
    const headers = {};
    const sanitized = sanitizeHeaders(endpoint.headers || {});
    let hasAccept = false;
    for (const [name, value] of Object.entries(sanitized)) {
      const lower = name.toLowerCase();
      if (isSensitiveHeader(name)) continue;
      if (value === '[REDACTED]' || value === '') continue;
      if (FORBIDDEN_CURL_HEADERS.has(lower) || lower.startsWith(':')) continue;
      if (lower === 'accept') hasAccept = true;
      headers[name] = value;
    }
    if (!hasAccept) headers.Accept = 'application/json, text/plain, */*';
    const hasBody =
      endpoint.postData !== null &&
      endpoint.postData !== undefined &&
      endpoint.postData !== '' &&
      method !== 'GET' &&
      method !== 'HEAD';
    const bodyText = hasBody ? String(endpoint.postData) : '';
    if (hasBody) headers['Content-Length'] = String(Buffer.byteLength(bodyText));

    let finished = false;
    const timer = setTimeout(() => finish({ status: 0, headers: {}, body: '', parseError: null, error: 'timeout' }), timeoutSec * 1000);
    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    }

    const connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port || 80),
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: { Host: `${target.hostname}:${targetPort}` },
      timeout: timeoutSec * 1000,
    });
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish({ status: 0, headers: {}, body: '', parseError: null, error: `proxy_connect_${res.statusCode}` });
        return;
      }
      const sendRequest = (transportSocket) => {
        const reqHeaders = { Host: target.host, Connection: 'close', ...headers };
        const mod = isHttps ? https : http;
        const agent = new mod.Agent({ keepAlive: false });
        agent.createConnection = () => transportSocket;
        const req = mod.request(
          {
            host: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method,
            headers: reqHeaders,
            agent,
            servername: target.hostname,
          },
          (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => {
              finish({
                status: Number(response.statusCode || 0),
                headers: response.headers || {},
                body: Buffer.concat(chunks).toString('utf8'),
                parseError: null,
                error: null,
              });
            });
            response.on('error', (err) => {
              finish({ status: 0, headers: {}, body: '', parseError: null, error: `response_error: ${err.message}` });
            });
          },
        );
        req.on('error', (err) => {
          finish({ status: 0, headers: {}, body: '', parseError: null, error: `request_error: ${err.message}` });
        });
        if (hasBody) req.write(bodyText);
        req.end();
      };
      if (isHttps) {
        const tlsSocket = tls.connect(
          { socket, servername: target.hostname, ALPNProtocols: ['http/1.1'] },
          () => sendRequest(tlsSocket),
        );
        tlsSocket.on('error', (err) => {
          finish({ status: 0, headers: {}, body: '', parseError: null, error: `tls_error: ${err.message}` });
        });
      } else {
        sendRequest(socket);
      }
    });
    connectReq.on('error', (err) => {
      finish({ status: 0, headers: {}, body: '', parseError: null, error: `proxy_error: ${err.message}` });
    });
    connectReq.on('timeout', () => {
      connectReq.destroy();
      finish({ status: 0, headers: {}, body: '', parseError: null, error: 'timeout' });
    });
    connectReq.end();
  });
}

function dedupeEndpoints(summary) {
  const raw = [];
  const l1 = summary?.layer1?.endpoints;
  if (Array.isArray(l1)) raw.push(...l1);
  if (Array.isArray(summary?.endpoints)) raw.push(...summary.endpoints);
  const layer2Results = Array.isArray(summary?.layer2?.results) ? summary.layer2.results : [];
  if (Array.isArray(summary?.layer2?.endpoints)) raw.push(...summary.layer2.endpoints);
  for (const r of layer2Results) {
    if (r && r.url) {
      raw.push({
        url: r.url,
        method: r.method,
        headers: r.headers || {},
        postData: r.postData || null,
        surface: r.surface,
        page: r.page,
        layer1Ok: r.layer1Ok ?? true,
        layer2Ok: r.ok === true && !r.blocked,
      });
    }
  }
  const map = new Map();
  for (const ep of raw) {
    if (!ep || typeof ep.url !== 'string') continue;
    if (!/^https?:\/\//i.test(ep.url)) continue;
    const method = String(ep.method || 'GET').toUpperCase();
    const headers = ep.headers || ep.requestHeaders || {};
    const postData = ep.postData ?? ep.body ?? null;
    const layer2Match = layer2Results.find(
      (r) => r && r.url === ep.url && String(r.method || 'GET').toUpperCase() === method,
    );
    const record = {
      url: ep.url,
      method,
      headers,
      postData,
      surface: ep.surface || layer2Match?.surface || 'other',
      page: ep.page ?? layer2Match?.page ?? null,
      layer1Ok: ep.layer1Ok === undefined ? true : Boolean(ep.layer1Ok),
      layer2Ok:
        ep.layer2Ok !== undefined
          ? Boolean(ep.layer2Ok)
          : Boolean(layer2Match && layer2Match.ok === true && !layer2Match.blocked),
    };
    const key = `${method} ${record.url} ${record.postData || ''}`;
    if (!map.has(key)) map.set(key, record);
  }
  return Array.from(map.values());
}

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--summary' && argv[i + 1]) options.summaryPath = argv[++i];
    else if (arg === '--out' && argv[i + 1]) options.outPath = argv[++i];
    else if (arg === '--proxy-url' && argv[i + 1]) options.proxyUrl = argv[++i];
    else if (arg === '--timeout' && argv[i + 1]) options.timeoutSec = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') options.help = true;
  }
  return options;
}

export async function runHttpProbes(options = {}) {
  const proxyUrl = options.proxyUrl || DEFAULT_PROXY_URL;
  assertLocalProxyUrl(proxyUrl);
  const timeoutSec = Number(options.timeoutSec ?? DEFAULT_TIMEOUT_SEC);
  const summaryPath = path.resolve(process.cwd(), options.summaryPath || 'samples/audit-summary.json');
  const outPath = path.resolve(process.cwd(), options.outPath || 'samples/http-probe-results.json');

  let summary;
  try {
    const raw = await fs.readFile(summaryPath, 'utf8');
    summary = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Unable to read audit summary at ${summaryPath}: ${err.message}. Run "npm run audit" first.`);
  }

  const endpoints = dedupeEndpoints(summary);
  const curlBin = process.env.CURL_BIN || (process.platform === 'win32' ? 'curl.exe' : 'curl');
  const results = [];

  for (const endpoint of endpoints) {
    const started = performance.now();
    const args = buildCurlArgs(endpoint, { proxyUrl, timeoutSec });
    const env = { ...process.env, NO_PROXY: '', no_proxy: '' };
    // Use regular temp files instead of piped stdio so the probe also works under
    // restricted Windows sandboxes that disallow child-process named pipes.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'noon-probe-'));
    const stdoutPath = path.join(tmpDir, 'stdout.txt');
    const stderrPath = path.join(tmpDir, 'stderr.txt');
    const outFd = openSync(stdoutPath, 'w');
    const errFd = openSync(stderrPath, 'w');
    let run;
    try {
      run = spawnSync(curlBin, args, {
        stdio: ['ignore', outFd, errFd],
        timeout: (timeoutSec + 5) * 1000,
        windowsHide: true,
        env,
        shell: false,
      });
    } finally {
      closeSync(outFd);
      closeSync(errFd);
    }
    const stdoutText = await fs.readFile(stdoutPath, 'utf8').catch(() => '');
    const stderrTextRaw = await fs.readFile(stderrPath, 'utf8').catch(() => '');
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    const elapsedMs = Math.round(performance.now() - started);
    const exitCode = run.status === null ? -1 : run.status;
    const stderrText = typeof stderrTextRaw === 'string' ? stderrTextRaw.trim().slice(0, 300) : '';
    let curlError = null;
    if (run.error) {
      curlError = run.error.code === 'ETIMEDOUT' ? 'timeout' : `spawn_error: ${run.error.message}`;
    } else if (exitCode === 28) {
      curlError = 'timeout';
    } else if (exitCode !== 0) {
      curlError = `curl_exit_${exitCode}${stderrText ? `: ${stderrText}` : ''}`;
    }
    let parsed = parseCurlOutput(stdoutText);
    let transport = 'curl';
    let effectiveCurlError = curlError;
    if (run.error || exitCode === 35) {
      const fallback = await nodeProxyRequest(endpoint, { proxyUrl, timeoutSec });
      parsed = { status: fallback.status, headers: fallback.headers, body: fallback.body, parseError: fallback.parseError };
      effectiveCurlError = fallback.error;
      transport = 'node-https-via-proxy';
    }
    const status = parsed.status;
    const contentType = Object.entries(parsed.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || '';
    const isJson = !effectiveCurlError && looksLikeJson(parsed.body, contentType);
    const blockCheck = detectBlockSignal({
      status,
      contentType,
      bodySnippet: parsed.body ? parsed.body.slice(0, 3000) : '',
      error: effectiveCurlError,
    });
    const blocked = blockCheck.blocked;
    const usability = classifyEndpointUsability(endpoint.layer1Ok, endpoint.layer2Ok, {
      status,
      isJson,
      blocked,
    });
    const interestingHeaders = pickAuditHeaders(parsed.headers);
    const result = {
      url: endpoint.url,
      method: endpoint.method,
      surface: endpoint.surface,
      page: endpoint.page,
      proxyUrl,
      transport,
      exitCode,
      status,
      elapsedMs,
      contentType,
      isJson,
      blocked,
      blockReason: blockCheck.reason,
      usableLayer3: !blocked && isJson && status >= 200 && status < 300,
      usability,
      layer1Ok: endpoint.layer1Ok,
      layer2Ok: endpoint.layer2Ok,
      headers: interestingHeaders,
      topLevelKeys: isJson ? topLevelJsonKeys(parsed.body) : [],
      byteLength: typeof parsed.body === 'string' ? parsed.body.length : 0,
      bodyPreview: blocked || curlError ? safeBodyPreview(parsed.body) : '',
      error: effectiveCurlError || parsed.parseError || null,
      capturedAtUtc: new Date().toISOString(),
    };
    results.push(result);
  }

  const layerSummary = {
    standalone_http_ok: 0,
    browser_fetch_only: 0,
    passive_capture_only: 0,
    blocked: 0,
  };
  for (const r of results) layerSummary[r.usability] = (layerSummary[r.usability] || 0) + 1;

  const report = {
    schemaVersion: 1,
    generatedAtUtc: new Date().toISOString(),
    sourceSummary: summaryPath,
    proxyUrl,
    timeoutSec,
    totalEndpoints: endpoints.length,
    layerSummary,
    results,
    notes: [
      'Every Layer 3 request is forced through the local proxy via curl -x; zero Cookie/Authorization headers are replayed.',
      'One request per deduplicated endpoint; no retry or WAF/CAPTCHA bypass is performed.',
    ],
  };
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, JSON.stringify(report, null, 2), 'utf8');
  return report;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node src/probe-http.mjs [--summary <audit-summary.json>] [--out <http-probe-results.json>] [--proxy-url http://127.0.0.1:17897] [--timeout 15]',
    );
    process.exit(0);
  }
  runHttpProbes(args)
    .then((report) => {
      console.log(
        `[probe-http] Completed: ${report.totalEndpoints} endpoints via ${report.proxyUrl}; ` +
          JSON.stringify(report.layerSummary),
      );
    })
    .catch((err) => {
      console.error(`[probe-http] Failed: ${err.message}`);
      process.exitCode = 1;
    });
}
