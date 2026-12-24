// Layer 1 (passive 3-channel capture) + Layer 2 (throttled in-browser same-origin fetch) auditor.
// Never touches existing user tabs; opens exactly one temporary working tab and closes it in finally.

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveCdpWsUrl, CdpClient } from './cdp-client.mjs';
import { sanitizeHeaders, sanitizeJson, isSensitiveHeader, scanSchema } from './sanitize.mjs';

export const TARGET_URL =
  'https://www.noon.com/uae-en/electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage/';
export const SEARCH_URL = 'https://www.noon.com/uae-en/search/?q=ssd';
export const LAYER2_MIN_INTERVAL_MS = 2000;

const ANALYTICS_RE =
  /google-analytics|googletagmanager|doubleclick|facebook\.net|facebook\.com\/tr|analytics|sentry\.|hotjar|clarity\.ms|newrelic|datadoghq|amplitude|segment\.io|bat\.bing|collect\?|beacon/i;

const STATIC_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|css|js|mjs|map|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf)(?:$|\?)/i;

const STATIC_MIME_RE = /^(?:image\/|text\/css|font\/|video\/|audio\/)/i;

const CAPTURE_URL_RE = /\/_svc\/|\/_next\/data\/|\/api\/|\/review|\/offer|\/catalog|\/search/i;

const FORBIDDEN_REPLAY_HEADERS = new Set([
  'cookie',
  'set-cookie',
  'host',
  'content-length',
  'connection',
  'accept-encoding',
  'user-agent',
  'origin',
  'referer',
  'te',
  'upgrade',
  'priority',
  'pragma',
]);

const BLOCKED_STATUSES = new Set([401, 403, 407, 429, 503]);

const CHALLENGE_RE =
  /captcha|cf-chl|challenge|verify you are human|verify you are a human|access denied|attention required|cloudflare|akamai|are you a robot|px-captcha|datadome|perimeterx|incapsula|request unsuccessful|bot manager|enable javascript and cookies|reference\s*#|sec-if-cpt/i;

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const MAX_BODY_CHARS = 5_000_000;

// Low-value shell/telemetry endpoints that should never be preferred for samples or Layer 2 probes.
const JUNK_ENDPOINT_RE =
  /mp-noon-api-cart|mp-identity-api|identity-api-configs|\/configs(?:\/|$|\?)|\/whoami\/|chat-whitelist|desktop-navigation|\/suggestions/i;

function endpointRelevanceScore(ep) {
  const url = String(ep?.url || '');
  let score = 0;
  if (/mp-customer-catalog-api|\/catalog\/api\/|_svc\/catalog/i.test(url)) score += 60;
  if (/\/api\/v3\/u\//i.test(url)) score += 25;
  if (/\/u\/[^/]+\/p\//i.test(url) || /\/u\/[^/?]+\/p\/?$/i.test(url)) score += 35;
  if (/product-reviews\/sku\/list/i.test(url)) score += 70;
  if (/product-ratings|product-reviews|review/i.test(url)) score += 35;
  if (/\/api\/pdp\/carousels|\/offer/i.test(url)) score += 40;
  if (/\/search/i.test(url)) score += 30;
  if (/\/category|\/catalog|\/c\//i.test(url)) score += 25;
  if (/\/_serverFn\//i.test(url)) score += 5;
  if (JUNK_ENDPOINT_RE.test(url)) score -= 200;
  if (ep?.parsedJsonOk === false) score -= 10;
  return score;
}

export function shouldCaptureResponse(url, mimeType) {
  if (typeof url !== 'string' || !url) return false;
  if (ANALYTICS_RE.test(url)) return false;
  if (STATIC_EXT_RE.test(url)) return false;
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (STATIC_MIME_RE.test(mime)) return false;
  if (
    mime === 'application/json' ||
    mime === 'application/ld+json' ||
    mime === 'text/json' ||
    mime === 'text/x-component' ||
    mime === 'application/x-ndjson'
  ) {
    return true;
  }
  if (CAPTURE_URL_RE.test(url)) {
    // Do not capture plain HTML analytics/beacon URLs; capture API/RSC/search/review/offer/catalog responses.
    if (mime === 'text/html' && !/\/(?:search|api|_svc|_next\/data)\b/i.test(url)) {
      return false;
    }
    return true;
  }
  return false;
}

export function classifySurface(url, currentStage) {
  const stage = typeof currentStage === 'string' ? currentStage.toLowerCase() : '';
  const validStage = ['category', 'detail', 'reviews', 'search'].includes(stage) ? stage : '';
  const raw = typeof url === 'string' ? url : '';
  let pathname = raw;
  try {
    pathname = new URL(raw, 'https://www.noon.com').pathname;
  } catch {
    pathname = raw.split('?')[0];
  }
  const lowerPath = pathname.toLowerCase();
  if (/review/i.test(lowerPath)) {
    return 'reviews';
  }
  const isApiPath = /^\/(?:_svc|_next\/data|api)(?:\/|$)/i.test(lowerPath);
  if (isApiPath) {
    if (validStage) return validStage;
    if (/\/search/i.test(lowerPath)) return 'search';
    if (/\/p\/?$|\/product\//i.test(lowerPath)) return 'detail';
    if (/catalog|categor|data-storage/i.test(lowerPath)) return 'category';
    return 'other';
  }
  if (/\/search(?:\/|$)/i.test(lowerPath)) return 'search';
  if (/\/p\/?$/.test(lowerPath) || /\/product\//i.test(lowerPath)) {
    return 'detail';
  }
  if (/data-storage|\/c\/|\/electronics-and-mobiles\//i.test(lowerPath)) {
    return 'category';
  }
  if (validStage) return validStage;
  return 'other';
}

export function detectBlockSignal({ status, contentType, bodySnippet, error } = {}) {
  if (error) {
    const errText = error instanceof Error ? error.message : String(error);
    return { blocked: true, reason: `network_error: ${errText.slice(0, 200)}` };
  }
  const numericStatus = Number(status);
  if (Number.isFinite(numericStatus) && BLOCKED_STATUSES.has(numericStatus)) {
    return { blocked: true, reason: `http_${numericStatus}` };
  }
  const snippet = typeof bodySnippet === 'string' ? bodySnippet.slice(0, 8000) : '';
  const ctype = String(contentType || '').toLowerCase();
  const isJsonLike =
    ctype.includes('json') || /^\s*(?:\{|\[)/.test(snippet);
  if (snippet) {
    // Only scan generic HTML WAF/CDN challenge text when response is NOT a valid 2xx JSON payload;
    // otherwise legitimate Noon product descriptions containing words like "challenge" or Akamai CDN URLs
    // would false-positive as WAF blocks.
    if (!isJsonLike || !Number.isFinite(numericStatus) || numericStatus < 200 || numericStatus >= 300) {
      const match = snippet.match(CHALLENGE_RE);
      if (match) {
        return { blocked: true, reason: `challenge_or_captcha:${match[0].toLowerCase()}` };
      }
      if (
        (ctype.includes('text/html') || /^\s*<!doctype html|^\s*<html/i.test(snippet)) &&
        /(?:akamai|cloudflare|access denied|forbidden|bot|human|security check)/i.test(snippet)
      ) {
        return { blocked: true, reason: 'challenge_html' };
      }
    } else if (/^\s*\{[\s\S]{0,600}(?:"captcha"|"px-captcha"|"cf-chl"|"access denied")/i.test(snippet)) {
      return { blocked: true, reason: 'json_challenge_payload' };
    }
  }
  return { blocked: false, reason: null };
}

function replayHeaders(headers) {
  const sanitized = sanitizeHeaders(headers || {});
  const out = {};
  for (const [name, value] of Object.entries(sanitized)) {
    const lower = name.toLowerCase();
    if (isSensitiveHeader(name) || value === '[REDACTED]' || value === '') continue;
    if (FORBIDDEN_REPLAY_HEADERS.has(lower)) continue;
    if (lower.startsWith('sec-') || lower.startsWith(':')) continue;
    out[name] = value;
  }
  return out;
}

function sanitizeRequestBody(postData) {
  if (typeof postData !== 'string' || !postData.trim()) return null;
  try {
    const parsed = JSON.parse(postData);
    return JSON.stringify(sanitizeJson(parsed));
  } catch {
    // Non-JSON request bodies may contain arbitrary PII; do not persist or replay them unsanitized.
    return null;
  }
}

export function buildInPageFetchScript(spec) {
  const url = String(spec?.url || '');
  const method = String(spec?.method || 'GET').toUpperCase();
  const rawHeaders = replayHeaders(spec?.headers || {});
  const body =
    method === 'GET' || method === 'HEAD'
      ? null
      : spec?.body !== null && spec?.body !== undefined && spec?.body !== ''
        ? String(spec.body)
        : null;
  const init = {
    method,
    headers: rawHeaders,
    credentials: 'include',
    redirect: 'follow',
  };
  if (body !== null) init.body = body;
  const initJson = JSON.stringify(init);
  return `(async () => {
  const spec = ${JSON.stringify({ url, method })};
  const init = ${initJson};
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  init.signal = controller.signal;
  try {
    const res = await fetch(spec.url, init);
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    const truncated = text.length > ${MAX_BODY_CHARS};
    return {
      ok: res.ok,
      status: res.status,
      url: res.url || spec.url,
      contentType,
      byteLength: text.length,
      elapsedMs: Date.now() - started,
      truncated,
      text: truncated ? text.slice(0, ${MAX_BODY_CHARS}) : text,
      error: null
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      url: spec.url,
      contentType: '',
      byteLength: 0,
      elapsedMs: Date.now() - started,
      truncated: false,
      text: '',
      error: err && err.message ? String(err.message) : String(err)
    };
  } finally {
    clearTimeout(timer);
  }
})()`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nowIso() {
  return new Date().toISOString();
}

function extractRequestDataFromCaptures(captures) {
  return captures
    .map((capture) => capture.sanitizedJson)
    .filter((payload) => payload !== null && payload !== undefined);
}

function findProductHitsDeep(payload, limit = 50, out = [], depth = 0, seen = new Set()) {
  if (out.length >= limit || depth > 10 || payload === null || typeof payload !== 'object') return out;
  if (seen.has(payload)) return out;
  seen.add(payload);
  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (out.length >= limit) break;
      if (isPlainObject(item) && looksLikeProduct(item)) {
        out.push(item);
      } else {
        findProductHitsDeep(item, limit, out, depth + 1, seen);
      }
    }
    return out;
  }
  for (const [key, value] of Object.entries(payload)) {
    if (out.length >= limit) break;
    if (Array.isArray(value) && /^(?:hits|products|productHits|items|results)$/i.test(key)) {
      for (const item of value) {
        if (out.length >= limit) break;
        if (isPlainObject(item) && looksLikeProduct(item)) out.push(item);
      }
    } else if (value && typeof value === 'object') {
      findProductHitsDeep(value, limit, out, depth + 1, seen);
    }
  }
  return out;
}

function looksLikeProduct(obj) {
  if (!isPlainObject(obj)) return false;
  if (obj.sku || obj.offer_code || obj.sku_code || obj.product_sku || obj.nsku) return true;
  if ((obj.url || obj.product_url || obj.productUrl) && (obj.name || obj.title || obj.product_title)) {
    return /\/p\/|\/product\//i.test(String(obj.url || obj.product_url || obj.productUrl));
  }
  return false;
}

function toNumberLoose(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.replace(/[^0-9.-]/g, ''));
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function productUrlForHit(hit) {
  const candidates = [hit.product_url, hit.productUrl, hit.url, hit.link, hit.slug];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const value = raw.trim();
    if (/^https?:\/\//i.test(value)) {
      try {
        const parsed = new URL(value);
        if (/(^|\.)noon\.com$/i.test(parsed.hostname)) return value;
      } catch {
        // ignore invalid
      }
    } else if (value.startsWith('/')) {
      return `https://www.noon.com${value}`;
    } else if (value.includes('/p/') || value.startsWith('uae-en/')) {
      return `https://www.noon.com/${value.replace(/^\/+/, '')}`;
    }
  }
  const id = hit.offer_code || hit.sku;
  if (id) return `https://www.noon.com/uae-en/-/${encodeURIComponent(String(id))}/p/`;
  return null;
}

function chooseRepresentativeSkus(captures, ssrPayloads) {
  const all = [];
  for (const payload of ssrPayloads) findProductHitsDeep(payload, 50, all);
  for (const payload of extractRequestDataFromCaptures(captures)) findProductHitsDeep(payload, 50, all);
  const byKey = new Map();
  for (const hit of all) {
    const key = String(hit.sku || hit.offer_code || hit.product_url || hit.url || '');
    if (!key || byKey.has(key)) continue;
    const url = productUrlForHit(hit);
    if (!url) continue;
    byKey.set(key, { hit, url });
    if (byKey.size >= 30) break;
  }
  const candidates = Array.from(byKey.values());
  const scoreReviews = (c) =>
    toNumberLoose(
      c.hit.rating_count ??
        c.hit.review_count ??
        c.hit.reviews_count ??
        c.hit.ratingCount ??
        (isPlainObject(c.hit.rating) ? c.hit.rating.count : 0),
    );
  const scoreExpress = (c) => {
    const h = c.hit;
    const express =
      h.is_express === true ||
      h.express === true ||
      /express|fbn/i.test(String(h.fulfillment_type || h.fulfillmentType || ''));
    const offers = toNumberLoose(h.offers_count ?? h.offersCount ?? (Array.isArray(h.offers) ? h.offers.length : 0));
    return (express ? 1000 : 0) + offers * 10;
  };
  const sortedByReviews = [...candidates].sort((a, b) => scoreReviews(b) - scoreReviews(a));
  const sortedByOffer = [...candidates].sort((a, b) => scoreExpress(b) - scoreExpress(a));
  const chosen = [];
  const seen = new Set();
  if (sortedByReviews[0]) {
    chosen.push({ ...sortedByReviews[0], reason: 'high_review' });
    seen.add(sortedByReviews[0].url);
  }
  for (const c of sortedByOffer) {
    if (chosen.length >= 2) break;
    if (seen.has(c.url)) continue;
    chosen.push({ ...c, reason: 'express_or_multi_offer' });
    seen.add(c.url);
  }
  if (chosen.length < 2) {
    for (const c of candidates) {
      if (chosen.length >= 2) break;
      if (seen.has(c.url)) continue;
      chosen.push({ ...c, reason: 'fallback' });
      seen.add(c.url);
    }
  }
  return chosen;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      options.port = Number(argv[++i]);
    } else if (arg === '--ws' && argv[i + 1]) {
      options.ws = argv[++i];
    } else if (arg === '--out-dir' && argv[i + 1]) {
      options.outDir = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    }
  }
  return options;
}

function findPaginationCaps(payload) {
  const caps = { nbHits: null, nbPages: null, hitsPerPage: null };
  const seen = new Set();
  function walk(value, depth) {
    if (depth > 8 || value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [key, val] of Object.entries(value)) {
      if (key in caps && caps[key] === null && (typeof val === 'number' || typeof val === 'string')) {
        const n = Number(val);
        if (Number.isFinite(n)) caps[key] = n;
      }
      if (val && typeof val === 'object' && depth < 8) walk(val, depth + 1);
    }
  }
  walk(payload, 0);
  return caps;
}

function countItems(payload) {
  if (!payload || typeof payload !== 'object') return 0;
  if (Array.isArray(payload)) return payload.length;
  const hitArrays = [];
  function walk(value, depth) {
    if (depth > 8 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [key, val] of Object.entries(value)) {
      if (Array.isArray(val) && /^(?:hits|products|items|reviews|results)$/i.test(key)) {
        hitArrays.push(val.length);
      } else if (val && typeof val === 'object') {
        walk(val, depth + 1);
      }
    }
  }
  walk(payload, 0);
  return hitArrays.length ? Math.max(...hitArrays) : 0;
}

function topLevelKeys(payload) {
  if (isPlainObject(payload)) return Object.keys(payload).slice(0, 40);
  if (Array.isArray(payload)) return [`[array:${payload.length}]`];
  return [];
}

function deriveSecondPageSpec(spec) {
  const clone = { ...spec, headers: { ...(spec.headers || {}) } };
  let changed = false;
  if (/[?&]page=1(?:&|$)/i.test(clone.url)) {
    clone.url = spec.url.replace(/([?&]page=)1(?=&|$)/i, (_m, prefix) => `${prefix}2`);
    changed = clone.url !== spec.url;
  }
  if (!changed && typeof clone.body === 'string') {
    try {
      const parsed = JSON.parse(clone.body);
      const replacePage = (obj, depth = 0) => {
        if (!obj || typeof obj !== 'object' || depth > 6) return false;
        if (Object.prototype.hasOwnProperty.call(obj, 'page') && Number(obj.page) === 1) {
          obj.page = 2;
          return true;
        }
        let hit = false;
        for (const val of Object.values(obj)) {
          if (val && typeof val === 'object') hit = replacePage(val, depth + 1) || hit;
        }
        return hit;
      };
      if (replacePage(parsed)) {
        clone.body = JSON.stringify(parsed);
        changed = true;
      }
    } catch {
      // ignore non-JSON body
    }
  }
  return changed ? clone : null;
}

function sameOriginNoon(url) {
  try {
    const parsed = new URL(url);
    return /(^|\.)noon\.com$/i.test(parsed.hostname) && /^https?:$/.test(parsed.protocol);
  } catch {
    return false;
  }
}

export async function runAudit(options = {}) {
  const outDir = options.outDir || path.resolve(process.cwd(), 'samples');
  const pause = (ms) => sleep(options.pauseMs !== undefined ? Math.min(Number(options.pauseMs) || 0, ms) : ms);
  const layer2MinIntervalMs =
    options.layer2MinIntervalMs !== undefined
      ? Math.max(0, Number(options.layer2MinIntervalMs) || 0)
      : LAYER2_MIN_INTERVAL_MS;
  const sanitizedDir = path.join(outDir, 'sanitized');
  const summaryPath = path.join(outDir, 'audit-summary.json');
  await fs.mkdir(sanitizedDir, { recursive: true });

  const summary = {
    schemaVersion: 1,
    generatedAtUtc: nowIso(),
    site: 'uae-en',
    targetUrl: TARGET_URL,
    searchUrl: SEARCH_URL,
    context: {
      loggedIn: null,
      locale: null,
      coarseCity: null,
      note: 'Coarse session metadata extracted read-only from DOM (no Cookies/Login Data access).',
    },
    layer1: {
      surfaces: [],
      endpoints: [],
      samples: [],
    },
    layer2: {
      minIntervalMs: layer2MinIntervalMs,
      results: [],
      skipped: [],
    },
    blockedEvents: [],
    notes: [],
  };

  const resolved = await resolveCdpWsUrl({ port: options.port, ws: options.ws });
  const client = new CdpClient();
  let workingTab = null;
  let currentStage = 'category';
  let currentPage = 1;

  const requests = new Map();
  const responseMeta = new Map();
  const finishedIds = new Set();
  const failedIds = new Set();
  const bodyRequested = new Set();
  const pendingBodyPromises = new Set();
  const captures = [];
  const ssrSnapshots = [];
  const blockedSurfaces = new Set();
  const endpointRecords = new Map();

  let sessionId = null;

  const matchesSession = (sid) => !sid || !sessionId || sid === sessionId;

  const getEndpointRecord = (spec, surface, page) => {
    const key = `${spec.method || 'GET'} ${spec.url} ${spec.postData || ''}`;
    let rec = endpointRecords.get(key);
    if (!rec) {
      rec = {
        url: spec.url,
        method: (spec.method || 'GET').toUpperCase(),
        headers: replayHeaders(spec.headers || {}),
        postData: spec.postData || null,
        surface,
        page,
        layer1Ok: Boolean(spec.layer1Ok ?? true),
        layer2Ok: false,
        layer2Status: null,
        layer2Blocked: false,
        sampleFiles: [],
      };
      endpointRecords.set(key, rec);
    } else {
      if (!rec.surface || rec.surface === 'other') rec.surface = surface;
      if (rec.page == null && page != null) rec.page = page;
    }
    return rec;
  };

  function registerEndpoint(capture) {
    if (!capture.parsedJsonOk || !capture.url || !sameOriginNoon(capture.url)) return;
    const rec = getEndpointRecord(
      {
        url: capture.url,
        method: capture.method,
        headers: capture.requestHeaders,
        postData: capture.postData,
      },
      capture.surface,
      capture.page,
    );
    if (capture.sampleFile && !rec.sampleFiles.includes(capture.sampleFile)) {
      rec.sampleFiles.push(capture.sampleFile);
    }
    rec.mimeType = capture.mimeType;
    rec.status = capture.status;
    rec.responseBytes = capture.byteLength;
  }

  async function getResponseBodySafe(requestId) {
    if (bodyRequested.has(requestId)) return;
    bodyRequested.add(requestId);
    const meta = responseMeta.get(requestId);
    const req = requests.get(requestId);
    if (!meta || !req) return;
    const promise = (async () => {
      try {
        const result = await client.send('Network.getResponseBody', { requestId }, sessionId);
        let bodyText;
        if (result.base64Encoded) {
          bodyText = Buffer.from(result.body || '', 'base64').toString('utf8');
        } else {
          bodyText = result.body || '';
        }
        const truncated = bodyText.length > MAX_BODY_CHARS;
        const clamped = truncated ? bodyText.slice(0, MAX_BODY_CHARS) : bodyText;
        let parsed = null;
        let parsedJsonOk = false;
        try {
          parsed = JSON.parse(clamped);
          parsedJsonOk = true;
        } catch {
          parsedJsonOk = false;
        }
        const sanitizedJson = parsedJsonOk ? sanitizeJson(parsed) : null;
        const blockCheck = detectBlockSignal({
          status: meta.status,
          contentType: meta.mimeType,
          bodySnippet: clamped.slice(0, 2000),
        });
        const capture = {
          requestId,
          url: meta.url,
          method: req.method,
          requestHeaders: req.headers,
          postData: req.postData,
          status: meta.status,
          mimeType: meta.mimeType,
          responseHeaders: sanitizeHeaders(meta.headers || {}),
          surface: classifySurface(meta.url, req.stage),
          stage: req.stage,
          page: req.page,
          capturedAtUtc: nowIso(),
          byteLength: bodyText.length,
          truncated,
          parsedJsonOk,
          sanitizedJson,
          rawTextSnippet: sanitizedJson ? null : clamped.slice(0, 300),
          blocked: blockCheck.blocked,
          blockReason: blockCheck.reason,
          sampleFile: null,
        };
        captures.push(capture);
        const sameOriginBlock = sameOriginNoon(meta.url) && !ANALYTICS_RE.test(meta.url);
        if (blockCheck.blocked) {
          summary.blockedEvents.push({
            layer: 'layer1',
            surface: capture.surface,
            stage: req.stage,
            url: meta.url,
            status: meta.status,
            reason: blockCheck.reason,
            capturedAtUtc: capture.capturedAtUtc,
          });
          // Only genuine same-origin Noon blocks halt a surface (e.g. a 429 from a third-party
          // telemetry host must not skip category page 2 or mark the whole surface blocked).
          if (req.stage && sameOriginBlock) blockedSurfaces.add(req.stage);
        }
        if (capture.parsedJsonOk) {
          registerEndpoint(capture);
        }
      } catch (err) {
        captures.push({
          requestId,
          url: meta.url,
          method: req.method,
          requestHeaders: req.headers,
          postData: req.postData,
          status: meta.status,
          mimeType: meta.mimeType,
          surface: classifySurface(meta.url, req.stage),
          stage: req.stage,
          page: req.page,
          capturedAtUtc: nowIso(),
          byteLength: 0,
          truncated: false,
          parsedJsonOk: false,
          sanitizedJson: null,
          bodyError: err.message,
          blocked: false,
          blockReason: null,
          sampleFile: null,
        });
      }
    })();
    pendingBodyPromises.add(promise);
    promise.finally(() => pendingBodyPromises.delete(promise));
    await promise;
  }

  async function awaitPendingBodies(extraMs = 300) {
    while (pendingBodyPromises.size > 0) {
      await Promise.allSettled(Array.from(pendingBodyPromises));
    }
    if (extraMs > 0) await pause(extraMs);
    while (pendingBodyPromises.size > 0) {
      await Promise.allSettled(Array.from(pendingBodyPromises));
    }
  }

  async function evaluate(expression, { awaitPromise = false } = {}) {
    const result = await client.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue: true,
        userGesture: false,
      },
      sessionId,
    );
    if (result.exceptionDetails) {
      const description =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        'Runtime.evaluate exception';
      throw new Error(description);
    }
    return result.result ? result.result.value : undefined;
  }

  async function waitReady(timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const state = await evaluate('document.readyState');
        if (state === 'complete' || state === 'interactive') return;
      } catch {
        // navigation in progress can destroy execution context; retry
      }
      await sleep(250);
    }
  }

  async function navigate(url, humanPauseMs = 2200) {
    let loadResolve;
    const loadPromise = new Promise((resolve) => {
      loadResolve = resolve;
    });
    let loadTimer;
    const off = client.on('Page.loadEventFired', (_params, sid) => {
      if (matchesSession(sid)) loadResolve();
    });
    try {
      await client.send('Page.navigate', { url }, sessionId);
      await Promise.race([
        loadPromise,
        new Promise((resolve) => {
          loadTimer = setTimeout(resolve, 15000);
        }),
      ]);
    } finally {
      clearTimeout(loadTimer);
      off();
    }
    await waitReady();
    // Human-paced pause between surfaces/actions.
    await pause(humanPauseMs);
    await awaitPendingBodies(200);
  }

  const SSR_EXTRACT_EXPRESSION = `(() => {
    const out = {
      url: location.href,
      title: document.title || null,
      lang: document.documentElement ? (document.documentElement.lang || null) : null,
      nextData: null,
      nextDataPresent: false,
      nextFlight: { chunkCount: 0, totalChars: 0, jsonBlocks: [], truncated: false },
      ldJson: [],
      sessionMeta: { loggedIn: null, coarseCity: null },
      ui: { sortOptions: [], filterLabels: [], pageLinks: [], hasNewArrivalsSort: false, buttons: [] },
      domProducts: []
    };
    try {
      const nd = document.getElementById('__NEXT_DATA__');
      if (nd && nd.textContent) {
        out.nextDataPresent = true;
        try { out.nextData = JSON.parse(nd.textContent); } catch (e) { out.nextData = null; }
      }
    } catch (e) {}
    try {
      const seenProducts = new Set();
      const anchors = document.querySelectorAll('a[href*="/p/"]');
      for (const a of anchors) {
        const href = a.href || '';
        if (!href || seenProducts.has(href)) continue;
        if (!/\\/p\\/?(?:\\?|$)/i.test(href)) continue;
        seenProducts.add(href);
        const card = a.closest('[data-qa*="product-card"], [data-qa*="product"], [class*="productCard"], [class*="ProductCard"], article, li') || a;
        const text = (card.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 400);
        const img = card.querySelector('img');
        const image = img ? (img.currentSrc || img.src || img.getAttribute('data-src') || '') : '';
        const titleEl = card.querySelector('[data-qa*="product-name"], [data-qa*="name"], [class*="name"], h2, h3');
        let name = titleEl ? (titleEl.textContent || '').replace(/\\s+/g, ' ').trim() : '';
        if (!name && img && img.alt) name = img.alt.trim();
        if (!name)
          name = (a.getAttribute('aria-label') || a.title || a.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!name) name = text.slice(0, 200);
        const skuMatch = href.match(/\\/([A-Z0-9]+)\\/p\\/?(?:\\?|$)/i);
        const prices = (text.match(/(?:AED|Dhs|د\\.إ)\\s*[0-9][0-9,.]*/gi) || []).slice(0, 4);
        const ratingMatch = text.match(/([0-5](?:\\.[0-9])?)\\s*out of\\s*5/i) || text.match(/([0-5](?:\\.[0-9])?)\\s*\\(\\s*[0-9,]+\\s*\\)/);
        out.domProducts.push({
          sku: skuMatch ? skuMatch[1] : null,
          name,
          url: href,
          image_url: image,
          price_texts: prices,
          rating_text: ratingMatch ? ratingMatch[0] : null,
          text: text.slice(0, 260),
        });
        if (out.domProducts.length >= 100) break;
      }
    } catch (e) {}
    try {
      const flight = [];
      let totalChars = 0;
      const push = window.self && window.self.__next_f;
      if (Array.isArray(push)) {
        for (const entry of push) {
          const val = Array.isArray(entry) ? entry[1] : entry;
          if (typeof val !== 'string') continue;
          out.nextFlight.chunkCount += 1;
          totalChars += val.length;
          if (totalChars > 1500000) { out.nextFlight.truncated = true; continue; }
          const trimmed = val.trim();
          const candidates = [];
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) candidates.push(trimmed);
          for (const line of val.split('\\n')) {
            const idx = line.indexOf('{');
            if (idx >= 0) {
              const part = line.slice(idx).trim();
              if (part.endsWith('}')) candidates.push(part);
            }
          }
          for (const c of candidates) {
            if (flight.length >= 12) break;
            try { flight.push(JSON.parse(c)); } catch (e) {}
          }
        }
      }
      out.nextFlight.totalChars = totalChars;
      out.nextFlight.jsonBlocks = flight;
    } catch (e) {}
    try {
      const scripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (const s of scripts) {
        if (!s.textContent) continue;
        try { out.ldJson.push(JSON.parse(s.textContent)); } catch (e) {}
        if (out.ldJson.length >= 10) break;
      }
    } catch (e) {}
    try {
      const bodyText = document.body ? (document.body.innerText || '').slice(0, 30000) : '';
      const emirates = ['Abu Dhabi', 'Dubai', 'Sharjah', 'Ajman', 'Ras Al Khaimah', 'Fujairah', 'Umm Al Quwain'];
      for (const e of emirates) {
        if (new RegExp('\\\\b' + e.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '\\\\b').test(bodyText)) {
          out.sessionMeta.coarseCity = e;
          break;
        }
      }
      const headerText = Array.from(document.querySelectorAll('header, [role="banner"]'))
        .map((el) => (el.innerText || '')).join(' ').slice(0, 4000) || bodyText.slice(0, 4000);
      const hasAccountLink = !!document.querySelector('a[href*="/account"], [data-qa*="user"], [data-qa*="account"]');
      const hasSignIn = /\\b(sign\\s*in|login|log\\s*in)\\b/i.test(headerText);
      const hasSignOut = /\\b(sign\\s*out|logout|log\\s*out|my\\s*account|my\\s*orders)\\b/i.test(headerText);
      out.sessionMeta.loggedIn = hasSignOut || (hasAccountLink && !hasSignIn) ? true : (hasSignIn ? false : null);
    } catch (e) {}
    try {
      const sortLabels = [];
      const selectors = 'select option, [data-qa*="sort"] option, [class*="sort"] button, [data-qa*="sort"] li, [role="option"]';
      for (const el of document.querySelectorAll(selectors)) {
        const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
        if (t && t.length <= 80 && !sortLabels.includes(t)) sortLabels.push(t);
        if (sortLabels.length >= 40) break;
      }
      out.ui.sortOptions = sortLabels;
      out.ui.hasNewArrivalsSort = sortLabels.some((t) => /new\\s*arrivals?|newest|latest/i.test(t));
      const filterLabels = [];
      for (const el of document.querySelectorAll('[data-qa*="filter"] label, [data-qa*="facet"] label, [class*="filter"] label')) {
        const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
        if (t && t.length <= 80 && !filterLabels.includes(t)) filterLabels.push(t);
        if (filterLabels.length >= 40) break;
      }
      out.ui.filterLabels = filterLabels;
      const pageLinks = [];
      for (const a of document.querySelectorAll('a[href*="page="]')) {
        const href = a.getAttribute('href') || '';
        if (href && !pageLinks.includes(href)) pageLinks.push(href);
        if (pageLinks.length >= 20) break;
      }
      out.ui.pageLinks = pageLinks;
      const buttons = [];
      for (const b of document.querySelectorAll('button, [role="button"]')) {
        const t = (b.textContent || '').trim().replace(/\\s+/g, ' ');
        if (t && t.length <= 80 && /reviews?|offers?|sellers?|sort|newest|latest|see all|view all/i.test(t)) {
          if (!buttons.includes(t)) buttons.push(t);
        }
        if (buttons.length >= 30) break;
      }
      out.ui.buttons = buttons;
    } catch (e) {}
    return out;
  })()`;

  async function extractSsr() {
    const raw = await evaluate(SSR_EXTRACT_EXPRESSION);
    if (!raw || typeof raw !== 'object') return null;
    const sanitized = sanitizeJson(raw);
    const snapshot = {
      capturedAtUtc: nowIso(),
      surface: currentStage,
      page: currentPage,
      url: sanitized.url || null,
      title: sanitized.title || null,
      lang: sanitized.lang || null,
      ssr: sanitized,
    };
    ssrSnapshots.push(snapshot);
    if (summary.context.loggedIn === null && sanitized.sessionMeta && sanitized.sessionMeta.loggedIn !== null) {
      summary.context.loggedIn = sanitized.sessionMeta.loggedIn;
    }
    if (!summary.context.locale && sanitized.lang) summary.context.locale = sanitized.lang.slice(0, 12);
    if (!summary.context.coarseCity && sanitized.sessionMeta && sanitized.sessionMeta.coarseCity) {
      summary.context.coarseCity = sanitized.sessionMeta.coarseCity;
    }
    return sanitized;
  }

  async function gentleInteraction(kind) {
    let expression = null;
    if (kind === 'allOffers') {
      expression = `(() => {
        const re = /all offers|other sellers|view all offers|see all offers|more offers/i;
        const els = Array.from(document.querySelectorAll('button, [role="button"], a'));
        for (const el of els) {
          const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
          if (t && t.length <= 80 && re.test(t)) {
            try { el.click(); return t; } catch (e) {}
          }
        }
        return null;
      })()`;
    } else if (kind === 'explore') {
      expression = `(() => {
        const info = { clicked: null };
        try {
          const inputs = Array.from(document.querySelectorAll('[data-qa*="filter"] input[type="checkbox"], [data-qa*="facet"] input[type="checkbox"], label input[type="checkbox"]'));
          let target = null;
          for (const el of inputs) {
            const label = (el.closest('label') || el.parentElement || {}).innerText || '';
            if (/fulfilled by noon|samsung|express|brand|today|tomorrow|品牌|今天/i.test(label)) { target = el; break; }
          }
          if (!target && inputs.length) target = inputs[0];
          if (target) {
            target.click();
            const label = (target.closest('label') || target.parentElement || {}).innerText || '';
            info.clicked = label.trim().replace(/\\s+/g, ' ').slice(0, 80);
            return info;
          }
          const sortBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find((el) => /sort\\s*by|排序方式/i.test((el.textContent || '').trim()));
          if (sortBtn) {
            sortBtn.click();
            info.clicked = (sortBtn.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
          }
        } catch (e) {}
        return info;
      })()`;
    } else if (kind === 'reviews') {
      expression = `(() => {
        const info = { scrolled: false, clicked: null, newestSelected: null };
        try {
          const candidates = document.querySelectorAll('[data-qa*="review"], [id*="review"], [class*="review"]');
          if (candidates && candidates.length) {
            candidates[0].scrollIntoView({ block: 'center' });
            info.scrolled = true;
          } else {
            window.scrollTo(0, document.body ? Math.min(document.body.scrollHeight, 2500) : 1000);
            info.scrolled = true;
          }
        } catch (e) {}
        try {
          const clickRe = /see all reviews|view all reviews|all reviews|show more reviews/i;
          for (const el of document.querySelectorAll('button, a, [role="button"]')) {
            const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
            if (t && t.length <= 80 && clickRe.test(t)) {
              try { el.click(); info.clicked = t; break; } catch (e) {}
            }
          }
        } catch (e) {}
        try {
          const sortRe = /newest|latest|most recent/i;
          for (const el of document.querySelectorAll('select option, [role="option"], button, [role="button"]')) {
            const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
            if (t && t.length <= 60 && sortRe.test(t)) {
              try {
                if (el.tagName === 'OPTION' && el.parentElement) {
                  el.parentElement.value = el.value;
                  el.parentElement.dispatchEvent(new Event('change', { bubbles: true }));
                } else {
                  el.click();
                }
                info.newestSelected = t;
                break;
              } catch (e) {}
            }
          }
        } catch (e) {}
        return info;
      })()`;
    }
    if (!expression) return null;
    try {
      const value = await evaluate(expression);
      await pause(1600);
      await awaitPendingBodies(200);
      return value;
    } catch (err) {
      summary.notes.push(`gentleInteraction(${kind}) failed: ${err.message}`);
      return null;
    }
  }

  function recordSurface(surface, page, url, extra = {}) {
    summary.layer1.surfaces.push({
      surface,
      page,
      url,
      capturedAtUtc: nowIso(),
      ...extra,
    });
  }

  let pendingWrites = [];

  try {
    await client.connect(resolved.wsUrl, { handshakeTimeoutMs: 60000 });
    workingTab = await client.openWorkingTab('about:blank');
    sessionId = workingTab.sessionId;

    client.on('Network.requestWillBeSent', (params, sid) => {
      if (!matchesSession(sid)) return;
      const requestId = params.requestId;
      if (!requestId) return;
      const req = params.request || {};
      requests.set(requestId, {
        url: req.url || '',
        method: (req.method || 'GET').toUpperCase(),
        headers: replayHeaders(req.headers || {}),
        postData: sanitizeRequestBody(req.postData),
        stage: currentStage,
        page: currentPage,
      });
    });

    client.on('Network.responseReceived', (params, sid) => {
      if (!matchesSession(sid)) return;
      const requestId = params.requestId;
      const response = params.response || {};
      const req = requests.get(requestId) || {
        url: response.url || '',
        method: 'GET',
        headers: {},
        postData: null,
        stage: currentStage,
        page: currentPage,
      };
      const mimeType = response.mimeType || '';
      const candidate = shouldCaptureResponse(response.url || req.url, mimeType);
      const meta = {
        requestId,
        url: response.url || req.url,
        status: response.status,
        mimeType,
        headers: response.headers || {},
        candidate,
        stage: req.stage,
        page: req.page,
      };
      responseMeta.set(requestId, meta);
      if (candidate && finishedIds.has(requestId)) {
        getResponseBodySafe(requestId).catch(() => {});
      }
    });

    client.on('Network.loadingFinished', (params, sid) => {
      if (!matchesSession(sid)) return;
      const requestId = params.requestId;
      if (!requestId) return;
      finishedIds.add(requestId);
      const meta = responseMeta.get(requestId);
      if (meta && meta.candidate) {
        getResponseBodySafe(requestId).catch(() => {});
      }
    });

    client.on('Network.loadingFailed', (params, sid) => {
      if (!matchesSession(sid)) return;
      const requestId = params.requestId;
      if (!requestId) return;
      failedIds.add(requestId);
      const meta = responseMeta.get(requestId);
      const req = requests.get(requestId);
      if (meta && meta.candidate) {
        const check = detectBlockSignal({ error: params.errorText || 'loadingFailed' });
        summary.blockedEvents.push({
          layer: 'layer1',
          surface: classifySurface(meta.url, meta.stage),
          stage: meta.stage,
          url: meta.url,
          status: 0,
          reason: `loading_failed: ${params.errorText || 'unknown'} (${check.blocked ? 'network_error' : 'failed'})`,
          capturedAtUtc: nowIso(),
        });
      }
    });

    await client.send(
      'Network.enable',
      { maxTotalBufferSize: 52428800, maxResourceBufferSize: 10485760 },
      sessionId,
    );
    await client.send('Page.enable', {}, sessionId);
    await client.send('Runtime.enable', {}, sessionId);

    // ---------- Surface 1: Category (page 1 & page 2) ----------
    currentStage = 'category';
    currentPage = 1;
    await navigate(TARGET_URL, 2500);
    const categorySsr = await extractSsr();
    const sortOptions = categorySsr?.ui?.sortOptions || [];
    const hasNewArrivalsSort = Boolean(categorySsr?.ui?.hasNewArrivalsSort);
    const categoryExplore = await gentleInteraction('explore');
    recordSurface('category', 1, TARGET_URL, {
      sortOptions,
      supportsNewArrivalsSort: hasNewArrivalsSort,
      filterLabelCount: (categorySsr?.ui?.filterLabels || []).length,
      pageLinks: categorySsr?.ui?.pageLinks || [],
      interaction: categoryExplore,
    });

    let categorySsrPage2 = null;
    if (!blockedSurfaces.has('category')) {
      currentPage = 2;
      const page2Url = new URL(TARGET_URL);
      page2Url.searchParams.set('page', '2');
      await navigate(page2Url.toString(), 2300);
      categorySsrPage2 = await extractSsr();
      recordSurface('category', 2, page2Url.toString(), {
        sortOptions: categorySsrPage2?.ui?.sortOptions || [],
        supportsNewArrivalsSort: Boolean(categorySsrPage2?.ui?.hasNewArrivalsSort),
        filterLabelCount: (categorySsrPage2?.ui?.filterLabels || []).length,
      });
    } else {
      summary.layer2.skipped.push({ surface: 'category', page: 2, reason: 'category surface blocked in Layer 1' });
    }
    await awaitPendingBodies(250);

    // ---------- Surface 2: Product Detail (up to 2 PDPs) ----------
    const ssrJsonPayloads = [];
    for (const snap of ssrSnapshots) {
      if (snap.ssr?.nextData) ssrJsonPayloads.push(snap.ssr.nextData);
      if (snap.ssr?.nextFlight?.jsonBlocks?.length) ssrJsonPayloads.push(...snap.ssr.nextFlight.jsonBlocks);
      if (snap.ssr?.ldJson?.length) ssrJsonPayloads.push(...snap.ssr.ldJson);
    }
    const representatives = chooseRepresentativeSkus(captures, ssrJsonPayloads);
    let highReviewPdp = null;
    if (representatives.length === 0) {
      summary.notes.push('No representative SKUs discovered from category Layer 1 payloads; PDP surfaces skipped.');
    }
    for (let i = 0; i < representatives.length; i += 1) {
      const rep = representatives[i];
      if (i === 0) highReviewPdp = rep.url;
      currentStage = 'detail';
      currentPage = i + 1;
      await navigate(rep.url, 2300);
      await extractSsr();
      const clicked = await gentleInteraction('allOffers');
      const extraSsr = clicked ? await extractSsr() : null;
      recordSurface('detail', i + 1, rep.url, {
        sku: rep.hit.sku || rep.hit.offer_code || null,
        selectionReason: rep.reason,
        allOffersClicked: clicked || null,
        sortOptions: extraSsr?.ui?.sortOptions || [],
      });
      await awaitPendingBodies(200);
    }

    // ---------- Surface 3: Product Reviews ----------
    if (highReviewPdp) {
      currentStage = 'reviews';
      currentPage = 1;
      await navigate(highReviewPdp, 2000);
      const interact = await gentleInteraction('reviews');
      const reviewSsr = await extractSsr();
      recordSurface('reviews', 1, highReviewPdp, {
        interaction: interact,
        supportsNewestReviewSort: Boolean(interact?.newestSelected) || /newest|latest/i.test(JSON.stringify(reviewSsr?.ui?.sortOptions || [])),
        sortOptions: reviewSsr?.ui?.sortOptions || [],
      });
      await awaitPendingBodies(250);
    } else {
      summary.layer2.skipped.push({ surface: 'reviews', reason: 'no PDP URL available' });
    }

    // ---------- Surface 4: Keyword Search ----------
    currentStage = 'search';
    currentPage = 1;
    await navigate(SEARCH_URL, 2300);
    const searchSsr = await extractSsr();
    const searchExplore = await gentleInteraction('explore');
    recordSurface('search', 1, SEARCH_URL, {
      sortOptions: searchSsr?.ui?.sortOptions || [],
      query: 'ssd',
      interaction: searchExplore,
    });
    await awaitPendingBodies(250);

    // ---------- Persist Layer 1 sanitized samples ----------
    let networkWriteCount = 0;
    // Deduplicate SSR snapshots by output file (keep latest snapshot per surface+page)
    // and serialize writes to avoid concurrent same-path EPERM errors on Windows.
    const dedupedSsrByFile = new Map();
    for (const snap of ssrSnapshots) {
      let name;
      if (snap.surface === 'category') name = `ssr-category-page${snap.page}.json`;
      else if (snap.surface === 'detail') name = `ssr-detail-${snap.page}.json`;
      else if (snap.surface === 'reviews') name = 'ssr-reviews.json';
      else if (snap.surface === 'search') name = 'ssr-search.json';
      else name = `ssr-other-${snap.surface}-${snap.page}.json`;
      const safeName = name.replace(/[^a-zA-Z0-9._-]/g, '_');
      dedupedSsrByFile.set(safeName, snap);
    }
    for (const [safeName, snap] of dedupedSsrByFile.entries()) {
      const sanitizedSnap = sanitizeJson(snap);
      const filePath = path.join(sanitizedDir, safeName);
      await fs.writeFile(filePath, JSON.stringify(sanitizedSnap, null, 2), 'utf8');
      summary.layer1.samples.push({
        kind: 'ssr',
        surface: snap.surface,
        page: snap.page,
        url: snap.url,
        file: `sanitized/${safeName}`,
        capturedAtUtc: snap.capturedAtUtc,
        blocked: false,
      });
    }

    const candidateCaptures = captures.filter(
      (capture) => capture.parsedJsonOk && capture.sanitizedJson !== null && sameOriginNoon(capture.url),
    );
    const rankedCaptures = candidateCaptures.map((capture, index) => {
      const hasHits = findProductHitsDeep(capture.sanitizedJson, 1).length > 0;
      const score =
        endpointRelevanceScore({ url: capture.url }) +
        (hasHits ? 80 : 0) +
        (/product-reviews\/sku\/list/i.test(capture.url) ? 30 : 0);
      return { capture, index, score };
    });
    const groupedCaptures = new Map();
    for (const item of rankedCaptures) {
      const surfaceKey = `${item.capture.surface}-${item.capture.page ?? 1}`;
      if (!groupedCaptures.has(surfaceKey)) groupedCaptures.set(surfaceKey, []);
      groupedCaptures.get(surfaceKey).push(item);
    }
    const selectedCaptures = [];
    const seenSampleKeys = new Set();
    for (const group of groupedCaptures.values()) {
      group.sort((a, b) => b.score - a.score || a.index - b.index);
      const positive = group.filter((item) => item.score > 0);
      const usable = positive.length ? positive : group;
      let kept = 0;
      for (const item of usable) {
        const capture = item.capture;
        const key = `${capture.method} ${capture.url} ${capture.postData || ''}`;
        if (seenSampleKeys.has(key)) continue;
        seenSampleKeys.add(key);
        selectedCaptures.push({ capture });
        kept += 1;
        if (kept >= 12 || selectedCaptures.length >= 60) break;
      }
      if (selectedCaptures.length >= 60) break;
    }
    const perSurfaceCounts = new Map();
    for (const { capture } of selectedCaptures) {
      const surfaceKey = `${capture.surface}-${capture.page ?? 1}`;
      const count = perSurfaceCounts.get(surfaceKey) || 0;
      perSurfaceCounts.set(surfaceKey, count + 1);
      const safeName = `network-${capture.surface}-p${capture.page ?? 1}-${count + 1}.json`.replace(/[^a-zA-Z0-9._-]/g, '_');
      const record = {
        capturedAtUtc: capture.capturedAtUtc,
        layer: 'layer1-network',
        surface: capture.surface,
        page: capture.page ?? 1,
        url: capture.url,
        method: capture.method,
        status: capture.status,
        mimeType: capture.mimeType,
        requestHeaders: capture.requestHeaders,
        postData: capture.postData,
        responseHeaders: capture.responseHeaders,
        payload: capture.sanitizedJson,
      };
      const filePath = path.join(sanitizedDir, safeName);
      pendingWrites.push(fs.writeFile(filePath, JSON.stringify(sanitizeJson(record), null, 2), 'utf8'));
      capture.sampleFile = `sanitized/${safeName}`;
      const rec = getEndpointRecord(
        {
          url: capture.url,
          method: capture.method,
          headers: capture.requestHeaders,
          postData: capture.postData,
        },
        capture.surface,
        capture.page,
      );
      if (!rec.sampleFiles.includes(capture.sampleFile)) rec.sampleFiles.push(capture.sampleFile);
      rec.mimeType = capture.mimeType;
      rec.status = capture.status;
      rec.responseBytes = capture.byteLength;
      summary.layer1.samples.push({
        kind: 'network-json',
        surface: capture.surface,
        page: capture.page ?? 1,
        url: capture.url,
        method: capture.method,
        status: capture.status,
        file: `sanitized/${safeName}`,
        capturedAtUtc: capture.capturedAtUtc,
        blocked: capture.blocked,
        blockReason: capture.blockReason,
      });
      networkWriteCount += 1;
    }
    if (networkWriteCount === 0) {
      summary.notes.push('No same-origin JSON XHR responses captured in Layer 1; SSR samples are authoritative.');
    }

    // ---------- Layer 2: throttled same-origin in-browser fetch ----------
    const endpointList = Array.from(endpointRecords.values());
    const selectedLayer2 = [];
    const usedSpecKeys = new Set();
    const addLayer2Candidate = (spec, surface, page, label) => {
      if (!spec || !spec.url || !sameOriginNoon(spec.url)) return false;
      const key = `${spec.method || 'GET'} ${spec.url} ${spec.postData || ''}`;
      if (usedSpecKeys.has(key)) return false;
      usedSpecKeys.add(key);
      selectedLayer2.push({ spec, surface, page, label });
      return true;
    };
    const findEndpoint = (surface, page, predicate = () => true) => {
      let matches = endpointList.filter(
        (ep) => ep.surface === surface && (page == null || ep.page === page) && predicate(ep),
      );
      if (!matches.length) {
        matches = endpointList.filter((ep) => ep.surface === surface && predicate(ep));
      }
      if (!matches.length) return null;
      const nonJunk = matches.filter((ep) => !JUNK_ENDPOINT_RE.test(ep.url) && !/\/_serverFn\//i.test(ep.url));
      const pool = nonJunk.length ? nonJunk : matches;
      return [...pool].sort((a, b) => endpointRelevanceScore(b) - endpointRelevanceScore(a))[0] || null;
    };

    const catP1 = findEndpoint('category', 1, (ep) => /catalog|search|_svc|api|_next\/data/i.test(ep.url));
    const catP2Captured = findEndpoint('category', 2, (ep) => /catalog|search|_svc|api|_next\/data/i.test(ep.url));
    if (catP1) {
      addLayer2Candidate(catP1, 'category', 1, 'category_page1');
    } else if (catP2Captured) {
      try {
        const u1 = new URL(catP2Captured.url);
        if (u1.searchParams.has('page')) {
          u1.searchParams.set('page', '1');
          addLayer2Candidate({ ...catP2Captured, url: u1.toString() }, 'category', 1, 'category_page1');
        }
      } catch {
        // ignore invalid URL
      }
    }
    if (catP2Captured) addLayer2Candidate(catP2Captured, 'category', 2, 'category_page2');
    else if (catP1) {
      const derived = deriveSecondPageSpec(catP1);
      if (derived) addLayer2Candidate(derived, 'category', 2, 'category_page2');
      else summary.layer2.skipped.push({ surface: 'category', page: 2, reason: 'no explicit page parameter to derive a page-2 request' });
    }
    const detailEp = findEndpoint('detail', null, (ep) => /catalog|product|offer|_svc|api/i.test(ep.url));
    if (detailEp) addLayer2Candidate(detailEp, 'detail', detailEp.page || 1, 'detail');
    const reviewEp = findEndpoint('reviews', null, (ep) => /review/i.test(ep.url)) ||
      endpointList.find((ep) => /review/i.test(ep.url));
    if (reviewEp) addLayer2Candidate(reviewEp, 'reviews', reviewEp.page || 1, 'reviews');
    else if (highReviewPdp) summary.layer2.skipped.push({ surface: 'reviews', reason: 'no review JSON endpoint captured in Layer 1' });
    const searchEp = findEndpoint('search', null, (ep) => /search|catalog|_svc|api|_next\/data/i.test(ep.url));
    if (searchEp) addLayer2Candidate(searchEp, 'search', searchEp.page || 1, 'search');

    let lastFetchAt = 0;
    let layer2Index = 0;
    for (const item of selectedLayer2) {
      layer2Index += 1;
      const spec = item.spec;
      const epKey = `${spec.method || 'GET'} ${spec.url} ${spec.postData || ''}`;
      const epRec = endpointRecords.get(epKey);
      const now = Date.now();
      const waitMs = Math.max(0, layer2MinIntervalMs - (now - lastFetchAt));
      if (waitMs > 0) await sleep(waitMs);
      lastFetchAt = Date.now();
      const script = buildInPageFetchScript({
        url: spec.url,
        method: spec.method || 'GET',
        headers: spec.headers || {},
        body: spec.postData || null,
      });
      const resultRecord = {
        id: `${item.label}-${layer2Index}`,
        label: item.label,
        surface: item.surface,
        page: item.page,
        url: spec.url,
        method: (spec.method || 'GET').toUpperCase(),
        status: 0,
        ok: false,
        blocked: false,
        blockReason: null,
        contentType: '',
        byteLength: 0,
        elapsedMs: 0,
        itemCount: 0,
        pagination: { nbHits: null, nbPages: null, hitsPerPage: null },
        topLevelKeys: [],
        timeFields: [],
        sanitizedFile: null,
        error: null,
        capturedAtUtc: nowIso(),
      };
      try {
        const value = await evaluate(script, { awaitPromise: true });
        const status = Number(value?.status || 0);
        const contentType = String(value?.contentType || '');
        const text = String(value?.text || '');
        const check = detectBlockSignal({
          status,
          contentType,
          bodySnippet: text.slice(0, 3000),
          error: value?.error || null,
        });
        resultRecord.status = status;
        resultRecord.contentType = contentType;
        resultRecord.byteLength = Number(value?.byteLength || 0);
        resultRecord.elapsedMs = Number(value?.elapsedMs || 0);
        resultRecord.blocked = check.blocked;
        resultRecord.blockReason = check.reason;
        resultRecord.error = value?.error || null;
        let parsed = null;
        let parsedOk = false;
        if (!check.blocked && text) {
          try {
            parsed = JSON.parse(text);
            parsedOk = true;
          } catch {
            parsedOk = false;
          }
        }
        if (parsedOk) {
          const sanitized = sanitizeJson(parsed);
          resultRecord.ok = status >= 200 && status < 300;
          resultRecord.itemCount = countItems(sanitized);
          resultRecord.pagination = findPaginationCaps(sanitized);
          resultRecord.topLevelKeys = topLevelKeys(sanitized);
          try {
            const schemaRows = scanSchema([sanitized]);
            resultRecord.timeFields = schemaRows
              .filter((row) => row.isTimeField)
              .slice(0, 40)
              .map((row) => row.path);
          } catch {
            resultRecord.timeFields = [];
          }
          const safeName = `layer2-${item.label}.json`.replace(/[^a-zA-Z0-9._-]/g, '_');
          const payload = {
            capturedAtUtc: resultRecord.capturedAtUtc,
            layer: 'layer2-browser-fetch',
            surface: item.surface,
            page: item.page,
            url: spec.url,
            method: resultRecord.method,
            status,
            contentType,
            requestHeaders: replayHeaders(spec.headers || {}),
            postData: spec.postData || null,
            payload: sanitized,
          };
          const filePath = path.join(sanitizedDir, safeName);
          pendingWrites.push(fs.writeFile(filePath, JSON.stringify(sanitizeJson(payload), null, 2), 'utf8'));
          resultRecord.sanitizedFile = `sanitized/${safeName}`;
        } else if (!check.blocked) {
          resultRecord.ok = false;
          resultRecord.error = resultRecord.error || (text ? 'non-JSON response' : 'empty response');
        }
        if (check.blocked) {
          summary.blockedEvents.push({
            layer: 'layer2',
            surface: item.surface,
            url: spec.url,
            status,
            reason: check.reason,
            capturedAtUtc: resultRecord.capturedAtUtc,
          });
        }
      } catch (err) {
        const check = detectBlockSignal({ error: err });
        resultRecord.blocked = check.blocked;
        resultRecord.blockReason = check.reason;
        resultRecord.error = err.message;
        summary.blockedEvents.push({
          layer: 'layer2',
          surface: item.surface,
          url: spec.url,
          status: 0,
          reason: check.reason,
          capturedAtUtc: resultRecord.capturedAtUtc,
        });
      }
      summary.layer2.results.push(resultRecord);
      if (epRec) {
        epRec.layer2Ok = Boolean(resultRecord.ok && !resultRecord.blocked);
        epRec.layer2Status = resultRecord.status;
        epRec.layer2Blocked = Boolean(resultRecord.blocked);
        if (resultRecord.sanitizedFile && !epRec.sampleFiles.includes(resultRecord.sanitizedFile)) {
          epRec.sampleFiles.push(resultRecord.sanitizedFile);
        }
      }
    }

    summary.layer1.endpoints = Array.from(endpointRecords.values()).map((ep) => sanitizeJson(ep));
  } catch (err) {
    summary.errors = summary.errors || [];
    summary.errors.push({ message: err.message, atUtc: nowIso() });
    throw err;
  } finally {
    if (workingTab && workingTab.targetId && client.ws && client.connected) {
      await client.closeWorkingTab(workingTab.targetId);
    }
    if (client.ws) {
      await client.close();
    }
    await Promise.allSettled(pendingWrites);
    summary.generatedAtUtc = nowIso();
    summary.networkCaptureCount = captures.length;
    try {
      await fs.mkdir(outDir, { recursive: true });
      await fs.writeFile(summaryPath, JSON.stringify(sanitizeJson(summary), null, 2), 'utf8');
    } catch (writeErr) {
      console.error(`[audit] Failed to write summary: ${writeErr.message}`);
    }
  }

  return summary;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node src/audit-noon.mjs [--port <cdpPort>] [--ws <ws://127.0.0.1:port/devtools/browser/...>] [--out-dir <dir>]\n' +
        'Requires Chrome 159 remote debugging enabled via chrome://inspect/#remote-debugging.',
    );
    process.exit(0);
  }
  runAudit(args)
    .then((summary) => {
      console.log(
        `[audit] Completed. Layer1 samples=${summary.layer1.samples.length}, endpoints=${summary.layer1.endpoints.length}, ` +
          `Layer2 results=${summary.layer2.results.length}, blockedEvents=${summary.blockedEvents.length}`,
      );
    })
    .catch((err) => {
      console.error(`[audit] Failed: ${err.message}`);
      process.exitCode = 1;
    });
}
