// Multi-site Noon CDP session: FIFO serialization, >=1500ms throttle, automatic
// per-site navigation/header caching, same-origin fetch, and page snapshot capture.
// All diagnostics go to stderr (or injected logger); NEVER console.log.

import { CdpClient } from '../cdp-client.mjs';
import { resolveOrLaunchCdp, DEFAULT_ISOLATED_PORT } from './browser-manager.mjs';
import { resolveSite } from './site-registry.mjs';
import { ERROR_CODES, NoonToolError } from './errors.mjs';
import { sanitizeJson, sanitizeHeaders, isSensitiveHeader } from '../sanitize.mjs';
import { detectBlockSignal, buildInPageFetchScript } from '../audit-noon.mjs';

const SITE_HEADER_WHITELIST = new Set([
  'x-ecom-zonecode',
  'x-rocket-zonecode',
  'x-rocket-enabled',
  'x-locale',
  'x-mp-country',
  'x-cms',
  'x-content',
  'x-platform',
]);

const BLOCKED_STATUSES = new Set([403, 407, 429, 503]);
const BODY_CANDIDATE_RE = /\/_vs\/|\/_svc\/|\/api\/|\/pdp\/|\/catalog\//i;
const CORE_BLOCK_CHECK_RE = /\/(?:mp-customer-catalog-api|mp-customer-discovery-api|mp-trust-api)\//i;
const STRICT_PAGE_BLOCK_RE =
  /verify you are a? ?human|access denied|attention required|px-captcha|cf-chl|are you a robot|enable javascript and cookies|request unsuccessful|security check/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const CDP_DISCONNECT_RE =
  /not connected|WebSocket closed|Target closed|Session closed|Inspector detached|ECONNRESET|socket hang up|CDP client closed/i;

export function isCdpDisconnectError(err) {
  const message = err?.message;
  return typeof message === 'string' && CDP_DISCONNECT_RE.test(message);
}

function isNoonUrl(url) {
  try {
    const parsed = new URL(url);
    return /(^|\.)noon\.com$/i.test(parsed.hostname) && /^https?:$/.test(parsed.protocol);
  } catch {
    return false;
  }
}

function safeReplayHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  const sanitized = sanitizeHeaders(headers);
  for (const [name, value] of Object.entries(sanitized)) {
    if (isSensitiveHeader(name) || value === '[REDACTED]' || value === '') continue;
    const lower = name.toLowerCase();
    if (lower === 'cookie' || lower === 'authorization' || lower === 'origin' || lower === 'referer') continue;
    if (lower.startsWith('sec-') || lower.startsWith(':')) continue;
    out[lower] = value;
  }
  return out;
}

const PAGE_SNAPSHOT_EXPRESSION = `(() => {
  const out = {
    url: location.href,
    title: document.title || null,
    ldJson: [],
    otherOffersCount: null,
    otherOffersText: null,
    bodySnippet: '',
    coarseCity: null,
    loggedInGuess: null,
    bestPriceDom: null,
    allCouponCodes: [],
    reviewLoaderData: null
  };
  try {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const s of scripts) {
      if (!s.textContent) continue;
      try { out.ldJson.push(JSON.parse(s.textContent)); } catch (e) {}
      if (out.ldJson.length >= 20) break;
    }
  } catch (e) {}
  try {
    const text = document.body ? (document.body.innerText || '') : '';
    out.bodySnippet = text.slice(0, 12000);
    const offerMatch = text.match(/(\\d+)\\s+(?:other\\s+)?(?:offers?|sellers?)/i);
    if (offerMatch) {
      out.otherOffersCount = Number.parseInt(offerMatch[1], 10);
      out.otherOffersText = offerMatch[0];
    } else {
      const el = document.querySelector('[data-qa*="offer"], [data-qa*="seller"], [class*="offer"], [class*="seller"]');
      if (el) {
        const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        out.otherOffersText = t.slice(0, 200) || null;
        const m = t.match(/(\\d+)/);
        if (m) out.otherOffersCount = Number.parseInt(m[1], 10);
      }
    }
  } catch (e) {}
  try {
    const cities = ['Abu Dhabi','Dubai','Sharjah','Ajman','Ras Al Khaimah','Fujairah','Umm Al Quwain','Riyadh','Jeddah','Dammam','Mecca','Medina','Cairo','Alexandria','Giza'];
    const headerText = Array.from(document.querySelectorAll('header, [role="banner"]')).map((el) => el.innerText || '').join(' ').slice(0, 4000);
    for (const city of cities) {
      if (new RegExp('\\\\b' + city.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '\\\\b').test(headerText + ' ' + document.body.innerText.slice(0, 6000))) {
        out.coarseCity = city;
        break;
      }
    }
    const hasSignIn = /\\b(sign\\s*in|login|log\\s*in)\\b/i.test(headerText);
    const hasSignOut = /\\b(sign\\s*out|logout|my\\s*account|my\\s*orders)\\b/i.test(headerText);
    if (hasSignOut) out.loggedInGuess = true;
    else if (hasSignIn) out.loggedInGuess = false;
  } catch (e) {}
  try {
    const codeTexts = [];
    const codeEls = document.querySelectorAll('[class*="codeText"]');
    for (const el of codeEls) {
      const raw = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!raw) continue;
      const m = raw.match(/\\bCODE\\s*:\\s*([A-Z0-9_-]+)/i);
      const candidate = m ? m[1] : raw.replace(/^CODE\\s*:\\s*/i, '').trim();
      if (candidate && !codeTexts.includes(candidate)) codeTexts.push(candidate);
    }
    out.allCouponCodes = codeTexts;
    const bestEl = document.querySelector('[data-qa="pdp-best-price-v2"]');
    if (bestEl) {
      const rawText = (bestEl.innerText || bestEl.textContent || '').replace(/\\s+/g, ' ').trim();
      const toNum = (s) => {
        if (s === null || s === undefined) return null;
        const m = String(s).match(/([\\d,]+(?:\\.\\d+)?)/);
        if (!m) return null;
        const n = Number(m[1].replace(/,/g, ''));
        return Number.isFinite(n) ? n : null;
      };
      let price = null;
      const amountEl = bestEl.querySelector('[class*="amount"]');
      if (amountEl) price = toNum(amountEl.innerText || amountEl.textContent || '');
      if (price === null) {
        const priceEl = bestEl.querySelector('[class*="price"], [data-qa*="price"]');
        if (priceEl) price = toNum(priceEl.innerText || priceEl.textContent || '');
      }
      if (price === null) {
        const m = rawText.match(/(?:[A-Z]{3}\\s*)([\\d,]+(?:\\.\\d+)?)/);
        if (m) price = toNum(m[1]);
      }
      if (price === null) {
        const m = rawText.match(/([\\d,]+(?:\\.\\d+)?)(?!\\s*%)/);
        if (m) price = toNum(m[1]);
      }
      let save = null;
      const saveMatch = rawText.match(/Save\\s+(?:[A-Z]{3}\\s*)?([\\d,]+(?:\\.\\d+)?)/i);
      if (saveMatch) {
        const n = Number(saveMatch[1].replace(/,/g, ''));
        if (Number.isFinite(n)) save = n;
      }
      let couponCode = null;
      const codeEl = bestEl.querySelector('[class*="codeText"]');
      if (codeEl) {
        const t = (codeEl.innerText || codeEl.textContent || '').replace(/\\s+/g, ' ').trim();
        const m = t.match(/\\bCODE\\s*:\\s*([A-Z0-9_-]+)/i) || t.match(/^([A-Z0-9_-]+)$/);
        if (m) couponCode = m[1];
        else if (t) couponCode = t.replace(/^CODE\\s*:\\s*/i, '').trim() || null;
      }
      if (!couponCode) {
        const m = rawText.match(/\\bCODE\\s*:\\s*([A-Z0-9_-]+)/i);
        if (m) couponCode = m[1];
      }
      out.bestPriceDom = {
        text: rawText.slice(0, 1000) || null,
        price,
        save,
        couponCode,
        note: rawText.slice(0, 300) || null,
        allCouponCodes: codeTexts.slice()
      };
    }
  } catch (e) {}
  try {
    const router = window.__TSR_ROUTER__;
    const matches = router && router.state && Array.isArray(router.state.matches) ? router.state.matches : null;
    if (matches) {
      for (let i = matches.length - 1; i >= 0; i--) {
        const match = matches[i];
        const ld = match && match.loaderData;
        if (ld && typeof ld === 'object' && (ld.reviewList || ld.productReviews)) {
          out.reviewLoaderData = {
            sku: ld.sku !== undefined && ld.sku !== null ? ld.sku : null,
            slug: ld.slug !== undefined && ld.slug !== null ? ld.slug : null,
            offerCode: ld.offerCode !== undefined && ld.offerCode !== null ? ld.offerCode : null,
            reviewList: ld.reviewList !== undefined && ld.reviewList !== null ? ld.reviewList : null,
            productReviews: ld.productReviews !== undefined && ld.productReviews !== null ? ld.productReviews : null
          };
          break;
        }
      }
    }
  } catch (e) {}
  return out;
})()`;

export class NoonSession {
  constructor({ cdpOptions = {}, minIntervalMs, persistentTab = false, clientFactory, logger } = {}) {
    this.cdpOptions = cdpOptions || {};
    const rawInterval = Number(minIntervalMs ?? process.env.NOON_MIN_INTERVAL_MS ?? 1800);
    const interval = Number.isFinite(rawInterval) ? rawInterval : 1800;
    this.minIntervalMs = Math.max(1500, interval);
    this.persistentTab = Boolean(persistentTab);
    this.clientFactory = typeof clientFactory === 'function' ? clientFactory : null;
    this.logger = typeof logger === 'function' ? logger : (...args) => console.error(...args);
    this.client = null;
    this.targetId = null;
    this.sessionId = null;
    this.connected = false;
    this.currentSite = null;
    this.siteContexts = new Map();
    this.lastRequestAt = 0;
    this.lockTail = Promise.resolve();
    this.persistentListeners = [];
    this.pendingHeaderCapture = null;
    this.pageCapture = null;
    this.closed = false;
  }

  #runExclusive(fn) {
    const previous = this.lockTail;
    let release;
    this.lockTail = new Promise((resolve) => {
      release = resolve;
    });
    return (async () => {
      await previous;
      try {
        return await fn();
      } finally {
        release();
      }
    })();
  }

  async connect() {
    if (this.isHealthy()) return;
    if (this.client || this.closed) {
      await this.#resetStaleConnection();
    }
    let resolved;
    try {
      resolved = await resolveOrLaunchCdp(this.cdpOptions);
    } catch (err) {
      throw err;
    }
    let client;
    if (this.clientFactory) {
      client = await this.clientFactory({
        ...this.cdpOptions,
        wsUrl: resolved.wsUrl,
        port: resolved.port,
        source: resolved.source,
      });
    } else {
      client = new CdpClient();
    }
    if (!client) {
      throw new NoonToolError(ERROR_CODES.CHROME_NOT_READY, 'CDP client factory returned no client.');
    }
    if (typeof client.connect === 'function' && !client.connected) {
      await client.connect(resolved.wsUrl, {
        handshakeTimeoutMs: this.cdpOptions.handshakeTimeoutMs ?? 15000,
        logger: this.logger,
      });
    }
    this.client = client;
    this.resolvedCdp = resolved;

    const tab = await client.openWorkingTab('about:blank');
    this.targetId = tab.targetId;
    this.sessionId = tab.sessionId;

    const onRequest = (params, sid) => {
      if (sid && this.sessionId && sid !== this.sessionId) return;
      const url = params?.request?.url || '';
      if (this.pendingHeaderCapture && isNoonUrl(url) && /\/_vs\//i.test(url)) {
        const headers = params.request.headers || {};
        for (const [name, value] of Object.entries(headers)) {
          const lower = name.toLowerCase();
          if (!SITE_HEADER_WHITELIST.has(lower)) continue;
          if (isSensitiveHeader(name)) continue;
          if (value !== undefined && value !== null && value !== '') {
            this.pendingHeaderCapture.headers[lower] = String(value);
          }
        }
      }
      if (this.pageCapture) {
        this.pageCapture.requests.set(params.requestId, {
          url,
          method: params.request?.method || 'GET',
          headers: params.request?.headers || {},
        });
      }
    };

    const onResponse = (params, sid) => {
      if (sid && this.sessionId && sid !== this.sessionId) return;
      if (!this.pageCapture) return;
      const response = params.response || {};
      const url = response.url || this.pageCapture.requests.get(params.requestId)?.url || '';
      const entry = {
        requestId: params.requestId,
        url,
        status: Number(response.status || 0),
        mimeType: response.mimeType || '',
      };
      this.pageCapture.responses.set(params.requestId, entry);
      const isMainDoc = params.type === 'Document';
      if (isNoonUrl(url) && BLOCKED_STATUSES.has(entry.status) && (isMainDoc || CORE_BLOCK_CHECK_RE.test(url))) {
        this.pageCapture.blocked = this.pageCapture.blocked || {
          status: entry.status,
          url,
          reason: `http_${entry.status}`,
        };
      }
      if (BODY_CANDIDATE_RE.test(url) && sameOriginNoon(url)) {
        this.pageCapture.candidates.add(params.requestId);
      }
    };

    const onFinished = (params, sid) => {
      if (sid && this.sessionId && sid !== this.sessionId) return;
      if (!this.pageCapture) return;
      const requestId = params.requestId;
      if (!this.pageCapture.candidates.has(requestId)) return;
      const meta = this.pageCapture.responses.get(requestId);
      if (!meta) return;
      if (this.pageCapture.bodyRequested.has(requestId)) return;
      this.pageCapture.bodyRequested.add(requestId);
      const clientRef = this.client;
      const promise = (async () => {
        try {
          const result = await clientRef.send('Network.getResponseBody', { requestId }, this.sessionId);
          const text = result.base64Encoded
            ? Buffer.from(result.body || '', 'base64').toString('utf8')
            : result.body || '';
          let parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
          if (parsed !== null) {
            this.pageCapture.bodies.push({
              url: meta.url,
              status: meta.status,
              data: sanitizeJson(parsed),
            });
          }
        } catch {
          // Best-effort passive capture: a body may be evicted by Chrome.
        }
      })();
      this.pageCapture.pendingBodies.add(promise);
      promise.finally(() => this.pageCapture?.pendingBodies.delete(promise));
    };

    this.persistentListeners = [
      client.on('Network.requestWillBeSent', onRequest),
      client.on('Network.responseReceived', onResponse),
      client.on('Network.loadingFinished', onFinished),
    ];
    if (typeof client.onClose === 'function') {
      this.persistentListeners.push(
        client.onClose(() => {
          this.#markDisconnected();
        }),
      );
    }
    await client.send(
      'Network.enable',
      { maxTotalBufferSize: 52428800, maxResourceBufferSize: 10485760 },
      this.sessionId,
    );
    await client.send('Page.enable', {}, this.sessionId);
    await client.send('Runtime.enable', {}, this.sessionId);
    this.connected = true;
  }

  isHealthy() {
    if (!this.connected || this.closed || !this.client) return false;
    if (typeof this.client.isConnected === 'function') {
      return Boolean(this.client.isConnected());
    }
    return this.client.connected !== false && this.client.closed !== true;
  }

  #markDisconnected() {
    this.connected = false;
    this.client = null;
    this.targetId = null;
    this.sessionId = null;
    this.currentSite = null;
    this.siteContexts.clear();
  }

  async #resetStaleConnection() {
    const listeners = this.persistentListeners;
    this.persistentListeners = [];
    for (const off of listeners) {
      try {
        if (typeof off === 'function') off();
      } catch {
        // ignore stale listener cleanup errors
      }
    }
    const client = this.client;
    if (client && typeof client.close === 'function') {
      try {
        await client.close();
      } catch {
        // ignore best-effort close errors
      }
    }
    this.client = null;
    this.targetId = null;
    this.sessionId = null;
    this.connected = false;
    this.currentSite = null;
    this.siteContexts.clear();
    this.pendingHeaderCapture = null;
    this.pageCapture = null;
    this.closed = false;
  }

  async #withReconnectLocked(operationName, fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED) {
        throw err;
      }
      const isDisconnect =
        isCdpDisconnectError(err) ||
        (err instanceof NoonToolError &&
          err.code === ERROR_CODES.SITE_SWITCH_FAILED &&
          isCdpDisconnectError(err));
      if (!isDisconnect) throw err;
      const previousWsUrl = this.resolvedCdp?.wsUrl || null;
      this.logger('[noon-session] CDP disconnected, reconnecting once...');
      try {
        await this.#resetStaleConnection();
        await this.connect();
      } catch (reconnectErr) {
        if (
          reconnectErr instanceof NoonToolError &&
          reconnectErr.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED
        ) {
          throw reconnectErr;
        }
        throw new NoonToolError(
          ERROR_CODES.CHROME_NOT_READY,
          `Chrome CDP connection was lost during ${operationName}: ${reconnectErr?.message || reconnectErr}`,
          'Run "noon browser start" (or call noon_browser_start) to ensure the isolated Chrome on port 9333 is running, then retry.',
          { operation: operationName, previousWsUrl },
        );
      }
      try {
        return await fn();
      } catch (retryErr) {
        if (
          retryErr instanceof NoonToolError &&
          retryErr.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED
        ) {
          throw retryErr;
        }
        const retryDisconnect =
          isCdpDisconnectError(retryErr) ||
          (retryErr instanceof NoonToolError &&
            retryErr.code === ERROR_CODES.SITE_SWITCH_FAILED &&
            isCdpDisconnectError(retryErr));
        if (retryDisconnect) {
          throw new NoonToolError(
            ERROR_CODES.CHROME_NOT_READY,
            `Chrome CDP connection was lost during ${operationName}: ${retryErr.message}`,
            'Run "noon browser start" (or call noon_browser_start) to ensure the isolated Chrome on port 9333 is running, then retry.',
            { operation: operationName, previousWsUrl },
          );
        }
        throw retryErr;
      }
    }
  }

  async #ensureConnected() {
    if (!this.isHealthy()) {
      await this.#resetStaleConnection();
      await this.connect();
    }
  }

  async #evaluate(expression, { awaitPromise = false } = {}) {
    if (!this.client) {
      throw new Error('CDP client not connected');
    }
    const result = await this.client.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue: true,
        userGesture: false,
      },
      this.sessionId,
    );
    if (result?.exceptionDetails) {
      const description =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        'Runtime.evaluate exception';
      throw new Error(description);
    }
    return result?.result ? result.result.value : undefined;
  }

  async #navigateLocked(url, { loadTimeoutMs = this.cdpOptions.navigationTimeoutMs ?? 9000, settleMs = this.cdpOptions.navigationSettleMs ?? 600 } = {}) {
    await this.#ensureConnected();
    let loadResolve;
    const loadPromise = new Promise((resolve) => {
      loadResolve = resolve;
    });
    const off = this.client.on('Page.loadEventFired', (_params, sid) => {
      if (sid && this.sessionId && sid !== this.sessionId) return;
      loadResolve();
    });
    let timer;
    try {
      await this.client.send('Page.navigate', { url }, this.sessionId);
      await Promise.race([
        loadPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, loadTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      off();
    }
    if (settleMs > 0) await sleep(settleMs);
  }

  async #ensureSiteContextLocked(siteKey) {
    const site = resolveSite(siteKey);
    const existing = this.siteContexts.get(site.site);
    if (this.currentSite === site.site && existing) {
      return existing;
    }
    await this.#ensureConnected();
    const capture = { headers: {} };
    this.pendingHeaderCapture = capture;
    const url = `https://www.noon.com/${site.urlPrefix}/`;
    try {
      await this.#navigateLocked(url);
    } catch (err) {
      throw new NoonToolError(
        ERROR_CODES.SITE_SWITCH_FAILED,
        `Failed to switch working tab to ${url}: ${err.message}`,
        'Run "noon browser start" and check the isolated Chrome window can reach noon.com.',
        { site: site.site, url },
      );
    } finally {
      if (this.pendingHeaderCapture === capture) this.pendingHeaderCapture = null;
    }

    const cachedHeaders = {};
    for (const [name, value] of Object.entries(capture.headers)) {
      if (SITE_HEADER_WHITELIST.has(name.toLowerCase()) && !isSensitiveHeader(name)) {
        cachedHeaders[name.toLowerCase()] = value;
      }
    }
    if (!cachedHeaders['x-locale']) cachedHeaders['x-locale'] = site.locale;
    if (!cachedHeaders['x-mp-country']) cachedHeaders['x-mp-country'] = site.country;
    if (!cachedHeaders['x-platform']) cachedHeaders['x-platform'] = 'web';

    let domInfo = null;
    try {
      const value = await this.#evaluate(
        `(() => {
          const lang = document.documentElement ? document.documentElement.lang : null;
          const headerText = Array.from(document.querySelectorAll('header, [role="banner"]')).map((el) => el.innerText || '').join(' ').slice(0, 4000);
          const hasSignIn = /\\b(sign\\s*in|login|log\\s*in)\\b/i.test(headerText);
          const hasSignOut = /\\b(sign\\s*out|logout|my\\s*account|my\\s*orders)\\b/i.test(headerText);
          const text = document.body ? document.body.innerText.slice(0, 6000) : '';
          const cities = ['Abu Dhabi','Dubai','Sharjah','Ajman','Ras Al Khaimah','Fujairah','Umm Al Quwain','Riyadh','Jeddah','Dammam','Mecca','Medina','Cairo','Alexandria','Giza'];
          let coarseCity = null;
          for (const c of cities) { if (text.includes(c)) { coarseCity = c; break; } }
          return { lang, hasSignIn, hasSignOut, coarseCity };
        })()`,
      );
      if (value && typeof value === 'object') domInfo = value;
    } catch {
      domInfo = null;
    }

    const context = {
      site: site.site,
      currency: site.currency,
      locale: site.locale,
      country: site.country,
      cachedHeaders,
      coarseCity: domInfo?.coarseCity || site.defaultCity,
      loggedInGuess: domInfo ? (domInfo.hasSignOut ? true : domInfo.hasSignIn ? false : null) : null,
    };
    this.siteContexts.set(site.site, context);
    this.currentSite = site.site;
    return context;
  }

  async ensureSiteContext(siteKey) {
    return this.#runExclusive(() =>
      this.#withReconnectLocked('ensureSiteContext', () =>
        this.#ensureSiteContextLocked(siteKey),
      ),
    );
  }

  async #throttleLocked() {
    const now = Date.now();
    const waitMs = Math.max(0, this.minIntervalMs - (now - this.lastRequestAt));
    if (waitMs > 0) await sleep(waitMs);
    this.lastRequestAt = Date.now();
  }

  async fetchApiJson({ site, url, method = 'GET', headers = {}, body = null }) {
    return this.#runExclusive(() =>
      this.#withReconnectLocked('fetchApiJson', async () => {
      const siteConfig = resolveSite(site);
      if (!isNoonUrl(url)) {
        throw new NoonToolError(
          ERROR_CODES.INVALID_ARGS,
          `Refusing to fetch non-Noon URL: ${url}`,
          'Only same-origin https://www.noon.com endpoints are supported.',
        );
      }
      const context = await this.#ensureSiteContextLocked(siteConfig.site);
      await this.#throttleLocked();

      const mergedHeaders = {
        ...context.cachedHeaders,
        ...safeReplayHeaders(headers),
      };
      const upperMethod = String(method || 'GET').toUpperCase();
      const hasBody = body !== null && body !== undefined && body !== '';
      if (hasBody && !Object.keys(mergedHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        mergedHeaders['content-type'] = 'application/json';
      }
      const script = buildInPageFetchScript({
        url,
        method: upperMethod,
        headers: mergedHeaders,
        body: hasBody ? (typeof body === 'string' ? body : JSON.stringify(body)) : null,
      });
      const evaluateFetchOnce = async () => {
        try {
          return await this.#evaluate(script, { awaitPromise: true });
        } catch (err) {
          // First cold load on a fresh Chrome profile can trigger one client-side Noon locale redirect
          // right after Page.loadEventFired, destroying the execution context once (not a WAF block).
          if (/Inspected target navigated|Execution context was destroyed/i.test(err?.message || '')) {
            await sleep(1500);
            try {
              return await this.#evaluate(script, { awaitPromise: true });
            } catch (retryErr) {
              throw new NoonToolError(
                ERROR_CODES.NETWORK_ERROR,
                `In-page fetch interrupted by navigation for ${url}: ${retryErr.message}`,
                'Wait a moment for the isolated Chrome page to finish loading and retry once.',
                { url, transient: true },
              );
            }
          }
          throw new NoonToolError(
            ERROR_CODES.UPSTREAM_HTTP_ERROR,
            `In-page fetch failed for ${url}: ${err.message}`,
            null,
            { url },
          );
        }
      };

      const isTransientNetworkError = (res) => {
        if (!res || typeof res !== 'object') return false;
        const st = Number(res.status || 0);
        const errMsg = typeof res.error === 'string' ? res.error : '';
        return st === 0 && Boolean(errMsg);
      };

      let value = await evaluateFetchOnce();
      if (isTransientNetworkError(value)) {
        // Cold-start first fetch on a fresh Chrome profile can hit a transient status=0
        // TypeError: Failed to fetch before the page/network stack settles. Allow at most
        // ONE bounded retry strictly for status===0 network errors (NEVER for HTTP 403/429/CAPTCHA).
        await sleep(1500);
        value = await evaluateFetchOnce();
      }
      if (!value || typeof value !== 'object') {
        throw new NoonToolError(ERROR_CODES.UPSTREAM_HTTP_ERROR, `In-page fetch returned no result for ${url}.`);
      }
      const status = Number(value.status || 0);
      const contentType = String(value.contentType || '');
      const text = typeof value.text === 'string' ? value.text : '';
      if (isTransientNetworkError(value)) {
        throw new NoonToolError(
          ERROR_CODES.NETWORK_ERROR,
          `In-page network request did not complete for ${url} (status 0: ${value.error}).`,
          'This is a network-layer error (not a WAF/CAPTCHA block). Verify the isolated Chrome window can load noon.com and retry.',
          { url, status: 0, reason: `network_error: ${String(value.error).slice(0, 200)}`, transient: true },
        );
      }
      const blockCheck = detectBlockSignal({
        status,
        contentType,
        bodySnippet: text.slice(0, 4000),
        error: null,
      });
      if (blockCheck.blocked) {
        throw new NoonToolError(
          ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
          `Noon returned a WAF/CAPTCHA/block signal for ${url} (${blockCheck.reason}). Stopping immediately.`,
          'Open the isolated Chrome window (noon browser start), complete any human verification manually, then retry later. Do not retry in a loop or attempt to bypass.',
          { url, status, reason: blockCheck.reason },
        );
      }
      if (status < 200 || status >= 300) {
        throw new NoonToolError(
          ERROR_CODES.UPSTREAM_HTTP_ERROR,
          `Noon API responded HTTP ${status} for ${url}.`,
          null,
          { url, status, contentType, snippet: text.slice(0, 300) },
        );
      }
      let parsed;
      if (!text.trim()) {
        parsed = null;
      } else {
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new NoonToolError(
            ERROR_CODES.UPSTREAM_HTTP_ERROR,
            `Noon API did not return valid JSON for ${url}.`,
            null,
            { url, status, contentType, snippet: text.slice(0, 300) },
          );
        }
      }
      return {
        status,
        contentType,
        elapsedMs: Number(value.elapsedMs || 0),
        data: parsed === null ? null : sanitizeJson(parsed),
        siteContext: {
          site: context.site,
          currency: context.currency,
          locale: context.locale,
          country: context.country,
          coarseCity: context.coarseCity,
          loggedInGuess: context.loggedInGuess,
          cachedHeaders: { ...context.cachedHeaders },
        },
      };
      }),
    );
  }

  async loadPageSnapshot({ site, url, waitMs = 2200 } = {}) {
    return this.#runExclusive(() =>
      this.#withReconnectLocked('loadPageSnapshot', async () => {
      const siteConfig = resolveSite(site);
      if (!isNoonUrl(url)) {
        throw new NoonToolError(ERROR_CODES.INVALID_ARGS, `Refusing to load non-Noon URL: ${url}`);
      }
      await this.#ensureSiteContextLocked(siteConfig.site);
      await this.#throttleLocked();
      const capture = {
        requests: new Map(),
        responses: new Map(),
        candidates: new Set(),
        bodyRequested: new Set(),
        bodies: [],
        pendingBodies: new Set(),
        blocked: null,
      };
      this.pageCapture = capture;

      const offFailed = this.client.on('Network.loadingFailed', () => {});
      try {
        let loadResolve;
        const loadPromise = new Promise((resolve) => {
          loadResolve = resolve;
        });
        const offLoad = this.client.on('Page.loadEventFired', (_params, sid) => {
          if (sid && this.sessionId && sid !== this.sessionId) return;
          loadResolve();
        });
        let timer;
        try {
          await this.client.send('Page.navigate', { url }, this.sessionId);
          await Promise.race([
            loadPromise,
            new Promise((resolve) => {
              timer = setTimeout(resolve, this.cdpOptions.navigationTimeoutMs ?? 12000);
              timer.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(timer);
          offLoad();
        }
        if (waitMs > 0) await sleep(waitMs);
        for (let i = 0; i < 3 && capture.pendingBodies.size > 0; i += 1) {
          await Promise.allSettled(Array.from(capture.pendingBodies));
        }
        if (capture.blocked) {
          throw new NoonToolError(
            ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
            `Noon blocked page load for ${url} (${capture.blocked.reason}). Stopping immediately.`,
            'Open the isolated Chrome window (noon browser start) and complete any human verification manually. Do not retry in a loop or bypass.',
            capture.blocked,
          );
        }

        let pageInfo = null;
        try {
          pageInfo = await this.#evaluate(PAGE_SNAPSHOT_EXPRESSION);
        } catch {
          pageInfo = null;
        }
        const snapshot = pageInfo && typeof pageInfo === 'object' ? pageInfo : {};
        const bodySnippet = String(snapshot.bodySnippet || '');
        const ldJsonList = Array.isArray(snapshot.ldJson) ? snapshot.ldJson : [];
        const hasValidNoonStructure =
          ldJsonList.length > 0 ||
          bodySnippet.length > 3000 ||
          Boolean(snapshot.reviewLoaderData?.reviewList || snapshot.reviewLoaderData?.productReviews);
        const strictMatch = bodySnippet.slice(0, 4000).match(STRICT_PAGE_BLOCK_RE);
        if (!hasValidNoonStructure && strictMatch) {
          throw new NoonToolError(
            ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
            `Noon returned a CAPTCHA/WAF challenge page for ${url} (challenge:${strictMatch[0].toLowerCase()}). Stopping immediately.`,
            'Open the isolated Chrome window (noon browser start) and complete any human verification manually.',
            { url, reason: `challenge:${strictMatch[0].toLowerCase()}` },
          );
        }
        return {
          url: snapshot.url || url,
          title: snapshot.title || null,
          ldJson: sanitizeJson(Array.isArray(snapshot.ldJson) ? snapshot.ldJson : []),
          otherOffersCount:
            snapshot.otherOffersCount !== null && snapshot.otherOffersCount !== undefined
              ? Number(snapshot.otherOffersCount)
              : null,
          otherOffersText: snapshot.otherOffersText || null,
          coarseCity: snapshot.coarseCity || null,
          loggedInGuess:
            snapshot.loggedInGuess === true ? true : snapshot.loggedInGuess === false ? false : null,
          bestPriceDom:
            snapshot.bestPriceDom && typeof snapshot.bestPriceDom === 'object'
              ? sanitizeJson(snapshot.bestPriceDom)
              : null,
          allCouponCodes: Array.isArray(snapshot.allCouponCodes)
            ? sanitizeJson(snapshot.allCouponCodes)
            : [],
          reviewLoaderData:
            snapshot.reviewLoaderData && typeof snapshot.reviewLoaderData === 'object'
              ? sanitizeJson(snapshot.reviewLoaderData)
              : null,
          capturedNetworkJson: sanitizeJson(capture.bodies),
        };
      } finally {
        offFailed();
        if (this.pageCapture === capture) this.pageCapture = null;
      }
      }),
    );
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      for (const off of this.persistentListeners) {
        try {
          if (typeof off === 'function') off();
        } catch {
          // ignore
        }
      }
      this.persistentListeners = [];
      if (this.client && this.targetId) {
        try {
          if (typeof this.client.closeWorkingTab === 'function') {
            await this.client.closeWorkingTab(this.targetId);
          } else if (typeof this.client.send === 'function') {
            await this.client.send('Target.closeTarget', { targetId: this.targetId });
          }
        } catch {
          // working tab may already be gone
        }
      }
      if (this.client && typeof this.client.close === 'function') {
        try {
          await this.client.close();
        } catch {
          // ignore
        }
      }
    } finally {
      this.client = null;
      this.targetId = null;
      this.sessionId = null;
      this.connected = false;
      this.currentSite = null;
      this.siteContexts.clear();
    }
  }
}

function sameOriginNoon(url) {
  try {
    const parsed = new URL(url);
    return /(^|\.)noon\.com$/i.test(parsed.hostname) && /^https?:$/.test(parsed.protocol);
  } catch {
    return false;
  }
}

export { DEFAULT_ISOLATED_PORT };
