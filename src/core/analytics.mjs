// Market analytics: ad-aware dedupe, quantiles, category market summary and new-winners ranking.
// Pure functions only: never console.log.

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.replace(/[^0-9.-]/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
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

export function applyCanonicalBrands(items) {
  const list = Array.isArray(items) ? items : [];
  const variantsByKey = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawBrand = typeof item.brand === 'string' ? item.brand.trim() : '';
    if (!rawBrand) continue;
    const key = rawBrand.toLowerCase();
    if (!variantsByKey.has(key)) variantsByKey.set(key, new Map());
    const variants = variantsByKey.get(key);
    variants.set(rawBrand, (variants.get(rawBrand) || 0) + 1);
  }
  const canonicalByKey = new Map();
  for (const [key, variants] of variantsByKey.entries()) {
    canonicalByKey.set(key, canonicalizeBrandLabel(variants));
  }
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawBrand = typeof item.brand === 'string' ? item.brand.trim() : '';
    if (!rawBrand) {
      item.brand_canonical = null;
      continue;
    }
    item.brand_canonical = canonicalByKey.get(rawBrand.toLowerCase()) ?? rawBrand;
  }
  return list;
}

export function dedupeProducts(items, { excludeAds = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  const rawCount = list.length;
  const adCount = list.filter((item) => Boolean(item?.is_sponsored)).length;
  const working = excludeAds ? list.filter((item) => !item?.is_sponsored) : list;
  const out = [];
  const indexByKey = new Map();
  let duplicateCount = 0;
  for (const item of working) {
    const key = productKey(item);
    if (!key) {
      out.push(item);
      continue;
    }
    if (!indexByKey.has(key)) {
      indexByKey.set(key, out.length);
      out.push(item);
    } else {
      duplicateCount += 1;
      const idx = indexByKey.get(key);
      const existing = out[idx];
      // When ads are kept, prefer the organic listing for duplicate SKUs.
      if (existing && existing.is_sponsored && item && !item.is_sponsored) {
        out[idx] = item;
      }
    }
  }
  return {
    items: out,
    rawCount,
    adCount,
    duplicateCount,
    uniqueSkuCount: out.length,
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
  const organicRawCount = fetchedRawRowCount - fetchedAdCount;
  const adSharePct =
    fetchedRawRowCount > 0 ? Math.round((fetchedAdCount / fetchedRawRowCount) * 10000) / 100 : 0;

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
  let withBsr = 0;
  let withRating = 0;
  let ratingValueSum = 0;
  let ratingCountSum = 0;
  let lowStockCount = 0;
  let discountedCount = 0;
  let dealTagCount = 0;
  let discountSum = 0;
  let maxDiscount = null;
  let expressCount = 0;
  const topBsr = [];

  for (const item of organic) {
    const rawBrand =
      item?.brand === null || item?.brand === undefined ? '' : String(item.brand).trim();
    let brand;
    if (!rawBrand) {
      brand = '(unknown)';
      unknownBrandCount += 1;
    } else {
      brand = canonicalBrandByKey.get(rawBrand.toLowerCase()) || rawBrand;
    }
    brandCounts.set(brand, (brandCounts.get(brand) || 0) + 1);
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
    organicRawCount,
    adSharePct,
    pagesCapped: result.pagesCapped ?? null,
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
    sellerShareTop10: sellerRows.slice(0, 10),
    sellerCount: sellerRows.length,
    priceQuantiles: computeQuantiles(prices),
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
      buckets: ratingBuckets,
    },
    lowStock: {
      threshold: 5,
      count: lowStockCount,
      sharePct: pct(lowStockCount),
    },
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
    filteredOutCount: result.filteredOutCount ?? 0,
    titleMatchSharePct: result.titleMatchSharePct ?? null,
    organicUniqueSkuCount: organic.length,
    candidateCount: candidates.length,
    minRating: minRatingValue,
    winners: sorted.slice(0, maxLimit),
  };
}
