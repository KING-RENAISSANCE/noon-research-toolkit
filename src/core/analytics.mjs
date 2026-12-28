// Market analytics: ad-aware dedupe, quantiles, category market summary and new-winners ranking.
// Pure functions only: never console.log.

import { ERROR_CODES, NoonToolError } from './errors.mjs';

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.replace(/[^0-9.-]/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function isPlainObjectValue(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function formatPriceDisplay(amount, currency) {
  const n = toFiniteNumber(amount);
  if (n === null) return null;
  const cur =
    typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : '';
  return cur ? `${cur} ${n.toFixed(2)}` : n.toFixed(2);
}

export function normalizeBrandAliases(input) {
  if (input === undefined || input === null) return null;
  if (!isPlainObjectValue(input)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      'brandAliases must be a plain object mapping raw brand/code strings to canonical brand names.',
    );
  }
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(input)) {
    if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        'brandAliases keys and values must be non-empty strings.',
      );
    }
    const key = rawKey.trim();
    const val = rawVal.trim();
    if (!key || !val) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        'brandAliases keys and values must be non-empty strings.',
      );
    }
    out[key.toLowerCase()] = val;
  }
  return Object.keys(out).length ? out : null;
}

export function productKey(item) {
  if (!item || typeof item !== 'object') return '';
  const sku = item.sku || item.catalog_sku || item.offer_code;
  if (sku) return String(sku);
  return `${item.name || ''}|${item.price ?? ''}|${item.seller_name || ''}`;
}

export function effectivePrice(item) {
  if (!item || typeof item !== 'object') return null;
  for (const key of ['sale_price', 'price', 'best_price']) {
    const n = toFiniteNumber(item[key]);
    if (n !== null) return n;
  }
  return null;
}

function hasUpper(label) {
  return /[A-Z]/.test(label);
}

function hasLower(label) {
  return /[a-z]/.test(label);
}

export function canonicalizeBrandLabel(variantsMap) {
  let entries = [];
  if (variantsMap instanceof Map) {
    entries = Array.from(variantsMap.entries());
  } else if (Array.isArray(variantsMap)) {
    entries = variantsMap.map((entry) =>
      Array.isArray(entry) ? [entry[0], entry[1]] : [entry, 1],
    );
  } else if (variantsMap && typeof variantsMap === 'object') {
    entries = Object.entries(variantsMap);
  }
  const ranked = entries
    .map(([label, count]) => ({
      label: String(label),
      count: Number.isFinite(Number(count)) ? Number(count) : 0,
    }))
    .filter((entry) => entry.label !== '');
  if (!ranked.length) return null;
  ranked.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    const aMixed = hasUpper(a.label) && hasLower(a.label) ? 1 : 0;
    const bMixed = hasUpper(b.label) && hasLower(b.label) ? 1 : 0;
    if (bMixed !== aMixed) return bMixed - aMixed;
    const aUpper = hasUpper(a.label) ? 1 : 0;
    const bUpper = hasUpper(b.label) ? 1 : 0;
    if (bUpper !== aUpper) return bUpper - aUpper;
    if (a.label < b.label) return -1;
    if (a.label > b.label) return 1;
    return 0;
  });
  return ranked[0].label;
}

function facetValuesOf(brandFacetMap) {
  const values = [];
  if (brandFacetMap instanceof Map) {
    for (const value of brandFacetMap.values()) values.push(value);
  } else if (brandFacetMap && typeof brandFacetMap === 'object') {
    for (const value of Object.values(brandFacetMap)) values.push(value);
  }
  return values;
}

function facetLookup(brandFacetMap, lowerKey) {
  if (!lowerKey) return null;
  if (brandFacetMap instanceof Map) {
    if (brandFacetMap.has(lowerKey)) {
      const value = brandFacetMap.get(lowerKey);
      const text = typeof value === 'string' ? value.trim() : '';
      return text || null;
    }
    for (const [key, value] of brandFacetMap.entries()) {
      if (String(key ?? '').trim().toLowerCase() !== lowerKey) continue;
      const text = typeof value === 'string' ? value.trim() : '';
      if (text) return text;
    }
    return null;
  }
  if (brandFacetMap && typeof brandFacetMap === 'object') {
    if (Object.prototype.hasOwnProperty.call(brandFacetMap, lowerKey)) {
      const value = brandFacetMap[lowerKey];
      const text = typeof value === 'string' ? value.trim() : '';
      if (text) return text;
    }
    for (const [key, value] of Object.entries(brandFacetMap)) {
      if (String(key ?? '').trim().toLowerCase() !== lowerKey) continue;
      const text = typeof value === 'string' ? value.trim() : '';
      if (text) return text;
    }
  }
  return null;
}

export function applyCanonicalBrands(items, { brandFacetMap, brandAliases } = {}) {
  const list = Array.isArray(items) ? items : [];
  const aliases = normalizeBrandAliases(brandAliases);
  const variantsByKey = new Map();
  const facetDisplayByLower = new Map();
  const addVariant = (key, label) => {
    if (!key || !label) return;
    if (!variantsByKey.has(key)) variantsByKey.set(key, new Map());
    const variants = variantsByKey.get(key);
    variants.set(label, (variants.get(label) || 0) + 1);
  };
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawBrand = typeof item.brand === 'string' ? item.brand.trim() : '';
    if (!rawBrand) continue;
    addVariant(rawBrand.toLowerCase(), rawBrand);
  }
  for (const facetValue of facetValuesOf(brandFacetMap)) {
    const label = typeof facetValue === 'string' ? facetValue.trim() : '';
    if (!label) continue;
    const key = label.toLowerCase();
    addVariant(key, label);
    const existing = facetDisplayByLower.get(key);
    if (!existing) {
      facetDisplayByLower.set(key, label);
    } else {
      const existingMixed = hasUpper(existing) && hasLower(existing) ? 1 : 0;
      const candidateMixed = hasUpper(label) && hasLower(label) ? 1 : 0;
      const existingUpper = hasUpper(existing) ? 1 : 0;
      const candidateUpper = hasUpper(label) ? 1 : 0;
      if (
        candidateMixed > existingMixed ||
        (candidateMixed === existingMixed && candidateUpper > existingUpper)
      ) {
        facetDisplayByLower.set(key, label);
      }
    }
  }
  const canonicalByKey = new Map();
  for (const [key, variants] of variantsByKey.entries()) {
    canonicalByKey.set(key, canonicalizeBrandLabel(variants));
  }
  for (const [key, facetLabel] of facetDisplayByLower.entries()) {
    if (!hasUpper(facetLabel)) continue;
    const current = canonicalByKey.get(key);
    if (!current || !hasUpper(current)) {
      canonicalByKey.set(key, facetLabel);
    }
  }
  const codeToBrand = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawBrand = typeof item.brand === 'string' ? item.brand.trim() : '';
    const brandCode =
      item.brand_code === null || item.brand_code === undefined
        ? ''
        : String(item.brand_code).trim();
    if (!rawBrand || !brandCode) continue;
    const codeKey = brandCode.toLowerCase();
    if (!codeToBrand.has(codeKey)) {
      codeToBrand.set(
        codeKey,
        canonicalByKey.get(rawBrand.toLowerCase()) ?? rawBrand,
      );
    }
  }
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawBrand =
      typeof item.brand === 'string'
        ? item.brand.trim()
        : item.brand === null || item.brand === undefined
          ? ''
          : String(item.brand).trim();
    const brandCode =
      item.brand_code === null || item.brand_code === undefined
        ? ''
        : String(item.brand_code).trim();
    const codeKey = brandCode.toLowerCase();
    if (aliases) {
      const brandAliasKey = rawBrand.toLowerCase();
      const aliasTarget =
        (brandAliasKey &&
          Object.prototype.hasOwnProperty.call(aliases, brandAliasKey) &&
          aliases[brandAliasKey]) ||
        (codeKey &&
          Object.prototype.hasOwnProperty.call(aliases, codeKey) &&
          aliases[codeKey]) ||
        null;
      if (aliasTarget) {
        item.brand_canonical = aliasTarget;
        item.brand_source = 'brand_alias';
        continue;
      }
    }
    if (rawBrand) {
      item.brand_canonical = canonicalByKey.get(rawBrand.toLowerCase()) ?? rawBrand;
      item.brand_source = 'brand';
      continue;
    }
    if (codeKey && codeKey === 'generic') {
      item.brand_canonical = null;
      item.brand_source = 'generic';
      continue;
    }
    if (codeKey) {
      const facetName = facetLookup(brandFacetMap, codeKey);
      if (facetName) {
        item.brand_canonical = canonicalByKey.get(facetName.toLowerCase()) ?? facetName;
        item.brand_source = 'brand_facet';
        continue;
      }
      const mapped = codeToBrand.get(codeKey);
      if (mapped) {
        item.brand_canonical = mapped;
      } else {
        item.brand_canonical = canonicalByKey.get(codeKey) ?? brandCode;
      }
      item.brand_source = 'brand_code';
      continue;
    }
    item.brand_canonical = null;
    item.brand_source = 'unknown';
  }
  return list;
}

function extractMeasurements(text) {
  const source = typeof text === 'string' ? text : '';
  const result = {
    data_size: [],
    volume: [],
    power_w: [],
    battery_mah: [],
    energy_wh: [],
  };
  if (!source) return result;
  const defs = [
    {
      dim: 'data_size',
      pattern: /(\d+(?:\.\d+)?)\s*(TB|GB|MB|KB)(?!\s*(?:\/s|ps|bps|hz|rpm))\b/gi,
      factor: (unit) => {
        switch (unit) {
          case 'KB':
            return 0.001;
          case 'MB':
            return 1;
          case 'GB':
            return 1000;
          case 'TB':
            return 1000000;
          default:
            return null;
        }
      },
    },
    {
      dim: 'volume',
      pattern: /(\d+(?:\.\d+)?)\s*(ML|L)(?!\s*(?:\/s|ps|bps|hz|rpm))\b/gi,
      factor: (unit) => (unit === 'L' ? 1000 : unit === 'ML' ? 1 : null),
    },
    {
      dim: 'power_w',
      pattern: /(\d+(?:\.\d+)?)\s*(KW|W)(?!\s*(?:h|\/s|ps|bps|hz|rpm))\b/gi,
      factor: (unit) => (unit === 'KW' ? 1000 : unit === 'W' ? 1 : null),
    },
    {
      dim: 'battery_mah',
      pattern: /(\d+(?:\.\d+)?)\s*(MAH)\b/gi,
      factor: () => 1,
    },
    {
      dim: 'energy_wh',
      pattern: /(\d+(?:\.\d+)?)\s*(WH)\b/gi,
      factor: () => 1,
    },
  ];
  for (const def of defs) {
    const re = new RegExp(def.pattern.source, def.pattern.flags);
    let match;
    while ((match = re.exec(source)) !== null) {
      const val = Number(match[1]);
      const factor = def.factor(String(match[2] || '').toUpperCase());
      if (!Number.isFinite(val) || factor === null) continue;
      result[def.dim].push({
        dim: def.dim,
        val: val * factor,
        raw: match[0].trim(),
      });
    }
  }
  return result;
}

export function detectDataQualityWarnings(record) {
  const warnings = [];
  const safe = record && typeof record === 'object' ? record : {};
  const brandCodeRaw = String(safe.brand_code ?? '').trim();
  const brandRaw = String(safe.brand ?? '').trim();
  if (
    safe.brand_source === 'generic' ||
    brandCodeRaw.toLowerCase() === 'generic' ||
    brandRaw.toLowerCase() === 'generic'
  ) {
    warnings.push({
      code: 'generic_brand_verify_image',
      severity: 'info',
      field: 'brand',
      message:
        'Listed as Generic brand; inspect product image/specs/description to verify whether a small brand is hidden under Generic.',
      details: {
        brand: safe.brand ?? null,
        brand_code: safe.brand_code ?? null,
        brand_source: safe.brand_source ?? null,
      },
    });
  }

  let specs = {};
  if (isPlainObjectValue(safe.specifications)) {
    specs = safe.specifications;
  } else if (isPlainObjectValue(safe.plp_specifications)) {
    specs = safe.plp_specifications;
  } else if (typeof safe.specifications_json === 'string') {
    try {
      const parsed = JSON.parse(safe.specifications_json);
      if (isPlainObjectValue(parsed)) specs = parsed;
    } catch {
      specs = {};
    }
  }

  const titleMeasurements = extractMeasurements(String(safe.name || safe.title || ''));
  const skipSpecKeyRe =
    /speed|rate|read|write|transfer|cache|buffer|bandwidth|weight|dimension|height|width|length|depth|warranty|frequency|voltage|current|amp/i;
  for (const [specKey, rawSpecVal] of Object.entries(specs)) {
    if (rawSpecVal === null || rawSpecVal === undefined) continue;
    if (typeof rawSpecVal !== 'string' && typeof rawSpecVal !== 'number') continue;
    const specValText = String(rawSpecVal);
    if (!specValText.trim()) continue;
    if (skipSpecKeyRe.test(specKey)) continue;
    const eligible = new Set();
    if (
      /storage|capacity|memory|size|disk|ssd|hdd|rom/i.test(specKey) &&
      !/\bram\b/i.test(specKey)
    ) {
      eligible.add('data_size');
    }
    if (/capacity|volume|size/i.test(specKey)) eligible.add('volume');
    if (/power|watt|output/i.test(specKey)) eligible.add('power_w');
    if (/battery|capacity|energy/i.test(specKey)) {
      eligible.add('battery_mah');
      eligible.add('energy_wh');
    }
    if (!eligible.size) continue;
    const specMeasurements = extractMeasurements(specValText);
    for (const dim of eligible) {
      const titleList = titleMeasurements[dim] || [];
      if (!titleList.length) continue;
      const specList = specMeasurements[dim] || [];
      for (const sm of specList) {
        if (!(sm.val > 0)) continue;
        const hasCloseMatch = titleList.some((tm) => {
          if (!(tm.val > 0)) return false;
          const r = Math.max(tm.val, sm.val) / Math.min(tm.val, sm.val);
          return r <= 1.01;
        });
        if (hasCloseMatch) continue;
        let closest = null;
        let closestRatio = Infinity;
        for (const tm of titleList) {
          if (!(tm.val > 0)) continue;
          const r = Math.max(tm.val, sm.val) / Math.min(tm.val, sm.val);
          if (r < closestRatio) {
            closestRatio = r;
            closest = tm;
          }
        }
        if (!closest) continue;
        const ratio = closestRatio;
        if (ratio <= 1.01) continue;
        const ratioRounded = Math.round(ratio * 1000) / 1000;
        if (sm.dim === 'data_size' && ratio > 1.01 && ratio <= 1.05) {
          warnings.push({
            code: 'spec_unit_conversion_diff',
            severity: 'info',
            field: specKey,
            message: `Title (${closest.raw}) and spec "${specKey}" (${sm.raw}) differ by decimal/binary unit convention (ratio ${ratioRounded}x).`,
            details: {
              dimension: sm.dim,
              titleRaw: closest.raw,
              specKey,
              specRaw: sm.raw,
              ratio: ratioRounded,
            },
          });
        } else if (ratio >= 2) {
          warnings.push({
            code: 'spec_capacity_mismatch',
            severity: 'warn',
            field: specKey,
            message: `Title (${closest.raw}) conflicts with spec "${specKey}" (${sm.raw}) by ${ratioRounded}x; verify listing accuracy.`,
            details: {
              dimension: sm.dim,
              titleRaw: closest.raw,
              specKey,
              specRaw: sm.raw,
              ratio: ratioRounded,
            },
          });
        }
      }
    }
  }
  return warnings;
}

export function annotateSharedReviewPools(items, { minRatingCount = 5 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const distinctByKey = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const key = productKey(item);
    if (!key) continue;
    const existing = distinctByKey.get(key);
    if (!existing) {
      distinctByKey.set(key, item);
    } else if (existing.is_sponsored && !item.is_sponsored) {
      distinctByKey.set(key, item);
    }
  }
  const threshold = Number.isFinite(Number(minRatingCount)) ? Number(minRatingCount) : 5;
  const poolBySku = new Map();
  const poolGroups = new Map();
  for (const [key, item] of distinctByKey.entries()) {
    const ratingCountValue = toFiniteNumber(item.rating_count);
    const ratingValue = toFiniteNumber(item.rating_value);
    if (ratingCountValue === null || ratingCountValue < threshold || ratingValue === null) {
      poolBySku.set(key, null);
      continue;
    }
    const brandRaw = item.brand_canonical || item.brand_code || item.brand || '(unknown)';
    const brandKey = String(brandRaw).trim().toLowerCase() || '(unknown)';
    const ratingCount = Math.trunc(ratingCountValue);
    const poolKey = `${brandKey}|${ratingValue.toFixed(2)}|${ratingCount}`;
    poolBySku.set(key, poolKey);
    if (!poolGroups.has(poolKey)) {
      poolGroups.set(poolKey, {
        poolKey,
        brand: brandKey,
        brandKey,
        ratingValue,
        ratingCount,
        skus: [],
      });
    }
    poolGroups.get(poolKey).skus.push(String(item.sku || key));
  }
  const sharedPoolKeys = new Set();
  for (const [poolKey, group] of poolGroups.entries()) {
    if (group.skus.length >= 2) sharedPoolKeys.add(poolKey);
  }
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const key = productKey(item);
    const poolKey = poolBySku.get(key) ?? null;
    const group = poolKey ? poolGroups.get(poolKey) : null;
    if (poolKey && group && group.skus.length >= 2) {
      item.suspected_shared_review_pool = true;
      item.review_pool_key = poolKey;
      item.review_pool_sku_count = group.skus.length;
    } else {
      item.suspected_shared_review_pool = false;
      item.review_pool_key = null;
      const ratingCountValue = toFiniteNumber(item.rating_count);
      item.review_pool_sku_count = ratingCountValue !== null ? 1 : null;
    }
  }
  let rawRatingCountSum = 0;
  let dedupedSeriesRatingCount = 0;
  const countedPools = new Set();
  for (const [key, item] of distinctByKey.entries()) {
    const ratingCountValue = toFiniteNumber(item.rating_count);
    const ratingCount = ratingCountValue !== null ? ratingCountValue : 0;
    rawRatingCountSum += ratingCount;
    const poolKey = poolBySku.get(key);
    if (poolKey && sharedPoolKeys.has(poolKey)) {
      if (!countedPools.has(poolKey)) {
        countedPools.add(poolKey);
        dedupedSeriesRatingCount += ratingCount;
      }
    } else {
      dedupedSeriesRatingCount += ratingCount;
    }
  }
  let sharedReviewPoolSkuCount = 0;
  const groups = [];
  for (const poolKey of sharedPoolKeys) {
    const group = poolGroups.get(poolKey);
    if (!group) continue;
    const skuCount = group.skus.length;
    sharedReviewPoolSkuCount += skuCount;
    groups.push({
      poolKey,
      brand: group.brand,
      ratingValue: group.ratingValue,
      ratingCount: group.ratingCount,
      skuCount,
      skus: [...group.skus],
    });
  }
  groups.sort(
    (a, b) =>
      b.ratingCount * b.skuCount - a.ratingCount * a.skuCount ||
      String(a.poolKey).localeCompare(String(b.poolKey)),
  );
  return {
    rawRatingCountSum,
    dedupedSeriesRatingCount,
    sharedReviewPoolGroupCount: sharedPoolKeys.size,
    sharedReviewPoolSkuCount,
    groups: groups.slice(0, 20),
  };
}

function comparePoolRepresentative(a, b) {
  const aSponsored = Boolean(a?.is_sponsored);
  const bSponsored = Boolean(b?.is_sponsored);
  if (aSponsored !== bSponsored) return aSponsored ? 1 : -1;

  const aBsr = toFiniteNumber(a?.bsr_numeric);
  const bBsr = toFiniteNumber(b?.bsr_numeric);
  const aHasBsr = aBsr !== null;
  const bHasBsr = bBsr !== null;
  if (aHasBsr !== bHasBsr) return aHasBsr ? -1 : 1;
  if (aHasBsr && bHasBsr && aBsr !== bBsr) return aBsr - bBsr;

  const aPrice = effectivePrice(a);
  const bPrice = effectivePrice(b);
  const aHasPrice = aPrice !== null;
  const bHasPrice = bPrice !== null;
  if (aHasPrice !== bHasPrice) return aHasPrice ? -1 : 1;
  if (aHasPrice && bHasPrice && aPrice !== bPrice) return aPrice - bPrice;

  const aPage = toFiniteNumber(a?.page);
  const bPage = toFiniteNumber(b?.page);
  const aPageVal = aPage === null ? Infinity : aPage;
  const bPageVal = bPage === null ? Infinity : bPage;
  if (aPageVal !== bPageVal) return aPageVal - bPageVal;
  const aRank = toFiniteNumber(a?.rank_on_page);
  const bRank = toFiniteNumber(b?.rank_on_page);
  const aRankVal = aRank === null ? Infinity : aRank;
  const bRankVal = bRank === null ? Infinity : bRank;
  if (aRankVal !== bRankVal) return aRankVal - bRankVal;
  const aSku = String(a?.sku ?? productKey(a) ?? '');
  const bSku = String(b?.sku ?? productKey(b) ?? '');
  return aSku.localeCompare(bSku);
}

function skuOfPoolItem(item) {
  if (!item || typeof item !== 'object') return '';
  const raw = item.sku ?? item.catalog_sku ?? productKey(item);
  return raw === null || raw === undefined ? '' : String(raw).trim();
}

export function collapseSharedReviewPools(items, { minRatingCount = 5 } = {}) {
  const list = Array.isArray(items) ? items : [];
  annotateSharedReviewPools(list, { minRatingCount });
  const groupsByPoolKey = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.suspected_shared_review_pool !== true || !item.review_pool_key) continue;
    const poolKey = String(item.review_pool_key);
    if (!groupsByPoolKey.has(poolKey)) groupsByPoolKey.set(poolKey, []);
    groupsByPoolKey.get(poolKey).push(item);
  }
  const collapsedPools = new Map();
  let collapsedPoolCount = 0;
  for (const [poolKey, members] of groupsByPoolKey.entries()) {
    const skus = new Set();
    for (const member of members) {
      const sku = skuOfPoolItem(member);
      if (sku) skus.add(sku);
    }
    if (members.length < 2 || skus.size < 2) continue;
    collapsedPoolCount += 1;
    const rep = [...members].sort(comparePoolRepresentative)[0];
    let minPrice = null;
    let maxPrice = null;
    for (const member of members) {
      const price = effectivePrice(member);
      if (price === null) continue;
      minPrice = minPrice === null ? price : Math.min(minPrice, price);
      maxPrice = maxPrice === null ? price : Math.max(maxPrice, price);
    }
    const reviewPoolSkus = Array.from(skus).sort();
    collapsedPools.set(poolKey, {
      representative: {
        ...rep,
        review_pool_skus: reviewPoolSkus,
        review_pool_sku_count: reviewPoolSkus.length,
        review_pool_min_price: minPrice,
        review_pool_max_price: maxPrice,
      },
    });
  }
  const emittedPoolKeys = new Set();
  const collapsedItems = [];
  for (const item of list) {
    const poolKey =
      item &&
      typeof item === 'object' &&
      item.suspected_shared_review_pool === true &&
      item.review_pool_key
        ? String(item.review_pool_key)
        : null;
    if (poolKey && collapsedPools.has(poolKey)) {
      if (emittedPoolKeys.has(poolKey)) continue;
      emittedPoolKeys.add(poolKey);
      collapsedItems.push(collapsedPools.get(poolKey).representative);
      continue;
    }
    collapsedItems.push(item);
  }
  return {
    items: collapsedItems,
    beforeCount: list.length,
    afterCount: collapsedItems.length,
    collapsedPoolCount,
    droppedVariantCount: list.length - collapsedItems.length,
  };
}

function buildOfferCodeIndex(items) {
  const offerCodesBySku = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const skuKey = productKey(item);
    if (!skuKey) continue;
    const rawCode = item.offer_code;
    if (rawCode === null || rawCode === undefined) continue;
    const code = String(rawCode).trim();
    if (!code) continue;
    if (!offerCodesBySku.has(skuKey)) offerCodesBySku.set(skuKey, new Set());
    offerCodesBySku.get(skuKey).add(code);
  }
  let multiOfferSkuCount = 0;
  for (const codes of offerCodesBySku.values()) {
    if (codes.size >= 2) multiOfferSkuCount += 1;
  }
  return { offerCodesBySku, multiOfferSkuCount };
}

function annotateOfferCoverageForItem(item, offerCodesBySku) {
  if (!item || typeof item !== 'object') return;
  const skuKey = productKey(item);
  const codes = skuKey ? offerCodesBySku.get(skuKey) : null;
  item.offer_count_in_listing = Math.max(1, codes?.size || 1);
  item.seen_offer_codes = codes?.size
    ? Array.from(codes).join(',')
    : item.offer_code || null;
}

export function annotateOfferCoverage(items, { excludeAds = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  const working = excludeAds ? list.filter((item) => !item?.is_sponsored) : list;
  const { offerCodesBySku, multiOfferSkuCount } = buildOfferCodeIndex(working);
  for (const item of working) {
    annotateOfferCoverageForItem(item, offerCodesBySku);
  }
  return { multiOfferSkuCount };
}

export function dedupeProducts(items, { excludeAds = false, keepOffers = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  const rawCount = list.length;
  const adCount = list.filter((item) => Boolean(item?.is_sponsored)).length;
  const working = excludeAds ? list.filter((item) => !item?.is_sponsored) : list;
  const { offerCodesBySku, multiOfferSkuCount } = buildOfferCodeIndex(working);
  const out = [];
  const indexByKey = new Map();
  let duplicateCount = 0;
  for (const item of working) {
    const skuKey = productKey(item);
    if (!skuKey) {
      annotateOfferCoverageForItem(item, offerCodesBySku);
      out.push(item);
      continue;
    }
    const dedupeKey = keepOffers ? `${skuKey}::${item?.offer_code || ''}` : skuKey;
    if (!indexByKey.has(dedupeKey)) {
      indexByKey.set(dedupeKey, out.length);
      annotateOfferCoverageForItem(item, offerCodesBySku);
      out.push(item);
    } else {
      duplicateCount += 1;
      const idx = indexByKey.get(dedupeKey);
      const existing = out[idx];
      // When ads are kept, prefer the organic listing for duplicate SKUs.
      if (existing && existing.is_sponsored && item && !item.is_sponsored) {
        annotateOfferCoverageForItem(item, offerCodesBySku);
        out[idx] = item;
      }
    }
  }
  for (const item of out) {
    annotateOfferCoverageForItem(item, offerCodesBySku);
  }
  return {
    items: out,
    rawCount,
    adCount,
    duplicateCount,
    uniqueSkuCount: out.length,
    multiOfferSkuCount,
  };
}

export const RANK_BY_OPTIONS = Object.freeze([
  'rating_count',
  'rating_value',
  'bsr',
  'effective_price_asc',
  'effective_price_desc',
  'discount_pct',
]);

function rankMetricValue(item, rankBy) {
  if (!item || typeof item !== 'object') return null;
  switch (rankBy) {
    case 'rating_count':
      return toFiniteNumber(item.rating_count);
    case 'rating_value':
      return toFiniteNumber(item.rating_value);
    case 'bsr':
      return toFiniteNumber(item.bsr_numeric);
    case 'effective_price_asc':
    case 'effective_price_desc':
      return effectivePrice(item);
    case 'discount_pct':
      return toFiniteNumber(item.discount_pct);
    default:
      return null;
  }
}

function compareNullableNumber(a, b, direction) {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  return direction === 'desc' ? b - a : a - b;
}

export function rankAndLimitProducts(items, { rankBy, top } = {}) {
  const list = Array.isArray(items) ? items : [];
  const hasRankBy = rankBy !== undefined && rankBy !== null;
  if (hasRankBy && !RANK_BY_OPTIONS.includes(rankBy)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid rankBy "${rankBy}". Use one of: ${RANK_BY_OPTIONS.join(', ')}.`,
      `Pass --rank-by with one of: ${RANK_BY_OPTIONS.join(', ')}.`,
    );
  }
  let topNum = null;
  if (top !== undefined && top !== null) {
    topNum = Number(top);
    if (!Number.isInteger(topNum) || topNum < 1) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        `Invalid top value "${top}". Must be a positive integer.`,
        'Pass --top <positive integer>.',
      );
    }
  }
  const out = [...list];
  if (hasRankBy) {
    const direction = rankBy === 'bsr' || rankBy === 'effective_price_asc' ? 'asc' : 'desc';
    out.sort((a, b) => {
      const primary = compareNullableNumber(
        rankMetricValue(a, rankBy),
        rankMetricValue(b, rankBy),
        direction,
      );
      if (primary !== 0) return primary;
      const ratingCount = compareNullableNumber(
        toFiniteNumber(a?.rating_count),
        toFiniteNumber(b?.rating_count),
        'desc',
      );
      if (ratingCount !== 0) return ratingCount;
      const bsr = compareNullableNumber(
        toFiniteNumber(a?.bsr_numeric),
        toFiniteNumber(b?.bsr_numeric),
        'asc',
      );
      if (bsr !== 0) return bsr;
      return String(a?.sku ?? '').localeCompare(String(b?.sku ?? ''));
    });
  }
  return {
    items: topNum !== null ? out.slice(0, topNum) : out,
    preTopCount: list.length,
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * p;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  if (lower === upper) return sorted[lower];
  const weight = pos - lower;
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

export function computeQuantiles(numbers) {
  const values = (Array.isArray(numbers) ? numbers : [])
    .map(toFiniteNumber)
    .filter((n) => n !== null && Number.isFinite(n))
    .sort((a, b) => a - b);
  if (!values.length) {
    return { count: 0, min: null, p25: null, median: null, p75: null, max: null, mean: null };
  }
  const sum = values.reduce((acc, n) => acc + n, 0);
  return {
    count: values.length,
    min: values[0],
    p25: percentile(values, 0.25),
    median: percentile(values, 0.5),
    p75: percentile(values, 0.75),
    max: values[values.length - 1],
    mean: sum / values.length,
  };
}

function rankShare(counts, total, keyName) {
  const rows = Array.from(counts.entries())
    .map(([name, count]) => ({
      [keyName]: name,
      count,
      sharePct: total > 0 ? Math.round((count / total) * 10000) / 100 : 0,
    }))
    .sort((a, b) => b.count - a.count || String(a[keyName]).localeCompare(String(b[keyName])));
  return rows;
}

export function computeMarketSummary(catalogResult) {
  const result = catalogResult && typeof catalogResult === 'object' ? catalogResult : {};
  const rawItems = Array.isArray(result.items) ? result.items : [];
  const dedupeStats = dedupeProducts(rawItems, {
    excludeAds: true,
  });
  const organic = dedupeStats.items;
  const duplicateCount =
    result.dedupe || result.excludeAds
      ? (result.duplicateCount ?? dedupeStats.duplicateCount)
      : dedupeStats.duplicateCount;
  const uniqueCount = organic.length;
  const hasFetchMeta = result.rawRowCount !== undefined;
  const fetchedRawRowCount = hasFetchMeta
    ? (result.rawRowCount ?? dedupeStats.rawCount)
    : dedupeStats.rawCount;
  const fetchedAdCount = hasFetchMeta
    ? (result.adCount ?? dedupeStats.adCount)
    : dedupeStats.adCount;
  const adSlotsPresent = fetchedAdCount > 0;
  const organicRawCount = fetchedRawRowCount - fetchedAdCount;
  const adSharePct =
    fetchedRawRowCount > 0 ? Math.round((fetchedAdCount / fetchedRawRowCount) * 10000) / 100 : 0;
  const sharedPoolStats = annotateSharedReviewPools(organic);

  const brandCounts = new Map();
  const brandVariantsByKey = new Map();
  for (const item of organic) {
    const rawBrand =
      item?.brand === null || item?.brand === undefined ? '' : String(item.brand).trim();
    if (!rawBrand) continue;
    const key = rawBrand.toLowerCase();
    if (!brandVariantsByKey.has(key)) brandVariantsByKey.set(key, new Map());
    const variants = brandVariantsByKey.get(key);
    variants.set(rawBrand, (variants.get(rawBrand) || 0) + 1);
  }
  const canonicalBrandByKey = new Map();
  for (const [key, variants] of brandVariantsByKey.entries()) {
    canonicalBrandByKey.set(key, canonicalizeBrandLabel(variants));
  }
  const sellerCounts = new Map();
  const fulfillmentCounts = new Map();
  const ratingBuckets = { '4.5-5': 0, '4.0-4.49': 0, '3.5-3.99': 0, 'below-3.5': 0, unrated: 0 };
  const prices = [];
  let unknownBrandCount = 0;
  let genericBrandCount = 0;
  const brandSourceBreakdown = {
    brand: 0,
    brand_facet: 0,
    brand_code: 0,
    generic: 0,
    unknown: 0,
  };
  let withBsr = 0;
  let withRating = 0;
  let ratingValueSum = 0;
  let ratingCountSum = 0;
  let lowStockCount = 0;
  let sellingFastCount = 0;
  let discountedCount = 0;
  let dealTagCount = 0;
  let discountSum = 0;
  let maxDiscount = null;
  let expressCount = 0;
  const topBsr = [];

  for (const item of organic) {
    const rawBrand =
      item?.brand === null || item?.brand === undefined ? '' : String(item.brand).trim();
    const canonicalBrand =
      typeof item?.brand_canonical === 'string' ? item.brand_canonical.trim() : '';
    const brandCodeLower = String(item?.brand_code || '').trim().toLowerCase();
    let brand;
    if (canonicalBrand) {
      brand = canonicalBrand;
    } else if (rawBrand) {
      brand = canonicalBrandByKey.get(rawBrand.toLowerCase()) || rawBrand;
    } else if (item?.brand_source === 'generic' || brandCodeLower === 'generic') {
      brand = '(generic)';
      genericBrandCount += 1;
    } else {
      brand = '(unknown)';
      unknownBrandCount += 1;
    }
    brandCounts.set(brand, (brandCounts.get(brand) || 0) + 1);
    const brandSourceKey = item?.brand_source || (rawBrand ? 'brand' : 'unknown');
    brandSourceBreakdown[brandSourceKey] = (brandSourceBreakdown[brandSourceKey] || 0) + 1;
    const seller = item.seller_name || '(unknown)';
    sellerCounts.set(seller, (sellerCounts.get(seller) || 0) + 1);
    const fulfillment = item.fulfillment_type || (item.is_express ? 'express' : 'unknown');
    fulfillmentCounts.set(fulfillment, (fulfillmentCounts.get(fulfillment) || 0) + 1);
    if (item.is_express) expressCount += 1;

    const price = effectivePrice(item);
    if (price !== null) prices.push(price);

    if (item.bsr_numeric !== null && item.bsr_numeric !== undefined && Number.isFinite(Number(item.bsr_numeric))) {
      withBsr += 1;
      topBsr.push({
        sku: item.sku,
        name: item.name,
        brand: item.brand,
        bsr_numeric: Number(item.bsr_numeric),
        best_seller_rank: item.best_seller_rank,
        bsr_category: item.bsr_category,
        rating_count: item.rating_count,
      });
    }

    const ratingValue = toFiniteNumber(item.rating_value);
    const ratingCount = toFiniteNumber(item.rating_count);
    if (ratingValue !== null) {
      withRating += 1;
      ratingValueSum += ratingValue;
      if (ratingValue >= 4.5) ratingBuckets['4.5-5'] += 1;
      else if (ratingValue >= 4.0) ratingBuckets['4.0-4.49'] += 1;
      else if (ratingValue >= 3.5) ratingBuckets['3.5-3.99'] += 1;
      else ratingBuckets['below-3.5'] += 1;
    } else {
      ratingBuckets.unrated += 1;
    }
    if (ratingCount !== null) ratingCountSum += ratingCount;

    const stock = toFiniteNumber(item.stock);
    if (stock !== null && stock <= 5) lowStockCount += 1;
    if (item.is_selling_fast === true) sellingFastCount += 1;

    const discount = toFiniteNumber(item.discount_pct);
    if (discount !== null && discount > 0) {
      discountedCount += 1;
      discountSum += discount;
      maxDiscount = maxDiscount === null ? discount : Math.max(maxDiscount, discount);
    }
    if (item.deal_tag) dealTagCount += 1;
  }

  const pct = (count) => (uniqueCount > 0 ? Math.round((count / uniqueCount) * 10000) / 100 : 0);
  const brandRows = rankShare(brandCounts, uniqueCount, 'brand');
  const sellerRows = rankShare(sellerCounts, uniqueCount, 'seller_name');
  topBsr.sort((a, b) => a.bsr_numeric - b.bsr_numeric);
  const priceQuantiles = computeQuantiles(prices);
  let priceOutliers;
  if (
    prices.length >= 5 &&
    priceQuantiles.median !== null &&
    priceQuantiles.median > 0
  ) {
    const median = priceQuantiles.median;
    const lowCut = median * 0.25;
    const highCut = median * 4;
    const lowThreshold = Math.round(lowCut * 100) / 100;
    const highThreshold = Math.round(highCut * 100) / 100;
    const outliers = [];
    for (const item of organic) {
      const price = effectivePrice(item);
      if (price === null) continue;
      if (price < lowCut || price > highCut) {
        const ratio = price / median;
        outliers.push({
          _extremity: Math.max(ratio, 1 / ratio),
          sku: item.sku ?? null,
          name: item.name ?? null,
          brand: item.brand_canonical || item.brand || null,
          effective_price: price,
          price_display: formatPriceDisplay(price, item.currency || result.currency),
          ratioToMedian: Math.round(ratio * 100) / 100,
          direction: price < lowCut ? 'low' : 'high',
        });
      }
    }
    outliers.sort(
      (a, b) =>
        b._extremity - a._extremity ||
        String(a.sku ?? '').localeCompare(String(b.sku ?? '')),
    );
    const items = outliers.slice(0, 20).map(({ _extremity, ...rest }) => rest);
    priceOutliers = {
      median,
      lowThreshold,
      highThreshold,
      count: outliers.length,
      items,
    };
  } else {
    priceOutliers = {
      median: priceQuantiles.median,
      lowThreshold: null,
      highThreshold: null,
      count: 0,
      items: [],
    };
  }

  return {
    site: result.site || null,
    currency: result.currency || null,
    targetKey: result.targetKey || null,
    sourceType: result.sourceType || null,
    query: result.query ?? null,
    nbHits: result.nbHits ?? null,
    nbPages: result.nbPages ?? null,
    pagesFetched: result.pagesFetched ?? null,
    rawRowCount: fetchedRawRowCount,
    adCount: fetchedAdCount,
    adSlotsPresent,
    organicRawCount,
    adSharePct,
    pagesCapped: result.pagesCapped ?? null,
    coveragePct: result.coveragePct ?? null,
    coverageNote: result.coverageNote ?? null,
    sweepSorts: result.sweepSorts ?? false,
    sortsFetched: result.sortsFetched ?? null,
    filteredOutCount: result.filteredOutCount ?? 0,
    titleMatchSharePct: result.titleMatchSharePct ?? null,
    filters: result.filters ?? null,
    priceField: 'effective_price (sale_price ?? price ?? best_price)',
    brandNormalization: 'case-folded',
    duplicateCount,
    organicUniqueSkuCount: uniqueCount,
    brandShareTop10: brandRows.slice(0, 10),
    brandCount: brandRows.length,
    unknownBrandCount,
    unknownBrandSharePct: pct(unknownBrandCount),
    genericBrandCount,
    genericBrandSharePct: pct(genericBrandCount),
    brandSourceBreakdown,
    sellerShareTop10: sellerRows.slice(0, 10),
    sellerCount: sellerRows.length,
    priceQuantiles,
    priceOutliers,
    fulfillmentBreakdown: {
      byType: Object.fromEntries(Array.from(fulfillmentCounts.entries()).sort((a, b) => b[1] - a[1])),
      expressCount,
      expressSharePct: pct(expressCount),
    },
    bsrCoverage: {
      withBsr,
      coveragePct: pct(withBsr),
      topRanked: topBsr.slice(0, 10),
    },
    ratingStats: {
      withRating,
      coveragePct: pct(withRating),
      avgRating: withRating > 0 ? Math.round((ratingValueSum / withRating) * 100) / 100 : null,
      totalRatingCount: ratingCountSum,
      dedupedSeriesRatingCount: sharedPoolStats.dedupedSeriesRatingCount,
      sharedReviewPoolGroupCount: sharedPoolStats.sharedReviewPoolGroupCount,
      sharedReviewPoolSkuCount: sharedPoolStats.sharedReviewPoolSkuCount,
      sharedReviewPoolGroups: sharedPoolStats.groups.slice(0, 10),
      sharedReviewPoolWarning:
        sharedPoolStats.sharedReviewPoolGroupCount > 0
          ? `Detected ${sharedPoolStats.sharedReviewPoolGroupCount} shared review pool(s) covering ${sharedPoolStats.sharedReviewPoolSkuCount} SKUs; use dedupedSeriesRatingCount instead of summing rating_count across variant SKUs.`
          : null,
      buckets: ratingBuckets,
    },
    lowStock: {
      threshold: 5,
      count: lowStockCount,
      sharePct: pct(lowStockCount),
    },
    sellingFast: {
      count: sellingFastCount,
      sharePct: pct(sellingFastCount),
    },
    sharedReviewPoolGroupCount: sharedPoolStats.sharedReviewPoolGroupCount,
    sharedReviewPoolSkuCount: sharedPoolStats.sharedReviewPoolSkuCount,
    discountStats: {
      discountedCount,
      discountSharePct: pct(discountedCount),
      avgDiscountPct: discountedCount > 0 ? Math.round((discountSum / discountedCount) * 100) / 100 : null,
      maxDiscountPct: maxDiscount,
      dealTagCount,
      dealTagSharePct: pct(dealTagCount),
    },
  };
}

export function findNewWinners(catalogResult, { minRating = 0, limit = 25 } = {}) {
  const result = catalogResult && typeof catalogResult === 'object' ? catalogResult : {};
  const rawItems = Array.isArray(result.items) ? result.items : [];
  const { items: organic } = dedupeProducts(rawItems, { excludeAds: true });
  const minRatingValue = Number(minRating) || 0;
  const candidates = organic.filter((item) => {
    const rating = toFiniteNumber(item.rating_value);
    if (minRatingValue > 0 && (rating === null || rating < minRatingValue)) return false;
    return true;
  });
  const hasBsr = (item) =>
    item.bsr_numeric !== null && item.bsr_numeric !== undefined && Number.isFinite(Number(item.bsr_numeric));
  const sorted = [...candidates].sort((a, b) => {
    const aHas = hasBsr(a);
    const bHas = hasBsr(b);
    if (aHas !== bHas) return aHas ? -1 : 1;
    if (aHas && bHas) {
      const diff = Number(a.bsr_numeric) - Number(b.bsr_numeric);
      if (diff !== 0) return diff;
    }
    const ratingCountDiff = (toFiniteNumber(b.rating_count) || 0) - (toFiniteNumber(a.rating_count) || 0);
    if (ratingCountDiff !== 0) return ratingCountDiff;
    const ratingDiff = (toFiniteNumber(b.rating_value) || 0) - (toFiniteNumber(a.rating_value) || 0);
    if (ratingDiff !== 0) return ratingDiff;
    return String(a.sku || '').localeCompare(String(b.sku || ''));
  });
  const maxLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : 25;
  return {
    site: result.site || null,
    currency: result.currency || null,
    targetKey: result.targetKey || null,
    sourceType: result.sourceType || null,
    query: result.query ?? null,
    window: result.filters?.newArrivals || null,
    nbHits: result.nbHits ?? null,
    rawRowCount: rawItems.length,
    pagesCapped: result.pagesCapped ?? null,
    coveragePct: result.coveragePct ?? null,
    coverageNote: result.coverageNote ?? null,
    sweepSorts: result.sweepSorts ?? false,
    sortsFetched: result.sortsFetched ?? null,
    sharedReviewPoolGroupCount: result.sharedReviewPoolGroupCount ?? null,
    sharedReviewPoolSkuCount: result.sharedReviewPoolSkuCount ?? null,
    filteredOutCount: result.filteredOutCount ?? 0,
    titleMatchSharePct: result.titleMatchSharePct ?? null,
    organicUniqueSkuCount: organic.length,
    candidateCount: candidates.length,
    minRating: minRatingValue,
    winners: sorted.slice(0, maxLimit),
  };
}
