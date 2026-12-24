// Atomic Noon API operations built on topology of the existing audit findings:
// catalog/search, suggestions, desktop-navigation, PDP JSON-LD + carousels, reviews + AI summary.
// Pure JSON processing: never console.log.

import {
  SITES,
  resolveSite,
  normalizeCategorySlug,
  normalizeSkuInput,
  normalizeSearchTargetKey,
  parseSearchInput,
} from './site-registry.mjs';
import { ERROR_CODES, NoonToolError } from './errors.mjs';
import { dedupeProducts, applyCanonicalBrands } from './analytics.mjs';

export const SLIM_PRODUCT_COLUMNS = Object.freeze([
  'captured_at_utc',
  'site',
  'page',
  'rank_on_page',
  'is_sponsored',
  'sku',
  'catalog_sku',
  'sku_config',
  'offer_code',
  'brand',
  'brand_canonical',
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
  'best_seller_rank',
  'bsr_numeric',
  'bsr_category',
  'is_bestseller',
  'stock',
  'low_stock_nudge',
  'seller_name',
  'seller_rating',
  'seller_positive_pct',
  'seller_rating_count',
  'deal_tag',
  'badges_or_nudges',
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

  const row = {
    captured_at_utc: capturedAtUtc || new Date().toISOString(),
    site: siteConfig.site,
    page: page ?? null,
    rank_on_page: rankOnPage ?? null,
    is_sponsored: isSponsored,
    sku,
    catalog_sku: catalogSku,
    sku_config: source.sku_config ?? null,
    offer_code: source.offer_code ?? source.offerCode ?? null,
    brand: source.brand ?? null,
    brand_canonical: source.brand ? String(source.brand).trim() : null,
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
    best_seller_rank: bsr.best_seller_rank,
    bsr_numeric: bsr.bsr_numeric,
    bsr_category: bsr.bsr_category,
    is_bestseller: Boolean(source.is_bestseller ?? source.isBestseller),
    stock,
    low_stock_nudge: lowStockNudge,
    seller_name: sellerName,
    seller_rating: sellerRating,
    seller_positive_pct: sellerPositivePct,
    seller_rating_count: sellerRatingCount,
    deal_tag: dealTag,
    badges_or_nudges: buildBadgesOrNudges(source, dealTag, lowStockNudge),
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
  const pages = Number(options.pages ?? 1);
  if (!Number.isInteger(pages) || pages < 1 || pages > 10) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid --pages value ${options.pages}. Must be an integer between 1 and 10.`,
    );
  }
  const hasTitleInclude =
    options.titleInclude !== undefined && options.titleInclude !== null && options.titleInclude !== '';
  const hasTitleExclude =
    options.titleExclude !== undefined && options.titleExclude !== null && options.titleExclude !== '';
  const titleIncludeRe = hasTitleInclude
    ? compileTitleRegex(options.titleInclude, '--title-include')
    : null;
  const titleExcludeRe = hasTitleExclude
    ? compileTitleRegex(options.titleExclude, '--title-exclude')
    : null;
  const capturedAtUtc = new Date().toISOString();
  const rawItems = [];
  let facets = [];
  let breadcrumbs = [];
  let nbHits = null;
  let nbPages = null;
  let hitsPerPage = null;
  let firstPageHitCount = 0;
  let pagesFetched = 0;
  let lastPayload = null;

  for (let page = 1; page <= pages; page += 1) {
    if (nbPages !== null && page > nbPages) break;
    const url = buildCatalogApiUrl({
      site: siteConfig.site,
      slugOrSearch: isSearch ? rawQuery : targetKey,
      isSearch,
      page,
      fulfillment: options.fulfillment ?? 'all',
      sort: options.sort,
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
    lastPayload = payload;
    pagesFetched += 1;
    const hits = extractHits(payload);
    const pagination = extractPagination(payload);
    if (pagination.nbHits !== null) nbHits = pagination.nbHits;
    if (pagination.nbPages !== null) nbPages = pagination.nbPages;
    if (pagination.hitsPerPage !== null) hitsPerPage = pagination.hitsPerPage;
    if (page === 1) firstPageHitCount = hits.length;
    if (Array.isArray(payload.facets) && payload.facets.length) facets = payload.facets;
    if (Array.isArray(payload.breadcrumbs) && payload.breadcrumbs.length) breadcrumbs = payload.breadcrumbs;
    hits.forEach((hit, index) => {
      rawItems.push(
        normalizeCatalogHit(hit, {
          site: siteConfig.site,
          currency: siteConfig.currency,
          page,
          rankOnPage: index + 1,
          capturedAtUtc,
        }),
      );
    });
  }

  applyCanonicalBrands(rawItems);

  const rawRowCount = rawItems.length;
  const adCount = rawItems.filter((item) => item.is_sponsored).length;
  const organicRawCount = rawRowCount - adCount;
  const adSharePct = rawRowCount > 0 ? Math.round((adCount / rawRowCount) * 10000) / 100 : 0;
  const effectivePerPage = hitsPerPage || firstPageHitCount || 50;
  const pagesCapped = Boolean(
    nbPages !== null && nbHits !== null && nbPages > 0 && nbHits > nbPages * effectivePerPage,
  );

  const shouldDedupe = Boolean(options.dedupe);
  const shouldExcludeAds = Boolean(options.excludeAds);
  let items = rawItems;
  let duplicateCount = 0;
  if (shouldDedupe || shouldExcludeAds) {
    const result = dedupeProducts(rawItems, { excludeAds: shouldExcludeAds });
    items = result.items;
    duplicateCount = result.duplicateCount;
  }
  const preFilterCount = items.length;
  if (titleIncludeRe || titleExcludeRe) {
    items = items.filter((item) => {
      const title = item.name || '';
      if (titleIncludeRe && !titleIncludeRe.test(title)) return false;
      if (titleExcludeRe && titleExcludeRe.test(title)) return false;
      return true;
    });
  }
  const filteredOutCount = preFilterCount - items.length;
  const titleMatchSharePct =
    (titleIncludeRe || titleExcludeRe) && preFilterCount > 0
      ? Math.round((items.length / preFilterCount) * 10000) / 100
      : null;
  const uniqueSkuCount = new Set(items.map((item) => item.sku || item.offer_code).filter(Boolean)).size;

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
    fulfillment: options.fulfillment ?? 'all',
    filters: {
      sort: options.sort || 'popularity',
      newArrivals: options.newArrivals || null,
      priceDrop: options.priceDrop || null,
      brand: options.brand || null,
      partner: options.partner || null,
      titleInclude: options.titleInclude || null,
      titleExclude: options.titleExclude || null,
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

export async function fetchPdp(session, { site, skuOrUrl } = {}) {
  const normalizedSku = normalizeSkuInput(skuOrUrl);
  const siteKey = site || normalizedSku.inferredSite || undefined;
  const siteConfig = resolveSite(siteKey);
  const sku = normalizedSku.sku;
  const pdpUrl =
    normalizedSku.pdpUrl ||
    `https://www.noon.com/${siteConfig.urlPrefix}/-/${encodeURIComponent(sku)}/p/`;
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

  let carousels = {
    same_brand: [],
    other_brands: [],
    sponsored: [],
    vertical_sponsored: [],
  };
  let dealExpires = [];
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
    // Carousels are supplementary; keep JSON-LD PDP data when discovery API fails.
  }

  return {
    site: siteConfig.site,
    currency: siteConfig.currency,
    sku,
    pdpUrl,
    url: snapshot.url || pdpUrl,
    title: snapshot.title || productNode?.name || null,
    name: productNode?.name || snapshot.title || null,
    description: productNode?.description || null,
    brand: brandName,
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
      currency: offerNode?.priceCurrency || siteConfig.currency,
      listPrice: toNumberOrNull(
        offerNode?.priceSpecification?.price ?? offerNode?.priceSpecification?.[0]?.price,
      ),
      validFrom: offerNode?.validFrom || null,
      priceValidUntil: offerNode?.priceValidUntil || null,
      availability: offerNode?.availability || null,
      seller: isPlainObject(offerNode?.seller) ? offerNode.seller.name : offerNode?.seller || null,
    },
    rating: {
      value: toNumberOrNull(aggregateRating.ratingValue),
      count: toNumberOrNull(aggregateRating.reviewCount),
      best: toNumberOrNull(aggregateRating.bestRating),
    },
    earliestReviewDate,
    otherOffersCount: snapshot.otherOffersCount ?? null,
    otherOffersText: snapshot.otherOffersText || null,
    carousels,
    dealExpires,
    capturedNetworkCount: Array.isArray(snapshot.capturedNetworkJson)
      ? snapshot.capturedNetworkJson.length
      : 0,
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

export async function fetchReviews(
  session,
  { site, sku, skuOrUrl, ratings, verifiedOnly = false, sort, grouped = true, withAiSummary = false, page = 1 } = {},
) {
  const input = sku ?? skuOrUrl;
  const normalized = normalizeSkuInput(input);
  const siteConfig = resolveSite(site || normalized.inferredSite || undefined);
  const skuValue = normalized.sku;
  const ratingList = parseRatingsInput(ratings);
  const SORT_ALIASES = {
    time: 'time',
    recent: 'time',
    newest: 'time',
    high: 'high',
    low: 'low',
    helpful: 'helpful',
  };
  const sortInput = String(sort ?? '').trim().toLowerCase();
  const sortFilter = SORT_ALIASES[sortInput || 'time'];
  if (!sortFilter) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid review sort "${sort}". Use time, high, low, or helpful.`,
    );
  }
  const groupedFlag = grouped !== false;
  const body = {
    sku: skuValue,
    ratings: ratingList,
    verifiedPurchase: Boolean(verifiedOnly),
    sortFilter,
    grouped: groupedFlag,
  };
  if (page && Number(page) > 1) body.page = Number(page);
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
  const rawReviews = Array.isArray(payload.images)
    ? payload.images
    : Array.isArray(payload.reviews)
      ? payload.reviews
      : Array.isArray(payload.data?.images)
        ? payload.data.images
        : [];
  const reviews = rawReviews.map((review) => ({
    id: review.id ?? review.reviewId ?? null,
    sku: review.sku ?? skuValue,
    rating: toNumberOrNull(review.rating ?? review.ratingValue),
    title: review.title ?? null,
    comment: review.comment ?? review.body ?? review.text ?? null,
    language: review.language ?? null,
    titleTranslation: review.titleTranslation ?? null,
    commentTranslation: review.commentTranslation ?? null,
    updatedAt: review.updatedAt ?? review.updated_at ?? review.date ?? null,
    helpfulCount: toNumberOrNull(review.helpfulCount ?? review.helpful_count),
    isVerifiedPurchase: Boolean(review.isVerifiedPurchase ?? review.verifiedPurchase),
    productGroupVariant: review.productGroupVariant ?? review.variants ?? [],
    images: review.images ?? review.photos ?? [],
  }));
  const result = {
    site: siteConfig.site,
    currency: siteConfig.currency,
    sku: skuValue,
    totalCount: toNumberOrNull(payload.totalCount ?? payload.nbHits ?? payload.count ?? payload.total),
    page: Number(page) || 1,
    reviews,
    filters: {
      ratings: ratingList,
      verifiedOnly: Boolean(verifiedOnly),
      sort: sortFilter,
      grouped: groupedFlag,
    },
  };
  if (withAiSummary) {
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
  }
  return result;
}
