import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ExcelJS from 'exceljs';

import {
  ERROR_CODES,
  NoonToolError,
  makeOkEnvelope,
  makeErrorEnvelope,
} from '../src/core/errors.mjs';
import {
  SITES,
  resolveSite,
  normalizeCategorySlug,
  normalizeSkuInput,
  normalizeSearchTargetKey,
  parseCatalogTarget,
  parseSearchInput,
} from '../src/core/site-registry.mjs';
import {
  DEFAULT_ISOLATED_PORT,
  getNoonHome,
  getChromeProfileDir,
  buildChromeLaunchArgs,
  getManagedBrowserStatus,
  resolveOrLaunchCdp,
} from '../src/core/browser-manager.mjs';
import { CdpClient } from '../src/cdp-client.mjs';
import { NoonSession, isCdpDisconnectError } from '../src/core/noon-session.mjs';
import {
  SLIM_PRODUCT_COLUMNS,
  parseFacetFilters,
  parseBrandAliasesInput,
  emitProgress,
  formatPriceDisplay,
  parseBsrInfo,
  normalizeCatalogHit,
  extractBrandFacetMap,
  extractAvailableFacets,
  summarizePdpGroups,
  compileTitleRegex,
  buildCatalogApiUrl,
  DEFAULT_SWEEP_SORTS,
  parseSortList,
  buildExactTitleRegex,
  fetchCategory,
  fetchSearch,
  fetchSuggestions,
  fetchReviews,
  fetchReviewsBatch,
  attributeReviewVariant,
  summarizeVariantBreakdown,
  fetchPdp,
  normalizePdpApiResponse,
  parseBatchSkuInputs,
  fetchPdpBatch,
  parseConditionalCouponOffer,
  extractLowStockNudgeValue,
  extractLowestPriceWindow,
  normalizeStructuredNudges,
  parseEstimatedDeliveryDate,
  classifyFulfillmentChannel,
  extractReviewDateBounds,
  flattenPdpForBatch,
  flattenReviewsBatchSku,
} from '../src/core/noon-api.mjs';
import {
  canonicalizeBrandLabel,
  normalizeBrandAliases,
  detectDataQualityWarnings,
  applyCanonicalBrands,
  annotateSharedReviewPools,
  collapseSharedReviewPools,
  dedupeProducts,
  computeQuantiles,
  computeMarketSummary,
  findNewWinners,
  RANK_BY_OPTIONS,
  rankAndLimitProducts,
} from '../src/core/analytics.mjs';
import { SnapshotStore, defaultDbPath } from '../src/core/snapshot-store.mjs';
import { exportDataToFile, trimFacetsForInline } from '../src/core/exporters.mjs';
import {
  assertAllowedImageUrl,
  detectImageFormat,
  extractImageTargets,
  downloadProductImages,
} from '../src/core/image-downloader.mjs';
import {
  BOC_CURRENCY_MAP,
  parseFxPair,
  parseBocWhpjHtml,
  fetchFxRate,
} from '../src/core/fx.mjs';

const TMP_ROOT = path.join(process.cwd(), 'tests', '.tmp-toolkit');
const REPO_ROOT = process.cwd();

async function makeTempDir(prefix = 'case-') {
  await fs.mkdir(TMP_ROOT, { recursive: true });
  return fs.mkdtemp(path.join(TMP_ROOT, prefix));
}

after(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

// Spawns a child process using regular temp files for stdio (no named pipes, works in
// sandboxed environments while still exercising real stdin/stdout child-process behavior).
async function runProcessWithFiles(args, { stdinText = '', timeoutMs = 20000, env } = {}) {
  const dir = await makeTempDir('proc-');
  const inPath = path.join(dir, 'stdin.txt');
  const outPath = path.join(dir, 'stdout.txt');
  const errPath = path.join(dir, 'stderr.txt');
  await fs.writeFile(inPath, stdinText, 'utf8');
  await fs.writeFile(outPath, '', 'utf8');
  await fs.writeFile(errPath, '', 'utf8');
  const inFd = fsSync.openSync(inPath, 'r');
  const outFd = fsSync.openSync(outPath, 'w');
  const errFd = fsSync.openSync(errPath, 'w');
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      stdio: [inFd, outFd, errFd],
      env: { ...process.env, ...(env || {}) },
      windowsHide: true,
    });
  } finally {
    fsSync.closeSync(inFd);
    fsSync.closeSync(outFd);
    fsSync.closeSync(errFd);
  }
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`Child process timed out after ${timeoutMs}ms: ${args.join(' ')}`));
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  const stdout = await fs.readFile(outPath, 'utf8');
  const stderr = await fs.readFile(errPath, 'utf8');
  await fs.rm(dir, { recursive: true, force: true });
  return { ...result, stdout, stderr };
}

// ---------------------------------------------------------------------------
// Review Focus 1 + Task 2: site registry, slug/SKU normalization, API URL builder
// ---------------------------------------------------------------------------

test('site-registry: five sites, currencies/locales, category aliases/URLs and SKU normalization', () => {
  assert.deepEqual(Object.keys(SITES).sort(), ['egypt-en', 'saudi-ar', 'saudi-en', 'uae-ar', 'uae-en']);
  assert.equal(resolveSite().site, 'uae-en');
  assert.equal(resolveSite('uae-en').currency, 'AED');
  assert.equal(resolveSite('saudi-en').currency, 'SAR');
  assert.equal(resolveSite('saudi-en').locale, 'en-sa');
  assert.equal(resolveSite('saudi-en').country, 'sa');
  assert.equal(resolveSite('egypt-en').currency, 'EGP');
  assert.equal(resolveSite('egypt-en').locale, 'en-eg');
  assert.throws(
    () => resolveSite('mars-en'),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );

  const alias = normalizeCategorySlug('data-storage');
  assert.equal(
    alias.slug,
    'electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage',
  );
  assert.equal(alias.inferredSite, null);

  const fromUrl = normalizeCategorySlug(
    'https://www.noon.com/saudi-en/electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage/?page=2',
  );
  assert.equal(fromUrl.inferredSite, 'saudi-en');
  assert.equal(
    fromUrl.slug,
    'electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage',
  );

  const custom = normalizeCategorySlug('/some/custom/category/');
  assert.equal(custom.slug, 'some/custom/category');
  assert.throws(
    () => normalizeCategorySlug('   '),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );

  const rawSku = normalizeSkuInput('N70139107V');
  assert.equal(rawSku.sku, 'N70139107V');
  assert.equal(rawSku.pdpUrl, null);
  assert.equal(rawSku.inferredSite, null);

  const urlSku = normalizeSkuInput(
    'https://www.noon.com/uae-en/nv3-4tb-ssd/N70139107V/p/?o=abc',
  );
  assert.equal(urlSku.sku, 'N70139107V');
  assert.equal(urlSku.inferredSite, 'uae-en');
  assert.ok(urlSku.pdpUrl.includes('/N70139107V/p/'));
});

test('buildCatalogApiUrl: default fulfillment=all omits facet, supports all filters and search', () => {
  const base = buildCatalogApiUrl({
    site: 'uae-en',
    slugOrSearch: 'data-storage',
    isSearch: false,
    page: 1,
  });
  assert.ok(base.startsWith('https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/electronics-and-mobiles/'));
  assert.ok(base.includes('/data-storage/?'));
  assert.ok(base.includes('ps=true'));
  assert.ok(base.includes('page=1'));
  assert.ok(base.includes('sort[by]=popularity'));
  assert.ok(!base.includes('f[fulfillment]'));

  const filtered = buildCatalogApiUrl({
    site: 'saudi-en',
    slugOrSearch: 'data-storage',
    isSearch: false,
    page: 3,
    fulfillment: 'rocket',
    sort: 'price_asc',
    newArrivals: '30_days',
    priceDrop: '365_days',
    brand: 'Samsung',
    partner: 'noon',
  });
  assert.ok(filtered.includes('page=3'));
  assert.ok(filtered.includes('f[fulfillment][]=rocket'));
  assert.ok(filtered.includes('f[new_arrivals][]=30_days'));
  assert.ok(filtered.includes('f[min_offer_price][]=365_days'));
  assert.ok(filtered.includes('f[brand][]=Samsung'));
  assert.ok(filtered.includes('f[partner][]=noon'));
  assert.ok(filtered.includes('sort[by]=price'));
  assert.ok(filtered.includes('sort[dir]=asc'));

  const search = buildCatalogApiUrl({
    site: 'egypt-en',
    isSearch: true,
    query: 'ssd 1tb',
    page: 2,
    fulfillment: 'express',
  });
  assert.ok(search.startsWith('https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search/?'));
  assert.ok(search.includes('q=ssd%201tb'));
  assert.ok(search.includes('page=2'));
  assert.ok(search.includes('f[fulfillment][]=express'));

  assert.throws(
    () => buildCatalogApiUrl({ site: 'uae-en', slugOrSearch: 'data-storage', fulfillment: 'teleport' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.throws(
    () => buildCatalogApiUrl({ site: 'uae-en', slugOrSearch: 'data-storage', newArrivals: '99_days' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
});

test('envelopes: ok and structured error envelopes', () => {
  const ok = makeOkEnvelope({ command: 'doctor', site: 'uae-en' }, { hello: 'world' });
  assert.deepEqual(ok, {
    ok: true,
    meta: { command: 'doctor', site: 'uae-en' },
    data: { hello: 'world' },
    error: null,
  });
  const err = new NoonToolError(ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED, 'blocked', 'verify manually', { status: 403 });
  const envelope = makeErrorEnvelope({ command: 'category' }, err);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.data, null);
  assert.equal(envelope.error.code, 'WAF_OR_CAPTCHA_BLOCKED');
  assert.equal(envelope.error.remediation, 'verify manually');
  assert.deepEqual(envelope.error.details, { status: 403 });
});

// ---------------------------------------------------------------------------
// Review Focus 2: isolated port 9333 & loopback safety
// ---------------------------------------------------------------------------

test('browser-manager: isolated port 9333, <NOON_HOME>/chrome-profile, no --no-proxy-server, non-loopback rejected', async () => {
  assert.equal(DEFAULT_ISOLATED_PORT, 9333);
  assert.equal(getNoonHome('/tmp/noon-home'), '/tmp/noon-home');
  assert.equal(getChromeProfileDir('/tmp/noon-home'), path.join('/tmp/noon-home', 'chrome-profile'));

  const args = buildChromeLaunchArgs({
    profileDir: 'C:\\noon-home\\chrome-profile',
    port: 9333,
  });
  assert.ok(args.includes('--user-data-dir=C:\\noon-home\\chrome-profile'));
  assert.ok(args.includes('--remote-debugging-port=9333'));
  assert.ok(args.includes('--no-first-run'));
  assert.ok(args.includes('--no-default-browser-check'));
  assert.ok(!args.some((a) => /--no-proxy-server/i.test(a)));
  assert.ok(!args.some((a) => /--proxy-server/i.test(a)));

  const withProxy = buildChromeLaunchArgs({
    profileDir: '/tmp/profile',
    port: 9334,
    startUrl: 'https://www.noon.com/uae-en/',
    proxyServer: 'http://127.0.0.1:17897',
  });
  assert.ok(withProxy.includes('--proxy-server=http://127.0.0.1:17897'));
  assert.ok(withProxy.includes('https://www.noon.com/uae-en/'));
  assert.ok(!withProxy.some((a) => /--no-proxy-server/i.test(a)));

  await assert.rejects(
    async () => resolveOrLaunchCdp({ ws: 'ws://example.com:9222/devtools/browser/x' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  await assert.rejects(
    async () => resolveOrLaunchCdp({ ws: 'http://127.0.0.1:9222/devtools/browser/x' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  const wsResolved = await resolveOrLaunchCdp({ ws: 'ws://localhost:9333/devtools/browser/mock' });
  assert.equal(wsResolved.source, 'cdp-ws');
  assert.equal(wsResolved.autoLaunched, false);
  assert.equal(wsResolved.port, 9333);
});

// ---------------------------------------------------------------------------
// Review Focus 3 + Task 4: NoonSession cross-site switch, header cache, FIFO, WAF stop
// ---------------------------------------------------------------------------

const MOCK_SITE_HEADERS = {
  'uae-en': {
    'x-locale': 'en-ae',
    'x-mp-country': 'ae',
    'x-ecom-zonecode': 'uae-zone',
    'x-rocket-enabled': 'true',
    'x-platform': 'web',
  },
  'saudi-en': {
    'x-locale': 'en-sa',
    'x-mp-country': 'sa',
    'x-ecom-zonecode': 'saudi-zone',
    'x-platform': 'web',
  },
  'egypt-en': {
    'x-locale': 'en-eg',
    'x-mp-country': 'eg',
    'x-ecom-zonecode': 'egypt-zone',
    'x-platform': 'web',
  },
};

function createMockCdpClient(state) {
  const listeners = new Map();
  const emit = (method, params) => {
    const handlers = listeners.get(method);
    if (!handlers) return;
    for (const handler of Array.from(handlers)) handler(params, undefined);
  };
  return {
    connected: false,
    async connect() {
      this.connected = true;
    },
    on(method, handler) {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(handler);
      return () => listeners.get(method)?.delete(handler);
    },
    async send(method, params = {}) {
      if (method === 'Target.createTarget') return { targetId: 'mock-tab-1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'mock-session-1' };
      if (method === 'Target.closeTarget') {
        state.closedTargets.push(params.targetId);
        return { success: true };
      }
      if (method === 'Network.enable' || method === 'Page.enable' || method === 'Runtime.enable') {
        return {};
      }
      if (method === 'Page.navigate') {
        const url = params.url;
        state.navigations.push(url);
        const match = url.match(/noon\.com\/([^/]+)\//);
        const site = match ? match[1] : 'uae-en';
        state.currentSite = site;
        const headers = {
          ...(MOCK_SITE_HEADERS[site] || MOCK_SITE_HEADERS['uae-en']),
          cookie: 'secret-cookie-value',
          authorization: 'Bearer secret-token',
        };
        setTimeout(() => {
          state.navSeq += 1;
          emit('Network.requestWillBeSent', {
            requestId: `req-${state.navSeq}`,
            request: {
              url: `https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/${site}/?ps=true`,
              method: 'GET',
              headers,
            },
          });
          emit('Page.loadEventFired', { timestamp: Date.now() / 1000 });
        }, 2);
        return { frameId: 'frame-1' };
      }
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression || '');
        if (expression.includes('document.documentElement')) {
          const site = state.currentSite || 'uae-en';
          return {
            result: {
              type: 'object',
              value: {
                lang: site === 'saudi-en' ? 'en-sa' : site === 'egypt-en' ? 'en-eg' : 'en-ae',
                hasSignIn: false,
                hasSignOut: true,
                coarseCity:
                  site === 'saudi-en' ? 'Riyadh' : site === 'egypt-en' ? 'Cairo' : 'Dubai',
              },
            },
          };
        }
        if (expression.includes('fetch(spec.url, init)')) {
          const specMatch = expression.match(/const spec = (\{[^\n]+\});/);
          const initMatch = expression.match(/const init = (\{[^\n]+\});/);
          const spec = JSON.parse(specMatch[1]);
          const init = JSON.parse(initMatch[1]);
          state.fetchCalls.push({
            url: spec.url,
            method: spec.method,
            headers: init.headers,
            body: init.body,
            at: Date.now(),
          });
          if (state.blockAll || spec.url.includes('blockme')) {
            const body = '<html><body>Access Denied Reference #18.abc. Akamai</body></html>';
            return {
              result: {
                type: 'object',
                value: {
                  ok: false,
                  status: 403,
                  url: spec.url,
                  contentType: 'text/html',
                  byteLength: body.length,
                  elapsedMs: 4,
                  truncated: false,
                  text: body,
                  error: null,
                },
              },
            };
          }
          const payload = {
            hits: [{ sku: 'N1', name: 'Test SSD', price: 100, sale_price: 90 }],
            nbHits: 1,
            nbPages: 1,
            user: { email: 'private@example.com' },
          };
          const text = JSON.stringify(payload);
          return {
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
          };
        }
        return { result: { type: 'undefined' } };
      }
      return {};
    },
    async openWorkingTab() {
      return { targetId: 'mock-tab-1', sessionId: 'mock-session-1' };
    },
    async closeWorkingTab(targetId) {
      state.closedTargets.push(targetId);
    },
    async close() {
      state.closedClient = true;
      this.connected = false;
    },
  };
}

test('Review Focus 3: NoonSession switches UAE->Saudi->Egypt, caches headers, sanitizes, serializes FIFO and stops on WAF', async () => {
  const state = {
    currentSite: 'uae-en',
    navigations: [],
    fetchCalls: [],
    closedTargets: [],
    closedClient: false,
    navSeq: 0,
    blockAll: false,
  };
  const session = new NoonSession({
    cdpOptions: { ws: 'ws://127.0.0.1:9333/devtools/browser/mock', navigationSettleMs: 5 },
    minIntervalMs: 10,
    clientFactory: () => createMockCdpClient(state),
  });
  assert.ok(session.minIntervalMs >= 1500, 'min throttle must be clamped to >= 1500ms');

  await session.connect();
  try {
    const uaeCtx = await session.ensureSiteContext('uae-en');
    assert.equal(uaeCtx.currency, 'AED');
    assert.equal(uaeCtx.cachedHeaders['x-locale'], 'en-ae');
    assert.equal(uaeCtx.cachedHeaders['x-mp-country'], 'ae');
    assert.equal(uaeCtx.cachedHeaders['x-ecom-zonecode'], 'uae-zone');
    assert.equal(uaeCtx.coarseCity, 'Dubai');
    assert.equal(uaeCtx.loggedInGuess, true);

    const saudiCtx = await session.ensureSiteContext('saudi-en');
    assert.equal(saudiCtx.currency, 'SAR');
    assert.equal(saudiCtx.locale, 'en-sa');
    assert.equal(saudiCtx.cachedHeaders['x-locale'], 'en-sa');
    assert.equal(saudiCtx.cachedHeaders['x-mp-country'], 'sa');
    assert.equal(saudiCtx.cachedHeaders['x-ecom-zonecode'], 'saudi-zone');
    assert.equal(saudiCtx.coarseCity, 'Riyadh');

    const egyptCtx = await session.ensureSiteContext('egypt-en');
    assert.equal(egyptCtx.currency, 'EGP');
    assert.equal(egyptCtx.cachedHeaders['x-locale'], 'en-eg');
    assert.equal(egyptCtx.cachedHeaders['x-mp-country'], 'eg');
    assert.equal(egyptCtx.cachedHeaders['x-ecom-zonecode'], 'egypt-zone');

    assert.deepEqual(state.navigations, [
      'https://www.noon.com/uae-en/',
      'https://www.noon.com/saudi-en/',
      'https://www.noon.com/egypt-en/',
    ]);

    // Calling UAE switches the working tab back and caches the UAE headers.
    const uaeResult = await session.fetchApiJson({
      site: 'uae-en',
      url: 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search/?q=ssd',
      headers: { Cookie: 'should-not-replay', Authorization: 'Bearer nope', 'x-custom': 'ok' },
    });
    assert.equal(state.navigations[3], 'https://www.noon.com/uae-en/');
    assert.equal(uaeResult.siteContext.currency, 'AED');
    assert.equal(uaeResult.data.user.email, '[REDACTED]');
    const uaeFetch = state.fetchCalls[0];
    assert.equal(uaeFetch.headers['x-locale'], 'en-ae');
    assert.equal(uaeFetch.headers['x-mp-country'], 'ae');
    assert.equal(uaeFetch.headers['x-ecom-zonecode'], 'uae-zone');
    assert.equal(uaeFetch.headers['x-custom'], 'ok');
    assert.equal(uaeFetch.headers.cookie, undefined);
    assert.equal(uaeFetch.headers.authorization, undefined);
    assert.ok(!JSON.stringify(uaeFetch.headers).includes('secret-cookie-value'));
    assert.ok(!JSON.stringify(uaeFetch.headers).includes('secret-token'));

    // Concurrent calls must run FIFO in call order.
    const beforeFifo = state.fetchCalls.length;
    const [r1, r2] = await Promise.all([
      session.fetchApiJson({ site: 'uae-en', url: 'https://www.noon.com/_vs/fifo-1' }),
      session.fetchApiJson({ site: 'uae-en', url: 'https://www.noon.com/_vs/fifo-2' }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(state.fetchCalls.length, beforeFifo + 2);
    assert.ok(state.fetchCalls[beforeFifo].url.endsWith('/_vs/fifo-1'));
    assert.ok(state.fetchCalls[beforeFifo + 1].url.endsWith('/_vs/fifo-2'));
    const gap = state.fetchCalls[beforeFifo + 1].at - state.fetchCalls[beforeFifo].at;
    assert.ok(gap >= 1400, `expected >=1500ms throttle between requests, got ${gap}ms`);

    // WAF/block response stops immediately with structured error.
    state.blockAll = true;
    await assert.rejects(
      async () => session.fetchApiJson({ site: 'uae-en', url: 'https://www.noon.com/_vs/blockme' }),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
    );
  } finally {
    await session.close();
  }
  assert.ok(state.closedTargets.includes('mock-tab-1'));
  assert.equal(state.closedClient, true);
  assert.equal(state.navigations.length >= 4, true);
});

// ---------------------------------------------------------------------------
// Review Focus 4 + Task 5/6: normalization, API fetchers, ad separation & analytics
// ---------------------------------------------------------------------------

test('noon-api: parseBsrInfo and normalizeCatalogHit produce all canonical slim columns', () => {
  assert.deepEqual(
    parseBsrInfo({
      best_seller_rank: '#16',
      nudges: [{ text: '#16 in Internal Solid State Drives' }],
    }),
    {
      best_seller_rank: '#16',
      bsr_numeric: 16,
      bsr_category: 'Internal Solid State Drives',
    },
  );
  assert.deepEqual(parseBsrInfo({ nudges: [{ text: '#4 in USB Flash Drives' }] }), {
    best_seller_rank: '#4',
    bsr_numeric: 4,
    bsr_category: 'USB Flash Drives',
  });
  assert.deepEqual(parseBsrInfo({}), {
    best_seller_rank: null,
    bsr_numeric: null,
    bsr_category: null,
  });

  const hit = {
    sku: 'N53426768A',
    catalog_sku: 'N53426768A',
    sku_config: 'N53426768A',
    offer_code: 'offer-1',
    brand: 'Samsung',
    brand_code: 'samsung',
    name: '4TB 870 EVO SSD',
    price: 5999,
    sale_price: 2760,
    best_price: { tag_v2: { best_price: 2660 } },
    is_ad: true,
    flags: ['rocket', 'nano'],
    stock: 1,
    deal_tag: { text: 'Mega Deal' },
    nudges: [{ text: '#16 in Internal Solid State Drives' }],
    product_rating: { value: 3.9, count: 241 },
    best_seller_rank: '#16',
    is_bestseller: false,
    store_name: 'Linglong Technology',
    partner_ratings_sellerlab: { partner_rating: 4.3, positive_seller_rating: 87, num_of_rating: 135 },
    estimated_delivery_date: 'GET IN <b>1 HR 30 MINS</b>',
    pdp_url: '/4tb-870-evo/N53426768A/p/?o=offer-1',
    image_url: 'https://f.nooncdn.com/p/x.jpg',
  };
  const row = normalizeCatalogHit(hit, {
    site: 'uae-en',
    currency: 'AED',
    page: 1,
    rankOnPage: 2,
    capturedAtUtc: '2026-12-24T00:00:00Z',
  });
  for (const col of SLIM_PRODUCT_COLUMNS) {
    assert.ok(Object.prototype.hasOwnProperty.call(row, col), `missing column ${col}`);
  }
  assert.equal(row.site, 'uae-en');
  assert.equal(row.currency, 'AED');
  assert.equal(row.page, 1);
  assert.equal(row.rank_on_page, 2);
  assert.equal(row.is_sponsored, true);
  assert.equal(row.bsr_numeric, 16);
  assert.equal(row.bsr_category, 'Internal Solid State Drives');
  assert.equal(row.seller_name, 'Linglong Technology');
  assert.equal(row.seller_rating, 4.3);
  assert.equal(row.seller_positive_pct, 87);
  assert.equal(row.seller_rating_count, 135);
  assert.equal(row.best_price, 2660);
  assert.equal(row.discount_pct, 53.99);
  assert.equal(row.is_express, true);
  assert.equal(row.fulfillment_type, 'rocket');
  assert.equal(row.delivery_eta, 'GET IN 1 HR 30 MINS');
  assert.equal(row.rating_value, 3.9);
  assert.equal(row.rating_count, 241);
  assert.equal(row.deal_tag, 'Mega Deal');
  assert.ok(row.badges_or_nudges.includes('#16 in Internal Solid State Drives'));
  assert.ok(row.product_url.startsWith('https://www.noon.com/uae-en/'));
  assert.ok(row.product_url.includes('/p/'));
});

test('noon-api: category/search/suggest/reviews/pdp fetchers call expected endpoints and normalize results', async () => {
  const calls = [];
  const mockSession = {
    async fetchApiJson({ site, url, method, headers, body }) {
      calls.push({ site, url, method, headers, body });
      if (url.includes('/search/')) {
        return {
          data: {
            hits: [
              { sku: 'N1', name: 'Organic SSD', brand: 'Samsung', price: 200, sale_price: 150, is_ad: false },
              { sku: 'N1', name: 'Ad SSD', brand: 'Samsung', price: 200, sale_price: 150, is_ad: true },
              { sku: 'N2', name: 'Second SSD', brand: 'Apple', price: 100, sale_price: 100, is_ad: false },
            ],
            nbHits: 2,
            nbPages: 1,
            facets: [{ code: 'brand', name: 'Brand', data: [] }],
            breadcrumbs: [{ name: 'Home', code: '' }],
          },
        };
      }
      if (url.includes('/u/electronics-and-mobiles/')) {
        return {
          data: {
            hits: [
              { sku: 'N1', name: 'Organic SSD', brand: 'Samsung', price: 200, sale_price: 150, is_ad: false },
              { sku: 'N1', name: 'Ad SSD', brand: 'Samsung', price: 200, sale_price: 150, is_ad: true },
              { sku: 'N2', name: 'Second SSD', brand: 'Apple', price: 100, sale_price: 100, is_ad: false },
            ],
            nbHits: 60,
            nbPages: 2,
          },
        };
      }
      if (url.includes('/suggestions')) {
        return { data: { suggestions: [{ query: 'ssd 1tb' }, { query: 'ssd 2tb' }, 'ssd samsung'] } };
      }
      if (url.includes('/images-list')) {
        return {
          data: {
            totalCount: 2,
            images: [
              {
                id: 'r1',
                sku: 'N1',
                rating: 5,
                title: 'Great',
                comment: 'ممتاز',
                commentTranslation: 'Excellent',
                language: 'ar',
                updatedAt: '2026-12-01T00:00:00Z',
                helpfulCount: 3,
                isVerifiedPurchase: true,
                productGroupVariant: [{ name: 'Storage Capacity', value: '1 TB' }],
              },
            ],
          },
        };
      }
      if (url.includes('/ai-summary/get')) {
        return { data: { showSummary: true, reviewsSummary: 'Fast and reliable.' } };
      }
      if (url.includes('/pdp/carousels')) {
        return {
          data: {
            same_brand: {
              hits: [
                {
                  sku: 'C1',
                  name: 'Competitor SSD',
                  brand: 'Samsung',
                  price: 199,
                  sale_price: 179,
                  deal_expires: '2026-12-24T23:59:59Z',
                },
              ],
            },
            other_brands: { hits: [] },
            sponsored: { hits: [] },
            vertical_sponsored: { hits: [] },
          },
        };
      }
      throw new Error(`unexpected URL ${url}`);
    },
    async loadPageSnapshot({ site, url }) {
      return {
        site,
        url,
        title: 'Kingston NV3 SSD - Noon',
        ldJson: [
          {
            '@type': 'Product',
            name: 'Kingston NV3 1TB SSD',
            description: 'Fast NVMe SSD',
            sku: 'N70139107V',
            brand: { '@type': 'Brand', name: 'Kingston' },
            manufacturer: { name: 'Kingston' },
            model: 'SNV3S/1000G',
            color: 'Blue',
            image: ['https://f.nooncdn.com/p/a.jpg'],
            additionalProperty: [
              { name: 'Storage Capacity', value: '1 TB' },
              { name: 'Interface', value: 'PCIe Gen 4' },
            ],
            aggregateRating: { ratingValue: 4.7, reviewCount: 50, bestRating: 5 },
            offers: {
              price: 2100,
              priceCurrency: 'AED',
              validFrom: '2026-12-24T00:00:00Z',
              priceValidUntil: '2026-12-24T23:59:59.999Z',
              availability: 'https://schema.org/InStock',
              seller: { name: 'LUXENTRA STORE' },
              priceSpecification: { price: 2245, priceCurrency: 'AED' },
            },
            review: [{ datePublished: '2026-01-10T00:00:00Z' }, { datePublished: '2026-03-10T00:00:00Z' }],
          },
        ],
        otherOffersCount: 4,
        otherOffersText: '4 other sellers',
        capturedNetworkJson: [{ url: 'https://www.noon.com/_vs/x', data: {} }],
      };
    },
  };

  const category = await fetchCategory(mockSession, {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    pages: 1,
    excludeAds: true,
    dedupe: true,
    newArrivals: '30_days',
  });
  assert.equal(category.site, 'uae-en');
  assert.equal(category.currency, 'AED');
  assert.equal(category.rawRowCount, 3);
  assert.equal(category.adCount, 1);
  assert.equal(category.uniqueSkuCount, 2);
  assert.equal(category.items.length, 2);
  assert.ok(category.items.every((item) => !item.is_sponsored));
  assert.equal(category.nbHits, 60);
  assert.equal(category.nbPages, 2);
  assert.ok(calls[0].url.includes('/u/electronics-and-mobiles/'));
  assert.ok(calls[0].url.includes('f[new_arrivals][]=30_days'));
  assert.ok(!calls[0].url.includes('f[fulfillment]'));

  const search = await fetchSearch(mockSession, { site: 'saudi-en', query: 'ssd', pages: 1 });
  assert.equal(search.site, 'saudi-en');
  assert.equal(search.currency, 'SAR');
  assert.equal(search.rawRowCount, 3);
  assert.equal(search.items.length, 3);
  assert.equal(search.nbHits, 2);

  const suggest = await fetchSuggestions(mockSession, { site: 'egypt-en', query: 'ssd' });
  assert.equal(suggest.currency, 'EGP');
  assert.deepEqual(suggest.suggestions, ['ssd 1tb', 'ssd 2tb', 'ssd samsung']);

  const reviews = await fetchReviews(mockSession, {
    site: 'uae-en',
    sku: 'N70139107V',
    mode: 'images',
    ratings: '1,2,3',
    verifiedOnly: true,
    withAiSummary: true,
  });
  assert.equal(reviews.reviews.length, 1);
  assert.equal(reviews.reviews[0].commentTranslation, 'Excellent');
  assert.equal(reviews.reviews[0].isVerifiedPurchase, true);
  assert.equal(reviews.aiSummary.reviewsSummary, 'Fast and reliable.');
  const reviewCall = calls.find((c) => c.url.includes('/images-list'));
  assert.equal(reviewCall.method, 'POST');
  const reviewBody = JSON.parse(reviewCall.body);
  assert.equal(reviewBody.sku, 'N70139107V');
  assert.deepEqual(reviewBody.ratings, [1, 2, 3]);
  assert.equal(reviewBody.verifiedPurchase, true);
  assert.equal(reviewBody.sortFilter, 'time');
  assert.equal(reviewBody.grouped, true);

  const pdp = await fetchPdp(mockSession, { site: 'uae-en', skuOrUrl: 'N70139107V' });
  assert.equal(pdp.sku, 'N70139107V');
  assert.equal(pdp.brand, 'Kingston');
  assert.equal(pdp.specifications['Storage Capacity'], '1 TB');
  assert.equal(pdp.offers.price, 2100);
  assert.equal(pdp.offers.validFrom, '2026-12-24T00:00:00Z');
  assert.equal(pdp.offers.priceValidUntil, '2026-12-24T23:59:59.999Z');
  assert.equal(pdp.earliestReviewDate, '2026-01-10T00:00:00Z');
  assert.equal(pdp.otherOffersCount, 4);
  assert.equal(pdp.carousels.same_brand.length, 1);
  assert.equal(pdp.carousels.same_brand[0].deal_expires, '2026-12-24T23:59:59Z');
});

test('Review Focus 4: analytics never double-counts ad-overlapping SKUs in brand/seller/price stats and new winners', () => {
  const items = [
    {
      sku: 'S1', brand: 'Samsung', name: 'S1', price: 200, sale_price: 100, is_sponsored: false,
      is_express: true, fulfillment_type: 'rocket', rating_value: 4.8, rating_count: 50,
      bsr_numeric: 10, stock: 3, seller_name: 'NoonExpress', discount_pct: 50,
    },
    {
      sku: 'S1', brand: 'Samsung', name: 'S1 ad duplicate', price: 200, sale_price: 200,
      is_sponsored: true, rating_value: 4.8, rating_count: 50, bsr_numeric: 10, stock: 5,
      seller_name: 'AdSeller',
    },
    {
      sku: 'S2', brand: 'Samsung', name: 'S2', price: 50, sale_price: 50, is_sponsored: false,
      is_express: false, fulfillment_type: 'marketplace', rating_value: 4.2, rating_count: 10,
      bsr_numeric: 25, stock: 10, seller_name: 'SellerB',
    },
    {
      sku: 'S2', brand: 'Samsung', name: 'S2 duplicate', price: 50, sale_price: 50,
      is_sponsored: false, is_express: false, fulfillment_type: 'marketplace', rating_value: 4.2,
      rating_count: 10, bsr_numeric: 25, stock: 10, seller_name: 'SellerB',
    },
    {
      sku: 'S3', brand: 'Apple', name: 'S3', price: 300, sale_price: 250, is_sponsored: false,
      is_express: false, fulfillment_type: 'marketplace', rating_value: 3.5, rating_count: 5,
      bsr_numeric: null, stock: 2, seller_name: 'NoonExpress',
    },
    {
      sku: 'S4', brand: 'Apple', name: 'S4 ad', price: 100, sale_price: 100, is_sponsored: true,
      is_express: false, fulfillment_type: 'express', rating_value: 4.9, rating_count: 100,
      bsr_numeric: 1, stock: 20, seller_name: 'AdSeller2',
    },
  ];

  const withAds = dedupeProducts(items, { excludeAds: false });
  assert.equal(withAds.rawCount, 6);
  assert.equal(withAds.adCount, 2);
  assert.equal(withAds.duplicateCount, 2);
  assert.equal(withAds.uniqueSkuCount, 4);
  assert.equal(withAds.items.find((i) => i.sku === 'S1').is_sponsored, false);

  const organicOnly = dedupeProducts(items, { excludeAds: true });
  assert.equal(organicOnly.items.length, 3);
  assert.ok(organicOnly.items.every((i) => !i.is_sponsored));
  assert.equal(organicOnly.duplicateCount, 1);

  const catalog = { site: 'uae-en', currency: 'AED', targetKey: 'data-storage', sourceType: 'category', nbHits: 60, pagesFetched: 1, items };
  const summary = computeMarketSummary(catalog);
  assert.equal(summary.rawRowCount, 6);
  assert.equal(summary.adCount, 2);
  assert.equal(summary.adSharePct, 33.33);
  assert.equal(summary.organicUniqueSkuCount, 3);
  assert.equal(summary.brandShareTop10[0].brand, 'Samsung');
  assert.equal(summary.brandShareTop10[0].count, 2);
  assert.equal(summary.brandShareTop10[0].sharePct, 66.67);
  assert.equal(summary.brandShareTop10[1].brand, 'Apple');
  assert.equal(summary.brandShareTop10[1].sharePct, 33.33);
  assert.equal(summary.sellerShareTop10[0].seller_name, 'NoonExpress');
  assert.equal(summary.sellerShareTop10[0].count, 2);
  assert.equal(summary.priceQuantiles.count, 3);
  assert.equal(summary.priceQuantiles.min, 50);
  assert.equal(summary.priceQuantiles.median, 100);
  assert.equal(summary.priceQuantiles.max, 250);
  assert.equal(summary.bsrCoverage.withBsr, 2);
  assert.equal(summary.bsrCoverage.topRanked[0].sku, 'S1');
  assert.equal(summary.lowStock.count, 2);
  assert.equal(summary.ratingStats.avgRating, 4.17);

  const quantiles = computeQuantiles([10, 20, 30, 40]);
  assert.equal(quantiles.count, 4);
  assert.equal(quantiles.min, 10);
  assert.equal(quantiles.median, 25);
  assert.equal(quantiles.mean, 25);
  assert.deepEqual(computeQuantiles([]), {
    count: 0, min: null, p25: null, median: null, p75: null, max: null, mean: null,
  });

  const winners = findNewWinners(catalog, { limit: 10 });
  assert.deepEqual(winners.winners.map((w) => w.sku), ['S1', 'S2', 'S3']);
  assert.ok(winners.winners.every((w) => !w.is_sponsored));
  const filtered = findNewWinners(catalog, { minRating: 4.5, limit: 10 });
  assert.deepEqual(filtered.winners.map((w) => w.sku), ['S1']);
});

// ---------------------------------------------------------------------------
// Review Focus 5: real node:sqlite SnapshotStore save/list/diff/history/90-day sellers
// ---------------------------------------------------------------------------

function makeSlim(overrides) {
  const base = {};
  for (const col of SLIM_PRODUCT_COLUMNS) base[col] = null;
  return { ...base, captured_at_utc: '2026-12-01T00:00:00Z', site: 'uae-en', currency: 'AED', ...overrides };
}

test('Review Focus 5: real node:sqlite SnapshotStore save T1/T2, list, diff, first-seen and 90-day seller history', async () => {
  const dir = await makeTempDir('sqlite-');
  const dbPath = path.join(dir, 'snapshots.sqlite');
  const store = new SnapshotStore(dbPath);
  assert.equal(store.dbPath, path.resolve(dbPath));

  const t1 = '2026-12-01T00:00:00Z';
  const t2 = '2026-12-11T00:00:00Z';
  const t1Items = [
    makeSlim({
      captured_at_utc: t1, page: 1, rank_on_page: 1, sku: 'S1', catalog_sku: 'S1', offer_code: 'O1',
      brand: 'Samsung', name: 'Product One', price: 200, sale_price: 150, best_price: 149,
      discount_pct: 25, rating_value: 4.5, rating_count: 100, best_seller_rank: '#20',
      bsr_numeric: 20, bsr_category: 'SSDs', stock: 10, seller_name: 'SellerA',
      fulfillment_type: 'express', is_express: true, product_url: 'https://www.noon.com/uae-en/x/S1/p/',
      image_url: 'https://f.nooncdn.com/S1.jpg',
    }),
    makeSlim({
      captured_at_utc: t1, page: 1, rank_on_page: 2, sku: 'S2', catalog_sku: 'S2', offer_code: 'O2',
      brand: 'Apple', name: 'Product Two', price: 120, sale_price: 100, rating_value: 4.0,
      rating_count: 10, best_seller_rank: '#50', bsr_numeric: 50, bsr_category: 'SSDs',
      stock: 5, seller_name: 'SellerB', fulfillment_type: 'marketplace',
    }),
    makeSlim({
      captured_at_utc: t1, page: 1, rank_on_page: 3, sku: 'S3', catalog_sku: 'S3', offer_code: 'O3',
      brand: 'Sony', name: 'Product Three', price: 80, sale_price: 80, rating_value: 4.1,
      rating_count: 5, stock: 20, seller_name: 'SellerC',
    }),
  ];
  const save1 = store.saveSnapshot({
    site: 'uae-en',
    currency: 'AED',
    sourceType: 'category',
    targetKey: 'data-storage',
    fulfillmentFilter: 'all',
    params: { pages: 1, newArrivals: '30_days' },
    nbHits: 60,
    nbPages: 2,
    pagesFetched: 1,
    items: t1Items,
    capturedAtUtc: t1,
    earliestReviewMap: { S1: '2026-01-15T00:00:00Z' },
  });
  assert.equal(save1.runId, 1);
  assert.equal(save1.rowCount, 3);
  assert.equal(save1.uniqueSkuCount, 3);
  assert.equal(save1.adCount, 0);
  assert.equal(save1.firstSeenNewCount, 3);

  const t2Items = [
    makeSlim({
      captured_at_utc: t2, page: 1, rank_on_page: 1, sku: 'S1', catalog_sku: 'S1', offer_code: 'O1b',
      brand: 'Samsung', name: 'Product One', price: 200, sale_price: 130, best_price: 129,
      discount_pct: 35, rating_value: 4.6, rating_count: 130, best_seller_rank: '#8',
      bsr_numeric: 8, bsr_category: 'SSDs', stock: 3, seller_name: 'SellerD',
      fulfillment_type: 'express', is_express: true,
    }),
    // Ad duplicate for S1 must not override the organic listing in diff/history.
    makeSlim({
      captured_at_utc: t2, page: 1, rank_on_page: 2, sku: 'S1', catalog_sku: 'S1', offer_code: 'O1ad',
      brand: 'Samsung', name: 'Product One Ad', price: 200, sale_price: 130,
      is_sponsored: true, rating_value: 4.6, rating_count: 130, bsr_numeric: 8,
      stock: 3, seller_name: 'AdSeller',
    }),
    makeSlim({
      captured_at_utc: t2, page: 1, rank_on_page: 3, sku: 'S2', catalog_sku: 'S2', offer_code: 'O2',
      brand: 'Apple', name: 'Product Two', price: 110, sale_price: 90, rating_value: 4.0,
      rating_count: 12, best_seller_rank: '#45', bsr_numeric: 45, bsr_category: 'SSDs',
      stock: 8, seller_name: 'SellerB', fulfillment_type: 'marketplace',
    }),
    makeSlim({
      captured_at_utc: t2, page: 1, rank_on_page: 4, sku: 'S4', catalog_sku: 'S4', offer_code: 'O4',
      brand: 'Samsung', name: 'Product Four', price: 500, sale_price: 450, rating_value: 4.2,
      rating_count: 2, best_seller_rank: '#100', bsr_numeric: 100, bsr_category: 'SSDs',
      stock: 2, seller_name: 'SellerX',
    }),
  ];
  const save2 = store.saveSnapshot({
    site: 'uae-en',
    currency: 'AED',
    sourceType: 'category',
    targetKey: 'data-storage',
    fulfillmentFilter: 'all',
    params: { pages: 1, newArrivals: '30_days' },
    nbHits: 65,
    nbPages: 2,
    pagesFetched: 1,
    items: t2Items,
    capturedAtUtc: t2,
    earliestReviewMap: { S1: '2026-02-01T00:00:00Z', S4: '2026-11-01T00:00:00Z' },
  });
  assert.equal(save2.runId, 2);
  assert.equal(save2.rowCount, 4);
  assert.equal(save2.uniqueSkuCount, 3);
  assert.equal(save2.adCount, 1);
  assert.equal(save2.firstSeenNewCount, 1);

  const runs = store.listSnapshots({ site: 'uae-en', targetKey: 'data-storage' });
  assert.equal(runs.length, 2);
  assert.equal(runs[0].runId, 2);
  assert.equal(runs[0].captured_at_utc, t2);
  assert.equal(runs[1].runId, 1);

  const diff = store.diffSnapshots({ site: 'uae-en', targetKey: 'data-storage' });
  assert.equal(diff.fromRunId, 1);
  assert.equal(diff.toRunId, 2);
  assert.deepEqual(diff.newSkus.map((r) => r.sku), ['S4']);
  assert.deepEqual(diff.droppedSkus.map((r) => r.sku), ['S3']);
  const priceS1 = diff.priceChanges.find((r) => r.sku === 'S1');
  assert.equal(priceS1.fromPrice, 150);
  assert.equal(priceS1.toPrice, 130);
  assert.equal(priceS1.delta, -20);
  const priceS2 = diff.priceChanges.find((r) => r.sku === 'S2');
  assert.equal(priceS2.delta, -10);
  const bsrS1 = diff.bsrMovers.find((r) => r.sku === 'S1');
  assert.equal(bsrS1.fromBsr, 20);
  assert.equal(bsrS1.toBsr, 8);
  assert.equal(bsrS1.delta, -12);
  assert.equal(bsrS1.improved, true);
  const velS1 = diff.ratingVelocity.find((r) => r.sku === 'S1');
  assert.equal(velS1.deltaCount, 30);
  assert.equal(velS1.daysBetween, 10);
  assert.equal(velS1.reviewsPerDay, 3);
  const velS2 = diff.ratingVelocity.find((r) => r.sku === 'S2');
  assert.equal(velS2.deltaCount, 2);
  assert.equal(velS2.reviewsPerDay, 0.2);
  const stockS1 = diff.stockChanges.find((r) => r.sku === 'S1');
  assert.equal(stockS1.fromStock, 10);
  assert.equal(stockS1.toStock, 3);
  assert.equal(stockS1.deltaStock, -7);
  assert.equal(diff.stockChanges.find((r) => r.sku === 'S2').deltaStock, 3);
  const switchS1 = diff.sellerBuyBoxSwitches.find((r) => r.sku === 'S1');
  assert.equal(switchS1.fromSeller, 'SellerA');
  assert.equal(switchS1.toSeller, 'SellerD');
  assert.equal(switchS1.uniqueSellerCount90d, 3);
  assert.ok(switchS1.sellers90d.includes('SellerA'));
  assert.ok(switchS1.sellers90d.includes('SellerD'));
  assert.ok(switchS1.sellers90d.includes('AdSeller'));
  assert.ok(!diff.sellerBuyBoxSwitches.some((r) => r.sku === 'S2'));

  // Explicit run IDs diff also works.
  const explicitDiff = store.diffSnapshots({ fromRunId: 1, toRunId: 2 });
  assert.equal(explicitDiff.summary.newSkuCount, 1);

  const history = store.getSkuHistory({ site: 'uae-en', sku: 'S1', days: 90 });
  assert.equal(history.snapshotCount, 2);
  assert.equal(history.snapshots[0].sale_price, 150);
  assert.equal(history.snapshots[1].sale_price, 130);
  assert.equal(history.snapshots[1].sellerName, 'SellerD');
  assert.equal(history.snapshots[1].isSponsored, false);
  assert.equal(history.firstSeen.firstSeenUtc, t1);
  assert.equal(history.firstSeen.lastSeenUtc, t2);
  assert.equal(history.firstSeen.earliestReviewUtc, '2026-01-15T00:00:00Z');
  assert.equal(history.earliestReviewDate, '2026-01-15T00:00:00Z');
  assert.equal(history.uniqueSellerCount, 3);
  assert.ok(history.sellerSightings.some((s) => s.sellerName === 'SellerA' && s.sightingCount === 1));
  assert.ok(history.sellerSightings.some((s) => s.sellerName === 'SellerD' && s.minPrice === 130));
  assert.ok(history.sellerSightings.some((s) => s.sellerName === 'AdSeller'));

  store.close();
  // Reopen proves WAL persistence and idempotent schema creation.
  const reopened = new SnapshotStore(dbPath);
  assert.equal(reopened.listSnapshots({ site: 'uae-en' }).length, 2);
  assert.throws(
    () => reopened.diffSnapshots({ site: 'uae-en', targetKey: 'missing-target' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.SNAPSHOT_NOT_FOUND,
  );
  reopened.close();

  // Default DB path derives from NOON_HOME.
  const oldHome = process.env.NOON_HOME;
  process.env.NOON_HOME = dir;
  try {
    assert.equal(defaultDbPath(), path.join(dir, 'snapshots.sqlite'));
  } finally {
    if (oldHome === undefined) delete process.env.NOON_HOME;
    else process.env.NOON_HOME = oldHome;
  }
});

// ---------------------------------------------------------------------------
// Task 5 exporters: JSON / UTF-8 BOM CSV / ExcelJS XLSX
// ---------------------------------------------------------------------------

test('exporters: JSON, UTF-8 BOM CSV and styled XLSX with extra sheets', async () => {
  const dir = await makeTempDir('export-');
  try {
    const rows = [
      { sku: 'N1', name: 'SSD, "Pro"', price: 100, note: 'line1\nline2' },
      { sku: 'N2', name: 'عربي', price: 200, note: null },
    ];
    const jsonPath = path.join(dir, 'out.json');
    const jsonRes = await exportDataToFile(jsonPath, rows, { format: 'json' });
    assert.equal(jsonRes.format, 'json');
    assert.equal(jsonRes.rowCount, 2);
    assert.equal(JSON.parse(await fs.readFile(jsonPath, 'utf8')).length, 2);

    const csvPath = path.join(dir, 'out.csv');
    const csvRes = await exportDataToFile(csvPath, rows, { format: 'csv' });
    assert.equal(csvRes.format, 'csv');
    const csv = await fs.readFile(csvPath, 'utf8');
    assert.equal(csv.charCodeAt(0), 0xfeff);
    assert.ok(csv.includes('sku,name,price,note'));
    assert.ok(csv.includes('"SSD, ""Pro"""'));
    assert.ok(csv.includes('"line1\nline2"'));
    assert.ok(csv.includes('عربي'));

    const xlsxPath = path.join(dir, 'out.xlsx');
    const xlsxRes = await exportDataToFile(xlsxPath, rows, {
      format: 'xlsx',
      sheetName: 'Products',
      extraSheets: [{ name: 'Summary', rows: [{ metric: 'count', value: 2 }] }],
    });
    assert.equal(xlsxRes.format, 'xlsx');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(xlsxPath);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Products', 'Summary']);
    const sheet = wb.getWorksheet('Products');
    assert.equal(sheet.rowCount, 3);
    assert.deepEqual(sheet.getRow(1).values.slice(1), ['sku', 'name', 'price', 'note']);
    assert.equal(sheet.getRow(2).getCell(1).value, 'N1');
    assert.equal(sheet.getRow(3).getCell(2).value, 'عربي');
    assert.equal(sheet.getRow(1).getCell(1).font.bold, true);
    assert.equal(wb.getWorksheet('Summary').getRow(2).getCell(1).value, 'count');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Task 8 + Task 9: CLI subprocess, MCP stdio JSON-RPC handshake, plugin schema
// ---------------------------------------------------------------------------

test('CLI subprocess: --help and snapshot list emit clean JSON envelopes on stdout', async () => {
  const help = await runProcessWithFiles([path.join(REPO_ROOT, 'bin', 'noon.mjs'), '--help']);
  assert.equal(help.code, 0);
  const helpEnvelope = JSON.parse(help.stdout);
  assert.equal(helpEnvelope.ok, true);
  assert.ok(helpEnvelope.data.usage.includes('noon'));
  assert.ok(helpEnvelope.data.usage.includes('snapshot'));
  assert.ok(helpEnvelope.data.usage.includes('--keep-offers'));
  assert.ok(helpEnvelope.data.usage.includes('--rank-by'));
  assert.ok(helpEnvelope.data.usage.includes('--top'));
  assert.ok(helpEnvelope.data.usage.includes('--replace-today'));
  assert.ok(helpEnvelope.data.usage.includes('noon images'));
  assert.ok(helpEnvelope.data.usage.includes('--start-page'));
  assert.ok(helpEnvelope.data.usage.includes('--exact-title'));
  assert.ok(helpEnvelope.data.usage.includes('1..50'));

  const version = await runProcessWithFiles([path.join(REPO_ROOT, 'bin', 'noon.mjs'), '--version']);
  assert.equal(version.code, 0);
  const versionEnvelope = JSON.parse(version.stdout);
  assert.equal(versionEnvelope.ok, true);
  assert.equal(versionEnvelope.data.version, '1.7.1');

  const dir = await makeTempDir('cli-');
  const dbPath = path.join(dir, 'cli.sqlite');
  const store = new SnapshotStore(dbPath);
  try {
    store.saveSnapshot({
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'category',
      targetKey: 'data-storage',
      fulfillmentFilter: 'all',
      params: { pages: 1 },
      nbHits: 10,
      nbPages: 1,
      pagesFetched: 1,
      items: [makeSlim({ sku: 'S1', name: 'CLI SSD', price: 100, sale_price: 90 })],
      capturedAtUtc: '2026-12-20T00:00:00Z',
    });
  } finally {
    store.close();
  }
  const list = await runProcessWithFiles([
    path.join(REPO_ROOT, 'bin', 'noon.mjs'),
    'snapshot',
    'list',
    '--db',
    dbPath,
    '--site',
    'uae-en',
    '--limit',
    '5',
  ]);
  assert.equal(list.code, 0, list.stderr);
  const listEnvelope = JSON.parse(list.stdout);
  assert.equal(listEnvelope.ok, true);
  assert.equal(listEnvelope.meta.command, 'snapshot list');
  assert.equal(listEnvelope.data.snapshots.length, 1);
  assert.equal(listEnvelope.data.snapshots[0].runId, 1);
  assert.equal(listEnvelope.data.snapshots[0].targetKey, 'data-storage');

  const missing = await runProcessWithFiles([
    path.join(REPO_ROOT, 'bin', 'noon.mjs'),
    'snapshot',
    'diff',
    '--db',
    dbPath,
    '--site',
    'uae-en',
    '--target',
    'data-storage',
  ]);
  assert.equal(missing.code, 1);
  const missingEnvelope = JSON.parse(missing.stdout);
  assert.equal(missingEnvelope.ok, false);
  assert.equal(missingEnvelope.error.code, 'SNAPSHOT_NOT_FOUND');
});

test('Review Focus 1: real noon-mcp child process stdio JSON-RPC handshake, tools/list and tools/call with pure stdout', async () => {
  const dir = await makeTempDir('mcp-');
  const dbPath = path.join(dir, 'mcp.sqlite');
  const store = new SnapshotStore(dbPath);
  try {
    store.saveSnapshot({
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'category',
      targetKey: 'data-storage',
      fulfillmentFilter: 'all',
      params: { pages: 1 },
      nbHits: 10,
      nbPages: 1,
      pagesFetched: 1,
      items: [makeSlim({ sku: 'S1', name: 'MCP SSD', price: 100, sale_price: 90 })],
      capturedAtUtc: '2026-12-21T00:00:00Z',
    });
  } finally {
    store.close();
  }

  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'toolkit-test', version: '1.0.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'noon_snapshot_list', arguments: { dbPath, site: 'uae-en' } },
    },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'noon_fx', arguments: { pair: 'AED/AED' } },
    },
  ];
  const stdinText = `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`;
  const result = await runProcessWithFiles([path.join(REPO_ROOT, 'bin', 'noon-mcp.mjs')], {
    stdinText,
    timeoutMs: 20000,
    env: { NOON_HOME: dir },
  });
  assert.equal(result.code, 0, `MCP process failed: ${result.stderr}`);

  const rawLines = result.stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
  assert.ok(rawLines.length >= 3, `expected at least 3 JSON-RPC frames, got ${rawLines.length}: ${result.stdout}`);
  const messages = rawLines.map((line, index) => {
    try {
      const parsed = JSON.parse(line);
      assert.equal(parsed.jsonrpc, '2.0');
      return parsed;
    } catch (err) {
      throw new Error(`stdout pollution at line ${index + 1}: ${line.slice(0, 200)} (${err.message})`);
    }
  });
  assert.ok(!result.stdout.includes('console.log'), 'stdout must not contain stray logs');
  assert.equal(result.stdout.includes('Usage:'), false);

  const byId = new Map(messages.filter((m) => m.id !== undefined).map((m) => [m.id, m]));
  const init = byId.get(1);
  assert.ok(init && init.result, 'initialize response missing');
  assert.ok(init.result.serverInfo.name.includes('noon'));
  assert.equal(init.result.serverInfo.version, '1.7.1');

  const list = byId.get(2);
  assert.ok(list && list.result, 'tools/list response missing');
  const toolNames = list.result.tools.map((t) => t.name);
  for (const required of [
    'noon_browser_start',
    'noon_browser_status',
    'noon_doctor',
    'noon_categories',
    'noon_category',
    'noon_search',
    'noon_suggest',
    'noon_pdp',
    'noon_pdp_batch',
    'noon_download_images',
    'noon_reviews',
    'noon_reviews_batch',
    'noon_fx',
    'noon_market_summary',
    'noon_new_winners',
    'noon_snapshot_save',
    'noon_snapshot_list',
    'noon_snapshot_diff',
    'noon_snapshot_history',
  ]) {
    assert.ok(toolNames.includes(required), `MCP tool missing: ${required}`);
  }
  assert.equal(toolNames.length, 19);

  const toolByName = new Map(list.result.tools.map((t) => [t.name, t]));
  const propsOf = (name) => toolByName.get(name)?.inputSchema?.properties || {};
  const marketProps = propsOf('noon_market_summary');
  assert.ok(marketProps.query, 'noon_market_summary must expose query');
  assert.ok(marketProps.keyword, 'noon_market_summary must expose keyword');
  assert.ok(!(toolByName.get('noon_market_summary').inputSchema.required || []).includes('slugOrUrl'));
  assert.ok(propsOf('noon_new_winners').query, 'noon_new_winners must expose query');
  assert.ok(propsOf('noon_new_winners').keyword, 'noon_new_winners must expose keyword');
  assert.ok(propsOf('noon_search').titleInclude, 'noon_search must expose titleInclude');
  assert.ok(propsOf('noon_search').titleExclude, 'noon_search must expose titleExclude');
  assert.ok(propsOf('noon_search').sweepSorts, 'noon_search must expose sweepSorts');
  assert.ok(propsOf('noon_search').sorts, 'noon_search must expose sorts');
  assert.ok(propsOf('noon_search').keepOffers, 'noon_search must expose keepOffers');
  assert.ok(propsOf('noon_search').rankBy, 'noon_search must expose rankBy');
  assert.ok(propsOf('noon_search').top, 'noon_search must expose top');
  assert.ok(propsOf('noon_search').startPage, 'noon_search must expose startPage');
  assert.ok(propsOf('noon_search').exactTitle, 'noon_search must expose exactTitle');
  assert.ok(propsOf('noon_search').includeFacets, 'noon_search must expose includeFacets');
  assert.ok(propsOf('noon_pdp').mode, 'noon_pdp must expose mode');
  assert.ok(propsOf('noon_pdp').withCarousels, 'noon_pdp must expose withCarousels');
  assert.ok(propsOf('noon_pdp_batch').skus, 'noon_pdp_batch must expose skus');
  assert.ok(propsOf('noon_pdp_batch').inputPath, 'noon_pdp_batch must expose inputPath');
  assert.ok(propsOf('noon_pdp_batch').checkpointPath, 'noon_pdp_batch must expose checkpointPath');
  assert.ok(propsOf('noon_pdp_batch').outPath, 'noon_pdp_batch must expose outPath');
  assert.ok(propsOf('noon_category').titleInclude, 'noon_category must expose titleInclude');
  assert.ok(propsOf('noon_category').titleExclude, 'noon_category must expose titleExclude');
  assert.ok(propsOf('noon_category').startPage, 'noon_category must expose startPage');
  assert.ok(propsOf('noon_category').exactTitle, 'noon_category must expose exactTitle');
  assert.ok(propsOf('noon_category').includeFacets, 'noon_category must expose includeFacets');
  assert.ok(propsOf('noon_download_images').outDir, 'noon_download_images must expose outDir');
  assert.ok(propsOf('noon_download_images').inputPath, 'noon_download_images must expose inputPath');
  assert.ok(propsOf('noon_download_images').items, 'noon_download_images must expose items');
  assert.ok(propsOf('noon_download_images').embedXlsxPath, 'noon_download_images must expose embedXlsxPath');
  assert.deepEqual(toolByName.get('noon_download_images').inputSchema.required || [], ['outDir']);
  assert.ok(propsOf('noon_snapshot_save').query, 'noon_snapshot_save must expose query');
  assert.ok(propsOf('noon_snapshot_save').keyword, 'noon_snapshot_save must expose keyword');
  assert.ok(
    propsOf('noon_snapshot_save').replaceSameDay,
    'noon_snapshot_save must expose replaceSameDay',
  );
  assert.ok(propsOf('noon_snapshot_list').query, 'noon_snapshot_list must expose query');
  assert.ok(propsOf('noon_snapshot_list').keyword, 'noon_snapshot_list must expose keyword');
  assert.ok(propsOf('noon_snapshot_diff').query, 'noon_snapshot_diff must expose query');
  assert.ok(propsOf('noon_snapshot_diff').keyword, 'noon_snapshot_diff must expose keyword');
  assert.ok(propsOf('noon_snapshot_diff').sourceType, 'noon_snapshot_diff must expose sourceType');
  assert.ok(propsOf('noon_suggest').fallback, 'noon_suggest must expose fallback');
  assert.ok(propsOf('noon_reviews').mode, 'noon_reviews must expose mode');
  assert.ok(propsOf('noon_reviews').page, 'noon_reviews must expose page');
  assert.ok(propsOf('noon_reviews').pages, 'noon_reviews must expose pages');
  assert.ok(propsOf('noon_reviews').allPages, 'noon_reviews must expose allPages');
  assert.ok(propsOf('noon_reviews').imagesOnly, 'noon_reviews must expose imagesOnly');
  assert.ok(propsOf('noon_reviews_batch').skus, 'noon_reviews_batch must expose skus');
  assert.ok(propsOf('noon_reviews_batch').inputPath, 'noon_reviews_batch must expose inputPath');
  assert.ok(propsOf('noon_reviews_batch').checkpointPath, 'noon_reviews_batch must expose checkpointPath');
  assert.ok(propsOf('noon_reviews_batch').outPath, 'noon_reviews_batch must expose outPath');
  assert.ok(propsOf('noon_reviews_batch').grouped, 'noon_reviews_batch must expose grouped');
  assert.ok(propsOf('noon_fx').pair, 'noon_fx must expose pair');
  assert.ok(propsOf('noon_fx').base, 'noon_fx must expose base');
  assert.ok(propsOf('noon_fx').quote, 'noon_fx must expose quote');
  assert.ok(propsOf('noon_fx').source, 'noon_fx must expose source');
  assert.ok(propsOf('noon_fx').quoteType, 'noon_fx must expose quoteType');

  const call = byId.get(3);
  assert.ok(call && call.result, 'tools/call response missing');
  assert.ok(Array.isArray(call.result.content) && call.result.content.length === 1);
  const envelope = JSON.parse(call.result.content[0].text);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.snapshots.length, 1);
  assert.equal(envelope.data.snapshots[0].runId, 1);
  assert.equal(envelope.data.snapshots[0].targetKey, 'data-storage');
  assert.equal(envelope.meta.command, 'snapshot list');

  const fxCall = byId.get(4);
  assert.ok(fxCall && fxCall.result, 'noon_fx call response missing');
  const fxEnvelope = JSON.parse(fxCall.result.content[0].text);
  assert.equal(fxEnvelope.ok, true, `noon_fx failed: ${JSON.stringify(fxEnvelope)}`);
  assert.equal(fxEnvelope.data.source, 'identity');
  assert.equal(fxEnvelope.data.rate, 1);
});

test('plugin/skill/examples manifests: strict plugin.json keys, namespaced mcp config, matching skill copies', async () => {
  const pluginPath = path.join(REPO_ROOT, 'plugin', 'noon-research', 'plugin.json');
  const plugin = JSON.parse(await fs.readFile(pluginPath, 'utf8'));
  assert.deepEqual(Object.keys(plugin).sort(), [
    'description',
    'displayName',
    'name',
    'suggestedPrompts',
    'version',
  ]);
  assert.equal(plugin.name, 'noon-research');
  assert.equal(plugin.displayName, 'Noon Market Research');
  assert.equal(plugin.version, '1.7.1');
  assert.ok(typeof plugin.description === 'string' && plugin.description.length > 10);
  assert.ok(Array.isArray(plugin.suggestedPrompts));
  assert.equal(plugin.suggestedPrompts.length, 3);
  assert.ok(plugin.suggestedPrompts.every((p) => typeof p === 'string' && p.trim().length > 5));

  const pluginMcp = JSON.parse(
    await fs.readFile(path.join(REPO_ROOT, 'plugin', 'noon-research', 'mcp_config.json'), 'utf8'),
  );
  assert.ok(pluginMcp.mcpServers);
  assert.deepEqual(Object.keys(pluginMcp.mcpServers), ['noon-research']);
  assert.equal(pluginMcp.mcpServers['noon-research'].command, 'noon-mcp');
  assert.ok(Array.isArray(pluginMcp.mcpServers['noon-research'].args));

  const examplesMcp = JSON.parse(
    await fs.readFile(path.join(REPO_ROOT, 'examples', 'mcp_config.json'), 'utf8'),
  );
  assert.ok(examplesMcp.mcpServers['noon-research']);
  assert.ok(examplesMcp.mcpServers['noon-research'].command);

  const rootSkill = await fs.readFile(
    path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  const pluginSkill = await fs.readFile(
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  assert.equal(pluginSkill, rootSkill);
  assert.ok(rootSkill.includes('noon browser start'));
  assert.ok(rootSkill.includes('WAF_OR_CAPTCHA_BLOCKED'));
  assert.ok(rootSkill.includes('uae-en'));
  assert.ok(rootSkill.includes('saudi-en'));
  assert.ok(rootSkill.includes('egypt-en'));

  const rules = await fs.readFile(
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'rules', 'AGENTS.md'),
    'utf8',
  );
  assert.ok(rules.includes('9333'));
  assert.ok(rules.includes('WAF_OR_CAPTCHA_BLOCKED'));
});

test('zero console.log guard: cdp-client and src/core contain no console.log calls', async () => {
  const files = [
    path.join(REPO_ROOT, 'src', 'cdp-client.mjs'),
    ...(await fs.readdir(path.join(REPO_ROOT, 'src', 'core'))).map((name) =>
      path.join(REPO_ROOT, 'src', 'core', name),
    ),
  ];
  for (const file of files) {
    if (!file.endsWith('.mjs')) continue;
    const text = await fs.readFile(file, 'utf8');
    assert.ok(!/console\.log\s*\(/.test(text), `console.log found in ${path.relative(REPO_ROOT, file)}`);
  }
  const mcpText = await fs.readFile(path.join(REPO_ROOT, 'bin', 'noon-mcp.mjs'), 'utf8');
  assert.ok(!/console\.log\s*\(/.test(mcpText), 'console.log found in bin/noon-mcp.mjs');
});

test('regression: transient status=0 Failed to fetch retries once, persistent throws NETWORK_ERROR (never WAF), 403 throws WAF with 0 retries', async () => {
  let attemptCount = 0;
  let mode = 'recover';
  const mockClient = {
    connected: true,
    on: () => () => {},
    openWorkingTab: async () => ({ targetId: 't-net', sessionId: 's-net' }),
    closeWorkingTab: async () => {},
    close: async () => {},
    send: async (method) => {
      if (method === 'Page.navigate') return {};
      if (method === 'Runtime.evaluate') {
        attemptCount += 1;
        if (mode === 'recover') {
          if (attemptCount === 1) {
            return { result: { value: { ok: false, status: 0, error: 'Failed to fetch', contentType: '', text: '' } } };
          }
          return {
            result: {
              value: { ok: true, status: 200, error: null, contentType: 'application/json', text: '{"suggestions":["ssd"]}', elapsedMs: 12 },
            },
          };
        }
        if (mode === 'persist') {
          return { result: { value: { ok: false, status: 0, error: 'Failed to fetch', contentType: '', text: '' } } };
        }
        if (mode === 'waf403') {
          return {
            result: {
              value: { ok: false, status: 403, error: null, contentType: 'text/html', text: '<html>Access Denied</html>', elapsedMs: 10 },
            },
          };
        }
      }
      return {};
    },
  };

  const session = new NoonSession({
    cdpOptions: { ws: 'ws://127.0.0.1:9333/devtools/browser/net-test', navigationTimeoutMs: 50, navigationSettleMs: 0 },
    minIntervalMs: 1500,
    clientFactory: async () => mockClient,
    logger: () => {},
  });
  // Pre-seed site context so evaluate only runs fetchApiJson
  await session.connect();
  session.siteContexts.set('uae-en', {
    site: 'uae-en', currency: 'AED', locale: 'en-ae', country: 'ae',
    cachedHeaders: { 'x-locale': 'en-ae', 'x-mp-country': 'ae', 'x-platform': 'web' },
    coarseCity: 'Dubai', loggedInGuess: null,
  });
  session.currentSite = 'uae-en';

  try {
    // 1. Transient status=0 recovers on 1 retry
    attemptCount = 0;
    mode = 'recover';
    const okRes = await session.fetchApiJson({ site: 'uae-en', url: 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/suggestions?q=ssd' });
    assert.equal(attemptCount, 2);
    assert.deepEqual(okRes.data, { suggestions: ['ssd'] });

    // 2. Persistent status=0 throws NETWORK_ERROR (not WAF_OR_CAPTCHA_BLOCKED) after 1 retry
    attemptCount = 0;
    mode = 'persist';
    await assert.rejects(
      () => session.fetchApiJson({ site: 'uae-en', url: 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/suggestions?q=ssd' }),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.NETWORK_ERROR && err.details?.transient === true,
    );
    assert.equal(attemptCount, 2);

    // 3. Real HTTP 403 throws WAF_OR_CAPTCHA_BLOCKED immediately with ZERO retries
    attemptCount = 0;
    mode = 'waf403';
    await assert.rejects(
      () => session.fetchApiJson({ site: 'uae-en', url: 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/suggestions?q=ssd' }),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
    );
    assert.equal(attemptCount, 1);
  } finally {
    await session.close();
  }
});

test('regression: getManagedBrowserStatus cleans up stale dead pid in browser.json', async () => {
  const dir = await makeTempDir('stale-pid-');
  await fs.writeFile(
    path.join(dir, 'browser.json'),
    JSON.stringify({ pid: 99999999, port: 59333, profileDir: path.join(dir, 'chrome-profile') }),
    'utf8',
  );
  const status = await getManagedBrowserStatus({ noonHome: dir, port: 59333, probeTimeoutMs: 200 });
  assert.equal(status.running, false);
  assert.equal(status.pid, null);
  await assert.rejects(() => fs.access(path.join(dir, 'browser.json')));
});

// ---------------------------------------------------------------------------
// v1.1.0 keyword research capabilities
// ---------------------------------------------------------------------------

test('v1.1 site-registry: parseCatalogTarget, normalizeSearchTargetKey and parseSearchInput', () => {
  assert.equal(normalizeSearchTargetKey('  SATA   SSD  '), 'search:sata ssd');
  assert.equal(normalizeSearchTargetKey('search:SATA  SSD'), 'search:sata ssd');
  assert.equal(normalizeSearchTargetKey('SEARCH:  nvme   1tb '), 'search:nvme 1tb');
  assert.throws(
    () => normalizeSearchTargetKey('   '),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );

  const cat = parseCatalogTarget({ target: 'data-storage' });
  assert.deepEqual(cat, {
    sourceType: 'category',
    slug: 'electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage',
    query: null,
    targetKey: 'electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage',
    inferredSite: null,
  });

  const catUrl = parseCatalogTarget({
    target: 'https://www.noon.com/saudi-en/electronics-and-mobiles/computers-and-accessories/',
  });
  assert.equal(catUrl.sourceType, 'category');
  assert.equal(catUrl.slug, 'electronics-and-mobiles/computers-and-accessories');
  assert.equal(catUrl.targetKey, 'electronics-and-mobiles/computers-and-accessories');
  assert.equal(catUrl.query, null);
  assert.equal(catUrl.inferredSite, 'saudi-en');

  const queryTarget = parseCatalogTarget({ query: '  SATA SSD  ' });
  assert.deepEqual(queryTarget, {
    sourceType: 'search',
    query: 'SATA SSD',
    targetKey: 'search:sata ssd',
    slug: null,
    inferredSite: null,
  });

  const keywordTarget = parseCatalogTarget({ target: 'data-storage', keyword: '  NVMe  ' });
  assert.equal(keywordTarget.sourceType, 'search');
  assert.equal(keywordTarget.query, 'NVMe');
  assert.equal(keywordTarget.targetKey, 'search:nvme');
  assert.equal(keywordTarget.slug, null);

  const searchUrlTarget = parseCatalogTarget({
    target: 'https://www.noon.com/saudi-en/search/?q=SATA%20SSD',
  });
  assert.deepEqual(searchUrlTarget, {
    sourceType: 'search',
    query: 'SATA SSD',
    targetKey: 'search:sata ssd',
    slug: null,
    inferredSite: 'saudi-en',
  });

  const querySearchUrlTarget = parseCatalogTarget({
    query: 'https://www.noon.com/saudi-en/search/?q=SATA%20SSD',
  });
  assert.deepEqual(querySearchUrlTarget, {
    sourceType: 'search',
    query: 'SATA SSD',
    targetKey: 'search:sata ssd',
    slug: null,
    inferredSite: 'saudi-en',
  });

  assert.throws(
    () => parseCatalogTarget({ target: 'https://www.noon.com/saudi-en/search/' }),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.INVALID_ARGS &&
      err.message.includes('?q=<keyword>') &&
      err.remediation.includes('--query'),
  );
  assert.throws(
    () => parseCatalogTarget({}),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.INVALID_ARGS &&
      err.message === 'A category slug/URL or --query <keyword> is required.',
  );
  const blankQueryFallsBackToTarget = parseCatalogTarget({
    target: 'data-storage',
    query: '   ',
    keyword: '  ',
  });
  assert.equal(blankQueryFallsBackToTarget.sourceType, 'category');
  assert.equal(blankQueryFallsBackToTarget.slug, cat.slug);

  assert.deepEqual(parseSearchInput('https://www.noon.com/saudi-en/search/?q=SATA%20SSD'), {
    query: 'SATA SSD',
    inferredSite: 'saudi-en',
  });
  assert.deepEqual(parseSearchInput('/search/?q=NVMe%201TB'), {
    query: 'NVMe 1TB',
    inferredSite: null,
  });
  assert.deepEqual(parseSearchInput('  sata ssd  '), { query: 'sata ssd', inferredSite: null });
  assert.deepEqual(
    parseSearchInput('https://www.noon.com/uae-en/electronics-and-mobiles/'),
    { query: 'https://www.noon.com/uae-en/electronics-and-mobiles/', inferredSite: null },
  );

  assert.throws(
    () => normalizeCategorySlug('/search/?q=ssd'),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.INVALID_ARGS &&
      err.remediation.includes('--query') &&
      err.remediation.includes('noon search'),
  );
});

test('v1.1 noon-api + analytics: effective_price, brand_canonical and case-folded brand aggregation', async () => {
  assert.equal(SLIM_PRODUCT_COLUMNS.indexOf('effective_price'), SLIM_PRODUCT_COLUMNS.indexOf('sale_price') + 1);
  assert.equal(SLIM_PRODUCT_COLUMNS.indexOf('brand_canonical'), SLIM_PRODUCT_COLUMNS.indexOf('brand') + 1);

  const saleWins = normalizeCatalogHit(
    { sku: 'P1', brand: 'crucial', name: 'Sale wins', price: 150, sale_price: 120, best_price: 100 },
    { site: 'uae-en' },
  );
  assert.equal(saleWins.effective_price, 120);
  assert.equal(saleWins.price, 150);
  assert.equal(saleWins.brand, 'crucial');
  assert.equal(saleWins.brand_canonical, 'crucial');

  const priceFallback = normalizeCatalogHit(
    { sku: 'P2', brand: ' SanDisk ', name: 'Price fallback', price: 150, best_price: 100 },
    { site: 'uae-en' },
  );
  assert.equal(priceFallback.effective_price, 150);
  assert.equal(priceFallback.brand_canonical, 'SanDisk');

  const bestFallback = normalizeCatalogHit(
    { sku: 'P3', name: 'Best fallback', best_price: 90 },
    { site: 'uae-en' },
  );
  assert.equal(bestFallback.effective_price, 90);
  assert.equal(bestFallback.brand, null);
  assert.equal(bestFallback.brand_canonical, null);

  const nonePrice = normalizeCatalogHit({ sku: 'P4', name: 'No price' }, { site: 'uae-en' });
  assert.equal(nonePrice.effective_price, null);

  assert.equal(canonicalizeBrandLabel({ crucial: 2, Crucial: 1 }), 'crucial');
  assert.equal(canonicalizeBrandLabel(['CRUCIAL', 'Crucial', 'crucial']), 'Crucial');
  assert.equal(canonicalizeBrandLabel({ CRUCIAL: 1, crucial: 1 }), 'CRUCIAL');
  assert.equal(canonicalizeBrandLabel({ SanDisk: 1, sandisk: 1, SANDISK: 1 }), 'SanDisk');
  assert.equal(canonicalizeBrandLabel({}), null);

  const rawBrands = [
    { sku: 'B1', brand: 'crucial' },
    { sku: 'B2', brand: 'Crucial' },
    { sku: 'B3', brand: 'CRUCIAL' },
    { sku: 'B4', brand: 'SanDisk' },
    { sku: 'B5', brand: 'sandisk' },
    { sku: 'B6', brand: null },
    { sku: 'B7', brand: '   ' },
  ];
  applyCanonicalBrands(rawBrands);
  assert.equal(rawBrands[0].brand, 'crucial');
  assert.equal(rawBrands[0].brand_canonical, 'Crucial');
  assert.equal(rawBrands[1].brand, 'Crucial');
  assert.equal(rawBrands[1].brand_canonical, 'Crucial');
  assert.equal(rawBrands[2].brand, 'CRUCIAL');
  assert.equal(rawBrands[2].brand_canonical, 'Crucial');
  assert.equal(rawBrands[3].brand_canonical, 'SanDisk');
  assert.equal(rawBrands[4].brand_canonical, 'SanDisk');
  assert.equal(rawBrands[5].brand_canonical, null);
  assert.equal(rawBrands[6].brand_canonical, null);

  const fetchedUrls = [];
  const mockSession = {
    async fetchApiJson({ url }) {
      fetchedUrls.push(url);
      return {
        data: {
          hits: [
            { sku: 'C1', name: 'Crucial SSD 1', brand: 'crucial', price: 200, sale_price: 150 },
            { sku: 'C2', name: 'Crucial SSD 2', brand: 'Crucial', price: 210, sale_price: 160 },
            { sku: 'C3', name: 'CRUCIAL SSD 3', brand: 'CRUCIAL', price: 220, sale_price: 170 },
            { sku: 'S1', name: 'SanDisk SSD 1', brand: 'SanDisk', price: 300, sale_price: 250 },
            { sku: 'S2', name: 'sandisk SSD 2', brand: 'sandisk', price: 310, sale_price: 260 },
            { sku: 'U1', name: 'Unknown brand SSD', price: 100, sale_price: 90 },
          ],
          nbHits: 6,
          nbPages: 1,
          hitsPerPage: 6,
        },
      };
    },
  };
  const catalog = await fetchSearch(mockSession, { site: 'uae-en', query: 'ssd', pages: 1 });
  assert.equal(catalog.query, 'ssd');
  assert.equal(catalog.targetKey, 'search:ssd');
  assert.equal(catalog.sourceType, 'search');
  assert.equal(catalog.priceField, 'effective_price (sale_price ?? price ?? best_price)');
  assert.equal(catalog.items.length, 6);
  assert.equal(catalog.items.find((i) => i.sku === 'C1').effective_price, 150);
  assert.equal(catalog.items.find((i) => i.sku === 'C1').brand, 'crucial');
  assert.equal(catalog.items.find((i) => i.sku === 'C1').brand_canonical, 'Crucial');
  assert.equal(catalog.items.find((i) => i.sku === 'C2').brand_canonical, 'Crucial');
  assert.equal(catalog.items.find((i) => i.sku === 'C3').brand_canonical, 'Crucial');
  assert.equal(catalog.items.find((i) => i.sku === 'S1').brand_canonical, 'SanDisk');
  assert.equal(catalog.items.find((i) => i.sku === 'S2').brand_canonical, 'SanDisk');
  assert.equal(catalog.items.find((i) => i.sku === 'U1').brand_canonical, null);
  assert.equal(catalog.filters.titleInclude, null);
  assert.equal(catalog.filters.titleExclude, null);
  assert.equal(catalog.filteredOutCount, 0);
  assert.equal(catalog.titleMatchSharePct, null);
  assert.equal(catalog.pagesCapped, false);

  const searchUrlCatalog = await fetchSearch(mockSession, {
    query: 'https://www.noon.com/saudi-en/search/?q=SSD',
    pages: 1,
  });
  assert.equal(searchUrlCatalog.site, 'saudi-en');
  assert.equal(searchUrlCatalog.currency, 'SAR');
  assert.equal(searchUrlCatalog.query, 'SSD');
  assert.equal(searchUrlCatalog.targetKey, 'search:ssd');
  assert.equal(searchUrlCatalog.sourceType, 'search');
  assert.ok(fetchedUrls[fetchedUrls.length - 1].includes('q=SSD'));
  assert.ok(!fetchedUrls[fetchedUrls.length - 1].includes('https%3A%2F%2F'));

  const summary = computeMarketSummary(catalog);
  assert.equal(summary.brandNormalization, 'case-folded');
  assert.equal(summary.priceField, 'effective_price (sale_price ?? price ?? best_price)');
  assert.equal(summary.query, 'ssd');
  assert.equal(summary.targetKey, 'search:ssd');
  assert.equal(summary.sourceType, 'search');
  assert.equal(summary.organicUniqueSkuCount, 6);
  const brandByName = new Map(summary.brandShareTop10.map((row) => [row.brand, row]));
  assert.equal(brandByName.get('Crucial').count, 3);
  assert.equal(brandByName.get('Crucial').sharePct, 50);
  assert.equal(brandByName.get('SanDisk').count, 2);
  assert.equal(brandByName.get('SanDisk').sharePct, 33.33);
  assert.equal(brandByName.get('(unknown)').count, 1);
  assert.equal(brandByName.get('(unknown)').sharePct, 16.67);
  assert.equal(summary.brandCount, 3);
  assert.equal(summary.unknownBrandCount, 1);
  assert.equal(summary.unknownBrandSharePct, 16.67);
  assert.equal(summary.priceQuantiles.min, 90);
  assert.equal(summary.priceQuantiles.median, 165);
  assert.equal(summary.priceQuantiles.max, 260);
});

test('v1.1 title regex filtering: fetchSearch + computeMarketSummary + findNewWinners keep fetch-level ad metadata', async () => {
  let calls = 0;
  const mockSession = {
    async fetchApiJson() {
      calls += 1;
      return {
        data: {
          hits: [
            { sku: 'A', name: 'Samsung 990 PRO NVMe SSD', brand: 'Samsung', price: 300, sale_price: 250, is_ad: false },
            { sku: 'B', name: 'Portable SSD Enclosure', brand: 'Crucial', price: 100, sale_price: 90, is_ad: false },
            { sku: 'C', name: 'Samsung T7 Portable SSD', brand: 'Samsung', price: 500, sale_price: 450, is_ad: true },
            { sku: 'D', name: 'Kingston NV3 SSD', brand: 'kingston', price: 200, is_ad: false },
          ],
          nbHits: 5,
          nbPages: 1,
          hitsPerPage: 5,
        },
      };
    },
  };

  const filtered = await fetchSearch(mockSession, {
    site: 'uae-en',
    query: ' SATA SSD ',
    pages: 1,
    titleInclude: 'samsung',
    titleExclude: 'portable',
  });
  assert.equal(filtered.query, 'SATA SSD');
  assert.equal(filtered.targetKey, 'search:sata ssd');
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].sku, 'A');
  assert.equal(filtered.rawRowCount, 4);
  assert.equal(filtered.adCount, 1);
  assert.equal(filtered.organicRawCount, 3);
  assert.equal(filtered.adSharePct, 25);
  assert.equal(filtered.filteredOutCount, 3);
  assert.equal(filtered.titleMatchSharePct, 25);
  assert.equal(filtered.filters.titleInclude, 'samsung');
  assert.equal(filtered.filters.titleExclude, 'portable');
  assert.equal(filtered.uniqueSkuCount, 1);
  assert.equal(filtered.pagesCapped, false);
  assert.equal(filtered.priceField, 'effective_price (sale_price ?? price ?? best_price)');

  const summary = computeMarketSummary(filtered);
  assert.equal(summary.rawRowCount, 4);
  assert.equal(summary.adCount, 1);
  assert.equal(summary.organicRawCount, 3);
  assert.equal(summary.adSharePct, 25);
  assert.equal(summary.filteredOutCount, 3);
  assert.equal(summary.titleMatchSharePct, 25);
  assert.deepEqual(summary.filters, filtered.filters);
  assert.equal(summary.query, 'SATA SSD');
  assert.equal(summary.sourceType, 'search');
  assert.equal(summary.targetKey, 'search:sata ssd');
  assert.equal(summary.organicUniqueSkuCount, 1);
  assert.equal(summary.brandShareTop10[0].brand, 'Samsung');
  assert.equal(summary.brandShareTop10[0].sharePct, 100);
  assert.equal(summary.priceQuantiles.median, 250);
  assert.equal(summary.priceField, 'effective_price (sale_price ?? price ?? best_price)');
  assert.equal(summary.brandNormalization, 'case-folded');

  const winners = findNewWinners(filtered, { limit: 5 });
  assert.equal(winners.sourceType, 'search');
  assert.equal(winners.query, 'SATA SSD');
  assert.equal(winners.filteredOutCount, 3);
  assert.equal(winners.pagesCapped, false);
  assert.equal(winners.titleMatchSharePct, 25);
  assert.deepEqual(winners.winners.map((w) => w.sku), ['A']);

  const excludeOnly = await fetchSearch(mockSession, {
    site: 'uae-en',
    query: 'ssd',
    pages: 1,
    titleExclude: 'portable',
  });
  assert.deepEqual(excludeOnly.items.map((i) => i.sku), ['A', 'D']);
  assert.equal(excludeOnly.filteredOutCount, 2);
  assert.equal(excludeOnly.titleMatchSharePct, 50);
  assert.equal(excludeOnly.rawRowCount, 4);
  assert.equal(excludeOnly.adCount, 1);
  assert.equal(excludeOnly.filters.titleInclude, null);
  assert.equal(excludeOnly.filters.titleExclude, 'portable');

  const callsBeforeInvalid = calls;
  await assert.rejects(
    () => fetchSearch(mockSession, { site: 'uae-en', query: 'ssd', titleInclude: '[' }),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.INVALID_ARGS &&
      err.message.includes('--title-include'),
  );
  assert.equal(calls, callsBeforeInvalid, 'invalid regex must fail before any network fetch');
  assert.throws(
    () => compileTitleRegex('(', '--title-exclude'),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.INVALID_ARGS &&
      err.message.includes('--title-exclude'),
  );
  assert.equal(compileTitleRegex('ssd|nvme', '--title-include').test('NVMe SSD'), true);
});

test('v1.1 pagination cap and organicRawCount detection', async () => {
  let payload;
  const mockSession = {
    async fetchApiJson() {
      return { data: payload };
    },
  };

  payload = {
    hits: [
      { sku: 'O1', name: 'Organic SSD', price: 100, sale_price: 90, is_ad: false },
      { sku: 'A1', name: 'Ad SSD', price: 100, sale_price: 90, is_ad: true },
    ],
    nbHits: 1000,
    nbPages: 10,
    hitsPerPage: 20,
  };
  const cappedByHitsPerPage = await fetchSearch(mockSession, {
    site: 'uae-en',
    query: 'ssd',
    pages: 1,
  });
  assert.equal(cappedByHitsPerPage.rawRowCount, 2);
  assert.equal(cappedByHitsPerPage.adCount, 1);
  assert.equal(cappedByHitsPerPage.organicRawCount, 1);
  assert.equal(cappedByHitsPerPage.adSharePct, 50);
  assert.equal(cappedByHitsPerPage.pagesCapped, true);

  payload = {
    hits: [
      { sku: 'O2', name: 'Organic SSD 2', price: 100, is_ad: false },
      { sku: 'O3', name: 'Organic SSD 3', price: 100, is_ad: false },
      { sku: 'A2', name: 'Ad SSD 2', price: 100, is_ad: true },
    ],
    nbHits: 31,
    nbPages: 10,
  };
  const cappedByFirstPageCount = await fetchSearch(mockSession, {
    site: 'uae-en',
    query: 'ssd',
    pages: 1,
  });
  assert.equal(cappedByFirstPageCount.organicRawCount, 2);
  assert.equal(cappedByFirstPageCount.pagesCapped, true);

  payload = {
    hits: [{ sku: 'O4', name: 'Organic SSD 4', price: 100, is_ad: false }],
    nbHits: 200,
    nbPages: 10,
    hitsPerPage: 20,
  };
  const notCapped = await fetchSearch(mockSession, { site: 'uae-en', query: 'ssd', pages: 1 });
  assert.equal(notCapped.pagesCapped, false);
  assert.equal(notCapped.organicRawCount, 1);
});

test('v1.1 suggest: long-phrase hint, bounded fallback and --no-fallback', async () => {
  const makeSession = (handler) => {
    const calls = [];
    return {
      calls,
      async fetchApiJson({ url }) {
        const term = new URL(url).searchParams.get('q');
        calls.push(term);
        return { data: { suggestions: handler(term) } };
      },
    };
  };

  const firstHitSession = makeSession((term) => {
    if (term === 'SATA Solid') return ['sata solid state drive', 'sata solid 1tb'];
    return [];
  });
  const firstHit = await fetchSuggestions(firstHitSession, {
    site: 'uae-en',
    query: 'SATA Solid State Drive',
  });
  assert.deepEqual(firstHitSession.calls, ['SATA Solid State Drive', 'SATA Solid']);
  assert.equal(firstHit.site, 'uae-en');
  assert.equal(firstHit.currency, 'AED');
  assert.equal(firstHit.query, 'SATA Solid State Drive');
  assert.equal(firstHit.count, 0);
  assert.deepEqual(firstHit.suggestions, []);
  assert.ok(firstHit.hint.includes('short prefixes/roots'));
  assert.equal(firstHit.fallbackQuery, 'SATA Solid');
  assert.equal(firstHit.fallbackCount, 2);
  assert.deepEqual(firstHit.fallbackSuggestions, ['sata solid state drive', 'sata solid 1tb']);

  const allEmptySession = makeSession(() => []);
  const allEmpty = await fetchSuggestions(allEmptySession, {
    site: 'uae-en',
    query: 'SATA Solid State Drive',
  });
  assert.deepEqual(allEmptySession.calls, ['SATA Solid State Drive', 'SATA Solid', 'SATA']);
  assert.equal(allEmpty.fallbackQuery, null);
  assert.equal(allEmpty.fallbackCount, 0);
  assert.deepEqual(allEmpty.fallbackSuggestions, []);
  assert.ok(allEmpty.hint);

  const noFallbackSession = makeSession(() => []);
  const noFallback = await fetchSuggestions(noFallbackSession, {
    site: 'uae-en',
    query: 'SATA Solid State Drive',
    fallback: false,
  });
  assert.deepEqual(noFallbackSession.calls, ['SATA Solid State Drive']);
  assert.deepEqual(noFallback.suggestions, []);
  assert.ok(noFallback.hint);
  assert.equal(noFallback.fallbackQuery, null);
  assert.equal(noFallback.fallbackCount, 0);

  const twoTokenSession = makeSession((term) => (term === 'Solid' ? ['solid state drive'] : []));
  const twoToken = await fetchSuggestions(twoTokenSession, { site: 'uae-en', query: 'Solid Drive' });
  assert.deepEqual(twoTokenSession.calls, ['Solid Drive', 'Solid']);
  assert.equal(twoToken.fallbackQuery, 'Solid');
  assert.deepEqual(twoToken.fallbackSuggestions, ['solid state drive']);

  let wafCalls = 0;
  const wafSession = {
    async fetchApiJson() {
      wafCalls += 1;
      if (wafCalls === 1) return { data: { suggestions: [] } };
      throw new NoonToolError(ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED, 'blocked');
    },
  };
  await assert.rejects(
    () => fetchSuggestions(wafSession, { site: 'uae-en', query: 'SATA Solid State Drive' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
  );
  assert.equal(wafCalls, 2, 'WAF during fallback must propagate immediately without retries');
});

test('v1.1 exporters: JSON envelope, bare-array compatibility and XLSX Meta sheet', async () => {
  const dir = await makeTempDir('export-v11-');
  try {
    const rows = [
      { sku: 'X1', name: 'SSD', price: 100, effective_price: 90 },
      { sku: 'X2', name: 'NVMe', price: 200, effective_price: 180 },
    ];
    const meta = {
      command: 'search',
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'search',
      targetKey: 'search:ssd',
      query: 'ssd',
      rawRowCount: 4,
      adCount: 1,
      organicRawCount: 3,
      adSharePct: 25,
      pagesCapped: true,
      filteredOutCount: 1,
      filters: { titleInclude: 'ssd', titleExclude: null },
    };

    const itemsPath = path.join(dir, 'items.json');
    const itemsRes = await exportDataToFile(itemsPath, rows, {
      format: 'json',
      meta,
      listKey: 'items',
      jsonEnvelope: true,
    });
    assert.equal(itemsRes.envelope, true);
    assert.equal(itemsRes.rowCount, 2);
    const itemsPayload = JSON.parse(await fs.readFile(itemsPath, 'utf8'));
    assert.deepEqual(itemsPayload.meta, meta);
    assert.equal(itemsPayload.items.length, 2);
    assert.equal(itemsPayload.items[0].sku, 'X1');

    const defaultEnvelopePath = path.join(dir, 'default-envelope.json');
    await exportDataToFile(defaultEnvelopePath, rows, { format: 'json', meta });
    const defaultEnvelope = JSON.parse(await fs.readFile(defaultEnvelopePath, 'utf8'));
    assert.equal(defaultEnvelope.meta.command, 'search');
    assert.equal(defaultEnvelope.items.length, 2);

    const objectResult = { query: 'ssd', brandShareTop10: [{ brand: 'Samsung', count: 1 }] };
    const dataPath = path.join(dir, 'data.json');
    const dataRes = await exportDataToFile(dataPath, [objectResult], {
      format: 'json',
      meta,
      listKey: null,
      jsonEnvelope: true,
      rawData: objectResult,
    });
    assert.equal(dataRes.envelope, true);
    assert.equal(dataRes.rowCount, 1);
    const dataPayload = JSON.parse(await fs.readFile(dataPath, 'utf8'));
    assert.deepEqual(dataPayload.meta, meta);
    assert.deepEqual(dataPayload.data, objectResult);
    assert.equal(dataPayload.items, undefined);

    const legacyPath = path.join(dir, 'legacy.json');
    const legacyRes = await exportDataToFile(legacyPath, rows, {
      format: 'json',
      meta,
      listKey: 'items',
      jsonEnvelope: false,
    });
    assert.equal(legacyRes.envelope, undefined);
    const legacyPayload = JSON.parse(await fs.readFile(legacyPath, 'utf8'));
    assert.ok(Array.isArray(legacyPayload));
    assert.equal(legacyPayload.length, 2);

    const barePath = path.join(dir, 'bare.json');
    await exportDataToFile(barePath, rows, { format: 'json' });
    const barePayload = JSON.parse(await fs.readFile(barePath, 'utf8'));
    assert.ok(Array.isArray(barePayload));
    assert.equal(barePayload.length, 2);

    const xlsxPath = path.join(dir, 'with-meta.xlsx');
    await exportDataToFile(xlsxPath, rows, { format: 'xlsx', sheetName: 'Products', meta });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(xlsxPath);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Products', 'Meta']);
    const metaSheet = wb.getWorksheet('Meta');
    assert.deepEqual(metaSheet.getRow(1).values.slice(1), ['field', 'value']);
    assert.equal(metaSheet.rowCount, Object.keys(meta).length + 1);
    const metaRows = new Map();
    for (let i = 2; i <= metaSheet.rowCount; i += 1) {
      metaRows.set(metaSheet.getRow(i).getCell(1).value, metaSheet.getRow(i).getCell(2).value);
    }
    assert.equal(metaRows.get('command'), 'search');
    assert.equal(metaRows.get('pagesCapped'), true);
    assert.equal(metaRows.get('filters'), JSON.stringify(meta.filters));

    const noDupXlsxPath = path.join(dir, 'no-dup-meta.xlsx');
    await exportDataToFile(noDupXlsxPath, rows, {
      format: 'xlsx',
      sheetName: 'Products',
      meta,
      extraSheets: [
        { name: 'Meta', columns: ['field', 'value'], rows: [{ field: 'custom', value: 'yes' }] },
      ],
    });
    const wbNoDup = new ExcelJS.Workbook();
    await wbNoDup.xlsx.readFile(noDupXlsxPath);
    assert.deepEqual(wbNoDup.worksheets.map((w) => w.name), ['Products', 'Meta']);
    const customMetaSheet = wbNoDup.getWorksheet('Meta');
    assert.equal(customMetaSheet.getRow(2).getCell(1).value, 'custom');
    assert.equal(customMetaSheet.getRow(2).getCell(2).value, 'yes');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.1 SnapshotStore: keyword snapshots are isolated from category snapshots', async () => {
  const dir = await makeTempDir('sqlite-keyword-');
  const dbPath = path.join(dir, 'snapshots.sqlite');
  const store = new SnapshotStore(dbPath);
  try {
    const t1 = '2026-12-01T00:00:00Z';
    const tCat = '2026-12-02T00:00:00Z';
    const t2 = '2026-12-03T00:00:00Z';
    const search1 = store.saveSnapshot({
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'search',
      targetKey: 'search:sata ssd',
      fulfillmentFilter: 'all',
      params: { query: 'SATA SSD', pages: 1 },
      nbHits: 50,
      nbPages: 1,
      pagesFetched: 1,
      items: [
        makeSlim({
          captured_at_utc: t1, sku: 'K1', name: 'Keyword SSD 1', brand: 'Crucial',
          price: 100, sale_price: 90, seller_name: 'SellerK1',
        }),
      ],
      capturedAtUtc: t1,
    });
    const category1 = store.saveSnapshot({
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'category',
      targetKey: 'data-storage',
      fulfillmentFilter: 'all',
      params: { pages: 1 },
      nbHits: 60,
      nbPages: 1,
      pagesFetched: 1,
      items: [
        makeSlim({
          captured_at_utc: tCat, sku: 'C1', name: 'Category SSD 1', brand: 'Samsung',
          price: 50, sale_price: 45, seller_name: 'SellerC1',
        }),
      ],
      capturedAtUtc: tCat,
    });
    const search2 = store.saveSnapshot({
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'search',
      targetKey: 'search:sata ssd',
      fulfillmentFilter: 'all',
      params: { query: 'SATA SSD', pages: 1 },
      nbHits: 55,
      nbPages: 1,
      pagesFetched: 1,
      items: [
        makeSlim({
          captured_at_utc: t2, sku: 'K1', name: 'Keyword SSD 1', brand: 'Crucial',
          price: 100, sale_price: 80, seller_name: 'SellerK1',
        }),
        makeSlim({
          captured_at_utc: t2, sku: 'K2', name: 'Keyword SSD 2', brand: 'SanDisk',
          price: 200, sale_price: 180, seller_name: 'SellerK2',
        }),
      ],
      capturedAtUtc: t2,
    });
    assert.equal(search1.runId, 1);
    assert.equal(category1.runId, 2);
    assert.equal(search2.runId, 3);

    const allRuns = store.listSnapshots({ site: 'uae-en' });
    assert.equal(allRuns.length, 3);
    const searchRuns = store.listSnapshots({
      site: 'uae-en',
      targetKey: 'search:sata ssd',
      sourceType: 'search',
    });
    assert.deepEqual(searchRuns.map((r) => r.runId), [3, 1]);
    assert.ok(searchRuns.every((r) => r.sourceType === 'search' && r.targetKey === 'search:sata ssd'));
    const categoryRuns = store.listSnapshots({ site: 'uae-en', sourceType: 'category' });
    assert.deepEqual(categoryRuns.map((r) => r.runId), [2]);

    const diff = store.diffSnapshots({
      site: 'uae-en',
      targetKey: 'search:sata ssd',
      sourceType: 'search',
    });
    assert.equal(diff.fromRunId, 1);
    assert.equal(diff.toRunId, 3);
    assert.equal(diff.sourceType, 'search');
    assert.equal(diff.targetKey, 'search:sata ssd');
    assert.deepEqual(diff.newSkus.map((r) => r.sku), ['K2']);
    assert.deepEqual(diff.droppedSkus, []);
    const priceK1 = diff.priceChanges.find((r) => r.sku === 'K1');
    assert.equal(priceK1.fromPrice, 90);
    assert.equal(priceK1.toPrice, 80);
    assert.equal(priceK1.delta, -10);
    assert.ok(!diff.newSkus.some((r) => r.sku === 'C1'));

    // Explicit toRunId resolves the previous run with the same source_type + target key.
    const explicitSearchDiff = store.diffSnapshots({ toRunId: 3 });
    assert.equal(explicitSearchDiff.fromRunId, 1);
    assert.equal(explicitSearchDiff.toRunId, 3);
    assert.equal(explicitSearchDiff.sourceType, 'search');
    // Category run 2 has only itself in its source_type-scoped history: no earlier category run.
    // (The lookup must not cross over to the keyword runs.)
    assert.throws(
      () => store.diffSnapshots({ toRunId: 2 }),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.SNAPSHOT_NOT_FOUND,
    );
  } finally {
    store.close();
  }
});

test('v1.1 CLI subprocess: --help flags, snapshot list --query and JSON export envelopes', async () => {
  const help = await runProcessWithFiles([path.join(REPO_ROOT, 'bin', 'noon.mjs'), '--help']);
  assert.equal(help.code, 0, help.stderr);
  const helpEnvelope = JSON.parse(help.stdout);
  assert.equal(helpEnvelope.ok, true);
  for (const flag of [
    '--query <keyword>',
    '--title-include',
    '--title-exclude',
    '--no-fallback',
    '--json-array',
    '--source-type',
    '--keyword <keyword>',
    '--sweep-sorts',
    '--batch',
    '--no-resume',
    '--fast',
    '--ssr',
    '--no-carousels',
  ]) {
    assert.ok(helpEnvelope.data.usage.includes(flag), `help usage missing ${flag}`);
  }

  const dir = await makeTempDir('cli-v11-');
  const dbPath = path.join(dir, 'cli-v11.sqlite');
  const store = new SnapshotStore(dbPath);
  try {
    store.saveSnapshot({
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'search',
      targetKey: 'search:sata ssd',
      fulfillmentFilter: 'all',
      params: { query: 'SATA SSD', pages: 1 },
      nbHits: 20,
      nbPages: 1,
      pagesFetched: 1,
      items: [makeSlim({ sku: 'KS1', name: 'Keyword SSD', price: 100, sale_price: 90 })],
      capturedAtUtc: '2026-12-10T00:00:00Z',
    });
    store.saveSnapshot({
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'category',
      targetKey: 'data-storage',
      fulfillmentFilter: 'all',
      params: { pages: 1 },
      nbHits: 40,
      nbPages: 1,
      pagesFetched: 1,
      items: [makeSlim({ sku: 'CS1', name: 'Category SSD', price: 120, sale_price: 110 })],
      capturedAtUtc: '2026-12-11T00:00:00Z',
    });
  } finally {
    store.close();
  }

  const list = await runProcessWithFiles([
    path.join(REPO_ROOT, 'bin', 'noon.mjs'),
    'snapshot',
    'list',
    '--db',
    dbPath,
    '--site',
    'uae-en',
    '--query',
    'SATA SSD',
  ]);
  assert.equal(list.code, 0, list.stderr);
  const listEnvelope = JSON.parse(list.stdout);
  assert.equal(listEnvelope.ok, true);
  assert.equal(listEnvelope.meta.command, 'snapshot list');
  assert.equal(listEnvelope.data.snapshots.length, 1);
  assert.equal(listEnvelope.data.snapshots[0].runId, 1);
  assert.equal(listEnvelope.data.snapshots[0].sourceType, 'search');
  assert.equal(listEnvelope.data.snapshots[0].targetKey, 'search:sata ssd');

  const keywordAliasList = await runProcessWithFiles([
    path.join(REPO_ROOT, 'bin', 'noon.mjs'),
    'snapshot',
    'list',
    '--db',
    dbPath,
    '--site',
    'uae-en',
    '--keyword',
    'sata  ssd',
  ]);
  assert.equal(keywordAliasList.code, 0, keywordAliasList.stderr);
  const keywordAliasEnvelope = JSON.parse(keywordAliasList.stdout);
  assert.equal(keywordAliasEnvelope.data.snapshots.length, 1);
  assert.equal(keywordAliasEnvelope.data.snapshots[0].targetKey, 'search:sata ssd');

  const envelopeOut = path.join(dir, 'snapshots.json');
  const exportRun = await runProcessWithFiles([
    path.join(REPO_ROOT, 'bin', 'noon.mjs'),
    'snapshot',
    'list',
    '--db',
    dbPath,
    '--site',
    'uae-en',
    '--query',
    'SATA SSD',
    '--out',
    envelopeOut,
  ]);
  assert.equal(exportRun.code, 0, exportRun.stderr);
  const exportedEnvelope = JSON.parse(await fs.readFile(envelopeOut, 'utf8'));
  assert.equal(exportedEnvelope.meta.command, 'snapshot list');
  assert.equal(exportedEnvelope.meta.savedTo, path.resolve(envelopeOut));
  assert.ok(Array.isArray(exportedEnvelope.snapshots));
  assert.equal(exportedEnvelope.snapshots.length, 1);

  const legacyOut = path.join(dir, 'snapshots-array.json');
  const legacyRun = await runProcessWithFiles([
    path.join(REPO_ROOT, 'bin', 'noon.mjs'),
    'snapshot',
    'list',
    '--db',
    dbPath,
    '--site',
    'uae-en',
    '--query',
    'SATA SSD',
    '--json-array',
    '--out',
    legacyOut,
  ]);
  assert.equal(legacyRun.code, 0, legacyRun.stderr);
  const legacyExported = JSON.parse(await fs.readFile(legacyOut, 'utf8'));
  assert.ok(Array.isArray(legacyExported));
  assert.equal(legacyExported.length, 1);
  assert.equal(legacyExported[0].targetKey, 'search:sata ssd');
});

// ---------------------------------------------------------------------------
// v1.2.0 feature tests
// ---------------------------------------------------------------------------

test('v1.2 brand facet dictionary: extractBrandFacetMap, brand_source resolution and generic brand aggregation', () => {
  const facets = [
    {
      code: 'fulfillment',
      name: 'Fulfilled by',
      data: [{ code: 'rocket', name: 'Supermall' }],
    },
    {
      code: 'BRAND',
      name: 'Brand',
      data: [
        { code: 'kingspec', name: 'KingSpec' },
        { code: ' Samsung ', name: ' Samsung ' },
        { code: '', name: 'Ignored Empty Code' },
        { code: 'noname', name: '' },
      ],
    },
  ];
  const brandFacetMap = extractBrandFacetMap(facets);
  assert.ok(brandFacetMap instanceof Map);
  assert.equal(brandFacetMap.size, 2);
  assert.equal(brandFacetMap.get('kingspec'), 'KingSpec');
  assert.equal(brandFacetMap.get('samsung'), 'Samsung');
  assert.equal(extractBrandFacetMap(null).size, 0);
  assert.equal(extractBrandFacetMap([{ code: 'brand', data: [] }]).size, 0);

  const genericRaw = normalizeCatalogHit(
    { sku: 'G1', brand: null, brand_code: 'generic', name: 'Generic SSD' },
    { site: 'uae-en' },
  );
  assert.equal(genericRaw.brand_canonical, null);
  assert.equal(genericRaw.brand_source, 'generic');

  const kingspecRaw = normalizeCatalogHit(
    { sku: 'K1', brand: null, brand_code: 'kingspec', name: 'KingSpec P3 SSD' },
    { site: 'uae-en' },
  );
  assert.equal(kingspecRaw.brand_canonical, null);
  assert.equal(kingspecRaw.brand_source, 'brand_code');

  const items = [
    { sku: 'K1', name: 'KingSpec P3', brand: null, brand_code: 'kingspec', price: 100 },
    { sku: 'K2', name: 'KingSpec P2', brand: null, brand_code: 'kingspec', price: 110 },
    { sku: 'S1', name: 'Samsung 990', brand: 'Samsung', brand_code: 'samsung', price: 200 },
    { sku: 'C1', name: 'Crucial MX', brand: 'Crucial', brand_code: 'crucial', price: 80 },
    { sku: 'G1', name: 'Generic SSD', brand: null, brand_code: 'generic', price: 50 },
    { sku: 'M1', name: 'Mystery SSD', brand: null, brand_code: 'mysterybrand', price: 70 },
    { sku: 'U1', name: 'No brand SSD', brand: null, brand_code: null, price: 60 },
  ];
  applyCanonicalBrands(items, { brandFacetMap });
  assert.equal(items[0].brand, null);
  assert.equal(items[0].brand_canonical, 'KingSpec');
  assert.equal(items[0].brand_source, 'brand_facet');
  assert.equal(items[1].brand_canonical, 'KingSpec');
  assert.equal(items[1].brand_source, 'brand_facet');
  assert.equal(items[2].brand, 'Samsung');
  assert.equal(items[2].brand_canonical, 'Samsung');
  assert.equal(items[2].brand_source, 'brand');
  assert.equal(items[3].brand, 'Crucial');
  assert.equal(items[3].brand_canonical, 'Crucial');
  assert.equal(items[3].brand_source, 'brand');
  assert.equal(items[4].brand_canonical, null);
  assert.equal(items[4].brand_source, 'generic');
  assert.equal(items[5].brand_canonical, 'mysterybrand');
  assert.equal(items[5].brand_source, 'brand_code');
  assert.equal(items[6].brand_canonical, null);
  assert.equal(items[6].brand_source, 'unknown');

  // codeToBrand fallback: no facet map, but one item carries both brand and brand_code.
  const codeItems = [
    { sku: 'X1', brand: 'KingSpec', brand_code: 'kingspec' },
    { sku: 'X2', brand: null, brand_code: 'kingspec' },
  ];
  applyCanonicalBrands(codeItems);
  assert.equal(codeItems[0].brand, 'KingSpec');
  assert.equal(codeItems[0].brand_canonical, 'KingSpec');
  assert.equal(codeItems[1].brand_canonical, 'KingSpec');
  assert.equal(codeItems[1].brand_source, 'brand_code');

  const summary = computeMarketSummary({ site: 'uae-en', currency: 'AED', items });
  assert.equal(summary.organicUniqueSkuCount, 7);
  assert.equal(summary.genericBrandCount, 1);
  assert.equal(summary.genericBrandSharePct, 14.29);
  assert.equal(summary.unknownBrandCount, 1);
  assert.equal(summary.unknownBrandSharePct, 14.29);
  assert.equal(summary.brandSourceBreakdown.brand, 2);
  assert.equal(summary.brandSourceBreakdown.brand_facet, 2);
  assert.equal(summary.brandSourceBreakdown.brand_code, 1);
  assert.equal(summary.brandSourceBreakdown.generic, 1);
  assert.equal(summary.brandSourceBreakdown.unknown, 1);
  const brandRows = new Map(summary.brandShareTop10.map((row) => [row.brand, row]));
  assert.equal(brandRows.get('KingSpec').count, 2);
  assert.equal(brandRows.get('(generic)').count, 1);
  assert.equal(brandRows.get('(unknown)').count, 1);
  assert.equal(brandRows.get('(generic)').sharePct, 14.29);
});

test('v1.2 plp_specifications and is_selling_fast normalization plus sellingFast summary stats', () => {
  const fast = normalizeCatalogHit(
    {
      sku: 'F1',
      brand: 'Samsung',
      name: 'Fast SSD',
      price: 100,
      plp_specifications: {
        'Storage Capacity': ' 1 TB ',
        'Connection Type': '<b>USB-C</b>',
        Empty: '   ',
      },
      nudges: [{ code: 'selling_fast', text: 'Selling fast' }],
    },
    { site: 'uae-en' },
  );
  assert.deepEqual(fast.plp_specifications, {
    'Storage Capacity': '1 TB',
    'Connection Type': 'USB-C',
  });
  assert.equal(fast.is_selling_fast, true);

  const emptySpecs = normalizeCatalogHit(
    { sku: 'F2', brand: 'Samsung', name: 'Empty specs', plp_specifications: {} },
    { site: 'uae-en' },
  );
  assert.equal(emptySpecs.plp_specifications, null);
  assert.equal(emptySpecs.is_selling_fast, false);

  const flagFast = normalizeCatalogHit(
    { sku: 'F3', name: 'Flag fast', is_selling_fast: true, nudges: [] },
    { site: 'uae-en' },
  );
  assert.equal(flagFast.is_selling_fast, true);

  const textFast = normalizeCatalogHit(
    { sku: 'F4', name: 'Text fast', nudges: [{ text: 'Selling out fast!' }] },
    { site: 'uae-en' },
  );
  assert.equal(textFast.is_selling_fast, true);

  const stringNudgeFast = normalizeCatalogHit(
    { sku: 'F5', name: 'String fast', nudges: ['Selling fast'] },
    { site: 'uae-en' },
  );
  assert.equal(stringNudgeFast.is_selling_fast, true);

  const notFast = normalizeCatalogHit(
    { sku: 'F6', name: 'Normal', nudges: [{ text: '#16 in Internal SSDs' }] },
    { site: 'uae-en' },
  );
  assert.equal(notFast.is_selling_fast, false);

  const summary = computeMarketSummary({
    site: 'uae-en',
    currency: 'AED',
    items: [
      { sku: 'F1', brand: 'Samsung', name: 'Fast', price: 100, is_selling_fast: true },
      { sku: 'F2', brand: 'Samsung', name: 'Slow', price: 120, is_selling_fast: false },
    ],
  });
  assert.deepEqual(summary.sellingFast, { count: 1, sharePct: 50 });
});

test('v1.2 annotateSharedReviewPools flags variant review pools and dedupes series rating counts', () => {
  const items = [];
  for (let i = 0; i < 4; i += 1) {
    items.push({
      sku: `SAM-${i}`,
      brand: 'Samsung',
      brand_canonical: 'Samsung',
      rating_value: 4.7,
      rating_count: 241,
      price: 100 + i,
    });
  }
  for (let i = 0; i < 2; i += 1) {
    items.push({
      sku: `LEX-${i}`,
      brand: 'Lexar',
      brand_canonical: 'Lexar',
      rating_value: 4.6,
      rating_count: 269,
      price: 80 + i,
    });
  }
  items.push({
    sku: 'WD-0',
    brand: 'WD',
    brand_canonical: 'WD',
    rating_value: 4.5,
    rating_count: 100,
    price: 200,
  });
  for (let i = 0; i < 2; i += 1) {
    items.push({
      sku: `TINY-${i}`,
      brand: 'Kingston',
      brand_canonical: 'Kingston',
      rating_value: 4.5,
      rating_count: 2,
      price: 50 + i,
    });
  }
  const originalLength = items.length;
  const stats = annotateSharedReviewPools(items);
  assert.equal(items.length, originalLength);

  for (let i = 0; i < 4; i += 1) {
    assert.equal(items[i].suspected_shared_review_pool, true);
    assert.equal(items[i].review_pool_key, 'samsung|4.70|241');
    assert.equal(items[i].review_pool_sku_count, 4);
  }
  for (let i = 4; i < 6; i += 1) {
    assert.equal(items[i].suspected_shared_review_pool, true);
    assert.equal(items[i].review_pool_key, 'lexar|4.60|269');
    assert.equal(items[i].review_pool_sku_count, 2);
  }
  assert.equal(items[6].suspected_shared_review_pool, false);
  assert.equal(items[6].review_pool_key, null);
  assert.equal(items[6].review_pool_sku_count, 1);
  for (let i = 7; i < 9; i += 1) {
    assert.equal(items[i].suspected_shared_review_pool, false);
    assert.equal(items[i].review_pool_key, null);
    assert.equal(items[i].review_pool_sku_count, 1);
  }

  assert.equal(stats.rawRatingCountSum, 241 * 4 + 269 * 2 + 100 + 2 + 2);
  assert.equal(stats.dedupedSeriesRatingCount, 241 + 269 + 100 + 2 + 2);
  assert.equal(stats.sharedReviewPoolGroupCount, 2);
  assert.equal(stats.sharedReviewPoolSkuCount, 6);
  assert.equal(stats.groups.length, 2);
  assert.equal(stats.groups[0].poolKey, 'samsung|4.70|241');
  assert.equal(stats.groups[0].skuCount, 4);
  assert.equal(stats.groups[0].ratingCount, 241);
  assert.equal(stats.groups[0].ratingValue, 4.7);
  assert.equal(stats.groups[0].skus.length, 4);
  assert.equal(stats.groups[1].poolKey, 'lexar|4.60|269');
  assert.equal(stats.groups[1].skuCount, 2);

  const summary = computeMarketSummary({ site: 'uae-en', currency: 'AED', items });
  assert.equal(summary.ratingStats.totalRatingCount, 241 * 4 + 269 * 2 + 100 + 2 + 2);
  assert.equal(summary.ratingStats.dedupedSeriesRatingCount, 241 + 269 + 100 + 2 + 2);
  assert.equal(summary.ratingStats.sharedReviewPoolGroupCount, 2);
  assert.equal(summary.ratingStats.sharedReviewPoolSkuCount, 6);
  assert.equal(summary.ratingStats.sharedReviewPoolGroups.length, 2);
  assert.equal(
    summary.ratingStats.sharedReviewPoolWarning,
    'Detected 2 shared review pool(s) covering 6 SKUs; use dedupedSeriesRatingCount instead of summing rating_count across variant SKUs.',
  );

  const noPoolItems = [
    { sku: 'ONE', brand: 'Samsung', rating_value: 4.7, rating_count: 241 },
    { sku: 'TWO', brand: 'Samsung', rating_value: 4.7, rating_count: 242 },
  ];
  const noPoolSummary = computeMarketSummary({ items: noPoolItems });
  assert.equal(noPoolSummary.ratingStats.sharedReviewPoolGroupCount, 0);
  assert.equal(noPoolSummary.ratingStats.sharedReviewPoolWarning, null);
});

test('v1.2 coverage metrics and --sweep-sorts multi-sort merging', async () => {
  assert.deepEqual([...DEFAULT_SWEEP_SORTS], [
    'popularity',
    'price_asc',
    'price_desc',
    'new_arrivals',
  ]);
  assert.equal(Object.isFrozen(DEFAULT_SWEEP_SORTS), true);
  assert.deepEqual(parseSortList('popularity, price_asc'), ['popularity', 'price_asc']);
  assert.deepEqual(parseSortList(['price_desc', 'new_arrivals', 'price_desc']), [
    'price_desc',
    'new_arrivals',
  ]);
  assert.throws(
    () => parseSortList('popularity,bogus'),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.throws(
    () => parseSortList(''),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );

  let invalidCalls = 0;
  const invalidSession = {
    async fetchApiJson() {
      invalidCalls += 1;
      return { data: { hits: [] } };
    },
  };
  await assert.rejects(
    () => fetchSearch(invalidSession, { site: 'uae-en', query: 'ssd', sorts: 'bogus' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.equal(invalidCalls, 0, 'invalid --sorts must fail before any network fetch');

  const sliceHits = {
    'popularity:desc': [
      { sku: 'A', name: 'SSD A', brand: 'Samsung', price: 100, is_ad: false },
      { sku: 'B', name: 'SSD B', brand: 'Samsung', price: 150, is_ad: false },
    ],
    'price:asc': [
      { sku: 'B', name: 'SSD B', brand: 'Samsung', price: 150, is_ad: false },
      { sku: 'C', name: 'SSD C', brand: 'Apple', price: 200, is_ad: false },
    ],
    'price:desc': [
      { sku: 'C', name: 'SSD C', brand: 'Apple', price: 200, is_ad: false },
      { sku: 'D', name: 'SSD D', brand: 'WD', price: 250, is_ad: false },
    ],
    'new_arrivals:desc': [
      { sku: 'D', name: 'SSD D', brand: 'WD', price: 250, is_ad: false },
      { sku: 'A', name: 'SSD A ad', brand: 'Samsung', price: 100, is_ad: true },
    ],
  };
  const sweepUrls = [];
  const sweepSession = {
    async fetchApiJson({ url }) {
      sweepUrls.push(url);
      const parsed = new URL(url);
      const key = `${parsed.searchParams.get('sort[by]')}:${parsed.searchParams.get('sort[dir]')}`;
      return {
        data: {
          hits: sliceHits[key] || [],
          nbHits: 10,
          nbPages: 1,
          hitsPerPage: 10,
          facets: [
            {
              code: 'brand',
              name: 'Brand',
              data: [
                { code: 'samsung', name: 'Samsung' },
                { code: 'wd', name: 'WD' },
              ],
            },
          ],
        },
      };
    },
  };
  const catalog = await fetchSearch(sweepSession, {
    site: 'uae-en',
    query: 'ssd',
    pages: 1,
    sweepSorts: true,
  });
  assert.equal(sweepUrls.length, 4);
  assert.ok(sweepUrls.some((url) => url.includes('sort[by]=popularity')));
  assert.ok(sweepUrls.some((url) => url.includes('sort[by]=price') && url.includes('sort[dir]=asc')));
  assert.ok(sweepUrls.some((url) => url.includes('sort[by]=price') && url.includes('sort[dir]=desc')));
  assert.ok(sweepUrls.some((url) => url.includes('sort[by]=new_arrivals')));

  assert.equal(catalog.sweepSorts, true);
  assert.deepEqual(catalog.sortsFetched, [...DEFAULT_SWEEP_SORTS]);
  assert.equal(catalog.perSliceStats.length, 4);
  assert.deepEqual(catalog.perSliceStats.map((s) => s.sort), [...DEFAULT_SWEEP_SORTS]);
  assert.equal(catalog.perSliceStats[0].pagesFetched, 1);
  assert.equal(catalog.perSliceStats[0].rawRows, 2);
  assert.equal(catalog.perSliceStats[0].organicUniqueSkus, 2);
  assert.equal(catalog.perSliceStats[3].organicUniqueSkus, 1);
  assert.equal(catalog.perSliceStats[0].nbHits, 10);
  assert.equal(catalog.perSliceStats[0].nbPages, 1);

  assert.equal(catalog.items.length, 4);
  assert.deepEqual(catalog.items.map((i) => i.sku).sort(), ['A', 'B', 'C', 'D']);
  const bySku = new Map(catalog.items.map((item) => [item.sku, item]));
  assert.equal(bySku.get('A').is_sponsored, false);
  assert.equal(bySku.get('A').matched_sorts, 'popularity,new_arrivals');
  assert.equal(bySku.get('B').matched_sorts, 'popularity,price_asc');
  assert.equal(bySku.get('C').matched_sorts, 'price_asc,price_desc');
  assert.equal(bySku.get('D').matched_sorts, 'price_desc,new_arrivals');
  assert.equal(catalog.rawRowCount, 8);
  assert.equal(catalog.adCount, 1);
  assert.equal(catalog.organicUniqueBeforeFilter, 4);
  assert.equal(catalog.coveragePct, 40);
  assert.equal(
    catalog.coverageNote,
    'Multi-sort sweep (popularity,price_asc,price_desc,new_arrivals) captured 4/10 unique organic SKUs (40% coverage).',
  );
  assert.equal(catalog.sharedReviewPoolGroupCount, 0);
  assert.equal(catalog.sharedReviewPoolSkuCount, 0);

  const summary = computeMarketSummary(catalog);
  assert.equal(summary.coveragePct, 40);
  assert.equal(summary.coverageNote, catalog.coverageNote);
  assert.equal(summary.sweepSorts, true);
  assert.deepEqual(summary.sortsFetched, [...DEFAULT_SWEEP_SORTS]);
  const winners = findNewWinners(catalog, { limit: 10 });
  assert.equal(winners.coveragePct, 40);
  assert.equal(winners.coverageNote, catalog.coverageNote);
  assert.equal(winners.sweepSorts, true);
  assert.deepEqual(winners.sortsFetched, [...DEFAULT_SWEEP_SORTS]);

  const singleSession = {
    async fetchApiJson() {
      return {
        data: {
          hits: [
            { sku: 'A', name: 'SSD A', brand: 'Samsung', price: 100 },
            { sku: 'B', name: 'SSD B', brand: 'Samsung', price: 120 },
          ],
          nbHits: 10,
          nbPages: 1,
          hitsPerPage: 10,
        },
      };
    },
  };
  const single = await fetchSearch(singleSession, { site: 'uae-en', query: 'ssd', pages: 1 });
  assert.equal(single.sweepSorts, false);
  assert.deepEqual(single.sortsFetched, ['popularity']);
  assert.equal(single.perSliceStats, null);
  assert.equal(single.coveragePct, 20);
  assert.equal(
    single.coverageNote,
    'Partial sample: captured 2/10 organic SKUs (20% coverage; search/category capped at 1 pages). Use --sweep-sorts to merge multiple sort slices for broader coverage.',
  );
  assert.ok(single.items.every((item) => item.matched_sorts === null));
});

test('v1.2 PDP v3 JSON API normalization and fetchPdp api/auto/ssr modes with WAF stop', async () => {
  const productFixture = {
    sku: 'N100',
    product_title: 'Kingston NV3 1TB SSD',
    long_description: 'Fast NVMe SSD',
    brand: 'Kingston',
    brand_code: 'kingston',
    category_code: 'electronics/ssd',
    offer_code: 'o2',
    specifications: [
      { name: 'Model Number', value: 'SNV3S/1000G' },
      { name: 'Color', value: 'Blue' },
      { name: 'Storage Capacity', value: '1 TB' },
    ],
    feature_bullets: ['Fast', 'Reliable'],
    groups: [{ name: 'Capacity', values: ['1 TB', '2 TB'] }],
    images: ['https://f.nooncdn.com/a.jpg'],
    breadcrumbs: [
      { name: 'Home', code: '' },
      { name: 'SSD', code: 'ssd' },
    ],
    fbt_offers: [
      {
        sku: 'F1',
        url: 'https://www.noon.com/uae-en/x/F1/p/',
        image_url: 'https://f.nooncdn.com/f1.jpg',
      },
    ],
    best_seller: { rank: 1 },
    ai_overview: { summary: 'Great SSD' },
    product_rating: { value: 4.7, count: 241 },
    variants: [
      {
        variant: '1 TB',
        offers: [
          {
            offer_code: 'o1',
            sku: 'N100-1',
            store_name: 'Seller A',
            partner_code: 'p1',
            price: 220,
            sale_price: 200,
            stock: 5,
            is_express: true,
            fulfillment_type: 'express',
            delivery_eta: 'Tomorrow',
            warranty: '1 Year',
            seller_rating: 4.6,
            seller_positive_pct: 92,
            seller_rating_count: 50,
            is_buyable: true,
            is_bestseller: true,
            nudges: [{ code: 'x', text: '#1' }],
          },
          {
            offer_code: 'o2',
            sku: 'N100-2',
            store_name: 'Seller B',
            partner_code: 'p2',
            price: 210,
            stock: 2,
            is_buyable: true,
          },
        ],
      },
      {
        variant: '2 TB',
        offers: [
          {
            offer_code: 'o3',
            sku: 'N100-3',
            store_name: 'Seller C',
            partner_code: 'p3',
            price: 250,
            sale_price: 240,
            stock: 0,
            is_buyable: false,
          },
        ],
      },
    ],
  };
  const payload = { product: productFixture };
  assert.equal(normalizePdpApiResponse(null), null);
  assert.equal(normalizePdpApiResponse({ product: null }), null);
  const normalized = normalizePdpApiResponse(payload, {
    siteConfig: resolveSite('uae-en'),
    sku: 'N100',
    pdpUrl: 'https://www.noon.com/uae-en/-/N100/p/',
  });
  assert.equal(normalized.dataSource, 'catalog_v3_pdp_api');
  assert.equal(normalized.site, 'uae-en');
  assert.equal(normalized.currency, 'AED');
  assert.equal(normalized.sku, 'N100');
  assert.equal(normalized.pdpUrl, 'https://www.noon.com/uae-en/-/N100/p/');
  assert.equal(normalized.url, 'https://www.noon.com/uae-en/-/N100/p/');
  assert.equal(normalized.title, 'Kingston NV3 1TB SSD');
  assert.equal(normalized.name, 'Kingston NV3 1TB SSD');
  assert.equal(normalized.description, 'Fast NVMe SSD');
  assert.deepEqual(normalized.featureBullets, ['Fast', 'Reliable']);
  assert.equal(normalized.brand, 'Kingston');
  assert.equal(normalized.brandCode, 'kingston');
  assert.equal(normalized.categoryCode, 'electronics/ssd');
  assert.deepEqual(normalized.breadcrumbs, productFixture.breadcrumbs);
  assert.equal(normalized.manufacturer, null);
  assert.equal(normalized.model, 'SNV3S/1000G');
  assert.equal(normalized.color, 'Blue');
  assert.deepEqual(normalized.images, ['https://f.nooncdn.com/a.jpg']);
  assert.deepEqual(normalized.specifications, {
    'Model Number': 'SNV3S/1000G',
    Color: 'Blue',
    'Storage Capacity': '1 TB',
  });
  assert.equal(normalized.allOffers.length, 3);
  assert.equal(normalized.allOffers[0].offer_code, 'o1');
  assert.equal(normalized.allOffers[0].variant, '1 TB');
  assert.equal(normalized.allOffers[0].store_name, 'Seller A');
  assert.equal(normalized.allOffers[0].effective_price, 200);
  assert.equal(normalized.allOffers[0].is_express, true);
  assert.equal(normalized.allOffers[0].fulfillment_type, 'express');
  assert.equal(normalized.allOffers[0].seller_rating, 4.6);
  assert.equal(normalized.allOffers[0].seller_positive_pct, 92);
  assert.equal(normalized.allOffers[0].seller_rating_count, 50);
  assert.equal(normalized.allOffers[2].is_buyable, false);
  assert.equal(normalized.totalOffersCount, 3);
  assert.equal(normalized.otherOffersCount, 2);
  assert.equal(normalized.otherOffersText, '2 offers from other sellers');
  assert.equal(normalized.offers.price, 210);
  assert.equal(normalized.offers.salePrice, null);
  assert.equal(normalized.offers.effectivePrice, 210);
  assert.equal(normalized.offers.listPrice, 210);
  assert.equal(normalized.offers.currency, 'AED');
  assert.equal(normalized.offers.seller, 'Seller B');
  assert.equal(normalized.offers.offerCode, 'o2');
  assert.equal(normalized.offers.stock, 2);
  assert.equal(normalized.offers.deliveryEta, null);
  assert.equal(normalized.offers.warranty, null);
  assert.equal(normalized.offers.offerCount, 3);
  assert.equal(normalized.offers.minOfferPrice, 200);
  assert.equal(normalized.offers.maxOfferPrice, 240);
  assert.equal(normalized.offers.validFrom, null);
  assert.equal(normalized.offers.priceValidUntil, null);
  assert.equal(normalized.offers.availability, 'https://schema.org/InStock');
  assert.deepEqual(normalized.rating, { value: 4.7, count: 241, best: 5 });
  assert.equal(normalized.groups.length, 1);
  assert.deepEqual(normalized.fbtOffers, [
    {
      sku: 'F1',
      url: 'https://www.noon.com/uae-en/x/F1/p/',
      image_url: 'https://f.nooncdn.com/f1.jpg',
    },
  ]);
  assert.deepEqual(normalized.bestSeller, { rank: 1 });
  assert.deepEqual(normalized.aiOverview, { summary: 'Great SSD' });
  assert.equal(normalized.earliestReviewDate, null);
  assert.equal(normalized.capturedNetworkCount, 1);

  const apiCalls = [];
  const apiSession = {
    async fetchApiJson({ url, method }) {
      apiCalls.push({ url, method });
      if (url.includes('/pdp/carousels')) {
        return {
          data: {
            same_brand: {
              hits: [
                {
                  sku: 'C1',
                  name: 'Competitor SSD',
                  brand: 'Kingston',
                  price: 150,
                  deal_expires: '2026-12-24T23:59:59Z',
                },
              ],
            },
          },
        };
      }
      if (url.endsWith('/u/-/N100/p/')) return { data: payload };
      throw new Error(`unexpected URL ${url}`);
    },
    async loadPageSnapshot() {
      throw new Error('SSR must not be called in api mode');
    },
  };
  const apiPdp = await fetchPdp(apiSession, { site: 'uae-en', skuOrUrl: 'N100', mode: 'api' });
  assert.equal(apiCalls.length, 2);
  assert.equal(
    apiCalls[0].url,
    'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/-/N100/p/',
  );
  assert.equal(apiCalls[0].method, 'GET');
  assert.equal(
    apiCalls[1].url,
    'https://www.noon.com/_vs/mp/mp-customer-discovery-api/api/pdp/carousels',
  );
  assert.equal(apiCalls[1].method, 'POST');
  assert.equal(apiPdp.dataSource, 'catalog_v3_pdp_api');
  assert.equal(apiPdp.carousels.same_brand.length, 1);
  assert.equal(apiPdp.dealExpires.length, 1);

  const noProductSession = {
    async fetchApiJson() {
      return { data: {} };
    },
  };
  await assert.rejects(
    () =>
      fetchPdp(noProductSession, {
        site: 'uae-en',
        skuOrUrl: 'N404',
        mode: 'api',
        withCarousels: false,
      }),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.UPSTREAM_HTTP_ERROR &&
      err.message === 'Noon PDP API returned no product for SKU N404',
  );

  const legacySnapshot = {
    url: 'https://www.noon.com/uae-en/-/N200/p/',
    title: 'Legacy PDP',
    ldJson: [
      {
        '@type': 'Product',
        name: 'Legacy SSD',
        brand: { name: 'Crucial' },
        additionalProperty: [{ name: 'Interface', value: 'SATA' }],
        offers: { price: 99, priceCurrency: 'AED' },
      },
    ],
    capturedNetworkJson: [],
  };
  let autoApiCalls = 0;
  const autoSession = {
    async fetchApiJson() {
      autoApiCalls += 1;
      throw new Error('api unavailable');
    },
    async loadPageSnapshot() {
      return legacySnapshot;
    },
  };
  const autoPdp = await fetchPdp(autoSession, {
    site: 'uae-en',
    skuOrUrl: 'N200',
    mode: 'auto',
    withCarousels: false,
  });
  assert.equal(autoApiCalls, 1);
  assert.equal(autoPdp.dataSource, 'pdp_ssr_ldjson');
  assert.equal(autoPdp.specifications.Interface, 'SATA');
  assert.equal(autoPdp.earliestReviewDate, null);

  let ssrApiCalls = 0;
  let ssrPageCalls = 0;
  const ssrSession = {
    async fetchApiJson() {
      ssrApiCalls += 1;
      throw new Error('must not call api');
    },
    async loadPageSnapshot() {
      ssrPageCalls += 1;
      return legacySnapshot;
    },
  };
  const ssrPdp = await fetchPdp(ssrSession, {
    site: 'uae-en',
    skuOrUrl: 'N200',
    mode: 'ssr',
    withCarousels: false,
  });
  assert.equal(ssrApiCalls, 0);
  assert.equal(ssrPageCalls, 1);
  assert.equal(ssrPdp.dataSource, 'pdp_ssr_ldjson');

  await assert.rejects(
    () => fetchPdp({}, { site: 'uae-en', skuOrUrl: 'N1', mode: 'bogus' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );

  let wafCalls = 0;
  let wafPageCalls = 0;
  const wafSession = {
    async fetchApiJson() {
      wafCalls += 1;
      throw new NoonToolError(ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED, 'blocked');
    },
    async loadPageSnapshot() {
      wafPageCalls += 1;
      return legacySnapshot;
    },
  };
  await assert.rejects(
    () =>
      fetchPdp(wafSession, {
        site: 'uae-en',
        skuOrUrl: 'N300',
        mode: 'auto',
        withCarousels: false,
      }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
  );
  assert.equal(wafCalls, 1, 'WAF must stop immediately with zero retries');
  assert.equal(wafPageCalls, 0, 'WAF must not fall through to SSR');
});

test('v1.2 parseBatchSkuInputs formats and fetchPdpBatch checkpoint/resume + 4-sheet XLSX export', async () => {
  const dir = await makeTempDir('batch-v12-');
  const makeProductPayload = (sku, price = 100) => ({
    product: {
      sku,
      product_title: `Product ${sku}`,
      long_description: 'Batch test product',
      brand: 'Samsung',
      brand_code: 'samsung',
      category_code: 'storage',
      offer_code: 'o1',
      specifications: [
        { name: 'Model Number', value: `M-${sku}` },
        { name: 'Color', value: 'Black' },
      ],
      variants: [
        {
          variant: 'Default',
          offers: [
            {
              offer_code: 'o1',
              sku,
              store_name: 'Seller A',
              partner_code: 'pa',
              price,
              sale_price: price - 10,
              stock: 5,
              is_buyable: true,
              seller_rating: 4.5,
              seller_rating_count: 10,
            },
            {
              offer_code: 'o2',
              sku,
              store_name: 'Seller B',
              partner_code: 'pb',
              price: price + 5,
              stock: 2,
              is_buyable: true,
              seller_rating: 4.2,
              seller_rating_count: 5,
            },
          ],
        },
      ],
      product_rating: { value: 4.6, count: 100 },
    },
  });
  try {
    const txtPath = path.join(dir, 'skus.txt');
    await fs.writeFile(
      txtPath,
      '# comment\n\nN1\nhttps://www.noon.com/uae-en/slug/N2/p/\nN1\n',
      'utf8',
    );
    assert.deepEqual(parseBatchSkuInputs(txtPath, { fsModule: fsSync }), ['N1', 'N2']);

    const csvPath = path.join(dir, 'skus.csv');
    await fs.writeFile(csvPath, 'sku,name\nN3,SSD 3\nN4,"SSD, 4"\nN3,Dup\n', 'utf8');
    assert.deepEqual(parseBatchSkuInputs(csvPath), ['N3', 'N4']);

    const csvUrlPath = path.join(dir, 'urls.csv');
    await fs.writeFile(
      csvUrlPath,
      'product_url,name\nhttps://www.noon.com/uae-en/x/N5/p/,Five\n',
      'utf8',
    );
    assert.deepEqual(parseBatchSkuInputs(csvUrlPath), ['N5']);

    const itemsJsonPath = path.join(dir, 'items.json');
    await fs.writeFile(
      itemsJsonPath,
      JSON.stringify({ items: [{ sku: 'N6' }, { sku: 'N7' }] }),
      'utf8',
    );
    assert.deepEqual(parseBatchSkuInputs(itemsJsonPath), ['N6', 'N7']);

    const winnersJsonPath = path.join(dir, 'winners.json');
    await fs.writeFile(
      winnersJsonPath,
      JSON.stringify({ winners: [{ sku: 'N8' }, 'N9'] }),
      'utf8',
    );
    assert.deepEqual(parseBatchSkuInputs(winnersJsonPath), ['N8', 'N9']);

    const bareJsonPath = path.join(dir, 'bare.json');
    await fs.writeFile(
      bareJsonPath,
      JSON.stringify(['N10', { sku: 'N11' }, 'N10']),
      'utf8',
    );
    assert.deepEqual(parseBatchSkuInputs(bareJsonPath), ['N10', 'N11']);
    assert.deepEqual(parseBatchSkuInputs('N12, N13, N12'), ['N12', 'N13']);

    // Non-WAF per-SKU failure is recorded and the batch continues.
    const partialFailSession = {
      async fetchApiJson({ url }) {
        const match = url.match(/\/u\/-\/([^/]+)\/p\//);
        const sku = match ? decodeURIComponent(match[1]) : url;
        if (sku === 'N4') return { data: { product: null } };
        return { data: makeProductPayload(sku, 90) };
      },
      async loadPageSnapshot() {
        throw new Error('SSR should not be used');
      },
    };
    const partialFail = await fetchPdpBatch(partialFailSession, {
      site: 'uae-en',
      skus: ['N4', 'N5'],
      mode: 'api',
      withCarousels: false,
    });
    assert.equal(partialFail.totalRequested, 2);
    assert.equal(partialFail.succeededCount, 1);
    assert.equal(partialFail.failedCount, 1);
    assert.equal(partialFail.rows.length, 1);
    assert.equal(partialFail.rows[0].sku, 'N5');
    assert.equal(partialFail.errors.length, 1);
    assert.equal(partialFail.errors[0].sku, 'N4');
    assert.equal(partialFail.errors[0].ok, false);
    assert.ok(partialFail.errors[0].error.includes('no product'));

    const checkpointPath = path.join(dir, 'batch.checkpoint.jsonl');
    const skus = ['N1', 'N2', 'N3'];
    const run1Calls = [];
    const run1Session = {
      async fetchApiJson({ url }) {
        const match = url.match(/\/u\/-\/([^/]+)\/p\//);
        const sku = match ? decodeURIComponent(match[1]) : url;
        run1Calls.push(sku);
        if (sku === 'N2') {
          throw new NoonToolError(
            ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
            'blocked on N2',
            'verify manually',
            { status: 403 },
          );
        }
        if (sku === 'N3') throw new Error('must not fetch N3 after WAF abort');
        return { data: makeProductPayload(sku, 100) };
      },
      async loadPageSnapshot() {
        throw new Error('SSR should not be used');
      },
    };
    let run1Error = null;
    try {
      await fetchPdpBatch(run1Session, {
        site: 'uae-en',
        skus,
        mode: 'api',
        withCarousels: false,
        checkpointPath,
      });
    } catch (err) {
      run1Error = err;
    }
    assert.ok(run1Error instanceof NoonToolError);
    assert.equal(run1Error.code, ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED);
    assert.deepEqual(run1Calls, ['N1', 'N2']);
    const partial = run1Error.details.partialResult;
    assert.equal(partial.stoppedByWaf, true);
    assert.equal(partial.completedCount, 1);
    assert.deepEqual(partial.remainingSkus, ['N2', 'N3']);
    assert.equal(partial.rows.length, 1);
    assert.equal(partial.rows[0].sku, 'N1');
    assert.equal(partial.checkpointPath, checkpointPath);
    const checkpointLines1 = (await fs.readFile(checkpointPath, 'utf8'))
      .trim()
      .split(/\r?\n/);
    assert.equal(checkpointLines1.length, 1);
    const checkpointEntry1 = JSON.parse(checkpointLines1[0]);
    assert.equal(checkpointEntry1.sku, 'N1');
    assert.equal(checkpointEntry1.ok, true);
    assert.equal(checkpointEntry1.row.sku, 'N1');
    assert.equal(checkpointEntry1.error, null);

    const run2Calls = [];
    const run2Session = {
      async fetchApiJson({ url }) {
        const match = url.match(/\/u\/-\/([^/]+)\/p\//);
        const sku = match ? decodeURIComponent(match[1]) : url;
        run2Calls.push(sku);
        if (sku === 'N1') throw new Error('N1 must be skipped via checkpoint resume');
        return { data: makeProductPayload(sku, 120) };
      },
      async loadPageSnapshot() {
        throw new Error('SSR should not be used');
      },
    };
    const run2 = await fetchPdpBatch(run2Session, {
      site: 'uae-en',
      skus,
      mode: 'api',
      withCarousels: false,
      checkpointPath,
    });
    assert.deepEqual(run2Calls, ['N2', 'N3']);
    assert.equal(run2.totalRequested, 3);
    assert.equal(run2.resumedCount, 1);
    assert.equal(run2.fetchedCount, 2);
    assert.equal(run2.succeededCount, 2);
    assert.equal(run2.failedCount, 0);
    assert.deepEqual(run2.rows.map((row) => row.sku), ['N1', 'N2', 'N3']);
    const rowN2 = run2.rows.find((row) => row.sku === 'N2');
    assert.equal(rowN2.data_source, 'catalog_v3_pdp_api');
    assert.equal(rowN2.site, 'uae-en');
    assert.equal(rowN2.currency, 'AED');
    assert.equal(rowN2.brand, 'Samsung');
    assert.equal(rowN2.brand_code, 'samsung');
    assert.equal(rowN2.name, 'Product N2');
    assert.equal(rowN2.model, 'M-N2');
    assert.equal(rowN2.color, 'Black');
    assert.equal(rowN2.category_code, 'storage');
    assert.equal(rowN2.price, 120);
    assert.equal(rowN2.sale_price, 110);
    assert.equal(rowN2.effective_price, 110);
    assert.equal(rowN2.stock, 5);
    assert.equal(rowN2.seller_name, 'Seller A');
    assert.equal(rowN2.total_offers_count, 2);
    assert.equal(rowN2.other_offers_count, 1);
    assert.equal(rowN2.min_offer_price, 110);
    assert.equal(rowN2.max_offer_price, 125);
    assert.equal(rowN2.all_sellers, 'Seller A; Seller B');
    assert.equal(rowN2.rating_value, 4.6);
    assert.equal(rowN2.rating_count, 100);
    assert.equal(rowN2.earliest_review_date, null);
    assert.equal(rowN2.spec_count, 2);
    assert.deepEqual(JSON.parse(rowN2.specifications_json), {
      'Model Number': 'M-N2',
      Color: 'Black',
    });
    assert.ok(rowN2.pdp_url.includes('/uae-en/-/N2/p/'));
    assert.ok(
      run2.specRows.some(
        (spec) =>
          spec.sku === 'N2' &&
          spec.name === 'Product N2' &&
          spec.spec_name === 'Model Number' &&
          spec.spec_value === 'M-N2',
      ),
    );
    assert.ok(
      run2.offerRows.some(
        (offer) =>
          offer.sku === 'N2' &&
          offer.offer_code === 'o1' &&
          offer.store_name === 'Seller A' &&
          offer.partner_code === 'pa' &&
          offer.effective_price === 110 &&
          offer.is_express === false &&
          offer.seller_rating === 4.5 &&
          offer.seller_rating_count === 10,
      ),
    );
    const checkpointLines2 = (await fs.readFile(checkpointPath, 'utf8'))
      .trim()
      .split(/\r?\n/);
    assert.equal(checkpointLines2.length, 3);

    const xlsxPath = path.join(dir, 'batch.xlsx');
    await exportDataToFile(xlsxPath, run2.rows, {
      format: 'xlsx',
      sheetName: 'Products',
      extraSheets: [
        { name: 'Specifications', rows: run2.specRows },
        { name: 'Offers', rows: run2.offerRows },
      ],
      meta: {
        command: 'pdp batch',
        site: 'uae-en',
        currency: 'AED',
        sweepSorts: false,
        coveragePct: null,
        coverageNote: null,
      },
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(xlsxPath);
    assert.deepEqual(workbook.worksheets.map((sheet) => sheet.name), [
      'Products',
      'Specifications',
      'Offers',
      'Meta',
    ]);
    assert.equal(workbook.getWorksheet('Products').rowCount, 4);
    assert.equal(workbook.getWorksheet('Specifications').rowCount, 7);
    assert.equal(workbook.getWorksheet('Offers').rowCount, 7);
    const metaSheet = workbook.getWorksheet('Meta');
    assert.equal(metaSheet.getRow(1).getCell(1).value, 'field');
    assert.equal(metaSheet.getRow(1).getCell(2).value, 'value');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v1.3.0 feature tests
// ---------------------------------------------------------------------------

function createReconnectMockClient(state, options = {}) {
  const listeners = new Map();
  const closeListeners = new Set();
  const emit = (method, params, sid) => {
    const handlers = listeners.get(method);
    if (!handlers) return;
    for (const handler of Array.from(handlers)) handler(params, sid);
  };
  const name = options.name || 'client';
  return {
    connected: false,
    closed: false,
    async connect() {
      this.connected = true;
      this.closed = false;
    },
    isConnected() {
      return Boolean(this.connected && !this.closed);
    },
    on(method, handler) {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(handler);
      return () => listeners.get(method)?.delete(handler);
    },
    onClose(handler) {
      closeListeners.add(handler);
      return () => closeListeners.delete(handler);
    },
    async openWorkingTab() {
      return { targetId: `tab-${name}`, sessionId: `sess-${name}` };
    },
    async closeWorkingTab(targetId) {
      state.closedTargets.push(targetId);
    },
    async close() {
      this.connected = false;
      this.closed = true;
      state.closedClients.push(name);
    },
    simulateClose() {
      this.connected = false;
      this.closed = true;
      for (const handler of Array.from(closeListeners)) {
        try {
          handler({ code: 1006, reason: 'simulated close' });
        } catch {
          // ignore handler failures in test double
        }
      }
    },
    async send(method, params = {}) {
      if (!this.connected) throw new Error('CDP client not connected');
      if (method === 'Target.createTarget') return { targetId: `tab-${name}` };
      if (method === 'Target.attachToTarget') return { sessionId: `sess-${name}` };
      if (method === 'Target.closeTarget') {
        state.closedTargets.push(params.targetId);
        return { success: true };
      }
      if (
        method === 'Network.enable' ||
        method === 'Page.enable' ||
        method === 'Runtime.enable'
      ) {
        return {};
      }
      if (method === 'Page.navigate') {
        const url = params.url;
        state.navigations.push(url);
        const match = url.match(/noon\.com\/([^/]+)\//);
        const site = match ? match[1] : 'uae-en';
        state.currentSite = site;
        setTimeout(() => {
          state.navSeq += 1;
          emit('Network.requestWillBeSent', {
            requestId: `req-${state.navSeq}`,
            request: {
              url: `https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/${site}/?ps=true`,
              method: 'GET',
              headers: {
                ...(MOCK_SITE_HEADERS[site] || MOCK_SITE_HEADERS['uae-en']),
                cookie: 'secret-cookie-value',
              },
            },
          });
          emit('Page.loadEventFired', { timestamp: Date.now() / 1000 });
        }, 1);
        return { frameId: 'frame-1' };
      }
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression || '');
        if (expression.includes('document.documentElement')) {
          return {
            result: {
              type: 'object',
              value: {
                lang: 'en-ae',
                hasSignIn: false,
                hasSignOut: true,
                coarseCity: 'Dubai',
              },
            },
          };
        }
        if (expression.includes('fetch(spec.url, init)')) {
          state.fetchCalls.push({ clientName: name, expression });
          if (options.throwEvaluate) throw new Error(options.throwEvaluate);
          if (options.waf || state.waf) {
            return {
              result: {
                type: 'object',
                value: {
                  ok: false,
                  status: 403,
                  url: 'https://www.noon.com/_vs/blocked',
                  contentType: 'text/html',
                  byteLength: 45,
                  elapsedMs: 4,
                  truncated: false,
                  text: '<html><body>Access Denied Reference #18.abc. Akamai</body></html>',
                  error: null,
                },
              },
            };
          }
          const payload = {
            hits: [{ sku: 'N1', name: 'Test SSD', price: 100, sale_price: 90 }],
            nbHits: 1,
            nbPages: 1,
          };
          const text = JSON.stringify(payload);
          return {
            result: {
              type: 'object',
              value: {
                ok: true,
                status: 200,
                url: 'https://www.noon.com/_vs/ok',
                contentType: 'application/json',
                byteLength: text.length,
                elapsedMs: 5,
                truncated: false,
                text,
                error: null,
              },
            },
          };
        }
        return { result: { type: 'undefined' } };
      }
      return {};
    },
  };
}

test('v1.3 F-01: CDP close hooks, session reconnect once, persistent CHROME_NOT_READY and WAF 0-retry', async () => {
  for (const message of [
    'Cannot send CDP method Runtime.evaluate: not connected',
    'CDP WebSocket closed (code 1006)',
    'Target closed',
    'Session closed',
    'Inspector detached',
    'read ECONNRESET',
    'socket hang up',
    'CDP client closed',
  ]) {
    assert.equal(isCdpDisconnectError(new Error(message)), true, message);
  }
  assert.equal(isCdpDisconnectError(new Error('HTTP 403 Access Denied')), false);
  assert.equal(isCdpDisconnectError(null), false);

  const cdpClient = new CdpClient();
  let closeEvents = 0;
  const offClose = cdpClient.onClose(() => {
    closeEvents += 1;
  });
  assert.equal(cdpClient.isConnected(), false);
  cdpClient.connected = true;
  cdpClient.ws = { readyState: 1 };
  assert.equal(cdpClient.isConnected(), true);
  cdpClient.closed = true;
  assert.equal(cdpClient.isConnected(), false);
  cdpClient.closed = false;
  cdpClient.ws = null;
  await cdpClient.close();
  assert.equal(closeEvents, 1);
  offClose();
  const cdpClient2 = new CdpClient();
  let unsubscribedEvents = 0;
  const offClose2 = cdpClient2.onClose(() => {
    unsubscribedEvents += 1;
  });
  offClose2();
  await cdpClient2.close();
  assert.equal(unsubscribedEvents, 0);

  const makeState = () => ({
    currentSite: 'uae-en',
    navigations: [],
    fetchCalls: [],
    closedTargets: [],
    closedClients: [],
    clients: [],
    wsUrls: [],
    navSeq: 0,
    waf: false,
  });
  const makeSession = (state, behaviors, logs) =>
    new NoonSession({
      cdpOptions: {
        ws: 'ws://127.0.0.1:9333/devtools/browser/mock-1',
        navigationSettleMs: 0,
        navigationTimeoutMs: 50,
      },
      minIntervalMs: 1500,
      logger: (message) => logs.push(String(message)),
      clientFactory: async ({ wsUrl }) => {
        state.wsUrls.push(wsUrl);
        const index = state.clients.length;
        const behavior = behaviors[index] || {};
        const client = createReconnectMockClient(state, {
          ...behavior,
          name: `client-${index + 1}`,
        });
        state.clients.push(client);
        return client;
      },
    });

  // 1. Simulated WS close -> onClose hook clears state -> next fetch reconnects to the new wsUrl.
  const state1 = makeState();
  const logs1 = [];
  const session1 = makeSession(state1, [{}, {}], logs1);
  await session1.connect();
  assert.equal(session1.isHealthy(), true);
  assert.equal(state1.clients.length, 1);
  state1.clients[0].simulateClose();
  assert.equal(session1.isHealthy(), false);
  assert.equal(session1.client, null);
  session1.cdpOptions.ws = 'ws://127.0.0.1:9333/devtools/browser/mock-2';
  const res1 = await session1.fetchApiJson({
    site: 'uae-en',
    url: 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search/?q=ssd',
  });
  assert.equal(res1.status, 200);
  assert.equal(res1.data.hits[0].sku, 'N1');
  assert.equal(state1.clients.length, 2);
  assert.deepEqual(state1.wsUrls, [
    'ws://127.0.0.1:9333/devtools/browser/mock-1',
    'ws://127.0.0.1:9333/devtools/browser/mock-2',
  ]);
  assert.equal(state1.fetchCalls.length, 1);
  assert.equal(state1.fetchCalls[0].clientName, 'client-2');
  await session1.close();

  // 2. Mid-operation CDP disconnect -> reconnect once, log, retry and succeed.
  const state2 = makeState();
  const logs2 = [];
  const session2 = makeSession(
    state2,
    [{ throwEvaluate: 'Cannot send CDP method Runtime.evaluate: not connected' }, {}],
    logs2,
  );
  await session2.connect();
  session2.cdpOptions.ws = 'ws://127.0.0.1:9333/devtools/browser/mock-3';
  const res2 = await session2.fetchApiJson({
    site: 'uae-en',
    url: 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search/?q=ssd',
  });
  assert.equal(res2.status, 200);
  assert.equal(state2.clients.length, 2);
  assert.ok(logs2.includes('[noon-session] CDP disconnected, reconnecting once...'));
  assert.deepEqual(state2.wsUrls, [
    'ws://127.0.0.1:9333/devtools/browser/mock-1',
    'ws://127.0.0.1:9333/devtools/browser/mock-3',
  ]);
  assert.equal(state2.clients[0].closed, true);
  assert.ok(state2.closedClients.includes('client-1'));
  assert.equal(state2.fetchCalls.length, 2);
  await session2.close();

  // 3. Persistent disconnect throws structured CHROME_NOT_READY (never UNKNOWN_ERROR), at most 1 retry.
  const state3 = makeState();
  const logs3 = [];
  const session3 = makeSession(
    state3,
    [
      { throwEvaluate: 'CDP WebSocket closed (code 1006)' },
      { throwEvaluate: 'CDP WebSocket closed (code 1006)' },
    ],
    logs3,
  );
  await session3.connect();
  await assert.rejects(
    () =>
      session3.fetchApiJson({
        site: 'uae-en',
        url: 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search/?q=ssd',
      }),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.CHROME_NOT_READY &&
      err.code !== 'UNKNOWN_ERROR' &&
      err.message.startsWith('Chrome CDP connection was lost during fetchApiJson:') &&
      err.details?.operation === 'fetchApiJson' &&
      err.remediation.includes('noon browser start'),
  );
  assert.equal(state3.clients.length, 2, 'must reconnect/retry at most once');
  assert.equal(
    logs3.filter((line) => line.includes('CDP disconnected, reconnecting once...')).length,
    1,
  );
  await session3.close();

  // 4. HTTP 403 WAF must stop immediately with 0 retries and NEVER trigger reconnect.
  const state4 = makeState();
  const logs4 = [];
  state4.waf = true;
  const session4 = makeSession(state4, [{}, {}], logs4);
  await session4.connect();
  await assert.rejects(
    () =>
      session4.fetchApiJson({
        site: 'uae-en',
        url: 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search/?q=ssd',
      }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
  );
  assert.equal(state4.clients.length, 1, 'WAF must never trigger reconnect');
  assert.equal(state4.fetchCalls.length, 1, 'WAF must have 0 retries');
  assert.equal(
    logs4.some((line) => line.includes('reconnecting once')),
    false,
  );
  assert.equal(state4.clients[0].closed, false);
  await session4.close();
});

test('v1.3 F-02: conditional coupon parsing, PDP normalization, SSR bestPriceDom and batch coupon columns', async () => {
  const first15Raw = [
    {
      code: 'FIRST15',
      title: 'Extra 15% off',
      detail: 'Extra 15% off your first order',
      terms: ['New users only'],
      autoApplied: false,
      url: '/uae-en/first15',
    },
  ];
  const first15 = parseConditionalCouponOffer(first15Raw, 515);
  assert.deepEqual(first15.allCouponCodes, ['FIRST15']);
  assert.equal(first15.discountTags.length, 1);
  assert.deepEqual(first15.discountTags[0], {
    code: 'FIRST15',
    title: 'Extra 15% off',
    detail: 'Extra 15% off your first order',
    terms: ['New users only'],
    autoApplied: false,
    url: '/uae-en/first15',
  });
  assert.deepEqual(first15.bestPriceWithOffers, {
    price: 437.75,
    save: 77.25,
    couponCode: 'FIRST15',
    title: 'Extra 15% off',
    detail: 'Extra 15% off your first order',
    terms: ['New users only'],
    minOrderAmount: null,
    capAmount: null,
    conditional: true,
    source: 'v3_discount_tags_estimated',
    stackable: false,
    couponRule: 'best_single_coupon_only',
  });

  const rak50Raw = {
    discount_tag_code: 'RAK50',
    discount_tag_title: 'Extra 15% off',
    discount_tag_detail: 'Extra 15% off up to 50 AED with your Rakbank Credit Cards',
    discount_tag_terms: [
      'Extra 15% up to 50 AED off',
      'Offer is applicable on an order value of 300 AED and above',
    ],
    discount_canonical_url: '/rakbank',
  };
  const rak50 = parseConditionalCouponOffer(rak50Raw, 500);
  assert.deepEqual(rak50.allCouponCodes, ['RAK50']);
  assert.equal(rak50.discountTags[0].url, '/rakbank');
  assert.equal(rak50.bestPriceWithOffers.price, 450);
  assert.equal(rak50.bestPriceWithOffers.save, 50);
  assert.equal(rak50.bestPriceWithOffers.capAmount, 50);
  assert.equal(rak50.bestPriceWithOffers.minOrderAmount, 300);
  assert.equal(rak50.bestPriceWithOffers.couponCode, 'RAK50');
  assert.equal(rak50.bestPriceWithOffers.conditional, true);
  const rak50BelowMin = parseConditionalCouponOffer(rak50Raw, 200);
  assert.equal(rak50BelowMin.bestPriceWithOffers, null);
  assert.deepEqual(rak50BelowMin.allCouponCodes, ['RAK50']);
  const cappedMax = parseConditionalCouponOffer(
    [{ code: 'MAX30', title: '20% off', detail: '20% off', terms: 'max cashback AED 30' }],
    200,
  );
  assert.equal(cappedMax.bestPriceWithOffers.save, 30);
  assert.equal(cappedMax.bestPriceWithOffers.price, 170);
  assert.equal(cappedMax.bestPriceWithOffers.capAmount, 30);

  const first15Payload = {
    product: {
      sku: 'N515',
      product_title: 'Coupon SSD',
      brand: 'Samsung',
      offer_code: 'o1',
      variants: [
        {
          variant: '1TB',
          offers: [
            {
              offer_code: 'o1',
              sku: 'N515',
              store_name: 'Noon',
              partner_code: 'p1',
              price: 600,
              sale_price: 515,
              stock: 3,
              is_buyable: true,
              discount_tags: first15Raw,
              payment_offers: {
                items: [
                  { name: 'Emirates NBD', message: '<b>10%</b> cashback' },
                  { name: 'ADCB', message: '5% off' },
                ],
              },
              cobrand_cashback_data: {
                visa: { message: '<p>5% cashback</p>' },
                mastercard: { message: '3% cashback' },
              },
            },
          ],
        },
      ],
      product_rating: { value: 4.6, count: 10 },
    },
  };
  const normalizedPdp = normalizePdpApiResponse(first15Payload, {
    siteConfig: resolveSite('uae-en'),
    sku: 'N515',
    pdpUrl: 'https://www.noon.com/uae-en/-/N515/p/',
  });
  assert.deepEqual(normalizedPdp.discountTags, first15.discountTags);
  assert.deepEqual(normalizedPdp.allCouponCodes, ['FIRST15']);
  assert.equal(normalizedPdp.bestPriceWithOffers.price, 437.75);
  assert.equal(normalizedPdp.bestPriceWithOffers.save, 77.25);
  assert.equal(normalizedPdp.bestPriceWithOffers.conditional, true);
  assert.equal(normalizedPdp.bestPriceWithOffers.source, 'v3_discount_tags_estimated');
  assert.deepEqual(normalizedPdp.paymentOffers, [
    { name: 'Emirates NBD', message: '10% cashback' },
    { name: 'ADCB', message: '5% off' },
  ]);
  assert.deepEqual(normalizedPdp.cobrandCashback, {
    visa: '5% cashback',
    mastercard: '3% cashback',
  });

  const rakPayload = {
    product: {
      sku: 'N500',
      product_title: 'Rakbank SSD',
      brand: 'Samsung',
      offer_code: 'o1',
      variants: [
        {
          variant: '1TB',
          offers: [
            {
              offer_code: 'o1',
              sku: 'N500',
              store_name: 'Noon',
              price: 550,
              sale_price: 500,
              stock: 2,
              is_buyable: true,
              ...rak50Raw,
            },
          ],
        },
      ],
    },
  };
  const normalizedRak = normalizePdpApiResponse(rakPayload, {
    siteConfig: resolveSite('uae-en'),
    sku: 'N500',
  });
  assert.equal(normalizedRak.bestPriceWithOffers.price, 450);
  assert.equal(normalizedRak.bestPriceWithOffers.couponCode, 'RAK50');
  assert.equal(normalizedRak.bestPriceWithOffers.capAmount, 50);
  assert.equal(normalizedRak.bestPriceWithOffers.minOrderAmount, 300);
  assert.equal(normalizedRak.discountTags[0].url, '/rakbank');

  const emptyPdp = normalizePdpApiResponse(
    { product: { sku: 'N0', product_title: 'Empty' } },
    { siteConfig: resolveSite('uae-en'), sku: 'N0' },
  );
  assert.deepEqual(emptyPdp.discountTags, []);
  assert.deepEqual(emptyPdp.allCouponCodes, []);
  assert.equal(emptyPdp.bestPriceWithOffers, null);
  assert.deepEqual(emptyPdp.paymentOffers, []);
  assert.equal(emptyPdp.cobrandCashback, null);

  const legacySsrSnapshot = {
    url: 'https://www.noon.com/uae-en/-/N700/p/',
    title: 'DOM PDP',
    ldJson: [
      {
        '@type': 'Product',
        name: 'DOM SSD',
        brand: { name: 'Crucial' },
        offers: { price: 515, priceCurrency: 'AED' },
      },
    ],
    capturedNetworkJson: [],
  };
  const ssrSnapshotWithBestPrice = {
    ...legacySsrSnapshot,
    bestPriceDom: {
      price: 437.75,
      save: 77.25,
      couponCode: 'FIRST15',
      note: 'Best Price with FIRST15',
      allCouponCodes: ['FIRST15', 'RAK50'],
    },
  };
  const ssrPdp = await fetchPdp(
    {
      async loadPageSnapshot() {
        return ssrSnapshotWithBestPrice;
      },
    },
    { site: 'uae-en', skuOrUrl: 'N700', mode: 'ssr', withCarousels: false },
  );
  assert.deepEqual(ssrPdp.bestPriceWithOffers, {
    price: 437.75,
    save: 77.25,
    couponCode: 'FIRST15',
    note: 'Best Price with FIRST15',
    conditional: true,
    source: 'pdp_dom_best_price_v2',
    stackable: false,
    couponRule: 'best_single_coupon_only',
  });
  assert.deepEqual(ssrPdp.allCouponCodes, ['FIRST15', 'RAK50']);
  assert.deepEqual(ssrPdp.discountTags, []);
  assert.deepEqual(ssrPdp.paymentOffers, []);
  assert.equal(ssrPdp.cobrandCashback, null);

  const noPriceDomPdp = await fetchPdp(
    {
      async loadPageSnapshot() {
        return {
          ...legacySsrSnapshot,
          bestPriceDom: { price: null, allCouponCodes: ['X'] },
        };
      },
    },
    { site: 'uae-en', skuOrUrl: 'N700', mode: 'ssr', withCarousels: false },
  );
  assert.equal(noPriceDomPdp.bestPriceWithOffers, null);
  assert.deepEqual(noPriceDomPdp.allCouponCodes, ['X']);

  const batchPayload = {
    product: {
      sku: 'N600',
      product_title: 'Batch Coupon SSD',
      brand: 'Samsung',
      offer_code: 'o1',
      variants: [
        {
          variant: '1TB',
          offers: [
            {
              offer_code: 'o1',
              sku: 'N600',
              store_name: 'Seller',
              price: 600,
              sale_price: 515,
              stock: 2,
              is_buyable: true,
              discount_tags: [
                {
                  code: 'FIRST15',
                  title: 'Extra 15% off',
                  detail: 'Extra 15% off your first order',
                  terms: 'New users only',
                },
                {
                  code: 'RAK50',
                  title: 'Extra 15% off',
                  detail: 'Extra 15% off up to 50 AED',
                  terms: ['Offer is applicable on an order value of 300 AED and above'],
                },
              ],
            },
          ],
        },
      ],
      product_rating: { value: 4.5, count: 5 },
    },
  };
  const batchResult = await fetchPdpBatch(
    {
      async fetchApiJson() {
        return { data: batchPayload };
      },
      async loadPageSnapshot() {
        throw new Error('SSR should not be used');
      },
    },
    { site: 'uae-en', skus: ['N600'], mode: 'api', withCarousels: false },
  );
  assert.equal(batchResult.rows.length, 1);
  const batchRow = batchResult.rows[0];
  assert.equal(batchRow.best_price_with_offers, 437.75);
  assert.equal(batchRow.best_price_save, 77.25);
  assert.equal(batchRow.best_price_coupon_code, 'FIRST15');
  assert.equal(batchRow.best_price_conditional, true);
  assert.equal(batchRow.all_coupon_codes, 'FIRST15; RAK50');
});

test('v1.3 F-03/F-06: low_stock_nudge_value, lowest_price_window and nudges_structured normalization', () => {
  assert.equal(SLIM_PRODUCT_COLUMNS.indexOf('offer_count_in_listing'), SLIM_PRODUCT_COLUMNS.indexOf('offer_code') + 1);
  assert.equal(SLIM_PRODUCT_COLUMNS.indexOf('seen_offer_codes'), SLIM_PRODUCT_COLUMNS.indexOf('offer_code') + 2);
  assert.equal(SLIM_PRODUCT_COLUMNS.indexOf('low_stock_nudge_value'), SLIM_PRODUCT_COLUMNS.indexOf('low_stock_nudge') + 1);
  assert.equal(SLIM_PRODUCT_COLUMNS.indexOf('lowest_price_window'), SLIM_PRODUCT_COLUMNS.indexOf('is_selling_fast') + 1);
  assert.equal(SLIM_PRODUCT_COLUMNS.indexOf('nudges_structured'), SLIM_PRODUCT_COLUMNS.indexOf('badges_or_nudges') + 1);

  assert.equal(extractLowStockNudgeValue({ low_stock_nudge_value: 4 }, null), 4);
  assert.equal(extractLowStockNudgeValue({ lowStockNudgeValue: '7' }, null), 7);
  assert.equal(extractLowStockNudgeValue({}, 'Only 3 left in stock'), 3);
  assert.equal(extractLowStockNudgeValue({}, 'Hurry last 2 left'), 2);
  assert.equal(extractLowStockNudgeValue({}, 'in stock'), null);
  assert.equal(extractLowStockNudgeValue({}, null), null);

  assert.equal(
    extractLowestPriceWindow({ nudges: [{ code: 'price', text: 'Lowest price in 7 days' }] }),
    '7_days',
  );
  assert.equal(
    extractLowestPriceWindow({ nudges: [{ code: 'price', text: 'Lowest price in 30 days' }] }),
    '30_days',
  );
  assert.equal(
    extractLowestPriceWindow({ nudges: [{ code: 'price', text: 'Lowest price in a year' }] }),
    '365_days',
  );
  assert.equal(
    extractLowestPriceWindow({ nudges: [{ text: 'Lowest price in 365 days' }] }),
    '365_days',
  );
  assert.equal(
    extractLowestPriceWindow({ nudges: [{ code: 'cbs', text: '#1 in SSD' }] }),
    null,
  );
  assert.equal(extractLowestPriceWindow({ nudges: [] }), null);
  assert.equal(extractLowestPriceWindow({}), null);

  assert.deepEqual(
    normalizeStructuredNudges({
      nudges: [
        { code: 'cbs', text: '#16 in Internal Solid State Drives' },
        { text: 'Selling fast' },
        'Lowest price in 30 days',
        { foo: 'bar' },
      ],
    }),
    [
      { code: 'cbs', text: '#16 in Internal Solid State Drives' },
      { code: null, text: 'Selling fast' },
      { code: null, text: 'Lowest price in 30 days' },
    ],
  );
  assert.equal(normalizeStructuredNudges({ nudges: [] }), null);
  assert.equal(normalizeStructuredNudges({ nudges: 'not-array' }), null);
  assert.equal(normalizeStructuredNudges({}), null);

  const row = normalizeCatalogHit(
    {
      sku: 'L1',
      name: 'Low Stock SSD',
      price: 100,
      sale_price: 90,
      stock: 2,
      low_stock_nudge_value: 4,
      nudges: [
        { code: 'stock_left', text: 'Only 4 left in stock' },
        { code: 'price', text: 'Lowest price in 30 days' },
        { code: 'selling_fast', text: 'Selling out fast' },
        { code: 'cbs', text: '#3 in SSD' },
      ],
    },
    { site: 'uae-en' },
  );
  assert.equal(row.stock, 2);
  assert.equal(row.low_stock_nudge, 'Only 4 left in stock');
  assert.equal(row.low_stock_nudge_value, 4);
  assert.equal(row.is_selling_fast, true);
  assert.equal(row.lowest_price_window, '30_days');
  assert.ok(Array.isArray(row.nudges_structured));
  assert.equal(row.nudges_structured.length, 4);
  assert.deepEqual(row.nudges_structured[1], {
    code: 'price',
    text: 'Lowest price in 30 days',
  });
  assert.ok(typeof row.badges_or_nudges === 'string' && row.badges_or_nudges.includes('Selling out fast'));

  const fallbackRow = normalizeCatalogHit(
    {
      sku: 'L2',
      name: 'Fallback Low Stock SSD',
      stock: 3,
      nudges: [{ code: 'stock_left', text: 'Only 3 left in stock' }],
    },
    { site: 'uae-en' },
  );
  assert.equal(fallbackRow.low_stock_nudge, 'Only 3 left in stock');
  assert.equal(fallbackRow.low_stock_nudge_value, 3);
  assert.equal(fallbackRow.lowest_price_window, null);
  assert.deepEqual(fallbackRow.nudges_structured, [
    { code: 'stock_left', text: 'Only 3 left in stock' },
  ]);

  const noNudges = normalizeCatalogHit(
    { sku: 'L3', name: 'No Nudges', stock: 1 },
    { site: 'uae-en' },
  );
  assert.equal(noNudges.low_stock_nudge_value, null);
  assert.equal(noNudges.lowest_price_window, null);
  assert.equal(noNudges.nudges_structured, null);
});

test('v1.3 F-04/F-07: multi-offer transparency, keepOffers and pre/post-filter metadata', async () => {
  const items = [
    { sku: 'S1', offer_code: 'O1', is_sponsored: false, name: 'A', price: 100 },
    { sku: 'S1', offer_code: 'O2', is_sponsored: false, name: 'B', price: 110 },
    { sku: 'S1', offer_code: 'O1', is_sponsored: true, name: 'A ad', price: 100 },
    { sku: 'S1', offer_code: 'O1', is_sponsored: false, name: 'A duplicate', price: 100 },
    { sku: 'S2', offer_code: 'O3', is_sponsored: false, name: 'C', price: 50 },
    { sku: 'S3', offer_code: null, is_sponsored: false, name: 'D', price: 70 },
  ];
  const defaultResult = dedupeProducts(items);
  assert.equal(defaultResult.rawCount, 6);
  assert.equal(defaultResult.adCount, 1);
  assert.equal(defaultResult.duplicateCount, 3);
  assert.equal(defaultResult.uniqueSkuCount, 3);
  assert.equal(defaultResult.multiOfferSkuCount, 1);
  const bySku = new Map(defaultResult.items.map((item) => [item.sku, item]));
  assert.equal(bySku.get('S1').name, 'A');
  assert.equal(bySku.get('S1').offer_count_in_listing, 2);
  assert.equal(bySku.get('S1').seen_offer_codes, 'O1,O2');
  assert.equal(bySku.get('S2').offer_count_in_listing, 1);
  assert.equal(bySku.get('S2').seen_offer_codes, 'O3');
  assert.equal(bySku.get('S3').offer_count_in_listing, 1);
  assert.equal(bySku.get('S3').seen_offer_codes, null);

  const keepResult = dedupeProducts(items, { keepOffers: true });
  assert.equal(keepResult.rawCount, 6);
  assert.equal(keepResult.adCount, 1);
  assert.equal(keepResult.multiOfferSkuCount, 1);
  assert.equal(keepResult.duplicateCount, 2);
  assert.equal(keepResult.items.length, 4);
  assert.equal(keepResult.uniqueSkuCount, 4);
  const keptS1 = keepResult.items.filter((item) => item.sku === 'S1');
  assert.equal(keptS1.length, 2);
  assert.deepEqual(keptS1.map((item) => item.offer_code).sort(), ['O1', 'O2']);
  assert.ok(
    keptS1.every(
      (item) => item.offer_count_in_listing === 2 && item.seen_offer_codes === 'O1,O2',
    ),
  );
  const keptS1O1 = keptS1.find((item) => item.offer_code === 'O1');
  assert.equal(keptS1O1.name, 'A');
  assert.equal(keptS1O1.is_sponsored, false);
  const organicKeep = dedupeProducts(items, { excludeAds: true, keepOffers: true });
  assert.ok(organicKeep.items.every((item) => !item.is_sponsored));
  assert.equal(organicKeep.multiOfferSkuCount, 1);

  const hitsByPage = {
    1: [
      { sku: 'S1', offer_code: 'O1', is_ad: false, name: 'A', price: 100 },
      { sku: 'S1', offer_code: 'O2', is_ad: false, name: 'B', price: 110 },
      { sku: 'S2', offer_code: 'O3', is_ad: false, name: 'C', price: 50 },
    ],
    2: [
      { sku: 'S1', offer_code: 'O1', is_ad: false, name: 'A', price: 100 },
      { sku: 'S2', offer_code: 'O3', is_ad: false, name: 'C dup', price: 50 },
    ],
  };
  const mockSearchSession = {
    async fetchApiJson({ url }) {
      const page = Number(new URL(url).searchParams.get('page') || 1);
      return {
        data: {
          hits: hitsByPage[page] || [],
          nbHits: 10,
          nbPages: 2,
          hitsPerPage: 3,
        },
      };
    },
  };
  const rawCatalog = await fetchSearch(mockSearchSession, {
    site: 'uae-en',
    query: 'ssd',
    pages: 2,
  });
  assert.deepEqual(rawCatalog.hitsPerPageObserved, [3, 2]);
  assert.equal(rawCatalog.keepOffers, false);
  assert.equal(rawCatalog.multiOfferSkuCount, 1);
  assert.equal(rawCatalog.rawRowCount, 5);
  assert.equal(rawCatalog.items.length, 5);
  assert.ok(
    rawCatalog.items
      .filter((item) => item.sku === 'S1')
      .every(
        (item) => item.offer_count_in_listing === 2 && item.seen_offer_codes === 'O1,O2',
      ),
  );
  assert.ok(
    rawCatalog.items
      .filter((item) => item.sku === 'S2')
      .every(
        (item) => item.offer_count_in_listing === 1 && item.seen_offer_codes === 'O3',
      ),
  );
  const keepCatalog = await fetchSearch(mockSearchSession, {
    site: 'uae-en',
    query: 'ssd',
    pages: 2,
    keepOffers: true,
  });
  assert.equal(keepCatalog.keepOffers, true);
  assert.equal(keepCatalog.duplicateCount, 2);
  assert.equal(keepCatalog.items.length, 3);
  assert.equal(keepCatalog.multiOfferSkuCount, 1);
  assert.equal(keepCatalog.items.filter((item) => item.sku === 'S1').length, 2);
  assert.equal(keepCatalog.rawRowCount, 5);
  const dedupeCatalog = await fetchSearch(mockSearchSession, {
    site: 'uae-en',
    query: 'ssd',
    pages: 2,
    dedupe: true,
  });
  assert.equal(dedupeCatalog.keepOffers, false);
  assert.equal(dedupeCatalog.duplicateCount, 3);
  assert.equal(dedupeCatalog.items.length, 2);
});

test('v1.3 F-08: snapshot replaceSameDay and diff comparability guards', async () => {
  const dir = await makeTempDir('v13-snap-');
  const dbPath = path.join(dir, 'v13.sqlite');
  const store = new SnapshotStore(dbPath);
  try {
    const day1 = '2026-12-20T08:00:00Z';
    const run1 = store.saveSnapshot({
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'category',
      targetKey: 'data-storage',
      fulfillmentFilter: 'all',
      params: { pages: 1 },
      nbHits: 10,
      nbPages: 1,
      pagesFetched: 1,
      items: [makeSlim({ sku: 'A1', name: 'Replace Old', price: 100, sale_price: 90 })],
      capturedAtUtc: day1,
    });
    assert.deepEqual(run1.replacedRunIds, []);
    const run2 = store.saveSnapshot({
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'category',
      targetKey: 'data-storage',
      fulfillmentFilter: 'all',
      params: { pages: 1 },
      nbHits: 12,
      nbPages: 1,
      pagesFetched: 1,
      items: [makeSlim({ sku: 'B1', name: 'Replace New', price: 120, sale_price: 110 })],
      capturedAtUtc: '2026-12-20T10:00:00Z',
      replaceSameDay: true,
    });
    assert.deepEqual(run2.replacedRunIds, [run1.runId]);
    const runsAfterReplace = store.listSnapshots({ site: 'uae-en', targetKey: 'data-storage' });
    assert.equal(runsAfterReplace.length, 1);
    assert.equal(runsAfterReplace[0].runId, run2.runId);
    const oldSnapshots = store.db
      .prepare('SELECT COUNT(*) AS c FROM product_snapshots WHERE run_id = ?')
      .get(run1.runId);
    assert.equal(Number(oldSnapshots.c), 0);
    const otherTargetRun = store.saveSnapshot({
      site: 'uae-en',
      currency: 'AED',
      sourceType: 'category',
      targetKey: 'other-target',
      fulfillmentFilter: 'all',
      params: { pages: 1 },
      nbHits: 5,
      nbPages: 1,
      pagesFetched: 1,
      items: [makeSlim({ sku: 'C1', name: 'Other Target', price: 50, sale_price: 45 })],
      capturedAtUtc: day1,
      replaceSameDay: true,
    });
    assert.deepEqual(otherTargetRun.replacedRunIds, []);

    const savePair = (targetKey, from, to) => {
      store.saveSnapshot({
        site: 'uae-en',
        currency: 'AED',
        sourceType: 'category',
        targetKey,
        fulfillmentFilter: from.fulfillmentFilter,
        params: { pages: from.pagesFetched },
        nbHits: 10,
        nbPages: 2,
        pagesFetched: from.pagesFetched,
        items: [makeSlim({ sku: 'N1', name: 'Normal SSD', price: 100, sale_price: 90 })],
        capturedAtUtc: from.capturedAtUtc,
      });
      return store.saveSnapshot({
        site: 'uae-en',
        currency: 'AED',
        sourceType: 'category',
        targetKey,
        fulfillmentFilter: to.fulfillmentFilter,
        params: { pages: to.pagesFetched },
        nbHits: 10,
        nbPages: 2,
        pagesFetched: to.pagesFetched,
        items: [makeSlim({ sku: 'N1', name: 'Normal SSD', price: 100, sale_price: 90 })],
        capturedAtUtc: to.capturedAtUtc,
      });
    };

    savePair(
      'same-day',
      { capturedAtUtc: '2026-12-21T08:00:00Z', pagesFetched: 1, fulfillmentFilter: 'all' },
      { capturedAtUtc: '2026-12-21T08:30:00Z', pagesFetched: 1, fulfillmentFilter: 'all' },
    );
    const sameDayDiff = store.diffSnapshots({
      site: 'uae-en',
      targetKey: 'same-day',
      sourceType: 'category',
    });
    assert.equal(sameDayDiff.comparable, false);
    assert.deepEqual(sameDayDiff.comparabilityWarnings, [
      'Snapshots are less than 1 hour apart (same-day diff); velocity and rank deltas may be noisy.',
    ]);
    assert.equal(sameDayDiff.summary.comparable, false);
    assert.deepEqual(
      sameDayDiff.summary.comparabilityWarnings,
      sameDayDiff.comparabilityWarnings,
    );

    savePair(
      'depth-diff',
      { capturedAtUtc: '2026-12-10T00:00:00Z', pagesFetched: 1, fulfillmentFilter: 'all' },
      { capturedAtUtc: '2026-12-12T00:00:00Z', pagesFetched: 2, fulfillmentFilter: 'all' },
    );
    const depthDiff = store.diffSnapshots({
      site: 'uae-en',
      targetKey: 'depth-diff',
      sourceType: 'category',
    });
    assert.equal(depthDiff.comparable, false);
    assert.deepEqual(depthDiff.comparabilityWarnings, [
      'Different page depth (from=1 pages vs to=2 pages); newSkus/droppedSkus counts are not directly comparable.',
    ]);
    assert.equal(depthDiff.summary.comparable, false);
    assert.deepEqual(depthDiff.summary.comparabilityWarnings, depthDiff.comparabilityWarnings);

    savePair(
      'fulfillment-diff',
      { capturedAtUtc: '2026-12-10T00:00:00Z', pagesFetched: 1, fulfillmentFilter: 'all' },
      { capturedAtUtc: '2026-12-12T00:00:00Z', pagesFetched: 1, fulfillmentFilter: 'rocket' },
    );
    const fulfillmentDiff = store.diffSnapshots({
      site: 'uae-en',
      targetKey: 'fulfillment-diff',
      sourceType: 'category',
    });
    assert.equal(fulfillmentDiff.comparable, false);
    assert.deepEqual(fulfillmentDiff.comparabilityWarnings, [
      'Different fulfillment filter (from=all vs to=rocket).',
    ]);
    assert.equal(fulfillmentDiff.summary.comparable, false);

    savePair(
      'normal-diff',
      { capturedAtUtc: '2026-12-01T00:00:00Z', pagesFetched: 1, fulfillmentFilter: 'all' },
      { capturedAtUtc: '2026-12-11T00:00:00Z', pagesFetched: 1, fulfillmentFilter: 'all' },
    );
    const normalDiff = store.diffSnapshots({
      site: 'uae-en',
      targetKey: 'normal-diff',
      sourceType: 'category',
    });
    assert.equal(normalDiff.comparable, true);
    assert.deepEqual(normalDiff.comparabilityWarnings, []);
    assert.equal(normalDiff.summary.comparable, true);
    assert.deepEqual(normalDiff.summary.comparabilityWarnings, []);
  } finally {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.3 F-09: local rankAndLimitProducts and fetchSearch integration', async () => {
  assert.deepEqual([...RANK_BY_OPTIONS], [
    'rating_count',
    'rating_value',
    'bsr',
    'effective_price_asc',
    'effective_price_desc',
    'discount_pct',
  ]);
  assert.equal(Object.isFrozen(RANK_BY_OPTIONS), true);

  const items = [
    {
      sku: 'B',
      rating_count: 10,
      rating_value: 4.5,
      bsr_numeric: 30,
      sale_price: 200,
      discount_pct: 10,
    },
    {
      sku: 'A',
      rating_count: 50,
      rating_value: 4.5,
      bsr_numeric: 10,
      price: 100,
      discount_pct: null,
    },
    {
      sku: 'C',
      rating_count: null,
      rating_value: 4.9,
      bsr_numeric: null,
      best_price: 50,
      discount_pct: 25,
    },
    {
      sku: 'D',
      rating_count: 50,
      rating_value: 4.2,
      bsr_numeric: 5,
      price: 300,
      discount_pct: 5,
    },
  ];
  const skus = (result) => result.items.map((item) => item.sku);
  assert.deepEqual(skus(rankAndLimitProducts(items, { rankBy: 'rating_count' })), [
    'D',
    'A',
    'B',
    'C',
  ]);
  assert.deepEqual(skus(rankAndLimitProducts(items, { rankBy: 'rating_value' })), [
    'C',
    'A',
    'B',
    'D',
  ]);
  assert.deepEqual(skus(rankAndLimitProducts(items, { rankBy: 'bsr' })), [
    'D',
    'A',
    'B',
    'C',
  ]);
  assert.deepEqual(skus(rankAndLimitProducts(items, { rankBy: 'effective_price_asc' })), [
    'C',
    'A',
    'B',
    'D',
  ]);
  assert.deepEqual(skus(rankAndLimitProducts(items, { rankBy: 'effective_price_desc' })), [
    'D',
    'B',
    'A',
    'C',
  ]);
  assert.deepEqual(skus(rankAndLimitProducts(items, { rankBy: 'discount_pct' })), [
    'C',
    'B',
    'D',
    'A',
  ]);
  const topRated = rankAndLimitProducts(items, { rankBy: 'rating_count', top: 2 });
  assert.deepEqual(skus(topRated), ['D', 'A']);
  assert.equal(topRated.preTopCount, 4);
  const topOnly = rankAndLimitProducts(items, { top: 2 });
  assert.deepEqual(skus(topOnly), ['B', 'A']);
  assert.equal(topOnly.preTopCount, 4);
  const tieItems = [
    { sku: 'Z', rating_count: 1, bsr_numeric: null },
    { sku: 'Y', rating_count: 1, bsr_numeric: null },
  ];
  assert.deepEqual(skus(rankAndLimitProducts(tieItems, { rankBy: 'rating_count' })), [
    'Y',
    'Z',
  ]);
  assert.throws(
    () => rankAndLimitProducts(items, { rankBy: 'bogus' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  for (const badTop of [0, -1, 1.5, 'abc']) {
    assert.throws(
      () => rankAndLimitProducts(items, { top: badTop }),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
    );
  }

  const rankHits = [
    {
      sku: 'R1',
      name: 'Keep SSD cheap',
      brand: 'Samsung',
      price: 50,
      rating_count: 5,
      rating_value: 4.1,
      bsr_numeric: 100,
      discount_pct: 5,
    },
    {
      sku: 'R2',
      name: 'Keep SSD mid',
      brand: 'Samsung',
      price: 150,
      rating_count: 50,
      rating_value: 4.8,
      bsr_numeric: 10,
      discount_pct: 20,
    },
    {
      sku: 'R3',
      name: 'Drop HDD',
      brand: 'Samsung',
      price: 10,
      rating_count: 100,
      rating_value: 4.9,
      bsr_numeric: 1,
      discount_pct: 30,
    },
    {
      sku: 'R4',
      name: 'Keep SSD high',
      brand: 'Samsung',
      price: 250,
      rating_count: 20,
      rating_value: 4.5,
      bsr_numeric: 20,
      discount_pct: null,
    },
  ];
  let rankSessionCalls = 0;
  const rankSession = {
    async fetchApiJson() {
      rankSessionCalls += 1;
      return {
        data: { hits: rankHits, nbHits: 4, nbPages: 1, hitsPerPage: 4 },
      };
    },
  };
  const ranked = await fetchSearch(rankSession, {
    site: 'uae-en',
    query: 'ssd',
    titleInclude: 'ssd',
    rankBy: 'effective_price_asc',
    top: 2,
  });
  assert.equal(rankSessionCalls, 1);
  assert.equal(ranked.rankBy, 'effective_price_asc');
  assert.equal(ranked.top, 2);
  assert.equal(ranked.filteredOutCount, 1);
  assert.deepEqual(ranked.items.map((item) => item.sku), ['R1', 'R2']);
  const rankedByRating = await fetchSearch(rankSession, {
    site: 'uae-en',
    query: 'ssd',
    rankBy: 'rating_count',
    top: 2,
  });
  assert.deepEqual(rankedByRating.items.map((item) => item.sku), ['R3', 'R2']);
  rankSessionCalls = 0;
  await assert.rejects(
    () => fetchSearch(rankSession, { site: 'uae-en', query: 'ssd', rankBy: 'bogus' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.equal(rankSessionCalls, 0, 'invalid rankBy must fail before any network fetch');
});

test('v1.3 F-11: docs truthfulness, SKILL byte-equality and embedded prompt sync', async () => {
  const readme = await fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const install = await fs.readFile(path.join(REPO_ROOT, 'INSTALL_PROMPT.md'), 'utf8');
  const skill = await fs.readFile(
    path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  const pluginSkill = await fs.readFile(
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  const agents = await fs.readFile(
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'rules', 'AGENTS.md'),
    'utf8',
  );
  const report = await fs.readFile(
    path.join(REPO_ROOT, 'reports', 'noon-api-audit-report.md'),
    'utf8',
  );
  assert.equal(skill, pluginSkill);
  const fenceRe = /````markdown\r?\n([\s\S]*?)\r?\n````/;
  const readmePrompt = readme.match(fenceRe)?.[1] || '';
  const installPrompt = install.match(fenceRe)?.[1] || '';
  assert.ok(readmePrompt.length > 100);
  assert.equal(readmePrompt, installPrompt);
  for (const doc of [readme, install, skill, agents]) {
    for (const required of [
      'Best Price with offers',
      'low_stock_nudge_value',
      'lowest_price_window',
      'nudges_structured',
      'discountTags',
      'bestPriceWithOffers',
      'paymentOffers',
      '--keep-offers',
      'offer_count_in_listing',
      'multiOfferSkuCount',
      '--rank-by',
      '--top',
      'comparable',
      'comparabilityWarnings',
      '--replace-today',
      'no-backfill',
      'listPrice',
    ]) {
      assert.ok(doc.includes(required), `missing "${required}" in public docs`);
    }
    assert.ok(doc.includes('stock'));
    assert.ok(doc.includes('best_price'));
    assert.ok(!doc.includes('127.0.0.1:17897'), 'personal proxy leaked into public docs');
  }
  assert.ok(report.includes('封顶 <= 10'));
  assert.ok(report.includes('low_stock_nudge_value'));
  assert.ok(report.includes('Best Price with offers'));
});

// ---------------------------------------------------------------------------
// v1.4.0 feature tests
// ---------------------------------------------------------------------------

test('v1.4 F-01: PDP batch field parity, structured BSR, nudges/stock signals and stackable:false', async () => {
  const productPayload = (sku) => ({
    product: {
      sku,
      product_title: `Parity ${sku} SSD`,
      long_description: 'Full long description text',
      feature_bullets: ['Fast', 'Reliable', '5-year warranty'],
      brand: 'Kingston',
      brand_code: 'kingston',
      category_code: 'electronics/ssd',
      offer_code: 'o1',
      images: [
        `https://f.nooncdn.com/${sku}-1.jpg`,
        `https://f.nooncdn.com/${sku}-2.jpg`,
      ],
      specifications: [{ name: 'Capacity', value: '1 TB' }],
      best_seller: {
        best_seller_explore_cta: {
          rank: '#15',
          category_code: 'Internal Solid State Drives',
          title: '#15 in Internal Solid State Drives',
        },
      },
      ai_overview: { summary: 'Great drive', bullets: ['Fast'] },
      variants: [
        {
          variant: '1 TB',
          offers: [
            {
              offer_code: 'o1',
              sku,
              store_name: 'Noon',
              price: 600,
              sale_price: 515,
              stock: 0,
              is_buyable: true,
              low_stock_nudge_value: 2,
              nudges: [
                { code: 'stock_left', text: 'Only 2 left in stock' },
                { code: 'selling_fast', text: 'Selling out fast' },
                { code: 'price', text: 'Lowest price in 30 days' },
                { code: 'cbs', text: '#15 in Internal Solid State Drives' },
              ],
              discount_tags: [
                {
                  code: 'FIRST15',
                  title: 'Extra 15% off',
                  detail: 'Extra 15% off your first order',
                },
              ],
            },
          ],
        },
      ],
      product_rating: { value: 4.7, count: 241 },
    },
  });

  const normalized = normalizePdpApiResponse(productPayload('N740'), {
    siteConfig: resolveSite('uae-en'),
    sku: 'N740',
  });
  assert.equal(normalized.bestSellerRank, '#15');
  assert.equal(normalized.bsrNumeric, 15);
  assert.equal(normalized.bsrCategory, 'Internal Solid State Drives');
  assert.equal(normalized.lowStockNudge, 'Only 2 left in stock');
  assert.equal(normalized.lowStockNudgeValue, 2);
  assert.equal(normalized.isSellingFast, true);
  assert.equal(normalized.lowestPriceWindow, '30_days');
  assert.ok(Array.isArray(normalized.nudgesStructured));
  assert.equal(normalized.nudgesStructured.length, 4);
  assert.equal(normalized.bestPriceWithOffers.stackable, false);
  assert.equal(normalized.bestPriceWithOffers.couponRule, 'best_single_coupon_only');

  const nudgeFallbackPayload = {
    product: {
      sku: 'N741',
      product_title: 'Nudge BSR SSD',
      brand: 'Samsung',
      variants: [
        {
          variant: '1 TB',
          offers: [
            {
              offer_code: 'o1',
              sku: 'N741',
              store_name: 'Seller',
              price: 100,
              nudges: [{ code: 'cbs', text: '#16 in Internal Solid State Drives' }],
            },
          ],
        },
      ],
    },
  };
  const fallbackNormalized = normalizePdpApiResponse(nudgeFallbackPayload, {
    siteConfig: resolveSite('uae-en'),
    sku: 'N741',
  });
  assert.equal(fallbackNormalized.bestSellerRank, '#16');
  assert.equal(fallbackNormalized.bsrNumeric, 16);
  assert.equal(fallbackNormalized.bsrCategory, 'Internal Solid State Drives');

  const batchResult = await fetchPdpBatch(
    {
      async fetchApiJson() {
        return { data: productPayload('N742') };
      },
      async loadPageSnapshot() {
        throw new Error('SSR should not be used');
      },
    },
    { site: 'uae-en', skus: ['N742'], mode: 'api', withCarousels: false },
  );
  assert.equal(batchResult.rows.length, 1);
  const row = batchResult.rows[0];
  assert.equal(row.best_seller_rank, '#15');
  assert.equal(row.bsr_numeric, 15);
  assert.equal(row.bsr_category, 'Internal Solid State Drives');
  assert.equal(row.image_url, 'https://f.nooncdn.com/N742-1.jpg');
  assert.equal(row.image_count, 2);
  assert.equal(
    row.image_urls,
    'https://f.nooncdn.com/N742-1.jpg; https://f.nooncdn.com/N742-2.jpg',
  );
  assert.equal(row.description, 'Full long description text');
  assert.equal(row.feature_bullets, 'Fast | Reliable | 5-year warranty');
  assert.deepEqual(JSON.parse(row.ai_overview), {
    summary: 'Great drive',
    bullets: ['Fast'],
  });
  assert.equal(row.low_stock_nudge_value, 2);
  assert.equal(row.is_selling_fast, true);
  assert.equal(row.lowest_price_window, '30_days');
  assert.ok(Array.isArray(row.nudges_structured));
  assert.equal(row.best_price_stackable, false);
  assert.equal(row.best_price_with_offers, 437.75);
  assert.equal(row.best_price_coupon_code, 'FIRST15');
  assert.equal(row.all_coupon_codes, 'FIRST15');
  assert.equal(row.pdp_url, 'https://www.noon.com/uae-en/-/N742/p/');
  assert.equal(row.rating_value, 4.7);
  assert.equal(row.rating_count, 241);
});

test('v1.4 F-02: category pages 1..50 + startPage sharding, and search 1..10 validation', async () => {
  const requestedPages = [];
  const requestedUrls = [];
  const mockSession = {
    async fetchApiJson({ url }) {
      requestedUrls.push(url);
      const page = Number(new URL(url).searchParams.get('page'));
      requestedPages.push(page);
      return {
        data: {
          hits: [
            {
              sku: `C${page}`,
              name: `Category SSD page ${page}`,
              brand: 'Samsung',
              price: 100,
              sale_price: 90,
            },
          ],
          nbHits: 200,
          nbPages: 50,
          hitsPerPage: 4,
        },
      };
    },
  };
  const catalog = await fetchCategory(mockSession, {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    pages: 2,
    startPage: 11,
  });
  assert.deepEqual(requestedPages, [11, 12]);
  assert.equal(catalog.startPage, 11);
  assert.equal(catalog.endPage, 12);
  assert.equal(catalog.maxPagesAllowed, 50);
  assert.equal(catalog.pagesFetched, 2);
  assert.equal(catalog.filters.startPage, 11);
  assert.deepEqual(catalog.items.map((item) => item.sku), ['C11', 'C12']);
  assert.ok(requestedUrls.every((url) => url.includes('/u/electronics-and-mobiles/')));

  const callsBeforeInvalid = requestedPages.length;
  await assert.rejects(
    () => fetchCategory(mockSession, { slugOrUrl: 'data-storage', pages: 51 }),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.INVALID_ARGS &&
      /category/i.test(err.message) &&
      err.message.includes('50'),
  );
  await assert.rejects(
    () => fetchSearch(mockSession, { query: 'ssd', pages: 11 }),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.INVALID_ARGS &&
      /search/i.test(err.message) &&
      err.message.includes('10'),
  );
  await assert.rejects(
    () => fetchSearch(mockSession, { query: 'ssd', startPage: 11 }),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.INVALID_ARGS &&
      /search/i.test(err.message) &&
      err.message.includes('10'),
  );
  await assert.rejects(
    () => fetchCategory(mockSession, { slugOrUrl: 'data-storage', startPage: 51 }),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.INVALID_ARGS &&
      /category/i.test(err.message) &&
      err.message.includes('50'),
  );
  await assert.rejects(
    () => fetchCategory(mockSession, { slugOrUrl: 'data-storage', startPage: 0 }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.equal(
    requestedPages.length,
    callsBeforeInvalid,
    'invalid pagination args must fail before any network fetch',
  );
});

test('v1.4 F-03: buildExactTitleRegex word boundaries, exactTitle filtering and coverage percentages', async () => {
  const exact = buildExactTitleRegex('msata|ngff');
  assert.ok(exact.test('Kingston 256GB mSATA SSD'));
  assert.ok(exact.test('M.2 NGFF 2280'));
  assert.equal(exact.test('2.5 SATA SSD'), false);
  assert.ok(buildExactTitleRegex('M.2').test('M.2 NVMe SSD'));
  assert.equal(buildExactTitleRegex('M.2').test('M2 NVMe SSD'), false);
  assert.ok(buildExactTitleRegex('2.5"').test('2.5" SATA SSD'));
  assert.throws(
    () => buildExactTitleRegex('   '),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.throws(
    () => buildExactTitleRegex('||'),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );

  const mockSession = {
    async fetchApiJson() {
      return {
        data: {
          hits: [
            {
              sku: 'T1',
              name: 'Kingston 256GB mSATA SSD',
              brand: 'Kingston',
              price: 100,
              nudges: [{ text: '#5 in Internal Solid State Drives' }],
              rating_value: 4.5,
              rating_count: 20,
            },
            {
              sku: 'T2',
              name: 'M.2 NGFF 2280 SSD',
              brand: 'WD',
              price: 120,
              rating_value: 4.2,
              rating_count: 10,
            },
            {
              sku: 'T3',
              name: '2.5 SATA SSD',
              brand: 'Samsung',
              price: 80,
              rating_value: 4.0,
              rating_count: 5,
            },
          ],
          nbHits: 3,
          nbPages: 1,
          hitsPerPage: 3,
        },
      };
    },
  };
  const catalog = await fetchCategory(mockSession, {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    pages: 1,
    exactTitle: 'msata|ngff',
  });
  assert.deepEqual(catalog.items.map((item) => item.sku), ['T1', 'T2']);
  assert.equal(catalog.filteredOutCount, 1);
  assert.equal(catalog.titleMatchSharePct, 66.67);
  assert.equal(catalog.filters.exactTitle, 'msata|ngff');
  assert.equal(catalog.filters.startPage, 1);
  assert.equal(catalog.bsrCoveragePct, 50);
  assert.equal(catalog.ratedCoveragePct, 100);
});

test('v1.4 F-04: MCP inline facet trimming returns facetSummary and can preserve full facets', () => {
  const facets = [
    {
      code: 'brand',
      name: 'Brand',
      data: [
        { code: 'samsung', name: 'Samsung' },
        { code: 'wd', name: 'WD' },
      ],
    },
    { code: 'price', name: 'Price' },
  ];
  const result = { items: [{ sku: 'A' }], facets };
  const inlineDefault = { ...result };
  trimFacetsForInline(inlineDefault, {});
  assert.equal(inlineDefault.facets, undefined);
  assert.equal(inlineDefault.facetsOmittedInline, true);
  assert.deepEqual(inlineDefault.facetSummary, [
    { code: 'brand', name: 'Brand', optionCount: 2 },
    { code: 'price', name: 'Price', optionCount: 0 },
  ]);
  assert.equal(result.facets.length, 2, 'source facets must stay untouched for outPath export');

  const inlineFullCopy = { items: [{ sku: 'A' }], facets: [
    { code: 'brand', name: 'Brand', data: [{ code: 'a', name: 'A' }] },
  ] };
  trimFacetsForInline(inlineFullCopy, { includeFacets: true });
  assert.equal(inlineFullCopy.facets.length, 1);
  assert.equal(inlineFullCopy.facetsOmittedInline, undefined);
  assert.deepEqual(inlineFullCopy.facetSummary, [
    { code: 'brand', name: 'Brand', optionCount: 1 },
  ]);
});

test('v1.4 F-05: image-downloader URL allowlist, magic-byte detection and JSON/CSV/XLSX target extraction', async () => {
  assert.equal(assertAllowedImageUrl('https://f.nooncdn.com/p/x.jpg').hostname, 'f.nooncdn.com');
  assert.equal(assertAllowedImageUrl('https://www.noon.com/uae-en/x.jpg').hostname, 'www.noon.com');
  for (const bad of [
    'http://f.nooncdn.com/p/x.jpg',
    'https://evil.com/p/x.jpg',
    'file:///C:/x.jpg',
    'https://nooncdn.com.evil.com/x.jpg',
    'not a url',
  ]) {
    assert.throws(
      () => assertAllowedImageUrl(bad),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
      bad,
    );
  }

  assert.deepEqual(
    detectImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])),
    { format: 'jpg', excelExtension: 'jpeg', excelCompatible: true },
  );
  assert.deepEqual(
    detectImageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    { format: 'png', excelExtension: 'png', excelCompatible: true },
  );
  const webp = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0x20, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP'),
    Buffer.from('VP8 '),
  ]);
  assert.deepEqual(detectImageFormat(webp), {
    format: 'webp',
    excelExtension: null,
    excelCompatible: false,
  });
  const avif = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x20]),
    Buffer.from('ftyp'),
    Buffer.from('avif'),
    Buffer.from('mif1'),
  ]);
  assert.deepEqual(detectImageFormat(avif), {
    format: 'avif',
    excelExtension: null,
    excelCompatible: false,
  });
  assert.deepEqual(detectImageFormat(Buffer.from('plain-text')), {
    format: 'bin',
    excelExtension: null,
    excelCompatible: false,
  });

  const dir = await makeTempDir('img-extract-');
  try {
    const jsonPath = path.join(dir, 'products.json');
    await fs.writeFile(
      jsonPath,
      JSON.stringify({
        meta: { command: 'category' },
        items: [
          {
            sku: 'J1',
            name: 'JSON SSD',
            brand: 'Samsung',
            effective_price: 199.5,
            rating_value: 4.5,
            rating_count: 20,
            best_seller_rank: '#5',
            product_url: 'https://www.noon.com/uae-en/-/J1/p/',
            image_url: 'https://f.nooncdn.com/j1.jpg',
          },
          {
            sku: 'J2',
            name: 'Multi Image SSD',
            images: [
              'https://f.nooncdn.com/j2-1.jpg',
              'https://f.nooncdn.com/j2-2.jpg',
            ],
          },
        ],
      }),
      'utf8',
    );
    const jsonTargets = await extractImageTargets({ inputPath: jsonPath });
    assert.equal(jsonTargets.length, 2);
    assert.equal(jsonTargets[0].sku, 'J1');
    assert.equal(jsonTargets[0].safeFileBase, 'J1');
    assert.equal(jsonTargets[0].index, 1);
    assert.equal(jsonTargets[0].imageUrl, 'https://f.nooncdn.com/j1.jpg');
    assert.equal(jsonTargets[0].metaRow.name, 'JSON SSD');
    assert.equal(jsonTargets[0].metaRow.brand, 'Samsung');
    assert.equal(jsonTargets[0].metaRow.effective_price, 199.5);
    assert.equal(jsonTargets[0].metaRow.best_seller_rank, '#5');
    const allJsonTargets = await extractImageTargets({ inputPath: jsonPath, allImages: true });
    assert.equal(allJsonTargets.length, 3);
    assert.deepEqual(
      allJsonTargets.filter((t) => t.sku === 'J2').map((t) => t.index),
      [1, 2],
    );
    assert.equal(allJsonTargets[2].imageUrl, 'https://f.nooncdn.com/j2-2.jpg');

    const csvPath = path.join(dir, 'products.csv');
    await fs.writeFile(
      csvPath,
      '\uFEFFsku,name,brand,effective_price,rating_value,rating_count,best_seller_rank,product_url,image_url\nC1,"CSV, SSD",Crucial,120,4.4,15,#8,https://www.noon.com/uae-en/-/C1/p/,https://f.nooncdn.com/c1.png\n',
      'utf8',
    );
    const csvTargets = await extractImageTargets({ inputPath: csvPath });
    assert.equal(csvTargets.length, 1);
    assert.equal(csvTargets[0].sku, 'C1');
    assert.equal(csvTargets[0].metaRow.name, 'CSV, SSD');
    assert.equal(csvTargets[0].imageUrl, 'https://f.nooncdn.com/c1.png');

    const xlsxPath = path.join(dir, 'products.xlsx');
    const wb = new ExcelJS.Workbook();
    const noImageSheet = wb.addWorksheet('NoImages');
    noImageSheet.addRow(['sku', 'name']);
    noImageSheet.addRow(['X1', 'No image column']);
    const imageSheet = wb.addWorksheet('WithImages');
    imageSheet.addRow([
      'sku',
      'name',
      'brand',
      'effective_price',
      'rating_value',
      'rating_count',
      'best_seller_rank',
      'product_url',
      'imageUrl',
    ]);
    imageSheet.addRow([
      'X2',
      'XLSX SSD',
      'WD',
      250,
      4.6,
      33,
      '#3',
      'https://www.noon.com/uae-en/-/X2/p/',
      'https://f.nooncdn.com/x2.webp',
    ]);
    await wb.xlsx.writeFile(xlsxPath);
    const xlsxTargets = await extractImageTargets({ inputPath: xlsxPath });
    assert.equal(xlsxTargets.length, 1);
    assert.equal(xlsxTargets[0].sku, 'X2');
    assert.equal(xlsxTargets[0].metaRow.name, 'XLSX SSD');
    assert.equal(xlsxTargets[0].metaRow.brand, 'WD');
    assert.equal(xlsxTargets[0].metaRow.effective_price, 250);
    assert.equal(xlsxTargets[0].imageUrl, 'https://f.nooncdn.com/x2.webp');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.4 F-06: downloadProductImages downloads/resumes, writes manifest, handles per-image failures and embeds XLSX thumbnails', async () => {
  const PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const JPG_BYTES = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EB//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EB//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EB//2Q==',
    'base64',
  );
  assert.equal(detectImageFormat(PNG_BYTES).format, 'png');
  assert.equal(detectImageFormat(JPG_BYTES).format, 'jpg');

  const dir = await makeTempDir('img-download-');
  try {
    const outDir = path.join(dir, 'images');
    const embedPath = path.join(dir, 'thumbs.xlsx');
    const items = [
      {
        sku: 'P1',
        name: 'PNG Product',
        brand: 'Samsung',
        effective_price: 199,
        rating_value: 4.5,
        rating_count: 20,
        best_seller_rank: '#5',
        product_url: 'https://www.noon.com/uae-en/-/P1/p/',
        image_url: 'https://f.nooncdn.com/p1.png',
      },
      {
        sku: 'P2',
        name: 'JPEG Product',
        brand: 'WD',
        effective_price: 249,
        rating_value: 4.6,
        rating_count: 30,
        best_seller_rank: '#3',
        product_url: 'https://www.noon.com/uae-en/-/P2/p/',
        image_url: 'https://f.nooncdn.com/p2.jpg',
      },
      {
        sku: 'P3',
        name: 'Missing Product',
        image_url: 'https://f.nooncdn.com/p3.jpg',
      },
    ];
    const calls = [];
    const fetcher = async (url) => {
      calls.push(url);
      if (url.includes('p1.png')) {
        return { buffer: PNG_BYTES, status: 200, contentType: 'image/png', finalUrl: url };
      }
      if (url.includes('p2.jpg')) {
        return { buffer: JPG_BYTES, status: 200, contentType: 'image/jpeg', finalUrl: url };
      }
      throw new Error('HTTP 404 Not Found');
    };
    const result = await downloadProductImages({
      items,
      outDir,
      intervalMs: 100,
      embedXlsxPath: embedPath,
      fetcher,
    });
    assert.equal(calls.length, 3);
    assert.equal(result.totalRequested, 3);
    assert.equal(result.downloadedCount, 2);
    assert.equal(result.skippedCount, 0);
    assert.equal(result.failedCount, 1);
    assert.equal(result.excelCompatibleCount, 2);
    assert.equal(result.results.length, 3);
    assert.equal(result.results.find((r) => r.sku === 'P3').status, 'failed');
    assert.ok(result.results.find((r) => r.sku === 'P3').error.includes('404'));
    assert.equal(result.manifestPath, path.join(outDir, 'manifest.json'));
    assert.equal(result.embedXlsxPath, path.resolve(embedPath));
    const pngPath = path.join(outDir, 'P1.png');
    const jpgPath = path.join(outDir, 'P2.jpg');
    assert.deepEqual(await fs.readFile(pngPath), PNG_BYTES);
    assert.deepEqual(await fs.readFile(jpgPath), JPG_BYTES);
    const manifest = JSON.parse(await fs.readFile(result.manifestPath, 'utf8'));
    assert.equal(manifest.totalRequested, 3);
    assert.equal(manifest.downloadedCount, 2);
    assert.equal(manifest.failedCount, 1);
    assert.equal(manifest.results.length, 3);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(embedPath);
    assert.deepEqual(wb.worksheets.map((sheet) => sheet.name), ['Products', 'Meta']);
    assert.ok(wb.media.length >= 2, `expected >=2 embedded images, got ${wb.media.length}`);
    const sheet = wb.getWorksheet('Products');
    assert.equal(sheet.getColumn(1).width, 14);
    assert.equal(sheet.getRow(1).getCell(1).value, 'thumbnail');
    const headers = sheet.getRow(1).values.slice(1);
    for (const required of [
      'thumbnail',
      'sku',
      'name',
      'brand',
      'effective_price',
      'rating_value',
      'rating_count',
      'best_seller_rank',
      'product_url',
      'image_file',
      'image_format',
    ]) {
      assert.ok(headers.includes(required), `missing XLSX column ${required}`);
    }
    assert.equal(sheet.rowCount, 3);
    assert.equal(sheet.getRow(2).getCell(2).value, 'P1');
    assert.equal(sheet.getRow(2).getCell(11).value, 'png');
    assert.equal(sheet.getRow(2).height, 65);
    assert.equal(sheet.getRow(3).getCell(2).value, 'P2');
    assert.equal(sheet.getRow(3).getCell(11).value, 'jpg');
    assert.equal(sheet.getRow(3).height, 65);
    const metaSheet = wb.getWorksheet('Meta');
    assert.equal(metaSheet.getRow(1).getCell(1).value, 'field');
    const metaFields = [];
    for (let r = 2; r <= metaSheet.rowCount; r += 1) {
      metaFields.push(metaSheet.getRow(r).getCell(1).value);
    }
    assert.ok(metaFields.includes('downloadedCount'));
    assert.ok(metaFields.includes('excelCompatibleCount'));

    let resumeCalls = 0;
    const resumed = await downloadProductImages({
      items: items.slice(0, 2),
      outDir,
      intervalMs: 100,
      fetcher: async () => {
        resumeCalls += 1;
        throw new Error('resume must not hit network');
      },
    });
    assert.equal(resumeCalls, 0);
    assert.equal(resumed.downloadedCount, 0);
    assert.equal(resumed.skippedCount, 2);
    assert.equal(resumed.failedCount, 0);
    assert.ok(resumed.results.every((r) => r.status === 'skipped_existing'));
    assert.deepEqual(await fs.readFile(pngPath), PNG_BYTES);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.4 F-07: downloadProductImages aborts immediately on WAF/CDN 403 with 0 retries and saves partial outputs', async () => {
  const PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const dir = await makeTempDir('img-waf-');
  try {
    const outDir = path.join(dir, 'images');
    const embedPath = path.join(dir, 'partial.xlsx');
    const items = [
      { sku: 'W1', name: 'First', image_url: 'https://f.nooncdn.com/w1.png' },
      { sku: 'W2', name: 'Second', image_url: 'https://f.nooncdn.com/w2.png' },
      { sku: 'W3', name: 'Third', image_url: 'https://f.nooncdn.com/w3.png' },
    ];
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      if (calls === 1) return { buffer: PNG_BYTES, status: 200, contentType: 'image/png' };
      throw new NoonToolError(
        ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
        'Noon CDN blocked image download with HTTP 403.',
        'Stop immediately (0 retries).',
        { status: 403 },
      );
    };
    let caught = null;
    try {
      await downloadProductImages({
        items,
        outDir,
        intervalMs: 100,
        embedXlsxPath: embedPath,
        fetcher,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof NoonToolError);
    assert.equal(caught.code, ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED);
    assert.equal(calls, 2, 'WAF must abort immediately with 0 retries and skip remaining targets');
    assert.equal(caught.details.completedCount, 1);
    assert.equal(caught.details.remainingCount, 2);
    assert.equal(caught.details.manifestPath, path.join(outDir, 'manifest.json'));
    assert.equal(caught.details.embedXlsxPath, path.resolve(embedPath));
    const manifest = JSON.parse(await fs.readFile(caught.details.manifestPath, 'utf8'));
    assert.equal(manifest.stoppedByWaf, true);
    assert.equal(manifest.downloadedCount, 1);
    assert.equal(manifest.results.length, 1);
    assert.equal(manifest.results[0].sku, 'W1');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(embedPath);
    assert.ok(wb.media.length >= 1);
    assert.deepEqual(wb.worksheets.map((sheet) => sheet.name), ['Products', 'Meta']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.4 F-08: docs and skill sync mention v1.4 capabilities, noon images, startPage/exactTitle, facetSummary and caveats', async () => {
  const documents = [
    await fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8'),
    await fs.readFile(path.join(REPO_ROOT, 'INSTALL_PROMPT.md'), 'utf8'),
    await fs.readFile(
      path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'),
      'utf8',
    ),
    await fs.readFile(
      path.join(REPO_ROOT, 'plugin', 'noon-research', 'rules', 'AGENTS.md'),
      'utf8',
    ),
  ];
  const skill = await fs.readFile(
    path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  const pluginSkill = await fs.readFile(
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  assert.equal(skill, pluginSkill);
  for (const doc of documents) {
    for (const required of [
      '1.4.0',
      'noon images',
      'noon_download_images',
      'startPage',
      'exactTitle',
      'facetSummary',
      'stackable',
      '--embed-xlsx',
      '17',
    ]) {
      assert.ok(doc.includes(required), `v1.4 doc missing "${required}"`);
    }
  }
  for (const required of [
    'Skill folders',
    'Never run `node <skill-dir>/bin/noon.mjs`',
    'sweepSorts',
    'inlineLimit: 1',
    'outPath',
    'long-tail missing list brand/rating',
    'seller specs dirty values',
    '1000/1024',
    'Generic',
    'rank_on_page',
    'bsrCoveragePct',
    'ratedCoveragePct',
    'bestPriceWithOffers.stackable: false',
  ]) {
    assert.ok(skill.includes(required), `SKILL.md missing "${required}"`);
  }
  assert.ok(!documents.some((doc) => doc.includes('127.0.0.1:17897')));
});

// ---------------------------------------------------------------------------
// v1.5.0 feature tests
// ---------------------------------------------------------------------------

test('v1.5 pure helpers: attributeReviewVariant and summarizeVariantBreakdown', () => {
  const single = attributeReviewVariant(
    {
      sku: 'N1',
      productGroupVariant: [{ code: 'capacity', title: 'Storage Capacity', value: '1 TB' }],
    },
    'N1',
    null,
  );
  assert.equal(single.variant_label, '1 TB');
  assert.equal(single.attribution_source, 'variant_tag');
  assert.equal(single.matched_target_sku, true);
  assert.deepEqual(single.variant_attributes, { capacity: '1 TB' });

  const multi = attributeReviewVariant(
    {
      sku: 'N2',
      productGroupVariant: [
        { code: 'capacity', title: 'Capacity', value: '2 TB' },
        { code: 'iface', title: 'Interface', value: 'NVMe' },
      ],
    },
    'N2',
    null,
  );
  assert.equal(multi.variant_label, 'Capacity: 2 TB; Interface: NVMe');
  assert.equal(multi.attribution_source, 'variant_tag');
  assert.deepEqual(multi.variant_attributes, { capacity: '2 TB', iface: 'NVMe' });

  const skuMatch = attributeReviewVariant({ sku: 'N1' }, 'N1', '1 TB');
  assert.equal(skuMatch.variant_label, '1 TB');
  assert.equal(skuMatch.attribution_source, 'sku_match');
  assert.equal(skuMatch.matched_target_sku, true);
  assert.deepEqual(skuMatch.variant_attributes, {});

  const sibling = attributeReviewVariant({ sku: 'N9' }, 'N1', '1 TB');
  assert.equal(sibling.variant_label, null);
  assert.equal(sibling.attribution_source, 'sibling_sku_unlabeled');
  assert.equal(sibling.matched_target_sku, false);

  const unknown = attributeReviewVariant({}, 'N1', '1 TB');
  assert.equal(unknown.attribution_source, 'unknown');
  assert.equal(unknown.matched_target_sku, false);

  const breakdown = summarizeVariantBreakdown([
    { uid: 'a', sku: 'N1', rating: 5, variant_label: '1 TB', matched_target_sku: true, attribution_source: 'variant_tag' },
    { uid: 'b', sku: 'N1', rating: 4, variant_label: '1 TB', matched_target_sku: true, attribution_source: 'sku_match' },
    { uid: 'c', sku: 'N9', rating: 3, variant_label: null, matched_target_sku: false, attribution_source: 'sibling_sku_unlabeled' },
    { uid: 'd', sku: 'N9', rating: 3, variant_label: null, matched_target_sku: false, attribution_source: 'sibling_sku_unlabeled' },
    { uid: 'e', sku: null, rating: 2, variant_label: null, matched_target_sku: false, attribution_source: 'unknown' },
  ]);
  assert.equal(breakdown.length, 3);
  assert.equal(breakdown[0].key, '1 TB');
  assert.equal(breakdown[0].variantLabel, '1 TB');
  assert.equal(breakdown[0].reviewCount, 2);
  assert.equal(breakdown[0].matchedTargetSkuCount, 2);
  assert.equal(breakdown[0].avgRating, 4.5);
  assert.deepEqual(breakdown[0].attributionSources, ['sku_match', 'variant_tag']);
  assert.equal(breakdown[1].key, 'unlabeled:N9');
  assert.equal(breakdown[1].variantLabel, null);
  assert.equal(breakdown[1].reviewCount, 2);
  assert.equal(breakdown[1].avgRating, 3);
  assert.equal(breakdown[2].key, '(unlabeled)');
  assert.equal(breakdown[2].reviewCount, 1);
});

test('v1.5 fetchReviews full mode: multi-page dedupe, variant attribution, grouped false exact count, summary and AI summary', async () => {
  const pdpCalls = [];
  const pageUrls = [];
  const snapshotForPage = (page) => {
    if (page === 1) {
      return {
        reviewLoaderData: {
          sku: 'N70139107V',
          slug: 'kingston-nv3-ssd',
          offerCode: 'offer-1',
          reviewList: {
            skuInfo: {
              productGroupVariant: [
                { code: 'capacity', title: 'Storage Capacity', value: '1 TB' },
              ],
            },
            summary: {
              rating: 4.5,
              count: 120,
              commentCount: 40,
              totalCommentCount: 100,
              internalCommentCount: 30,
              externalCommentCount: 10,
              imageOnlyCount: 4,
            },
            breakdown: [
              { rating: 1, count: 20, commentCount: 5, weightedRating: 1 },
              { rating: 5, count: 80, commentCount: 20, weightedRating: 5 },
            ],
            pagination: { totalPages: 2, perPage: 25 },
            languages: { en: 2, ar: 1 },
            list: [
              {
                uid: 'r1',
                sku: 'N70139107V',
                displayName: 'Ali',
                rating: 5,
                title: 'Fast',
                comment: 'Good SSD',
                language: 'en',
                titleTranslation: 'Fast',
                commentTranslation: 'Good SSD',
                updatedAt: '2026-12-01T00:00:00Z',
                helpfulCount: 2,
                isVerifiedPurchase: true,
                imageUrlsV2: ['https://f.nooncdn.com/r1.jpg'],
                productGroupVariant: [
                  { code: 'capacity', title: 'Storage Capacity', value: '1 TB' },
                ],
              },
              {
                uid: 'r2',
                sku: 'N70139107V',
                rating: 4,
                comment: 'Nice',
                productGroupVariant: [],
              },
            ],
          },
        },
      };
    }
    if (page === 2) {
      return {
        reviewLoaderData: {
          reviewList: {
            list: [
              { uid: 'r2', sku: 'N70139107V', rating: 4, comment: 'Nice' },
              { uid: 'r3', sku: 'N999', rating: 3, comment: 'Other variant' },
            ],
          },
        },
      };
    }
    throw new Error(`unexpected page ${page}`);
  };
  const mockSession = {
    async fetchApiJson({ url }) {
      if (url.includes('/ai-summary/get')) {
        return { data: { showSummary: true, reviewsSummary: 'Great drive.' } };
      }
      pdpCalls.push(url);
      return {
        data: {
          product: {
            sku: 'N70139107V',
            product_title: 'Kingston NV3 SSD',
            canonical_url: '/uae-en/kingston-nv3-ssd/N70139107V/p/',
            offer_code: 'offer-1',
            product_rating: { value: 4.6, count: 200 },
          },
        },
      };
    },
    async loadPageSnapshot({ url }) {
      pageUrls.push(url);
      const page = Number(new URL(url).searchParams.get('page'));
      return snapshotForPage(page);
    },
  };

  const result = await fetchReviews(mockSession, {
    site: 'uae-en',
    sku: 'N70139107V',
    mode: 'full',
    pages: 2,
    withAiSummary: true,
  });
  assert.equal(pdpCalls.length, 1);
  assert.equal(
    pdpCalls[0],
    'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/-/N70139107V/p/',
  );
  assert.equal(pageUrls.length, 2);
  const firstUrl = new URL(pageUrls[0]);
  assert.equal(firstUrl.origin + firstUrl.pathname, 'https://www.noon.com/uae-en/customer-reviews/kingston-nv3-ssd/N70139107V/');
  assert.equal(firstUrl.searchParams.get('o'), 'offer-1');
  assert.equal(firstUrl.searchParams.get('review_grouped'), '1');
  assert.equal(firstUrl.searchParams.get('page'), '1');
  assert.equal(firstUrl.searchParams.get('review_sort'), 'time');
  assert.equal(new URL(pageUrls[1]).searchParams.get('page'), '2');

  assert.equal(result.mode, 'full');
  assert.equal(result.dataSource, 'customer_reviews_ssr');
  assert.equal(result.reviewScope, 'full_written_reviews');
  assert.equal(result.reviewsUrl, pageUrls[0]);
  assert.equal(result.rawRowCount, 4);
  assert.equal(result.uniqueReviewCount, 3);
  assert.equal(result.duplicateCount, 1);
  assert.equal(result.pagesFetched, 2);
  assert.equal(result.endPage, 2);
  assert.equal(result.totalPages, 2);
  assert.equal(result.perPage, 25);
  assert.equal(result.pagesCapped, false);
  assert.equal(result.totalCount, 40);
  assert.deepEqual(result.summary, {
    rating: 4.5,
    familyRatingCount: 120,
    commentCount: 40,
    familyCommentCount: 100,
    variantCommentCount: 25,
    variantCommentCountSource: 'breakdown_comment_sum',
    variantCommentSharePct: 25,
    internalCommentCount: 30,
    externalCommentCount: 10,
    imageOnlyCount: 4,
  });
  assert.deepEqual(result.breakdown.map((b) => b.rating), [5, 1]);
  assert.equal(result.breakdown[0].commentCount, 20);
  assert.deepEqual(result.languages, { en: 2, ar: 1 });
  assert.equal(result.reviews.length, 3);
  const r1 = result.reviews.find((r) => r.uid === 'r1');
  assert.equal(r1.id, 'r1');
  assert.equal(r1.variant_label, '1 TB');
  assert.equal(r1.attribution_source, 'variant_tag');
  assert.deepEqual(r1.variant_attributes, { capacity: '1 TB' });
  assert.equal(r1.matched_target_sku, true);
  assert.equal(r1.displayName, 'Ali');
  assert.equal(r1.isVerifiedPurchase, true);
  assert.deepEqual(r1.images, ['https://f.nooncdn.com/r1.jpg']);
  assert.equal(r1.titleTranslation, 'Fast');
  const r2 = result.reviews.find((r) => r.uid === 'r2');
  assert.equal(r2.variant_label, '1 TB');
  assert.equal(r2.attribution_source, 'sku_match');
  const r3 = result.reviews.find((r) => r.uid === 'r3');
  assert.equal(r3.variant_label, null);
  assert.equal(r3.attribution_source, 'sibling_sku_unlabeled');
  assert.equal(r3.matched_target_sku, false);
  assert.equal(result.variantBreakdown[0].key, '1 TB');
  assert.equal(result.variantBreakdown[0].reviewCount, 2);
  assert.equal(result.variantBreakdown[0].matchedTargetSkuCount, 2);
  assert.equal(result.variantBreakdown[0].avgRating, 4.5);
  assert.equal(result.variantBreakdown[1].key, 'unlabeled:N999');
  assert.equal(result.variantBreakdown[1].reviewCount, 1);
  assert.ok(Array.isArray(result.caveats) && result.caveats.length >= 1);
  assert.equal(result.aiSummary.reviewsSummary, 'Great drive.');

  // grouped: false uses summary.commentCount exactly as variant_comment_count.
  const groupedFalseUrls = [];
  const groupedFalseSession = {
    async fetchApiJson() {
      throw new Error('explicit slug should avoid PDP API');
    },
    async loadPageSnapshot({ url }) {
      groupedFalseUrls.push(url);
      return {
        reviewLoaderData: {
          reviewList: {
            summary: {
              rating: 4.8,
              count: 50,
              commentCount: 12,
              totalCommentCount: 100,
              internalCommentCount: 8,
              externalCommentCount: 4,
              imageOnlyCount: 2,
            },
            breakdown: [{ rating: 5, count: 10, commentCount: 9 }],
            list: [
              {
                uid: 'g1',
                sku: 'N1',
                rating: 5,
                comment: 'Variant review',
                productGroupVariant: [{ code: 'capacity', value: '500 GB' }],
              },
            ],
          },
        },
      };
    },
  };
  const groupedFalse = await fetchReviews(groupedFalseSession, {
    site: 'uae-en',
    sku: 'N1',
    slug: 'my-slug',
    offerCode: 'o9',
    grouped: false,
    verifiedOnly: true,
    imagesOnly: true,
    ratings: '4,5',
    page: 2,
    pages: 1,
    sort: 'newest',
  });
  const gfUrl = new URL(groupedFalseUrls[0]);
  assert.equal(gfUrl.searchParams.get('review_grouped'), '0');
  assert.equal(gfUrl.searchParams.get('page'), '2');
  assert.equal(gfUrl.searchParams.get('review_sort'), 'time');
  assert.equal(gfUrl.searchParams.get('review_verified'), '1');
  assert.equal(gfUrl.searchParams.get('review_images'), '1');
  assert.equal(gfUrl.searchParams.get('review_ratings'), '4,5');
  assert.equal(gfUrl.searchParams.get('o'), 'o9');
  assert.equal(groupedFalse.summary.variantCommentCount, 12);
  assert.equal(groupedFalse.summary.variantCommentCountSource, 'grouped_false_summary');
  assert.equal(groupedFalse.summary.variantCommentSharePct, 12);
  assert.equal(groupedFalse.summary.familyCommentCount, 100);
  assert.equal(groupedFalse.reviewScope, 'full_written_reviews_with_images');
  assert.equal(groupedFalse.filters.grouped, false);
  assert.equal(groupedFalse.filters.imagesOnly, true);
  assert.equal(groupedFalse.filters.ratings.join(','), '4,5');
  assert.equal(groupedFalse.reviews[0].variant_label, '500 GB');

  // productReviews fallback + truly empty SSR result.
  let fallbackCalls = 0;
  const fallbackResult = await fetchReviews(
    {
      async loadPageSnapshot() {
        fallbackCalls += 1;
        return {
          reviewLoaderData: {
            productReviews: {
              list: [{ id: 'fb1', sku: 'N1', rating: 5, comment: 'Fallback review' }],
            },
          },
        };
      },
    },
    { site: 'uae-en', sku: 'N1', slug: 'fallback-slug', offerCode: 'o1' },
  );
  assert.equal(fallbackCalls, 1);
  assert.equal(fallbackResult.dataSource, 'customer_reviews_ssr');
  assert.equal(fallbackResult.uniqueReviewCount, 1);
  assert.equal(fallbackResult.reviews[0].comment, 'Fallback review');
  const emptyResult = await fetchReviews(
    {
      async loadPageSnapshot() {
        return { reviewLoaderData: null };
      },
    },
    { site: 'uae-en', sku: 'N1', slug: 'empty-slug' },
  );
  assert.equal(emptyResult.dataSource, 'customer_reviews_ssr');
  assert.deepEqual(emptyResult.reviews, []);
  assert.equal(emptyResult.totalCount, 0);

  await assert.rejects(
    () => fetchReviews({}, { site: 'uae-en', sku: 'N1', mode: 'bogus' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  await assert.rejects(
    () => fetchReviews({}, { site: 'uae-en', sku: 'N1', page: 0 }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  await assert.rejects(
    () => fetchReviews({}, { site: 'uae-en', sku: 'N1', pages: 21 }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  await assert.rejects(
    () => fetchReviews({}, { site: 'uae-en', sku: 'N1', sort: 'bogus' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
});

test('v1.5 fetchReviews: WAF stops immediately with 0 retries in full and images modes', async () => {
  let pdpCalls = 0;
  let pageCalls = 0;
  const wafSession = {
    async fetchApiJson() {
      pdpCalls += 1;
      throw new NoonToolError(
        ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
        'blocked on PDP API',
        'verify manually',
        { status: 403 },
      );
    },
    async loadPageSnapshot() {
      pageCalls += 1;
      throw new NoonToolError(ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED, 'blocked on page', null, {
        status: 429,
      });
    },
  };
  await assert.rejects(
    () => fetchReviews(wafSession, { site: 'uae-en', sku: 'N1' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
  );
  assert.equal(pdpCalls, 1, 'WAF on PDP API must have 0 retries');
  assert.equal(pageCalls, 0, 'WAF must not continue to SSR page');

  let pageOnlyCalls = 0;
  await assert.rejects(
    () =>
      fetchReviews(
        {
          async fetchApiJson() {
            throw new Error('explicit slug should not call PDP API');
          },
          async loadPageSnapshot() {
            pageOnlyCalls += 1;
            throw new NoonToolError(ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED, 'blocked', null, {
              status: 403,
            });
          },
        },
        { site: 'uae-en', sku: 'N1', slug: 'slug', pages: 5 },
      ),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
  );
  assert.equal(pageOnlyCalls, 1, 'WAF during full review pagination must have 0 retries');

  let imagesCalls = 0;
  await assert.rejects(
    () =>
      fetchReviews(
        {
          async fetchApiJson() {
            imagesCalls += 1;
            throw new NoonToolError(ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED, 'blocked', null, {
              status: 403,
            });
          },
        },
        { site: 'uae-en', sku: 'N1', mode: 'images', pages: 5 },
      ),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
  );
  assert.equal(imagesCalls, 1, 'WAF on images-list must have 0 retries');
});

test('v1.5 fetchReviews images mode: photo-row dedupe by uid, merged images, hasMore multi-page and AI summary', async () => {
  const calls = [];
  const mockSession = {
    async fetchApiJson({ url, method, body }) {
      calls.push({ url, method, body: body ? JSON.parse(body) : null });
      if (url.includes('/ai-summary/get')) {
        return { data: { showSummary: true, reviewsSummary: 'Images summary.' } };
      }
      const parsedBody = JSON.parse(body);
      const page = parsedBody.page || 1;
      if (page === 1) {
        return {
          data: {
            hasMore: true,
            totalCount: 5,
            images: [
              {
                id: 'r1',
                uid: 'r1',
                sku: 'N1',
                rating: 5,
                title: 'A',
                comment: 'Photo A',
                updatedAt: '2026-01-01T00:00:00Z',
                imageUrl: 'https://f.nooncdn.com/a.jpg',
                isImageOnly: true,
                isVerifiedPurchase: true,
                productGroupVariant: [{ code: 'capacity', value: '1 TB' }],
              },
              {
                id: 'r1',
                uid: 'r1',
                sku: 'N1',
                rating: 5,
                title: 'A',
                comment: 'Photo A',
                updatedAt: '2026-01-01T00:00:00Z',
                imageUrlsV2: ['https://f.nooncdn.com/b.jpg'],
                isImageOnly: true,
              },
              {
                id: 'r2',
                uid: 'r2',
                sku: 'N1',
                rating: 4,
                title: 'B',
                comment: 'Photo B',
                updatedAt: '2026-01-02T00:00:00Z',
                images: ['https://f.nooncdn.com/c.jpg'],
                isImageOnly: true,
              },
            ],
          },
        };
      }
      if (page === 2) {
        return {
          data: {
            hasMore: false,
            totalCount: 5,
            images: [
              {
                id: 'r1',
                uid: 'r1',
                sku: 'N1',
                rating: 5,
                title: 'A',
                comment: 'Photo A',
                updatedAt: '2026-01-01T00:00:00Z',
                imageUrl: 'https://f.nooncdn.com/d.jpg',
                isImageOnly: true,
              },
              {
                id: 'r2',
                uid: 'r2',
                sku: 'N1',
                rating: 4,
                title: 'B',
                comment: 'Photo B',
                updatedAt: '2026-01-02T00:00:00Z',
                imageUrl: 'https://f.nooncdn.com/c.jpg',
                isImageOnly: true,
              },
            ],
          },
        };
      }
      throw new Error(`unexpected images page ${page}`);
    },
  };
  const result = await fetchReviews(mockSession, {
    site: 'uae-en',
    sku: 'N1',
    mode: 'images',
    pages: 2,
    withAiSummary: true,
  });
  assert.equal(result.mode, 'images');
  assert.equal(result.dataSource, 'trust_api_images_list');
  assert.equal(result.reviewScope, 'images_only');
  assert.equal(result.pagesFetched, 2);
  assert.equal(result.endPage, 2);
  assert.equal(result.rawPhotoRowCount, 5);
  assert.equal(result.uniqueReviewCount, 2);
  assert.equal(result.duplicatePhotoRowCount, 3);
  assert.equal(result.totalCount, 2);
  assert.equal(result.rawTotalPhotoRows, 5);
  assert.equal(result.hasMore, false);
  assert.equal(result.pagesCapped, false);
  assert.equal(result.reviews.length, 2);
  const r1 = result.reviews.find((r) => r.uid === 'r1');
  assert.equal(r1.id, 'r1');
  assert.deepEqual(r1.images, [
    'https://f.nooncdn.com/a.jpg',
    'https://f.nooncdn.com/b.jpg',
    'https://f.nooncdn.com/d.jpg',
  ]);
  assert.equal(r1.variant_label, '1 TB');
  assert.equal(r1.attribution_source, 'variant_tag');
  assert.equal(r1.isImageOnly, true);
  assert.equal(r1.isVerifiedPurchase, true);
  assert.deepEqual(result.reviews.find((r) => r.uid === 'r2').images, [
    'https://f.nooncdn.com/c.jpg',
  ]);
  assert.equal(result.variantBreakdown[0].key, '1 TB');
  assert.equal(result.variantBreakdown[0].reviewCount, 1);
  assert.ok(result.caveats.some((c) => /photo-bearing|photo/i.test(c)));
  assert.ok(result.caveats.some((c) => /deduplicated by uid/i.test(c)));
  const imagesCalls = calls.filter((c) => c.url.includes('/images-list'));
  assert.equal(imagesCalls.length, 2);
  assert.equal(imagesCalls[0].url, 'https://www.noon.com/_vs/mp/mp-trust-api/product-reviews/sku/images-list');
  assert.equal(imagesCalls[0].method, 'POST');
  assert.equal(imagesCalls[0].body.sku, 'N1');
  assert.equal(imagesCalls[0].body.page, undefined);
  assert.equal(imagesCalls[0].body.grouped, true);
  assert.equal(imagesCalls[1].body.page, 2);
  assert.equal(result.aiSummary.reviewsSummary, 'Images summary.');
});

test('v1.5 fetchReviewsBatch: checkpoint resume, WAF 0-retry partial result, summary/review flattening and 3-sheet XLSX', async () => {
  const makeSession = ({ failSku = null, forbiddenSkus = [] } = {}) => {
    const pdpSkus = [];
    return {
      pdpSkus,
      async fetchApiJson({ url }) {
        if (url.includes('/ai-summary/get')) {
          return { data: { showSummary: true, reviewsSummary: 'sum' } };
        }
        const match = url.match(/\/u\/-\/([^/]+)\/p\//);
        const sku = match ? decodeURIComponent(match[1]) : url;
        pdpSkus.push(sku);
        if (forbiddenSkus.includes(sku)) {
          throw new Error(`${sku} must be skipped via checkpoint resume`);
        }
        if (failSku === sku) {
          throw new NoonToolError(
            ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
            `blocked on ${sku}`,
            'verify manually',
            { status: 403 },
          );
        }
        return {
          data: {
            product: {
              sku,
              product_title: `Product ${sku}`,
              canonical_url: `/uae-en/product-${sku.toLowerCase()}/${sku}/p/`,
              offer_code: 'o1',
              product_rating: { value: 4.5, count: 100 },
            },
          },
        };
      },
      async loadPageSnapshot({ url }) {
        const segments = new URL(url).pathname.split('/').filter(Boolean);
        const sku = decodeURIComponent(segments[segments.length - 1]);
        if (forbiddenSkus.includes(sku)) {
          throw new Error(`${sku} must be skipped via checkpoint resume`);
        }
        if (failSku === sku) {
          throw new NoonToolError(ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED, `blocked on ${sku}`, null, {
            status: 403,
          });
        }
        return {
          reviewLoaderData: {
            reviewList: {
              skuInfo: {
                productGroupVariant: [
                  { code: 'capacity', title: 'Capacity', value: '128 GB' },
                ],
              },
              summary: {
                rating: 4.5,
                count: 100,
                commentCount: 20,
                totalCommentCount: 80,
                internalCommentCount: 12,
                externalCommentCount: 8,
                imageOnlyCount: 3,
              },
              breakdown: [
                { rating: 5, count: 10, commentCount: 6 },
                { rating: 4, count: 10, commentCount: 4 },
              ],
              list: [
                {
                  uid: `${sku}-r1`,
                  sku,
                  rating: 5,
                  title: 'T',
                  comment: 'C',
                  updatedAt: '2026-01-01T00:00:00Z',
                  images: ['a.jpg', 'b.jpg'],
                  productGroupVariant: [
                    { code: 'capacity', title: 'Capacity', value: '128 GB' },
                  ],
                },
              ],
            },
          },
        };
      },
    };
  };
  const dir = await makeTempDir('reviews-batch-v15-');
  try {
    const checkpointPath = path.join(dir, 'reviews.checkpoint.jsonl');
    const skus = ['N1', 'N2', 'N3'];
    const run1Session = makeSession({ failSku: 'N2' });
    let run1Error = null;
    try {
      await fetchReviewsBatch(run1Session, {
        site: 'uae-en',
        skus,
        mode: 'full',
        checkpointPath,
      });
    } catch (err) {
      run1Error = err;
    }
    assert.ok(run1Error instanceof NoonToolError);
    assert.equal(run1Error.code, ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED);
    assert.deepEqual(run1Session.pdpSkus, ['N1', 'N2']);
    const partial = run1Error.details.partialResult;
    assert.equal(partial.stoppedByWaf, true);
    assert.equal(partial.completedCount, 1);
    assert.deepEqual(partial.remainingSkus, ['N2', 'N3']);
    assert.equal(partial.summaryRows.length, 1);
    assert.equal(partial.reviewRows.length, 1);
    assert.equal(partial.checkpointPath, checkpointPath);
    const checkpointLines1 = (await fs.readFile(checkpointPath, 'utf8'))
      .trim()
      .split(/\r?\n/);
    assert.equal(checkpointLines1.length, 1);
    const checkpointEntry1 = JSON.parse(checkpointLines1[0]);
    assert.equal(checkpointEntry1.sku, 'N1');
    assert.equal(checkpointEntry1.ok, true);
    assert.equal(checkpointEntry1.summaryRow.sku, 'N1');
    assert.equal(checkpointEntry1.reviewRows.length, 1);

    const row1 = partial.summaryRows[0];
    assert.equal(row1.sku, 'N1');
    assert.equal(row1.site, 'uae-en');
    assert.equal(row1.mode, 'full');
    assert.equal(row1.grouped, false, 'batch grouped defaults to false');
    assert.equal(row1.variant_label, '128 GB');
    assert.equal(row1.family_rating_value, 4.5);
    assert.equal(row1.family_rating_count, 100);
    assert.equal(row1.family_comment_count, 80);
    assert.equal(row1.variant_comment_count, 20);
    assert.equal(row1.variant_comment_count_source, 'grouped_false_summary');
    assert.equal(row1.variant_comment_share_pct, 25);
    assert.equal(row1.internal_comment_count, 12);
    assert.equal(row1.external_comment_count, 8);
    assert.equal(row1.image_only_count, 3);
    assert.equal(row1.star_5_comments, 6);
    assert.equal(row1.star_4_comments, 4);
    assert.equal(row1.star_3_comments, null);
    assert.equal(row1.fetched_unique_reviews, 1);
    assert.equal(row1.raw_row_count, 1);
    assert.equal(row1.duplicate_count, 0);
    assert.equal(row1.pages_fetched, 1);
    assert.equal(row1.total_pages, null);
    assert.equal(row1.pages_capped, false);
    assert.equal(row1.data_source, 'customer_reviews_ssr');
    assert.ok(row1.reviews_url.includes('/customer-reviews/product-n1/N1/'));
    const reviewRow1 = partial.reviewRows[0];
    assert.equal(reviewRow1.queried_sku, 'N1');
    assert.equal(reviewRow1.review_sku, 'N1');
    assert.equal(reviewRow1.uid, 'N1-r1');
    assert.equal(reviewRow1.rating, 5);
    assert.equal(reviewRow1.updated_at, '2026-01-01T00:00:00Z');
    assert.equal(reviewRow1.variant_label, '128 GB');
    assert.equal(reviewRow1.attribution_source, 'variant_tag');
    assert.equal(reviewRow1.matched_target_sku, true);
    assert.equal(reviewRow1.image_count, 2);
    assert.equal(reviewRow1.is_image_only, false);

    const run2Session = makeSession({ forbiddenSkus: ['N1'] });
    const run2 = await fetchReviewsBatch(run2Session, {
      site: 'uae-en',
      skus,
      mode: 'full',
      checkpointPath,
    });
    assert.deepEqual(run2Session.pdpSkus, ['N2', 'N3']);
    assert.equal(run2.totalRequested, 3);
    assert.equal(run2.resumedCount, 1);
    assert.equal(run2.fetchedCount, 2);
    assert.equal(run2.succeededCount, 2);
    assert.equal(run2.failedCount, 0);
    assert.deepEqual(run2.summaryRows.map((r) => r.sku), ['N1', 'N2', 'N3']);
    assert.equal(run2.reviewRows.length, 3);
    assert.equal(run2.summaryRowCount, 3);
    assert.equal(run2.reviewRowCount, 3);
    const checkpointLines2 = (await fs.readFile(checkpointPath, 'utf8'))
      .trim()
      .split(/\r?\n/);
    assert.equal(checkpointLines2.length, 3);

    const xlsxPath = path.join(dir, 'reviews-batch.xlsx');
    await exportDataToFile(xlsxPath, run2.summaryRows, {
      format: 'xlsx',
      sheetName: 'Summary',
      extraSheets: [{ name: 'Reviews', rows: run2.reviewRows }],
      meta: {
        command: 'reviews batch',
        site: 'uae-en',
        currency: 'AED',
        summaryRowCount: run2.summaryRows.length,
        reviewRowCount: run2.reviewRows.length,
      },
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(xlsxPath);
    assert.deepEqual(workbook.worksheets.map((sheet) => sheet.name), [
      'Summary',
      'Reviews',
      'Meta',
    ]);
    assert.equal(workbook.getWorksheet('Summary').rowCount, 4);
    assert.equal(workbook.getWorksheet('Reviews').rowCount, 4);
    assert.equal(workbook.getWorksheet('Meta').getRow(1).getCell(1).value, 'field');

    // Non-WAF per-SKU errors continue and are reported in errors.
    const nonWafSession = {
      async fetchApiJson() {
        throw new Error('temporary upstream issue');
      },
      async loadPageSnapshot() {
        throw new Error('temporary upstream issue');
      },
    };
    const nonWaf = await fetchReviewsBatch(nonWafSession, {
      site: 'uae-en',
      skus: ['N7'],
      mode: 'full',
    });
    assert.equal(nonWaf.failedCount, 1);
    assert.equal(nonWaf.errors.length, 1);
    assert.equal(nonWaf.errors[0].sku, 'N7');
    assert.ok(nonWaf.errors[0].error.includes('temporary upstream issue'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.5 fx: BOC currency map, parseFxPair, parseBocWhpjHtml, BOC AED/SAR/CNY inversion, jsDelivr fallback and WAF 403', async () => {
  assert.equal(BOC_CURRENCY_MAP['阿联酋迪拉姆'], 'AED');
  assert.equal(BOC_CURRENCY_MAP['沙特里亚尔'], 'SAR');
  assert.equal(BOC_CURRENCY_MAP['港元'], 'HKD');
  assert.equal(BOC_CURRENCY_MAP['港币'], 'HKD');
  assert.equal(BOC_CURRENCY_MAP['美元'], 'USD');

  assert.deepEqual(parseFxPair({ pair: 'aed/cny' }), {
    pair: 'AED/CNY',
    base: 'AED',
    quote: 'CNY',
  });
  assert.deepEqual(parseFxPair({ pair: 'aed-cny' }), {
    pair: 'AED/CNY',
    base: 'AED',
    quote: 'CNY',
  });
  assert.deepEqual(parseFxPair({ pair: 'aed_cny' }), {
    pair: 'AED/CNY',
    base: 'AED',
    quote: 'CNY',
  });
  assert.deepEqual(parseFxPair({ pair: 'aedcny' }), {
    pair: 'AED/CNY',
    base: 'AED',
    quote: 'CNY',
  });
  assert.deepEqual(parseFxPair({ base: 'sar' }), {
    pair: 'SAR/CNY',
    base: 'SAR',
    quote: 'CNY',
  });
  assert.deepEqual(parseFxPair({ site: 'egypt-en' }), {
    pair: 'EGP/CNY',
    base: 'EGP',
    quote: 'CNY',
  });
  assert.deepEqual(parseFxPair({}), { pair: 'AED/CNY', base: 'AED', quote: 'CNY' });
  for (const bad of [
    { pair: 'AED' },
    { pair: 'AED/CN' },
    { pair: 'EURO/USD' },
    { base: 'US' },
    { base: 'AED', quote: 'CNY1' },
  ]) {
    assert.throws(
      () => parseFxPair(bad),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
    );
  }

  const BOC_HTML = `<html><body><table>
    <tr><th>货币名称</th><th>现汇买入价</th><th>现钞买入价</th><th>现汇卖出价</th><th>现钞卖出价</th><th>中行折算价</th><th>发布时间</th><th>发布日期</th></tr>
    <tr><td>阿联酋迪拉姆</td><td>198.00</td><td>191.00</td><td>200.00</td><td>200.00</td><td>199.00</td><td>2026.01.02</td><td>10:30:00</td></tr>
    <tr><td>沙特里亚尔</td><td>190.00</td><td>184.00</td><td>192.00</td><td>192.00</td><td>191.00</td><td>2026.01.02 10:30:00</td><td></td></tr>
    <tr><td>美元</td><td>710.00</td><td></td><td>712.00</td><td>712.00</td><td>711.00</td><td>2026.01.02 10:30:00</td></tr>
    <tr><td>未知币种</td><td>1.00</td><td>1.00</td><td>1.00</td><td>1.00</td><td>1.00</td><td>2026.01.02 10:30:00</td></tr>
  </table></body></html>`;
  const parsed = parseBocWhpjHtml(BOC_HTML);
  assert.equal(parsed.size, 3);
  const aedQuote = parsed.get('AED');
  assert.equal(aedQuote.code, 'AED');
  assert.equal(aedQuote.currencyNameZh, '阿联酋迪拉姆');
  assert.equal(aedQuote.spotBuyPer100, 198);
  assert.equal(aedQuote.cashBuyPer100, 191);
  assert.equal(aedQuote.spotSellPer100, 200);
  assert.equal(aedQuote.cashSellPer100, 200);
  assert.equal(aedQuote.bocConversionPer100, 199);
  assert.equal(aedQuote.publishedAt, '2026.01.02 10:30:00');
  assert.equal(parsed.get('SAR').spotSellPer100, 192);
  assert.equal(parsed.get('SAR').publishedAt, '2026.01.02 10:30:00');
  assert.equal(parsed.get('USD').cashBuyPer100, null);
  assert.equal(parsed.has('EGP'), false);

  const calls = [];
  const bocImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('www.boc.cn')) return BOC_HTML;
    throw new Error(`unexpected URL ${url}`);
  };
  const aed = await fetchFxRate({
    pair: 'AED/CNY',
    source: 'auto',
    quoteType: 'spot_sell',
    fetchTextImpl: bocImpl,
    timeoutMs: 4321,
  });
  assert.equal(aed.pair, 'AED/CNY');
  assert.equal(aed.base, 'AED');
  assert.equal(aed.quote, 'CNY');
  assert.equal(aed.source, 'boc');
  assert.equal(aed.quoteType, 'spot_sell');
  assert.equal(aed.rate, 2);
  assert.equal(aed.inverseRate, 0.5);
  assert.equal(aed.publishedAt, '2026.01.02 10:30:00');
  assert.equal(aed.bocQuotes.spotBuyPer100, 198);
  assert.equal(aed.bocQuotes.cashBuyPer100, 191);
  assert.equal(aed.bocQuotes.spotSellPer100, 200);
  assert.equal(aed.bocQuotes.cashSellPer100, 200);
  assert.equal(aed.bocQuotes.bocConversionPer100, 199);
  assert.equal(aed.bocQuotes.spotBuy, 1.98);
  assert.equal(aed.bocQuotes.cashBuy, 1.91);
  assert.equal(aed.bocQuotes.spotSell, 2);
  assert.equal(aed.bocQuotes.bocConversion, 1.99);
  assert.equal(aed.bocQuotes.publishedAt, '2026.01.02 10:30:00');
  assert.equal(calls[0].url, 'https://www.boc.cn/sourcedb/whpj/');
  assert.equal(calls[0].opts.proxyUrl, undefined);
  assert.equal(calls[0].opts.timeoutMs, 4321);

  const sar = await fetchFxRate({
    pair: 'SAR-CNY',
    quoteType: 'spot_sell',
    fetchTextImpl: bocImpl,
  });
  assert.equal(sar.rate, 1.92);
  assert.equal(sar.inverseRate, 0.520833);
  const sarCashBuy = await fetchFxRate({
    pair: 'SAR/CNY',
    quoteType: 'cash_buy',
    fetchTextImpl: bocImpl,
  });
  assert.equal(sarCashBuy.rate, 1.84);
  const cnyAed = await fetchFxRate({
    pair: 'CNY/AED',
    quoteType: 'spot_sell',
    fetchTextImpl: bocImpl,
  });
  assert.equal(cnyAed.base, 'CNY');
  assert.equal(cnyAed.quote, 'AED');
  assert.equal(cnyAed.rate, 0.5);
  assert.equal(cnyAed.inverseRate, 2);
  assert.equal(cnyAed.bocQuotes.spotSellPer100, 200);
  const usdCashBuy = await fetchFxRate({
    pair: 'USD/CNY',
    quoteType: 'cash_buy',
    fetchTextImpl: bocImpl,
  });
  assert.equal(usdCashBuy.rate, 7.12, 'empty quote cell falls back to spot sell/conversion/spot buy');
  assert.equal(usdCashBuy.quoteType, 'cash_buy');

  const fallbackUrls = [];
  const fallbackImpl = async (url) => {
    fallbackUrls.push(url);
    if (url.includes('www.boc.cn')) return BOC_HTML;
    if (url.includes('cdn.jsdelivr.net')) {
      return JSON.stringify({ date: '2026-01-05', egp: { cny: 0.15 } });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const egp = await fetchFxRate({
    pair: 'EGP/CNY',
    source: 'auto',
    fetchTextImpl: fallbackImpl,
  });
  assert.equal(egp.source, 'jsdelivr');
  assert.equal(egp.quoteType, 'mid_market');
  assert.equal(egp.rate, 0.15);
  assert.equal(egp.inverseRate, 6.666667);
  assert.equal(egp.publishedAt, '2026-01-05');
  assert.equal(egp.bocQuotes, null);
  assert.equal(egp.fallbackFrom, 'boc');
  assert.equal(egp.fallbackReason, 'currency_not_listed_on_boc');
  assert.equal(fallbackUrls.length, 2);
  assert.equal(
    fallbackUrls[1],
    'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/egp.json',
  );

  const bocOnlyCalls = [];
  await assert.rejects(
    () =>
      fetchFxRate({
        pair: 'EGP/CNY',
        source: 'boc',
        fetchTextImpl: async (url) => {
          bocOnlyCalls.push(url);
          return BOC_HTML;
        },
      }),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.INVALID_ARGS &&
      /not listed on BOC WHPJ/i.test(err.message) &&
      /--source auto|--source jsdelivr/i.test(err.remediation),
  );
  assert.equal(bocOnlyCalls.length, 1);

  let wafCalls = 0;
  await assert.rejects(
    () =>
      fetchFxRate({
        pair: 'AED/CNY',
        fetchTextImpl: async () => {
          wafCalls += 1;
          return { status: 403, text: 'blocked' };
        },
      }),
    (err) =>
      err instanceof NoonToolError &&
      err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED &&
      err.details?.status === 403,
  );
  assert.equal(wafCalls, 1, 'HTTP 403 must stop immediately with 0 retries');
  let waf429Calls = 0;
  await assert.rejects(
    () =>
      fetchFxRate({
        pair: 'AED/CNY',
        fetchTextImpl: async () => {
          waf429Calls += 1;
          return { status: 429, text: 'too many requests' };
        },
      }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
  );
  assert.equal(waf429Calls, 1);

  let identityCalls = 0;
  const identity = await fetchFxRate({
    pair: 'AED/AED',
    fetchTextImpl: async () => {
      identityCalls += 1;
      return '';
    },
  });
  assert.equal(identity.source, 'identity');
  assert.equal(identity.quoteType, 'identity');
  assert.equal(identity.rate, 1);
  assert.equal(identity.inverseRate, 1);
  assert.equal(identity.bocQuotes, null);
  assert.equal(identityCalls, 0);

  let invalidCalls = 0;
  const invalidImpl = async () => {
    invalidCalls += 1;
    return '';
  };
  for (const opts of [
    { pair: 'AED/CNY', source: 'bogus' },
    { pair: 'AED/CNY', quoteType: 'bogus' },
    { pair: 'BAD' },
  ]) {
    await assert.rejects(
      () => fetchFxRate({ ...opts, fetchTextImpl: invalidImpl }),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
    );
  }
  assert.equal(invalidCalls, 0, 'invalid fx args must fail before any network call');
});

test('v1.5 CLI smoke: reviews --no-grouped/--mode/--page/--pages validation and fx invalid pair/source/quote-type validation', async () => {
  const cli = path.join(REPO_ROOT, 'bin', 'noon.mjs');
  const help = await runProcessWithFiles([cli, '--help']);
  assert.equal(help.code, 0, help.stderr);
  const helpEnvelope = JSON.parse(help.stdout);
  const usage = helpEnvelope.data.usage;
  for (const required of [
    '--no-grouped',
    '--mode full|images',
    '--all-pages',
    '--page <n>',
    '--pages 1..20',
    '--images-only',
    'noon reviews --batch',
    'noon fx',
    '--pair AED/CNY',
    '--quote-type spot_sell|spot_buy|boc_conversion|cash_sell|cash_buy',
  ]) {
    assert.ok(usage.includes(required), `help usage missing ${required}`);
  }
  assert.equal(helpEnvelope.data.version, '1.7.1');

  const cases = [
    ['reviews', '--no-grouped'],
    ['reviews', 'N1', '--mode', 'bogus'],
    ['reviews', 'N1', '--page', '0'],
    ['reviews', 'N1', '--pages', '21'],
    ['reviews', 'N1', '--pages', 'abc'],
    ['fx', 'BADPAIR'],
    ['fx', 'AED/CNY', '--source', 'bogus'],
    ['fx', 'AED/CNY', '--quote-type', 'bogus'],
  ];
  for (const args of cases) {
    const res = await runProcessWithFiles([cli, ...args]);
    assert.equal(res.code, 1, `expected failure for ${args.join(' ')}: ${res.stdout}`);
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, false);
    assert.equal(
      envelope.error.code,
      'INVALID_ARGS',
      `expected INVALID_ARGS for ${args.join(' ')}, got ${envelope.error.code}: ${envelope.error.message}`,
    );
  }

  const fxIdentity = await runProcessWithFiles([cli, 'fx', 'AED/AED']);
  assert.equal(fxIdentity.code, 0, fxIdentity.stderr);
  const fxEnvelope = JSON.parse(fxIdentity.stdout);
  assert.equal(fxEnvelope.ok, true);
  assert.equal(fxEnvelope.data.source, 'identity');
  assert.equal(fxEnvelope.data.rate, 1);
});

test('v1.5 docs and skill sync mention reviews dual modes, grouped semantics, batch reviews, fx and 19 MCP tools', async () => {
  const documents = [
    await fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8'),
    await fs.readFile(path.join(REPO_ROOT, 'INSTALL_PROMPT.md'), 'utf8'),
    await fs.readFile(path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'), 'utf8'),
    await fs.readFile(path.join(REPO_ROOT, 'plugin', 'noon-research', 'rules', 'AGENTS.md'), 'utf8'),
  ];
  const skill = await fs.readFile(
    path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  const pluginSkill = await fs.readFile(
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  assert.equal(skill, pluginSkill, 'root and plugin SKILL.md must be byte-identical');
  for (const doc of documents) {
    for (const required of [
      '1.6.0',
      '--mode full|images',
      'grouped',
      'family-level',
      'noon reviews --batch',
      'noon_reviews_batch',
      'noon fx',
      'noon_fx',
      'Round 2 §0',
      '19',
    ]) {
      assert.ok(doc.includes(required), `v1.5 doc missing "${required}"`);
    }
  }
  const readme = documents[0];
  const install = documents[1];
  const fenceRe = /````markdown\r?\n([\s\S]*?)\r?\n````/;
  assert.equal(readme.match(fenceRe)?.[1] || '', install.match(fenceRe)?.[1] || '');
});

// ---------------------------------------------------------------------------
// v1.6.0 feature tests: fulfillment signals, delivery parsing & earliest reviews
// ---------------------------------------------------------------------------

test('v1.6 parseEstimatedDeliveryDate: hours, tomorrow, explicit dates, ranges and invalid input', () => {
  const now = new Date('2026-12-24T08:00:00Z');
  const express = parseEstimatedDeliveryDate('GET IN <b>1 HR 30 MINS</b>', now);
  assert.equal(express.delivery_eta_text, 'GET IN 1 HR 30 MINS');
  assert.equal(express.estimated_delivery_date, 'GET IN <b>1 HR 30 MINS</b>');
  assert.equal(express.estimated_delivery_date_iso, '2026-12-24');
  assert.equal(express.delivery_days_estimate, 0);

  const tomorrow = parseEstimatedDeliveryDate('Get it <b>Tomorrow</b>', {
    now,
  });
  assert.equal(tomorrow.delivery_eta_text, 'Get it Tomorrow');
  assert.equal(tomorrow.estimated_delivery_date_iso, '2026-12-25');
  assert.equal(tomorrow.delivery_days_estimate, 1);

  const dec27 = parseEstimatedDeliveryDate('Get it by <b>27 Dec</b>', now);
  assert.equal(dec27.delivery_eta_text, 'Get it by 27 Dec');
  assert.equal(dec27.estimated_delivery_date_iso, '2026-12-27');
  assert.equal(dec27.delivery_days_estimate, 3);

  const nextJan = parseEstimatedDeliveryDate('Get it by <b>3 Jan</b>', now);
  assert.equal(nextJan.estimated_delivery_date_iso, '2027-01-03');
  assert.equal(nextJan.delivery_days_estimate, 10);

  const range = parseEstimatedDeliveryDate('Get it in 2-4 days', now);
  assert.equal(range.estimated_delivery_date_iso, '2026-12-28');
  assert.equal(range.delivery_days_estimate, 4);

  const explicitYear = parseEstimatedDeliveryDate('Get it by 27 December 2026', now);
  assert.equal(explicitYear.estimated_delivery_date_iso, '2026-12-27');
  assert.equal(explicitYear.delivery_days_estimate, 3);

  const isoInput = parseEstimatedDeliveryDate({ estimated_delivery_date: '2026-12-29' }, now);
  assert.equal(isoInput.delivery_eta_text, '2026-12-29');
  assert.equal(isoInput.estimated_delivery_date_iso, '2026-12-29');
  assert.equal(isoInput.delivery_days_estimate, 5);

  const noonUsDate = parseEstimatedDeliveryDate(
    {
      estimated_delivery: 'Get it by <b>Jan 5</b>',
      estimated_delivery_date: '01-05-2027, 17:00:00',
    },
    now,
  );
  assert.equal(noonUsDate.delivery_eta_text, 'Get it by Jan 5');
  assert.equal(noonUsDate.estimated_delivery_date, '01-05-2027, 17:00:00');
  assert.equal(noonUsDate.estimated_delivery_date_iso, '2027-01-05');
  assert.equal(noonUsDate.delivery_days_estimate, 12);

  const noonTomorrowDual = parseEstimatedDeliveryDate(
    {
      estimated_delivery: 'Get it <b>Tomorrow</b>',
      estimated_delivery_date: '12-25-2026, 17:00:00',
    },
    now,
  );
  assert.equal(noonTomorrowDual.delivery_eta_text, 'Get it Tomorrow');
  assert.equal(noonTomorrowDual.estimated_delivery_date, '12-25-2026, 17:00:00');
  assert.equal(noonTomorrowDual.estimated_delivery_date_iso, '2026-12-25');
  assert.equal(noonTomorrowDual.delivery_days_estimate, 1);

  const today = parseEstimatedDeliveryDate('Get it <b>Today</b>', now);
  assert.equal(today.delivery_days_estimate, 0);

  const unknown = parseEstimatedDeliveryDate('Contact seller for ETA', now);
  assert.equal(unknown.delivery_eta_text, 'Contact seller for ETA');
  assert.equal(unknown.estimated_delivery_date_iso, null);
  assert.equal(unknown.delivery_days_estimate, null);

  const empty = parseEstimatedDeliveryDate(null, now);
  assert.equal(empty.delivery_eta_text, null);
  assert.equal(empty.estimated_delivery_date_iso, null);
  assert.equal(empty.delivery_days_estimate, null);
});

test('v1.6 classifyFulfillmentChannel: rocket/fbn/global/longhaul/marketplace signals and notes', () => {
  const rocket = classifyFulfillmentChannel(['rocket', 'quick_atc', 'nano']);
  assert.deepEqual(rocket.fulfillment_flags, ['rocket', 'quick_atc', 'nano']);
  assert.equal(rocket.fulfillment_channel, 'rocket');
  assert.equal(rocket.is_fbn, false);
  assert.equal(rocket.is_global, false);
  assert.equal(rocket.is_marketplace, false);
  assert.match(rocket.fulfillment_channel_note, /Supermall|rocket/i);

  const fbn = classifyFulfillmentChannel({ flags: ['FBN', 'free_delivery_eligible'] });
  assert.deepEqual(fbn.fulfillment_flags, ['fbn', 'free_delivery_eligible']);
  assert.equal(fbn.is_fbn, true);
  assert.equal(fbn.fulfillment_channel, 'fbn');
  assert.match(fbn.fulfillment_channel_note, /FBN/);

  const global = classifyFulfillmentChannel({ flags: ['prepaid', 'global'] });
  assert.equal(global.is_global, true);
  assert.equal(global.is_longhaul, false);
  assert.equal(global.is_cross_border_official, true);
  assert.equal(global.fulfillment_channel, 'global');
  assert.match(global.fulfillment_channel_note, /cross-border/i);

  const longhaul = classifyFulfillmentChannel({
    flags: ['marketplace', 'quick_atc', 'longhaul', 'deal_tags'],
    store_name: 'fuyaomaoyi',
  });
  assert.equal(longhaul.is_marketplace, true);
  assert.equal(longhaul.is_longhaul, true);
  assert.equal(longhaul.is_global, false);
  assert.equal(longhaul.is_cross_border_official, false);
  assert.equal(longhaul.fulfillment_channel, 'longhaul');
  assert.ok(longhaul.fulfillment_channel_note.includes('marketplace'));
  assert.match(longhaul.fulfillment_channel_note, /Sourced by the seller after you order/i);

  const marketplace = classifyFulfillmentChannel({
    flags: ['marketplace', 'quick_atc'],
    store_name: 'P.C Planet',
  });
  assert.equal(marketplace.is_marketplace, true);
  assert.equal(marketplace.fulfillment_channel, 'marketplace');

  const inferred = classifyFulfillmentChannel({ store_name: 'Some Seller' });
  assert.equal(inferred.is_marketplace, true);
  assert.equal(inferred.fulfillment_channel, 'marketplace');
  assert.match(inferred.fulfillment_channel_note, /inferred/i);

  const legacyExpress = classifyFulfillmentChannel({ fulfillment_type: 'express' });
  assert.equal(legacyExpress.fulfillment_channel, 'express');
  assert.equal(legacyExpress.is_fbn, false);

  const unknown = classifyFulfillmentChannel([]);
  assert.equal(unknown.fulfillment_channel, 'unknown');
  assert.deepEqual(unknown.fulfillment_flags, []);
  assert.equal(unknown.is_fbn, false);
  assert.equal(unknown.is_marketplace, false);
  assert.equal(typeof unknown.fulfillment_channel_note, 'string');
});

test('v1.6 normalizeApiOffer/normalizePdpApiResponse/flattenPdpForBatch expose fulfillment signals and delivery fields', () => {
  const now = new Date('2026-12-24T08:00:00Z');
  const product = {
    sku: 'N100',
    product_title: 'Fulfillment Test SSD',
    brand: 'Kingston',
    offer_code: 'o1',
    product_rating: { value: 4.7, count: 241 },
    variants: [
      {
        variant: '1 TB',
        offers: [
          {
            offer_code: 'o1',
            sku: 'N100-1',
            store_name: 'Noon FBN Store',
            partner_code: 'partner-fbn',
            price: 220,
            sale_price: 200,
            stock: 5,
            flags: ['fbn', 'quick_atc', 'free_delivery_eligible'],
            estimated_delivery_date: 'Get it <b>Tomorrow</b>',
            badges: ['Noon Express'],
            delivery_eta: 'Get it <b>Tomorrow</b>',
            nudges: [{ code: 'x', text: 'Best Seller' }],
            is_buyable: true,
          },
          {
            offer_code: 'o2',
            sku: 'N100-2',
            store_name: 'Global HK',
            partner_code: 'partner-global',
            price: 230,
            flags: ['global', 'prepaid'],
            estimated_delivery_date: 'Get it by <b>27 Dec</b>',
            is_buyable: true,
          },
          {
            offer_code: 'o3',
            sku: 'N100-3',
            store_name: 'Market Seller',
            partner_code: 'partner-market',
            price: 240,
            flags: ['marketplace', 'longhaul'],
            estimated_delivery_date: 'Get it by <b>29 Dec</b>',
            is_buyable: true,
          },
        ],
      },
    ],
  };
  const normalized = normalizePdpApiResponse(
    { product },
    {
      siteConfig: resolveSite('uae-en'),
      sku: 'N100',
      pdpUrl: 'https://www.noon.com/uae-en/-/N100/p/',
      now,
    },
  );
  assert.equal(normalized.allOffers.length, 3);
  const offer1 = normalized.allOffers[0];
  assert.deepEqual(offer1.fulfillment_flags, ['fbn', 'quick_atc', 'free_delivery_eligible']);
  assert.equal(offer1.is_fbn, true);
  assert.equal(offer1.is_marketplace, false);
  assert.equal(offer1.fulfillment_channel, 'fbn');
  assert.match(offer1.fulfillment_channel_note, /FBN/);
  assert.equal(offer1.delivery_eta_text, 'Get it Tomorrow');
  assert.equal(offer1.estimated_delivery_date, 'Get it <b>Tomorrow</b>');
  assert.equal(offer1.estimated_delivery_date_iso, '2026-12-25');
  assert.equal(offer1.delivery_days_estimate, 1);
  assert.deepEqual(offer1.offer_badges, [
    'Noon Express',
    'Best Seller',
    'fbn',
    'quick_atc',
    'free_delivery_eligible',
  ]);
  assert.equal(offer1.store_name, 'Noon FBN Store');
  assert.equal(offer1.partner_code, 'partner-fbn');

  const offer2 = normalized.allOffers[1];
  assert.equal(offer2.is_global, true);
  assert.equal(offer2.is_cross_border_official, true);
  assert.equal(offer2.fulfillment_channel, 'global');
  assert.equal(offer2.estimated_delivery_date_iso, '2026-12-27');
  assert.equal(offer2.delivery_days_estimate, 3);

  const offer3 = normalized.allOffers[2];
  assert.equal(offer3.is_marketplace, true);
  assert.equal(offer3.is_longhaul, true);
  assert.equal(offer3.is_global, false);
  assert.equal(offer3.is_cross_border_official, false);
  assert.equal(offer3.fulfillment_channel, 'longhaul');
  assert.equal(offer3.estimated_delivery_date_iso, '2026-12-29');
  assert.equal(offer3.delivery_days_estimate, 5);

  // normalizePdpApiResponse mirrors primary offer signals in both snake_case and camelCase.
  assert.equal(normalized.store_name, 'Noon FBN Store');
  assert.equal(normalized.partner_code, 'partner-fbn');
  assert.deepEqual(normalized.fulfillment_flags, offer1.fulfillment_flags);
  assert.equal(normalized.is_fbn, true);
  assert.equal(normalized.isFbn, true);
  assert.equal(normalized.fulfillment_channel, 'fbn');
  assert.equal(normalized.fulfillmentChannel, 'fbn');
  assert.equal(normalized.delivery_eta_text, 'Get it Tomorrow');
  assert.equal(normalized.deliveryEtaText, 'Get it Tomorrow');
  assert.equal(normalized.estimated_delivery_date_iso, '2026-12-25');
  assert.equal(normalized.estimatedDeliveryDateIso, '2026-12-25');
  assert.equal(normalized.delivery_days_estimate, 1);
  assert.equal(normalized.deliveryDaysEstimate, 1);
  assert.deepEqual(normalized.offers.offer_badges, offer1.offer_badges);
  assert.equal(normalized.offers.store_name, 'Noon FBN Store');
  assert.equal(normalized.offers.partner_code, 'partner-fbn');
  assert.equal(normalized.offers.is_fbn, true);
  assert.equal(normalized.offers.fulfillment_channel, 'fbn');

  const flattened = flattenPdpForBatch(normalized, resolveSite('uae-en'));
  const row = flattened.row;
  assert.equal(row.sku, 'N100');
  assert.equal(row.store_name, 'Noon FBN Store');
  assert.equal(row.partner_code, 'partner-fbn');
  assert.deepEqual(row.fulfillment_flags, offer1.fulfillment_flags);
  assert.equal(row.is_fbn, true);
  assert.equal(row.is_global, false);
  assert.equal(row.is_longhaul, false);
  assert.equal(row.is_marketplace, false);
  assert.equal(row.is_cross_border_official, false);
  assert.equal(row.fulfillment_channel, 'fbn');
  assert.match(row.fulfillment_channel_note, /FBN/);
  assert.equal(row.delivery_eta_text, 'Get it Tomorrow');
  assert.equal(row.estimated_delivery_date, 'Get it <b>Tomorrow</b>');
  assert.equal(row.estimated_delivery_date_iso, '2026-12-25');
  assert.equal(row.delivery_days_estimate, 1);
  assert.deepEqual(row.offer_badges, offer1.offer_badges);
  assert.equal(flattened.offerRows.length, 3);
  assert.equal(flattened.offerRows[0].partner_code, 'partner-fbn');
  assert.equal(flattened.offerRows[0].is_fbn, true);
  assert.equal(flattened.offerRows[0].delivery_days_estimate, 1);
  assert.equal(flattened.offerRows[1].fulfillment_channel, 'global');
  assert.equal(flattened.offerRows[1].is_cross_border_official, true);
  assert.equal(flattened.offerRows[2].fulfillment_channel, 'longhaul');
  assert.equal(flattened.offerRows[2].is_longhaul, true);
});

test('v1.6 extractReviewDateBounds: earliest/latest across date fields and invalid entries', () => {
  const bounds = extractReviewDateBounds([
    { uid: 'a', updatedAt: '2026-05-01T00:00:00Z' },
    { uid: 'b', updated_at: '2024-01-15T00:00:00Z' },
    { uid: 'c', datePublished: '2025-03-04T00:00:00Z' },
    { uid: 'd', updatedAt: 'not-a-date' },
    { uid: 'e' },
  ]);
  assert.equal(bounds.earliestReviewDate, '2024-01-15T00:00:00Z');
  assert.equal(bounds.latestReviewDate, '2026-05-01T00:00:00Z');
  assert.deepEqual(extractReviewDateBounds([]), {
    earliestReviewDate: null,
    latestReviewDate: null,
  });
  const fromResult = extractReviewDateBounds({
    reviews: [
      { updatedAt: '2023-02-03T00:00:00Z' },
      { updatedAt: '2026-12-01T00:00:00Z' },
    ],
  });
  assert.equal(fromResult.earliestReviewDate, '2023-02-03T00:00:00Z');
  assert.equal(fromResult.latestReviewDate, '2026-12-01T00:00:00Z');
});

test('v1.6 fetchReviews withEarliest: 1-jump last-page time-sort fetch, completeness fields, caveats and WAF 0-retry', async () => {
  const makeSession = ({ totalPages = 5, failLastPage = false, pageOneCount = 2 } = {}) => {
    const pageCalls = [];
    const session = {
      pageCalls,
      async loadPageSnapshot({ url }) {
        const page = Number(new URL(url).searchParams.get('page'));
        pageCalls.push(page);
        if (page === 1) {
          const list = [];
          for (let i = 0; i < pageOneCount; i += 1) {
            list.push({
              uid: `p1-${i}`,
              sku: 'N1',
              rating: 5,
              comment: `recent ${i}`,
              updatedAt: i === 0 ? '2026-06-01T00:00:00Z' : '2026-05-01T00:00:00Z',
            });
          }
          return {
            reviewLoaderData: {
              reviewList: {
                summary: { rating: 4.5, count: 241, commentCount: 72, totalCommentCount: 72 },
                pagination: { totalPages, perPage: 2 },
                list,
              },
            },
          };
        }
        if (page === totalPages) {
          if (failLastPage) {
            throw new NoonToolError(
              ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
              'blocked on last page',
              'verify manually',
              { status: 403 },
            );
          }
          return {
            reviewLoaderData: {
              reviewList: {
                list: [
                  {
                    uid: 'oldest-1',
                    sku: 'N1',
                    rating: 4,
                    comment: 'old review',
                    updatedAt: '2024-01-15T00:00:00Z',
                  },
                  {
                    uid: 'oldest-2',
                    sku: 'N1',
                    rating: 4,
                    comment: 'slightly newer old review',
                    updatedAt: '2024-02-01T00:00:00Z',
                  },
                ],
              },
            },
          };
        }
        return { reviewLoaderData: { reviewList: { list: [] } } };
      },
    };
    return session;
  };

  const session = makeSession();
  const result = await fetchReviews(session, {
    site: 'uae-en',
    sku: 'N1',
    slug: 'test-slug',
    offerCode: 'o1',
    pages: 1,
    withEarliest: true,
  });
  assert.deepEqual(session.pageCalls, [1, 5]);
  assert.equal(result.pagesFetched, 2);
  assert.equal(result.endPage, 1);
  assert.equal(result.totalPages, 5);
  assert.equal(result.uniqueReviewCount, 2);
  assert.equal(result.reviews.length, 2, 'jump page is only used for date bounds');
  assert.equal(result.earliestReviewDate, '2024-01-15T00:00:00Z');
  assert.equal(result.latestReviewDate, '2026-06-01T00:00:00Z');
  assert.equal(result.earliestReviewDateComplete, true);
  assert.equal(result.earliestReviewDateScope, 'time_sort_last_page');
  assert.match(result.earliestReviewDateNote, /last page 5/i);
  assert.match(result.earliestReviewDateNote, /listing-date proxy/i);
  assert.ok(result.earliestReviewDateNote.includes('该链接的最早评论时间'));
  assert.equal(result.filters.withEarliest, true);
  assert.ok(result.caveats.some((c) => /listing date proxy/i.test(c) && c.includes('该链接的最早评论时间')));
  assert.ok(result.caveats.some((c) => /241/.test(c) && /72/.test(c)));
  assert.ok(result.caveats.some((c) => /1-jump/i.test(c)));

  // Default (withEarliest=false): no jump and incomplete when totalPages > endPage.
  const noJumpSession = makeSession();
  const noJump = await fetchReviews(noJumpSession, {
    site: 'uae-en',
    sku: 'N1',
    slug: 'test-slug',
    offerCode: 'o1',
    pages: 1,
  });
  assert.deepEqual(noJumpSession.pageCalls, [1]);
  assert.equal(noJump.earliestReviewDate, '2026-05-01T00:00:00Z');
  assert.equal(noJump.latestReviewDate, '2026-06-01T00:00:00Z');
  assert.equal(noJump.earliestReviewDateComplete, false);
  assert.equal(noJump.earliestReviewDateScope, 'time_sort_fetched_pages');
  assert.match(noJump.earliestReviewDateNote, /Incomplete/i);
  assert.equal(noJump.filters.withEarliest, false);

  // Fetching all pages (endPage >= totalPages) is complete without a jump.
  const allPagesSession = makeSession({ totalPages: 2 });
  const allPages = await fetchReviews(allPagesSession, {
    site: 'uae-en',
    sku: 'N1',
    slug: 'test-slug',
    offerCode: 'o1',
    pages: 2,
  });
  assert.deepEqual(allPagesSession.pageCalls, [1, 2]);
  assert.equal(allPages.earliestReviewDate, '2024-01-15T00:00:00Z');
  assert.equal(allPages.earliestReviewDateComplete, true);
  assert.equal(allPages.earliestReviewDateScope, 'all_pages');

  // Non-time sort never performs the last-page jump and reports incomplete scope.
  const nonTimeSession = makeSession();
  const nonTime = await fetchReviews(nonTimeSession, {
    site: 'uae-en',
    sku: 'N1',
    slug: 'test-slug',
    offerCode: 'o1',
    pages: 1,
    sort: 'helpful',
    withEarliest: true,
  });
  assert.deepEqual(nonTimeSession.pageCalls, [1]);
  assert.equal(nonTime.earliestReviewDateComplete, false);
  assert.equal(nonTime.earliestReviewDateScope, 'fetched_pages');
  assert.match(nonTime.earliestReviewDateNote, /sort=time/i);
  assert.ok(nonTime.caveats.some((c) => /sort=time/i.test(c)));

  // WAF on the jump page aborts immediately with 0 retries.
  const wafSession = makeSession({ failLastPage: true });
  await assert.rejects(
    () =>
      fetchReviews(wafSession, {
        site: 'uae-en',
        sku: 'N1',
        slug: 'test-slug',
        offerCode: 'o1',
        pages: 1,
        withEarliest: true,
      }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
  );
  assert.deepEqual(wafSession.pageCalls, [1, 5]);
});

test('v1.6 fetchReviewsBatch withEarliest and flattenReviewsBatchSku propagate earliest_review_date fields', async () => {
  const pageCalls = [];
  const session = {
    async fetchApiJson({ url }) {
      if (url.includes('/u/-/N1/p/')) {
        return {
          data: {
            product: {
              sku: 'N1',
              product_title: 'Product N1',
              canonical_url: '/uae-en/product-n1/N1/p/',
              offer_code: 'o1',
              product_rating: { value: 4.5, count: 241 },
            },
          },
        };
      }
      throw new Error(`unexpected URL ${url}`);
    },
    async loadPageSnapshot({ url }) {
      const page = Number(new URL(url).searchParams.get('page'));
      pageCalls.push(page);
      if (page === 1) {
        return {
          reviewLoaderData: {
            reviewList: {
              skuInfo: {
                productGroupVariant: [{ code: 'capacity', title: 'Capacity', value: '1 TB' }],
              },
              summary: {
                rating: 4.5,
                count: 241,
                commentCount: 12,
                totalCommentCount: 72,
              },
              pagination: { totalPages: 3, perPage: 25 },
              list: [
                {
                  uid: 'r1',
                  sku: 'N1',
                  rating: 5,
                  title: 'Recent',
                  comment: 'Recent review',
                  updatedAt: '2026-05-01T00:00:00Z',
                },
              ],
            },
          },
        };
      }
      if (page === 3) {
        return {
          reviewLoaderData: {
            reviewList: {
              list: [
                {
                  uid: 'r-old',
                  sku: 'N1',
                  rating: 4,
                  title: 'Old',
                  comment: 'Old review',
                  updatedAt: '2024-01-15T00:00:00Z',
                },
              ],
            },
          },
        };
      }
      return { reviewLoaderData: { reviewList: { list: [] } } };
    },
  };
  const batch = await fetchReviewsBatch(session, {
    site: 'uae-en',
    skus: ['N1'],
    mode: 'full',
    withEarliest: true,
  });
  assert.deepEqual(pageCalls, [1, 3]);
  assert.equal(batch.withEarliest, true);
  assert.equal(batch.summaryRows.length, 1);
  assert.equal(batch.reviewRows.length, 1, 'batch review rows still only contain requested pages');
  const row = batch.summaryRows[0];
  assert.equal(row.earliest_review_date, '2024-01-15T00:00:00Z');
  assert.equal(row.latest_review_date, '2026-05-01T00:00:00Z');
  assert.equal(row.earliest_review_date_complete, true);
  assert.equal(row.earliest_review_date_scope, 'time_sort_last_page');
  assert.match(row.earliest_review_date_note, /listing-date proxy/i);
  assert.equal(row.with_earliest, true);

  const direct = flattenReviewsBatchSku('N1', resolveSite('uae-en'), 'full', true, {
    sku: 'N1',
    site: 'uae-en',
    mode: 'full',
    earliestReviewDate: '2024-01-15T00:00:00Z',
    latestReviewDate: '2026-05-01T00:00:00Z',
    earliestReviewDateComplete: true,
    earliestReviewDateScope: 'time_sort_last_page',
    earliestReviewDateNote: 'listing-date proxy',
    filters: { grouped: true, withEarliest: true },
    reviews: [],
  });
  assert.equal(direct.summaryRow.earliest_review_date, '2024-01-15T00:00:00Z');
  assert.equal(direct.summaryRow.latest_review_date, '2026-05-01T00:00:00Z');
  assert.equal(direct.summaryRow.earliest_review_date_complete, true);
  assert.equal(direct.summaryRow.earliest_review_date_scope, 'time_sort_last_page');
  assert.equal(direct.summaryRow.earliest_review_date_note, 'listing-date proxy');
});

test('v1.6 CLI help/MCP schemas expose --with-earliest/withEarliest and tool descriptions mention v1.6 signals', async () => {
  const cli = path.join(REPO_ROOT, 'bin', 'noon.mjs');
  const help = await runProcessWithFiles([cli, '--help']);
  assert.equal(help.code, 0, help.stderr);
  const helpEnvelope = JSON.parse(help.stdout);
  assert.equal(helpEnvelope.data.version, '1.7.1');
  assert.ok(helpEnvelope.data.usage.includes('--with-earliest'));
  assert.ok(helpEnvelope.data.usage.includes('noon reviews --batch'));

  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'toolkit-v16-test', version: '1.0.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ];
  const dir = await makeTempDir('mcp-v16-');
  try {
    const result = await runProcessWithFiles([path.join(REPO_ROOT, 'bin', 'noon-mcp.mjs')], {
      stdinText: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`,
      timeoutMs: 20000,
      env: { NOON_HOME: dir },
    });
    assert.equal(result.code, 0, result.stderr);
    const messages = result.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line));
    const list = messages.find((m) => m.id === 2);
    const tools = new Map(list.result.tools.map((t) => [t.name, t]));
    assert.ok(tools.get('noon_reviews').inputSchema.properties.withEarliest);
    assert.ok(tools.get('noon_reviews_batch').inputSchema.properties.withEarliest);
    assert.match(tools.get('noon_reviews').description, /withEarliest/);
    assert.match(tools.get('noon_reviews').description, /earliestReviewDate/);
    assert.match(tools.get('noon_reviews_batch').description, /withEarliest/);
    assert.match(tools.get('noon_reviews_batch').description, /earliest_review_date/);
    assert.match(tools.get('noon_pdp').description, /fulfillment_channel/);
    assert.match(tools.get('noon_pdp_batch').description, /offer_badges/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.6 docs and skill sync mention fulfillment signals, earliest review date, withEarliest and 241/72/12/11 count scopes', async () => {
  const documents = {
    readme: await fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8'),
    install: await fs.readFile(path.join(REPO_ROOT, 'INSTALL_PROMPT.md'), 'utf8'),
    skill: await fs.readFile(
      path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'),
      'utf8',
    ),
    pluginSkill: await fs.readFile(
      path.join(REPO_ROOT, 'plugin', 'noon-research', 'skills', 'noon-research', 'SKILL.md'),
      'utf8',
    ),
    rules: await fs.readFile(
      path.join(REPO_ROOT, 'plugin', 'noon-research', 'rules', 'AGENTS.md'),
      'utf8',
    ),
  };
  assert.equal(documents.skill, documents.pluginSkill, 'root and plugin SKILL.md must be byte-identical');
  const requiredTokens = [
    '1.6.0',
    'parseEstimatedDeliveryDate',
    'classifyFulfillmentChannel',
    'fulfillment_flags',
    'is_fbn',
    'is_global',
    'is_longhaul',
    'is_marketplace',
    'is_cross_border_official',
    'fulfillment_channel',
    'delivery_eta_text',
    'estimated_delivery_date_iso',
    'delivery_days_estimate',
    'offer_badges',
    'withEarliest',
    '--with-earliest',
    'earliest_review_date',
    'earliestReviewDate',
    '241',
    '72',
    '12',
    '11',
  ];
  for (const [name, doc] of Object.entries(documents)) {
    if (name === 'pluginSkill') continue;
    for (const token of requiredTokens) {
      assert.ok(doc.includes(token), `${name} missing v1.6 token "${token}"`);
    }
  }
  const fenceRe = /````markdown\r?\n([\s\S]*?)\r?\n````/;
  assert.equal(
    documents.readme.match(fenceRe)?.[1] || '',
    documents.install.match(fenceRe)?.[1] || '',
  );
});

// ---------------------------------------------------------------------------
// v1.7.0 feature tests: enrich-pdp, facets, progress, price_display,
// brand aliases, data quality warnings, priceOutliers, docs/skill sync
// ---------------------------------------------------------------------------

function makeV17ProductPayload(
  sku,
  {
    brand = 'Acme',
    brandCode = 'acme',
    title = `${brand ?? 'NoBrand'} Product ${sku}`,
    specs = [{ name: 'Storage Capacity', value: '1 TB' }],
    rating = { value: 4.6, count: 88 },
    price = 220,
    salePrice = 200,
    storeName = 'SellerX',
  } = {},
) {
  const product = {
    sku,
    product_title: title,
    brand,
    brand_code: brandCode,
    offer_code: 'o1',
    specifications: specs,
    images: [`https://f.nooncdn.com/${sku}.jpg`],
    best_seller: {
      best_seller_explore_cta: { rank: 7, category_code: 'ssd', title: '#7 in SSD' },
    },
    variants: [
      {
        variant: 'Default',
        offers: [
          {
            offer_code: 'o1',
            sku,
            store_name: storeName,
            partner_code: 'p1',
            price,
            sale_price: salePrice,
            stock: 3,
            is_buyable: true,
          },
          {
            offer_code: 'o2',
            sku,
            store_name: 'SellerY',
            partner_code: 'p2',
            price: price + 30,
            stock: 1,
            is_buyable: true,
          },
        ],
      },
    ],
    product_rating: rating,
  };
  return { product };
}

function makeV17CatalogSession({ hits, pdpHandler, facets = [] }) {
  const calls = [];
  return {
    calls,
    async fetchApiJson({ url }) {
      calls.push(url);
      const pdpMatch = url.match(/\/u\/-\/([^/]+)\/p\//);
      if (pdpMatch) {
        const sku = decodeURIComponent(pdpMatch[1]);
        if (pdpHandler) return pdpHandler(sku, calls);
        return { data: makeV17ProductPayload(sku) };
      }
      const list = typeof hits === 'function' ? hits() : hits;
      return {
        data: {
          nbHits: list.length,
          nbPages: 1,
          hitsPerPage: list.length,
          hits: list,
          facets,
        },
      };
    },
  };
}

test('v1.7 parseFacetFilters and buildCatalogApiUrl encode official attribute facets', () => {
  for (const empty of [undefined, null, '', [], {}]) {
    assert.equal(parseFacetFilters(empty), null);
  }
  assert.deepEqual(parseFacetFilters('hdd_storage_capacity=1_tb'), {
    hdd_storage_capacity: ['1_tb'],
  });
  assert.deepEqual(parseFacetFilters('capacity=1_tb, 2_tb,1_tb'), {
    capacity: ['1_tb', '2_tb'],
  });
  assert.deepEqual(parseFacetFilters(['capacity=1_tb', 'capacity=2_tb', 'brand=Kingston']), {
    capacity: ['1_tb', '2_tb'],
    brand: ['Kingston'],
  });
  assert.deepEqual(parseFacetFilters({ capacity: ['1_tb', '2_tb'], color: 'Black, White' }), {
    capacity: ['1_tb', '2_tb'],
    color: ['Black', 'White'],
  });

  for (const bad of [
    'no-equals',
    '=value',
    'bad code=1',
    'bad!code=1',
    'capacity=',
    'capacity=a,,b',
    ['capacity=1', 42],
    { capacity: 3 },
    { capacity: ['ok', 7] },
    { capacity: [] },
    123,
    true,
  ]) {
    assert.throws(
      () => parseFacetFilters(bad),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
      `expected INVALID_ARGS for ${JSON.stringify(bad)}`,
    );
  }

  const url = buildCatalogApiUrl({
    site: 'uae-en',
    slugOrSearch: 'data-storage',
    facets: 'hdd_storage_capacity=1_tb,2_tb',
  });
  assert.ok(url.includes('f[hdd_storage_capacity][]=1_tb'));
  assert.ok(url.includes('f[hdd_storage_capacity][]=2_tb'));

  const encoded = buildCatalogApiUrl({
    site: 'uae-en',
    slugOrSearch: 'data-storage',
    facets: { 'cap-x': 'a&b' },
  });
  assert.ok(encoded.includes('f[cap-x][]=a%26b'));

  assert.throws(
    () => buildCatalogApiUrl({ site: 'uae-en', slugOrSearch: 'data-storage', facets: 'broken' }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
});

test('v1.7 fetchCategory/fetchSearch wire facets into URL and filters and validate INVALID_ARGS before fetch', async () => {
  const hits = [
    { sku: 'F1', name: 'Facet SSD 1TB', brand: 'Acme', price: 150, sale_price: 120 },
  ];
  const session = makeV17CatalogSession({ hits });
  const category = await fetchCategory(session, {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    facets: ['capacity=1_tb', 'capacity=2_tb'],
  });
  assert.equal(session.calls.length, 1);
  assert.ok(session.calls[0].includes('f[capacity][]=1_tb'));
  assert.ok(session.calls[0].includes('f[capacity][]=2_tb'));
  assert.deepEqual(category.filters.facets, { capacity: ['1_tb', '2_tb'] });
  assert.equal(category.items[0].price_display, 'AED 120.00');

  const search = await fetchSearch(session, {
    site: 'saudi-en',
    query: 'ssd',
    facets: { capacity: '1_tb' },
  });
  assert.equal(session.calls.length, 2);
  assert.ok(session.calls[1].includes('f[capacity][]=1_tb'));
  assert.deepEqual(search.filters.facets, { capacity: ['1_tb'] });
  assert.equal(search.items[0].currency, 'SAR');
  assert.equal(search.items[0].price_display, 'SAR 120.00');

  const noCallsBefore = session.calls.length;
  await assert.rejects(
    () =>
      fetchCategory(session, {
        site: 'uae-en',
        slugOrUrl: 'data-storage',
        facets: 'not-a-valid-facet',
      }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  await assert.rejects(
    () =>
      fetchSearch(session, {
        site: 'uae-en',
        query: 'ssd',
        facets: { bad: [''] },
      }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.equal(session.calls.length, noCallsBefore, 'invalid facets must fail before any network call');
});

test('v1.7 enrichPdp: missingOnly default, limit cap, backfilled fields and enrichmentSummary', async () => {
  const hits = [
    { sku: 'S1', name: 'Mystery SSD 1TB', price: 220, sale_price: 200, rating_count: null, rating_value: null },
    { sku: 'S2', name: 'Known SSD 1TB', brand: 'KnownBrand', price: 220, rating_count: 10, rating_value: 4.2 },
    { sku: 'S3', name: 'NoRating SSD 1TB', brand: 'Brand3', price: 220, rating_count: null, rating_value: 4.1 },
  ];
  const session = makeV17CatalogSession({
    hits,
    pdpHandler(sku) {
      return { data: makeV17ProductPayload(sku, { brand: 'Kingston', brandCode: 'kingston' }) };
    },
  });
  const result = await fetchCategory(session, {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    enrichPdp: true,
    enrichPdpLimit: 1,
  });
  assert.equal(session.calls.length, 2, 'only one candidate should be enriched when limited to 1');
  assert.equal(result.enrichmentSummary.enabled, true);
  assert.equal(result.enrichmentSummary.missingOnly, true);
  assert.equal(result.enrichmentSummary.limit, 1);
  assert.equal(result.enrichmentSummary.candidates, 2);
  assert.equal(result.enrichmentSummary.attempted, 1);
  assert.equal(result.enrichmentSummary.enriched, 1);
  assert.equal(result.enrichmentSummary.skipped, 1);
  assert.equal(result.enrichmentSummary.failed, 0);
  assert.equal(result.enrichmentSummary.capped, true);
  assert.deepEqual(result.enrichmentSummary.errors, []);
  assert.equal(result.filters.enrichPdp, true);
  assert.equal(result.filters.enrichPdpLimit, 1);
  assert.equal(result.filters.enrichPdpMissingOnly, true);

  const s1 = result.items.find((item) => item.sku === 'S1');
  const s2 = result.items.find((item) => item.sku === 'S2');
  const s3 = result.items.find((item) => item.sku === 'S3');
  assert.equal(s1.pdp_enriched, true);
  assert.equal(s1.brand, 'Kingston');
  assert.equal(s1.brand_code, 'kingston');
  assert.equal(s1.brand_canonical, 'Kingston');
  assert.equal(s1.brand_source, 'brand');
  assert.equal(s1.rating_value, 4.6);
  assert.equal(s1.rating_count, 88);
  assert.equal(s1.best_seller_rank, '#7');
  assert.equal(s1.bsr_numeric, 7);
  assert.equal(s1.bsr_category, 'ssd');
  assert.equal(s1.image_url, 'https://f.nooncdn.com/S1.jpg');
  assert.equal(s1.seller_name, 'SellerX');
  assert.equal(s1.store_name, 'SellerX');
  assert.equal(s1.fulfillment_channel, 'marketplace');
  assert.equal(s1.is_marketplace, true);
  assert.equal(s1.is_global, false);
  assert.equal(s1.is_longhaul, false);
  assert.equal(s1.is_fbn, false);
  assert.equal(s1.is_cross_border_official, false);
  assert.ok(Array.isArray(s1.data_quality_warnings));
  assert.equal(s2.pdp_enriched, false);
  assert.equal(s3.pdp_enriched, false, 'uncapped candidate skipped after limit');
});

test('v1.7 enrichPdp: enrichPdpMissingOnly false enriches all rows, records failures and emits progress', async () => {
  const hits = [
    { sku: 'S1', name: 'HasBrand SSD', brand: 'KnownBrand', price: 100, rating_count: 5, rating_value: 4.1 },
    { sku: 'S2', name: 'Failing SSD', brand: 'Other', price: 100, rating_count: 5, rating_value: 4.2 },
    { sku: 'S3', name: 'Success SSD', brand: 'Third', price: 100, rating_count: 5, rating_value: 4.3 },
  ];
  const progress = [];
  const session = makeV17CatalogSession({
    hits,
    pdpHandler(sku) {
      if (sku === 'S2') throw new Error('pdp backend timeout');
      return { data: makeV17ProductPayload(sku, { brand: 'RichBrand', brandCode: 'rich' }) };
    },
  });
  const result = await fetchCategory(session, {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    enrichPdp: true,
    enrichPdpMissingOnly: false,
    enrichPdpLimit: 10,
    onProgress: (evt) => progress.push(evt),
  });
  assert.equal(result.enrichmentSummary.candidates, 3);
  assert.equal(result.enrichmentSummary.attempted, 3);
  assert.equal(result.enrichmentSummary.enriched, 2);
  assert.equal(result.enrichmentSummary.failed, 1);
  assert.equal(result.enrichmentSummary.capped, false);
  assert.equal(result.enrichmentSummary.errors.length, 1);
  assert.equal(result.enrichmentSummary.errors[0].sku, 'S2');
  assert.match(result.enrichmentSummary.errors[0].error, /pdp backend timeout/);
  assert.equal(result.items.find((i) => i.sku === 'S1').pdp_enriched, true);
  assert.equal(result.items.find((i) => i.sku === 'S2').pdp_enriched, false);
  assert.equal(result.items.find((i) => i.sku === 'S3').pdp_enriched, true);
  assert.equal(progress.length, 3);
  assert.deepEqual(progress.map((p) => p.completed), [1, 2, 3]);
  assert.ok(progress.every((p) => p.stage === 'enrich_pdp' && p.total === 3));
  assert.equal(progress[2].succeeded, 2);
  assert.equal(progress[2].failed, 1);
  assert.equal(progress[2].sku, 'S3');
});

test('v1.7 enrichPdp: validation before fetch, WAF 0-retry abort, and ranking after enrichment', async () => {
  const noFetch = makeV17CatalogSession({
    hits: [{ sku: 'V1', name: 'SSD', price: 100 }],
    pdpHandler() {
      throw new Error('must not fetch');
    },
  });
  for (const opts of [
    { enrichPdp: true, enrichPdpLimit: 0 },
    { enrichPdp: true, enrichPdpLimit: 201 },
    { enrichPdp: true, enrichPdpLimit: 1.5 },
    { enrichPdp: true, enrichPdpLimit: 'abc' },
    { enrichPdpLimit: 0 },
  ]) {
    await assert.rejects(
      () => fetchCategory(noFetch, { site: 'uae-en', slugOrUrl: 'data-storage', ...opts }),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
    );
  }
  assert.equal(noFetch.calls.length, 0, 'invalid enrich options must fail before any network call');

  const wafCalls = [];
  const wafSession = makeV17CatalogSession({
    hits: [
      { sku: 'W1', name: 'Blocked SSD', price: 100 },
      { sku: 'W2', name: 'Never fetched SSD', price: 100 },
    ],
    pdpHandler(sku) {
      wafCalls.push(sku);
      throw new NoonToolError(ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED, 'blocked', 'verify manually', {
        status: 403,
      });
    },
  });
  await assert.rejects(
    () =>
      fetchCategory(wafSession, {
        site: 'uae-en',
        slugOrUrl: 'data-storage',
        enrichPdp: true,
      }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
  );
  assert.deepEqual(wafCalls, ['W1'], 'WAF during enrich must abort with 0 retries');
  assert.equal(wafSession.calls.length, 2, 'one catalog call + one PDP call only');

  const rankSession = makeV17CatalogSession({
    hits: [
      { sku: 'A', name: 'Missing count', brand: 'A', price: 100, rating_count: null, rating_value: 4.0 },
      { sku: 'B', name: 'Has count', brand: 'B', price: 100, rating_count: 100, rating_value: 4.0 },
    ],
    pdpHandler(sku) {
      return {
        data: makeV17ProductPayload(sku, { rating: { value: 4.9, count: 500 } }),
      };
    },
  });
  const ranked = await fetchCategory(rankSession, {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    enrichPdp: true,
    rankBy: 'rating_count',
    top: 1,
  });
  assert.equal(ranked.items.length, 1);
  assert.equal(ranked.items[0].sku, 'A', 'ranking must run AFTER PDP enrichment');
  assert.equal(ranked.items[0].rating_count, 500);
  assert.equal(ranked.enrichmentSummary.enriched, 1);
});

test('v1.7 emitProgress swallows sync/async errors and progress callbacks fire on batch/download/collect', async () => {
  assert.doesNotThrow(() => emitProgress(() => { throw new Error('sync progress failure'); }, {}));
  assert.doesNotThrow(() => emitProgress(() => Promise.reject(new Error('async progress failure')), {}));
  await new Promise((resolve) => setImmediate(resolve));
  assert.doesNotThrow(() => emitProgress(null, {}));

  const dir = await makeTempDir('v17-progress-');
  try {
    const checkpointPath = path.join(dir, 'pdp.checkpoint.jsonl');
    const pdpEvents = [];
    const pdpSession = {
      async fetchApiJson({ url }) {
        const match = url.match(/\/u\/-\/([^/]+)\/p\//);
        const sku = decodeURIComponent(match[1]);
        if (sku === 'N2') return { data: { product: null } };
        return { data: makeV17ProductPayload(sku) };
      },
    };
    const batch = await fetchPdpBatch(pdpSession, {
      site: 'uae-en',
      skus: ['N1', 'N2'],
      mode: 'api',
      withCarousels: false,
      onProgress: (evt) => pdpEvents.push(evt),
    });
    assert.equal(batch.succeededCount, 1);
    assert.equal(batch.failedCount, 1);
    assert.equal(pdpEvents.length, 2);
    assert.deepEqual(pdpEvents.map((e) => e.completed), [1, 2]);
    assert.equal(pdpEvents[0].stage, 'pdp_batch');
    assert.equal(pdpEvents[0].succeeded, 1);
    assert.equal(pdpEvents[0].sku, 'N1');
    assert.equal(pdpEvents[1].failed, 1);
    assert.match(pdpEvents[1].message, /failed N2/);
    assert.ok(pdpEvents.every((e) => Number.isFinite(e.elapsedMs) && e.total === 2));

    // Resumed checkpoint event
    const seed = await fetchPdpBatch(pdpSession, {
      site: 'uae-en',
      skus: ['N1'],
      mode: 'api',
      withCarousels: false,
      checkpointPath,
    });
    assert.equal(seed.succeededCount, 1);
    const resumedEvents = [];
    const resumed = await fetchPdpBatch(
      {
        async fetchApiJson() {
          throw new Error('checkpoint resume must not hit network');
        },
      },
      {
        site: 'uae-en',
        skus: ['N1'],
        mode: 'api',
        withCarousels: false,
        checkpointPath,
        onProgress: (evt) => resumedEvents.push(evt),
      },
    );
    assert.equal(resumed.resumedCount, 1);
    assert.equal(resumedEvents.length, 1);
    assert.equal(resumedEvents[0].resumed, 1);
    assert.match(resumedEvents[0].message, /resumed N1/);

    const reviewEvents = [];
    const reviewSession = {
      async fetchApiJson({ url, body }) {
        if (url.includes('images-list')) {
          const parsed = JSON.parse(body || '{}');
          if (parsed.sku === 'R2') throw new Error('review backend error');
          return {
            data: {
              images: [
                {
                  uid: 'rv-u1',
                  sku: parsed.sku,
                  rating: 5,
                  title: 'Great',
                  comment: 'Works well',
                  updatedAt: '2026-01-01T00:00:00Z',
                  imageUrlsV2: ['https://f.nooncdn.com/r1.jpg'],
                },
              ],
              hasMore: false,
            },
          };
        }
        throw new Error(`unexpected url ${url}`);
      },
    };
    const reviews = await fetchReviewsBatch(reviewSession, {
      site: 'uae-en',
      skus: ['R1', 'R2'],
      mode: 'images',
      onProgress: (evt) => reviewEvents.push(evt),
    });
    assert.equal(reviews.succeededCount, 1);
    assert.equal(reviews.failedCount, 1);
    assert.equal(reviewEvents.length, 2);
    assert.deepEqual(reviewEvents.map((e) => e.completed), [1, 2]);
    assert.equal(reviewEvents[0].stage, 'reviews_batch');
    assert.equal(reviewEvents[0].succeeded, 1);
    assert.equal(reviewEvents[1].failed, 1);
    assert.equal(reviewEvents[1].sku, 'R2');
    assert.ok(reviewEvents.every((e) => e.total === 2));

    const PNG_BYTES = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const imageEvents = [];
    const imgOutDir = path.join(dir, 'images');
    const imageItems = [
      { sku: 'I1', image_url: 'https://f.nooncdn.com/i1.png' },
      { sku: 'I2', image_url: 'https://f.nooncdn.com/i2.png' },
    ];
    const imagesResult = await downloadProductImages({
      items: imageItems,
      outDir: imgOutDir,
      intervalMs: 100,
      fetcher: async (url) => {
        if (url.includes('i2')) throw new Error('image 404');
        return { buffer: PNG_BYTES, status: 200 };
      },
      onProgress: (evt) => imageEvents.push(evt),
    });
    assert.equal(imagesResult.downloadedCount, 1);
    assert.equal(imagesResult.failedCount, 1);
    assert.equal(imageEvents.length, 2);
    assert.equal(imageEvents[0].stage, 'images');
    assert.equal(imageEvents[0].succeeded, 1);
    assert.equal(imageEvents[1].failed, 1);
    assert.equal(imageEvents[1].sku, 'I2');

    const skippedEvents = [];
    const resumedImages = await downloadProductImages({
      items: [imageItems[0]],
      outDir: imgOutDir,
      intervalMs: 100,
      fetcher: async () => {
        throw new Error('resume must not fetch');
      },
      onProgress: (evt) => skippedEvents.push(evt),
    });
    assert.equal(resumedImages.skippedCount, 1);
    assert.equal(skippedEvents.length, 1);
    assert.equal(skippedEvents[0].resumed, 1);
    assert.match(skippedEvents[0].message, /skipped_existing/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.7 CLI images progress writes stderr only while stdout stays pure JSON; --quiet silences progress', async () => {
  const dir = await makeTempDir('v17-cli-progress-');
  try {
    const inputPath = path.join(dir, 'items.json');
    const outDir = path.join(dir, 'images');
    await fs.writeFile(
      inputPath,
      JSON.stringify([
        { sku: 'X1', image_url: 'not-a-valid-url' },
        { sku: 'X2', image_url: 'also-not-a-url' },
      ]),
      'utf8',
    );
    const cli = path.join(REPO_ROOT, 'bin', 'noon.mjs');
    const res = await runProcessWithFiles(
      [cli, 'images', inputPath, '--out-dir', outDir, '--interval-ms', '100'],
      { timeoutMs: 20000 },
    );
    assert.equal(res.code, 0, res.stderr);
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.failedCount, 2);
    assert.ok(!res.stdout.includes('[noon images]'), 'progress must never pollute stdout');
    assert.match(res.stderr, /\[noon images\] 2\/2 ok=0 resumed=0 failed=2 sku=X2 \(\d+\.\d+s\)/);

    const quiet = await runProcessWithFiles(
      [cli, 'images', inputPath, '--out-dir', outDir, '--interval-ms', '100', '--quiet'],
      { timeoutMs: 20000 },
    );
    assert.equal(quiet.code, 0, quiet.stderr);
    assert.equal(JSON.parse(quiet.stdout).ok, true);
    assert.ok(!quiet.stderr.includes('[noon images]'), '--quiet must suppress progress lines');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.7 MCP sends notifications/progress when progressToken is provided', async () => {
  const dir = await makeTempDir('v17-mcp-progress-');
  try {
    const outDir = path.join(dir, 'images');
    const requests = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'toolkit-v17-progress-test', version: '1.0.0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'noon_download_images',
          arguments: {
            outDir,
            intervalMs: 100,
            items: [{ sku: 'MP1', image_url: 'not-a-valid-url' }],
          },
          _meta: { progressToken: 'tok-v17' },
        },
      },
    ];
    const result = await runProcessWithFiles([path.join(REPO_ROOT, 'bin', 'noon-mcp.mjs')], {
      stdinText: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`,
      timeoutMs: 20000,
      env: { NOON_HOME: dir },
    });
    assert.equal(result.code, 0, result.stderr);
    const rawLines = result.stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    const messages = rawLines.map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`stdout pollution in MCP progress test: ${line.slice(0, 200)}`);
      }
    });
    const progressNote = messages.find(
      (m) => m.method === 'notifications/progress' && m.params?.progressToken === 'tok-v17',
    );
    assert.ok(progressNote, `missing notifications/progress in ${result.stdout.slice(0, 500)}`);
    assert.equal(progressNote.params.progress, 1);
    assert.equal(progressNote.params.total, 1);
    assert.ok(typeof progressNote.params.message === 'string' && progressNote.params.message.length > 0);
    const response = messages.find((m) => m.id === 2);
    assert.ok(response && response.result, 'tools/call response missing');
    const envelope = JSON.parse(response.result.content[0].text);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.failedCount, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.7 formatPriceDisplay and price_display across catalog, PDP API/SSR and batch rows', async () => {
  assert.equal(formatPriceDisplay(325.15, ' aed '), 'AED 325.15');
  assert.equal(formatPriceDisplay('199', 'SAR'), 'SAR 199.00');
  assert.equal(formatPriceDisplay(199, ''), '199.00');
  assert.equal(formatPriceDisplay(0, 'AED'), 'AED 0.00');
  assert.equal(formatPriceDisplay(null, 'AED'), null);
  assert.equal(formatPriceDisplay(undefined, 'AED'), null);
  assert.equal(formatPriceDisplay('not-a-number', 'AED'), null);
  assert.equal(formatPriceDisplay(10, null), '10.00');

  const effIdx = SLIM_PRODUCT_COLUMNS.indexOf('effective_price');
  assert.equal(SLIM_PRODUCT_COLUMNS[effIdx + 1], 'price_display');

  const hit = normalizeCatalogHit(
    { sku: 'C1', name: 'Catalog SSD', brand: 'Acme', price: 150, sale_price: 120 },
    { site: 'uae-en', currency: 'AED', page: 1, rankOnPage: 1 },
  );
  assert.equal(hit.price_display, 'AED 120.00');
  assert.equal(hit.effective_price, 120);

  const payload = makeV17ProductPayload('P1', { price: 220, salePrice: 200 });
  const normalized = normalizePdpApiResponse(payload, {
    siteConfig: resolveSite('uae-en'),
    sku: 'P1',
    pdpUrl: 'https://www.noon.com/uae-en/-/P1/p/',
  });
  assert.equal(normalized.offers.effectivePrice, 200);
  assert.equal(normalized.offers.price_display, 'AED 200.00');
  assert.equal(normalized.offers.priceDisplay, 'AED 200.00');
  assert.equal(normalized.allOffers[0].price_display, 'AED 200.00');
  assert.equal(normalized.allOffers[1].price_display, 'AED 250.00');

  const flattened = flattenPdpForBatch(normalized, resolveSite('uae-en'));
  assert.equal(flattened.row.effective_price, 200);
  assert.equal(flattened.row.price_display, 'AED 200.00');
  assert.equal(flattened.offerRows[0].price_display, 'AED 200.00');
  assert.equal(flattened.offerRows[1].price_display, 'AED 250.00');

  const ssrSession = {
    async loadPageSnapshot() {
      return {
        url: 'https://www.noon.com/uae-en/-/N200/p/',
        title: 'Legacy PDP',
        ldJson: [
          {
            '@type': 'Product',
            name: 'Legacy SSD',
            brand: { name: 'Crucial' },
            additionalProperty: [{ name: 'Storage Capacity', value: '1 TB' }],
            offers: { price: 99, priceCurrency: 'AED' },
          },
        ],
        capturedNetworkJson: [],
      };
    },
  };
  const ssr = await fetchPdp(ssrSession, {
    site: 'uae-en',
    skuOrUrl: 'N200',
    mode: 'ssr',
    withCarousels: false,
  });
  assert.equal(ssr.offers.price_display, 'AED 99.00');
  assert.equal(ssr.offers.priceDisplay, 'AED 99.00');
});

test('v1.7 brand aliases: normalize/parse helpers, applyCanonicalBrands, cross-batch fetchPdpBatch and INVALID_ARGS', async () => {
  assert.equal(normalizeBrandAliases(undefined), null);
  assert.equal(normalizeBrandAliases(null), null);
  assert.deepEqual(normalizeBrandAliases({ ' TopEstKing ': ' Topesel ' }), {
    topestking: 'Topesel',
  });
  for (const bad of [[], 'x', 42, { Foo: 1 }, { Foo: '' }, { '': 'Bar' }]) {
    assert.throws(
      () => normalizeBrandAliases(bad),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
    );
  }

  assert.equal(parseBrandAliasesInput(undefined), null);
  assert.equal(parseBrandAliasesInput(''), null);
  assert.deepEqual(parseBrandAliasesInput({ Foo: 'Bar' }), { foo: 'Bar' });
  assert.deepEqual(parseBrandAliasesInput('{"Foo":"Bar"}'), { foo: 'Bar' });
  for (const bad of ['{broken json', 123, { Foo: 1 }]) {
    assert.throws(
      () => parseBrandAliasesInput(bad),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
    );
  }
  assert.throws(
    () => parseBrandAliasesInput('Z:\\definitely-missing\\aliases.json'),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
  );

  const dir = await makeTempDir('v17-aliases-');
  try {
    const aliasFile = path.join(dir, 'aliases.json');
    await fs.writeFile(aliasFile, JSON.stringify({ MysteryBrand: 'CanonicalMystery' }), 'utf8');
    assert.deepEqual(parseBrandAliasesInput(aliasFile), { mysterybrand: 'CanonicalMystery' });

    const items = [
      { sku: 'A', brand: 'Somnambulist', brand_code: 's1' },
      { sku: 'B', brand: 'SomnAmbulist', brand_code: 's2' },
      { sku: 'C', brand: 'crucial', brand_code: 'c1' },
      { sku: 'D', brand: 'Crucial', brand_code: 'c2' },
      { sku: 'E', brand: 'Topestking', brand_code: 'tk' },
      { sku: 'F', brand: null, brand_code: 'code123' },
    ];
    applyCanonicalBrands(items, {
      brandAliases: { topestking: 'Topesel', CODE123: 'ViaCode' },
    });
    assert.equal(items[0].brand, 'Somnambulist');
    assert.equal(items[1].brand, 'SomnAmbulist');
    assert.equal(items[0].brand_canonical, items[1].brand_canonical);
    assert.equal(items[2].brand, 'crucial');
    assert.equal(items[3].brand, 'Crucial');
    assert.equal(items[2].brand_canonical, 'Crucial');
    assert.equal(items[3].brand_canonical, 'Crucial');
    assert.equal(items[4].brand, 'Topestking', 'raw brand must stay untouched');
    assert.equal(items[4].brand_code, 'tk');
    assert.equal(items[4].brand_canonical, 'Topesel');
    assert.equal(items[4].brand_source, 'brand_alias');
    assert.equal(items[5].brand, null);
    assert.equal(items[5].brand_canonical, 'ViaCode');
    assert.equal(items[5].brand_source, 'brand_alias');

    const batchCalls = [];
    const batchSession = {
      async fetchApiJson({ url }) {
        batchCalls.push(url);
        const match = url.match(/\/u\/-\/([^/]+)\/p\//);
        const sku = decodeURIComponent(match[1]);
        if (sku === 'N1') return { data: makeV17ProductPayload(sku, { brand: 'Somnambulist', brandCode: 's1' }) };
        if (sku === 'N2') return { data: makeV17ProductPayload(sku, { brand: 'SomnAmbulist', brandCode: 's2' }) };
        if (sku === 'N3') return { data: makeV17ProductPayload(sku, { brand: 'mysteryBrand', brandCode: 'mb' }) };
        return { data: makeV17ProductPayload(sku, { brand: null, brandCode: 'code123' }) };
      },
    };
    const batch = await fetchPdpBatch(batchSession, {
      site: 'uae-en',
      skus: ['N1', 'N2', 'N3', 'N4'],
      mode: 'api',
      withCarousels: false,
      brandAliases: { mysterybrand: 'CanonicalMystery', code123: 'CodeBrand' },
    });
    assert.equal(batch.rows.length, 4);
    assert.equal(batch.rows[0].brand, 'Somnambulist');
    assert.equal(batch.rows[1].brand, 'SomnAmbulist');
    assert.equal(batch.rows[0].brand_canonical, batch.rows[1].brand_canonical);
    assert.equal(batch.rows[2].brand, 'mysteryBrand');
    assert.equal(batch.rows[2].brand_canonical, 'CanonicalMystery');
    assert.equal(batch.rows[2].brand_source, 'brand_alias');
    assert.equal(batch.rows[3].brand, null);
    assert.equal(batch.rows[3].brand_canonical, 'CodeBrand');
    assert.equal(batch.rows[3].brand_source, 'brand_alias');

    const callsBeforeInvalid = batchCalls.length;
    await assert.rejects(
      () =>
        fetchPdpBatch(batchSession, {
          site: 'uae-en',
          skus: ['N1'],
          mode: 'api',
          withCarousels: false,
          brandAliases: '{broken',
        }),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
    );
    assert.equal(batchCalls.length, callsBeforeInvalid, 'invalid batch aliases must fail before fetch');

    const catalogSession = makeV17CatalogSession({
      hits: [{ sku: 'CA1', name: 'Aliased SSD', brand: 'Topestking', price: 100 }],
    });
    const catalog = await fetchCategory(catalogSession, {
      site: 'uae-en',
      slugOrUrl: 'data-storage',
      brandAliases: { topestking: 'Topesel' },
    });
    assert.equal(catalog.items[0].brand, 'Topestking');
    assert.equal(catalog.items[0].brand_canonical, 'Topesel');
    assert.equal(catalog.items[0].brand_source, 'brand_alias');
    const catalogCallsBefore = catalogSession.calls.length;
    await assert.rejects(
      () =>
        fetchCategory(catalogSession, {
          site: 'uae-en',
          slugOrUrl: 'data-storage',
          brandAliases: { '': 'Bad' },
        }),
      (err) => err instanceof NoonToolError && err.code === ERROR_CODES.INVALID_ARGS,
    );
    assert.equal(catalogSession.calls.length, catalogCallsBefore);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.7 detectDataQualityWarnings rules, no false positives, immutability and batch dataQualitySummary', async () => {
  const genericBySource = detectDataQualityWarnings({ brand: 'Acme', brand_source: 'generic' });
  assert.equal(genericBySource.length, 1);
  assert.equal(genericBySource[0].code, 'generic_brand_verify_image');
  assert.equal(genericBySource[0].severity, 'info');
  assert.equal(genericBySource[0].field, 'brand');
  assert.match(genericBySource[0].message, /Generic brand/i);
  assert.deepEqual(genericBySource[0].details, {
    brand: 'Acme',
    brand_code: null,
    brand_source: 'generic',
  });
  assert.equal(
    detectDataQualityWarnings({ brand: null, brand_code: 'GENERIC' })[0].code,
    'generic_brand_verify_image',
  );
  assert.equal(
    detectDataQualityWarnings({ brand: 'Generic' })[0].code,
    'generic_brand_verify_image',
  );

  const mismatch = detectDataQualityWarnings({
    name: 'Portable SSD 1TB',
    specifications: { 'Storage Capacity': '1 GB' },
  });
  assert.equal(mismatch.length, 1);
  assert.equal(mismatch[0].code, 'spec_capacity_mismatch');
  assert.equal(mismatch[0].severity, 'warn');
  assert.equal(mismatch[0].field, 'Storage Capacity');
  assert.equal(mismatch[0].details.dimension, 'data_size');
  assert.equal(mismatch[0].details.specKey, 'Storage Capacity');
  assert.equal(mismatch[0].details.ratio, 1000);

  const unitDiff = detectDataQualityWarnings({
    name: 'SSD 1 TB',
    specifications: { 'Storage Capacity': '1024 GB' },
  });
  assert.equal(unitDiff.length, 1);
  assert.equal(unitDiff[0].code, 'spec_unit_conversion_diff');
  assert.equal(unitDiff[0].severity, 'info');
  assert.equal(unitDiff[0].details.ratio, 1.024);

  const jsonSpecDiff = detectDataQualityWarnings({
    name: 'SSD 1TB',
    specifications_json: JSON.stringify({ 'Storage Capacity': '1 GB' }),
  });
  assert.equal(jsonSpecDiff[0].code, 'spec_capacity_mismatch');

  // Multi-value title and transfer-rate units must NOT produce false positives.
  assert.deepEqual(
    detectDataQualityWarnings({
      name: 'Laptop 16GB RAM 1TB SSD',
      specifications: { 'Storage Capacity': '1 TB', 'RAM Size': '16 GB' },
    }),
    [],
  );
  assert.deepEqual(
    detectDataQualityWarnings({
      name: 'Fast SSD 500MB/s',
      specifications: { 'Storage Capacity': '500 MB/s', 'Read Speed': '500 MB/s' },
    }),
    [],
  );
  assert.deepEqual(
    detectDataQualityWarnings({
      name: 'SSD 1TB',
      specifications: { 'Storage Capacity': '1000 GB', 'Read Speed': '2 GB/s' },
    }),
    [],
  );

  const frozenSpecs = Object.freeze({ 'Storage Capacity': '1 TB' });
  const frozenRecord = Object.freeze({
    name: 'Laptop 16GB RAM 1TB SSD',
    specifications: frozenSpecs,
  });
  assert.deepEqual(detectDataQualityWarnings(frozenRecord), []);

  const pdpPayload = makeV17ProductPayload('Q1', {
    brand: 'Generic',
    brandCode: 'generic',
    title: 'Generic SSD 1TB',
    specs: [{ name: 'Storage Capacity', value: '1 GB' }],
  });
  const normalized = normalizePdpApiResponse(pdpPayload, {
    siteConfig: resolveSite('uae-en'),
    sku: 'Q1',
  });
  assert.ok(normalized.dataQualityWarnings.some((w) => w.code === 'generic_brand_verify_image'));
  assert.ok(normalized.dataQualityWarnings.some((w) => w.code === 'spec_capacity_mismatch'));
  const flattened = flattenPdpForBatch(normalized, resolveSite('uae-en'));
  assert.equal(flattened.row.data_quality_warning_count, 2);
  assert.ok(flattened.row.data_quality_warning_codes.includes('generic_brand_verify_image'));
  assert.ok(flattened.row.data_quality_warning_codes.includes('spec_capacity_mismatch'));
  assert.ok(Array.isArray(flattened.row.data_quality_warnings));

  const batch = await fetchPdpBatch(
    {
      async fetchApiJson() {
        return { data: pdpPayload };
      },
    },
    { site: 'uae-en', skus: ['Q1'], mode: 'api', withCarousels: false },
  );
  assert.equal(batch.rows[0].data_quality_warning_count, 2);
  assert.deepEqual(batch.dataQualitySummary, {
    rowsWithWarnings: 1,
    totalWarnings: 2,
    byCode: { generic_brand_verify_image: 1, spec_capacity_mismatch: 1 },
  });
});

test('v1.7 computeMarketSummary priceOutliers thresholds, ordering, cap and immutability', () => {
  const base = Array.from({ length: 5 }, (_, index) => ({
    sku: `BASE${index}`,
    name: `Base SSD ${index}`,
    brand: 'Acme',
    price: 100,
  }));
  const items = [
    ...base,
    { sku: 'OUT-HIGH2', name: 'Expensive SSD', brand: 'ExpBrand', price: 1000 },
    { sku: 'OUT-LOW', name: 'Cheap SSD', brand: 'CheapBrand', price: 10 },
    { sku: 'OUT-HIGH', name: 'High SSD', brand: 'ExpBrand', price: 500 },
  ];
  const pricesBefore = JSON.stringify(items.map((item) => item.price));
  const summary = computeMarketSummary({ site: 'uae-en', currency: 'AED', items });
  assert.equal(summary.priceQuantiles.median, 100);
  assert.equal(summary.priceOutliers.median, 100);
  assert.equal(summary.priceOutliers.lowThreshold, 25);
  assert.equal(summary.priceOutliers.highThreshold, 400);
  assert.equal(summary.priceOutliers.count, 3);
  assert.equal(summary.priceOutliers.items.length, 3);
  assert.deepEqual(
    summary.priceOutliers.items.map((item) => item.sku),
    ['OUT-HIGH2', 'OUT-LOW', 'OUT-HIGH'],
  );
  const high = summary.priceOutliers.items[0];
  assert.equal(high.effective_price, 1000);
  assert.equal(high.price_display, 'AED 1000.00');
  assert.equal(high.ratioToMedian, 10);
  assert.equal(high.direction, 'high');
  assert.equal(high.brand, 'ExpBrand');
  const low = summary.priceOutliers.items[1];
  assert.equal(low.effective_price, 10);
  assert.equal(low.price_display, 'AED 10.00');
  assert.equal(low.ratioToMedian, 0.1);
  assert.equal(low.direction, 'low');
  assert.equal(JSON.stringify(items.map((item) => item.price)), pricesBefore);
  assert.ok(!Object.prototype.hasOwnProperty.call(high, '_extremity'));

  const manyOutliers = [
    ...Array.from({ length: 30 }, (_, index) => ({
      sku: `MANY${index}`,
      name: `Many Base ${index}`,
      brand: 'Acme',
      price: 100,
    })),
    ...Array.from({ length: 25 }, (_, index) => ({
      sku: `ODD${String(index).padStart(2, '0')}`,
      name: `Odd ${index}`,
      price: 1,
    })),
  ];
  const capped = computeMarketSummary({ site: 'uae-en', currency: 'AED', items: manyOutliers });
  assert.equal(capped.priceOutliers.count, 25);
  assert.equal(capped.priceOutliers.items.length, 20);
  assert.equal(capped.priceOutliers.items[0].sku, 'ODD00');

  const tooFew = computeMarketSummary({
    site: 'uae-en',
    currency: 'AED',
    items: [
      { sku: 'T1', price: 100 },
      { sku: 'T2', price: 200 },
    ],
  });
  assert.equal(tooFew.priceOutliers.lowThreshold, null);
  assert.equal(tooFew.priceOutliers.highThreshold, null);
  assert.equal(tooFew.priceOutliers.count, 0);
  assert.deepEqual(tooFew.priceOutliers.items, []);
});

test('v1.7 docs, skill, plugin, INSTALL_PROMPT sync and zero console.log / hardcoded proxy port invariants', async () => {
  const readme = await fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const install = await fs.readFile(path.join(REPO_ROOT, 'INSTALL_PROMPT.md'), 'utf8');
  const skill = await fs.readFile(
    path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  const pluginSkill = await fs.readFile(
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  const rules = await fs.readFile(
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'rules', 'AGENTS.md'),
    'utf8',
  );
  const plugin = JSON.parse(
    await fs.readFile(path.join(REPO_ROOT, 'plugin', 'noon-research', 'plugin.json'), 'utf8'),
  );
  assert.equal(skill, pluginSkill, 'root and plugin SKILL.md must be byte-for-byte identical');
  assert.deepEqual(Object.keys(plugin).sort(), [
    'description',
    'displayName',
    'name',
    'suggestedPrompts',
    'version',
  ]);
  assert.equal(plugin.version, '1.7.1');

  const fenceRe = /````markdown\r?\n([\s\S]*?)\r?\n````/;
  assert.equal(
    readme.match(fenceRe)?.[1] || '',
    install.match(fenceRe)?.[1] || '',
    'README embedded INSTALL_PROMPT block must match INSTALL_PROMPT.md',
  );

  const requiredTokens = [
    '1.7.1',
    '--enrich-pdp',
    '--enrich-pdp-limit',
    '--enrich-pdp-all',
    'enrichmentSummary',
    '--facet',
    '--brand-aliases',
    'brandAliases',
    'price_display',
    'data_quality_warnings',
    'detectDataQualityWarnings',
    'priceOutliers',
    'notifications/progress',
    'ratingsByVariant',
    'star_5_comments',
    'category_code',
    'earliest_review_date',
    '该链接的最早评论时间',
    'longhaul',
    'delivery_days_estimate',
    'delivery_eta_text',
    'spec_capacity_mismatch',
    'spec_unit_conversion_diff',
    'generic_brand_verify_image',
    'is_longhaul',
    'is_global',
    'is_cross_border_official',
    '--exact-title',
    '--title-include',
    '--title-exclude',
  ];
  for (const [name, doc] of Object.entries({
    readme,
    install,
    skill,
    rules,
  })) {
    for (const token of requiredTokens) {
      assert.ok(doc.includes(token), `${name} missing v1.7.0 token "${token}"`);
    }
  }
  assert.ok(readme.includes('Platform Hard Limits'));
  assert.ok(readme.includes('longhaul` 业务判断指南') || readme.includes('longhaul'));
  assert.ok(install.includes('where noon'));
  assert.ok(install.includes('which noon'));
  assert.ok(install.includes('noon --version'));
  assert.ok(install.includes('node <toolkit-dir>/bin/noon.mjs'));
  assert.ok(install.includes('is_longhaul: true'));
  assert.ok(install.includes('is_global: false'));
  assert.ok(install.includes('is_cross_border_official: false'));
  assert.ok(install.includes('Sourced by the seller after you order, so delivery takes longer than usual'));
  assert.ok(!install.includes('`is_longhaul` / `is_marketplace` / `is_global` 为 true'));

  // CLI help exposes all v1.7 flags and version.
  const cli = path.join(REPO_ROOT, 'bin', 'noon.mjs');
  const help = await runProcessWithFiles([cli, '--help']);
  assert.equal(help.code, 0, help.stderr);
  const helpEnvelope = JSON.parse(help.stdout);
  assert.equal(helpEnvelope.data.version, '1.7.1');
  for (const flag of [
    '--enrich-pdp',
    '--enrich-pdp-limit',
    '--enrich-pdp-all',
    '--facet',
    '--brand-aliases',
  ]) {
    assert.ok(helpEnvelope.data.usage.includes(flag), `CLI help missing ${flag}`);
  }

  // MCP schemas expose all v1.7 params.
  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'toolkit-v17-schema-test', version: '1.0.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ];
  const dir = await makeTempDir('v17-mcp-schema-');
  try {
    const result = await runProcessWithFiles([path.join(REPO_ROOT, 'bin', 'noon-mcp.mjs')], {
      stdinText: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`,
      timeoutMs: 20000,
      env: { NOON_HOME: dir },
    });
    assert.equal(result.code, 0, result.stderr);
    const messages = result.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line));
    assert.equal(messages.find((m) => m.id === 1).result.serverInfo.version, '1.7.1');
    const tools = new Map(
      messages.find((m) => m.id === 2).result.tools.map((tool) => [tool.name, tool]),
    );
    for (const toolName of ['noon_category', 'noon_search', 'noon_market_summary', 'noon_new_winners']) {
      const props = tools.get(toolName).inputSchema.properties;
      assert.ok(props.enrichPdp, `${toolName} missing enrichPdp`);
      assert.ok(props.enrichPdpLimit, `${toolName} missing enrichPdpLimit`);
      assert.ok(props.enrichPdpMissingOnly, `${toolName} missing enrichPdpMissingOnly`);
      assert.ok(props.facets, `${toolName} missing facets`);
      assert.ok(props.brandAliases, `${toolName} missing brandAliases`);
    }
    assert.ok(tools.get('noon_pdp_batch').inputSchema.properties.brandAliases);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }

  // Zero console.log in core/CDP/MCP (and CLI).
  const coreDir = path.join(REPO_ROOT, 'src', 'core');
  const guardedFiles = [
    path.join(REPO_ROOT, 'src', 'cdp-client.mjs'),
    ...(await fs.readdir(coreDir)).filter((name) => name.endsWith('.mjs')).map((name) => path.join(coreDir, name)),
    path.join(REPO_ROOT, 'bin', 'noon-mcp.mjs'),
    path.join(REPO_ROOT, 'bin', 'noon.mjs'),
  ];
  for (const file of guardedFiles) {
    const text = await fs.readFile(file, 'utf8');
    assert.ok(!/console\.log\s*\(/.test(text), `console.log found in ${path.relative(REPO_ROOT, file)}`);
  }

  // Zero hardcoded local proxy port in v1.7-touched core/bin/docs/plugin files.
  const forbiddenPort = `${178}${97}`;
  const scanned = [
    ...guardedFiles,
    path.join(REPO_ROOT, 'README.md'),
    path.join(REPO_ROOT, 'INSTALL_PROMPT.md'),
    path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'),
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'rules', 'AGENTS.md'),
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'plugin.json'),
    path.join(REPO_ROOT, 'package.json'),
  ];
  for (const file of scanned) {
    const text = await fs.readFile(file, 'utf8');
    assert.ok(!text.includes(forbiddenPort), `hardcoded proxy port found in ${path.relative(REPO_ROOT, file)}`);
  }
});

// ---------------------------------------------------------------------------
// v1.7.1 feature tests: facet discovery, uniform data quality warnings,
// PDP passthrough/after-rank, shared review pool dedupe, brand casing fix,
// adSlotsPresent and docs/CLI/MCP sync invariants
// ---------------------------------------------------------------------------

test('v1.7.1 extractAvailableFacets + listFacets discovery (1 page, items:[], availableFacets) and facetZeroHitHint', async () => {
  assert.deepEqual(extractAvailableFacets(null), []);
  assert.deepEqual(extractAvailableFacets({}), []);
  assert.deepEqual(extractAvailableFacets('not-an-array'), []);

  const rawFacets = [
    {
      code: 'brand',
      name: 'Brand',
      data: [
        { code: 'crucial', name: 'Crucial', count: 10 },
        { code: '', name: 'Filtered empty code', count: 3 },
        null,
      ],
    },
    {
      code: 'hdd_storage_capacity',
      name: 'Storage Capacity',
      values: [
        { code: '1_0tb_2_0tb', label: '1 TB - 2 TB', count: '7' },
        { code: '2_0tb_4_0tb', count: null },
      ],
    },
    { code: 'entries_facet', entries: [{ code: 'x', name: 'X' }] },
    { code: 'noopts', name: 'No options' },
    { code: '', name: 'Empty facet code', data: [{ code: 'ignored', name: 'Ignored' }] },
    null,
  ];
  const expectedCompact = [
    {
      code: 'brand',
      name: 'Brand',
      optionCount: 1,
      options: [{ code: 'crucial', name: 'Crucial', count: 10 }],
    },
    {
      code: 'hdd_storage_capacity',
      name: 'Storage Capacity',
      optionCount: 2,
      options: [
        { code: '1_0tb_2_0tb', name: '1 TB - 2 TB', count: 7 },
        { code: '2_0tb_4_0tb', name: '2_0tb_4_0tb', count: null },
      ],
    },
    {
      code: 'entries_facet',
      name: 'entries_facet',
      optionCount: 1,
      options: [{ code: 'x', name: 'X', count: null }],
    },
    { code: 'noopts', name: 'No options', optionCount: 0, options: [] },
  ];
  assert.deepEqual(extractAvailableFacets(rawFacets), expectedCompact);

  // MCP inline trimming removes raw facets but keeps compact availableFacets intact.
  const inlineData = { facets: rawFacets, availableFacets: expectedCompact };
  trimFacetsForInline(inlineData, { includeFacets: false });
  assert.equal(inlineData.facetsOmittedInline, true);
  assert.equal(Object.prototype.hasOwnProperty.call(inlineData, 'facets'), false);
  assert.deepEqual(inlineData.availableFacets, expectedCompact);

  const calls = [];
  let pdpCalls = 0;
  const session = {
    async fetchApiJson({ url }) {
      calls.push(url);
      return {
        data: {
          nbHits: 100,
          nbPages: 5,
          hitsPerPage: 50,
          hits: [{ sku: 'L1', name: 'Facet SSD 1TB', brand: 'Acme', price: 100 }],
          facets: rawFacets,
        },
      };
    },
  };
  const listed = await fetchCategory(session, {
    site: 'uae-en',
    slugOrUrl: 'internal-solid-state-drives',
    pages: 3,
    sweepSorts: true,
    enrichPdp: true,
    listFacets: true,
    onProgress: () => {
      pdpCalls += 1;
    },
  });
  assert.equal(calls.length, 1, 'listFacets must fetch exactly one page even with pages/sweepSorts/enrichPdp');
  assert.equal(pdpCalls, 0, 'listFacets must ignore enrichPdp');
  assert.deepEqual(listed.items, []);
  assert.equal(listed.listFacets, true);
  assert.equal(listed.pagesFetched, 1);
  assert.equal(listed.uniqueSkuCount, 0);
  assert.equal(listed.rawRowCount, 1);
  assert.equal(listed.adCount, 0);
  assert.equal(listed.adSlotsPresent, false);
  assert.deepEqual(listed.availableFacets, expectedCompact);
  assert.equal(listed.facets.length, rawFacets.length);
  assert.equal(listed.filters.listFacets, true);
  assert.deepEqual(listed.dataQualitySummary, { rowsWithWarnings: 0, totalWarnings: 0, byCode: {} });
  assert.ok(listed.facetZeroHitHint === null);

  const searchCalls = [];
  const searchSession = {
    async fetchApiJson({ url }) {
      searchCalls.push(url);
      return {
        data: {
          nbHits: 1,
          nbPages: 3,
          hitsPerPage: 1,
          hits: [{ sku: 'L2', name: 'Search Facet SSD', brand: 'Acme', price: 90 }],
          facets: rawFacets,
        },
      };
    },
  };
  const searched = await fetchSearch(searchSession, {
    site: 'saudi-en',
    query: 'ssd',
    pages: 3,
    listFacets: true,
  });
  assert.equal(searchCalls.length, 1);
  assert.equal(searched.sourceType, 'search');
  assert.equal(searched.query, 'ssd');
  assert.equal(searched.listFacets, true);
  assert.deepEqual(searched.items, []);
  assert.deepEqual(searched.availableFacets, expectedCompact);
  assert.equal(searched.filters.listFacets, true);

  // Facet filter returning 0 hits sets facetZeroHitHint; >0 hits leaves it null.
  const zeroHitSession = {
    async fetchApiJson() {
      return {
        data: { nbHits: 0, nbPages: 0, hitsPerPage: 50, hits: [], facets: rawFacets },
      };
    },
  };
  const zero = await fetchCategory(zeroHitSession, {
    site: 'uae-en',
    slugOrUrl: 'internal-solid-state-drives',
    facets: 'hdd_storage_capacity=1_0tb_2_0tb',
  });
  assert.equal(typeof zero.facetZeroHitHint, 'string');
  assert.match(zero.facetZeroHitHint, /Facet filter\(s\) returned 0 hits/);
  assert.ok(zero.facetZeroHitHint.includes('facets[].data[].code'));
  assert.deepEqual(zero.filters.facets, { hdd_storage_capacity: ['1_0tb_2_0tb'] });

  const positive = await fetchCategory(
    makeV17CatalogSession({
      hits: [{ sku: 'H1', name: 'Hit SSD 1TB', brand: 'Acme', price: 100 }],
      facets: rawFacets,
    }),
    {
      site: 'uae-en',
      slugOrUrl: 'internal-solid-state-drives',
      facets: 'hdd_storage_capacity=1_0tb_2_0tb',
    },
  );
  assert.equal(positive.facetZeroHitHint, null);
  assert.equal(positive.items.length, 1);
});

test('v1.7.1 uniform data_quality_warnings on ALL catalog rows, dataQualitySummary, and enriched refresh with pdp specs', async () => {
  assert.equal(
    SLIM_PRODUCT_COLUMNS.indexOf('data_quality_warnings'),
    SLIM_PRODUCT_COLUMNS.indexOf('plp_specifications') + 1,
  );

  const hits = [
    { sku: 'C1', name: 'Clean SSD 1TB', brand: 'Acme', brand_code: 'acme', price: 100, sale_price: 90 },
    { sku: 'C2', name: 'Generic SSD 1TB', brand: 'Generic', brand_code: 'generic', price: 100 },
    {
      sku: 'C3',
      name: 'Mismatch SSD 1TB',
      brand: 'Brand3',
      brand_code: 'brand3',
      price: 100,
      plp_specifications: { 'Storage Capacity': '1 GB' },
    },
  ];
  const listResult = await fetchCategory(makeV17CatalogSession({ hits }), {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
  });
  const bySku = new Map(listResult.items.map((item) => [item.sku, item]));
  for (const item of listResult.items) {
    assert.ok(Array.isArray(item.data_quality_warnings), `${item.sku} must carry array data_quality_warnings`);
  }
  assert.deepEqual(bySku.get('C1').data_quality_warnings, []);
  assert.ok(
    bySku.get('C2').data_quality_warnings.some((w) => w.code === 'generic_brand_verify_image'),
  );
  assert.ok(
    bySku.get('C3').data_quality_warnings.some((w) => w.code === 'spec_capacity_mismatch'),
  );
  assert.deepEqual(listResult.dataQualitySummary, {
    rowsWithWarnings: 2,
    totalWarnings: 2,
    byCode: { generic_brand_verify_image: 1, spec_capacity_mismatch: 1 },
  });

  const enrichedHits = [
    {
      sku: 'E1',
      name: 'Enriched SSD 1TB',
      brand: 'Acme',
      brand_code: 'acme',
      price: 100,
      rating_count: null,
      rating_value: null,
    },
    {
      sku: 'E2',
      name: 'Keep Clean SSD 1TB',
      brand: 'Acme',
      brand_code: 'acme',
      price: 110,
      rating_count: 10,
      rating_value: 4.2,
    },
  ];
  const mismatchPdp = makeV17ProductPayload('E1', {
    title: 'Enriched SSD 1TB',
    specs: [{ name: 'Storage Capacity', value: '1 GB' }],
  });
  const session = makeV17CatalogSession({
    hits: enrichedHits,
    pdpHandler() {
      return { data: mismatchPdp };
    },
  });
  const enriched = await fetchCategory(session, {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    enrichPdp: true,
  });
  const e1 = enriched.items.find((item) => item.sku === 'E1');
  const e2 = enriched.items.find((item) => item.sku === 'E2');
  assert.equal(e1.pdp_enriched, true);
  assert.ok(
    e1.data_quality_warnings.some((w) => w.code === 'spec_capacity_mismatch'),
    'enriched row must be refreshed with full pdp.specifications',
  );
  assert.deepEqual(e1.pdp_specifications, { 'Storage Capacity': '1 GB' });
  assert.equal(e2.pdp_enriched, false);
  assert.deepEqual(e2.data_quality_warnings, []);
  assert.deepEqual(enriched.dataQualitySummary, {
    rowsWithWarnings: 1,
    totalWarnings: 1,
    byCode: { spec_capacity_mismatch: 1 },
  });
});

test('v1.7.1 summarizePdpGroups + enrichPdp passthrough + enrichPdpAfterRank runs after dedupe/rank/top with WAF 0-retry', async () => {
  assert.deepEqual(summarizePdpGroups(null), []);
  assert.deepEqual(summarizePdpGroups({}), []);
  // Real Noon v3 PDP groups omit is_active/selected and identify the active option by matching currentSku
  const skuMatched = summarizePdpGroups(
    [
      {
        code: 'storage_capacity',
        name: 'Storage Capacity',
        options: [
          { name: '1 TB', sku: 'N46008120A' },
          { name: '2 TB', sku: 'N49318970A' },
        ],
      },
    ],
    'N49318970A',
  );
  assert.equal(skuMatched[0].selected, '2 TB');
  assert.equal(skuMatched[0].options[0].selected, false);
  assert.equal(skuMatched[0].options[1].selected, true);
  const rawGroups = [
    {
      code: 'capacity',
      name: 'Capacity',
      options: [
        { name: '1 TB', sku: 'S1', selected: true },
        { name: '2 TB', sku: 'S2' },
      ],
    },
    {
      group_code: 'color',
      title: 'Color',
      items: [
        { label: 'Black', catalog_sku: 'S3', is_active: true },
        { value: 'White', sku: 'S4', isActive: false },
      ],
    },
    {
      code: 'g3',
      label: 'G3',
      values: [{ title: 'V1', sku: 'S5', is_selected: true }],
    },
    { code: 'g4', name: 'G4', data: [{ name: 'V2', sku: 'S6' }] },
    { code: 'g5', name: 'G5', options: [] },
    null,
  ];
  const expectedGroups = [
    {
      code: 'capacity',
      name: 'Capacity',
      selected: '1 TB',
      options: [
        { name: '1 TB', sku: 'S1', selected: true },
        { name: '2 TB', sku: 'S2', selected: false },
      ],
    },
    {
      code: 'color',
      name: 'Color',
      selected: 'Black',
      options: [
        { name: 'Black', sku: 'S3', selected: true },
        { name: 'White', sku: 'S4', selected: false },
      ],
    },
    {
      code: 'g3',
      name: 'G3',
      selected: 'V1',
      options: [{ name: 'V1', sku: 'S5', selected: true }],
    },
    {
      code: 'g4',
      name: 'G4',
      selected: null,
      options: [{ name: 'V2', sku: 'S6', selected: false }],
    },
    { code: 'g5', name: 'G5', selected: null, options: [] },
  ];
  assert.deepEqual(summarizePdpGroups(rawGroups), expectedGroups);

  const pdpPayload = makeV17ProductPayload('P1', {
    brand: 'Kingston',
    brandCode: 'kingston',
    specs: [{ name: 'Storage Capacity', value: '1 TB' }],
  });
  pdpPayload.product.category_code = 'electronics/ssd';
  pdpPayload.product.groups = rawGroups;
  const pdpCalls = [];
  const enrichSession = makeV17CatalogSession({
    hits: [
      {
        sku: 'P1',
        name: 'Mystery SSD 1TB',
        price: 200,
        rating_count: null,
        rating_value: null,
      },
    ],
    pdpHandler(sku) {
      pdpCalls.push(sku);
      return { data: pdpPayload };
    },
  });
  const enriched = await fetchCategory(enrichSession, {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    enrichPdp: true,
  });
  const p1 = enriched.items[0];
  assert.equal(p1.pdp_enriched, true);
  assert.deepEqual(p1.pdp_specifications, { 'Storage Capacity': '1 TB' });
  assert.equal(p1.category_code, 'electronics/ssd');
  assert.deepEqual(p1.variant_groups, expectedGroups);
  assert.equal(p1.variant_groups[0].selected, '1 TB');
  assert.equal(enriched.enrichmentSummary.stage, 'before_rank');
  assert.deepEqual(pdpCalls, ['P1']);

  // after-rank: dedupeReviewPools -> rankBy -> top -> enrich ONLY final Top-N.
  const rankedCalls = [];
  const rankedSession = makeV17CatalogSession({
    hits: [
      { sku: 'P1', name: 'Pool SSD 1TB', brand: 'Acme', brand_code: 'acme', price: 300, rating_value: 4.5, rating_count: 100 },
      { sku: 'P2', name: 'Pool SSD 2TB', brand: 'Acme', brand_code: 'acme', price: 200, rating_value: 4.5, rating_count: 100 },
      { sku: 'O1', name: 'Other SSD', brand: 'Other', brand_code: 'other', price: 150, rating_value: 4.2, rating_count: 50 },
      { sku: 'O2', name: 'Third SSD', brand: 'Third', brand_code: 'third', price: 100, rating_value: 4.0, rating_count: 10 },
    ],
    pdpHandler(sku) {
      rankedCalls.push(sku);
      return { data: makeV17ProductPayload(sku, { brand: 'Filled', brandCode: 'filled' }) };
    },
  });
  const ranked = await fetchCategory(rankedSession, {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    dedupeReviewPools: true,
    rankBy: 'rating_count',
    top: 2,
    enrichPdp: true,
    enrichPdpMissingOnly: false,
    enrichPdpAfterRank: true,
  });
  assert.deepEqual(ranked.items.map((item) => item.sku), ['P2', 'O1']);
  assert.deepEqual(rankedCalls, ['P2', 'O1'], 'only final Top-N rows may be enriched after ranking');
  assert.ok(ranked.items.every((item) => item.pdp_enriched === true));
  assert.equal(ranked.enrichmentSummary.stage, 'after_rank');
  assert.equal(ranked.enrichmentSummary.attempted, 2);
  assert.equal(ranked.enrichmentSummary.enriched, 2);
  assert.deepEqual(ranked.reviewPoolDedupeSummary, {
    collapsedPoolCount: 1,
    droppedVariantCount: 1,
    beforeCount: 4,
    afterCount: 3,
  });
  assert.equal(rankedSession.calls.length, 3, '1 catalog call + 2 PDP calls only');

  const wafPdpCalls = [];
  const wafSession = makeV17CatalogSession({
    hits: [
      { sku: 'W1', name: 'WAF Top SSD', brand: 'A', price: 100, rating_count: 500, rating_value: 4.0 },
      { sku: 'W2', name: 'WAF Second SSD', brand: 'B', price: 100, rating_count: 400, rating_value: 4.0 },
    ],
    pdpHandler(sku) {
      wafPdpCalls.push(sku);
      throw new NoonToolError(ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED, 'blocked', 'verify manually', {
        status: 429,
      });
    },
  });
  await assert.rejects(
    () =>
      fetchCategory(wafSession, {
        site: 'uae-en',
        slugOrUrl: 'data-storage',
        enrichPdp: true,
        enrichPdpAfterRank: true,
        enrichPdpMissingOnly: false,
        rankBy: 'rating_count',
        top: 2,
      }),
    (err) => err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
  );
  assert.deepEqual(wafPdpCalls, ['W1'], 'WAF during after-rank enrichment must abort with 0 retries');
  assert.equal(wafSession.calls.length, 2, 'one catalog call + one PDP call only');
});

test('v1.7.1 collapseSharedReviewPools + collectCatalog dedupeReviewPools before rank/top and summary metadata', async () => {
  const poolItems = [
    { sku: 'A1', name: 'A1', brand: 'Acme', price: 300, rating_value: 4.5, rating_count: 100, is_sponsored: true, bsr_numeric: 1 },
    { sku: 'A2', name: 'A2', brand: 'Acme', price: 250, rating_value: 4.5, rating_count: 100, is_sponsored: false, bsr_numeric: 5 },
    { sku: 'A3', name: 'A3', brand: 'Acme', price: 220, rating_value: 4.5, rating_count: 100, is_sponsored: false, bsr_numeric: 5 },
    { sku: 'B1', name: 'B1', brand: 'Beta', price: 50, rating_value: 4.1, rating_count: 20, is_sponsored: false },
    { sku: 'B2', name: 'B2', brand: 'Beta', price: 80, rating_value: 4.1, rating_count: 20, is_sponsored: false, bsr_numeric: 9 },
    { sku: 'C1', name: 'C1', brand: 'Gamma', price: 70, rating_value: 4.0, rating_count: 10, is_sponsored: false, bsr_numeric: 3, page: 2, rank_on_page: 1 },
    { sku: 'C2', name: 'C2', brand: 'Gamma', price: 70, rating_value: 4.0, rating_count: 10, is_sponsored: false, bsr_numeric: 3, page: 1, rank_on_page: 2 },
    { sku: 'Solo', name: 'Solo', brand: 'SoloBrand', price: 10, rating_value: 4.9, rating_count: 500 },
  ];
  const collapsed = collapseSharedReviewPools(poolItems);
  assert.equal(collapsed.beforeCount, 8);
  assert.equal(collapsed.afterCount, 4);
  assert.equal(collapsed.collapsedPoolCount, 3);
  assert.equal(collapsed.droppedVariantCount, 4);
  assert.deepEqual(collapsed.items.map((item) => item.sku), ['A3', 'B2', 'C2', 'Solo']);
  assert.equal(collapsed.items[3], poolItems[7], 'non-shared-pool rows pass through unchanged');

  const a3 = collapsed.items[0];
  assert.deepEqual(a3.review_pool_skus, ['A1', 'A2', 'A3']);
  assert.equal(a3.review_pool_sku_count, 3);
  assert.equal(a3.review_pool_min_price, 220);
  assert.equal(a3.review_pool_max_price, 300);
  assert.equal(a3.suspected_shared_review_pool, true);
  assert.ok(typeof a3.review_pool_key === 'string' && a3.review_pool_key.length > 0);

  const b2 = collapsed.items[1];
  assert.equal(b2.sku, 'B2', 'non-sponsored with bsr_numeric beats cheaper member without bsr');
  assert.deepEqual(b2.review_pool_skus, ['B1', 'B2']);
  assert.equal(b2.review_pool_min_price, 50);
  assert.equal(b2.review_pool_max_price, 80);

  const c2 = collapsed.items[2];
  assert.equal(c2.sku, 'C2', 'earliest (page, rank_on_page) breaks price/bsr ties');
  assert.deepEqual(c2.review_pool_skus, ['C1', 'C2']);
  assert.equal(c2.review_pool_min_price, 70);
  assert.equal(c2.review_pool_max_price, 70);

  const dedupeHits = [
    { sku: 'D1', name: 'Pool Variant 1', brand: 'Acme', brand_code: 'acme', price: 300, rating_value: 4.5, rating_count: 100 },
    { sku: 'D2', name: 'Pool Variant 2', brand: 'Acme', brand_code: 'acme', price: 200, rating_value: 4.5, rating_count: 100 },
    { sku: 'D3', name: 'Other SSD', brand: 'Other', brand_code: 'other', price: 150, rating_value: 4.2, rating_count: 90 },
  ];
  const deduped = await fetchCategory(makeV17CatalogSession({ hits: dedupeHits }), {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    dedupeReviewPools: true,
    rankBy: 'rating_count',
    top: 2,
  });
  assert.equal(deduped.dedupeReviewPools, true);
  assert.equal(deduped.filters.dedupeReviewPools, true);
  assert.deepEqual(deduped.reviewPoolDedupeSummary, {
    collapsedPoolCount: 1,
    droppedVariantCount: 1,
    beforeCount: 3,
    afterCount: 2,
  });
  assert.deepEqual(deduped.items.map((item) => item.sku), ['D2', 'D3'], 'pool must collapse BEFORE rankBy/top');
  const rep = deduped.items[0];
  assert.deepEqual(rep.review_pool_skus, ['D1', 'D2']);
  assert.equal(rep.review_pool_sku_count, 2, 'collapsed pool metadata must survive later annotation');
  assert.equal(rep.review_pool_min_price, 200);
  assert.equal(rep.review_pool_max_price, 300);
  assert.equal(rep.suspected_shared_review_pool, true);
  assert.ok(typeof rep.review_pool_key === 'string' && rep.review_pool_key.length > 0);

  const disabled = await fetchCategory(makeV17CatalogSession({ hits: dedupeHits }), {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
  });
  assert.equal(disabled.dedupeReviewPools, false);
  assert.equal(disabled.reviewPoolDedupeSummary, null);
});

test('v1.7.1 applyCanonicalBrands official brandFacetMap casing priority without mutating raw brand', () => {
  const crucialItems = Array.from({ length: 10 }, (_, index) => ({
    sku: `CR${index}`,
    brand: 'crucial',
    brand_code: `c${index}`,
  }));
  applyCanonicalBrands(crucialItems, { brandFacetMap: { crucial: 'Crucial' } });
  for (const item of crucialItems) {
    assert.equal(item.brand, 'crucial', 'raw brand must remain untouched');
    assert.equal(item.brand_code.startsWith('c'), true);
    assert.equal(item.brand_source, 'brand');
    assert.equal(item.brand_canonical, 'Crucial', 'official facet display casing must win over 10 lowercase rows');
  }

  const mapItems = Array.from({ length: 10 }, (_, index) => ({
    sku: `CM${index}`,
    brand: 'crucial',
    brand_code: `cm${index}`,
  }));
  applyCanonicalBrands(mapItems, { brandFacetMap: new Map([['crucial', 'Crucial']]) });
  for (const item of mapItems) {
    assert.equal(item.brand, 'crucial');
    assert.equal(item.brand_source, 'brand');
    assert.equal(item.brand_canonical, 'Crucial');
  }

  const unmapped = [
    { sku: 'UM1', brand: 'mysterybrand', brand_code: 'um1' },
    { sku: 'UM2', brand: 'mysterybrand', brand_code: 'um2' },
  ];
  applyCanonicalBrands(unmapped, { brandFacetMap: { crucial: 'Crucial' } });
  assert.equal(unmapped[0].brand, 'mysterybrand');
  assert.equal(unmapped[0].brand_canonical, 'mysterybrand', 'brands absent from brandFacetMap must not be auto-capitalized');
  assert.equal(unmapped[0].brand_source, 'brand');

  const aliasItems = [{ sku: 'AL1', brand: 'crucial', brand_code: 'al1' }];
  applyCanonicalBrands(aliasItems, {
    brandFacetMap: { crucial: 'Crucial' },
    brandAliases: { crucial: 'AliasBrand' },
  });
  assert.equal(aliasItems[0].brand, 'crucial');
  assert.equal(aliasItems[0].brand_canonical, 'AliasBrand');
  assert.equal(aliasItems[0].brand_source, 'brand_alias');
});

test('v1.7.1 adSlotsPresent true when adCount > 0, false when 0 across collectCatalog and computeMarketSummary even with excludeAds', async () => {
  const adHits = [
    { sku: 'AD1', name: 'Sponsored SSD 1TB', brand: 'Acme', price: 100, is_ad: true },
    { sku: 'ORG1', name: 'Organic SSD 1TB', brand: 'Acme', price: 110 },
  ];
  const withAds = await fetchCategory(makeV17CatalogSession({ hits: adHits }), {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
  });
  assert.equal(withAds.adCount, 1);
  assert.equal(withAds.adSlotsPresent, true);

  const adsExcluded = await fetchCategory(makeV17CatalogSession({ hits: adHits }), {
    site: 'uae-en',
    slugOrUrl: 'data-storage',
    excludeAds: true,
    dedupe: true,
  });
  assert.equal(adsExcluded.adCount, 1);
  assert.equal(adsExcluded.adSlotsPresent, true, 'adSlotsPresent reflects pre-excludeAds fetched ads');
  assert.deepEqual(adsExcluded.items.map((item) => item.sku), ['ORG1']);

  const noAds = await fetchCategory(
    makeV17CatalogSession({
      hits: [{ sku: 'ORG2', name: 'Organic SSD 2TB', brand: 'Acme', price: 120 }],
    }),
    { site: 'uae-en', slugOrUrl: 'data-storage' },
  );
  assert.equal(noAds.adCount, 0);
  assert.equal(noAds.adSlotsPresent, false);

  const summaryWithAds = computeMarketSummary({
    site: 'uae-en',
    currency: 'AED',
    rawRowCount: 2,
    adCount: 1,
    items: [{ sku: 'ORG1', name: 'Organic SSD 1TB', brand: 'Acme', price: 110 }],
  });
  assert.equal(summaryWithAds.adSlotsPresent, true);
  const summaryNoAds = computeMarketSummary({
    site: 'uae-en',
    currency: 'AED',
    rawRowCount: 1,
    adCount: 0,
    items: [{ sku: 'ORG1', name: 'Organic SSD 1TB', brand: 'Acme', price: 110 }],
  });
  assert.equal(summaryNoAds.adSlotsPresent, false);
  const summaryDirectAds = computeMarketSummary({
    site: 'uae-en',
    currency: 'AED',
    items: [
      { sku: 'AD1', name: 'Ad SSD', brand: 'Acme', price: 100, is_sponsored: true },
      { sku: 'ORG1', name: 'Organic SSD', brand: 'Acme', price: 110 },
    ],
  });
  assert.equal(summaryDirectAds.adSlotsPresent, true);
  const summaryDirectClean = computeMarketSummary({
    site: 'uae-en',
    currency: 'AED',
    items: [{ sku: 'ORG1', name: 'Organic SSD', brand: 'Acme', price: 110 }],
  });
  assert.equal(summaryDirectClean.adSlotsPresent, false);
});

test('v1.7.1 CLI/MCP/docs/skill/plugin/INSTALL_PROMPT sync and zero console.log / hardcoded proxy port invariants', async () => {
  const readme = await fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const install = await fs.readFile(path.join(REPO_ROOT, 'INSTALL_PROMPT.md'), 'utf8');
  const skill = await fs.readFile(
    path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  const pluginSkill = await fs.readFile(
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'skills', 'noon-research', 'SKILL.md'),
    'utf8',
  );
  const rules = await fs.readFile(
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'rules', 'AGENTS.md'),
    'utf8',
  );
  const plugin = JSON.parse(
    await fs.readFile(path.join(REPO_ROOT, 'plugin', 'noon-research', 'plugin.json'), 'utf8'),
  );
  assert.equal(skill, pluginSkill, 'root and plugin SKILL.md must be byte-for-byte identical');
  assert.deepEqual(Object.keys(plugin).sort(), [
    'description',
    'displayName',
    'name',
    'suggestedPrompts',
    'version',
  ]);
  assert.equal(plugin.version, '1.7.1');

  const fenceRe = /````markdown\r?\n([\s\S]*?)\r?\n````/;
  assert.equal(
    readme.match(fenceRe)?.[1] || '',
    install.match(fenceRe)?.[1] || '',
    'README embedded INSTALL_PROMPT block must match INSTALL_PROMPT.md',
  );

  const requiredTokens = [
    '1.7.1',
    '--list-facets',
    'facetZeroHitHint',
    'availableFacets',
    'facets[].data[].code',
    'hdd_storage_capacity=1_0tb_2_0tb',
    'dataQualitySummary',
    '--enrich-pdp-after-rank',
    'enrichPdpAfterRank',
    'pdp_specifications',
    'category_code',
    'variant_groups',
    '--dedupe-review-pools',
    'dedupeReviewPools',
    'reviewPoolDedupeSummary',
    'estimated_sales',
    'brandFacetMap',
    'adSlotsPresent',
  ];
  for (const [name, doc] of Object.entries({ readme, install, skill, rules })) {
    for (const token of requiredTokens) {
      assert.ok(doc.includes(token), `${name} missing v1.7.1 token "${token}"`);
    }
  }
  assert.ok(install.includes('noon --version'));
  assert.ok(install.includes('1.7.1'));

  const cli = path.join(REPO_ROOT, 'bin', 'noon.mjs');
  const help = await runProcessWithFiles([cli, '--help']);
  assert.equal(help.code, 0, help.stderr);
  const helpEnvelope = JSON.parse(help.stdout);
  assert.equal(helpEnvelope.data.version, '1.7.1');
  for (const flag of [
    '--list-facets',
    '--dedupe-review-pools',
    '--enrich-pdp-after-rank',
    '--enrich-pdp',
    '--facet',
  ]) {
    assert.ok(helpEnvelope.data.usage.includes(flag), `CLI help missing ${flag}`);
  }
  const version = await runProcessWithFiles([cli, '--version']);
  assert.equal(version.code, 0, version.stderr);
  assert.equal(JSON.parse(version.stdout).data.version, '1.7.1');

  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'toolkit-v171-schema-test', version: '1.0.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ];
  const dir = await makeTempDir('v171-mcp-schema-');
  try {
    const result = await runProcessWithFiles([path.join(REPO_ROOT, 'bin', 'noon-mcp.mjs')], {
      stdinText: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`,
      timeoutMs: 20000,
      env: { NOON_HOME: dir },
    });
    assert.equal(result.code, 0, result.stderr);
    const messages = result.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line));
    assert.equal(messages.find((m) => m.id === 1).result.serverInfo.version, '1.7.1');
    const toolList = messages.find((m) => m.id === 2).result.tools;
    assert.equal(toolList.length, 19);
    const tools = new Map(toolList.map((tool) => [tool.name, tool]));
    for (const toolName of ['noon_category', 'noon_search', 'noon_market_summary', 'noon_new_winners']) {
      const props = tools.get(toolName).inputSchema.properties;
      assert.ok(props.listFacets, `${toolName} missing listFacets`);
      assert.ok(props.enrichPdpAfterRank, `${toolName} missing enrichPdpAfterRank`);
      assert.ok(props.dedupeReviewPools, `${toolName} missing dedupeReviewPools`);
      assert.match(
        props.listFacets.description,
        /availableFacets/,
        `${toolName} listFacets description must mention availableFacets`,
      );
    }
    assert.ok(tools.get('noon_snapshot_save').inputSchema.properties.listFacets);
    assert.ok(tools.get('noon_snapshot_save').inputSchema.properties.dedupeReviewPools);
    assert.ok(tools.get('noon_snapshot_save').inputSchema.properties.enrichPdpAfterRank);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }

  const coreDir = path.join(REPO_ROOT, 'src', 'core');
  const guardedFiles = [
    path.join(REPO_ROOT, 'src', 'cdp-client.mjs'),
    ...(await fs.readdir(coreDir))
      .filter((name) => name.endsWith('.mjs'))
      .map((name) => path.join(coreDir, name)),
    path.join(REPO_ROOT, 'bin', 'noon-mcp.mjs'),
    path.join(REPO_ROOT, 'bin', 'noon.mjs'),
  ];
  for (const file of guardedFiles) {
    const text = await fs.readFile(file, 'utf8');
    assert.ok(!/console\.log\s*\(/.test(text), `console.log found in ${path.relative(REPO_ROOT, file)}`);
  }

  const forbiddenPort = `${178}${97}`;
  const scanned = [
    ...guardedFiles,
    path.join(REPO_ROOT, 'README.md'),
    path.join(REPO_ROOT, 'INSTALL_PROMPT.md'),
    path.join(REPO_ROOT, '.agents', 'skills', 'noon-research', 'SKILL.md'),
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'rules', 'AGENTS.md'),
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'skills', 'noon-research', 'SKILL.md'),
    path.join(REPO_ROOT, 'plugin', 'noon-research', 'plugin.json'),
    path.join(REPO_ROOT, 'package.json'),
  ];
  for (const file of scanned) {
    const text = await fs.readFile(file, 'utf8');
    assert.ok(!text.includes(forbiddenPort), `hardcoded proxy port found in ${path.relative(REPO_ROOT, file)}`);
  }
});
