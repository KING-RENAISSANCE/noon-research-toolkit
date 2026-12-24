// Resilient Noon product extractor, UTF-8 BOM CSV writer, multi-sheet XLSX writer,
// recursive schema inventory and draft Markdown audit report generator.

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { scanSchema, isTimeField, sanitizeJson } from './sanitize.mjs';

export const CORE_PRODUCT_COLUMNS = [
  'captured_at_utc',
  'page',
  'rank_on_page',
  'is_sponsored',
  'sku',
  'offer_code',
  'brand',
  'name',
  'price',
  'sale_price',
  'discount_pct',
  'currency',
  'is_express',
  'fulfillment_type',
  'rating_value',
  'rating_count',
  'badges_or_nudges',
  'stock_hint',
  'seller_name',
  'delivery_eta',
  'listing_time_fields',
  'product_url',
  'image_url',
  'source_layer',
  'brand_code',
  'seller_code',
];

const SCHEMA_COLUMNS = [
  'path',
  'types',
  'non_null_count',
  'total_count',
  'coverage_pct',
  'is_time_field',
  'sample_value',
];

const MATRIX_COLUMNS = [
  'url',
  'method',
  'surface',
  'layer1_ok',
  'layer2_ok',
  'layer3_status',
  'layer3_is_json',
  'layer3_blocked',
  'usability',
  'notes',
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function firstDefined(obj, keys) {
  if (!isPlainObject(obj)) return undefined;
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function getPath(obj, dottedPath) {
  const parts = dottedPath.split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function firstPath(obj, paths) {
  for (const p of paths) {
    const value = getPath(obj, p);
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function primitiveOrJson(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function parseBoolish(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'y', 'on'].includes(trimmed)) return true;
    if (['false', '0', 'no', 'n', 'off', ''].includes(trimmed)) return false;
  }
  return null;
}

function toNumberOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[^0-9.-]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function priceScalar(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const n = toNumberOrNull(value);
    return n === null ? value : n;
  }
  if (isPlainObject(value)) {
    const nested = firstDefined(value, ['value', 'amount', 'price', 'sale', 'regular', 'display', 'formatted']);
    if (nested !== undefined) return priceScalar(nested);
  }
  return undefined;
}

function getPriceInfo(hit) {
  const priceObj = isPlainObject(hit.price) ? hit.price : null;
  const saleObj = isPlainObject(hit.sale_price)
    ? hit.sale_price
    : isPlainObject(hit.salePrice)
      ? hit.salePrice
      : null;

  let regular = firstDefined(hit, [
    'regular_price',
    'regularPrice',
    'list_price',
    'listPrice',
    'original_price',
    'originalPrice',
    'was_price',
    'wasPrice',
    'old_price',
    'oldPrice',
    'strike_price',
    'strikePrice',
    'price_regular',
    'priceRegular',
  ]);
  let sale = firstDefined(hit, [
    'sale_price',
    'salePrice',
    'current_price',
    'currentPrice',
    'final_price',
    'finalPrice',
    'discounted_price',
    'discountedPrice',
    'offer_price',
    'offerPrice',
  ]);

  if (regular === undefined && priceObj) {
    regular = firstDefined(priceObj, ['regular', 'list', 'was', 'original', 'value', 'amount']);
  }
  if (sale === undefined && priceObj) {
    sale = firstDefined(priceObj, ['sale', 'current', 'discounted', 'value', 'amount']);
  }
  if (sale === undefined && saleObj) {
    sale = firstDefined(saleObj, ['sale', 'current', 'value', 'amount']);
  }
  if (regular === undefined && !priceObj && !saleObj && hit.price !== undefined) {
    regular = hit.price;
  }
  if (sale === undefined && hit.sale_price !== undefined) sale = hit.sale_price;

  const regularPrice = priceScalar(regular);
  const salePrice = priceScalar(sale);
  const price = regularPrice !== undefined ? regularPrice : salePrice !== undefined ? salePrice : '';
  const finalSale = salePrice !== undefined ? salePrice : price;

  let currency = firstDefined(hit, ['currency', 'currency_code', 'currencyCode', 'currency_code_en']);
  if (currency === undefined && priceObj) currency = firstDefined(priceObj, ['currency', 'currencyCode', 'code']);
  if (currency === undefined && saleObj) currency = firstDefined(saleObj, ['currency', 'currencyCode', 'code']);
  currency = currency !== undefined ? String(currency) : '';

  let discount = firstDefined(hit, [
    'discount_pct',
    'discountPct',
    'discount_percent',
    'discountPercent',
    'discountPercentage',
    'discount_percentage',
    'discount',
  ]);
  let discountPct = toNumberOrNull(discount);
  if (discountPct === null) {
    const regNum = toNumberOrNull(price);
    const saleNum = toNumberOrNull(finalSale);
    if (regNum !== null && saleNum !== null && regNum > 0 && saleNum <= regNum) {
      discountPct = Math.round((1 - saleNum / regNum) * 10000) / 100;
    } else {
      discountPct = '';
    }
  }

  return {
    price,
    sale_price: finalSale,
    discount_pct: discountPct,
    currency,
  };
}

function extractProductUrl(hit) {
  const raw = firstDefined(hit, [
    'product_url',
    'productUrl',
    'pdp_url',
    'pdpUrl',
    'url',
    'link',
    'href',
    'product_link',
    'productLink',
  ]);
  const sku = firstDefined(hit, ['sku', 'sku_code', 'skuCode', 'nsku', 'catalog_sku']);
  if (typeof raw === 'string' && raw.trim()) {
    const value = raw.trim();
    if (/^https?:\/\//i.test(value)) return value;
    if (value.startsWith('/')) {
      if (/^\/uae-en\//i.test(value)) return `https://www.noon.com${value}`;
      return `https://www.noon.com/uae-en${value}`;
    }
    if (/^noon\.com\//i.test(value)) return `https://${value}`;
    if (/\/p\/(?:\?|$)/i.test(value)) return `https://www.noon.com/uae-en/${value.replace(/^\/+/, '')}`;
    if (sku !== undefined && sku !== null && String(sku).trim()) {
      return `https://www.noon.com/uae-en/${value.replace(/^\/+/, '')}/${encodeURIComponent(String(sku).trim())}/p/`;
    }
    return `https://www.noon.com/uae-en/${value.replace(/^\/+/, '')}/p/`;
  }
  if (typeof hit.slug === 'string' && hit.slug.trim()) {
    const slug = hit.slug.trim();
    if (/^https?:\/\//i.test(slug)) return slug;
    return `https://www.noon.com/${slug.replace(/^\/+/, '')}${slug.includes('/p') ? '' : '/p/'}`;
  }
  const id = firstDefined(hit, ['offer_code', 'offerCode', 'sku']);
  if (id !== undefined && id !== null && String(id).trim()) {
    return `https://www.noon.com/uae-en/-/${encodeURIComponent(String(id).trim())}/p/`;
  }
  return '';
}

function extractImageUrl(hit) {
  const direct = firstDefined(hit, [
    'image_url',
    'imageUrl',
    'imageURL',
    'thumbnail_url',
    'thumbnailUrl',
    'thumbnail',
    'main_image',
    'mainImage',
    'image',
    'img',
  ]);
  const unwrap = (value, depth = 0) => {
    if (value === undefined || value === null || depth > 4) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'object') {
      if (Array.isArray(value)) {
        for (const item of value) {
          const got = unwrap(item, depth + 1);
          if (got) return got;
        }
        return '';
      }
      const nested = firstDefined(value, ['url', 'src', 'path', 'medium', 'large', 'zoom', 'original', 'value']);
      return unwrap(nested, depth + 1);
    }
    return '';
  };
  let got = unwrap(direct);
  if (got) return got;
  got = unwrap(firstDefined(hit, ['images', 'image_list', 'imageList', 'gallery', 'media']));
  return got || '';
}

function collectLabels(value, out, depth = 0, keyHint = '') {
  if (out.length >= 20 || depth > 4 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t) out.push(t);
    return;
  }
  if (typeof value === 'number') {
    if (keyHint && keyHint !== 'value') out.push(String(value));
    return;
  }
  if (typeof value === 'boolean') {
    if (value) out.push(keyHint || 'true');
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectLabels(item, out, depth + 1, keyHint);
    return;
  }
  if (isPlainObject(value)) {
    const text = firstDefined(value, ['label', 'text', 'name', 'title', 'message', 'badge', 'value']);
    if (typeof text === 'string' || typeof text === 'number') {
      const t = String(text).trim();
      if (t) out.push(t);
    }
    for (const [k, v] of Object.entries(value)) {
      if (v === true) out.push(k);
      else if (isPlainObject(v) || Array.isArray(v)) collectLabels(v, out, depth + 1, k);
    }
  }
}

function extractBadges(hit) {
  const out = [];
  for (const key of ['badges', 'nudges', 'flags', 'badge', 'nudge', 'labels', 'tags', 'highlights', 'deal_tag']) {
    if (hit[key] !== undefined) collectLabels(hit[key], out, 0, key);
  }
  for (const flagKey of [
    'is_best_seller',
    'isBestSeller',
    'best_seller',
    'bestSeller',
    'is_top_rated',
    'isTopRated',
    'top_rated',
    'topRated',
    'is_official',
    'isOfficial',
    'is_trending',
    'isTrending',
    'is_deal',
    'isDeal',
    'is_new',
    'isNew',
  ]) {
    if (hit[flagKey] === true) out.push(flagKey);
  }
  const unique = [];
  for (const item of out) {
    const s = String(item).replace(/\s+/g, ' ').trim();
    if (s && !unique.includes(s)) unique.push(s);
    if (unique.length >= 20) break;
  }
  return unique.join('; ');
}

function extractTimeFields(obj) {
  const out = [];
  const seen = new Set();
  function walk(value, prefix, depth) {
    if (out.length >= 25 || depth > 8 || value === null || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (item !== null && typeof item === 'object') {
          walk(item, `${prefix}[${index}]`, depth + 1);
        }
      });
      return;
    }
    for (const [key, val] of Object.entries(value)) {
      const fieldPath = prefix ? `${prefix}.${key}` : key;
      if (val !== null && typeof val === 'object') {
        walk(val, fieldPath, depth + 1);
      } else if (isTimeField(key, val)) {
        const rendered = typeof val === 'string' ? val : String(val);
        const entry = `${fieldPath}=${rendered}`;
        if (!out.includes(entry)) out.push(entry);
      }
      if (out.length >= 25) break;
    }
  }
  walk(obj, '', 0);
  return out.join('; ');
}

function extractSeller(hit) {
  const sellerObj = isPlainObject(hit.seller) ? hit.seller : null;
  const buybox = isPlainObject(hit.buybox_winner)
    ? hit.buybox_winner
    : isPlainObject(hit.buybox)
      ? hit.buybox
      : null;
  const name = firstDefined(hit, ['seller_name', 'sellerName', 'sellerNameEn']) ??
    firstDefined(hit, ['store_name', 'storeName']) ??
    (sellerObj ? firstDefined(sellerObj, ['name', 'seller_name', 'sellerName', 'display_name']) : undefined) ??
    (buybox ? firstDefined(buybox, ['seller_name', 'sellerName', 'name', 'seller']) : undefined) ??
    (typeof hit.seller === 'string' ? hit.seller : undefined) ??
    '';
  const code = firstDefined(hit, ['seller_code', 'sellerCode', 'seller_id', 'sellerId']) ??
    (sellerObj ? firstDefined(sellerObj, ['code', 'seller_code', 'sellerCode', 'id']) : undefined) ??
    (buybox ? firstDefined(buybox, ['seller_code', 'sellerCode', 'code']) : undefined) ??
    '';
  return {
    seller_name: primitiveOrJson(name),
    seller_code: primitiveOrJson(code),
  };
}

function lookLikeProduct(obj) {
  if (!isPlainObject(obj)) return false;
  if (
    obj.sku !== undefined ||
    obj.sku_code !== undefined ||
    obj.skuCode !== undefined ||
    obj.nsku !== undefined ||
    obj.offer_code !== undefined ||
    obj.offerCode !== undefined ||
    obj.sku_config !== undefined ||
    obj.skuConfig !== undefined
  ) {
    return true;
  }
  const name = obj.name ?? obj.title ?? obj.product_title ?? obj.productTitle ?? obj.product_name;
  const url = obj.url ?? obj.product_url ?? obj.productUrl ?? obj.link;
  if (name && typeof url === 'string' && /\/p\/|\/product\//i.test(url)) return true;
  return false;
}

export function extractProductHits(payload) {
  let root = payload;
  if (typeof root === 'string') {
    try {
      root = JSON.parse(root);
    } catch {
      return [];
    }
  }
  if (root === null || root === undefined || typeof root !== 'object') return [];
  if (Array.isArray(root)) {
    if (root.some(lookLikeProduct)) return root.filter(isPlainObject);
    return [];
  }

  const productArrayKeys = new Set([
    'hits',
    'products',
    'productHits',
    'product_hits',
    'items',
    'results',
    'listings',
    'itemListElement',
  ]);
  const seen = new Set();
  const visitedArrays = new Set();

  // Prefer explicit catalog.hits style paths first.
  const priorityPaths = [
    'hits',
    'products',
    'productHits',
    'product_hits',
    'catalog.hits',
    'catalog.products',
    'props.pageProps.catalog.hits',
    'props.pageProps.catalog.products',
    'props.pageProps.hits',
    'props.pageProps.products',
    'pageProps.catalog.hits',
    'pageProps.hits',
    'data.hits',
    'data.products',
    'results.hits',
    'response.hits',
    'result.hits',
    'itemListElement',
  ];
  for (const p of priorityPaths) {
    const val = getPath(root, p);
    if (Array.isArray(val) && val.length > 0) {
      const objects = val.filter(isPlainObject);
      if (objects.length && objects.some(lookLikeProduct)) {
        visitedArrays.add(val);
        return objects;
      }
      // "hits" arrays are authoritative even if the product fields are unusual.
      if (objects.length && p.split('.').pop() === 'hits') {
        visitedArrays.add(val);
        return objects;
      }
    }
  }

  function walk(node, depth) {
    if (depth > 12 || node === null || typeof node !== 'object' || seen.has(node)) return null;
    seen.add(node);
    if (Array.isArray(node)) {
      if (visitedArrays.has(node)) return null;
      for (const item of node) {
        const found = walk(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    for (const [key, value] of Object.entries(node)) {
      if (Array.isArray(value) && productArrayKeys.has(key) && !visitedArrays.has(value)) {
        const objects = value.filter(isPlainObject);
        if (objects.length && (key === 'hits' || key === 'products' || objects.some(lookLikeProduct))) {
          if (objects.some(lookLikeProduct) || key === 'hits' || key === 'products') {
            visitedArrays.add(value);
            return objects;
          }
        }
      }
      if (value && typeof value === 'object') {
        const found = walk(value, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  return walk(root, 0) || [];
}

export function normalizeProductRow(hit, meta = {}) {
  const h = isPlainObject(hit) ? hit : {};
  const prices = getPriceInfo(h);
  const flags = Array.isArray(h.flags) ? h.flags.map((f) => String(f)) : [];
  const flagExpress = flags.some((f) => /^(?:rocket|fbn|express|supermall)$/i.test(f)) || Boolean(h.rocket);
  const flagFulfillment = flags
    .filter((f) => /^(?:rocket|fbn|express|marketplace|global|longhaul)$/i.test(f))
    .join('; ');

  const expressRaw =
    firstDefined(h, [
      'is_express',
      'isExpress',
      'express',
      'is_fbn',
      'isFbn',
      'fbn',
      'express_delivery',
      'expressDelivery',
      'is_noon_express',
    ]) ??
    (flagExpress ? true : undefined) ??
    firstPath(h, ['fulfillment.is_express', 'fulfillment.express', 'delivery.is_express']);
  const fulfillmentRaw =
    firstDefined(h, ['fulfillment_type', 'fulfillmentType', 'fulfillment_mode', 'fulfillmentMode']) ??
    (flagFulfillment || undefined) ??
    firstPath(h, ['fulfillment.type', 'fulfillment.mode', 'fulfillment.name']) ??
    (typeof h.fulfillment === 'string' ? h.fulfillment : undefined) ??
    (typeof h.delivery_type === 'string' ? h.delivery_type : undefined);
  let isExpress = parseBoolish(expressRaw);
  if (isExpress === null && typeof fulfillmentRaw === 'string') {
    if (/express|fbn/i.test(fulfillmentRaw)) isExpress = true;
    else if (fulfillmentRaw.trim()) isExpress = false;
  }
  if (isExpress === null) isExpress = false;
  let fulfillmentType = primitiveOrJson(fulfillmentRaw);
  if (!fulfillmentType && isExpress) fulfillmentType = 'Express';

  let sponsored = parseBoolish(
    firstDefined(h, [
      'is_sponsored',
      'isSponsored',
      'sponsored',
      'is_ad',
      'isAd',
      'is_advertisement',
      'isAdvertisement',
      'is_promoted',
      'isPromoted',
      'ad_flag',
      'adFlag',
      'advertising',
      'advertisement',
    ]),
  );
  if (sponsored === null) {
    const adMarker = firstDefined(h, ['ad_id', 'adId', 'ad_key', 'adKey', 'campaign_id', 'campaignId']);
    sponsored = adMarker !== undefined;
  }
  if (sponsored === null) {
    sponsored = isPlainObject(h.ad_tag_config) || isPlainObject(h.adTagConfig);
  }
  if (sponsored === null) sponsored = false;

  const ratingValue =
    firstDefined(h, ['rating_value', 'ratingValue', 'average_rating', 'averageRating', 'avg_rating']) ??
    firstPath(h, [
      'product_rating.value',
      'productRating.value',
      'rating.value',
      'rating.average',
      'rating.score',
      'reviews.rating',
    ]) ??
    (typeof h.rating === 'number' || typeof h.rating === 'string' ? h.rating : undefined) ??
    '';
  const ratingCount =
    firstDefined(h, [
      'rating_count',
      'ratingCount',
      'review_count',
      'reviewCount',
      'reviews_count',
      'reviewsCount',
      'total_reviews',
      'totalReviews',
    ]) ??
    firstPath(h, [
      'product_rating.count',
      'productRating.count',
      'rating.count',
      'rating.total',
      'reviews.count',
      'reviews.total',
    ]) ??
    '';
  const ratingValueNum = toNumberOrNull(ratingValue);
  const ratingCountNum = toNumberOrNull(ratingCount);

  const displayName =
    firstDefined(h, [
      'name',
      'title',
      'product_title',
      'productTitle',
      'product_name',
      'productName',
      'display_name',
      'displayName',
    ]) ??
    firstPath(h, ['product.name', 'product.title', 'item.name']);
  let name;
  if (typeof displayName === 'string') name = displayName;
  else if (isPlainObject(displayName)) {
    name = firstDefined(displayName, ['en', 'english', 'ar', 'arabic', 'value', 'text']) ?? primitiveOrJson(displayName);
  } else name = primitiveOrJson(displayName);

  const brandRaw =
    firstDefined(h, ['brand', 'brand_name', 'brandName', 'manufacturer']) ??
    firstPath(h, ['brand.name', 'brand.title']);
  let brand;
  if (typeof brandRaw === 'string') brand = brandRaw;
  else if (isPlainObject(brandRaw)) {
    brand = firstDefined(brandRaw, ['name', 'title', 'en', 'value']) ?? primitiveOrJson(brandRaw);
  } else brand = primitiveOrJson(brandRaw);

  const brandCode = primitiveOrJson(
    firstDefined(h, ['brand_code', 'brandCode', 'brand_id', 'brandId']) ??
      firstPath(h, ['brand.code', 'brand.id']),
  );

  const stockRaw =
    firstDefined(h, [
      'stock_hint',
      'stockHint',
      'stock',
      'stock_level',
      'stockLevel',
      'inventory',
      'availability',
      'availability_text',
      'availabilityText',
      'stock_text',
      'stockText',
      'stock_message',
      'stockMessage',
      'stock_status',
      'stockStatus',
      'max_qty',
      'maxQty',
    ]) ??
    firstPath(h, ['stock.level', 'stock.text', 'stock.message', 'inventory.level', 'availability.status']);
  let stockHint;
  if (stockRaw === undefined || stockRaw === null) stockHint = '';
  else if (typeof stockRaw === 'object') {
    if (Array.isArray(stockRaw)) stockHint = primitiveOrJson(stockRaw);
    else {
      const text = firstDefined(stockRaw, ['text', 'label', 'message', 'level', 'status', 'value', 'available', 'quantity']);
      stockHint = text !== undefined ? primitiveOrJson(text) : primitiveOrJson(stockRaw);
    }
  } else stockHint = stockRaw;

  const deliveryRaw =
    firstDefined(h, [
      'delivery_eta',
      'deliveryEta',
      'delivery_date',
      'deliveryDate',
      'estimated_delivery',
      'estimatedDelivery',
      'edd',
      'eta',
      'delivery_time',
      'deliveryTime',
      'estimated_delivery_date',
      'estimatedDeliveryDate',
    ]) ??
    firstPath(h, [
      'rocket.estimation_text',
      'delivery.eta',
      'delivery.date',
      'delivery.delivery_date',
      'delivery.text',
      'delivery.message',
      'shipping.eta',
      'fulfillment.eta',
    ]) ??
    (typeof h.delivery === 'string' ? h.delivery : undefined);
  let deliveryEta;
  if (deliveryRaw === undefined || deliveryRaw === null) deliveryEta = '';
  else if (typeof deliveryRaw === 'object') {
    const text = firstDefined(deliveryRaw, ['eta', 'date', 'text', 'message', 'label', 'value', 'days']);
    deliveryEta = text !== undefined ? primitiveOrJson(text) : primitiveOrJson(deliveryRaw);
  } else deliveryEta = deliveryRaw;
  if (typeof deliveryEta === 'string' && /<[^>]+>/.test(deliveryEta)) {
    deliveryEta = deliveryEta.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  const seller = extractSeller(h);
  const sku = firstDefined(h, ['sku', 'sku_code', 'skuCode', 'nsku', 'product_sku', 'productSku']) ??
    firstPath(h, ['product.sku']) ??
    '';
  const offerCode = firstDefined(h, ['offer_code', 'offerCode', 'offer_id', 'offerId']) ??
    firstPath(h, ['offer.code', 'offer.offer_code', 'offer.id']) ??
    '';

  const row = {
    captured_at_utc: meta.capturedAtUtc ?? '',
    page: meta.page ?? '',
    rank_on_page: meta.rankOnPage ?? '',
    is_sponsored: Boolean(sponsored),
    sku: primitiveOrJson(sku),
    offer_code: primitiveOrJson(offerCode),
    brand,
    name,
    price: prices.price,
    sale_price: prices.sale_price,
    discount_pct: prices.discount_pct,
    currency: prices.currency || meta.defaultCurrency || '',
    is_express: Boolean(isExpress),
    fulfillment_type: fulfillmentType,
    rating_value: ratingValueNum !== null ? ratingValueNum : primitiveOrJson(ratingValue),
    rating_count: ratingCountNum !== null ? ratingCountNum : primitiveOrJson(ratingCount),
    badges_or_nudges: extractBadges(h),
    stock_hint: stockHint,
    seller_name: seller.seller_name,
    delivery_eta: deliveryEta,
    listing_time_fields: extractTimeFields(h),
    product_url: extractProductUrl(h),
    image_url: extractImageUrl(h),
    source_layer: meta.sourceLayer ?? '',
    brand_code: brandCode,
    seller_code: seller.seller_code,
  };
  return row;
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  let str;
  if (typeof value === 'object') {
    try {
      str = JSON.stringify(value);
    } catch {
      str = String(value);
    }
  } else {
    str = String(value);
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function toUtf8BomCsv(rows, columns) {
  const cols = Array.isArray(columns) ? columns : [];
  const header = cols.map(csvEscape).join(',');
  const body = (Array.isArray(rows) ? rows : []).map((row) =>
    cols.map((col) => csvEscape(row ? row[col] : '')).join(','),
  );
  return `\uFEFF${[header, ...body].join('\n')}\n`;
}

function toExcelCellValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'object') {
    try {
      const json = JSON.stringify(value);
      return json.length > 32000 ? json.slice(0, 32000) : json;
    } catch {
      return String(value);
    }
  }
  const str = String(value);
  return str.length > 32000 ? str.slice(0, 32000) : str;
}

function normalizeSchemaRowForSheet(row) {
  const r = isPlainObject(row) ? row : {};
  const types = Array.isArray(r.types) ? r.types.join(', ') : r.types ?? '';
  const isTimeRaw = r.is_time_field !== undefined ? r.is_time_field : r.isTimeField;
  const isTimeBool =
    typeof isTimeRaw === 'string' ? /^(?:true|1|yes)$/i.test(isTimeRaw.trim()) : Boolean(isTimeRaw);
  return {
    path: r.path ?? '',
    types,
    non_null_count: r.non_null_count ?? r.nonNullCount ?? '',
    total_count: r.total_count ?? r.totalCount ?? '',
    coverage_pct: r.coverage_pct ?? r.coveragePct ?? '',
    is_time_field: isTimeBool,
    sample_value: r.sample_value ?? r.sampleValue ?? '',
  };
}

function normalizeMatrixRowForSheet(row) {
  const r = isPlainObject(row) ? row : {};
  const boolOrRaw = (v) => (v === undefined || v === null ? '' : typeof v === 'string' ? parseBoolish(v) ?? v : Boolean(v));
  const url = r.url ?? r.endpoint ?? r.endpoint_url ?? '';
  const method = r.method ?? '';
  const surface = r.surface ?? '';
  const layer1 = boolOrRaw(r.layer1_ok ?? r.layer1Ok);
  const layer2 = boolOrRaw(r.layer2_ok ?? r.layer2Ok);
  const layer3Status = r.layer3_status ?? r.layer3Status ?? r.status ?? '';
  const layer3IsJson = boolOrRaw(r.layer3_is_json ?? r.layer3IsJson ?? r.isJson);
  const layer3Blocked = boolOrRaw(r.layer3_blocked ?? r.layer3Blocked ?? r.blocked);
  const usability = r.usability ?? '';
  let notes = r.notes ?? r.note ?? r.blockReason ?? r.block_reason ?? r.error ?? '';
  if (typeof notes === 'object' && notes !== null) notes = JSON.stringify(notes);
  const normalized = {
    url,
    method,
    surface,
    layer1_ok: layer1,
    layer2_ok: layer2,
    layer3_status: layer3Status,
    layer3_is_json: layer3IsJson,
    layer3_blocked: layer3Blocked,
    usability,
    notes,
  };
  // Preserve any additional custom columns passed by callers/tests.
  for (const [key, value] of Object.entries(r)) {
    if (!(key in normalized) && !['endpoint', 'status', 'isJson', 'blocked', 'layer1Ok', 'layer2Ok', 'layer3Status', 'layer3IsJson', 'layer3Blocked', 'blockReason', 'block_reason'].includes(key)) {
      normalized[key] = value;
    }
  }
  return normalized;
}

export async function writeSampleWorkbook(xlsxPath, data = {}) {
  if (!xlsxPath) throw new Error('writeSampleWorkbook requires an output path');
  const WorkbookCtor = ExcelJS.Workbook || (ExcelJS.default && ExcelJS.default.Workbook) || ExcelJS;
  const workbook = new WorkbookCtor();

  const products = Array.isArray(data.products) ? data.products : [];
  const productColumns = [...CORE_PRODUCT_COLUMNS];
  for (const row of products) {
    if (!isPlainObject(row)) continue;
    for (const key of Object.keys(row)) {
      if (!productColumns.includes(key)) productColumns.push(key);
    }
  }
  const productsSheet = workbook.addWorksheet('Products');
  productsSheet.columns = productColumns.map((col) => ({
    header: col,
    key: col,
    width: Math.min(Math.max(String(col).length + 2, 14), 40),
  }));
  for (const row of products) {
    productsSheet.addRow(productColumns.map((col) => toExcelCellValue(row ? row[col] : '')));
  }

  const schemaRows = (Array.isArray(data.schemaRows) ? data.schemaRows : []).map(normalizeSchemaRowForSheet);
  const schemaSheet = workbook.addWorksheet('Field_Schema');
  schemaSheet.columns = SCHEMA_COLUMNS.map((col) => ({
    header: col,
    key: col,
    width: col === 'path' ? 48 : col === 'sample_value' ? 36 : 18,
  }));
  for (const row of schemaRows) {
    schemaSheet.addRow(SCHEMA_COLUMNS.map((col) => toExcelCellValue(row[col])));
  }

  const matrixRows = (Array.isArray(data.usabilityMatrix) ? data.usabilityMatrix : []).map(normalizeMatrixRowForSheet);
  const matrixColumns = [...MATRIX_COLUMNS];
  for (const row of matrixRows) {
    for (const key of Object.keys(row)) {
      if (!matrixColumns.includes(key)) matrixColumns.push(key);
    }
  }
  const matrixSheet = workbook.addWorksheet('API_Usability_Matrix');
  matrixSheet.columns = matrixColumns.map((col) => ({
    header: col,
    key: col,
    width: col === 'url' ? 52 : col === 'notes' ? 36 : 18,
  }));
  for (const row of matrixRows) {
    matrixSheet.addRow(matrixColumns.map((col) => toExcelCellValue(row[col])));
  }

  await fs.mkdir(path.dirname(path.resolve(xlsxPath)), { recursive: true });
  await workbook.xlsx.writeFile(xlsxPath);
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function loadSanitizedFiles(sanitizedDir) {
  const map = new Map();
  let names = [];
  try {
    names = await fs.readdir(sanitizedDir);
  } catch {
    return map;
  }
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.json')) continue;
    const full = path.join(sanitizedDir, name);
    const parsed = await readJsonSafe(full);
    if (parsed !== null) map.set(name, parsed);
  }
  return map;
}

function sanitizeSampleValueForWorksheet(rows) {
  return rows.map((row) => ({
    path: row.path,
    types: row.types,
    non_null_count: row.nonNullCount,
    total_count: row.totalCount,
    coverage_pct: row.coveragePct,
    is_time_field: row.isTimeField,
    sample_value: row.sampleValue,
  }));
}

function summarizeFieldsForDimension(schemaRows, patterns, fallbackText) {
  const matches = [];
  for (const row of schemaRows) {
    const p = String(row.path || '');
    const leaf = p.split('.').pop() || p;
    if (patterns.some((re) => re.test(p) || re.test(leaf))) {
      matches.push(row);
    }
  }
  if (!matches.length) return `${fallbackText}（当前样本未命中，需结合 Stage 2 实测确认）`;
  const sorted = [...matches].sort((a, b) => b.coveragePct - a.coveragePct);
  return sorted
    .slice(0, 20)
    .map((r) => `\`${r.path}\`（类型 ${Array.isArray(r.types) ? r.types.join('/') : r.types}，覆盖率 ${r.coveragePct}%）`)
    .join('；');
}

function buildDraftReport({ summary, probeReport, products, schemaRows, matrixRows, sourceInfo, notes, generatedAt }) {
  const lines = [];
  lines.push('# Noon UAE 数据接口与调研可行性摸底报告（初稿）');
  lines.push('');
  lines.push(`- 生成时间（UTC）：${generatedAt}`);
  lines.push(`- 目标站点：Noon UAE 英文站（\`uae-en\`）`);
  lines.push(`- 目标类目：\`data-storage\`（\`${summary?.targetUrl || 'https://www.noon.com/uae-en/electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage/'}\`）`);
  const coverage = !summary
    ? '未发现 Stage 2 实测数据（仅离线脚手架/导出初稿）'
    : probeReport && probeReport.results && probeReport.results.length
      ? '已包含 Layer 1 / Layer 2 / Layer 3 结果，待主架构复核'
      : '已包含 Stage 2 Layer 1/2 样本，Layer 3 尚未执行或为空';
  lines.push(`- 覆盖状态：${coverage}`);
  lines.push('');
  lines.push('## 1. 实测上下文与合规边界');
  lines.push('');
  lines.push('- 所有外部请求（npm 安装、Layer 3 HTTP 实测）均须经本机代理 `http://127.0.0.1:17897`；仅本地回环 CDP 直连。');
  lines.push('- Layer 1 仅在被隔离的临时工作 Tab 中被动监听/提取，不触碰用户已有标签页、购物车、收藏或地址。');
  lines.push('- 所有写盘样本在内存中先经 `sanitize.mjs` 保结构脱敏：Cookie/Token/Authorization 等敏感头与邮箱/手机号/精确地址/经纬度等 PII 替换为 `[REDACTED]`，公开商品、卖家名、履约方式与粗粒度城市正常保留。');
  const ctx = summary?.context || {};
  lines.push(`- 登录态（粗粒度推断）：${ctx.loggedIn === null || ctx.loggedIn === undefined ? '未知' : ctx.loggedIn ? '已登录' : '未登录'}；语言：${ctx.locale || '未知'}；粗粒度城市/酋长国：${ctx.coarseCity || '未知'}`);
  lines.push('');
  lines.push('## 2. 四类页面发现与三层接口可用性矩阵');
  lines.push('');
  const surfaces = summary?.layer1?.surfaces || [];
  if (surfaces.length) {
    lines.push('| 页面类型 | 页码 | URL | 关键发现 |');
    lines.push('|---|---|---|---|');
    for (const s of surfaces) {
      const extras = [];
      if (s.sortOptions?.length) extras.push(`排序项: ${s.sortOptions.slice(0, 10).join(' / ')}`);
      if (s.supportsNewArrivalsSort !== undefined) extras.push(`New Arrivals 排序: ${s.supportsNewArrivalsSort ? '有' : '无/未发现'}`);
      if (s.allOffersClicked) extras.push(`已点击多卖家报价: ${s.allOffersClicked}`);
      if (s.selectionReason) extras.push(`PDP 选择原因: ${s.selectionReason}`);
      if (s.supportsNewestReviewSort !== undefined) extras.push(`最新评论排序: ${s.supportsNewestReviewSort ? '有/已触发' : '未见'}`);
      lines.push(`| ${s.surface} | ${s.page ?? ''} | \`${s.url || ''}\` | ${extras.join('；').replace(/\|/g, '\\|') || '-'} |`);
    }
  } else {
    lines.push('暂无 Layer 1 页面记录（Stage 2 尚未执行）。');
  }
  lines.push('');
  lines.push('### 2.1 Layer 3 独立代理 HTTP 可用性矩阵');
  lines.push('');
  if (matrixRows.length) {
    lines.push('| URL | 方法 | 页面 | L1 | L2 | L3 状态 | L3 JSON | L3 拦截 | 结论 | 备注 |');
    lines.push('|---|---|---|---|---|---|---|---|---|---|');
    for (const r of matrixRows.slice(0, 60)) {
      const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
      lines.push(
        `| \`${cell(r.url)}\` | ${cell(r.method)} | ${cell(r.surface)} | ${cell(r.layer1_ok)} | ${cell(r.layer2_ok)} | ${cell(r.layer3_status)} | ${cell(r.layer3_is_json)} | ${cell(r.layer3_blocked)} | ${cell(r.usability)} | ${cell(r.notes)} |`,
      );
    }
  } else {
    lines.push('暂无端点矩阵记录（Stage 2 尚未执行或未发现 JSON 接口）。');
  }
  lines.push('');
  const layer2Results = summary?.layer2?.results || [];
  if (layer2Results.length) {
    lines.push('### 2.2 Layer 2 浏览器内同源 fetch 结果');
    lines.push('');
    lines.push('| 接口 | 表面 | 状态 | 是否受阻 | 条目数 | 分页上限 | 时间字段示例 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const r of layer2Results) {
      const caps = r.pagination || {};
      const capText = `nbHits=${caps.nbHits ?? '-'} / nbPages=${caps.nbPages ?? '-'} / hitsPerPage=${caps.hitsPerPage ?? '-'}`;
      lines.push(
        `| \`${String(r.url || '').replace(/\|/g, '\\|')}\` | ${r.surface || ''} | ${r.status ?? ''} | ${r.blocked ? `是（${r.blockReason || ''}）` : '否'} | ${r.itemCount ?? 0} | ${capText} | ${(r.timeFields || []).slice(0, 6).join(', ') || '-'} |`,
      );
    }
    lines.push('');
  }
  if (summary?.blockedEvents?.length) {
    lines.push('### 2.3 遇阻记录（已原样归档，未重试/未绕过）');
    lines.push('');
    for (const b of summary.blockedEvents) {
      lines.push(`- [${b.layer}] ${b.surface || ''} \`${b.url || ''}\` -> status=${b.status ?? 0}，原因：${b.reason || ''}`);
    }
    lines.push('');
  }
  lines.push('## 3. 八大电商调研维度字段盘点');
  lines.push('');
  const dims = [
    {
      title: '3.1 商品唯一标识与变体归组',
      patterns: [/sku/i, /offer_?code/i, /variant/i, /sku_?config/i, /group/i, /brand/i, /breadcrumb/i, /categor/i, /image/i, /^url$/i],
      fallback: '标识/变体/品牌/类目/图片字段',
    },
    {
      title: '3.2 定价与促销体系',
      patterns: [/price/i, /discount/i, /currency/i, /promo/i, /coupon/i, /vip/i, /cashback/i, /instal/i, /tabby/i, /tamara/i, /cod/i],
      fallback: '价格/折扣/货币/促销/分期/COD 字段',
    },
    {
      title: '3.3 履约模式与 BuyBox 跟卖竞争',
      patterns: [/fulfill/i, /express/i, /fbn/i, /seller/i, /buybox/i, /offer/i, /delivery/i, /stock/i],
      fallback: '履约/卖家/报价/配送字段',
    },
    {
      title: '3.4 销量代理、热度与广告位识别',
      patterns: [/rating/i, /review/i, /nudge/i, /badge/i, /flag/i, /sponsor/i, /\bad_/i, /stock/i, /max_qty/i, /sold/i, /bestseller/i, /best_?seller/i],
      fallback: '评分/评论数/热度徽标/库存/广告位字段',
    },
    {
      title: '3.5 类目筛选器与盘子规模（Facets & Pagination）',
      patterns: [/nbHits/i, /nbPages/i, /hitsPerPage/i, /facet/i, /filter/i, /sort/i, /count/i],
      fallback: '总商品数/分页/筛选器聚合字段',
    },
    {
      title: '3.6 商品详情与结构化参数',
      patterns: [/highlight/i, /spec/i, /description/i, /feature/i, /attribute/i, /warranty/i, /capacity/i, /details/i],
      fallback: '卖点/规格/描述字段',
    },
    {
      title: '3.7 买家评价与 VOC',
      patterns: [/review/i, /rating/i, /comment/i, /verified/i, /vote/i, /helpful/i, /language/i, /title/i],
      fallback: '评论文本/星级/时间/已验证购买/点赞/分布字段',
    },
    {
      title: '3.8 时间维度与生命周期/活跃度信号',
      patterns: [/date/i, /time/i, /created/i, /updated/i, /launch/i, /release/i, /publish/i, /edd/i, /eta/i, /expiry/i],
      fallback: '上架/更新时间戳、评论时间、促销/配送时效字段',
    },
  ];
  for (const d of dims) {
    lines.push(`### ${d.title}`);
    lines.push('');
    lines.push(`- 字段盘点：${summarizeFieldsForDimension(schemaRows, d.patterns, d.fallback)}`);
    lines.push('');
  }
  lines.push('## 4. 时间维度可获取性专章');
  lines.push('');
  const timeRows = schemaRows.filter((r) => r.isTimeField);
  if (timeRows.length) {
    lines.push('### 4.1 样本中自动探测到的时间类字段（`is_time_field = true`）');
    lines.push('');
    lines.push('| 字段路径 | 类型 | 非空/总数 | 覆盖率 | 示例值 |');
    lines.push('|---|---|---|---|---|');
    for (const r of timeRows.slice(0, 80)) {
      const sample = String(r.sampleValue ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 100);
      lines.push(
        `| \`${r.path}\` | ${(Array.isArray(r.types) ? r.types.join('/') : r.types).replace(/\|/g, '\\|')} | ${r.nonNullCount}/${r.totalCount} | ${r.coveragePct}% | ${sample} |`,
      );
    }
    lines.push('');
  } else {
    lines.push('- 当前样本中未探测到时间类字段（Stage 2 尚未执行或样本为空）。');
    lines.push('');
  }
  lines.push('### 4.2 原生可读时间字段 vs 二期定期快照积累的时序趋势');
  lines.push('');
  lines.push('- **接口原生可读的时间字段**：上架/创建/更新时间、评论精确时间与最新排序、促销/优惠券起止时间、预计送达与截单时间，以及 HTTP 响应头 `Date` / `Last-Modified` / `ETag`。');
  lines.push('- **需二期定期快照积累的时序趋势**：价格曲线、BuyBox 胜出与排名变化、跨天库存差估算日销、评论周/月增量与近 30/90 天评论密度。');
  const catSurface = surfaces.find((s) => s.surface === 'category') || {};
  lines.push(`- 类目排序对 New Arrivals / 最新上架的显式支持：${catSurface.supportsNewArrivalsSort ? '已发现' : '样本中未发现（需 Stage 2 人工复核）'}。`);
  lines.push('');
  lines.push('## 5. 样本导出与数据质量');
  lines.push('');
  lines.push(`- \`exports/data-storage-sample.csv\`：UTF-8 BOM，共 ${products.length} 行商品记录（第 1 页优先 Layer 2，受阻则回退 Layer 1）。`);
  lines.push(`- \`exports/data-storage-sample.xlsx\`：3 个 Sheet（Products / Field_Schema / API_Usability_Matrix），字段字典共 ${schemaRows.length} 个路径。`);
  lines.push(`- 样本来源：${sourceInfo || '无（Stage 2 尚未执行）'}`);
  if (notes && notes.length) {
    lines.push('- 备注：');
    for (const n of notes) lines.push(`  - ${n}`);
  }
  lines.push('');
  lines.push('## 6. 二期采集架构建议（初稿）');
  lines.push('');
  lines.push('1. 优先使用 Layer 3 判定为 `standalone_http_ok` 的接口（经合规代理、限频、仅非敏感头）；对 `browser_fetch_only` 接口使用已登录浏览器同源 fetch；对 `passive_capture_only` 接口仅在允许的页面加载流程中被动采集。');
  lines.push('2. 任何 403/429/验证码/质询/超时立即停止对应接口探测并记录状态码与响应头，不重试、不绕过 WAF/CAPTCHA、不尝试 TLS 指纹伪造。');
  lines.push('3. 所有响应先内存脱敏再落盘；保留 `[REDACTED]` 占位符与键路径，定期扫描样本/导出/报告确保零 PII 与零凭证泄露。');
  lines.push('4. 时间维度采用「接口原生时间字段 + 每日/每周定时快照」双层口径：快照抽取价格、BuyBox 卖家、库存提示与评分/评论数，计算价格曲线、排名变化、库存差与评论增量。');
  lines.push('5. 对类目翻页上限（`nbHits`/`nbPages`/`hitsPerPage`）、Facets 聚合计数与广告位标记进行分页边界验证，区分自然坑位与付费广告位后再做市场份额估算。');
  lines.push('');
  return lines.join('\n');
}

function buildUsabilityMatrixRows(summary, probeReport) {
  const endpoints = Array.isArray(summary?.layer1?.endpoints) ? summary.layer1.endpoints : [];
  const probeResults = Array.isArray(probeReport?.results) ? probeReport.results : [];
  const rows = [];
  const seen = new Set();
  const findProbe = (url, method) =>
    probeResults.find(
      (p) => p && p.url === url && String(p.method || 'GET').toUpperCase() === String(method || 'GET').toUpperCase(),
    );
  for (const ep of endpoints) {
    if (!ep || !ep.url) continue;
    const method = String(ep.method || 'GET').toUpperCase();
    const key = `${method} ${ep.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const probe = findProbe(ep.url, method);
    const usability =
      probe?.usability ||
      (ep.layer2Ok ? 'browser_fetch_only' : ep.layer1Ok === false ? 'blocked' : 'passive_capture_only');
    rows.push({
      url: ep.url,
      method,
      surface: ep.surface || 'other',
      layer1_ok: ep.layer1Ok === undefined ? true : Boolean(ep.layer1Ok),
      layer2_ok: Boolean(ep.layer2Ok),
      layer3_status: probe ? probe.status : '',
      layer3_is_json: probe ? Boolean(probe.isJson) : '',
      layer3_blocked: probe ? Boolean(probe.blocked) : '',
      usability,
      notes: probe ? probe.blockReason || probe.error || '' : ep.layer2Blocked ? 'layer2_blocked' : '',
    });
  }
  for (const probe of probeResults) {
    if (!probe || !probe.url) continue;
    const method = String(probe.method || 'GET').toUpperCase();
    const key = `${method} ${probe.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      url: probe.url,
      method,
      surface: probe.surface || 'other',
      layer1_ok: probe.layer1Ok ?? false,
      layer2_ok: probe.layer2Ok ?? false,
      layer3_status: probe.status,
      layer3_is_json: Boolean(probe.isJson),
      layer3_blocked: Boolean(probe.blocked),
      usability: probe.usability || 'blocked',
      notes: probe.blockReason || probe.error || '',
    });
  }
  return rows;
}

export async function runExport(options = {}) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const rootDir = path.resolve(options.rootDir || defaultRoot);
  const samplesDir = path.join(rootDir, 'samples');
  const sanitizedDir = path.join(samplesDir, 'sanitized');
  const exportsDir = path.join(rootDir, 'exports');
  const reportsDir = path.join(rootDir, 'reports');
  const summaryPath = path.join(samplesDir, 'audit-summary.json');
  const probePath = path.join(samplesDir, 'http-probe-results.json');
  const schemaPath = path.join(samplesDir, 'schema-inventory.json');
  const csvPath = path.join(exportsDir, 'data-storage-sample.csv');
  const xlsxPath = path.join(exportsDir, 'data-storage-sample.xlsx');
  const reportPath = path.join(reportsDir, 'noon-api-audit-report.md');

  const summary = await readJsonSafe(summaryPath);
  const probeReport = await readJsonSafe(probePath);
  const sanitizedFiles = await loadSanitizedFiles(sanitizedDir);
  const notes = [];
  const generatedAt = summary?.generatedAtUtc || new Date().toISOString();

  function payloadFromSanitizedFile(relFile) {
    if (!relFile) return null;
    const base = path.basename(String(relFile));
    const direct = sanitizedFiles.get(base);
    if (direct !== null && direct !== undefined) return direct;
    return null;
  }

  function findCategoryLayer1Payload(page) {
    const candidates = [];
    for (const [name, payload] of sanitizedFiles.entries()) {
      if (/ssr-category-page/i.test(name) || /network-category/i.test(name)) {
        const pageMatch = name.match(/page(\d+)/i) || name.match(/-p(\d+)/i);
        const filePage = pageMatch ? Number(pageMatch[1]) : null;
        if (filePage === page) {
          const priority = /^network-category/i.test(name) ? 0 : 1;
          candidates.push({ name, payload, priority });
        }
      }
    }
    candidates.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
    for (const c of candidates) {
      const hits = extractProductHits(c.payload);
      if (hits.length) return { payload: c.payload, file: c.name, hits };
    }
    return null;
  }

  function detectSampleCurrency() {
    const currencyKeys = new Set(['priceCurrency', 'currencyCode', 'currency_code', 'currency']);
    const walk = (value, depth) => {
      if (depth > 8 || value === null || value === undefined || typeof value !== 'object') return '';
      if (Array.isArray(value)) {
        for (const item of value) {
          const got = walk(item, depth + 1);
          if (got) return got;
        }
        return '';
      }
      for (const [key, val] of Object.entries(value)) {
        if (currencyKeys.has(key) && typeof val === 'string' && /^[A-Z]{3}$/.test(val.trim())) {
          return val.trim();
        }
        if (val && typeof val === 'object') {
          const got = walk(val, depth + 1);
          if (got) return got;
        }
      }
      return '';
    };
    for (const payload of sanitizedFiles.values()) {
      const found = walk(payload, 0);
      if (found) return found;
    }
    return '';
  }

  const layer2Results = Array.isArray(summary?.layer2?.results) ? summary.layer2.results : [];
  const pagePayloads = new Map();
  const sourceInfoParts = [];
  for (const page of [1, 2]) {
    let found = null;
    let sourceLayer = null;
    const layer2Match = layer2Results.find((r) => {
      if (!r || r.surface !== 'category' || !r.ok || r.blocked || !r.sanitizedFile) return false;
      const labelPage = r.page ?? (typeof r.label === 'string' && /page.?(\d+)/i.test(r.label) ? Number(r.label.match(/page.?(\d+)/i)[1]) : null);
      return Number(labelPage) === page;
    });
    if (layer2Match) {
      const payload = payloadFromSanitizedFile(layer2Match.sanitizedFile);
      if (payload) {
        const hits = extractProductHits(payload);
        if (hits.length) {
          found = { payload, hits, file: layer2Match.sanitizedFile };
          sourceLayer = 'layer2';
        }
      }
    }
    if (!found) {
      const layer1Fallback = findCategoryLayer1Payload(page);
      if (layer1Fallback) {
        found = layer1Fallback;
        sourceLayer = 'layer1';
        if (layer2Match) {
          notes.push(`Layer 2 category page ${page} returned no product hits; fell back to Layer 1 (${layer1Fallback.file}).`);
        } else if (layer2Results.length) {
          notes.push(`Layer 2 category page ${page} unavailable/blocked; fell back to Layer 1 (${layer1Fallback.file}). Check Layer 2 vs Layer 1 ordering/ad placement differences.`);
        } else {
          notes.push(`No Layer 2 category page ${page} result found; used Layer 1 sample (${layer1Fallback.file}).`);
        }
      }
    }
    if (found) {
      pagePayloads.set(page, { ...found, sourceLayer });
      sourceInfoParts.push(`page ${page}: ${sourceLayer}${found.file ? ` (${found.file})` : ''}`);
    } else {
      notes.push(`No category sample found for page ${page}.`);
    }
  }

  const products = [];
  const defaultCurrency = detectSampleCurrency();
  for (const page of [1, 2]) {
    const info = pagePayloads.get(page);
    if (!info) continue;
    info.hits.forEach((hit, index) => {
      const row = normalizeProductRow(hit, {
        page,
        rankOnPage: index + 1,
        capturedAtUtc: generatedAt,
        sourceLayer: info.sourceLayer,
        defaultCurrency,
      });
      products.push(sanitizeJson(row));
    });
  }

  // Recursive schema scan over all sanitized sample files (or extracted product hits fallback).
  const schemaSamples = [];
  for (const payload of sanitizedFiles.values()) {
    schemaSamples.push(payload);
  }
  if (!schemaSamples.length && products.length) {
    schemaSamples.push(products);
  }
  const schemaRows = schemaSamples.length ? scanSchema(schemaSamples) : [];
  await fs.mkdir(samplesDir, { recursive: true });
  await fs.writeFile(
    schemaPath,
    JSON.stringify(
      {
        generatedAtUtc: generatedAt,
        sampleCount: schemaSamples.length,
        fieldCount: schemaRows.length,
        timeFieldCount: schemaRows.filter((r) => r.isTimeField).length,
        fields: schemaRows,
      },
      null,
      2,
    ),
    'utf8',
  );

  const matrixRows = sanitizeJson(buildUsabilityMatrixRows(summary, probeReport));

  await fs.mkdir(exportsDir, { recursive: true });
  const extraColumns = [];
  for (const row of products) {
    for (const key of Object.keys(row)) {
      if (!CORE_PRODUCT_COLUMNS.includes(key) && !extraColumns.includes(key)) extraColumns.push(key);
    }
  }
  const productColumns = [...CORE_PRODUCT_COLUMNS, ...extraColumns];
  const csvText = toUtf8BomCsv(products, productColumns);
  await fs.writeFile(csvPath, csvText, 'utf8');

  await writeSampleWorkbook(xlsxPath, {
    products,
    schemaRows: sanitizeSampleValueForWorksheet(schemaRows),
    usabilityMatrix: matrixRows,
  });

  const sourceInfo = sourceInfoParts.join('; ') || '无（Layer 1/2 样本均为空）';
  const reportText = buildDraftReport({
    summary,
    probeReport,
    products,
    schemaRows,
    matrixRows,
    sourceInfo,
    notes,
    generatedAt,
  });
  await fs.mkdir(reportsDir, { recursive: true });
  await fs.writeFile(reportPath, reportText, 'utf8');

  return {
    productsCount: products.length,
    schemaFieldCount: schemaRows.length,
    timeFieldCount: schemaRows.filter((r) => r.isTimeField).length,
    matrixRowCount: matrixRows.length,
    csvPath,
    xlsxPath,
    schemaPath,
    reportPath,
    sourceLayers: {
      page1: pagePayloads.get(1)?.sourceLayer || null,
      page2: pagePayloads.get(2)?.sourceLayer || null,
    },
    notes,
  };
}

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root-dir' && argv[i + 1]) options.rootDir = argv[++i];
    else if (arg === '--help' || arg === '-h') options.help = true;
  }
  return options;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node src/export-report.mjs [--root-dir <projectRoot>]');
    process.exit(0);
  }
  runExport(args)
    .then((result) => {
      console.log(
        `[export] Completed: products=${result.productsCount}, schemaFields=${result.schemaFieldCount}, ` +
          `timeFields=${result.timeFieldCount}, matrixRows=${result.matrixRowCount}\n` +
          `  CSV: ${result.csvPath}\n  XLSX: ${result.xlsxPath}\n  Schema: ${result.schemaPath}\n  Report: ${result.reportPath}`,
      );
    })
    .catch((err) => {
      console.error(`[export] Failed: ${err.message}`);
      process.exitCode = 1;
    });
}
