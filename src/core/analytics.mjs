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
  const { items: organic, rawCount, adCount, duplicateCount } = dedupeProducts(rawItems, {
    excludeAds: true,
  });
  const uniqueCount = organic.length;

  const brandCounts = new Map();
  const sellerCounts = new Map();
  const fulfillmentCounts = new Map();
  const ratingBuckets = { '4.5-5': 0, '4.0-4.49': 0, '3.5-3.99': 0, 'below-3.5': 0, unrated: 0 };
  const prices = [];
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
    const brand = item.brand || '(unknown)';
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
    nbHits: result.nbHits ?? null,
    nbPages: result.nbPages ?? null,
    pagesFetched: result.pagesFetched ?? null,
    rawRowCount: rawCount,
    adCount,
    adSharePct: rawCount > 0 ? Math.round((adCount / rawCount) * 10000) / 100 : 0,
    duplicateCount,
    organicUniqueSkuCount: uniqueCount,
    brandShareTop10: brandRows.slice(0, 10),
    brandCount: brandRows.length,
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
    window: result.filters?.newArrivals || null,
    nbHits: result.nbHits ?? null,
    rawRowCount: rawItems.length,
    organicUniqueSkuCount: organic.length,
    candidateCount: candidates.length,
    minRating: minRatingValue,
    winners: sorted.slice(0, maxLimit),
  };
}
