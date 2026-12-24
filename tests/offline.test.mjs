import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import ExcelJS from 'exceljs';

import {
  isSensitiveHeader,
  sanitizeHeaders,
  sanitizeJson,
  isTimeField,
  scanSchema,
} from '../src/sanitize.mjs';
import {
  parseDevToolsActivePort,
  assertLoopbackWsUrl,
  resolveCdpWsUrl,
  CdpClient,
} from '../src/cdp-client.mjs';
import {
  shouldCaptureResponse,
  classifySurface,
  detectBlockSignal,
  buildInPageFetchScript,
  runAudit,
  TARGET_URL,
  SEARCH_URL,
} from '../src/audit-noon.mjs';
import {
  buildCurlArgs,
  classifyEndpointUsability,
  runHttpProbes,
  DEFAULT_PROXY_URL,
} from '../src/probe-http.mjs';
import {
  extractProductHits,
  normalizeProductRow,
  toUtf8BomCsv,
  writeSampleWorkbook,
  runExport,
  CORE_PRODUCT_COLUMNS,
} from '../src/export-report.mjs';

const TMP_ROOT = path.join(process.cwd(), 'tests', '.tmp-offline');

async function makeTempDir(prefix = 'case-') {
  await fs.mkdir(TMP_ROOT, { recursive: true });
  return fs.mkdtemp(path.join(TMP_ROOT, prefix));
}

async function removeTempDir(dir) {
  await fs.rm(dir, { recursive: true, force: true });
}

after(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

function collectKeys(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
  } else if (value && typeof value === 'object') {
    for (const [key, val] of Object.entries(value)) {
      out.push(key);
      collectKeys(val, out);
    }
  }
  return out;
}

function silentConsole(fn) {
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.log = originalLog;
      console.error = originalError;
    });
}

// ---------------------------------------------------------------------------
// Review Focus 3 + Task 2: sanitize headers / JSON / time fields / schema
// ---------------------------------------------------------------------------

test('sanitize: sensitive headers are redacted, app and CDN headers preserved', () => {
  assert.equal(isSensitiveHeader('Cookie'), true);
  assert.equal(isSensitiveHeader('Set-Cookie'), true);
  assert.equal(isSensitiveHeader('Authorization'), true);
  assert.equal(isSensitiveHeader('x-csrf-token'), true);
  assert.equal(isSensitiveHeader('x-xsrf-token'), true);
  assert.equal(isSensitiveHeader('x-api-key'), true);
  assert.equal(isSensitiveHeader('x-lat'), true);
  assert.equal(isSensitiveHeader('x-lng'), true);
  assert.equal(isSensitiveHeader('x-visitor-id'), true);
  assert.equal(isSensitiveHeader('x-locale'), false);
  assert.equal(isSensitiveHeader('server'), false);

  const out = sanitizeHeaders({
    Cookie: 'session=secret',
    'Set-Cookie': 'session=secret; HttpOnly',
    Authorization: 'Bearer top-secret-token',
    'x-csrf-token': 'csrf-secret',
    'x-xsrf-token': 'xsrf-secret',
    'x-api-key': 'api-key-secret',
    'x-lat': '251998495',
    'x-lng': '552715985',
    'x-visitor-id': 'a9b8dafc-e385-48e9-a52c-84f75aa0d2e9',
    'x-locale': 'en-ae',
    'x-platform': 'web',
    'content-type': 'application/json',
    server: 'akamai',
    'cf-ray': 'abc123-DXB',
  });
  for (const key of ['Cookie', 'Set-Cookie', 'Authorization', 'x-csrf-token', 'x-xsrf-token', 'x-api-key']) {
    assert.equal(out[key], '[REDACTED]', `${key} should be redacted`);
  }
  assert.equal(out['x-locale'], 'en-ae');
  assert.equal(out['x-platform'], 'web');
  assert.equal(out['content-type'], 'application/json');
  assert.equal(out.server, 'akamai');
  assert.equal(out['cf-ray'], 'abc123-DXB');
  const serialized = JSON.stringify(out);
  assert.ok(!serialized.includes('session=secret'));
  assert.ok(!serialized.includes('top-secret-token'));
  assert.ok(!serialized.includes('csrf-secret'));
});

test('sanitizeJson: redacts PII and preserves key structure + public catalog/seller/coarse-city fields', () => {
  const input = {
    user: { email: 'buyer@example.com', id: 'u-123' },
    account: { phone: '+971501234567' },
    deliveryAddress: {
      street: '123 Main Street',
      building: 'Tower A',
      apartment: '1203',
      lat: 25.2048,
      lng: 55.2708,
      city: 'Dubai',
    },
    customer_name: 'Ahmed Ali',
    email: 'second@example.com',
    contacts: [{ email: 'nested@example.com', phone: '+971509999999' }],
    seller_name: 'Noon Express Store',
    brand: 'Samsung',
    sku: 'N53829102A',
    price: 299.5,
    fulfillment_type: 'Express',
    city: 'Dubai',
  };
  const out = sanitizeJson(input);
  assert.deepEqual(collectKeys(out).sort(), collectKeys(input).sort());
  assert.equal(out.user.email, '[REDACTED]');
  assert.equal(out.account.phone, '[REDACTED]');
  assert.equal(out.deliveryAddress.street, '[REDACTED]');
  assert.equal(out.deliveryAddress.building, '[REDACTED]');
  assert.equal(out.deliveryAddress.apartment, '[REDACTED]');
  assert.equal(out.deliveryAddress.lat, '[REDACTED]');
  assert.equal(out.deliveryAddress.lng, '[REDACTED]');
  assert.equal(out.deliveryAddress.city, 'Dubai');
  assert.equal(out.customer_name, '[REDACTED]');
  assert.equal(out.email, '[REDACTED]');
  assert.equal(out.contacts[0].email, '[REDACTED]');
  assert.equal(out.contacts[0].phone, '[REDACTED]');
  assert.equal(out.seller_name, 'Noon Express Store');
  assert.equal(out.brand, 'Samsung');
  assert.equal(out.sku, 'N53829102A');
  assert.equal(out.price, 299.5);
  assert.equal(out.fulfillment_type, 'Express');
  assert.equal(out.city, 'Dubai');

  const serialized = JSON.stringify(out);
  for (const leak of [
    'buyer@example.com',
    'second@example.com',
    'nested@example.com',
    '+971501234567',
    '+971509999999',
    '123 Main Street',
    'Tower A',
    'Ahmed Ali',
    '25.2048',
    '55.2708',
  ]) {
    assert.ok(!serialized.includes(leak), `PII leaked: ${leak}`);
  }
  assert.ok(serialized.includes('[REDACTED]'));
});

test('isTimeField: ISO dates/valid Unix timestamps/time keys flagged; prices/SKUs/counts not false positives', () => {
  assert.equal(isTimeField('created_at', '2026-12-10T08:30:00Z'), true);
  assert.equal(isTimeField('edd', '2026-12-25'), true);
  assert.equal(isTimeField('delivery_date', '2026-12-25'), true);
  assert.equal(isTimeField('deal_end_time', '2026-12-31T23:59:59Z'), true);
  assert.equal(isTimeField('updatedAt', 1766540000), true);
  assert.equal(isTimeField('tsMs', 1766540000000), true);

  assert.equal(isTimeField('price', 299.5), false);
  assert.equal(isTimeField('price', 299), false);
  assert.equal(isTimeField('sku', 'N53829102A'), false);
  assert.equal(isTimeField('rating_count', 1024), false);
  assert.equal(isTimeField('count', 299), false);
  assert.equal(isTimeField('brand', 'Samsung'), false);
});

test('scanSchema: aggregates nested array paths and coverage, flags time fields', () => {
  const samples = [
    {
      hits: [
        { sku: 'A', price: 10, created_at: '2026-12-10T08:30:00Z', delivery_eta: null },
        { sku: 'B', price: 20, created_at: '2026-12-11T08:30:00Z', delivery_eta: '2026-12-25' },
      ],
    },
    {
      hits: [{ sku: 'C', price: 30, created_at: null }],
    },
  ];
  const rows = scanSchema(samples);
  const byPath = new Map(rows.map((r) => [r.path, r]));

  const price = byPath.get('hits[].price');
  assert.ok(price, 'hits[].price should exist');
  assert.deepEqual(price.types, ['number']);
  assert.equal(price.nonNullCount, 3);
  assert.equal(price.totalCount, 3);
  assert.equal(price.coveragePct, 100);
  assert.equal(price.isTimeField, false);

  const createdAt = byPath.get('hits[].created_at');
  assert.ok(createdAt, 'hits[].created_at should exist');
  assert.ok(createdAt.types.includes('string'));
  assert.equal(createdAt.nonNullCount, 2);
  assert.equal(createdAt.totalCount, 3);
  assert.equal(createdAt.coveragePct, 66.67);
  assert.equal(createdAt.isTimeField, true);

  const deliveryEta = byPath.get('hits[].delivery_eta');
  assert.ok(deliveryEta, 'hits[].delivery_eta should exist');
  assert.equal(deliveryEta.nonNullCount, 1);
  assert.equal(deliveryEta.totalCount, 3);
  assert.equal(deliveryEta.coveragePct, 33.33);
  assert.equal(deliveryEta.isTimeField, true);

  const sku = byPath.get('hits[].sku');
  assert.equal(sku.coveragePct, 100);
  assert.equal(byPath.get('hits').isTimeField, false);

  const labelled = scanSchema([{ hits: [{ price: 1 }] }], 'catalog');
  assert.ok(labelled.some((r) => r.path === 'catalog.hits[].price'));
});

// ---------------------------------------------------------------------------
// Review Focus 1 + Task 3: loopback CDP client vs HTTP_PROXY collision
// ---------------------------------------------------------------------------

test('cdp: parseDevToolsActivePort / assertLoopbackWsUrl / resolveCdpWsUrl', async () => {
  assert.deepEqual(parseDevToolsActivePort('54321\n/devtools/browser/abc-123\n'), {
    port: 54321,
    wsPath: '/devtools/browser/abc-123',
    wsUrl: 'ws://127.0.0.1:54321/devtools/browser/abc-123',
  });
  assert.throws(() => parseDevToolsActivePort('not-a-port\n/devtools/browser/x'), /Invalid DevToolsActivePort port/);

  assert.doesNotThrow(() => assertLoopbackWsUrl('ws://127.0.0.1:9222/devtools/browser/abc'));
  assert.doesNotThrow(() => assertLoopbackWsUrl('ws://localhost:9222/devtools/browser/abc'));
  assert.throws(() => assertLoopbackWsUrl('ws://example.com:9222/devtools/browser/abc'), /non-loopback/i);
  assert.throws(() => assertLoopbackWsUrl('ws://127.0.0.1.example.com:9222/x'), /non-loopback/i);
  assert.throws(() => assertLoopbackWsUrl('http://127.0.0.1:9222/x'), /Unsupported/i);

  const dir = await makeTempDir('cdp-');
  try {
    const missing = path.join(dir, 'DevToolsActivePort');
    await assert.rejects(
      async () => resolveCdpWsUrl({ activePortFile: missing }),
      (err) => {
        assert.match(err.message, /chrome:\/\/inspect\/#remote-debugging/);
        return true;
      },
    );
    const activePortFile = path.join(dir, 'DevToolsActivePort');
    await fs.writeFile(activePortFile, '54321\n/devtools/browser/abc-123\n', 'utf8');
    const resolved = await resolveCdpWsUrl({ activePortFile });
    assert.equal(resolved.wsUrl, 'ws://127.0.0.1:54321/devtools/browser/abc-123');
    assert.equal(resolved.port, 54321);
    assert.equal(resolved.source, 'DevToolsActivePort');

    const cli = await resolveCdpWsUrl({ ws: 'ws://localhost:54321/devtools/browser/xyz' });
    assert.equal(cli.source, 'cli-ws');
    assert.equal(cli.wsUrl, 'ws://localhost:54321/devtools/browser/xyz');
  } finally {
    await removeTempDir(dir);
  }
});

test('Review Focus 1: CdpClient connects directly to loopback even when HTTP_PROXY/HTTPS_PROXY are set, and rejects non-loopback', async () => {
  const savedEnv = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    ALL_PROXY: process.env.ALL_PROXY,
    http_proxy: process.env.http_proxy,
    https_proxy: process.env.https_proxy,
  };
  process.env.HTTP_PROXY = 'http://127.0.0.1:1';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
  process.env.ALL_PROXY = 'http://127.0.0.1:1';
  process.env.http_proxy = 'http://127.0.0.1:1';
  process.env.https_proxy = 'http://127.0.0.1:1';

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const port = wss.address().port;
  const receivedMethods = [];
  let serverSocket = null;
  wss.on('connection', (ws) => {
    serverSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      receivedMethods.push(msg.method);
      const respond = (result) => ws.send(JSON.stringify({ id: msg.id, result }));
      if (msg.method === 'Target.getTargets') respond({ targetInfos: [{ targetId: 'user-tab-1', type: 'page' }] });
      else if (msg.method === 'Target.createTarget') respond({ targetId: 'work-tab-1' });
      else if (msg.method === 'Target.attachToTarget') respond({ sessionId: 'sess-1' });
      else if (msg.method === 'Target.closeTarget') respond({ success: true });
      else if (msg.method === 'Test.echo') respond({ echo: msg.params, sessionId: msg.sessionId });
      else respond({});
    });
  });

  try {
    await silentConsole(async () => {
      const client = new CdpClient();
      await client.connect(`ws://127.0.0.1:${port}/devtools/browser/test`, { handshakeTimeoutMs: 5000 });
      const targets = await client.getTargets();
      assert.equal(targets[0].targetId, 'user-tab-1');
      const tab = await client.openWorkingTab('about:blank');
      assert.deepEqual(tab, { targetId: 'work-tab-1', sessionId: 'sess-1' });
      const echoed = await client.send('Test.echo', { a: 1 }, 'sess-1');
      assert.deepEqual(echoed, { echo: { a: 1 }, sessionId: 'sess-1' });

      let eventPayload = null;
      const off = client.on('Page.loadEventFired', (params, sessionId) => {
        eventPayload = { params, sessionId };
      });
      serverSocket.send(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: 'sess-1' }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(eventPayload, { params: { timestamp: 1 }, sessionId: 'sess-1' });
      off();
      await client.closeWorkingTab('work-tab-1');
      await client.close();
      assert.ok(receivedMethods.includes('Target.attachToTarget'));
      assert.ok(receivedMethods.includes('Target.closeTarget'));

      await assert.rejects(
        async () => new CdpClient().connect('ws://example.com:9222/devtools/browser/x', { handshakeTimeoutMs: 1000 }),
        /non-loopback/i,
      );
    });
  } finally {
    await new Promise((resolve) => wss.close(resolve));
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// ---------------------------------------------------------------------------
// Task 4 + Review Focus 2: audit helpers and Network.getResponseBody lifecycle
// ---------------------------------------------------------------------------

test('audit helpers: shouldCaptureResponse', () => {
  assert.equal(
    shouldCaptureResponse('https://www.noon.com/_svc/catalog/api/v3/u/search?page=1', 'application/json'),
    true,
  );
  assert.equal(
    shouldCaptureResponse('https://www.noon.com/_next/data/build-id/uae-en/data-storage.json', 'application/json'),
    true,
  );
  assert.equal(shouldCaptureResponse('https://www.noon.com/some/endpoint', 'application/json; charset=utf-8'), true);
  assert.equal(shouldCaptureResponse('https://www.noon.com/_svc/search/stream', 'text/x-component'), true);
  assert.equal(shouldCaptureResponse('https://www.noon.com/_svc/catalog/api/v3/u/offers', 'text/x-component'), true);

  assert.equal(shouldCaptureResponse('https://f.nooncdn.com/p/pzsku/N1.jpg', 'image/jpeg'), false);
  assert.equal(shouldCaptureResponse('https://www.noon.com/static/app.css', 'text/css'), false);
  assert.equal(shouldCaptureResponse('https://www.noon.com/fonts/font.woff2', 'font/woff2'), false);
  assert.equal(shouldCaptureResponse('https://www.google-analytics.com/g/collect?v=1', 'application/json'), false);
  assert.equal(shouldCaptureResponse('https://www.noon.com/_svc/analytics/beacon', 'application/json'), false);
  assert.equal(shouldCaptureResponse('https://www.noon.com/uae-en/data-storage/', 'text/html'), false);
});

test('audit helpers: classifySurface', () => {
  assert.equal(classifySurface(TARGET_URL, 'other'), 'category');
  assert.equal(classifySurface('https://www.noon.com/uae-en/apple-iphone/N123/p/', 'other'), 'detail');
  assert.equal(classifySurface('https://www.noon.com/_svc/catalog/api/v3/reviews?sku=N1', 'detail'), 'reviews');
  assert.equal(classifySurface(SEARCH_URL, 'other'), 'search');
  assert.equal(classifySurface('https://www.noon.com/_svc/catalog/api/v3/u/search?page=1', 'category'), 'category');
  assert.equal(classifySurface('https://www.noon.com/_svc/catalog/api/v3/u/search?q=ssd', 'search'), 'search');
  assert.equal(classifySurface('https://www.noon.com/_svc/catalog/api/v3/u/product/N1', 'detail'), 'detail');
  assert.equal(classifySurface('https://www.noon.com/other', 'unknown'), 'other');
});

test('audit helpers: detectBlockSignal', () => {
  assert.deepEqual(detectBlockSignal({ status: 403, contentType: 'application/json', bodySnippet: '{}' }), {
    blocked: true,
    reason: 'http_403',
  });
  assert.deepEqual(detectBlockSignal({ status: 429, contentType: 'application/json', bodySnippet: '{}' }), {
    blocked: true,
    reason: 'http_429',
  });
  const cf = detectBlockSignal({
    status: 200,
    contentType: 'text/html',
    bodySnippet: '<html><head><title>Attention Required! | Cloudflare</title></head>',
  });
  assert.equal(cf.blocked, true);
  assert.match(cf.reason, /challenge|cloudflare|attention/i);

  const akamai = detectBlockSignal({
    status: 200,
    contentType: 'text/html',
    bodySnippet: '<html><body>Access Denied. Reference #18.abc. Akamai</body></html>',
  });
  assert.equal(akamai.blocked, true);

  const captcha = detectBlockSignal({
    status: 200,
    contentType: 'text/html',
    bodySnippet: '<div>Please complete the CAPTCHA to continue</div>',
  });
  assert.equal(captcha.blocked, true);
  assert.match(captcha.reason, /captcha/i);

  const timeout = detectBlockSignal({ error: 'timeout' });
  assert.equal(timeout.blocked, true);
  assert.match(timeout.reason, /timeout/i);

  assert.deepEqual(
    detectBlockSignal({ status: 200, contentType: 'application/json', bodySnippet: '{"hits":[]}' }),
    { blocked: false, reason: null },
  );
});

test('audit helpers: buildInPageFetchScript preserves method/body/non-sensitive headers and strips secrets', () => {
  const script = buildInPageFetchScript({
    url: 'https://www.noon.com/_svc/catalog/api/v3/u/search',
    method: 'POST',
    headers: {
      'x-locale': 'en-ae',
      'x-platform': 'web',
      'content-type': 'application/json',
      Cookie: 'session=secret-cookie',
      Authorization: 'Bearer secret-token',
      'x-csrf-token': 'csrf-secret',
    },
    body: JSON.stringify({ page: 2, query: 'ssd' }),
  });
  assert.match(script, /fetch\(spec\.url, init\)/);
  assert.ok(script.includes('"method":"POST"'));
  assert.ok(script.includes('"url":"https://www.noon.com/_svc/catalog/api/v3/u/search"'));
  assert.ok(script.includes('"x-locale":"en-ae"'));
  assert.ok(script.includes('"x-platform":"web"'));
  assert.ok(script.includes('"content-type":"application/json"'));
  assert.ok(script.includes('"credentials":"include"'));
  assert.ok(script.includes('"body":"{\\"page\\":2,\\"query\\":\\"ssd\\"}"'));
  assert.ok(script.includes('AbortController'));
  assert.ok(!script.includes('secret-cookie'));
  assert.ok(!script.includes('secret-token'));
  assert.ok(!script.includes('csrf-secret'));
  assert.ok(!script.includes('[REDACTED]'));
  assert.doesNotThrow(() => new Function(`return ${script};`));

  const getScript = buildInPageFetchScript({
    url: 'https://www.noon.com/_svc/catalog/api/v3/u/category?page=1',
    method: 'GET',
    headers: { 'x-locale': 'en-ae' },
    body: null,
  });
  assert.ok(getScript.includes('"method":"GET"'));
  assert.ok(!getScript.includes('"body":'));
  assert.ok(getScript.includes('"credentials":"include"'));
});

test('Review Focus 2: runAudit enables large CDP buffers, reads body only after loadingFinished, handles base64/loadingFailed and sanitizes output', async () => {
  const outDir = await makeTempDir('audit-out-');
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const port = wss.address().port;
  const enableCalls = [];
  const bodyRequests = [];
  const bodyStore = new Map();
  let detailNavCount = 0;
  let reviewsEndpointEmitted = false;
  let serverSocket = null;

  const productOne = {
    sku: 'N100',
    offer_code: 'N100-1',
    name: 'Samsung 990 Pro 1TB SSD',
    brand: 'Samsung',
    price: 299,
    sale_price: 249,
    rating_value: 4.7,
    rating_count: 120,
    is_express: true,
    product_url: 'https://www.noon.com/uae-en/samsung-990-pro/N100/p/',
    created_at: '2026-10-01T00:00:00Z',
    user: { email: 'leak@example.com' },
  };
  const productTwo = {
    sku: 'N200',
    offer_code: 'N200-1',
    name: 'Crucial MX4 2TB SSD',
    brand: 'Crucial',
    price: 199,
    sale_price: 199,
    rating_value: 4.5,
    rating_count: 30,
    is_express: false,
    offers_count: 3,
    product_url: 'https://www.noon.com/uae-en/crucial-mx4/N200/p/',
  };

  wss.on('connection', (ws) => {
    serverSocket = ws;
    const sendEvent = (method, params) => {
      ws.send(JSON.stringify({ method, params, sessionId: 'sess-1' }));
    };
    const respond = (id, result) => ws.send(JSON.stringify({ id, result }));

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      const { id, method, params = {} } = msg;
      if (method === 'Network.enable') {
        enableCalls.push(params);
        respond(id, {});
        return;
      }
      if (method === 'Target.createTarget') {
        respond(id, { targetId: 'work-tab-1' });
        return;
      }
      if (method === 'Target.attachToTarget') {
        respond(id, { sessionId: 'sess-1' });
        return;
      }
      if (method === 'Target.closeTarget') {
        respond(id, { success: true });
        return;
      }
      if (method === 'Network.getResponseBody') {
        bodyRequests.push(params.requestId);
        const entry = bodyStore.get(params.requestId);
        if (!entry) {
          ws.send(JSON.stringify({ id, error: { code: -32000, message: 'No resource with given identifier found' } }));
          return;
        }
        respond(id, { body: entry.body, base64Encoded: entry.base64Encoded });
        return;
      }
      if (method === 'Page.navigate') {
        respond(id, { frameId: 'frame-1' });
        const navUrl = params.url;
        const emitCapture = (requestId, url, payload, options = {}) => {
          bodyStore.set(requestId, {
            body: options.base64 ? Buffer.from(JSON.stringify(payload), 'utf8').toString('base64') : JSON.stringify(payload),
            base64Encoded: Boolean(options.base64),
          });
          sendEvent('Network.requestWillBeSent', {
            requestId,
            request: {
              url,
              method: options.method || 'GET',
              headers: {
                'x-locale': 'en-ae',
                cookie: 'secret-cookie-value',
                authorization: 'Bearer secret-token',
              },
              postData: options.postData,
            },
          });
          if (options.reversed) {
            // Out-of-order race: loadingFinished arrives BEFORE responseReceived.
            sendEvent('Network.loadingFinished', { requestId });
            sendEvent('Network.responseReceived', {
              requestId,
              response: {
                url,
                status: 200,
                mimeType: 'application/json',
                headers: { 'content-type': 'application/json', 'set-cookie': 'session=abc' },
              },
            });
          } else {
            sendEvent('Network.responseReceived', {
              requestId,
              response: {
                url,
                status: 200,
                mimeType: 'application/json',
                headers: { 'content-type': 'application/json', 'set-cookie': 'session=abc' },
              },
            });
            sendEvent('Network.loadingFinished', { requestId });
          }
        };

        if (navUrl.includes('/search/?q=ssd')) {
          emitCapture('r-search', 'https://www.noon.com/_svc/catalog/api/v3/u/search?q=ssd', {
            hits: [productOne],
            nbHits: 12,
            nbPages: 1,
            hitsPerPage: 24,
            server_time: '2026-12-24T12:00:00Z',
          });
        } else if (navUrl.includes('data-storage') && navUrl.includes('page=2')) {
          emitCapture(
            'r-cat2',
            'https://www.noon.com/_svc/catalog/api/v3/u/category?page=2',
            { hits: [productTwo], nbHits: 48, nbPages: 2, hitsPerPage: 24 },
            { reversed: true },
          );
        } else if (navUrl.includes('data-storage')) {
          emitCapture(
            'r-cat1',
            'https://www.noon.com/_svc/catalog/api/v3/u/category?page=1',
            { hits: [productOne, productTwo], nbHits: 48, nbPages: 2, hitsPerPage: 24, user: { email: 'leak@example.com' } },
            { base64: true },
          );
          // A failed request must never trigger Network.getResponseBody.
          bodyStore.set('r-fail', { body: '{"should":"not be requested"}', base64Encoded: false });
          sendEvent('Network.requestWillBeSent', {
            requestId: 'r-fail',
            request: { url: 'https://www.noon.com/_svc/catalog/api/v3/u/failed', method: 'GET', headers: {} },
          });
          sendEvent('Network.responseReceived', {
            requestId: 'r-fail',
            response: {
              url: 'https://www.noon.com/_svc/catalog/api/v3/u/failed',
              status: 200,
              mimeType: 'application/json',
              headers: {},
            },
          });
          sendEvent('Network.loadingFailed', { requestId: 'r-fail', errorText: 'net::ERR_ABORTED' });
        } else if (navUrl.includes('/p/')) {
          detailNavCount += 1;
          emitCapture('r-detail-' + detailNavCount, 'https://www.noon.com/_svc/catalog/api/v3/u/product/N100', {
            product: productOne,
            nbHits: 1,
            nbPages: 1,
            hitsPerPage: 24,
          });
        }
        setTimeout(() => sendEvent('Page.loadEventFired', { timestamp: Date.now() / 1000 }), 8);
        return;
      }
      if (method === 'Runtime.evaluate') {
        const expression = params.expression || '';
        if (expression === 'document.readyState') {
          respond(id, { result: { type: 'string', value: 'complete' } });
          return;
        }
        if (expression.includes('__NEXT_DATA__')) {
          const value = {
            url: TARGET_URL,
            title: 'Data Storage - Noon',
            lang: 'en-ae',
            nextData: null,
            nextDataPresent: true,
            nextFlight: {
              chunkCount: 1,
              totalChars: 10,
              jsonBlocks: [{ props: { pageProps: { catalog: { hits: [productOne, productTwo] } } } }],
              truncated: false,
            },
            ldJson: [],
            sessionMeta: { loggedIn: true, coarseCity: 'Dubai' },
            ui: {
              sortOptions: ['Recommended', 'New Arrivals'],
              hasNewArrivalsSort: true,
              filterLabels: ['Brand'],
              pageLinks: ['?page=2'],
              buttons: ['See all reviews'],
            },
          };
          respond(id, { result: { type: 'object', value } });
          return;
        }
        if (expression.includes('newestSelected')) {
          if (!reviewsEndpointEmitted) {
            reviewsEndpointEmitted = true;
            bodyStore.set('r-reviews', {
              body: JSON.stringify({
                reviews: [{ id: 'rv-1', rating: 5, created_at: '2026-12-01T10:00:00Z', body: 'Great SSD' }],
                nbHits: 1,
                nbPages: 1,
                hitsPerPage: 10,
              }),
              base64Encoded: false,
            });
            sendEvent('Network.requestWillBeSent', {
              requestId: 'r-reviews',
              request: {
                url: 'https://www.noon.com/_svc/catalog/api/v3/u/reviews?sku=N100',
                method: 'GET',
                headers: { 'x-locale': 'en-ae' },
              },
            });
            sendEvent('Network.responseReceived', {
              requestId: 'r-reviews',
              response: {
                url: 'https://www.noon.com/_svc/catalog/api/v3/u/reviews?sku=N100',
                status: 200,
                mimeType: 'application/json',
                headers: { 'content-type': 'application/json' },
              },
            });
            sendEvent('Network.loadingFinished', { requestId: 'r-reviews' });
          }
          respond(id, {
            result: { type: 'object', value: { scrolled: true, clicked: 'See all reviews', newestSelected: 'Newest' } },
          });
          return;
        }
        if (expression.includes('all offers')) {
          respond(id, { result: { type: 'object', value: 'All offers' } });
          return;
        }
        if (expression.includes('fetch(spec.url, init)')) {
          const match = expression.match(/const spec = (\{[^\n]+\});/);
          const spec = match ? JSON.parse(match[1]) : { url: '', method: 'GET' };
          const payload = {
            hits: [productOne, productTwo],
            nbHits: 48,
            nbPages: 2,
            hitsPerPage: 24,
            server_time: '2026-12-24T12:00:00Z',
          };
          const text = JSON.stringify(payload);
          respond(id, {
            result: {
              type: 'object',
              value: {
                ok: true,
                status: 200,
                url: spec.url,
                contentType: 'application/json',
                byteLength: text.length,
                elapsedMs: 5,
                truncated: false,
                text,
                error: null,
              },
            },
          });
          return;
        }
        respond(id, { result: { type: 'undefined' } });
        return;
      }
      respond(id, {});
    });
  });

  try {
    const summary = await silentConsole(() =>
      runAudit({
        ws: `ws://127.0.0.1:${port}/devtools/browser/mock`,
        outDir,
        pauseMs: 1,
        layer2MinIntervalMs: 5,
      }),
    );

    assert.equal(enableCalls.length, 1);
    assert.equal(enableCalls[0].maxTotalBufferSize, 52428800);
    assert.equal(enableCalls[0].maxResourceBufferSize, 10485760);
    assert.ok(bodyRequests.includes('r-cat1'), 'base64 response body should be fetched after loadingFinished');
    assert.ok(bodyRequests.includes('r-cat2'), 'out-of-order finished response body should be fetched');
    assert.ok(bodyRequests.includes('r-reviews'));
    assert.ok(!bodyRequests.includes('r-fail'), 'loadingFailed request must never call getResponseBody');

    assert.equal(summary.context.loggedIn, true);
    assert.equal(summary.context.coarseCity, 'Dubai');
    assert.equal(summary.context.locale, 'en-ae');
    assert.ok(summary.layer1.samples.some((s) => s.surface === 'category' && s.page === 1));
    assert.ok(summary.layer1.endpoints.some((e) => e.url.includes('category?page=1')));
    assert.ok(summary.layer1.endpoints.some((e) => e.url.includes('category?page=2')));
    assert.ok(summary.layer2.results.length >= 4);
    assert.ok(summary.layer2.results.some((r) => r.surface === 'category' && r.page === 1 && r.ok));
    assert.ok(summary.layer2.results.some((r) => r.surface === 'category' && r.page === 2 && r.ok));
    assert.ok(summary.layer2.results.some((r) => r.surface === 'reviews' && r.ok));
    assert.ok(summary.layer2.results.some((r) => r.surface === 'search' && r.ok));
    for (const r of summary.layer2.results) {
      assert.equal(r.blocked, false);
      assert.equal(r.status, 200);
    }
    const l2Cat = summary.layer2.results.find((r) => r.surface === 'category' && r.page === 1);
    assert.equal(l2Cat.pagination.nbHits, 48);
    assert.equal(l2Cat.pagination.nbPages, 2);
    assert.equal(l2Cat.pagination.hitsPerPage, 24);

    const summaryText = await fs.readFile(path.join(outDir, 'audit-summary.json'), 'utf8');
    const parsedSummary = JSON.parse(summaryText);
    assert.equal(parsedSummary.context.coarseCity, 'Dubai');
    const sanitizedDir = path.join(outDir, 'sanitized');
    const fileNames = await fs.readdir(sanitizedDir);
    assert.ok(fileNames.length > 0);
    let allWritten = summaryText;
    for (const name of fileNames) {
      allWritten += await fs.readFile(path.join(sanitizedDir, name), 'utf8');
    }
    for (const leak of ['secret-cookie-value', 'Bearer secret-token', 'session=abc', 'leak@example.com']) {
      assert.ok(!allWritten.includes(leak), `sensitive value leaked to disk: ${leak}`);
    }
    assert.ok(allWritten.includes('[REDACTED]'));
    assert.ok(allWritten.includes('N100'));
    assert.ok(fileNames.some((n) => /network-category-p1-1\.json/i.test(n)));
    const p1File = await fs.readFile(path.join(sanitizedDir, 'network-category-p1-1.json'), 'utf8');
    assert.ok(p1File.includes('N100'), 'base64-encoded CDP body should be decoded into sanitized sample');
  } finally {
    await new Promise((resolve) => wss.close(resolve));
    await removeTempDir(outDir);
  }
});

// ---------------------------------------------------------------------------
// Task 5 + Review Focus 5: Layer 3 proxy curl args & usability classification
// ---------------------------------------------------------------------------

test('Review Focus 5: buildCurlArgs forces local proxy, preserves POST/body/non-sensitive headers, strips Cookie/Authorization/CSRF', () => {
  const args = buildCurlArgs({
    url: 'https://www.noon.com/_svc/catalog/api/v3/u/search?page=1',
    method: 'post',
    headers: {
      'x-locale': 'en-ae',
      'x-platform': 'web',
      Accept: 'application/json',
      'content-type': 'application/json',
      Cookie: 'session=secret-cookie',
      Authorization: 'Bearer secret-token',
      'x-csrf-token': 'csrf-secret',
      'x-xsrf-token': 'xsrf-secret',
      'x-api-key': 'api-secret',
    },
    postData: '{"page":1,"query":"ssd"}',
  });

  assert.equal(args[args.indexOf('-x') + 1], DEFAULT_PROXY_URL);
  assert.equal(args[args.indexOf('-X') + 1], 'POST');
  assert.equal(args[args.indexOf('--data-raw') + 1], '{"page":1,"query":"ssd"}');
  assert.ok(args.includes('x-locale: en-ae'));
  assert.ok(args.includes('x-platform: web'));
  assert.ok(args.includes('Accept: application/json'));
  assert.ok(args.includes('content-type: application/json'));
  assert.equal(args[args.length - 1], 'https://www.noon.com/_svc/catalog/api/v3/u/search?page=1');
  const joined = args.join(' ');
  assert.ok(!joined.toLowerCase().includes('--noproxy'));
  assert.ok(!joined.includes('secret-cookie'));
  assert.ok(!joined.includes('secret-token'));
  assert.ok(!joined.includes('csrf-secret'));
  assert.ok(!joined.includes('xsrf-secret'));
  assert.ok(!joined.includes('api-secret'));
  assert.ok(!args.some((a) => /^cookie\s*:/i.test(a)));
  assert.ok(!args.some((a) => /^authorization\s*:/i.test(a)));
  assert.ok(!args.some((a) => /^x-csrf-token\s*:/i.test(a)));
  assert.ok(!joined.includes('[REDACTED]'));

  const getArgs = buildCurlArgs({ url: 'https://www.noon.com/_svc/catalog/api/v3/u/category?page=1', method: 'GET' });
  assert.ok(!getArgs.includes('--data-raw'));
  assert.equal(getArgs[getArgs.indexOf('-x') + 1], 'http://127.0.0.1:17897');
  assert.throws(
    () => buildCurlArgs({ url: 'https://www.noon.com/x' }, { proxyUrl: 'http://remote-proxy.example.com:8080' }),
    /non-loopback/i,
  );
});

test('classifyEndpointUsability maps all 4 matrix states', () => {
  assert.equal(
    classifyEndpointUsability(true, true, { status: 200, isJson: true, blocked: false }),
    'standalone_http_ok',
  );
  assert.equal(
    classifyEndpointUsability(false, true, { status: 200, isJson: true, blocked: false }),
    'standalone_http_ok',
  );
  assert.equal(
    classifyEndpointUsability(true, true, { status: 403, isJson: false, blocked: true }),
    'browser_fetch_only',
  );
  assert.equal(
    classifyEndpointUsability(true, false, { status: 429, isJson: false, blocked: true }),
    'passive_capture_only',
  );
  assert.equal(
    classifyEndpointUsability(false, false, { status: 403, isJson: false, blocked: true }),
    'blocked',
  );
  assert.equal(
    classifyEndpointUsability(true, false, { status: 200, isJson: false, blocked: false }),
    'passive_capture_only',
  );
});

test('runHttpProbes handles empty endpoint summary without network requests', async () => {
  const dir = await makeTempDir('probe-');
  try {
    const summaryPath = path.join(dir, 'audit-summary.json');
    const outPath = path.join(dir, 'http-probe-results.json');
    await fs.writeFile(
      summaryPath,
      JSON.stringify({ layer1: { endpoints: [] }, layer2: { results: [] } }),
      'utf8',
    );
    const report = await runHttpProbes({ summaryPath, outPath });
    assert.equal(report.totalEndpoints, 0);
    assert.deepEqual(report.layerSummary, {
      standalone_http_ok: 0,
      browser_fetch_only: 0,
      passive_capture_only: 0,
      blocked: 0,
    });
    const parsed = JSON.parse(await fs.readFile(outPath, 'utf8'));
    assert.equal(parsed.proxyUrl, 'http://127.0.0.1:17897');
    assert.equal(parsed.timeoutSec, 15);
    assert.deepEqual(parsed.results, []);
  } finally {
    await removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// Task 6 + exceljs: extractor, normalizer, CSV BOM, XLSX workbook read-back
// ---------------------------------------------------------------------------

test('extractProductHits supports flat {hits} and nested Next.js SSR shapes', () => {
  const flat = { hits: [{ sku: 'N1', name: 'SSD 1' }, { sku: 'N2', name: 'SSD 2' }] };
  assert.equal(extractProductHits(flat).length, 2);
  assert.equal(extractProductHits(flat)[0].sku, 'N1');

  const nested = {
    props: {
      pageProps: {
        catalog: {
          hits: [{ sku: 'N3', offer_code: 'N3-1', name: 'SSD 3' }],
        },
      },
    },
  };
  const nestedHits = extractProductHits(nested);
  assert.equal(nestedHits.length, 1);
  assert.equal(nestedHits[0].sku, 'N3');

  const nestedProducts = { data: { products: [{ sku: 'N4', title: 'SSD 4' }] } };
  assert.equal(extractProductHits(nestedProducts)[0].sku, 'N4');
  assert.deepEqual(extractProductHits({ facets: [{ name: 'Brand', count: 3 }] }), []);
});

test('normalizeProductRow outputs all core columns, preserves Arabic/English names and time fields', () => {
  const hit = {
    sku: 'N53829102A',
    offer_code: 'N53829102A-1',
    brand: 'Samsung',
    brand_code: 'SAM',
    name: 'سامسونج SSD 990 Pro 1TB / Samsung 990 Pro 1TB',
    price: 299.5,
    sale_price: 249.5,
    discount_pct: 16.7,
    currency: 'AED',
    is_sponsored: true,
    is_express: true,
    fulfillment_type: 'Express',
    rating_value: 4.7,
    rating_count: 128,
    badges: ['Best Seller'],
    nudges: [{ label: 'Only 3 left' }],
    stock: 5,
    seller_name: 'Noon Express',
    seller_code: 'SELLER1',
    delivery_eta: 'Tomorrow, 25 Dec',
    product_url: 'https://www.noon.com/uae-en/samsung-990-pro/N53829102A/p/',
    image_url: 'https://f.nooncdn.com/p/pzsku/N53829102A.jpg',
    created_at: '2026-12-10T08:30:00Z',
    updated_at: '2026-12-20T09:00:00Z',
  };
  const row = normalizeProductRow(hit, {
    page: 1,
    rankOnPage: 2,
    capturedAtUtc: '2026-12-24T00:00:00Z',
    sourceLayer: 'layer2',
  });
  for (const col of CORE_PRODUCT_COLUMNS) {
    assert.ok(Object.prototype.hasOwnProperty.call(row, col), `missing core column ${col}`);
  }
  assert.equal(row.captured_at_utc, '2026-12-24T00:00:00Z');
  assert.equal(row.page, 1);
  assert.equal(row.rank_on_page, 2);
  assert.equal(row.is_sponsored, true);
  assert.equal(row.sku, 'N53829102A');
  assert.equal(row.offer_code, 'N53829102A-1');
  assert.equal(row.brand, 'Samsung');
  assert.ok(row.name.includes('سامسونج'));
  assert.ok(row.name.includes('Samsung 990 Pro 1TB'));
  assert.equal(row.price, 299.5);
  assert.equal(row.sale_price, 249.5);
  assert.equal(row.discount_pct, 16.7);
  assert.equal(row.currency, 'AED');
  assert.equal(row.is_express, true);
  assert.equal(row.fulfillment_type, 'Express');
  assert.equal(row.rating_value, 4.7);
  assert.equal(row.rating_count, 128);
  assert.ok(row.badges_or_nudges.includes('Best Seller'));
  assert.ok(row.badges_or_nudges.includes('Only 3 left'));
  assert.equal(String(row.stock_hint), '5');
  assert.equal(row.seller_name, 'Noon Express');
  assert.equal(row.delivery_eta, 'Tomorrow, 25 Dec');
  assert.ok(row.listing_time_fields.includes('created_at'));
  assert.ok(row.listing_time_fields.includes('updated_at'));
  assert.equal(row.product_url, hit.product_url);
  assert.equal(row.image_url, hit.image_url);
  assert.equal(row.source_layer, 'layer2');

  const alt = normalizeProductRow(
    {
      sku: 'N9',
      product_title: 'Alt SSD',
      price: { regular: 100, sale: 80, currency: 'AED' },
      fulfillment: 'Market',
      seller: { name: 'Third Party Seller', code: 'S9' },
      delivery: { eta: '2026-12-28' },
      rating: { value: 4.2, count: 9 },
      ad_id: 'ad-1',
    },
    { page: 2, rankOnPage: 1, capturedAtUtc: '2026-12-24T00:00:00Z', sourceLayer: 'layer1' },
  );
  assert.equal(alt.name, 'Alt SSD');
  assert.equal(alt.price, 100);
  assert.equal(alt.sale_price, 80);
  assert.equal(alt.currency, 'AED');
  assert.equal(alt.is_express, false);
  assert.equal(alt.fulfillment_type, 'Market');
  assert.equal(alt.seller_name, 'Third Party Seller');
  assert.equal(alt.delivery_eta, '2026-12-28');
  assert.equal(alt.rating_value, 4.2);
  assert.equal(alt.rating_count, 9);
  assert.equal(alt.is_sponsored, true);
  assert.equal(alt.source_layer, 'layer1');
});

test('toUtf8BomCsv starts with BOM and escapes commas, quotes, and newlines', () => {
  const csv = toUtf8BomCsv(
    [
      { name: 'Plain', note: 'a,b', count: 1 },
      { name: 'Quote', note: 'He said "hi"', count: 'keep' },
      { name: 'Multi', note: 'line1\nline2', count: null },
      { name: 'عربي', note: undefined, count: false },
    ],
    ['name', 'note', 'count'],
  );
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.ok(csv.startsWith('\uFEFF'));
  const lines = csv.replace(/^\uFEFF/, '').trimEnd().split('\n');
  assert.equal(lines[0], 'name,note,count');
  assert.ok(lines[1].includes('a,b') && lines[1].includes('"a,b"'));
  assert.ok(csv.includes('"He said ""hi"""'));
  assert.ok(csv.includes('"line1\nline2"'));
  assert.ok(csv.includes('عربي'));
  assert.ok(csv.includes(',false'));
  assert.ok(csv.endsWith('\n'));
});

test('writeSampleWorkbook writes Products / Field_Schema / API_Usability_Matrix and reads back with exceljs', async () => {
  const dir = await makeTempDir('xlsx-');
  try {
    const xlsxPath = path.join(dir, 'sample.xlsx');
    const products = [
      normalizeProductRow(
        {
          sku: 'N1',
          offer_code: 'N1-1',
          brand: 'Samsung',
          name: 'سامسونج SSD / Samsung SSD',
          price: 299,
          sale_price: 249,
          rating_count: 10,
          is_express: true,
          created_at: '2026-12-10T08:30:00Z',
        },
        { page: 1, rankOnPage: 1, capturedAtUtc: '2026-12-24T00:00:00Z', sourceLayer: 'layer2' },
      ),
      normalizeProductRow(
        { sku: 'N2', name: 'Second SSD', price: 199, sale_price: 199 },
        { page: 1, rankOnPage: 2, capturedAtUtc: '2026-12-24T00:00:00Z', sourceLayer: 'layer2' },
      ),
    ];
    const schemaRows = scanSchema([
      { hits: [{ sku: 'N1', price: 299, created_at: '2026-12-10T08:30:00Z' }, { sku: 'N2', price: 199 }] },
    ]);
    const usabilityMatrix = [
      {
        url: 'https://www.noon.com/_svc/catalog/api/v3/u/category?page=1',
        method: 'GET',
        surface: 'category',
        layer1_ok: true,
        layer2_ok: true,
        layer3_status: 200,
        layer3_is_json: true,
        layer3_blocked: false,
        usability: 'standalone_http_ok',
        notes: '',
      },
      {
        url: 'https://www.noon.com/_svc/catalog/api/v3/u/reviews?sku=N1',
        method: 'GET',
        surface: 'reviews',
        layer1_ok: true,
        layer2_ok: true,
        layer3_status: 403,
        layer3_is_json: false,
        layer3_blocked: true,
        usability: 'browser_fetch_only',
        notes: 'http_403',
      },
    ];
    await writeSampleWorkbook(xlsxPath, { products, schemaRows, usabilityMatrix });

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(xlsxPath);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Products', 'Field_Schema', 'API_Usability_Matrix']);

    const productsSheet = wb.getWorksheet('Products');
    assert.equal(productsSheet.rowCount, 1 + products.length);
    const productHeaders = productsSheet.getRow(1).values.slice(1);
    for (const col of CORE_PRODUCT_COLUMNS) {
      assert.ok(productHeaders.includes(col), `Products header missing ${col}`);
    }
    const firstRow = productsSheet.getRow(2);
    const headerIndex = (name) => productHeaders.indexOf(name) + 1;
    assert.equal(firstRow.getCell(headerIndex('sku')).value, 'N1');
    assert.ok(String(firstRow.getCell(headerIndex('name')).value).includes('سامسونج'));
    assert.equal(firstRow.getCell(headerIndex('is_sponsored')).value, false);

    const schemaSheet = wb.getWorksheet('Field_Schema');
    assert.equal(schemaSheet.rowCount, 1 + schemaRows.length);
    const schemaHeaders = schemaSheet.getRow(1).values.slice(1);
    assert.deepEqual(schemaHeaders, [
      'path',
      'types',
      'non_null_count',
      'total_count',
      'coverage_pct',
      'is_time_field',
      'sample_value',
    ]);
    const schemaPathCol = schemaHeaders.indexOf('path') + 1;
    const schemaTimeCol = schemaHeaders.indexOf('is_time_field') + 1;
    const rowsByPath = new Map();
    for (let r = 2; r <= schemaSheet.rowCount; r += 1) {
      const row = schemaSheet.getRow(r);
      rowsByPath.set(row.getCell(schemaPathCol).value, row.getCell(schemaTimeCol).value);
    }
    assert.equal(rowsByPath.get('hits[].created_at'), true);
    assert.equal(rowsByPath.get('hits[].price'), false);

    const matrixSheet = wb.getWorksheet('API_Usability_Matrix');
    assert.equal(matrixSheet.rowCount, 1 + usabilityMatrix.length);
    const matrixHeaders = matrixSheet.getRow(1).values.slice(1);
    assert.ok(matrixHeaders.includes('usability'));
    assert.ok(matrixHeaders.includes('url'));
    const usabilityCol = matrixHeaders.indexOf('usability') + 1;
    assert.equal(matrixSheet.getRow(2).getCell(usabilityCol).value, 'standalone_http_ok');
    assert.equal(matrixSheet.getRow(3).getCell(usabilityCol).value, 'browser_fetch_only');
  } finally {
    await removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// Task 6: runExport end-to-end (Layer 2 authoritative + Layer 1 fallback)
// ---------------------------------------------------------------------------

test('runExport prefers Layer 2 category pages 1-2, generates CSV/XLSX/schema/report', async () => {
  const root = await makeTempDir('export-');
  try {
    const sanitizedDir = path.join(root, 'samples', 'sanitized');
    await fs.mkdir(sanitizedDir, { recursive: true });
    const hitPage1 = {
      sku: 'N100',
      offer_code: 'N100-1',
      brand: 'Samsung',
      name: 'سامسونج SSD 990 Pro 1TB',
      price: 299,
      sale_price: 249,
      discount_pct: 16.7,
      currency: 'AED',
      is_sponsored: true,
      is_express: true,
      fulfillment_type: 'Express',
      rating_value: 4.7,
      rating_count: 120,
      badges: ['Best Seller'],
      stock: 5,
      seller_name: 'Noon Express',
      delivery_eta: 'Tomorrow',
      product_url: 'https://www.noon.com/uae-en/samsung-990-pro/N100/p/',
      image_url: 'https://f.nooncdn.com/p/N100.jpg',
      created_at: '2026-10-01T00:00:00Z',
      delivery_date: '2026-12-25',
    };
    const hitPage2 = {
      sku: 'N200',
      offer_code: 'N200-1',
      brand: 'Crucial',
      name: 'Crucial MX4 2TB SSD',
      price: 199,
      sale_price: 199,
      currency: 'AED',
      is_express: false,
      fulfillment_type: 'Market',
      rating_value: 4.5,
      rating_count: 30,
      seller_name: 'Third Party',
      product_url: 'https://www.noon.com/uae-en/crucial-mx4/N200/p/',
    };
    await fs.writeFile(
      path.join(sanitizedDir, 'layer2-category_page1.json'),
      JSON.stringify({
        layer: 'layer2-browser-fetch',
        surface: 'category',
        page: 1,
        url: 'https://www.noon.com/_svc/catalog/api/v3/u/category?page=1',
        payload: { hits: [hitPage1], nbHits: 48, nbPages: 2, hitsPerPage: 24, server_time: '2026-12-24T12:00:00Z' },
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(sanitizedDir, 'layer2-category_page2.json'),
      JSON.stringify({
        layer: 'layer2-browser-fetch',
        surface: 'category',
        page: 2,
        url: 'https://www.noon.com/_svc/catalog/api/v3/u/category?page=2',
        payload: { hits: [hitPage2], nbHits: 48, nbPages: 2, hitsPerPage: 24 },
      }),
      'utf8',
    );
    const endpointUrl = 'https://www.noon.com/_svc/catalog/api/v3/u/category?page=1';
    await fs.writeFile(
      path.join(root, 'samples', 'audit-summary.json'),
      JSON.stringify({
        schemaVersion: 1,
        generatedAtUtc: '2026-12-24T12:00:00Z',
        targetUrl: TARGET_URL,
        context: { loggedIn: true, locale: 'en-ae', coarseCity: 'Dubai' },
        layer1: {
          surfaces: [
            {
              surface: 'category',
              page: 1,
              url: TARGET_URL,
              supportsNewArrivalsSort: true,
              sortOptions: ['Recommended', 'New Arrivals'],
            },
          ],
          endpoints: [
            {
              url: endpointUrl,
              method: 'GET',
              headers: { 'x-locale': 'en-ae' },
              postData: null,
              surface: 'category',
              page: 1,
              layer1Ok: true,
              layer2Ok: true,
            },
          ],
          samples: [],
        },
        layer2: {
          results: [
            {
              id: 'category_page1-1',
              label: 'category_page1',
              surface: 'category',
              page: 1,
              url: endpointUrl,
              method: 'GET',
              status: 200,
              ok: true,
              blocked: false,
              itemCount: 1,
              pagination: { nbHits: 48, nbPages: 2, hitsPerPage: 24 },
              timeFields: ['hits[].created_at'],
              sanitizedFile: 'sanitized/layer2-category_page1.json',
            },
            {
              id: 'category_page2-2',
              label: 'category_page2',
              surface: 'category',
              page: 2,
              url: 'https://www.noon.com/_svc/catalog/api/v3/u/category?page=2',
              method: 'GET',
              status: 200,
              ok: true,
              blocked: false,
              itemCount: 1,
              pagination: { nbHits: 48, nbPages: 2, hitsPerPage: 24 },
              timeFields: [],
              sanitizedFile: 'sanitized/layer2-category_page2.json',
            },
          ],
          skipped: [],
        },
        blockedEvents: [],
        notes: [],
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(root, 'samples', 'http-probe-results.json'),
      JSON.stringify({
        generatedAtUtc: '2026-12-24T12:05:00Z',
        results: [
          {
            url: endpointUrl,
            method: 'GET',
            surface: 'category',
            status: 200,
            isJson: true,
            blocked: false,
            layer1Ok: true,
            layer2Ok: true,
            usability: 'standalone_http_ok',
            blockReason: null,
            error: null,
          },
        ],
      }),
      'utf8',
    );

    const result = await runExport({ rootDir: root });
    assert.equal(result.productsCount, 2);
    assert.equal(result.sourceLayers.page1, 'layer2');
    assert.equal(result.sourceLayers.page2, 'layer2');
    assert.ok(result.schemaFieldCount > 0);
    assert.ok(result.timeFieldCount > 0);
    assert.equal(result.matrixRowCount, 1);

    const csvText = await fs.readFile(result.csvPath, 'utf8');
    assert.ok(csvText.startsWith('\uFEFF'));
    assert.ok(csvText.includes('N100'));
    assert.ok(csvText.includes('سامسونج'));
    assert.ok(csvText.includes('captured_at_utc'));
    assert.ok(csvText.includes('listing_time_fields'));

    const schemaJson = JSON.parse(await fs.readFile(result.schemaPath, 'utf8'));
    assert.equal(schemaJson.fieldCount, result.schemaFieldCount);
    const timeFieldPaths = schemaJson.fields.filter((f) => f.isTimeField).map((f) => f.path);
    assert.ok(timeFieldPaths.some((p) => p.includes('created_at')));
    assert.ok(timeFieldPaths.some((p) => p.includes('delivery_date')));

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(result.xlsxPath);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Products', 'Field_Schema', 'API_Usability_Matrix']);
    assert.equal(wb.getWorksheet('Products').rowCount, 1 + 2);
    assert.equal(wb.getWorksheet('Field_Schema').rowCount, 1 + result.schemaFieldCount);
    assert.equal(wb.getWorksheet('API_Usability_Matrix').rowCount, 1 + result.matrixRowCount);
    const schemaHeaders = wb.getWorksheet('Field_Schema').getRow(1).values.slice(1);
    assert.ok(schemaHeaders.includes('is_time_field'));

    const reportText = await fs.readFile(result.reportPath, 'utf8');
    assert.ok(reportText.includes('八大电商调研维度'));
    assert.ok(reportText.includes('时间维度可获取性专章'));
    assert.ok(reportText.includes('New Arrivals'));
    assert.ok(reportText.includes('standalone_http_ok'));
    assert.ok(!reportText.includes('leak@example.com'));
  } finally {
    await removeTempDir(root);
  }
});

test('runExport falls back to Layer 1 SSR when Layer 2 category is blocked and records discrepancy note', async () => {
  const root = await makeTempDir('export-fb-');
  try {
    const sanitizedDir = path.join(root, 'samples', 'sanitized');
    await fs.mkdir(sanitizedDir, { recursive: true });
    const hits = [
      {
        sku: 'N300',
        offer_code: 'N300-1',
        name: 'Fallback SSD',
        brand: 'WD',
        price: 150,
        sale_price: 120,
        currency: 'AED',
        created_at: '2026-11-01T00:00:00Z',
      },
    ];
    await fs.writeFile(
      path.join(sanitizedDir, 'ssr-category-page1.json'),
      JSON.stringify({
        kind: 'ssr',
        surface: 'category',
        page: 1,
        url: TARGET_URL,
        ssr: {
          nextData: { props: { pageProps: { catalog: { hits } } } },
        },
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(root, 'samples', 'audit-summary.json'),
      JSON.stringify({
        generatedAtUtc: '2026-12-24T12:00:00Z',
        targetUrl: TARGET_URL,
        context: { loggedIn: false, locale: 'en-ae', coarseCity: 'Dubai' },
        layer1: { surfaces: [], endpoints: [], samples: [] },
        layer2: {
          results: [
            {
              id: 'category_page1-1',
              surface: 'category',
              page: 1,
              url: 'https://www.noon.com/_svc/catalog/api/v3/u/category?page=1',
              method: 'GET',
              status: 403,
              ok: false,
              blocked: true,
              blockReason: 'http_403',
              sanitizedFile: null,
            },
          ],
          skipped: [],
        },
        blockedEvents: [
          {
            layer: 'layer2',
            surface: 'category',
            url: 'https://www.noon.com/_svc/catalog/api/v3/u/category?page=1',
            status: 403,
            reason: 'http_403',
          },
        ],
        notes: [],
      }),
      'utf8',
    );

    const result = await runExport({ rootDir: root });
    assert.equal(result.productsCount, 1);
    assert.equal(result.sourceLayers.page1, 'layer1');
    assert.equal(result.sourceLayers.page2, null);
    assert.ok(result.notes.some((n) => /fell back to Layer 1/i.test(n)));
    const csvText = await fs.readFile(result.csvPath, 'utf8');
    assert.ok(csvText.includes('N300'));
    const reportText = await fs.readFile(result.reportPath, 'utf8');
    assert.ok(reportText.includes('http_403'));
    assert.ok(reportText.includes('遇阻记录'));
  } finally {
    await removeTempDir(root);
  }
});
