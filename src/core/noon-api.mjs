// Atomic Noon API operations built on topology of the existing audit findings:
// catalog/search, suggestions, desktop-navigation, PDP JSON-LD + carousels, reviews + AI summary.
// Pure JSON processing: never console.log.

import fsSync from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import {
  SITES,
  resolveSite,
  normalizeCategorySlug,
  normalizeSkuInput,
  normalizeSearchTargetKey,
  parseSearchInput,
} from './site-registry.mjs';
import { ERROR_CODES, NoonToolError } from './errors.mjs';
import {
  dedupeProducts,
  applyCanonicalBrands,
  annotateSharedReviewPools,
  productKey,
  annotateOfferCoverage,
  rankAndLimitProducts,
} from './analytics.mjs';

export const SLIM_PRODUCT_COLUMNS = Object.freeze([
  'captured_at_utc',
  'site',
  'page',
  'rank_on_page',
  'matched_sorts',
  'is_sponsored',
  'sku',
  'catalog_sku',
  'sku_config',
  'offer_code',
  'offer_count_in_listing',
  'seen_offer_codes',
  'brand',
  'brand_canonical',
  'brand_source',
  'brand_code',
  'name',
  'price',
  'sale_price',
  'effective_price',
  'best_price',
  'discount_pct',
  'currency',
  'is_express',
  'fulfillment_type',
  'delivery_eta',
  'rating_value',
  'rating_count',
  'suspected_shared_review_pool',
  'review_pool_key',
  'review_pool_sku_count',
  'best_seller_rank',
  'bsr_numeric',
  'bsr_category',
  'is_bestseller',
  'stock',
  'low_stock_nudge',
  'low_stock_nudge_value',
  'is_selling_fast',
  'lowest_price_window',
  'seller_name',
  'seller_rating',
  'seller_positive_pct',
  'seller_rating_count',
  'deal_tag',
  'badges_or_nudges',
  'nudges_structured',
  'plp_specifications',
  'product_url',
  'image_url',
]);

const CATALOG_BASE = 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3';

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

function firstDefined(obj, keys) {
  if (!isPlainObject(obj)) return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
  }
  return undefined;
}

function stripHtml(text) {
  if (typeof text !== 'string') return text ?? null;
  const stripped = text.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  return stripped || null;
}

export function extractBrandFacetMap(facets) {
  const map = new Map();
  if (!Array.isArray(facets)) return map;
  for (const facet of facets) {
    if (!isPlainObject(facet)) continue;
    if (String(facet.code ?? '').trim().toLowerCase() !== 'brand') continue;
    const entries = Array.isArray(facet.data)
      ? facet.data
      : Array.isArray(facet.values)
        ? facet.values
        : Array.isArray(facet.entries)
          ? facet.entries
          : [];
    for (const entry of entries) {
      if (!isPlainObject(entry)) continue;
      const code = String(entry.code ?? '').trim();
      const name = String(entry.name ?? '').trim();
      if (!code || !name) continue;
      map.set(code.toLowerCase(), name);
    }
  }
  return map;
}

function isSellingFastHit(source) {
  if (source.is_selling_fast === true) return true;
  if (!Array.isArray(source.nudges)) return false;
  for (const nudge of source.nudges) {
    if (nudge && typeof nudge === 'object' && String(nudge.code ?? '').toLowerCase() === 'selling_fast') {
      return true;
    }
    const text = typeof nudge === 'string' ? nudge : nudge?.text;
    if (typeof text === 'string' && /selling\s*(?:out\s*)?fast/i.test(text)) return true;
  }
  return false;
}

function normalizePlpSpecifications(value) {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length) return null;
  const cleaned = {};
  for (const rawKey of keys) {
    const key = String(rawKey).trim();
    if (!key) continue;
    const rawValue = value[rawKey];
    let cleanedValue;
    if (typeof rawValue === 'string') {
      cleanedValue = stripHtml(rawValue);
    } else if (rawValue === undefined || rawValue === null) {
      cleanedValue = null;
    } else {
      cleanedValue = rawValue;
    }
    if (cleanedValue === null || cleanedValue === '') continue;
    cleaned[key] = cleanedValue;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

export function parseBsrInfo(hit) {
  const source = isPlainObject(hit) ? hit : {};
  let rankRaw = source.best_seller_rank ?? source.bsr ?? source.bestSellerRank ?? null;
  let category = source.bsr_category ?? source.bsrCategory ?? null;
  let rankNumber = null;

  if (Array.isArray(source.nudges)) {
    for (const nudge of source.nudges) {
      const text = typeof nudge === 'string' ? nudge : nudge?.text;
      if (typeof text !== 'string') continue;
      const match = text.match(/#\s*(\d+)(?:\s+in\s+(.+))?/i);
      if (!match) continue;
      if (rankNumber === null) {
        rankNumber = Number.parseInt(match[1], 10);
      }
      if (!category && match[2]) {
        category = match[2].trim();
      }
      if (rankRaw === null) rankRaw = `#${match[1]}`;
    }
  }
  if (rankRaw !== null && rankRaw !== undefined) {
    const match = String(rankRaw).match(/(\d+)/);
    if (match) rankNumber = Number.parseInt(match[1], 10);
  }
  if (rankNumber === null && typeof source.best_seller_rank === 'number') {
    rankNumber = source.best_seller_rank;
  }
  const bestSellerRank = rankNumber !== null ? `#${rankNumber}` : rankRaw ? String(rankRaw) : null;
  if (!category && typeof source.best_seller_rank === 'string') {
    const m = source.best_seller_rank.match(/#?\s*\d+\s+in\s+(.+)/i);
    if (m) category = m[1].trim();
  }
  return {
    best_seller_rank: bestSellerRank,
    bsr_numeric: rankNumber,
    bsr_category: category ? String(category).trim() : null,
  };
}

function buildProductUrl(hit, siteConfig, sku) {
  const candidates = [hit.product_url, hit.productUrl, hit.pdp_url, hit.pdpUrl, hit.url, hit.link];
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
      const segments = value.split('/').filter(Boolean);
      if (segments.length && SITES[segments[0].toLowerCase()]) {
        return `https://www.noon.com${value}`;
      }
      return `https://www.noon.com/${siteConfig.urlPrefix}${value.startsWith('/') ? '' : '/'}${value}`;
    } else if (value.includes('/p/') || value.startsWith(`${siteConfig.urlPrefix}/`)) {
      if (value.startsWith(`${siteConfig.urlPrefix}/`)) {
        return `https://www.noon.com/${value.replace(/^\/+/, '')}`;
      }
      return `https://www.noon.com/${siteConfig.urlPrefix}/${value.replace(/^\/+/, '')}`;
    }
  }
  if (sku) {
    return `https://www.noon.com/${siteConfig.urlPrefix}/-/${encodeURIComponent(sku)}/p/`;
  }
  return null;
}

function extractDeliveryEta(hit) {
  const raw =
    hit.delivery_eta ??
    hit.deliveryEta ??
    hit.estimated_delivery_date ??
    hit.estimatedDeliveryDate ??
    hit.rocket?.estimation_text ??
    hit.delivery?.eta ??
    null;
  return stripHtml(raw);
}

function normalizeFulfillment(hit) {
  const flags = Array.isArray(hit.flags) ? hit.flags.map((f) => String(f).toLowerCase()) : [];
  const rawType = hit.fulfillment_type || hit.fulfillmentType || hit.fulfillment || null;
  let fulfillmentType = rawType ? String(rawType) : null;
  if (!fulfillmentType) {
    if (flags.includes('rocket') || hit.rocket) fulfillmentType = 'rocket';
    else if (flags.includes('express')) fulfillmentType = 'express';
    else if (flags.includes('global')) fulfillmentType = 'global';
    else if (hit.store_name || hit.seller_name) fulfillmentType = 'marketplace';
  }
  const isExpress =
    hit.is_express === true ||
    hit.express === true ||
    flags.includes('express') ||
    flags.includes('rocket') ||
    Boolean(hit.rocket) ||
    /express|rocket|fbn/i.test(String(fulfillmentType || ''));
  return { fulfillmentType, isExpress };
}

function extractLowStockNudge(hit) {
  if (typeof hit.low_stock_nudge === 'string' && hit.low_stock_nudge) return hit.low_stock_nudge;
  if (Array.isArray(hit.nudges)) {
    for (const nudge of hit.nudges) {
      const text = typeof nudge === 'string' ? nudge : nudge?.text;
      if (typeof text === 'string' && /only\s+\d+\s+left|low\s+stock|hurry|last\s+\d+/i.test(text)) {
        return text;
      }
    }
  }
  return null;
}

export function extractLowStockNudgeValue(hit, lowStockNudge) {
  const source = isPlainObject(hit) ? hit : {};
  const explicit = toNumberOrNull(
    source.low_stock_nudge_value ?? source.lowStockNudgeValue,
  );
  if (explicit !== null) return explicit;
  const nudgeText =
    typeof lowStockNudge === 'string' && lowStockNudge
      ? lowStockNudge
      : extractLowStockNudge(source);
  if (typeof nudgeText === 'string' && nudgeText) {
    const match = nudgeText.match(/only\s+(\d+)\s+left|last\s+(\d+)/i);
    if (match) {
      const parsed = Number.parseInt(match[1] ?? match[2], 10);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

export function extractLowestPriceWindow(hit) {
  const source = isPlainObject(hit) ? hit : {};
  if (!Array.isArray(source.nudges)) return null;
  for (const nudge of source.nudges) {
    const code = isPlainObject(nudge)
      ? String(nudge.code ?? nudge.type ?? '').trim().toLowerCase()
      : '';
    const text = typeof nudge === 'string' ? nudge : nudge?.text;
    const isPriceNudge =
      code === 'price' || (typeof text === 'string' && /lowest\s+price\s+in/i.test(text));
    if (!isPriceNudge || typeof text !== 'string' || !text) continue;
    if (/\b7\s*days?\b/i.test(text)) return '7_days';
    if (/\b30\s*days?\b/i.test(text)) return '30_days';
    if (/\byear\b|\b365\s*days?\b/i.test(text)) return '365_days';
  }
  return null;
}

export function normalizeStructuredNudges(hit) {
  const source = isPlainObject(hit) ? hit : {};
  if (!Array.isArray(source.nudges) || source.nudges.length === 0) return null;
  const out = [];
  for (const nudge of source.nudges) {
    const code =
      nudge && typeof nudge === 'object' && !Array.isArray(nudge)
        ? nudge.code ?? nudge.type ?? null
        : null;
    const rawText = typeof nudge === 'string' ? nudge : nudge?.text;
    const text = rawText === undefined || rawText === null ? null : stripHtml(rawText);
    if ((code === null || code === undefined || code === '') && (text === null || text === '')) {
      continue;
    }
    out.push({ code: code ?? null, text: text ?? null });
  }
  return out;
}

function buildBadgesOrNudges(hit, dealTag, lowStockNudge) {
  const parts = [];
  const push = (value) => {
    if (value === null || value === undefined || value === '') return;
    const text = stripHtml(String(value));
    if (text && !parts.includes(text)) parts.push(text);
  };
  if (Array.isArray(hit.badges)) {
    for (const badge of hit.badges) push(typeof badge === 'string' ? badge : badge?.text || badge?.name);
  } else if (typeof hit.badges_or_nudges === 'string') {
    push(hit.badges_or_nudges);
  }
  if (Array.isArray(hit.flags)) {
    for (const flag of hit.flags) {
      if (flag === 'rocket' || flag === 'express' || flag === 'nano') push(flag);
    }
  }
  if (Array.isArray(hit.nudges)) {
    for (const nudge of hit.nudges) {
      const text = typeof nudge === 'string' ? nudge : nudge?.text;
      if (text) push(text);
    }
  }
  push(dealTag);
  push(lowStockNudge);
  return parts.length ? parts.join('; ') : null;
}

export function normalizeCatalogHit(hit, { site, currency, page, rankOnPage, capturedAtUtc } = {}) {
  const source = isPlainObject(hit) ? hit : {};
  const siteConfig = resolveSite(site);
  const sku = source.sku || source.catalog_sku || source.nsku || source.product_sku || null;
  const catalogSku = source.catalog_sku || source.sku || null;
  const price = toNumberOrNull(firstDefined(source, ['price', 'regular_price', 'list_price']));
  const salePrice = toNumberOrNull(firstDefined(source, ['sale_price', 'salePrice', 'offer_price']));
  let bestPrice = null;
  if (isPlainObject(source.best_price)) {
    bestPrice =
      toNumberOrNull(source.best_price?.tag_v2?.best_price) ??
      toNumberOrNull(source.best_price?.best_price) ??
      toNumberOrNull(source.best_price?.value) ??
      toNumberOrNull(stripHtml(source.best_price?.text || ''));
  } else {
    bestPrice = toNumberOrNull(source.best_price);
  }
  let discountPct = toNumberOrNull(source.discount_pct ?? source.discountPct);
  if (discountPct === null && price !== null && salePrice !== null && price > 0 && salePrice < price) {
    discountPct = Math.round(((price - salePrice) / price) * 10000) / 100;
  }
  const ratingValue = toNumberOrNull(
    firstDefined(source, ['rating_value', 'ratingValue']) ??
      source.product_rating?.value ??
      source.rating?.value,
  );
  const ratingCount = toNumberOrNull(
    firstDefined(source, ['rating_count', 'ratingCount', 'review_count']) ??
      source.product_rating?.count ??
      source.rating?.count ??
      (Array.isArray(source.reviews) ? source.reviews.length : null),
  );
  const bsr = parseBsrInfo(source);
  const stock = toNumberOrNull(firstDefined(source, ['stock', 'stock_quantity', 'inventory']));
  const lowStockNudge = extractLowStockNudge(source);
  const lowStockNudgeValue = extractLowStockNudgeValue(source, lowStockNudge);
  const lowestPriceWindow = extractLowestPriceWindow(source);
  const nudgesStructured = normalizeStructuredNudges(source);
  const dealTag = isPlainObject(source.deal_tag)
    ? source.deal_tag.text || null
    : source.deal_tag || null;
  const sellerLab = isPlainObject(source.partner_ratings_sellerlab)
    ? source.partner_ratings_sellerlab
    : {};
  const sellerName =
    source.seller_name ||
    source.store_name ||
    source.seller?.name ||
    source.seller?.store_name ||
    null;
  const sellerRating =
    toNumberOrNull(source.seller_rating) ??
    toNumberOrNull(sellerLab.partner_rating) ??
    toNumberOrNull(source.seller?.rating);
  const sellerPositivePct =
    toNumberOrNull(source.seller_positive_pct) ??
    toNumberOrNull(sellerLab.positive_seller_rating);
  const sellerRatingCount =
    toNumberOrNull(source.seller_rating_count) ??
    toNumberOrNull(sellerLab.num_of_rating) ??
    toNumberOrNull(source.seller?.rating_count);
  const { fulfillmentType, isExpress } = normalizeFulfillment(source);
  const isSponsored = Boolean(source.is_ad || source.is_sponsored || source.isSponsored || source.sponsored);
  const rawBrand =
    source.brand === null || source.brand === undefined ? '' : String(source.brand).trim();
  const brandCode =
    source.brand_code === null || source.brand_code === undefined
      ? ''
      : String(source.brand_code).trim();
  let brandSource = 'unknown';
  if (rawBrand) brandSource = 'brand';
  else if (brandCode.toLowerCase() === 'generic') brandSource = 'generic';
  else if (brandCode) brandSource = 'brand_code';
  const plpSpecifications = normalizePlpSpecifications(source.plp_specifications);
  const sellingFast = isSellingFastHit(source);

  const offerCode = source.offer_code ?? source.offerCode ?? null;
  const row = {
    captured_at_utc: capturedAtUtc || new Date().toISOString(),
    site: siteConfig.site,
    page: page ?? null,
    rank_on_page: rankOnPage ?? null,
    matched_sorts: source.matched_sorts ?? null,
    is_sponsored: isSponsored,
    sku,
    catalog_sku: catalogSku,
    sku_config: source.sku_config ?? null,
    offer_code: offerCode,
    offer_count_in_listing: 1,
    seen_offer_codes: offerCode ? String(offerCode) : null,
    brand: source.brand ?? null,
    brand_canonical: rawBrand || null,
    brand_source: brandSource,
    brand_code: source.brand_code ?? source.brandCode ?? null,
    name: source.name || source.product_title || source.title || null,
    price,
    sale_price: salePrice,
    effective_price: salePrice ?? price ?? bestPrice,
    best_price: bestPrice,
    discount_pct: discountPct,
    currency: source.currency || siteConfig.currency,
    is_express: isExpress,
    fulfillment_type: fulfillmentType,
    delivery_eta: extractDeliveryEta(source),
    rating_value: ratingValue,
    rating_count: ratingCount,
    suspected_shared_review_pool: false,
    review_pool_key: null,
    review_pool_sku_count: null,
    best_seller_rank: bsr.best_seller_rank,
    bsr_numeric: bsr.bsr_numeric,
    bsr_category: bsr.bsr_category,
    is_bestseller: Boolean(source.is_bestseller ?? source.isBestseller),
    stock,
    low_stock_nudge: lowStockNudge,
    low_stock_nudge_value: lowStockNudgeValue,
    is_selling_fast: sellingFast,
    lowest_price_window: lowestPriceWindow,
    seller_name: sellerName,
    seller_rating: sellerRating,
    seller_positive_pct: sellerPositivePct,
    seller_rating_count: sellerRatingCount,
    deal_tag: dealTag,
    badges_or_nudges: buildBadgesOrNudges(source, dealTag, lowStockNudge),
    nudges_structured: nudgesStructured,
    plp_specifications: plpSpecifications,
    product_url: buildProductUrl(source, siteConfig, sku),
    image_url: source.image_url || source.imageUrl || (Array.isArray(source.image_urls) ? source.image_urls[0] : null) || null,
  };

  const ordered = {};
  for (const col of SLIM_PRODUCT_COLUMNS) ordered[col] = row[col] ?? null;
  return ordered;
}

const SORT_MAP = {
  popularity: { by: 'popularity', dir: 'desc' },
  price_asc: { by: 'price', dir: 'asc' },
  price_desc: { by: 'price', dir: 'desc' },
  rating: { by: 'rating', dir: 'desc' },
  new_arrivals: { by: 'new_arrivals', dir: 'desc' },
};

export const DEFAULT_SWEEP_SORTS = Object.freeze([
  'popularity',
  'price_asc',
  'price_desc',
  'new_arrivals',
]);

export function parseSortList(sortsInput) {
  let rawItems;
  if (Array.isArray(sortsInput)) {
    rawItems = sortsInput;
  } else if (typeof sortsInput === 'string') {
    rawItems = sortsInput.split(',');
  } else if (sortsInput === undefined || sortsInput === null) {
    rawItems = [];
  } else {
    rawItems = [sortsInput];
  }
  const keys = [];
  const seen = new Set();
  for (const raw of rawItems) {
    const key = String(raw ?? '').trim().toLowerCase();
    if (!key) continue;
    if (!Object.prototype.hasOwnProperty.call(SORT_MAP, key)) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        `Unknown sort key "${raw}" in --sorts. Supported sorts: ${Object.keys(SORT_MAP).join(', ')}.`,
        `Use a comma-separated list of: ${Object.keys(SORT_MAP).join(', ')}.`,
      );
    }
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  if (!keys.length) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      'At least one sort key is required for --sorts.',
      `Use a comma-separated list of: ${Object.keys(SORT_MAP).join(', ')}.`,
    );
  }
  return keys;
}

const FULFILLMENT_VALUES = new Set(['all', 'rocket', 'express', 'global']);
const NEW_ARRIVALS_VALUES = new Set(['7_days', '30_days', '60_days']);
const PRICE_DROP_VALUES = new Set(['7_days', '30_days', '365_days']);

export function buildCatalogApiUrl({
  site,
  slugOrSearch,
  isSearch = false,
  page = 1,
  fulfillment = 'all',
  sort,
  newArrivals,
  priceDrop,
  brand,
  partner,
  query,
} = {}) {
  resolveSite(site);
  const pageNumber = Number(page);
  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, `Invalid page number: ${page}`);
  }
  const fulfillmentValue = String(fulfillment ?? 'all').toLowerCase();
  if (!FULFILLMENT_VALUES.has(fulfillmentValue)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid fulfillment filter "${fulfillment}". Use all, rocket, express, or global.`,
    );
  }
  if (newArrivals !== undefined && newArrivals !== null && newArrivals !== '' && !NEW_ARRIVALS_VALUES.has(String(newArrivals))) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid new-arrivals window "${newArrivals}". Use 7_days, 30_days, or 60_days.`,
    );
  }
  if (priceDrop !== undefined && priceDrop !== null && priceDrop !== '' && !PRICE_DROP_VALUES.has(String(priceDrop))) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid price-drop window "${priceDrop}". Use 7_days, 30_days, or 365_days.`,
    );
  }

  let base;
  const params = ['ps=true'];
  if (isSearch) {
    const q = String(query ?? slugOrSearch ?? '').trim();
    if (!q) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Search query is required.');
    }
    base = `${CATALOG_BASE}/u/search/`;
    params.push(`q=${encodeURIComponent(q)}`);
  } else {
    const normalized = normalizeCategorySlug(slugOrSearch);
    base = `${CATALOG_BASE}/u/${normalized.slug}/`;
  }

  const sortCfg = sort
    ? SORT_MAP[String(sort).toLowerCase()] || { by: String(sort), dir: 'desc' }
    : SORT_MAP.popularity;
  params.push(`sort[by]=${encodeURIComponent(sortCfg.by)}`);
  params.push(`sort[dir]=${encodeURIComponent(sortCfg.dir)}`);
  params.push(`page=${pageNumber}`);
  if (fulfillmentValue !== 'all') {
    params.push(`f[fulfillment][]=${encodeURIComponent(fulfillmentValue)}`);
  }
  if (newArrivals) {
    params.push(`f[new_arrivals][]=${encodeURIComponent(String(newArrivals))}`);
  }
  if (priceDrop) {
    params.push(`f[min_offer_price][]=${encodeURIComponent(String(priceDrop))}`);
  }
  if (brand) {
    params.push(`f[brand][]=${encodeURIComponent(String(brand))}`);
  }
  if (partner) {
    params.push(`f[partner][]=${encodeURIComponent(String(partner))}`);
  }
  return `${base}?${params.join('&')}`;
}

function extractHits(payload) {
  if (!isPlainObject(payload)) return [];
  if (Array.isArray(payload.hits)) return payload.hits;
  if (Array.isArray(payload.products)) return payload.products;
  if (Array.isArray(payload.items)) return payload.items;
  if (isPlainObject(payload.data)) return extractHits(payload.data);
  if (isPlainObject(payload.result)) return extractHits(payload.result);
  return [];
}

function extractPagination(payload) {
  const source = isPlainObject(payload)
    ? isPlainObject(payload.data)
      ? { ...payload, ...payload.data }
      : payload
    : {};
  return {
    nbHits: toNumberOrNull(source.nbHits ?? source.totalHits ?? source.total),
    nbPages: toNumberOrNull(source.nbPages ?? source.totalPages),
    hitsPerPage: toNumberOrNull(source.hitsPerPage ?? source.pageSize),
  };
}

export async function runDoctor(session, { site, dbPath } = {}) {
  const siteConfig = resolveSite(site);
  const context = await session.ensureSiteContext(siteConfig.site);
  let snapshotCount = null;
  let dbExists = false;
  if (dbPath) {
    try {
      const fs = await import('node:fs');
      dbExists = fs.existsSync(dbPath);
    } catch {
      dbExists = false;
    }
  }
  return {
    site: siteConfig.site,
    urlPrefix: siteConfig.urlPrefix,
    currency: siteConfig.currency,
    locale: context?.locale || siteConfig.locale,
    country: context?.country || siteConfig.country,
    coarseCity: context?.coarseCity || siteConfig.defaultCity,
    loggedInGuess: context?.loggedInGuess ?? null,
    cachedHeaders: context?.cachedHeaders || {},
    cdp: {
      connected: true,
      wsUrl: session.resolvedCdp?.wsUrl || null,
      source: session.resolvedCdp?.source || null,
      port: session.resolvedCdp?.port ?? null,
    },
    wafBlocked: false,
    sqlite: {
      dbPath: dbPath || null,
      exists: dbExists,
      snapshotCount,
    },
  };
}

function flattenNavigation(payload, query) {
  const out = [];
  const seen = new Set();
  const queryLower = query ? String(query).toLowerCase() : null;
  const walk = (node, depth, parentName, parentSlug) => {
    if (!node || depth > 8) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth, parentName, parentSlug);
      return;
    }
    if (!isPlainObject(node)) return;
    const name = node.name || node.title || node.label || node.displayName || node.text || null;
    const slugRaw =
      node.slug ||
      node.code ||
      node.url ||
      node.href ||
      node.path ||
      node.category_slug ||
      node.categorySlug ||
      null;
    let slug = null;
    if (typeof slugRaw === 'string' && slugRaw.trim()) {
      const trimmed = slugRaw.trim();
      if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
        try {
          const pathname = new URL(trimmed, 'https://www.noon.com').pathname;
          const segments = pathname.split('/').filter(Boolean);
          const skip = new Set(['uae-en', 'uae-ar', 'saudi-en', 'saudi-ar', 'egypt-en']);
          slug = segments.filter((s, idx) => !(idx === 0 && (skip.has(s) || s === 'c'))).join('/');
        } catch {
          slug = trimmed.replace(/^\/+|\/+$/g, '');
        }
      } else {
        slug = trimmed.replace(/^\/+|\/+$/g, '');
      }
    }
    let pushed = false;
    if (name || slug) {
      const key = `${slug || ''}|${name || ''}`;
      if (!seen.has(key) && (depth > 0 || name || slug)) {
        seen.add(key);
        const record = {
          name: name ? String(name) : null,
          slug: slug || null,
          path: slug || null,
          parent: parentName || null,
          parentSlug: parentSlug || null,
          level: depth,
        };
        const matches =
          !queryLower ||
          [record.name, record.slug, record.parent].some(
            (v) => typeof v === 'string' && v.toLowerCase().includes(queryLower),
          );
        if (matches) out.push(record);
        pushed = true;
      }
    }
    const childKeys = ['children', 'subCategories', 'subcategories', 'items', 'links', 'data', 'categories', 'nodes'];
    for (const key of childKeys) {
      const value = node[key];
      if (Array.isArray(value) && value.length) {
        walk(value, depth + 1, name || parentName, slug || parentSlug);
      }
    }
    if (node.children && isPlainObject(node.children)) {
      walk(node.children, depth + 1, name || parentName, slug || parentSlug);
    }
    return pushed;
  };
  walk(payload, 0, null, null);
  return out;
}

export async function fetchCategories(session, { site, query } = {}) {
  const siteConfig = resolveSite(site);
  const url = `${CATALOG_BASE}/u/desktop-navigation/`;
  const response = await session.fetchApiJson({
    site: siteConfig.site,
    url,
    method: 'GET',
    headers: { 'x-locale': siteConfig.locale, 'x-mp-country': siteConfig.country },
  });
  const categories = flattenNavigation(response.data, query);
  return {
    site: siteConfig.site,
    currency: siteConfig.currency,
    query: query || null,
    totalMatched: categories.length,
    categories,
  };
}

export function compileTitleRegex(pattern, flagName = 'title regex') {
  try {
    return new RegExp(String(pattern), 'i');
  } catch (err) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid ${flagName} regular expression "${pattern}": ${err.message}`,
      'Pass a valid JavaScript regular expression, e.g. --title-include "ssd|nvme".',
    );
  }
}

function escapeRegexLiteral(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildExactTitleRegex(term) {
  const raw = String(term ?? '').trim();
  if (!raw) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      'Exact title term must not be empty.',
      'Pass one or more |-separated terms, e.g. --exact-title "msata|ngff".',
    );
  }
  const segments = raw
    .split('|')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => escapeRegexLiteral(part).replace(/\s+/g, '\\s+'));
  if (!segments.length) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid --exact-title value "${term}".`,
      'Pass one or more |-separated terms, e.g. --exact-title "msata|ngff".',
    );
  }
  const combined = segments
    .map((segment) => `(?:^|[^a-z0-9])(?:${segment})(?:$|[^a-z0-9])`)
    .join('|');
  return new RegExp(combined, 'i');
}

async function collectCatalog(session, options, isSearch) {
  let siteConfig;
  let targetKey;
  let rawQuery = null;
  if (isSearch) {
    const parsedSearch = parseSearchInput(options.query ?? options.slugOrSearch ?? options.queryText);
    rawQuery = parsedSearch.query;
    if (!rawQuery) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Search query is required.');
    }
    const siteKey = options.site || parsedSearch.inferredSite || undefined;
    siteConfig = resolveSite(siteKey);
    targetKey = normalizeSearchTargetKey(rawQuery);
  } else {
    const normalized = normalizeCategorySlug(options.slugOrUrl);
    const siteKey = options.site || normalized.inferredSite || undefined;
    siteConfig = resolveSite(siteKey);
    targetKey = normalized.slug;
  }
  const maxPagesAllowed = isSearch ? 10 : 50;
  const pages = Number(options.pages ?? 1);
  if (!Number.isInteger(pages) || pages < 1 || pages > maxPagesAllowed) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid --pages value ${options.pages}. Must be an integer between 1 and ${maxPagesAllowed} (${isSearch ? 'search max 10' : 'category max 50'}).`,
      isSearch
        ? 'Search supports --pages 1..10. Use --sweep-sorts or narrower keyword filters for broader coverage.'
        : 'Category supports --pages 1..50. Use --start-page to shard deeper pagination.',
    );
  }
  const startPage = Number(options.startPage ?? 1);
  if (!Number.isInteger(startPage) || startPage < 1 || startPage > maxPagesAllowed) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid --start-page value ${options.startPage}. Must be an integer between 1 and ${maxPagesAllowed} (${isSearch ? 'search max 10' : 'category max 50'}).`,
      isSearch
        ? 'Search supports --start-page 1..10.'
        : 'Category supports --start-page 1..50.',
    );
  }
  const hasTitleInclude =
    options.titleInclude !== undefined && options.titleInclude !== null && options.titleInclude !== '';
  const hasTitleExclude =
    options.titleExclude !== undefined && options.titleExclude !== null && options.titleExclude !== '';
  const hasExactTitle =
    options.exactTitle !== undefined && options.exactTitle !== null && options.exactTitle !== '';
  const titleIncludeRe = hasTitleInclude
    ? compileTitleRegex(options.titleInclude, '--title-include')
    : null;
  const titleExcludeRe = hasTitleExclude
    ? compileTitleRegex(options.titleExclude, '--title-exclude')
    : null;
  const exactTitleRe = hasExactTitle ? buildExactTitleRegex(options.exactTitle) : null;
  const rankBy = options.rankBy;
  const top = options.top;
  // Validate local ranking/top options before any network fetch.
  rankAndLimitProducts([], { rankBy, top });
  const capturedAtUtc = new Date().toISOString();
  const sortsProvided =
    options.sorts !== undefined &&
    options.sorts !== null &&
    options.sorts !== '' &&
    !(Array.isArray(options.sorts) && options.sorts.length === 0);
  let sortsToRun;
  if (options.sweepSorts || sortsProvided) {
    sortsToRun = sortsProvided ? parseSortList(options.sorts) : [...DEFAULT_SWEEP_SORTS];
  } else {
    sortsToRun = [String(options.sort || 'popularity').trim().toLowerCase() || 'popularity'];
  }
  const sweepSorts = sortsToRun.length > 1;
  const rawItems = [];
  let facets = [];
  let breadcrumbs = [];
  const brandFacetMap = new Map();
  let nbHits = null;
  let nbPages = null;
  let hitsPerPage = null;
  const hitsPerPageObserved = [];
  let firstPageHitCount = 0;
  let pagesFetched = 0;
  let maxPageFetched = 0;
  const perSliceStats = [];
  const matchedSortsBySku = new Map();
  const skuKeyOf = (item) => item?.sku || item?.catalog_sku || item?.offer_code || productKey(item) || '';

  for (const sortKey of sortsToRun) {
    let sliceNbHits = null;
    let sliceNbPages = null;
    let slicePagesFetched = 0;
    let sliceRawRows = 0;
    const sliceOrganicSkus = new Set();
    for (let page = startPage; page < startPage + pages && page <= maxPagesAllowed; page += 1) {
      if (sliceNbPages !== null && page > sliceNbPages) break;
      const url = buildCatalogApiUrl({
        site: siteConfig.site,
        slugOrSearch: isSearch ? rawQuery : targetKey,
        isSearch,
        page,
        fulfillment: options.fulfillment ?? 'all',
        sort: sortKey,
        newArrivals: options.newArrivals,
        priceDrop: options.priceDrop,
        brand: options.brand,
        partner: options.partner,
        query: isSearch ? rawQuery : undefined,
      });
      const response = await session.fetchApiJson({
        site: siteConfig.site,
        url,
        method: 'GET',
        headers: { 'x-locale': siteConfig.locale, 'x-mp-country': siteConfig.country },
      });
      const payload = response.data || {};
      pagesFetched += 1;
      if (page > maxPageFetched) maxPageFetched = page;
      slicePagesFetched += 1;
      const hits = extractHits(payload);
      hitsPerPageObserved.push(hits.length);
      const pagination = extractPagination(payload);
      if (pagination.nbHits !== null) {
        sliceNbHits = pagination.nbHits;
        if (nbHits === null || pagination.nbHits > nbHits) nbHits = pagination.nbHits;
      }
      if (pagination.nbPages !== null) {
        sliceNbPages = pagination.nbPages;
        if (nbPages === null || pagination.nbPages > nbPages) nbPages = pagination.nbPages;
      }
      if (pagination.hitsPerPage !== null && hitsPerPage === null) {
        hitsPerPage = pagination.hitsPerPage;
      }
      if (pagesFetched === 1) firstPageHitCount = hits.length;
      if (Array.isArray(payload.facets) && payload.facets.length) {
        facets = payload.facets;
        const sliceBrandMap = extractBrandFacetMap(payload.facets);
        for (const [brandKey, brandName] of sliceBrandMap.entries()) {
          if (!brandFacetMap.has(brandKey)) brandFacetMap.set(brandKey, brandName);
        }
      }
      if (Array.isArray(payload.breadcrumbs) && payload.breadcrumbs.length) {
        breadcrumbs = payload.breadcrumbs;
      }
      hits.forEach((hit, index) => {
        const normalized = normalizeCatalogHit(hit, {
          site: siteConfig.site,
          currency: siteConfig.currency,
          page,
          rankOnPage: index + 1,
          capturedAtUtc,
        });
        rawItems.push(normalized);
        sliceRawRows += 1;
        const key = skuKeyOf(normalized);
        if (!normalized.is_sponsored && key) sliceOrganicSkus.add(key);
        if (sweepSorts && key) {
          if (!matchedSortsBySku.has(key)) matchedSortsBySku.set(key, new Set());
          matchedSortsBySku.get(key).add(sortKey);
        }
      });
    }
    if (sweepSorts) {
      perSliceStats.push({
        sort: sortKey,
        pagesFetched: slicePagesFetched,
        rawRows: sliceRawRows,
        organicUniqueSkus: sliceOrganicSkus.size,
        nbHits: sliceNbHits,
        nbPages: sliceNbPages,
      });
    }
  }

  applyCanonicalBrands(rawItems, { brandFacetMap });

  const rawRowCount = rawItems.length;
  const adCount = rawItems.filter((item) => item.is_sponsored).length;
  const organicRawCount = rawRowCount - adCount;
  const adSharePct = rawRowCount > 0 ? Math.round((adCount / rawRowCount) * 10000) / 100 : 0;
  const organicUniqueSkuSet = new Set(
    rawItems
      .filter((item) => !item.is_sponsored)
      .map((item) => skuKeyOf(item))
      .filter(Boolean),
  );
  const organicUniqueBeforeFilter = organicUniqueSkuSet.size;
  const effectivePerPage = hitsPerPage || firstPageHitCount || 50;
  const pagesCapped = Boolean(
    nbPages !== null && nbHits !== null && nbPages > 0 && nbHits > nbPages * effectivePerPage,
  );

  const shouldDedupe = Boolean(options.dedupe);
  const shouldExcludeAds = Boolean(options.excludeAds);
  const shouldKeepOffers = Boolean(options.keepOffers);
  let items = rawItems;
  let duplicateCount = 0;
  let multiOfferSkuCount = 0;
  if (sweepSorts || shouldDedupe || shouldExcludeAds || shouldKeepOffers) {
    const result = dedupeProducts(rawItems, {
      excludeAds: shouldExcludeAds,
      keepOffers: shouldKeepOffers,
    });
    items = result.items;
    duplicateCount = result.duplicateCount;
    multiOfferSkuCount = result.multiOfferSkuCount;
    if (sweepSorts) {
      for (const item of items) {
        const key = skuKeyOf(item);
        const matched = key ? matchedSortsBySku.get(key) : null;
        item.matched_sorts = matched && matched.size ? Array.from(matched).join(',') : null;
      }
    }
  } else {
    const coverage = annotateOfferCoverage(rawItems, { excludeAds: shouldExcludeAds });
    multiOfferSkuCount = coverage.multiOfferSkuCount;
  }
  const preFilterCount = items.length;
  if (titleIncludeRe || titleExcludeRe || exactTitleRe) {
    items = items.filter((item) => {
      const title = item.name || '';
      if (titleIncludeRe && !titleIncludeRe.test(title)) return false;
      if (titleExcludeRe && titleExcludeRe.test(title)) return false;
      if (exactTitleRe && !exactTitleRe.test(title)) return false;
      return true;
    });
  }
  const filteredOutCount = preFilterCount - items.length;
  const titleMatchSharePct =
    (titleIncludeRe || titleExcludeRe || exactTitleRe) && preFilterCount > 0
      ? Math.round((items.length / preFilterCount) * 10000) / 100
      : null;
  if (
    (rankBy !== undefined && rankBy !== null) ||
    (top !== undefined && top !== null)
  ) {
    items = rankAndLimitProducts(items, { rankBy, top }).items;
  }
  const uniqueSkuCount = new Set(items.map((item) => item.sku || item.offer_code).filter(Boolean)).size;
  const sharedPoolStats = annotateSharedReviewPools(items);
  const withBsr = items.filter(
    (item) =>
      item.bsr_numeric !== null &&
      item.bsr_numeric !== undefined &&
      Number.isFinite(Number(item.bsr_numeric)),
  ).length;
  const withRating = items.filter(
    (item) =>
      item.rating_value !== null &&
      item.rating_value !== undefined &&
      Number.isFinite(Number(item.rating_value)),
  ).length;
  const bsrCoveragePct =
    items.length > 0 ? Math.round((withBsr / items.length) * 10000) / 100 : 0;
  const ratedCoveragePct =
    items.length > 0 ? Math.round((withRating / items.length) * 10000) / 100 : 0;
  const coveragePct =
    nbHits !== null && nbHits > 0
      ? Math.min(100, Math.round((organicUniqueBeforeFilter / nbHits) * 10000) / 100)
      : null;
  const cappedByPages = Boolean(
    nbHits !== null &&
      organicUniqueBeforeFilter < nbHits &&
      pagesFetched >= (nbPages || maxPagesAllowed),
  );
  let coverageNote = null;
  if (pagesCapped || cappedByPages) {
    if (sweepSorts) {
      if (nbHits !== null && organicUniqueBeforeFilter < nbHits) {
        coverageNote = `Multi-sort sweep (${sortsToRun.join(',')}) captured ${organicUniqueBeforeFilter}/${nbHits} unique organic SKUs (${coveragePct}% coverage).`;
      }
    } else {
      coverageNote = `Partial sample: captured ${organicUniqueBeforeFilter}/${nbHits} organic SKUs (${coveragePct}% coverage; search/category capped at ${nbPages} pages). Use --sweep-sorts to merge multiple sort slices for broader coverage.`;
    }
  }

  return {
    site: siteConfig.site,
    currency: siteConfig.currency,
    sourceType: isSearch ? 'search' : 'category',
    targetKey,
    query: isSearch ? rawQuery : null,
    capturedAtUtc,
    items,
    facets,
    breadcrumbs,
    nbHits,
    nbPages,
    pagesFetched,
    rawRowCount,
    uniqueSkuCount,
    adCount,
    organicRawCount,
    adSharePct,
    pagesCapped,
    filteredOutCount,
    titleMatchSharePct,
    priceField: 'effective_price (sale_price ?? price ?? best_price)',
    duplicateCount,
    excludeAds: shouldExcludeAds,
    dedupe: shouldDedupe,
    keepOffers: shouldKeepOffers,
    multiOfferSkuCount,
    hitsPerPageObserved,
    startPage,
    endPage: maxPageFetched || startPage,
    maxPagesAllowed,
    bsrCoveragePct,
    ratedCoveragePct,
    rankBy: rankBy ?? null,
    top: top ?? null,
    fulfillment: options.fulfillment ?? 'all',
    coveragePct,
    coverageNote,
    organicUniqueBeforeFilter,
    sweepSorts,
    sortsFetched: sortsToRun,
    perSliceStats: sweepSorts ? perSliceStats : null,
    sharedReviewPoolGroupCount: sharedPoolStats.sharedReviewPoolGroupCount,
    sharedReviewPoolSkuCount: sharedPoolStats.sharedReviewPoolSkuCount,
    filters: {
      sort: options.sort || sortsToRun[0] || 'popularity',
      newArrivals: options.newArrivals || null,
      priceDrop: options.priceDrop || null,
      brand: options.brand || null,
      partner: options.partner || null,
      titleInclude: options.titleInclude || null,
      titleExclude: options.titleExclude || null,
      exactTitle: options.exactTitle || null,
      startPage,
      rankBy: rankBy ?? null,
      top: top ?? null,
    },
  };
}

export async function fetchCategory(session, options = {}) {
  return collectCatalog(session, options, false);
}

export async function fetchSearch(session, options = {}) {
  const merged = { ...options, query: options.query ?? options.slugOrSearch ?? options.queryText };
  return collectCatalog(session, merged, true);
}

function normalizeSuggestions(payload) {
  let list = [];
  if (Array.isArray(payload)) list = payload;
  else if (isPlainObject(payload)) {
    for (const key of ['suggestions', 'data', 'results', 'queries', 'terms', 'items', 'hits']) {
      if (Array.isArray(payload[key])) {
        list = payload[key];
        break;
      }
    }
    if (!list.length && isPlainObject(payload.data)) {
      for (const key of ['suggestions', 'results', 'queries', 'terms', 'items']) {
        if (Array.isArray(payload.data[key])) {
          list = payload.data[key];
          break;
        }
      }
    }
  }
  return list
    .map((item) => {
      if (typeof item === 'string') return item;
      if (isPlainObject(item)) {
        const value = item.query ?? item.text ?? item.name ?? item.term ?? item.label ?? item.value ?? item.title;
        if (typeof value === 'string') return value;
      }
      return null;
    })
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim());
}

export async function fetchSuggestions(session, { site, query, fallback = true } = {}) {
  const siteConfig = resolveSite(site);
  const q = String(query ?? '').trim();
  if (!q) {
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Suggestion query is required.');
  }
  const fetchSuggestionsFor = async (term) => {
    const url = `${CATALOG_BASE}/suggestions?q=${encodeURIComponent(term)}`;
    const response = await session.fetchApiJson({
      site: siteConfig.site,
      url,
      method: 'GET',
      headers: { 'x-locale': siteConfig.locale, 'x-mp-country': siteConfig.country },
    });
    return normalizeSuggestions(response.data);
  };
  const suggestions = await fetchSuggestionsFor(q);
  let hint = null;
  let fallbackQuery = null;
  let fallbackSuggestions = [];
  const tokens = q.split(/\s+/).filter(Boolean);
  if (suggestions.length === 0 && tokens.length >= 2) {
    hint =
      'Noon search suggestions match short prefixes/roots; multi-word phrases often return 0 items. Try 1-2 short core words (e.g. "sata ssd" or "ssd").';
    if (fallback !== false) {
      const rawCandidates =
        tokens.length >= 3 ? [tokens.slice(0, 2).join(' '), tokens[0]] : [tokens[0]];
      const seen = new Set([q.toLowerCase()]);
      const candidates = [];
      for (const candidate of rawCandidates) {
        const trimmed = candidate.trim();
        const key = trimmed.toLowerCase();
        if (!trimmed || seen.has(key)) continue;
        seen.add(key);
        candidates.push(trimmed);
      }
      for (const candidate of candidates.slice(0, 2)) {
        const candidateSuggestions = await fetchSuggestionsFor(candidate);
        if (candidateSuggestions.length > 0) {
          fallbackQuery = candidate;
          fallbackSuggestions = candidateSuggestions;
          break;
        }
      }
    }
  }
  return {
    site: siteConfig.site,
    currency: siteConfig.currency,
    query: q,
    count: suggestions.length,
    suggestions,
    hint,
    fallbackQuery,
    fallbackCount: fallbackSuggestions.length,
    fallbackSuggestions,
  };
}

function flattenLdJson(ldJson) {
  const out = [];
  const walk = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!isPlainObject(node)) return;
    out.push(node);
    if (node['@graph']) walk(node['@graph']);
  };
  walk(ldJson);
  return out;
}

function extractEarliestReviewDate(ldNodes) {
  const dates = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (/^(?:datePublished|dateCreated|published|updatedAt)$/i.test(key) && typeof value === 'string') {
        if (Number.isFinite(Date.parse(value))) dates.push(value);
      } else if (typeof value === 'object') {
        visit(value);
      }
    }
  };
  for (const node of ldNodes) visit(node);
  if (!dates.length) return null;
  dates.sort((a, b) => Date.parse(a) - Date.parse(b));
  return dates[0];
}

function extractCategoryPaths(ldNodes, siteConfig) {
  const paths = [];
  const sitePrefix = String(siteConfig.urlPrefix || siteConfig.site).toLowerCase();
  const addPathFromUrl = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    try {
      const parsed = new URL(raw.startsWith('http') ? raw : raw.startsWith('/') ? raw : `/${raw}`, 'https://www.noon.com');
      const segments = parsed.pathname
        .split('/')
        .filter(Boolean)
        .map((segment) => decodeURIComponent(segment));
      if (segments.length && segments[0].toLowerCase() === sitePrefix) segments.shift();
      if (!segments.length) return;
      const joined = segments.join('/').toLowerCase();
      if (!paths.includes(joined)) paths.push(joined);
    } catch {
      // ignore malformed breadcrumb entries
    }
  };
  for (const node of ldNodes) {
    if (!isPlainObject(node)) continue;
    const type = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
    if (!type.some((t) => String(t).toLowerCase() === 'breadcrumblist')) continue;
    const items = Array.isArray(node.itemListElement) ? node.itemListElement : [];
    for (const item of items) {
      if (!isPlainObject(item)) continue;
      const rawUrl = item.item || item.url || item['@id'] || null;
      if (isPlainObject(rawUrl)) addPathFromUrl(rawUrl['@id'] || rawUrl.url);
      else addPathFromUrl(rawUrl);
    }
  }
  return paths.sort((a, b) => b.split('/').length - a.split('/').length);
}

function emptyCarousels() {
  return {
    same_brand: [],
    other_brands: [],
    sponsored: [],
    vertical_sponsored: [],
  };
}

async function fetchPdpCarousels(session, { siteConfig, carouselBody }) {
  const carousels = emptyCarousels();
  const dealExpires = [];
  try {
    const carouselResponse = await session.fetchApiJson({
      site: siteConfig.site,
      url: 'https://www.noon.com/_vs/mp/mp-customer-discovery-api/api/pdp/carousels',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-locale': siteConfig.locale,
        'x-mp-country': siteConfig.country,
      },
      body: JSON.stringify(carouselBody),
    });
    const payload = carouselResponse.data || {};
    for (const section of Object.keys(carousels)) {
      const hits = Array.isArray(payload?.[section]?.hits) ? payload[section].hits : [];
      carousels[section] = hits.map((hit, index) => {
        const normalized = normalizeCatalogHit(hit, {
          site: siteConfig.site,
          currency: siteConfig.currency,
          page: 1,
          rankOnPage: index + 1,
          capturedAtUtc: new Date().toISOString(),
        });
        const dealExpiresValue = hit.deal_expires ?? hit.dealExpires ?? null;
        if (dealExpiresValue) {
          dealExpires.push({ sku: normalized.sku, section, dealExpires: dealExpiresValue });
        }
        return { ...normalized, deal_expires: dealExpiresValue };
      });
    }
  } catch (err) {
    if (err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED) throw err;
    // Carousels are supplementary; keep PDP data when discovery API fails.
  }
  return { carousels, dealExpires };
}

function normalizeApiOffer(offer, variant, product) {
  const raw = isPlainObject(offer) ? offer : {};
  const sellerLab = isPlainObject(raw.partner_ratings_sellerlab) ? raw.partner_ratings_sellerlab : {};
  const price = toNumberOrNull(firstDefined(raw, ['price', 'regular_price', 'list_price']));
  const salePrice = toNumberOrNull(firstDefined(raw, ['sale_price', 'salePrice', 'offer_price']));
  const effectivePrice =
    toNumberOrNull(firstDefined(raw, ['effective_price', 'effectivePrice'])) ??
    salePrice ??
    price ??
    null;
  const stock = toNumberOrNull(
    firstDefined(raw, ['stock', 'stock_quantity', 'inventory', 'quantity', 'stock_minimum_quantity']),
  );
  const { fulfillmentType, isExpress } = normalizeFulfillment(raw);
  const storeName =
    raw.store_name ||
    raw.storeName ||
    raw.seller_name ||
    raw.sellerName ||
    (isPlainObject(raw.seller) ? raw.seller.name || raw.seller.store_name : null) ||
    null;
  const sellerRating =
    toNumberOrNull(firstDefined(raw, ['seller_rating', 'sellerRating', 'partner_rating'])) ??
    toNumberOrNull(sellerLab.partner_rating) ??
    toNumberOrNull(raw.seller?.rating);
  const sellerPositivePct =
    toNumberOrNull(firstDefined(raw, ['seller_positive_pct', 'positive_seller_rating', 'sellerPositivePct'])) ??
    toNumberOrNull(sellerLab.positive_seller_rating);
  const sellerRatingCount =
    toNumberOrNull(firstDefined(raw, ['seller_rating_count', 'num_of_rating', 'sellerRatingCount'])) ??
    toNumberOrNull(sellerLab.num_of_rating);
  let isBuyable;
  if (typeof raw.is_buyable === 'boolean') isBuyable = raw.is_buyable;
  else if (typeof raw.isBuyable === 'boolean') isBuyable = raw.isBuyable;
  else if (typeof raw.buyable === 'boolean') isBuyable = raw.buyable;
  else isBuyable = stock !== null ? stock > 0 : false;
  return {
    offer_code: raw.offer_code ?? raw.offerCode ?? null,
    sku: raw.sku ?? product?.sku ?? null,
    sku_config:
      raw.sku_config ?? raw.skuConfig ?? variant?.sku_config ?? variant?.skuConfig ?? null,
    variant: variant?.variant ?? null,
    store_name: storeName,
    partner_code: raw.partner_code ?? raw.partnerCode ?? raw.seller_code ?? raw.sellerCode ?? null,
    price,
    sale_price: salePrice,
    effective_price: effectivePrice,
    stock,
    is_express: isExpress,
    fulfillment_type: fulfillmentType,
    delivery_eta: extractDeliveryEta(raw),
    warranty: raw.warranty ?? raw.warranty_text ?? raw.warrantyText ?? null,
    seller_rating: sellerRating,
    seller_positive_pct: sellerPositivePct,
    seller_rating_count: sellerRatingCount,
    is_buyable: isBuyable,
    is_bestseller: Boolean(raw.is_bestseller ?? raw.isBestseller ?? raw.best_seller ?? false),
    nudges: Array.isArray(raw.nudges) ? raw.nudges : [],
  };
}

function extractApiBreadcrumbs(product) {
  for (const key of ['breadcrumbs', 'breadCrumbs', 'bread_crumbs', 'breadcrumb']) {
    if (Array.isArray(product[key])) return product[key];
  }
  if (isPlainObject(product.category) && Array.isArray(product.category.breadcrumbs)) {
    return product.category.breadcrumbs;
  }
  return [];
}

function extractApiFbtOffers(product) {
  let list = [];
  for (const key of ['fbt_offers', 'fbtOffers', 'frequently_bought_together', 'fbt', 'bought_together']) {
    const value = product[key];
    if (Array.isArray(value)) {
      list = value;
      break;
    }
    if (isPlainObject(value) && Array.isArray(value.offers)) {
      list = value.offers;
      break;
    }
    if (isPlainObject(value) && Array.isArray(value.products)) {
      list = value.products;
      break;
    }
  }
  return list
    .map((item) => {
      if (!isPlainObject(item)) return null;
      const sku = item.sku ?? item.offer?.sku ?? item.product_sku ?? item.productSku ?? null;
      const url =
        item.url ??
        item.pdp_url ??
        item.product_url ??
        item.pdpUrl ??
        item.productUrl ??
        item.link ??
        null;
      const imageUrl =
        item.image_url ??
        item.imageUrl ??
        (Array.isArray(item.image_urls) ? item.image_urls[0] : null) ??
        null;
      return { sku, url, image_url: imageUrl };
    })
    .filter(Boolean);
}

function extractApiImages(product) {
  if (Array.isArray(product.images)) return product.images;
  if (Array.isArray(product.image_urls)) return product.image_urls;
  if (typeof product.image_url === 'string' && product.image_url) return [product.image_url];
  if (Array.isArray(product.image)) return product.image;
  if (typeof product.image === 'string' && product.image) return [product.image];
  return [];
}

export function parseConditionalCouponOffer(discountTags, effectivePrice) {
  const rawList = Array.isArray(discountTags)
    ? discountTags
    : discountTags && typeof discountTags === 'object'
      ? [discountTags]
      : typeof discountTags === 'string' && discountTags.trim()
        ? [{ code: discountTags.trim() }]
        : [];
  const normalizedTags = [];
  for (const raw of rawList) {
    if (!isPlainObject(raw) && typeof raw !== 'string') continue;
    const source = typeof raw === 'string' ? { title: raw } : raw;
    const codeRaw =
      source.code ??
      source.discount_tag_code ??
      source.discount_code ??
      source.coupon_code ??
      source.tag_code ??
      null;
    const code =
      codeRaw === null || codeRaw === undefined || String(codeRaw).trim() === ''
        ? null
        : String(codeRaw).trim();
    const title = stripHtml(
      source.title ?? source.discount_tag_title ?? source.name ?? null,
    );
    const detail = stripHtml(
      source.detail ??
        source.discount_tag_detail ??
        source.description ??
        source.tag_detail ??
        null,
    );
    const termsRaw = source.terms ?? source.discount_tag_terms ?? source.term ?? null;
    let terms = null;
    if (Array.isArray(termsRaw)) {
      const cleaned = termsRaw
        .map((item) =>
          stripHtml(
            typeof item === 'string'
              ? item
              : item === null || item === undefined
                ? null
                : String(item),
          ),
        )
        .filter((item) => typeof item === 'string' && item.length > 0);
      terms = cleaned.length ? cleaned : null;
    } else if (typeof termsRaw === 'string' && termsRaw.trim()) {
      terms = stripHtml(termsRaw);
    } else if (termsRaw !== null && termsRaw !== undefined) {
      terms = stripHtml(String(termsRaw));
    }
    const autoApplied = Boolean(
      source.autoApplied ??
        source.auto_applied ??
        source.discount_tag_autoapplied ??
        source.autoApply ??
        false,
    );
    const urlRaw =
      source.url ??
      source.discount_canonical_url ??
      source.discount_url ??
      source.canonical_url ??
      source.link ??
      null;
    const url = typeof urlRaw === 'string' && urlRaw.trim() ? urlRaw.trim() : null;
    if (!code && !title && !detail && !terms && !url) continue;
    normalizedTags.push({ code, title, detail, terms, autoApplied, url });
  }
  const allCouponCodes = [];
  for (const tag of normalizedTags) {
    if (tag.code && !allCouponCodes.includes(tag.code)) allCouponCodes.push(tag.code);
  }
  let bestPriceWithOffers = null;
  const basePrice = toNumberOrNull(effectivePrice);
  for (const tag of normalizedTags) {
    const pctSource = [tag.detail, tag.title]
      .filter((value) => typeof value === 'string' && value)
      .join(' ');
    const pctMatch = pctSource.match(/(\d+(?:\.\d+)?)\s*%/i);
    if (!pctMatch) continue;
    const discountPct = Number(pctMatch[1]);
    if (!Number.isFinite(discountPct) || discountPct <= 0) continue;
    const termsText = Array.isArray(tag.terms)
      ? tag.terms.join(' ')
      : typeof tag.terms === 'string'
        ? tag.terms
        : '';
    const combined = `${tag.detail || ''} ${termsText}`;
    const capMatch = combined.match(
      /up\s+to\s+(?:[A-Z]{3}\s*)?(\d+(?:\.\d+)?)|max\.?[\s\v]*(?:cashback|discount|off)?[\s\v]*(?:is\s*)?(?:[A-Z]{3}\s*)?(\d+(?:\.\d+)?)/i,
    );
    let capAmount = null;
    if (capMatch) {
      const rawCap = capMatch[1] ?? capMatch[2];
      const parsedCap = rawCap !== undefined && rawCap !== null ? Number(rawCap) : NaN;
      if (Number.isFinite(parsedCap)) capAmount = parsedCap;
    }
    const minMatch = combined.match(
      /(?:order\s+value\s+of|minimum\s+(?:order|spend)\s*(?:of)?)\s*(?:[A-Z]{3}\s*)?(\d+(?:\.\d+)?)/i,
    );
    let minOrderAmount = null;
    if (minMatch) {
      const parsedMin = Number(minMatch[1]);
      if (Number.isFinite(parsedMin)) minOrderAmount = parsedMin;
    }
    if (
      basePrice !== null &&
      basePrice > 0 &&
      (minOrderAmount === null || basePrice >= minOrderAmount)
    ) {
      const rawSave = basePrice * (discountPct / 100);
      const save =
        Math.round((capAmount !== null ? Math.min(rawSave, capAmount) : rawSave) * 100) / 100;
      const price = Math.round((basePrice - save) * 100) / 100;
      bestPriceWithOffers = {
        price,
        save,
        couponCode: tag.code,
        title: tag.title,
        detail: tag.detail,
        terms: tag.terms,
        minOrderAmount,
        capAmount,
        conditional: true,
        source: 'v3_discount_tags_estimated',
        stackable: false,
        couponRule: 'best_single_coupon_only',
      };
      break;
    }
  }
  return {
    discountTags: normalizedTags,
    allCouponCodes,
    bestPriceWithOffers,
  };
}

export function normalizePdpApiResponse(payload, { siteConfig, sku, pdpUrl } = {}) {
  const p = isPlainObject(payload?.product) ? payload.product : null;
  if (!p) return null;
  const config = siteConfig || resolveSite(undefined);
  const specifications = {};
  if (Array.isArray(p.specifications)) {
    for (const spec of p.specifications) {
      if (isPlainObject(spec) && spec.name !== undefined) {
        specifications[spec.name] = spec.value ?? null;
      }
    }
  }
  const allOffers = [];
  const offerPairs = [];
  if (Array.isArray(p.variants)) {
    for (const variant of p.variants) {
      if (!isPlainObject(variant)) continue;
      const offers = Array.isArray(variant.offers) ? variant.offers : [];
      for (const offer of offers) {
        const normalizedOffer = normalizeApiOffer(offer, variant, p);
        allOffers.push(normalizedOffer);
        offerPairs.push({
          raw: isPlainObject(offer) ? offer : {},
          normalized: normalizedOffer,
        });
      }
    }
  }
  const primaryPair =
    offerPairs.find(
      (pair) =>
        pair.normalized.offer_code &&
        p.offer_code !== undefined &&
        p.offer_code !== null &&
        String(pair.normalized.offer_code) === String(p.offer_code),
    ) ||
    offerPairs[0] ||
    null;
  const primaryOffer = primaryPair ? primaryPair.normalized : {};
  const primaryOfferRaw =
    primaryPair && isPlainObject(primaryPair.raw) && Object.keys(primaryPair.raw).length
      ? primaryPair.raw
      : p;
  const primaryNudges = Array.isArray(primaryOfferRaw.nudges)
    ? primaryOfferRaw.nudges
    : Array.isArray(primaryOffer.nudges)
      ? primaryOffer.nudges
      : [];
  const nudgeSource = { ...primaryOfferRaw, nudges: primaryNudges };
  const lowStockNudge = extractLowStockNudge(nudgeSource);
  const lowStockNudgeValue = extractLowStockNudgeValue(nudgeSource, lowStockNudge);
  const isSellingFast = isSellingFastHit(nudgeSource);
  const lowestPriceWindow = extractLowestPriceWindow(nudgeSource);
  const nudgesStructured = normalizeStructuredNudges(nudgeSource);
  let bsrInfo = { best_seller_rank: null, bsr_numeric: null, bsr_category: null };
  const exploreCta = isPlainObject(p.best_seller?.best_seller_explore_cta)
    ? p.best_seller.best_seller_explore_cta
    : null;
  if (exploreCta) {
    const ctaTitle = stripHtml(exploreCta.title ?? exploreCta.text ?? null);
    const rankRaw = exploreCta.rank ?? exploreCta.best_seller_rank ?? null;
    const categoryRaw =
      exploreCta.category_code ??
      exploreCta.categoryCode ??
      exploreCta.bsr_category ??
      null;
    bsrInfo = parseBsrInfo({
      best_seller_rank: rankRaw,
      bsr_category: categoryRaw,
      nudges: ctaTitle ? [{ text: ctaTitle }] : [],
    });
  }
  if (bsrInfo.best_seller_rank === null && bsrInfo.bsr_numeric === null) {
    const nudgeBsr = parseBsrInfo({ nudges: primaryNudges });
    bsrInfo = {
      best_seller_rank: nudgeBsr.best_seller_rank,
      bsr_numeric: nudgeBsr.bsr_numeric,
      bsr_category: bsrInfo.bsr_category ?? nudgeBsr.bsr_category,
    };
  }
  const offerPrices = allOffers
    .map((offer) => offer.effective_price)
    .filter((value) => value !== null && value !== undefined && Number.isFinite(Number(value)))
    .map((value) => Number(value));
  const minOfferPrice = offerPrices.length ? Math.min(...offerPrices) : null;
  const maxOfferPrice = offerPrices.length ? Math.max(...offerPrices) : null;
  const totalOffersCount = allOffers.length;
  const otherOffersCount = Math.max(0, allOffers.length - 1);
  const model =
    specifications['Model Number'] ||
    specifications['Model Name'] ||
    p.model_number ||
    p.modelNumber ||
    null;
  const color = specifications['Color'] || specifications['Colour'] || null;
  const title = p.product_title || p.title || p.name || null;
  const name = p.product_title || p.name || p.title || null;
  const ratingSource = isPlainObject(p.rating)
    ? p.rating
    : isPlainObject(p.product_rating)
      ? p.product_rating
      : {};
  const ratingValue =
    toNumberOrNull(firstDefined(p, ['rating_value', 'ratingValue'])) ??
    toNumberOrNull(ratingSource.value ?? ratingSource.ratingValue);
  const ratingCount =
    toNumberOrNull(firstDefined(p, ['rating_count', 'ratingCount'])) ??
    toNumberOrNull(ratingSource.count ?? ratingSource.reviewCount);
  const resolvedSku = p.sku || sku || null;
  const resolvedPdpUrl =
    pdpUrl ||
    (resolvedSku
      ? `https://www.noon.com/${config.urlPrefix}/-/${encodeURIComponent(resolvedSku)}/p/`
      : null);
  const primaryPrice = primaryOffer.price ?? null;
  const primarySalePrice = primaryOffer.sale_price ?? null;
  const primaryEffectivePrice =
    primaryOffer.effective_price ?? primarySalePrice ?? primaryPrice ?? null;
  const extractRawDiscountTags = (source) => {
    if (!isPlainObject(source)) return [];
    if (Array.isArray(source.discount_tags) && source.discount_tags.length) {
      return source.discount_tags;
    }
    if (isPlainObject(source.discount_tags)) return [source.discount_tags];
    if (
      source.discount_tag_code ||
      source.discount_tag_title ||
      source.discount_tag_detail ||
      source.discount_tag_terms
    ) {
      return [
        {
          code: source.discount_tag_code,
          title: source.discount_tag_title,
          detail: source.discount_tag_detail,
          terms: source.discount_tag_terms,
          url: source.discount_canonical_url ?? source.discount_url ?? null,
        },
      ];
    }
    return [];
  };
  let rawDiscountTags = extractRawDiscountTags(primaryOfferRaw);
  if (!rawDiscountTags.length && primaryOfferRaw !== p) {
    rawDiscountTags = extractRawDiscountTags(p);
  }
  const { discountTags, allCouponCodes, bestPriceWithOffers } =
    parseConditionalCouponOffer(rawDiscountTags, primaryEffectivePrice);
  const rawPaymentOffers = Array.isArray(primaryOfferRaw.payment_offers)
    ? primaryOfferRaw.payment_offers
    : primaryOfferRaw.payment_offers?.items ??
      (Array.isArray(p.payment_offers) ? p.payment_offers : p.payment_offers?.items) ??
      [];
  const paymentOffers = Array.isArray(rawPaymentOffers)
    ? rawPaymentOffers
        .filter((item) => isPlainObject(item))
        .map((item) => ({
          name: item.name ?? null,
          message: stripHtml(item.message),
        }))
    : [];
  const rawCobrand =
    primaryOfferRaw.cobrand_cashback_data ?? p.cobrand_cashback_data ?? null;
  let cobrandCashback = null;
  if (isPlainObject(rawCobrand)) {
    const cleanedCobrand = {};
    for (const [key, value] of Object.entries(rawCobrand)) {
      const message = isPlainObject(value) ? stripHtml(value.message) : stripHtml(value);
      if (message !== null && message !== undefined && message !== '') {
        cleanedCobrand[key] = message;
      }
    }
    cobrandCashback = Object.keys(cleanedCobrand).length ? cleanedCobrand : null;
  }
  return {
    dataSource: 'catalog_v3_pdp_api',
    site: config.site,
    currency: p.currency || config.currency,
    sku: resolvedSku,
    pdpUrl: resolvedPdpUrl,
    url: resolvedPdpUrl,
    title,
    name,
    description: p.long_description || p.description || null,
    featureBullets: Array.isArray(p.feature_bullets) ? p.feature_bullets : [],
    brand: p.brand || null,
    brandCode: p.brand_code || p.brandCode || null,
    categoryCode: p.category_code || p.categoryCode || null,
    breadcrumbs: extractApiBreadcrumbs(p),
    manufacturer: null,
    model,
    color,
    images: extractApiImages(p),
    specifications,
    offers: {
      price: primaryPrice,
      salePrice: primarySalePrice,
      effectivePrice: primaryEffectivePrice,
      listPrice: primaryPrice,
      currency: p.currency || config.currency,
      seller: primaryOffer.store_name ?? null,
      offerCode: primaryOffer.offer_code ?? p.offer_code ?? null,
      stock: primaryOffer.stock ?? null,
      deliveryEta: primaryOffer.delivery_eta ?? null,
      warranty: primaryOffer.warranty ?? null,
      offerCount: totalOffersCount,
      minOfferPrice,
      maxOfferPrice,
      validFrom: null,
      priceValidUntil: null,
      availability: primaryOffer.is_buyable ? 'https://schema.org/InStock' : null,
    },
    allOffers,
    totalOffersCount,
    otherOffersCount,
    otherOffersText: otherOffersCount > 0 ? `${otherOffersCount} offers from other sellers` : null,
    rating: {
      value: ratingValue,
      count: ratingCount,
      best: 5,
    },
    groups: Array.isArray(p.groups) ? p.groups : [],
    fbtOffers: extractApiFbtOffers(p),
    bestSeller: p.best_seller ?? null,
    bestSellerRank: bsrInfo.best_seller_rank,
    bsrNumeric: bsrInfo.bsr_numeric,
    bsrCategory: bsrInfo.bsr_category,
    lowStockNudge,
    lowStockNudgeValue,
    isSellingFast,
    lowestPriceWindow,
    nudgesStructured,
    aiOverview: p.ai_overview ?? null,
    earliestReviewDate: null,
    carousels: emptyCarousels(),
    dealExpires: [],
    discountTags,
    allCouponCodes,
    bestPriceWithOffers,
    paymentOffers,
    cobrandCashback,
    capturedNetworkCount: 1,
  };
}

function buildApiCarouselBody(product, sku, pdp) {
  const p = isPlainObject(product) ? product : {};
  const body = {
    event: 'page-detail',
    sku,
    skuConfig: p.sku_config || p.skuConfig || p.sku || sku,
    pageSize: 50,
    rawQuery: 'ps=true',
  };
  const brandRaw = p.brand_code || p.brandCode || p.brand || null;
  if (brandRaw) {
    body.brandCode = String(brandRaw).toLowerCase().replace(/[^a-z0-9]+/g, '');
  }
  const categoryCode = p.category_code || p.categoryCode || null;
  if (categoryCode) body.categories = [String(categoryCode).toLowerCase()];
  const primaryOffer = Array.isArray(pdp?.allOffers) ? pdp.allOffers[0] : null;
  const price = pdp?.offers?.price;
  if (price !== null && price !== undefined && Number.isFinite(Number(price))) body.price = Number(price);
  const offerCode =
    p.offer_code || p.offerCode || primaryOffer?.offer_code || pdp?.offers?.offerCode || null;
  if (offerCode) body.offerCode = offerCode;
  return body;
}

export async function fetchPdp(
  session,
  { site, skuOrUrl, mode = 'auto', withCarousels = true } = {},
) {
  if (!['auto', 'api', 'ssr'].includes(mode)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid PDP mode "${mode}". Use auto, api, or ssr.`,
    );
  }
  const normalizedSku = normalizeSkuInput(skuOrUrl);
  const siteKey = site || normalizedSku.inferredSite || undefined;
  const siteConfig = resolveSite(siteKey);
  const sku = normalizedSku.sku;
  const pdpUrl =
    normalizedSku.pdpUrl ||
    `https://www.noon.com/${siteConfig.urlPrefix}/-/${encodeURIComponent(sku)}/p/`;

  if (mode === 'api' || mode === 'auto') {
    const apiUrl = `${CATALOG_BASE}/u/-/${encodeURIComponent(sku)}/p/`;
    let apiResult = null;
    let apiError = null;
    let payloadData = null;
    try {
      const response = await session.fetchApiJson({
        site: siteConfig.site,
        url: apiUrl,
        method: 'GET',
        headers: { 'x-locale': siteConfig.locale, 'x-mp-country': siteConfig.country },
      });
      payloadData = response?.data ?? null;
      apiResult = normalizePdpApiResponse(payloadData, { siteConfig, sku, pdpUrl });
    } catch (err) {
      if (err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED) throw err;
      apiError = err;
    }
    if (apiResult) {
      if (withCarousels !== false) {
        const product = isPlainObject(payloadData?.product) ? payloadData.product : {};
        const carouselBody = buildApiCarouselBody(product, sku, apiResult);
        const { carousels, dealExpires } = await fetchPdpCarousels(session, {
          siteConfig,
          carouselBody,
        });
        apiResult.carousels = carousels;
        apiResult.dealExpires = dealExpires;
      }
      return apiResult;
    }
    if (mode === 'api') {
      if (apiError) throw apiError;
      throw new NoonToolError(
        ERROR_CODES.UPSTREAM_HTTP_ERROR,
        `Noon PDP API returned no product for SKU ${sku}`,
      );
    }
  }

  const snapshot = await session.loadPageSnapshot({
    site: siteConfig.site,
    url: pdpUrl,
  });
  const ldNodes = flattenLdJson(snapshot.ldJson);
  const productNode =
    ldNodes.find((node) => String(node['@type']).toLowerCase() === 'product') || null;
  const offerNodeRaw = productNode?.offers;
  const offerNode = Array.isArray(offerNodeRaw) ? offerNodeRaw[0] : offerNodeRaw || {};
  const aggregateRating = productNode?.aggregateRating || {};
  const brandName = isPlainObject(productNode?.brand)
    ? productNode.brand.name
    : productNode?.brand || null;
  const manufacturer = isPlainObject(productNode?.manufacturer)
    ? productNode.manufacturer.name
    : productNode?.manufacturer || null;
  const specifications = {};
  if (Array.isArray(productNode?.additionalProperty)) {
    for (const prop of productNode.additionalProperty) {
      if (prop && prop.name !== undefined) {
        specifications[prop.name] = prop.value ?? null;
      }
    }
  }
  const earliestReviewDate = extractEarliestReviewDate(ldNodes);

  let carousels = emptyCarousels();
  let dealExpires = [];
  if (withCarousels !== false) {
    const categoryPaths = extractCategoryPaths(ldNodes, siteConfig);
    const carouselBody = {
      event: 'page-detail',
      sku,
      skuConfig: productNode?.skuConfig || sku,
      pageSize: 50,
      rawQuery: 'ps=true',
    };
    if (brandName) {
      carouselBody.brandCode = String(brandName).toLowerCase().replace(/[^a-z0-9]+/g, '');
    }
    if (categoryPaths.length) {
      carouselBody.categories = [categoryPaths[0]];
    }
    if (toNumberOrNull(offerNode?.price) !== null) {
      carouselBody.price = toNumberOrNull(offerNode.price);
    }
    if (isPlainObject(productNode?.offers) && productNode.offers.url) {
      try {
        const offerCode = new URL(productNode.offers.url).searchParams.get('o');
        if (offerCode) carouselBody.offerCode = offerCode;
      } catch {
        // ignore malformed offer URL
      }
    }
    const carouselResult = await fetchPdpCarousels(session, { siteConfig, carouselBody });
    carousels = carouselResult.carousels;
    dealExpires = carouselResult.dealExpires;
  }

  const bestPriceDom =
    snapshot.bestPriceDom && typeof snapshot.bestPriceDom === 'object'
      ? snapshot.bestPriceDom
      : null;
  const allCouponCodes = Array.isArray(bestPriceDom?.allCouponCodes)
    ? bestPriceDom.allCouponCodes.filter((code) => typeof code === 'string' && code)
    : Array.isArray(snapshot.allCouponCodes)
      ? snapshot.allCouponCodes.filter((code) => typeof code === 'string' && code)
      : [];
  let bestPriceWithOffers = null;
  const domPrice = bestPriceDom ? toNumberOrNull(bestPriceDom.price) : null;
  if (domPrice !== null && domPrice > 0) {
    bestPriceWithOffers = {
      price: domPrice,
      save: bestPriceDom.save ?? null,
      couponCode: bestPriceDom.couponCode ?? null,
      note: bestPriceDom.note ?? null,
      conditional: true,
      source: 'pdp_dom_best_price_v2',
      stackable: false,
      couponRule: 'best_single_coupon_only',
    };
  }

  return {
    dataSource: 'pdp_ssr_ldjson',
    site: siteConfig.site,
    currency: siteConfig.currency,
    sku,
    pdpUrl,
    url: snapshot.url || pdpUrl,
    title: snapshot.title || productNode?.name || null,
    name: productNode?.name || snapshot.title || null,
    description: productNode?.description || null,
    featureBullets: [],
    brand: brandName,
    brandCode: null,
    categoryCode: null,
    breadcrumbs: [],
    manufacturer,
    model: productNode?.model || null,
    color: productNode?.color || null,
    images: Array.isArray(productNode?.image)
      ? productNode.image
      : productNode?.image
        ? [productNode.image]
        : [],
    specifications,
    offers: {
      price: toNumberOrNull(offerNode?.price),
      salePrice: toNumberOrNull(
        offerNode?.priceSpecification?.price ?? offerNode?.priceSpecification?.[0]?.price,
      ),
      effectivePrice: toNumberOrNull(offerNode?.price),
      currency: offerNode?.priceCurrency || siteConfig.currency,
      listPrice: toNumberOrNull(
        offerNode?.priceSpecification?.price ?? offerNode?.priceSpecification?.[0]?.price,
      ),
      validFrom: offerNode?.validFrom || null,
      priceValidUntil: offerNode?.priceValidUntil || null,
      availability: offerNode?.availability || null,
      seller: isPlainObject(offerNode?.seller) ? offerNode.seller.name : offerNode?.seller || null,
    },
    allOffers: [],
    totalOffersCount: null,
    otherOffersCount: snapshot.otherOffersCount ?? null,
    otherOffersText: snapshot.otherOffersText || null,
    rating: {
      value: toNumberOrNull(aggregateRating.ratingValue),
      count: toNumberOrNull(aggregateRating.reviewCount),
      best: toNumberOrNull(aggregateRating.bestRating),
    },
    groups: [],
    fbtOffers: [],
    bestSeller: null,
    bestSellerRank: null,
    bsrNumeric: null,
    bsrCategory: null,
    lowStockNudge: null,
    lowStockNudgeValue: null,
    isSellingFast: false,
    lowestPriceWindow: null,
    nudgesStructured: null,
    aiOverview: null,
    earliestReviewDate,
    carousels,
    dealExpires,
    discountTags: [],
    allCouponCodes,
    bestPriceWithOffers,
    paymentOffers: [],
    cobrandCashback: null,
    capturedNetworkCount: Array.isArray(snapshot.capturedNetworkJson)
      ? snapshot.capturedNetworkJson.length
      : 0,
  };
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
      // ignore CR; LF handles row termination
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.map((cells) => cells.map((cell) => cell.trim())).filter((cells) => cells.some((cell) => cell !== ''));
}

export function parseBatchSkuInputs(input, { fsModule } = {}) {
  const fsMod = fsModule || fsSync;
  const out = [];
  const seen = new Set();
  const addRaw = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    let sku;
    try {
      sku = normalizeSkuInput(trimmed).sku;
    } catch {
      return;
    }
    const normalized = String(sku || '').trim();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };
  const addEntries = (list) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (typeof entry === 'string') {
        addRaw(entry);
      } else if (isPlainObject(entry)) {
        const candidate =
          entry.sku ??
          entry.SKU ??
          entry.skuOrUrl ??
          entry.product_url ??
          entry.productUrl ??
          entry.pdp_url ??
          entry.url ??
          null;
        if (typeof candidate === 'string') addRaw(candidate);
      }
    }
  };
  const addText = (text, ext) => {
    const normalizedExt = String(ext || 'txt').toLowerCase();
    if (normalizedExt === 'json') {
      let root;
      try {
        root = JSON.parse(String(text || ''));
      } catch (err) {
        throw new NoonToolError(
          ERROR_CODES.INVALID_ARGS,
          `Invalid batch JSON: ${err.message}`,
        );
      }
      if (Array.isArray(root)) {
        addEntries(root);
      } else if (isPlainObject(root)) {
        for (const key of ['items', 'winners', 'rows', 'skus', 'data']) {
          if (Array.isArray(root[key])) {
            addEntries(root[key]);
            break;
          }
        }
        if (out.length === 0) addEntries([root]);
      }
      return;
    }
    if (normalizedExt === 'csv') {
      const rows = parseCsvRows(text);
      if (!rows.length) return;
      const header = rows[0].map((cell) => cell.toLowerCase());
      const skuIndex = header.indexOf('sku');
      const urlIndex = header.findIndex((cell) =>
        ['product_url', 'producturl', 'pdp_url', 'url'].includes(cell),
      );
      const hasHeader = skuIndex !== -1 || urlIndex !== -1;
      const dataRows = hasHeader ? rows.slice(1) : rows;
      for (const cells of dataRows) {
        if (!cells.length) continue;
        if (String(cells[0] || '').trim().startsWith('#')) continue;
        let candidate = null;
        if (hasHeader) {
          const skuCell = skuIndex !== -1 ? String(cells[skuIndex] || '').trim() : '';
          const urlCell = urlIndex !== -1 ? String(cells[urlIndex] || '').trim() : '';
          candidate = skuCell || urlCell || null;
        } else {
          candidate = String(cells[0] || '').trim() || null;
        }
        if (candidate) addRaw(candidate);
      }
      return;
    }
    for (const line of String(text || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      addRaw(trimmed);
    }
  };

  if (Array.isArray(input)) {
    addEntries(input);
  } else if (isPlainObject(input)) {
    addEntries([input]);
  } else if (typeof input === 'string') {
    const raw = input.trim();
    if (!raw) return out;
    const extMatch = raw.toLowerCase().match(/\.([a-z0-9]+)$/);
    const ext = extMatch ? extMatch[1] : null;
    if (ext === 'txt' || ext === 'csv' || ext === 'json') {
      let text;
      try {
        text = fsMod.readFileSync(raw, 'utf8');
      } catch (err) {
        throw new NoonToolError(
          ERROR_CODES.INVALID_ARGS,
          `Unable to read batch SKU file "${raw}": ${err.message}`,
        );
      }
      addText(text, ext);
    } else {
      for (const part of raw.split(',')) addRaw(part);
    }
  }
  return out;
}

function flattenPdpForBatch(pdp, siteConfig) {
  const offers = isPlainObject(pdp.offers) ? pdp.offers : {};
  const allOffers = Array.isArray(pdp.allOffers) ? pdp.allOffers : [];
  const specifications = isPlainObject(pdp.specifications) ? pdp.specifications : {};
  const sku = pdp.sku || null;
  const name = pdp.name || pdp.title || null;
  const sellerNames = [];
  for (const offer of allOffers) {
    if (offer && offer.store_name && !sellerNames.includes(offer.store_name)) {
      sellerNames.push(offer.store_name);
    }
  }
  if (!sellerNames.length && offers.seller) sellerNames.push(offers.seller);
  const bestPriceWithOffers =
    isPlainObject(pdp.bestPriceWithOffers) ? pdp.bestPriceWithOffers : null;
  const allCouponCodes = Array.isArray(pdp.allCouponCodes)
    ? pdp.allCouponCodes.filter((code) => typeof code === 'string' && code)
    : [];
  const row = {
    sku,
    site: pdp.site || siteConfig?.site || null,
    currency: pdp.currency || offers.currency || siteConfig?.currency || null,
    data_source: pdp.dataSource || null,
    brand: pdp.brand ?? null,
    brand_code: pdp.brandCode ?? null,
    name,
    model: pdp.model ?? null,
    color: pdp.color ?? null,
    category_code: pdp.categoryCode ?? null,
    price: offers.price ?? null,
    sale_price: offers.salePrice ?? null,
    effective_price: offers.effectivePrice ?? offers.salePrice ?? offers.price ?? null,
    stock: offers.stock ?? null,
    seller_name: offers.seller ?? null,
    total_offers_count: pdp.totalOffersCount ?? offers.offerCount ?? allOffers.length,
    other_offers_count: pdp.otherOffersCount ?? null,
    min_offer_price: offers.minOfferPrice ?? null,
    max_offer_price: offers.maxOfferPrice ?? null,
    all_sellers: sellerNames.join('; '),
    rating_value: pdp.rating?.value ?? null,
    rating_count: pdp.rating?.count ?? null,
    best_price_with_offers: bestPriceWithOffers?.price ?? null,
    best_price_save: bestPriceWithOffers?.save ?? null,
    best_price_coupon_code: bestPriceWithOffers?.couponCode ?? null,
    best_price_conditional: bestPriceWithOffers
      ? Boolean(bestPriceWithOffers.conditional ?? true)
      : null,
    best_price_stackable: bestPriceWithOffers
      ? Boolean(bestPriceWithOffers.stackable ?? false)
      : null,
    all_coupon_codes: allCouponCodes.length ? allCouponCodes.join('; ') : null,
    earliest_review_date: pdp.earliestReviewDate ?? null,
    spec_count: Object.keys(specifications).length,
    specifications_json: JSON.stringify(specifications),
    pdp_url: pdp.pdpUrl || pdp.url || null,
    best_seller_rank: pdp.bestSellerRank ?? null,
    bsr_numeric: pdp.bsrNumeric ?? null,
    bsr_category: pdp.bsrCategory ?? null,
    image_url: Array.isArray(pdp.images) && pdp.images.length ? pdp.images[0] : null,
    image_count: Array.isArray(pdp.images) ? pdp.images.length : 0,
    image_urls:
      Array.isArray(pdp.images) && pdp.images.length ? pdp.images.join('; ') : null,
    description: pdp.description ?? null,
    feature_bullets:
      Array.isArray(pdp.featureBullets) && pdp.featureBullets.length
        ? pdp.featureBullets.join(' | ')
        : null,
    ai_overview:
      pdp.aiOverview === null || pdp.aiOverview === undefined
        ? null
        : typeof pdp.aiOverview === 'string'
          ? pdp.aiOverview
          : JSON.stringify(pdp.aiOverview),
    low_stock_nudge_value: pdp.lowStockNudgeValue ?? null,
    is_selling_fast: Boolean(pdp.isSellingFast),
    lowest_price_window: pdp.lowestPriceWindow ?? null,
    nudges_structured: Array.isArray(pdp.nudgesStructured) ? pdp.nudgesStructured : null,
  };
  const specRows = Object.entries(specifications).map(([specName, specValue]) => ({
    sku,
    name,
    spec_name: specName,
    spec_value: specValue,
  }));
  const offerRows = allOffers.map((offer) => ({
    sku,
    name,
    offer_code: offer.offer_code ?? null,
    store_name: offer.store_name ?? null,
    partner_code: offer.partner_code ?? null,
    price: offer.price ?? null,
    sale_price: offer.sale_price ?? null,
    effective_price: offer.effective_price ?? offer.sale_price ?? offer.price ?? null,
    stock: offer.stock ?? null,
    is_express: Boolean(offer.is_express),
    fulfillment_type: offer.fulfillment_type ?? null,
    delivery_eta: offer.delivery_eta ?? null,
    seller_rating: offer.seller_rating ?? null,
    seller_rating_count: offer.seller_rating_count ?? null,
  }));
  return { row, specRows, offerRows };
}

export async function fetchPdpBatch(
  session,
  {
    site,
    skus,
    inputPath,
    mode = 'api',
    withCarousels = false,
    checkpointPath,
    resume = true,
  } = {},
) {
  if (!['auto', 'api', 'ssr'].includes(mode)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid PDP mode "${mode}". Use auto, api, or ssr.`,
    );
  }
  const siteConfig = resolveSite(site);
  const requested = [];
  const seenRequested = new Set();
  const addRequested = (list) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const key = String(raw || '').trim();
      if (!key || seenRequested.has(key)) continue;
      seenRequested.add(key);
      requested.push(key);
    }
  };
  if (inputPath !== undefined && inputPath !== null && inputPath !== '') {
    addRequested(parseBatchSkuInputs(inputPath));
  }
  if (skus !== undefined && skus !== null && skus !== '') {
    addRequested(parseBatchSkuInputs(skus));
  }
  if (!requested.length) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      'No SKUs provided for batch PDP fetch. Pass skus or inputPath.',
    );
  }

  const completedBySku = new Map();
  if (checkpointPath && resume !== false) {
    try {
      if (fsSync.existsSync(checkpointPath)) {
        const text = await fsPromises.readFile(checkpointPath, 'utf8');
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const entry = JSON.parse(trimmed);
            if (entry && entry.ok === true && entry.row) {
              if (entry.sku) completedBySku.set(String(entry.sku), entry);
              if (entry.row.sku) completedBySku.set(String(entry.row.sku), entry);
            }
          } catch {
            // ignore malformed checkpoint line
          }
        }
      }
    } catch {
      // ignore unreadable checkpoint; start fresh
    }
  }

  const rows = [];
  const specRows = [];
  const offerRows = [];
  const errors = [];
  let resumedCount = 0;
  let fetchedCount = 0;
  let succeededCount = 0;
  let failedCount = 0;
  let checkpointReady = false;
  const appendCheckpoint = async (entry) => {
    if (!checkpointPath) return;
    if (!checkpointReady) {
      await fsPromises.mkdir(path.dirname(path.resolve(checkpointPath)), { recursive: true });
      checkpointReady = true;
    }
    await fsPromises.appendFile(checkpointPath, `${JSON.stringify(entry)}\n`, 'utf8');
  };

  for (let index = 0; index < requested.length; index += 1) {
    const sku = requested[index];
    const previous = completedBySku.get(sku);
    if (previous) {
      resumedCount += 1;
      if (previous.row) rows.push(previous.row);
      if (Array.isArray(previous.specRows)) {
        specRows.push(...previous.specRows);
      } else if (previous.row && typeof previous.row.specifications_json === 'string') {
        try {
          const parsedSpecs = JSON.parse(previous.row.specifications_json);
          if (isPlainObject(parsedSpecs)) {
            for (const [specName, specValue] of Object.entries(parsedSpecs)) {
              specRows.push({
                sku: previous.row.sku,
                name: previous.row.name ?? null,
                spec_name: specName,
                spec_value: specValue,
              });
            }
          }
        } catch {
          // ignore malformed specifications_json in checkpoint
        }
      }
      if (Array.isArray(previous.offerRows)) offerRows.push(...previous.offerRows);
      continue;
    }
    fetchedCount += 1;
    try {
      const pdp = await fetchPdp(session, {
        site: siteConfig.site,
        skuOrUrl: sku,
        mode,
        withCarousels,
      });
      const flattened = flattenPdpForBatch(pdp, siteConfig);
      rows.push(flattened.row);
      specRows.push(...flattened.specRows);
      offerRows.push(...flattened.offerRows);
      succeededCount += 1;
      await appendCheckpoint({
        sku,
        ok: true,
        row: flattened.row,
        error: null,
        specRows: flattened.specRows,
        offerRows: flattened.offerRows,
      });
    } catch (err) {
      if (err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED) {
        const remainingSkus = requested.slice(index);
        const partialResult = {
          stoppedByWaf: true,
          completedCount: succeededCount,
          resumedCount,
          remainingSkus,
          rows,
          specRows,
          offerRows,
          errors,
          checkpointPath: checkpointPath || null,
          totalRequested: requested.length,
          fetchedCount,
          succeededCount,
          failedCount,
          site: siteConfig.site,
          currency: siteConfig.currency,
          mode,
        };
        const details = {
          ...(err.details && typeof err.details === 'object' ? err.details : {}),
          stoppedByWaf: true,
          completedCount: succeededCount,
          resumedCount,
          remainingSkus,
          rows,
          specRows,
          offerRows,
          errors,
          checkpointPath: checkpointPath || null,
          partialResult,
        };
        throw new NoonToolError(err.code, err.message, err.remediation, details);
      }
      failedCount += 1;
      const errorMessage = err?.message || String(err);
      errors.push({ sku, ok: false, error: errorMessage });
      try {
        await appendCheckpoint({ sku, ok: false, row: null, error: errorMessage });
      } catch {
        // best-effort checkpointing of failures
      }
    }
  }

  return {
    site: siteConfig.site,
    currency: siteConfig.currency,
    mode,
    totalRequested: requested.length,
    resumedCount,
    fetchedCount,
    succeededCount,
    failedCount,
    checkpointPath: checkpointPath || null,
    rows,
    specRows,
    offerRows,
    errors,
  };
}

function parseRatingsInput(ratings) {
  if (ratings === undefined || ratings === null || ratings === '') return [];
  if (Array.isArray(ratings)) return ratings.map((v) => Number(v)).filter((v) => Number.isFinite(v));
  if (typeof ratings === 'number') return [ratings];
  return String(ratings)
    .split(/[,;|]/)
    .map((v) => Number(v.trim()))
    .filter((v) => Number.isFinite(v));
}

const REVIEW_SORT_ALIASES = {
  time: 'time',
  recent: 'time',
  newest: 'time',
  high: 'high',
  low: 'low',
  helpful: 'helpful',
};

export function attributeReviewVariant(review, targetSku, targetVariantLabel = null) {
  const raw = isPlainObject(review) ? review : {};
  const rawVariants = Array.isArray(raw.productGroupVariant) ? raw.productGroupVariant : [];
  const items = rawVariants.filter((item) => isPlainObject(item));
  const variant_attributes = {};
  for (const item of items) {
    const keyRaw = item.code ?? item.title ?? null;
    if (keyRaw === null || keyRaw === undefined || String(keyRaw).trim() === '') continue;
    variant_attributes[String(keyRaw).trim()] = item.value ?? null;
  }
  const withValue = items.filter(
    (item) => item.value !== undefined && item.value !== null && String(item.value).trim() !== '',
  );
  let variant_label = null;
  let attribution_source = 'unknown';
  if (withValue.length === 1) {
    variant_label = String(withValue[0].value).trim();
    attribution_source = 'variant_tag';
  } else if (withValue.length > 1) {
    variant_label = withValue
      .map((item) => `${item.title || item.code || ''}: ${String(item.value).trim()}`)
      .join('; ');
    attribution_source = 'variant_tag';
  } else if (raw.sku && targetSku && String(raw.sku) === String(targetSku)) {
    variant_label = targetVariantLabel || null;
    attribution_source = 'sku_match';
  } else if (raw.sku && targetSku && String(raw.sku) !== String(targetSku)) {
    variant_label = null;
    attribution_source = 'sibling_sku_unlabeled';
  } else {
    variant_label = null;
    attribution_source = 'unknown';
  }
  return {
    variant_label,
    variant_attributes,
    attribution_source,
    matched_target_sku: Boolean(raw.sku && targetSku && String(raw.sku) === String(targetSku)),
  };
}

export function summarizeVariantBreakdown(reviews) {
  const input = Array.isArray(reviews) ? reviews : [];
  const groups = new Map();
  for (const raw of input) {
    if (!isPlainObject(raw)) continue;
    const matched = Boolean(raw.matched_target_sku);
    const sku = raw.sku ?? null;
    const key =
      raw.variant_label ||
      (matched ? sku : sku ? `unlabeled:${sku}` : '(unlabeled)') ||
      '(unlabeled)';
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        variantLabel: raw.variant_label ?? null,
        reviewMap: new Map(),
        matchedTargetSkuCount: 0,
        ratingSum: 0,
        ratingCount: 0,
        attributionSources: new Set(),
      };
      groups.set(key, group);
    }
    if (!group.variantLabel && raw.variant_label) group.variantLabel = raw.variant_label;
    const identity =
      raw.uid !== undefined && raw.uid !== null && String(raw.uid) !== ''
        ? `uid:${raw.uid}`
        : raw.id !== undefined && raw.id !== null && String(raw.id) !== ''
          ? `id:${raw.id}`
          : `${sku || ''}|${raw.updatedAt || ''}|${raw.rating ?? ''}|${raw.title || ''}|${raw.comment || ''}`;
    if (group.reviewMap.has(identity)) continue;
    group.reviewMap.set(identity, raw);
    if (matched) group.matchedTargetSkuCount += 1;
    const rating = toNumberOrNull(raw.rating);
    if (rating !== null) {
      group.ratingSum += rating;
      group.ratingCount += 1;
    }
    if (raw.attribution_source) group.attributionSources.add(String(raw.attribution_source));
  }
  const out = [];
  for (const group of groups.values()) {
    out.push({
      key: group.key,
      variantLabel: group.variantLabel,
      reviewCount: group.reviewMap.size,
      matchedTargetSkuCount: group.matchedTargetSkuCount,
      avgRating:
        group.ratingCount > 0
          ? Math.round((group.ratingSum / group.ratingCount) * 100) / 100
          : null,
      attributionSources: Array.from(group.attributionSources).sort(),
    });
  }
  out.sort((a, b) => {
    if (b.reviewCount !== a.reviewCount) return b.reviewCount - a.reviewCount;
    return String(a.key).localeCompare(String(b.key));
  });
  return out;
}

function slugifyProductTitle(value) {
  const slug = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'product';
}

function variantLabelFromTags(tags) {
  const items = Array.isArray(tags)
    ? tags.filter(
        (item) =>
          isPlainObject(item) &&
          item.value !== undefined &&
          item.value !== null &&
          String(item.value).trim() !== '',
      )
    : [];
  if (!items.length) return null;
  if (items.length === 1) return String(items[0].value).trim();
  return items
    .map((item) => `${item.title || item.code || ''}: ${String(item.value).trim()}`)
    .join('; ');
}

function normalizeReviewBreakdown(raw) {
  const byRating = new Map();
  const addEntry = (ratingRaw, entry) => {
    const rating = toNumberOrNull(ratingRaw);
    if (rating === null) return;
    const source = isPlainObject(entry) ? entry : {};
    const count = toNumberOrNull(source.count ?? source.reviewCount ?? source.total ?? source.value);
    const commentCount = toNumberOrNull(
      source.commentCount ?? source.comment_count ?? source.comments ?? source.withComments,
    );
    const weightedRating = toNumberOrNull(source.weightedRating ?? source.weighted_rating);
    byRating.set(rating, { rating, count, commentCount, weightedRating });
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isPlainObject(entry)) continue;
      const ratingRaw =
        entry.rating ?? entry.ratingValue ?? entry.star ?? entry.stars ?? entry.value ?? entry.key;
      addEntry(ratingRaw, entry);
    }
  } else if (isPlainObject(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (isPlainObject(value)) addEntry(value.rating ?? key, value);
      else addEntry(key, { count: value });
    }
  }
  return Array.from(byRating.values()).sort((a, b) => b.rating - a.rating);
}

function buildProductReviewsFallback(productReviews) {
  if (Array.isArray(productReviews)) {
    return { list: productReviews, summary: null, breakdown: null, skuInfo: null, pagination: null };
  }
  if (isPlainObject(productReviews)) {
    const list = Array.isArray(productReviews.list)
      ? productReviews.list
      : Array.isArray(productReviews.reviews)
        ? productReviews.reviews
        : Array.isArray(productReviews.items)
          ? productReviews.items
          : productReviews.rating !== undefined || productReviews.comment !== undefined
            ? [productReviews]
            : [];
    return {
      list,
      summary: productReviews.summary ?? null,
      breakdown: productReviews.breakdown ?? null,
      skuInfo: productReviews.skuInfo ?? null,
      pagination: productReviews.pagination ?? null,
      languages: productReviews.languages ?? null,
    };
  }
  return { list: [], summary: null, breakdown: null, skuInfo: null, pagination: null };
}

function normalizeFullReview(review, targetSku, targetVariantLabel) {
  const raw = isPlainObject(review) ? review : {};
  const uid = raw.uid ?? raw.id ?? raw.reviewId ?? null;
  const sku = raw.sku ?? targetSku;
  const productGroupVariant = Array.isArray(raw.productGroupVariant)
    ? raw.productGroupVariant
    : [];
  const images =
    Array.isArray(raw.imageUrlsV2) && raw.imageUrlsV2.length
      ? raw.imageUrlsV2
      : Array.isArray(raw.images)
        ? raw.images
        : [];
  return {
    id: uid,
    uid,
    sku,
    displayName: raw.displayName ?? null,
    rating: toNumberOrNull(raw.rating ?? raw.ratingValue),
    title: raw.title ?? null,
    comment: raw.comment ?? raw.body ?? raw.text ?? null,
    language: raw.language ?? null,
    titleTranslation: raw.titleTranslation ?? null,
    commentTranslation: raw.commentTranslation ?? null,
    updatedAt: raw.updatedAt ?? raw.updated_at ?? raw.date ?? null,
    helpfulCount: toNumberOrNull(raw.helpfulCount ?? raw.helpful_count),
    isVerifiedPurchase: Boolean(raw.isVerifiedPurchase ?? raw.verifiedPurchase),
    isImageOnly: Boolean(raw.isImageOnly),
    productGroupVariant,
    images,
    ...attributeReviewVariant({ ...raw, productGroupVariant }, targetSku, targetVariantLabel),
  };
}

function normalizeImagesReview(review, targetSku) {
  const raw = isPlainObject(review) ? review : {};
  const uidRaw = raw.uid ?? raw.id ?? raw.reviewId ?? null;
  const uid = uidRaw;
  const productGroupVariant = Array.isArray(raw.productGroupVariant)
    ? raw.productGroupVariant
    : Array.isArray(raw.variants)
      ? raw.variants
      : [];
  const images = [];
  const addImage = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) addImage(item);
      return;
    }
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed && !images.includes(trimmed)) images.push(trimmed);
  };
  addImage(raw.imageUrl);
  addImage(raw.imageUrlsV2);
  addImage(raw.images);
  addImage(raw.photos);
  return {
    id: uidRaw,
    uid,
    sku: raw.sku ?? targetSku,
    displayName: raw.displayName ?? null,
    rating: toNumberOrNull(raw.rating ?? raw.ratingValue),
    title: raw.title ?? null,
    comment: raw.comment ?? raw.body ?? raw.text ?? null,
    language: raw.language ?? null,
    titleTranslation: raw.titleTranslation ?? null,
    commentTranslation: raw.commentTranslation ?? null,
    updatedAt: raw.updatedAt ?? raw.updated_at ?? raw.date ?? null,
    helpfulCount: toNumberOrNull(raw.helpfulCount ?? raw.helpful_count),
    isVerifiedPurchase: Boolean(raw.isVerifiedPurchase ?? raw.verifiedPurchase),
    isImageOnly: Boolean(raw.isImageOnly),
    productGroupVariant,
    images,
    ...attributeReviewVariant({ ...raw, productGroupVariant }, targetSku, null),
  };
}

function normalizeReviewMode(mode) {
  const raw = String(mode ?? 'full').trim().toLowerCase() || 'full';
  if (raw === 'full' || raw === 'auto' || raw === 'ssr') return 'full';
  if (raw === 'images') return 'images';
  throw new NoonToolError(
    ERROR_CODES.INVALID_ARGS,
    `Invalid reviews mode "${mode}". Use full or images.`,
    'Pass --mode full|images (auto/ssr are accepted as aliases for full).',
  );
}

async function attachAiSummary(session, siteConfig, skuValue, result) {
  const aiResponse = await session.fetchApiJson({
    site: siteConfig.site,
    url: 'https://www.noon.com/_vs/mp/mp-trust-api/product-reviews/ai-summary/get',
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-locale': siteConfig.locale,
      'x-mp-country': siteConfig.country,
    },
    body: JSON.stringify({ sku: skuValue }),
  });
  const aiPayload = aiResponse.data || {};
  result.aiSummary = {
    showSummary: Boolean(aiPayload.showSummary),
    reviewsSummary: aiPayload.reviewsSummary ?? null,
  };
  return result;
}

function buildEmptyFullReviewsResult({
  siteConfig,
  skuValue,
  startPage,
  reviewsUrl,
  ratingList,
  verifiedOnly,
  imagesOnly,
  sortFilter,
  groupedFlag,
  resolvedSlug,
  resolvedOfferCode,
  pdpRating,
}) {
  const familyRatingValue = toNumberOrNull(pdpRating?.value);
  const familyRatingCount = toNumberOrNull(pdpRating?.count);
  return {
    site: siteConfig.site,
    currency: siteConfig.currency,
    sku: skuValue,
    mode: 'full',
    dataSource: 'customer_reviews_ssr',
    reviewScope: imagesOnly ? 'full_written_reviews_with_images' : 'full_written_reviews',
    reviewsUrl,
    resolvedSlug,
    resolvedOfferCode,
    totalCount: 0,
    page: startPage,
    endPage: startPage,
    pagesFetched: 1,
    totalPages: null,
    perPage: null,
    pagesCapped: false,
    rawRowCount: 0,
    uniqueReviewCount: 0,
    duplicateCount: 0,
    summary: {
      rating: familyRatingValue,
      familyRatingCount,
      commentCount: null,
      familyCommentCount: null,
      variantCommentCount: null,
      variantCommentCountSource: null,
      variantCommentSharePct: null,
      internalCommentCount: null,
      externalCommentCount: null,
      imageOnlyCount: null,
    },
    breakdown: [],
    languages: null,
    skuInfo: null,
    variantBreakdown: [],
    reviews: [],
    filters: {
      ratings: ratingList,
      verifiedOnly: Boolean(verifiedOnly),
      imagesOnly: Boolean(imagesOnly),
      sort: sortFilter,
      grouped: groupedFlag,
    },
    caveats: [
      'Noon star rating and rating count are family/variant-level (shared across variant SKUs); do not treat them as SKU-specific or sum them across variants.',
      'No reviewLoaderData.reviewList was present in the SSR snapshot for this SKU/page.',
    ],
  };
}

export async function fetchReviews(
  session,
  {
    site,
    sku,
    skuOrUrl,
    mode = 'full',
    page = 1,
    pages,
    allPages = false,
    ratings,
    verifiedOnly = false,
    imagesOnly = false,
    sort,
    grouped = true,
    withAiSummary = false,
    slug,
    offerCode,
  } = {},
) {
  const normalizedMode = normalizeReviewMode(mode);
  const startPage = Number(page ?? 1);
  if (!Number.isInteger(startPage) || startPage < 1) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid review page "${page}". Must be an integer >= 1.`,
    );
  }
  const pagesProvided = pages !== undefined && pages !== null && pages !== '';
  const requestedPages = pagesProvided ? Number(pages) : 1;
  if (
    !Number.isInteger(requestedPages) ||
    requestedPages < 1 ||
    requestedPages > 20
  ) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid review pages "${pages}". Must be an integer between 1 and 20.`,
      'Pass --pages 1..20 (or --all-pages to fetch up to 20 pages and stop early at the last page).',
    );
  }
  const maxPages = allPages && (!pagesProvided || requestedPages <= 1) ? 20 : requestedPages;
  const input = sku ?? skuOrUrl;
  const normalized = normalizeSkuInput(input);
  const siteConfig = resolveSite(site || normalized.inferredSite || undefined);
  const skuValue = normalized.sku;
  const ratingList = parseRatingsInput(ratings);
  const sortInput = String(sort ?? '').trim().toLowerCase();
  const sortFilter = REVIEW_SORT_ALIASES[sortInput || 'time'];
  if (!sortFilter) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid review sort "${sort}". Use time, high, low, or helpful.`,
    );
  }
  const groupedFlag = grouped !== false;

  if (normalizedMode === 'images') {
    const uniqueByKey = new Map();
    let rawPhotoRowCount = 0;
    let duplicatePhotoRowCount = 0;
    let pagesFetched = 0;
    let endPage = startPage - 1;
    let lastHasMore = false;
    let rawTotalPhotoRows = null;
    const bodyBase = {
      sku: skuValue,
      ratings: ratingList,
      verifiedPurchase: Boolean(verifiedOnly),
      sortFilter,
      grouped: groupedFlag,
    };
    for (let p = startPage; p < startPage + maxPages; p += 1) {
      const body = { ...bodyBase, ...(p > 1 ? { page: p } : {}) };
      const response = await session.fetchApiJson({
        site: siteConfig.site,
        url: 'https://www.noon.com/_vs/mp/mp-trust-api/product-reviews/sku/images-list',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-locale': siteConfig.locale,
          'x-mp-country': siteConfig.country,
        },
        body: JSON.stringify(body),
      });
      const payload = response.data || {};
      pagesFetched += 1;
      endPage = p;
      const rawImages = Array.isArray(payload.images)
        ? payload.images
        : Array.isArray(payload.reviews)
          ? payload.reviews
          : Array.isArray(payload.data?.images)
            ? payload.data.images
            : [];
      if (payload.totalCount !== undefined) {
        const parsedTotal = toNumberOrNull(payload.totalCount);
        if (parsedTotal !== null) rawTotalPhotoRows = parsedTotal;
      }
      lastHasMore = payload.hasMore === true;
      rawPhotoRowCount += rawImages.length;
      for (const rawRow of rawImages) {
        const normalizedRow = normalizeImagesReview(rawRow, skuValue);
        const key =
          normalizedRow.uid !== null && normalizedRow.uid !== undefined && String(normalizedRow.uid) !== ''
            ? `uid:${normalizedRow.uid}`
            : `row:${normalizedRow.sku ?? ''}|${normalizedRow.updatedAt ?? ''}|${normalizedRow.rating ?? ''}|${normalizedRow.title ?? ''}|${normalizedRow.comment ?? ''}`;
        const existing = uniqueByKey.get(key);
        if (existing) {
          duplicatePhotoRowCount += 1;
          for (const url of normalizedRow.images) {
            if (!existing.images.includes(url)) existing.images.push(url);
          }
          continue;
        }
        uniqueByKey.set(key, normalizedRow);
      }
      if (rawImages.length === 0) break;
      if (payload.hasMore === false) break;
    }
    const uniqueReviews = Array.from(uniqueByKey.values());
    const result = {
      site: siteConfig.site,
      currency: siteConfig.currency,
      sku: skuValue,
      mode: 'images',
      dataSource: 'trust_api_images_list',
      reviewScope: 'images_only',
      totalCount: uniqueReviews.length,
      page: startPage,
      endPage: endPage >= startPage ? endPage : startPage,
      pagesFetched,
      pagesCapped: Boolean(lastHasMore),
      hasMore: Boolean(lastHasMore),
      rawPhotoRowCount,
      uniqueReviewCount: uniqueReviews.length,
      duplicatePhotoRowCount,
      rawTotalPhotoRows,
      variantBreakdown: summarizeVariantBreakdown(uniqueReviews),
      reviews: uniqueReviews,
      filters: {
        ratings: ratingList,
        verifiedOnly: Boolean(verifiedOnly),
        imagesOnly: true,
        sort: sortFilter,
        grouped: groupedFlag,
      },
      caveats: [
        'trust-api product-reviews/sku/images-list only returns photo-bearing reviews; written reviews without photos are not included.',
        'The images-list endpoint returns one row per photo; photo rows are deduplicated by uid and images are merged into a unique images[] array per review.',
      ],
    };
    if (withAiSummary) {
      await attachAiSummary(session, siteConfig, skuValue, result);
    }
    return result;
  }

  // mode === 'full'
  let resolvedSlug = slug ? String(slug).trim() : null;
  let resolvedOfferCode = offerCode ? String(offerCode).trim() : null;
  let pdpRating = null;
  const rawInput = typeof input === 'string' ? input.trim() : '';
  if (!resolvedSlug || !resolvedOfferCode) {
    let candidateUrl = null;
    if (/^https?:\/\//i.test(rawInput)) {
      candidateUrl = rawInput;
    } else if (normalized.pdpUrl) {
      candidateUrl = normalized.pdpUrl;
    }
    if (candidateUrl) {
      try {
        const parsedUrl = new URL(candidateUrl);
        const segments = parsedUrl.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
        const skuIdx = segments.findIndex(
          (segment) => String(segment).toUpperCase() === String(skuValue).toUpperCase(),
        );
        if (skuIdx > 0) {
          const slugCandidate = segments[skuIdx - 1];
          if (slugCandidate && slugCandidate !== '-') {
            resolvedSlug = resolvedSlug || slugCandidate;
          }
        }
        if (!resolvedOfferCode) {
          const offerParam = parsedUrl.searchParams.get('o');
          if (offerParam) resolvedOfferCode = offerParam;
        }
      } catch {
        // ignore malformed URL and fall back to PDP API
      }
    }
  }
  if (!resolvedSlug) {
    let pdpData = null;
    try {
      const pdpResponse = await session.fetchApiJson({
        site: siteConfig.site,
        url: `https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/-/${encodeURIComponent(skuValue)}/p/`,
        method: 'GET',
        headers: { 'x-locale': siteConfig.locale, 'x-mp-country': siteConfig.country },
      });
      pdpData = pdpResponse?.data ?? {};
    } catch (err) {
      if (err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED) {
        throw err;
      }
      pdpData = null;
    }
    const data = isPlainObject(pdpData) ? pdpData : {};
    const product = isPlainObject(data.product) ? data.product : data;
    const canonicalRaw =
      data.canonical_url ?? product.canonical_url ?? product.canonicalUrl ?? null;
    if (typeof canonicalRaw === 'string' && canonicalRaw.trim()) {
      const canonicalMatch = canonicalRaw.match(/\/([^/]+)\/[A-Z0-9]+\/p\/?/i);
      if (canonicalMatch && canonicalMatch[1] && canonicalMatch[1] !== '-') {
        try {
          resolvedSlug = decodeURIComponent(canonicalMatch[1]);
        } catch {
          resolvedSlug = canonicalMatch[1];
        }
      }
    }
    if (!resolvedSlug) {
      resolvedSlug = slugifyProductTitle(product?.product_title || 'product');
    }
    if (!resolvedOfferCode) {
      resolvedOfferCode =
        product?.offer_code ??
        product?.variants?.[0]?.offers?.[0]?.offer_code ??
        null;
    }
    pdpRating = product?.product_rating ?? pdpRating;
  }

  const uniqueReviews = [];
  const seenReviewKeys = new Set();
  let rawRowCount = 0;
  let duplicateCount = 0;
  let pagesFetched = 0;
  let endPage = startPage - 1;
  let totalPages = null;
  let perPage = null;
  let summaryRaw = null;
  let breakdownRaw = null;
  let languages = null;
  let skuInfo = null;
  let targetVariantLabel = null;
  let reviewsUrl = null;
  let firstPageEmpty = false;

  for (let p = startPage; p < startPage + maxPages; p += 1) {
    const params = [];
    if (resolvedOfferCode) params.push(`o=${encodeURIComponent(resolvedOfferCode)}`);
    params.push(`review_grouped=${groupedFlag ? '1' : '0'}`);
    params.push(`page=${p}`);
    params.push(`review_sort=${encodeURIComponent(sortFilter)}`);
    if (verifiedOnly) params.push('review_verified=1');
    if (imagesOnly) params.push('review_images=1');
    if (ratingList.length > 0 && ratingList.length < 5) {
      params.push(`review_ratings=${ratingList.join(',')}`);
    }
    const url = `https://www.noon.com/${siteConfig.urlPrefix}/customer-reviews/${encodeURIComponent(resolvedSlug)}/${encodeURIComponent(skuValue)}/?${params.join('&')}`;
    if (!reviewsUrl) reviewsUrl = url;
    const snapshot = await session.loadPageSnapshot({
      site: siteConfig.site,
      url,
      waitMs: 1200,
    });
    const loaderData = snapshot?.reviewLoaderData;
    let reviewList = loaderData?.reviewList ?? null;
    if (!reviewList) {
      if (p === startPage && loaderData?.productReviews) {
        reviewList = buildProductReviewsFallback(loaderData.productReviews);
      } else if (p === startPage) {
        firstPageEmpty = true;
        break;
      } else {
        break;
      }
    }
    pagesFetched += 1;
    endPage = p;
    if (reviewList.skuInfo && !skuInfo) {
      skuInfo = reviewList.skuInfo;
      targetVariantLabel = variantLabelFromTags(skuInfo?.productGroupVariant);
    }
    if (reviewList.summary && !summaryRaw) summaryRaw = reviewList.summary;
    if (reviewList.breakdown !== undefined && reviewList.breakdown !== null && !breakdownRaw) {
      breakdownRaw = reviewList.breakdown;
    }
    if (!languages && reviewList.languages !== undefined && reviewList.languages !== null) {
      languages = reviewList.languages;
    }
    const pagination = isPlainObject(reviewList.pagination)
      ? reviewList.pagination
      : isPlainObject(reviewList.pageInfo)
        ? reviewList.pageInfo
        : {};
    const totalPagesCandidate = toNumberOrNull(
      pagination.totalPages ??
        pagination.nbPages ??
        reviewList.totalPages ??
        reviewList.total_pages,
    );
    if (totalPagesCandidate !== null) totalPages = totalPagesCandidate;
    const perPageCandidate = toNumberOrNull(
      pagination.perPage ??
        pagination.pageSize ??
        reviewList.perPage ??
        reviewList.pageSize,
    );
    if (perPageCandidate !== null) perPage = perPageCandidate;
    const rawList = Array.isArray(reviewList.list)
      ? reviewList.list
      : Array.isArray(reviewList.reviews)
        ? reviewList.reviews
        : [];
    rawRowCount += rawList.length;
    for (const rawReview of rawList) {
      const normalizedReview = normalizeFullReview(rawReview, skuValue, targetVariantLabel);
      const uid = normalizedReview.uid;
      const key =
        uid !== undefined && uid !== null && String(uid) !== ''
          ? `uid:${uid}`
          : `row:${normalizedReview.sku ?? ''}|${normalizedReview.updatedAt ?? ''}|${normalizedReview.rating ?? ''}|${normalizedReview.title ?? ''}|${normalizedReview.comment ?? ''}`;
      if (seenReviewKeys.has(key)) {
        duplicateCount += 1;
        continue;
      }
      seenReviewKeys.add(key);
      uniqueReviews.push(normalizedReview);
    }
    if (rawList.length === 0) break;
    if (totalPages !== null && p >= totalPages) break;
  }

  if (firstPageEmpty) {
    const emptyResult = buildEmptyFullReviewsResult({
      siteConfig,
      skuValue,
      startPage,
      reviewsUrl,
      ratingList,
      verifiedOnly,
      imagesOnly,
      sortFilter,
      groupedFlag,
      resolvedSlug,
      resolvedOfferCode,
      pdpRating,
    });
    if (withAiSummary) {
      await attachAiSummary(session, siteConfig, skuValue, emptyResult);
    }
    return emptyResult;
  }

  const summary = isPlainObject(summaryRaw) ? summaryRaw : {};
  const breakdown = normalizeReviewBreakdown(breakdownRaw);
  const familyRatingValue = toNumberOrNull(summary.rating ?? pdpRating?.value);
  const familyRatingCount = toNumberOrNull(summary.count ?? pdpRating?.count);
  const commentCount = toNumberOrNull(summary.commentCount);
  const familyCommentCount = toNumberOrNull(
    summary.totalCommentCount ?? (groupedFlag ? summary.commentCount : null),
  );
  const hasBreakdownCommentCounts = breakdown.some(
    (b) => b.commentCount !== null && b.commentCount !== undefined,
  );
  const breakdownCommentSum = hasBreakdownCommentCounts
    ? breakdown.reduce((acc, b) => acc + (Number(b.commentCount) || 0), 0)
    : null;
  const variantCommentCount = !groupedFlag ? commentCount : breakdownCommentSum;
  const variantCommentCountSource = !groupedFlag
    ? 'grouped_false_summary'
    : breakdownCommentSum !== null
      ? 'breakdown_comment_sum'
      : null;
  const variantCommentSharePct =
    variantCommentCount !== null && familyCommentCount && familyCommentCount > 0
      ? Math.round((variantCommentCount / familyCommentCount) * 1000) / 10
      : null;
  const internalCommentCount = toNumberOrNull(
    summary.internalCommentCount ?? summary.internal_comment_count ?? summary.internalCount,
  );
  const externalCommentCount = toNumberOrNull(
    summary.externalCommentCount ?? summary.external_comment_count ?? summary.externalCount,
  );
  const imageOnlyCount = toNumberOrNull(
    summary.imageOnlyCount ?? summary.image_only_count ?? summary.imageCount,
  );
  const effectiveEndPage = endPage >= startPage ? endPage : startPage;
  const pagesCapped = Boolean(totalPages !== null && effectiveEndPage < totalPages);
  const caveats = [
    'Noon star rating and rating count are family/variant-level (shared across variant SKUs); do not treat them as SKU-specific or sum them across variants.',
  ];
  if (groupedFlag) {
    caveats.push(
      'grouped=true returns family-level reviews; variant_comment_count is derived from breakdown comment counts (or null when unavailable).',
    );
  } else {
    caveats.push(
      'grouped=false returns summary counts scoped to the requested variant; variant_comment_count comes from summary.commentCount.',
    );
  }
  if (imagesOnly) {
    caveats.push(
      'imagesOnly filters the review list to reviews with images; the summary block may still reflect all written reviews.',
    );
  }
  const result = {
    site: siteConfig.site,
    currency: siteConfig.currency,
    sku: skuValue,
    mode: 'full',
    dataSource: 'customer_reviews_ssr',
    reviewScope: imagesOnly ? 'full_written_reviews_with_images' : 'full_written_reviews',
    reviewsUrl,
    resolvedSlug,
    resolvedOfferCode,
    totalCount: commentCount ?? uniqueReviews.length,
    page: startPage,
    endPage: effectiveEndPage,
    pagesFetched,
    totalPages,
    perPage,
    pagesCapped,
    rawRowCount,
    uniqueReviewCount: uniqueReviews.length,
    duplicateCount,
    summary: {
      rating: familyRatingValue,
      familyRatingCount,
      commentCount,
      familyCommentCount,
      variantCommentCount,
      variantCommentCountSource,
      variantCommentSharePct,
      internalCommentCount,
      externalCommentCount,
      imageOnlyCount,
    },
    breakdown,
    languages: languages ?? summary.languages ?? null,
    skuInfo,
    variantBreakdown: summarizeVariantBreakdown(uniqueReviews),
    reviews: uniqueReviews,
    filters: {
      ratings: ratingList,
      verifiedOnly: Boolean(verifiedOnly),
      imagesOnly: Boolean(imagesOnly),
      sort: sortFilter,
      grouped: groupedFlag,
    },
    caveats,
  };
  if (withAiSummary) {
    await attachAiSummary(session, siteConfig, skuValue, result);
  }
  return result;
}

function flattenReviewsBatchSku(sku, siteConfig, mode, groupedFlag, result) {
  const summary = isPlainObject(result?.summary) ? result.summary : {};
  const breakdown = Array.isArray(result?.breakdown) ? result.breakdown : [];
  const starComment = (star) => {
    const entry = breakdown.find((item) => Number(item?.rating) === star);
    return entry ? (entry.commentCount ?? null) : null;
  };
  const variantLabel =
    variantLabelFromTags(result?.skuInfo?.productGroupVariant) ?? null;
  const summaryRow = {
    sku: result?.sku || sku,
    site: result?.site || siteConfig.site,
    mode: result?.mode || mode,
    grouped: result?.filters?.grouped ?? groupedFlag,
    variant_label: variantLabel,
    family_rating_value: summary.rating ?? null,
    family_rating_count: summary.familyRatingCount ?? null,
    family_comment_count: summary.familyCommentCount ?? null,
    variant_comment_count: summary.variantCommentCount ?? null,
    variant_comment_count_source: summary.variantCommentCountSource ?? null,
    variant_comment_share_pct: summary.variantCommentSharePct ?? null,
    internal_comment_count: summary.internalCommentCount ?? null,
    external_comment_count: summary.externalCommentCount ?? null,
    image_only_count: summary.imageOnlyCount ?? null,
    star_5_comments: starComment(5),
    star_4_comments: starComment(4),
    star_3_comments: starComment(3),
    star_2_comments: starComment(2),
    star_1_comments: starComment(1),
    fetched_unique_reviews: result?.uniqueReviewCount ?? (result?.reviews?.length ?? 0),
    raw_row_count: result?.rawRowCount ?? result?.rawPhotoRowCount ?? null,
    duplicate_count: result?.duplicateCount ?? result?.duplicatePhotoRowCount ?? null,
    pages_fetched: result?.pagesFetched ?? null,
    total_pages: result?.totalPages ?? null,
    pages_capped: result?.pagesCapped ?? null,
    data_source: result?.dataSource ?? null,
    reviews_url: result?.reviewsUrl ?? null,
  };
  const reviews = Array.isArray(result?.reviews) ? result.reviews : [];
  const reviewRows = reviews.map((review) => ({
    queried_sku: sku,
    review_sku: review?.sku ?? null,
    uid: review?.uid ?? review?.id ?? null,
    rating: review?.rating ?? null,
    updated_at: review?.updatedAt ?? null,
    display_name: review?.displayName ?? null,
    title: review?.title ?? null,
    comment: review?.comment ?? null,
    language: review?.language ?? null,
    title_translation: review?.titleTranslation ?? null,
    comment_translation: review?.commentTranslation ?? null,
    helpful_count: review?.helpfulCount ?? null,
    is_verified_purchase: Boolean(review?.isVerifiedPurchase),
    is_image_only: Boolean(review?.isImageOnly),
    variant_label: review?.variant_label ?? null,
    attribution_source: review?.attribution_source ?? null,
    matched_target_sku: Boolean(review?.matched_target_sku),
    image_count: Array.isArray(review?.images) ? review.images.length : 0,
  }));
  return { summaryRow, reviewRows };
}

export async function fetchReviewsBatch(
  session,
  {
    site,
    skus,
    inputPath,
    mode = 'full',
    grouped = false,
    page = 1,
    pages,
    allPages = false,
    ratings,
    verifiedOnly = false,
    imagesOnly = false,
    sort,
    withAiSummary = false,
    checkpointPath,
    resume = true,
  } = {},
) {
  const normalizedMode = normalizeReviewMode(mode);
  const siteConfig = resolveSite(site);
  const requested = [];
  const seenRequested = new Set();
  const addRequested = (list) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const key = String(raw || '').trim();
      if (!key || seenRequested.has(key)) continue;
      seenRequested.add(key);
      requested.push(key);
    }
  };
  if (inputPath !== undefined && inputPath !== null && inputPath !== '') {
    addRequested(parseBatchSkuInputs(inputPath));
  }
  if (skus !== undefined && skus !== null && skus !== '') {
    addRequested(parseBatchSkuInputs(skus));
  }
  if (!requested.length) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      'No SKUs provided for batch reviews fetch. Pass skus or inputPath.',
    );
  }
  const groupedFlag = grouped === true;
  const completedBySku = new Map();
  if (checkpointPath && resume !== false) {
    try {
      if (fsSync.existsSync(checkpointPath)) {
        const text = await fsPromises.readFile(checkpointPath, 'utf8');
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const entry = JSON.parse(trimmed);
            if (entry && entry.ok === true && entry.summaryRow) {
              if (entry.sku) completedBySku.set(String(entry.sku), entry);
              if (entry.summaryRow.sku) completedBySku.set(String(entry.summaryRow.sku), entry);
            }
          } catch {
            // ignore malformed checkpoint line
          }
        }
      }
    } catch {
      // ignore unreadable checkpoint; start fresh
    }
  }
  const summaryRows = [];
  const reviewRows = [];
  const errors = [];
  let resumedCount = 0;
  let fetchedCount = 0;
  let succeededCount = 0;
  let failedCount = 0;
  let checkpointReady = false;
  const appendCheckpoint = async (entry) => {
    if (!checkpointPath) return;
    if (!checkpointReady) {
      await fsPromises.mkdir(path.dirname(path.resolve(checkpointPath)), { recursive: true });
      checkpointReady = true;
    }
    await fsPromises.appendFile(checkpointPath, `${JSON.stringify(entry)}\n`, 'utf8');
  };
  for (let index = 0; index < requested.length; index += 1) {
    const sku = requested[index];
    const previous = completedBySku.get(sku);
    if (previous) {
      resumedCount += 1;
      if (previous.summaryRow) summaryRows.push(previous.summaryRow);
      if (Array.isArray(previous.reviewRows)) reviewRows.push(...previous.reviewRows);
      continue;
    }
    fetchedCount += 1;
    try {
      const result = await fetchReviews(session, {
        site: siteConfig.site,
        skuOrUrl: sku,
        mode: normalizedMode,
        grouped: groupedFlag,
        page,
        pages,
        allPages,
        ratings,
        verifiedOnly,
        imagesOnly,
        sort,
        withAiSummary,
      });
      const flattened = flattenReviewsBatchSku(
        sku,
        siteConfig,
        normalizedMode,
        groupedFlag,
        result,
      );
      summaryRows.push(flattened.summaryRow);
      reviewRows.push(...flattened.reviewRows);
      succeededCount += 1;
      await appendCheckpoint({
        sku,
        ok: true,
        summaryRow: flattened.summaryRow,
        reviewRows: flattened.reviewRows,
        error: null,
      });
    } catch (err) {
      if (err instanceof NoonToolError && err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED) {
        const remainingSkus = requested.slice(index);
        const partialResult = {
          stoppedByWaf: true,
          site: siteConfig.site,
          currency: siteConfig.currency,
          mode: normalizedMode,
          grouped: groupedFlag,
          completedCount: succeededCount,
          resumedCount,
          remainingSkus,
          summaryRows,
          reviewRows,
          summaryRowCount: summaryRows.length,
          reviewRowCount: reviewRows.length,
          errors,
          checkpointPath: checkpointPath || null,
          totalRequested: requested.length,
          fetchedCount,
          succeededCount,
          failedCount,
        };
        const details = {
          ...(err.details && typeof err.details === 'object' ? err.details : {}),
          stoppedByWaf: true,
          completedCount: succeededCount,
          resumedCount,
          remainingSkus,
          summaryRows,
          reviewRows,
          errors,
          checkpointPath: checkpointPath || null,
          partialResult,
        };
        throw new NoonToolError(err.code, err.message, err.remediation, details);
      }
      failedCount += 1;
      const errorMessage = err?.message || String(err);
      errors.push({ sku, ok: false, error: errorMessage });
      try {
        await appendCheckpoint({
          sku,
          ok: false,
          summaryRow: null,
          reviewRows: [],
          error: errorMessage,
        });
      } catch {
        // best-effort checkpointing of failures
      }
    }
  }
  return {
    site: siteConfig.site,
    currency: siteConfig.currency,
    mode: normalizedMode,
    grouped: groupedFlag,
    totalRequested: requested.length,
    resumedCount,
    fetchedCount,
    succeededCount,
    failedCount,
    checkpointPath: checkpointPath || null,
    summaryRows,
    reviewRows,
    summaryRowCount: summaryRows.length,
    reviewRowCount: reviewRows.length,
    errors,
  };
}
