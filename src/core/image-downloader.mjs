// Proxy-compliant, resumable Noon CDN image downloader with optional ExcelJS thumbnail workbook.
// Pure module: never calls console.log.

import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import ExcelJS from 'exceljs';

import { ERROR_CODES, NoonToolError } from './errors.mjs';

function emitProgress(onProgress, event) {
  if (typeof onProgress !== 'function') return;
  try {
    const result = onProgress(event);
    if (result && typeof result.then === 'function') {
      result.catch(() => {});
    }
  } catch {
    // progress callbacks must never break a download
  }
}

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const IMAGE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IMAGE_ACCEPT_HEADER = 'image/jpeg,image/png,*/*;q=0.8';
const IMAGE_REFERER = 'https://www.noon.com/';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const EXISTING_EXTENSIONS = ['jpg', 'png', 'webp', 'avif'];
const IMAGE_HEADER_ALIASES = new Set([
  'image_url',
  'imageurl',
  'image_urls',
  'imageurls',
  'images',
]);
const XLSX_PRODUCT_COLUMNS = [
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
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toNumberOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const cleaned = value.replace(/[^0-9.-]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function normalizeKey(key) {
  return String(key ?? '')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function readField(entry, aliases) {
  if (!isPlainObject(entry)) return undefined;
  for (const alias of aliases) {
    if (
      Object.prototype.hasOwnProperty.call(entry, alias) &&
      entry[alias] !== undefined &&
      entry[alias] !== null &&
      entry[alias] !== ''
    ) {
      return entry[alias];
    }
  }
  const normalizedAliases = new Set(aliases.map(normalizeKey));
  for (const [key, value] of Object.entries(entry)) {
    if (!normalizedAliases.has(normalizeKey(key))) continue;
    if (value === undefined || value === null || value === '') continue;
    return value;
  }
  return undefined;
}

function cellText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) {
      return value.richText.map((part) => String(part?.text ?? '')).join('');
    }
    if (value.text !== undefined) return cellText(value.text);
    if (value.result !== undefined) return cellText(value.result);
    if (value.hyperlink !== undefined && value.text === undefined) return String(value.hyperlink);
  }
  return String(value);
}

function isImageHeader(value) {
  const normalized = normalizeKey(value);
  return IMAGE_HEADER_ALIASES.has(normalized);
}

export function assertAllowedImageUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? ''));
  } catch (err) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid image URL "${rawUrl}": ${err.message}`,
      'Pass a full https URL hosted on noon.com or nooncdn.com.',
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Refusing non-HTTPS image URL: ${parsed.href}`,
      'Only https:// URLs on noon.com or nooncdn.com are allowed.',
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!/(^|\.)nooncdn\.com$/i.test(hostname) && !/(^|\.)noon\.com$/i.test(hostname)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Refusing image URL from disallowed host "${parsed.hostname}".`,
      'Only noon.com and nooncdn.com hosts are allowed.',
    );
  }
  return parsed;
}

export function detectImageFormat(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { format: 'jpg', excelExtension: 'jpeg', excelCompatible: true };
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { format: 'png', excelExtension: 'png', excelCompatible: true };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { format: 'webp', excelExtension: null, excelCompatible: false };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(4, 8).toString('ascii') === 'ftyp' &&
    /avif|avis/i.test(buf.subarray(8, 16).toString('ascii'))
  ) {
    return { format: 'avif', excelExtension: null, excelCompatible: false };
  }
  return { format: 'bin', excelExtension: null, excelCompatible: false };
}

function isNoProxyHost(hostname, noProxyRaw) {
  if (!noProxyRaw) return false;
  const host = String(hostname || '').toLowerCase();
  for (const rawEntry of String(noProxyRaw).split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const bare = entry.replace(/^\./, '').split(':')[0];
    if (!bare) continue;
    if (host === bare || host.endsWith(`.${bare}`)) return true;
  }
  return false;
}

function resolveImageProxy(proxyUrl) {
  return (
    proxyUrl ??
    process.env.NOON_PROXY_URL ??
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy ??
    null
  );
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

function requestDirect(targetUrl, headers, timeoutMs, tunnelSocket = null) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = assertAllowedImageUrl(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const options = {
      host: target.hostname,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: { ...headers, Connection: 'close' },
      agent: false,
    };
    if (tunnelSocket) {
      options.createConnection = () =>
        tls.connect({
          socket: tunnelSocket,
          servername: target.hostname,
        });
    }
    const req = https.request(options);
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (err instanceof NoonToolError) {
        reject(err);
        return;
      }
      reject(
        new NoonToolError(
          ERROR_CODES.NETWORK_ERROR,
          `Image download failed for ${targetUrl}: ${err?.message || err}`,
        ),
      );
    };
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Request timeout'));
    });
    req.on('error', fail);
    req.on('response', (res) => {
      if (settled) {
        res.resume();
        return;
      }
      settled = true;
      resolve({ res, targetUrl });
    });
    req.end();
  });
}

async function requestImageOnce(targetUrl, headers, { proxyUrl, timeoutMs }) {
  const target = assertAllowedImageUrl(targetUrl);
  const resolvedProxy = resolveImageProxy(proxyUrl);
  const noProxy = process.env.NO_PROXY ?? process.env.no_proxy ?? '';
  const shouldUseProxy =
    Boolean(resolvedProxy) && !isNoProxyHost(target.hostname, noProxy);
  if (!shouldUseProxy) {
    return requestDirect(targetUrl, headers, timeoutMs, null);
  }
  const socket = await openProxyTunnel(target, resolvedProxy, timeoutMs);
  return requestDirect(targetUrl, headers, timeoutMs, socket);
}

function readResponseBuffer(res, targetUrl) {
  return new Promise((resolve, reject) => {
    const declaredLength = Number(res.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
      res.destroy();
      reject(
        new NoonToolError(
          ERROR_CODES.UPSTREAM_HTTP_ERROR,
          `Image exceeds 25 MB safety limit for ${targetUrl}.`,
        ),
      );
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    res.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_IMAGE_BYTES) {
        res.destroy();
        fail(
          new NoonToolError(
            ERROR_CODES.UPSTREAM_HTTP_ERROR,
            `Image exceeds 25 MB safety limit for ${targetUrl}.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    res.on('error', (err) => {
      if (err instanceof NoonToolError) fail(err);
      else
        fail(
          new NoonToolError(
            ERROR_CODES.NETWORK_ERROR,
            `Image stream failed for ${targetUrl}: ${err?.message || err}`,
          ),
        );
    });
    res.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
  });
}

export async function fetchImageBuffer(
  imageUrl,
  { proxyUrl, timeoutMs = 20000, maxRedirects = 3 } = {},
) {
  assertAllowedImageUrl(imageUrl);
  const headers = {
    'User-Agent': IMAGE_USER_AGENT,
    Accept: IMAGE_ACCEPT_HEADER,
    Referer: IMAGE_REFERER,
  };
  const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 20000;
  const redirectBudget = Number.isInteger(Number(maxRedirects)) && Number(maxRedirects) >= 0
    ? Number(maxRedirects)
    : 3;

  const perform = async (currentUrl, redirectsLeft) => {
    const { res, targetUrl } = await requestImageOnce(currentUrl, headers, {
      proxyUrl,
      timeoutMs: timeout,
    });
    const status = Number(res.statusCode) || 0;
    if (status === 403 || status === 429) {
      res.resume();
      throw new NoonToolError(
        ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
        `Noon CDN blocked image download with HTTP ${status} for ${currentUrl}.`,
        'Stop immediately (0 retries), verify manually in the isolated Chrome window, and resume later.',
        { status, url: currentUrl },
      );
    }
    if (REDIRECT_STATUSES.has(status)) {
      const location = res.headers.location;
      res.resume();
      if (!location) {
        throw new NoonToolError(
          ERROR_CODES.UPSTREAM_HTTP_ERROR,
          `Image redirect HTTP ${status} without Location for ${currentUrl}.`,
        );
      }
      if (redirectsLeft <= 0) {
        throw new NoonToolError(
          ERROR_CODES.UPSTREAM_HTTP_ERROR,
          `Too many image redirects while downloading ${imageUrl}.`,
        );
      }
      const nextUrl = new URL(String(location), targetUrl).toString();
      assertAllowedImageUrl(nextUrl);
      return perform(nextUrl, redirectsLeft - 1);
    }
    if (status < 200 || status >= 300) {
      res.resume();
      throw new NoonToolError(
        ERROR_CODES.UPSTREAM_HTTP_ERROR,
        `Image download returned HTTP ${status} for ${currentUrl}.`,
        null,
        { status, url: currentUrl },
      );
    }
    const buffer = await readResponseBuffer(res, targetUrl);
    return {
      buffer,
      status,
      contentType: res.headers['content-type'] || null,
      finalUrl: targetUrl,
    };
  };

  const result = await perform(String(imageUrl), redirectBudget);
  return { ...result, formatInfo: detectImageFormat(result.buffer) };
}

function parseCsvRows(text) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else if (ch === '\r') {
      // ignore CR; LF terminates the row
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows
    .map((cells) => cells.map((cell) => cell.trim()))
    .filter((cells) => cells.some((cell) => cell !== ''));
}

function unwrapJsonEntries(root) {
  if (Array.isArray(root)) return root;
  if (!isPlainObject(root)) return [];
  for (const key of ['items', 'rows', 'winners']) {
    if (Array.isArray(root[key])) return root[key];
  }
  if (root.data !== undefined) {
    if (Array.isArray(root.data)) return root.data;
    if (isPlainObject(root.data)) {
      for (const key of ['items', 'rows', 'winners', 'products']) {
        if (Array.isArray(root.data[key])) return root.data[key];
      }
      return [root.data];
    }
  }
  return [root];
}

async function readCsvEntries(inputPath) {
  const text = await fs.readFile(inputPath, 'utf8');
  const rows = parseCsvRows(text);
  if (!rows.length) return [];
  const headers = rows[0];
  const entries = [];
  for (const cells of rows.slice(1)) {
    if (!cells.some((cell) => cell !== '')) continue;
    const entry = {};
    for (let i = 0; i < headers.length; i += 1) {
      entry[headers[i]] = cells[i] ?? '';
    }
    entries.push(entry);
  }
  return entries;
}

async function readXlsxEntries(inputPath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(inputPath);
  for (const worksheet of workbook.worksheets) {
    const headerRow = worksheet.getRow(1);
    const columnCount = Math.max(headerRow.cellCount || 0, headerRow.values?.length ? headerRow.values.length - 1 : 0);
    const headers = [];
    let imageColumnIndex = -1;
    for (let col = 1; col <= columnCount; col += 1) {
      const header = cellText(headerRow.getCell(col).value).trim();
      headers.push(header);
      if (imageColumnIndex === -1 && isImageHeader(header)) imageColumnIndex = col;
    }
    if (imageColumnIndex === -1) continue;
    const entries = [];
    for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
      const row = worksheet.getRow(rowNumber);
      const entry = {};
      let hasContent = false;
      for (let col = 1; col <= headers.length; col += 1) {
        const header = headers[col - 1];
        if (!header) continue;
        const text = cellText(row.getCell(col).value).trim();
        entry[header] = text;
        if (text !== '') hasContent = true;
      }
      if (hasContent) entries.push(entry);
    }
    return entries;
  }
  return [];
}

function extractImageUrls(entry) {
  const urls = [];
  const addValue = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) addValue(item);
      return;
    }
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const parts = trimmed
      .split(/[;|\r\n]+|,\s*(?=https?:\/\/)/)
      .map((part) => part.trim())
      .filter(Boolean);
    for (const part of parts.length ? parts : [trimmed]) {
      if (!urls.includes(part)) urls.push(part);
    }
  };
  addValue(readField(entry, ['image_url', 'imageUrl', 'image']));
  addValue(readField(entry, ['images']));
  addValue(readField(entry, ['image_urls', 'imageUrls']));
  return urls;
}

function safeFileBaseFor(sku, fallbackIndex) {
  const raw = String(sku ?? '').trim();
  let base = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  if (!base || base === '.' || base === '..') base = `product_${fallbackIndex}`;
  return base;
}

function buildMetaRow(entry, sku) {
  const brandRaw = readField(entry, ['brand']);
  const brandCanonical = readField(entry, ['brand_canonical', 'brandCanonical']);
  const brand = brandRaw === undefined ? null : String(brandRaw).trim() || null;
  const effectivePriceRaw = readField(entry, [
    'effective_price',
    'effectivePrice',
    'sale_price',
    'salePrice',
    'price',
  ]);
  const priceRaw = readField(entry, ['price']);
  const ratingValueRaw = readField(entry, ['rating_value', 'ratingValue']);
  const ratingCountRaw = readField(entry, ['rating_count', 'ratingCount']);
  const bsrRaw = readField(entry, ['best_seller_rank', 'bestSellerRank', 'bsr']);
  const productUrlRaw = readField(entry, [
    'product_url',
    'productUrl',
    'pdp_url',
    'pdpUrl',
    'url',
  ]);
  const nameRaw = readField(entry, ['name', 'product_title', 'productTitle', 'title']);
  const brandCanonicalText =
    brandCanonical === undefined ? brand : String(brandCanonical).trim() || brand;
  return {
    sku: sku ?? null,
    name: nameRaw === undefined ? null : String(nameRaw),
    brand,
    brand_canonical: brandCanonicalText ?? null,
    effective_price: toNumberOrNull(effectivePriceRaw),
    price: toNumberOrNull(priceRaw),
    rating_value: toNumberOrNull(ratingValueRaw),
    rating_count: toNumberOrNull(ratingCountRaw),
    best_seller_rank:
      bsrRaw === undefined || bsrRaw === null || String(bsrRaw).trim() === ''
        ? null
        : String(bsrRaw).trim(),
    product_url:
      productUrlRaw === undefined || productUrlRaw === null || String(productUrlRaw).trim() === ''
        ? null
        : String(productUrlRaw).trim(),
  };
}

function buildTargetsFromEntries(entries, allImages) {
  const targets = [];
  const seen = new Set();
  let entryCounter = 0;
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    entryCounter += 1;
    const skuRaw = readField(entry, [
      'sku',
      'catalog_sku',
      'catalogSku',
      'product_sku',
      'productSku',
    ]);
    const sku =
      skuRaw === undefined || skuRaw === null || String(skuRaw).trim() === ''
        ? null
        : String(skuRaw).trim();
    const safeFileBase = safeFileBaseFor(sku, entryCounter);
    const metaRow = buildMetaRow(entry, sku);
    const uniqueUrls = extractImageUrls(entry);
    const urlsToUse = allImages ? uniqueUrls : uniqueUrls.slice(0, 1);
    for (let i = 0; i < urlsToUse.length; i += 1) {
      const imageUrl = urlsToUse[i];
      const dedupeKey = `${sku ?? ''}::${imageUrl}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      targets.push({
        sku,
        safeFileBase,
        index: i + 1,
        imageUrl,
        metaRow,
      });
    }
  }
  return targets;
}

export async function extractImageTargets({ inputPath, items, allImages = false } = {}) {
  let entries = [];
  if (Array.isArray(items)) {
    entries = items;
  } else if (inputPath !== undefined && inputPath !== null && String(inputPath).trim() !== '') {
    const rawPath = String(inputPath).trim();
    const ext = path.extname(rawPath).toLowerCase().replace(/^\./, '');
    try {
      if (ext === 'json') {
        const text = await fs.readFile(rawPath, 'utf8');
        let root;
        try {
          root = JSON.parse(text);
        } catch (err) {
          throw new NoonToolError(
            ERROR_CODES.INVALID_ARGS,
            `Invalid JSON input "${rawPath}": ${err.message}`,
          );
        }
        entries = unwrapJsonEntries(root);
      } else if (ext === 'csv') {
        entries = await readCsvEntries(rawPath);
      } else if (ext === 'xlsx') {
        entries = await readXlsxEntries(rawPath);
      } else {
        throw new NoonToolError(
          ERROR_CODES.INVALID_ARGS,
          `Unsupported image input format ".${ext || 'unknown'}" for "${rawPath}".`,
          'Use a .json, .csv, or .xlsx file.',
        );
      }
    } catch (err) {
      if (err instanceof NoonToolError) throw err;
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        `Unable to read image input "${rawPath}": ${err?.message || err}`,
      );
    }
  }
  return buildTargetsFromEntries(entries, Boolean(allImages));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isWafError(err) {
  return Boolean(err) && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED;
}

async function findExistingImage(outDir, baseName) {
  for (const ext of EXISTING_EXTENSIONS) {
    const candidate = path.join(outDir, `${baseName}.${ext}`);
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile() || stat.size <= 0) continue;
      const buffer = await fs.readFile(candidate);
      if (!buffer.length) continue;
      return { filePath: candidate, ext, buffer, bytes: buffer.length };
    } catch {
      // try next extension
    }
  }
  return null;
}

async function writeFileAtomic(filePath, buffer, overwrite) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  await fs.writeFile(tmpPath, buffer);
  try {
    if (overwrite) {
      await fs.rm(filePath, { force: true });
    }
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    try {
      await fs.rm(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function aggregateResults(results) {
  let downloadedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let excelCompatibleCount = 0;
  for (const result of results) {
    if (!result) continue;
    if (result.status === 'downloaded') downloadedCount += 1;
    else if (result.status === 'skipped_existing') skippedCount += 1;
    else if (result.status === 'failed') failedCount += 1;
    if (result.status !== 'failed' && result.excelCompatible === true) {
      excelCompatibleCount += 1;
    }
  }
  return { downloadedCount, skippedCount, failedCount, excelCompatibleCount };
}

function buildManifest({ outDir, totalRequested, results }) {
  const counts = aggregateResults(results);
  return {
    generatedAtUtc: new Date().toISOString(),
    outDir,
    totalRequested,
    ...counts,
    results,
  };
}

async function writeManifest(outDir, manifestPath, manifest) {
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
}

function styleHeaderRow(sheet) {
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1F4E79' },
  };
  header.alignment = { vertical: 'middle', horizontal: 'center' };
  header.height = 20;
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
}

async function writeThumbnailWorkbook(embedXlsxPath, results, meta) {
  const resolved = path.resolve(String(embedXlsxPath));
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'noon-research-toolkit';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Products');
  sheet.columns = [
    { header: 'thumbnail', key: 'thumbnail', width: 14 },
    { header: 'sku', key: 'sku', width: 18 },
    { header: 'name', key: 'name', width: 42 },
    { header: 'brand', key: 'brand', width: 18 },
    { header: 'effective_price', key: 'effective_price', width: 16 },
    { header: 'rating_value', key: 'rating_value', width: 14 },
    { header: 'rating_count', key: 'rating_count', width: 14 },
    { header: 'best_seller_rank', key: 'best_seller_rank', width: 18 },
    { header: 'product_url', key: 'product_url', width: 44 },
    { header: 'image_file', key: 'image_file', width: 28 },
    { header: 'image_format', key: 'image_format', width: 14 },
  ];
  styleHeaderRow(sheet);
  sheet.getColumn('thumbnail').width = 14;

  for (const result of results) {
    if (!result || result.status === 'failed') continue;
    const metaRow = isPlainObject(result.metaRow) ? result.metaRow : {};
    const row = sheet.addRow({
      thumbnail: null,
      sku: result.sku ?? metaRow.sku ?? null,
      name: metaRow.name ?? null,
      brand: metaRow.brand_canonical ?? metaRow.brand ?? null,
      effective_price: metaRow.effective_price ?? null,
      rating_value: metaRow.rating_value ?? null,
      rating_count: metaRow.rating_count ?? null,
      best_seller_rank: metaRow.best_seller_rank ?? null,
      product_url: metaRow.product_url ?? null,
      image_file: result.filePath ? path.basename(result.filePath) : null,
      image_format: result.format ?? null,
    });
    const extension =
      result.format === 'jpg' ? 'jpeg' : result.format === 'png' ? 'png' : null;
    if (result.excelCompatible && extension && result.filePath) {
      try {
        await fs.access(result.filePath);
        const imageId = workbook.addImage({
          filename: result.filePath,
          extension,
        });
        sheet.addImage(imageId, {
          tl: { col: 0.1, row: row.number - 1 + 0.1 },
          ext: { width: 76, height: 76 },
        });
        row.height = 65;
      } catch {
        // Skip embedding if the file vanished between download and workbook write.
      }
    }
  }

  const metaSheet = workbook.addWorksheet('Meta');
  metaSheet.columns = [
    { header: 'field', key: 'field', width: 28 },
    { header: 'value', key: 'value', width: 72 },
  ];
  styleHeaderRow(metaSheet);
  for (const [field, value] of Object.entries(meta || {})) {
    let rendered = value;
    if (value === null || value === undefined) rendered = '';
    else if (typeof value === 'object') rendered = JSON.stringify(value);
    metaSheet.addRow({ field, value: rendered });
  }
  await workbook.xlsx.writeFile(resolved);
  return resolved;
}

export async function downloadProductImages({
  inputPath,
  items,
  outDir,
  limit,
  intervalMs = 300,
  overwrite = false,
  allImages = false,
  embedXlsxPath = null,
  proxyUrl,
  fetcher,
  onProgress,
} = {}) {
  if (outDir === undefined || outDir === null || String(outDir).trim() === '') {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      'outDir is required for image download.',
      'Pass --out-dir <dir> (CLI) or outDir (MCP).',
    );
  }
  const resolvedOutDir = path.resolve(String(outDir));
  let targets = await extractImageTargets({ inputPath, items, allImages });
  if (limit !== undefined && limit !== null) {
    const maxTargets = Number(limit);
    if (!Number.isInteger(maxTargets) || maxTargets < 1) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        `Invalid image limit ${limit}. Must be a positive integer.`,
      );
    }
    targets = targets.slice(0, maxTargets);
  }
  if (!targets.length) {
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'No image URLs found in input.');
  }
  await fs.mkdir(resolvedOutDir, { recursive: true });
  const manifestPath = path.join(resolvedOutDir, 'manifest.json');
  const delayMs = Math.max(100, Number(intervalMs) || 300);
  const downloader = typeof fetcher === 'function' ? fetcher : fetchImageBuffer;
  const results = [];
  let lastDownloadAt = 0;
  const startedAt = Date.now();
  let downloadedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const target of targets) {
    const baseName =
      target.index > 1 ? `${target.safeFileBase}_${target.index}` : target.safeFileBase;
    if (!overwrite) {
      const existing = await findExistingImage(resolvedOutDir, baseName);
      if (existing) {
        const formatInfo = detectImageFormat(existing.buffer);
        const format = formatInfo.format === 'bin' ? existing.ext : formatInfo.format;
        results.push({
          sku: target.sku,
          index: target.index,
          imageUrl: target.imageUrl,
          status: 'skipped_existing',
          filePath: existing.filePath,
          format,
          bytes: existing.bytes,
          excelCompatible: formatInfo.excelCompatible,
          metaRow: target.metaRow,
        });
        skippedCount += 1;
        emitProgress(onProgress, {
          stage: 'images',
          completed: results.length,
          total: targets.length,
          succeeded: downloadedCount,
          resumed: skippedCount,
          failed: failedCount,
          sku: target.sku,
          elapsedMs: Date.now() - startedAt,
          message: `skipped_existing ${target.sku ?? ''}`.trim(),
        });
        continue;
      }
    }

    if (lastDownloadAt > 0) {
      const elapsed = Date.now() - lastDownloadAt;
      if (elapsed < delayMs) {
        await sleep(delayMs - elapsed);
      }
    }
    lastDownloadAt = Date.now();
    try {
      const fetched = await downloader(target.imageUrl, { proxyUrl });
      if (fetched?.status === 403 || fetched?.status === 429) {
        throw new NoonToolError(
          ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
          `Noon CDN blocked image download with HTTP ${fetched.status} for ${target.imageUrl}.`,
          'Stop immediately (0 retries), verify manually in the isolated Chrome window, and resume later.',
          { status: fetched.status, url: target.imageUrl },
        );
      }
      const buffer = Buffer.isBuffer(fetched) ? fetched : fetched?.buffer;
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error(`Empty image response for ${target.imageUrl}`);
      }
      const formatInfo =
        isPlainObject(fetched?.formatInfo) && fetched.formatInfo.format
          ? fetched.formatInfo
          : detectImageFormat(buffer);
      const format = formatInfo.format;
      if (!['jpg', 'png', 'webp', 'avif'].includes(format)) {
        throw new Error(`Unsupported image format "${format}" for ${target.imageUrl}`);
      }
      const filePath = path.join(resolvedOutDir, `${baseName}.${format}`);
      await writeFileAtomic(filePath, buffer, Boolean(overwrite));
      results.push({
        sku: target.sku,
        index: target.index,
        imageUrl: target.imageUrl,
        status: 'downloaded',
        filePath,
        format,
        bytes: buffer.length,
        excelCompatible: Boolean(formatInfo.excelCompatible),
        metaRow: target.metaRow,
      });
      downloadedCount += 1;
      emitProgress(onProgress, {
        stage: 'images',
        completed: results.length,
        total: targets.length,
        succeeded: downloadedCount,
        resumed: skippedCount,
        failed: failedCount,
        sku: target.sku,
        elapsedMs: Date.now() - startedAt,
        message: `downloaded ${target.sku ?? ''}`.trim(),
      });
    } catch (err) {
      if (isWafError(err)) {
        const writtenXlsxPath =
          embedXlsxPath && results.length > 0
            ? await writeThumbnailWorkbook(
                embedXlsxPath,
                results,
                {
                  generatedAtUtc: new Date().toISOString(),
                  outDir: resolvedOutDir,
                  totalRequested: targets.length,
                  ...aggregateResults(results),
                  stoppedByWaf: true,
                },
              )
            : null;
        const partialManifest = {
          ...buildManifest({
            outDir: resolvedOutDir,
            totalRequested: targets.length,
            results,
          }),
          stoppedByWaf: true,
        };
        await writeManifest(resolvedOutDir, manifestPath, partialManifest);
        const completedCount = results.length;
        const remainingCount = targets.length - completedCount;
        throw new NoonToolError(
          ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED,
          err.message || 'Noon CDN blocked image download (WAF/CAPTCHA).',
          err.remediation ||
            'Stop immediately (0 retries), verify manually in the isolated Chrome window, and resume later.',
          {
            ...(isPlainObject(err.details) ? err.details : {}),
            completedCount,
            remainingCount,
            manifestPath,
            embedXlsxPath: writtenXlsxPath || null,
          },
        );
      }
      results.push({
        sku: target.sku,
        index: target.index,
        imageUrl: target.imageUrl,
        status: 'failed',
        error: err?.message || String(err),
        metaRow: target.metaRow,
      });
      failedCount += 1;
      emitProgress(onProgress, {
        stage: 'images',
        completed: results.length,
        total: targets.length,
        succeeded: downloadedCount,
        resumed: skippedCount,
        failed: failedCount,
        sku: target.sku,
        elapsedMs: Date.now() - startedAt,
        message: `failed ${target.sku ?? ''}: ${err?.message || String(err)}`.trim(),
      });
    }
  }

  const manifest = buildManifest({
    outDir: resolvedOutDir,
    totalRequested: targets.length,
    results,
  });
  await writeManifest(resolvedOutDir, manifestPath, manifest);
  let writtenXlsxPath = null;
  if (embedXlsxPath) {
    writtenXlsxPath = await writeThumbnailWorkbook(embedXlsxPath, results, {
      generatedAtUtc: manifest.generatedAtUtc,
      outDir: resolvedOutDir,
      totalRequested: manifest.totalRequested,
      downloadedCount: manifest.downloadedCount,
      skippedCount: manifest.skippedCount,
      failedCount: manifest.failedCount,
      excelCompatibleCount: manifest.excelCompatibleCount,
      manifestPath,
    });
  }
  return {
    outDir: resolvedOutDir,
    manifestPath,
    embedXlsxPath: writtenXlsxPath || null,
    totalRequested: targets.length,
    downloadedCount: manifest.downloadedCount,
    skippedCount: manifest.skippedCount,
    failedCount: manifest.failedCount,
    excelCompatibleCount: manifest.excelCompatibleCount,
    results,
  };
}
