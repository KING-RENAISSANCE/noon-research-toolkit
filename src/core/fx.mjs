// Zero-Chrome, proxy-compliant FX rate module (Bank of China WHPJ + jsDelivr fallback).
// Pure module: never calls console.log and never touches Chrome/CDP.

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

import { ERROR_CODES, NoonToolError } from './errors.mjs';
import { resolveSite } from './site-registry.mjs';

const FX_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ALLOWED_FX_HOSTS = new Set(['www.boc.cn', 'cdn.jsdelivr.net']);

export const BOC_CURRENCY_MAP = Object.freeze({
  阿联酋迪拉姆: 'AED',
  沙特里亚尔: 'SAR',
  美元: 'USD',
  欧元: 'EUR',
  港币: 'HKD',
  港元: 'HKD',
  英镑: 'GBP',
  日元: 'JPY',
  新加坡元: 'SGD',
  澳大利亚元: 'AUD',
  加拿大元: 'CAD',
  瑞士法郎: 'CHF',
  韩国元: 'KRW',
  泰国铢: 'THB',
  土耳其里拉: 'TRY',
  卢布: 'RUB',
  印度卢比: 'INR',
  巴西里亚尔: 'BRL',
  南非兰特: 'ZAR',
  林吉特: 'MYR',
  新台币: 'TWD',
  澳门元: 'MOP',
  印尼卢比: 'IDR',
  菲律宾比索: 'PHP',
  新西兰元: 'NZD',
  瑞典克朗: 'SEK',
  挪威克朗: 'NOK',
  丹麦克朗: 'DKK',
});

const FX_SOURCES = new Set(['auto', 'boc', 'jsdelivr']);
const QUOTE_TYPES = new Set([
  'spot_sell',
  'spot_buy',
  'boc_conversion',
  'cash_sell',
  'cash_buy',
]);
const QUOTE_TYPE_FIELD = {
  spot_sell: 'spotSellPer100',
  spot_buy: 'spotBuyPer100',
  boc_conversion: 'bocConversionPer100',
  cash_sell: 'cashSellPer100',
  cash_buy: 'cashBuyPer100',
};
const ISO_CODE_RE = /^[A-Z]{3}$/;

function round6(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const n = Number(value);
  return Math.round((n + Number.EPSILON) * 1e6) / 1e6;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveFxProxy(proxyUrl) {
  return (
    proxyUrl ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    null
  );
}

function assertAllowedFxUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? ''));
  } catch (err) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid FX URL "${rawUrl}": ${err.message}`,
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Refusing non-HTTPS FX URL: ${parsed.href}`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_FX_HOSTS.has(hostname)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Refusing FX URL from disallowed host "${parsed.hostname}".`,
      'Only https://www.boc.cn and https://cdn.jsdelivr.net are allowed.',
    );
  }
  return parsed;
}

function openProxyTunnel(target, proxyUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    let proxy;
    try {
      proxy = new URL(String(proxyUrl));
    } catch (err) {
      reject(
        new NoonToolError(
          ERROR_CODES.INVALID_ARGS,
          `Invalid proxy URL "${proxyUrl}": ${err.message}`,
        ),
      );
      return;
    }
    const targetPort = target.port || 443;
    const proxyPort = proxy.port || (proxy.protocol === 'https:' ? 443 : 80);
    const connectHeaders = { Host: `${target.hostname}:${targetPort}` };
    if (proxy.username) {
      const user = decodeURIComponent(proxy.username);
      const pass = decodeURIComponent(proxy.password || '');
      connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
    }
    const transport = proxy.protocol === 'https:' ? https : http;
    const connectReq = transport.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: connectHeaders,
    });
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    connectReq.setTimeout(timeoutMs, () => {
      connectReq.destroy(new Error('Proxy CONNECT timeout'));
    });
    connectReq.on('error', (err) => {
      fail(
        new NoonToolError(
          ERROR_CODES.NETWORK_ERROR,
          `Proxy CONNECT failed for ${target.hostname}: ${err.message}`,
        ),
      );
    });
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(
          new NoonToolError(
            ERROR_CODES.UPSTREAM_HTTP_ERROR,
            `Proxy CONNECT to ${target.hostname}:${targetPort} returned HTTP ${res.statusCode}.`,
          ),
        );
        return;
      }
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      connectReq.setTimeout(0);
      resolve(socket);
    });
    connectReq.end();
  });
}

function decodeResponseBuffer(buffer, contentType) {
  const charsetMatch = String(contentType || '').match(/charset\s*=\s*([^;\s]+)/i);
  const charset = charsetMatch ? charsetMatch[1].replace(/['"]/g, '').toLowerCase() : 'utf-8';
  try {
    if (charset === 'gb2312' || charset === 'gbk' || charset === 'gb18030') {
      return new TextDecoder('gb18030').decode(buffer);
    }
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return buffer.toString('utf8');
  }
}

function requestFxText(targetUrl, { proxyUrl, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = assertAllowedFxUrl(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 10000;
    const headers = {
      'User-Agent': FX_USER_AGENT,
      Accept: 'text/html,application/json,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Connection: 'close',
    };
    const sendRequest = (tunnelSocket) => {
      let tlsSocket = null;
      const cleanupSockets = () => {
        try {
          if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
        } catch {
          // ignore
        }
        try {
          if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy();
        } catch {
          // ignore
        }
      };
      const options = {
        host: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers,
        agent: false,
      };
      if (tunnelSocket) {
        options.createConnection = () => {
          tlsSocket = tls.connect({
            socket: tunnelSocket,
            servername: target.hostname,
          });
          return tlsSocket;
        };
      }
      const req = https.request(options, (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > 8 * 1024 * 1024) {
            res.destroy();
            cleanupSockets();
            reject(
              new NoonToolError(
                ERROR_CODES.UPSTREAM_HTTP_ERROR,
                `FX response exceeded 8 MB safety limit for ${targetUrl}.`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => {
          cleanupSockets();
          reject(
            new NoonToolError(
              ERROR_CODES.NETWORK_ERROR,
              `FX response stream failed for ${targetUrl}: ${err?.message || err}`,
            ),
          );
        });
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const payload = {
            status: Number(res.statusCode) || 0,
            contentType: res.headers['content-type'] || null,
            headers: res.headers,
            text: decodeResponseBuffer(buffer, res.headers['content-type']),
            url: targetUrl,
          };
          cleanupSockets();
          resolve(payload);
        });
      });
      req.setTimeout(timeout, () => {
        req.destroy(new Error('Request timeout'));
        cleanupSockets();
      });
      req.on('error', (err) => {
        cleanupSockets();
        if (err instanceof NoonToolError) {
          reject(err);
          return;
        }
        reject(
          new NoonToolError(
            ERROR_CODES.NETWORK_ERROR,
            `FX request failed for ${targetUrl}: ${err?.message || err}`,
          ),
        );
      });
      req.end();
    };
    const resolvedProxy = resolveFxProxy(proxyUrl);
    if (!resolvedProxy) {
      sendRequest(null);
      return;
    }
    openProxyTunnel(target, resolvedProxy, timeout)
      .then((socket) => sendRequest(socket))
      .catch((err) => reject(err));
  });
}

function stripHtmlCell(text) {
  return String(text ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, code) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseBocNumber(text) {
  const cleaned = String(text ?? '').replace(/,/g, '').trim();
  if (!cleaned || cleaned === '-' || cleaned === '--' || cleaned === '—') return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

export function parseFxPair({ pair, base, quote, site } = {}) {
  let baseCode;
  let quoteCode;
  if (pair !== undefined && pair !== null && String(pair).trim() !== '') {
    const raw = String(pair).trim().toUpperCase();
    const matched =
      raw.match(/^([A-Z]{3})[/\-_]([A-Z]{3})$/) || raw.match(/^([A-Z]{3})([A-Z]{3})$/);
    if (!matched) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        `Invalid FX pair "${pair}". Use a 6-letter pair such as AED/CNY, AED-CNY, AED_CNY, or AEDCNY.`,
      );
    }
    baseCode = matched[1];
    quoteCode = matched[2];
  } else if (base !== undefined && base !== null && String(base).trim() !== '') {
    baseCode = String(base).trim().toUpperCase();
    quoteCode =
      quote !== undefined && quote !== null && String(quote).trim() !== ''
        ? String(quote).trim().toUpperCase()
        : 'CNY';
  } else if (site !== undefined && site !== null && String(site).trim() !== '') {
    baseCode = resolveSite(site).currency;
    quoteCode =
      quote !== undefined && quote !== null && String(quote).trim() !== ''
        ? String(quote).trim().toUpperCase()
        : 'CNY';
  } else {
    baseCode = 'AED';
    quoteCode = 'CNY';
  }
  if (!ISO_CODE_RE.test(baseCode) || !ISO_CODE_RE.test(quoteCode)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid FX currency code in pair "${baseCode}/${quoteCode}". Use 3-letter ISO-like codes.`,
    );
  }
  return { pair: `${baseCode}/${quoteCode}`, base: baseCode, quote: quoteCode };
}

export function parseBocWhpjHtml(html) {
  const out = new Map();
  const rowRe = /<tr[\s\S]*?<\/tr>/gi;
  const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
  const rows = String(html ?? '').match(rowRe) || [];
  for (const rowHtml of rows) {
    const cells = [];
    let cellMatch;
    cellRe.lastIndex = 0;
    while ((cellMatch = cellRe.exec(rowHtml)) !== null) {
      cells.push(stripHtmlCell(cellMatch[1]));
    }
    if (cells.length < 7) continue;
    const currencyNameRaw = cells[0].replace(/[\s\u00a0*]+/g, '');
    if (!currencyNameRaw) continue;
    const code =
      BOC_CURRENCY_MAP[cells[0]] ||
      BOC_CURRENCY_MAP[currencyNameRaw] ||
      BOC_CURRENCY_MAP[currencyNameRaw.replace(/[（(].*?[）)]/g, '')];
    if (!code) continue;
    const spotBuyPer100 = parseBocNumber(cells[1]);
    const cashBuyPer100 = parseBocNumber(cells[2]);
    const spotSellPer100 = parseBocNumber(cells[3]);
    const cashSellPer100 = parseBocNumber(cells[4]);
    const bocConversionPer100 = parseBocNumber(cells[5]);
    const tail = cells.slice(6).filter(Boolean);
    let publishedAt = null;
    if (tail.length === 1) {
      publishedAt = tail[0];
    } else if (tail.length > 1) {
      const dateCell = tail.find((c) => /\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}/.test(c));
      const timeCell = tail.find((c) => /\d{1,2}:\d{2}/.test(c));
      if (dateCell && /\d{1,2}:\d{2}/.test(dateCell)) {
        publishedAt = dateCell;
      } else if (dateCell && timeCell && dateCell !== timeCell) {
        publishedAt = `${dateCell} ${timeCell}`;
      } else {
        const unique = [];
        for (const cell of tail) {
          if (!unique.includes(cell)) unique.push(cell);
        }
        publishedAt = unique.join(' ');
      }
    }
    out.set(code, {
      code,
      currencyNameZh: cells[0],
      spotBuyPer100,
      cashBuyPer100,
      spotSellPer100,
      cashSellPer100,
      bocConversionPer100,
      publishedAt,
    });
  }
  return out;
}

function normalizeFetchResult(result, url) {
  if (typeof result === 'string') return { status: 200, text: result, url };
  if (result && typeof result === 'object') {
    const status = Number(result.status ?? result.statusCode ?? 200);
    const text =
      typeof result.text === 'string'
        ? result.text
        : typeof result.body === 'string'
          ? result.body
          : result.body
            ? String(result.body)
            : '';
    return { status, text, url: result.url || url };
  }
  return { status: 200, text: String(result ?? ''), url };
}

async function loadFxText(url, { proxyUrl, timeoutMs, fetchTextImpl }) {
  let response;
  if (typeof fetchTextImpl === 'function') {
    const injected = await fetchTextImpl(url, { proxyUrl, timeoutMs });
    response = normalizeFetchResult(injected, url);
  } else {
    response = await requestFxText(url, { proxyUrl, timeoutMs });
  }
  if (response.status === 403 || response.status === 429) {
    throw new NoonToolError(
      ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
      `FX source blocked request with HTTP ${response.status} for ${url}.`,
      'Stop immediately (0 retries), verify network/proxy manually, and retry later.',
      { status: response.status, url },
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw new NoonToolError(
      ERROR_CODES.UPSTREAM_HTTP_ERROR,
      `FX source responded HTTP ${response.status} for ${url}.`,
      null,
      { status: response.status, url, snippet: String(response.text ?? '').slice(0, 300) },
    );
  }
  return response.text;
}

function buildBocQuotes(entry) {
  const per1 = (value) =>
    value === null || value === undefined ? null : round6(Number(value) / 100);
  return {
    spotBuyPer100: entry.spotBuyPer100,
    cashBuyPer100: entry.cashBuyPer100,
    spotSellPer100: entry.spotSellPer100,
    cashSellPer100: entry.cashSellPer100,
    bocConversionPer100: entry.bocConversionPer100,
    spotBuy: per1(entry.spotBuyPer100),
    spotBuyPer1: per1(entry.spotBuyPer100),
    cashBuy: per1(entry.cashBuyPer100),
    cashBuyPer1: per1(entry.cashBuyPer100),
    spotSell: per1(entry.spotSellPer100),
    spotSellPer1: per1(entry.spotSellPer100),
    cashSell: per1(entry.cashSellPer100),
    cashSellPer1: per1(entry.cashSellPer100),
    bocConversion: per1(entry.bocConversionPer100),
    bocConversionPer1: per1(entry.bocConversionPer100),
    publishedAt: entry.publishedAt,
    currencyNameZh: entry.currencyNameZh,
  };
}

async function fetchJsdelivrRate({
  base,
  quote,
  proxyUrl,
  timeoutMs,
  fetchTextImpl,
  fallbackFrom,
  fallbackReason,
}) {
  const url = `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/${base.toLowerCase()}.json`;
  const text = await loadFxText(url, { proxyUrl, timeoutMs, fetchTextImpl });
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new NoonToolError(
      ERROR_CODES.UPSTREAM_HTTP_ERROR,
      `jsDelivr currency API did not return valid JSON for ${url}: ${err.message}`,
    );
  }
  const baseTable = isPlainObject(json) ? json[base.toLowerCase()] : null;
  const rateRaw = isPlainObject(baseTable) ? baseTable[quote.toLowerCase()] : null;
  const rate = Number(rateRaw);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new NoonToolError(
      ERROR_CODES.UPSTREAM_HTTP_ERROR,
      `jsDelivr currency API has no ${base}/${quote} rate.`,
      'Check the currency codes or pass an explicit --pair / --source boc.',
      { pair: `${base}/${quote}`, url },
    );
  }
  const payload = {
    pair: `${base}/${quote}`,
    base,
    quote,
    rate,
    inverseRate: round6(1 / rate),
    quoteType: 'mid_market',
    source: 'jsdelivr',
    sourceUrl: url,
    publishedAt: json?.date ?? null,
    bocQuotes: null,
    fetchedAtUtc: new Date().toISOString(),
  };
  if (fallbackFrom) payload.fallbackFrom = fallbackFrom;
  if (fallbackReason) payload.fallbackReason = fallbackReason;
  return payload;
}

export async function fetchFxRate({
  pair,
  base,
  quote,
  site,
  source = 'auto',
  quoteType = 'spot_sell',
  proxyUrl,
  timeoutMs = 10000,
  fetchTextImpl,
} = {}) {
  const sourceValue = String(source ?? 'auto').trim().toLowerCase();
  if (!FX_SOURCES.has(sourceValue)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid FX source "${source}". Use auto, boc, or jsdelivr.`,
    );
  }
  const quoteTypeValue = String(quoteType ?? 'spot_sell').trim().toLowerCase();
  if (!QUOTE_TYPES.has(quoteTypeValue)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid FX quote type "${quoteType}". Use spot_sell, spot_buy, boc_conversion, cash_sell, or cash_buy.`,
    );
  }
  const parsed = parseFxPair({ pair, base, quote, site });
  if (parsed.base === parsed.quote) {
    return {
      pair: parsed.pair,
      base: parsed.base,
      quote: parsed.quote,
      rate: 1,
      inverseRate: 1,
      quoteType: 'identity',
      source: 'identity',
      sourceUrl: null,
      publishedAt: null,
      bocQuotes: null,
      fetchedAtUtc: new Date().toISOString(),
    };
  }
  const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 10000;
  const useBoc =
    sourceValue === 'boc' ||
    (sourceValue === 'auto' && (parsed.quote === 'CNY' || parsed.base === 'CNY'));
  if (useBoc) {
    const isQuoteCny = parsed.quote === 'CNY';
    const isBaseCny = parsed.base === 'CNY';
    if (!isQuoteCny && !isBaseCny) {
      if (sourceValue === 'boc') {
        throw new NoonToolError(
          ERROR_CODES.INVALID_ARGS,
          `BOC WHPJ only provides CNY-based quotes; cannot resolve ${parsed.pair} with --source boc.`,
          'Use --source auto or --source jsdelivr for cross-currency pairs.',
        );
      }
    }
    const bocUrl = 'https://www.boc.cn/sourcedb/whpj/';
    const html = await loadFxText(bocUrl, {
      proxyUrl,
      timeoutMs: effectiveTimeout,
      fetchTextImpl,
    });
    const quotes = parseBocWhpjHtml(html);
    const foreignCode = isQuoteCny ? parsed.base : parsed.quote;
    const entry = quotes.get(foreignCode);
    if (entry) {
      let per100 = entry[QUOTE_TYPE_FIELD[quoteTypeValue]];
      if (per100 === null || per100 === undefined) {
        per100 =
          entry.spotSellPer100 ?? entry.bocConversionPer100 ?? entry.spotBuyPer100 ?? null;
      }
      if (per100 === null || per100 === undefined || !(Number(per100) > 0)) {
        throw new NoonToolError(
          ERROR_CODES.UPSTREAM_HTTP_ERROR,
          `BOC WHPJ quote for ${foreignCode} has no usable per-100 rate.`,
          null,
          { pair: parsed.pair, currency: foreignCode, bocUrl },
        );
      }
      const rate = isQuoteCny
        ? round6(Number(per100) / 100)
        : round6(100 / Number(per100));
      const inverseRate = isQuoteCny
        ? round6(1 / rate)
        : round6(Number(per100) / 100);
      return {
        pair: parsed.pair,
        base: parsed.base,
        quote: parsed.quote,
        rate,
        inverseRate,
        quoteType: quoteTypeValue,
        source: 'boc',
        sourceUrl: bocUrl,
        publishedAt: entry.publishedAt,
        currencyCode: foreignCode,
        currencyNameZh: entry.currencyNameZh,
        bocQuotes: buildBocQuotes(entry),
        fetchedAtUtc: new Date().toISOString(),
      };
    }
    if (sourceValue === 'boc') {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        `Currency ${foreignCode} is not listed on BOC WHPJ; cannot resolve ${parsed.pair} with --source boc.`,
        'Use --source auto to fall back to jsDelivr, or pass --source jsdelivr.',
        { pair: parsed.pair, currency: foreignCode, bocUrl },
      );
    }
    return fetchJsdelivrRate({
      base: parsed.base,
      quote: parsed.quote,
      proxyUrl,
      timeoutMs: effectiveTimeout,
      fetchTextImpl,
      fallbackFrom: 'boc',
      fallbackReason: 'currency_not_listed_on_boc',
    });
  }
  return fetchJsdelivrRate({
    base: parsed.base,
    quote: parsed.quote,
    proxyUrl,
    timeoutMs: effectiveTimeout,
    fetchTextImpl,
  });
}
