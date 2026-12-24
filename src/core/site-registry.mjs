// Multi-site Noon registry plus category/SKU input normalization.
// Pure data/helpers only: never performs network I/O and never calls console.log.

import { ERROR_CODES, NoonToolError } from './errors.mjs';

export const SITES = Object.freeze({
  'uae-en': Object.freeze({
    site: 'uae-en',
    urlPrefix: 'uae-en',
    locale: 'en-ae',
    country: 'ae',
    currency: 'AED',
    defaultCity: 'Dubai',
  }),
  'uae-ar': Object.freeze({
    site: 'uae-ar',
    urlPrefix: 'uae-ar',
    locale: 'ar-ae',
    country: 'ae',
    currency: 'AED',
    defaultCity: 'Dubai',
  }),
  'saudi-en': Object.freeze({
    site: 'saudi-en',
    urlPrefix: 'saudi-en',
    locale: 'en-sa',
    country: 'sa',
    currency: 'SAR',
    defaultCity: 'Riyadh',
  }),
  'saudi-ar': Object.freeze({
    site: 'saudi-ar',
    urlPrefix: 'saudi-ar',
    locale: 'ar-sa',
    country: 'sa',
    currency: 'SAR',
    defaultCity: 'Riyadh',
  }),
  'egypt-en': Object.freeze({
    site: 'egypt-en',
    urlPrefix: 'egypt-en',
    locale: 'en-eg',
    country: 'eg',
    currency: 'EGP',
    defaultCity: 'Cairo',
  }),
});

export const DEFAULT_SITE = 'uae-en';

export const CATEGORY_ALIASES = Object.freeze({
  'data-storage':
    'electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage',
  ssd:
    'electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage/internal-solid-state-drives',
  'internal-solid-state-drives':
    'electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage/internal-solid-state-drives',
  'computer-accessories':
    'electronics-and-mobiles/computers-and-accessories/computer-accessories',
  'computers-and-accessories':
    'electronics-and-mobiles/computers-and-accessories',
  'electronics-and-mobiles': 'electronics-and-mobiles',
});

export function resolveSite(siteInput) {
  const key = String(siteInput ?? '').trim().toLowerCase() || DEFAULT_SITE;
  const config = SITES[key];
  if (!config) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Unknown Noon site "${siteInput}". Supported sites: ${Object.keys(SITES).join(', ')}.`,
      `Pass --site <${Object.keys(SITES).join('|')}> (default: ${DEFAULT_SITE}).`,
      { site: siteInput, supported: Object.keys(SITES) },
    );
  }
  return config;
}

function cleanPath(input) {
  return String(input || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/{2,}/g, '/');
}

function looksLikeNoonUrl(raw) {
  return (
    /^https?:\/\//i.test(raw) ||
    /(?:^|\.)noon\.com(?:\/|$)/i.test(raw) ||
    raw.startsWith('/')
  );
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function normalizeSearchTargetKey(query) {
  const raw = String(query ?? '').trim();
  const withoutPrefix = /^search:/i.test(raw) ? raw.slice('search:'.length) : raw;
  const normalized = withoutPrefix.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!normalized) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      'Search query is required.',
      'Pass --query "<keyword>" or a Noon search URL containing ?q=...',
    );
  }
  return `search:${normalized}`;
}

export function parseSearchInput(queryOrUrl) {
  const raw = String(queryOrUrl ?? '').trim();
  if (raw && looksLikeNoonUrl(raw)) {
    try {
      const parsed = /^https?:\/\//i.test(raw)
        ? new URL(raw)
        : new URL(raw, 'https://www.noon.com');
      let segments = cleanPath(parsed.pathname)
        .split('/')
        .filter(Boolean)
        .map(decodeSegment);
      let inferredSite = null;
      if (segments.length && SITES[segments[0].toLowerCase()]) {
        inferredSite = segments[0].toLowerCase();
        segments = segments.slice(1);
      }
      if (segments[0] && segments[0].toLowerCase() === 'search') {
        const q = parsed.searchParams.get('q')?.trim();
        if (q) return { query: q, inferredSite };
      }
    } catch {
      // fall through to raw query handling
    }
  }
  return { query: raw, inferredSite: null };
}

export function parseCatalogTarget({ target, query, keyword } = {}) {
  const queryText = typeof query === 'string' ? query.trim() : '';
  const keywordText = typeof keyword === 'string' ? keyword.trim() : '';
  const searchText = queryText || keywordText;
  if (searchText) {
    const parsedSearch = parseSearchInput(searchText);
    const resolvedQuery = parsedSearch.query;
    return {
      sourceType: 'search',
      query: resolvedQuery,
      targetKey: normalizeSearchTargetKey(resolvedQuery),
      slug: null,
      inferredSite: parsedSearch.inferredSite,
    };
  }

  const rawTarget = typeof target === 'string' ? target.trim() : '';
  if (!rawTarget) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      'A category slug/URL or --query <keyword> is required.',
      'Pass a category slug/URL or --query "<keyword>".',
    );
  }

  if (looksLikeNoonUrl(rawTarget)) {
    let parsed = null;
    try {
      parsed = /^https?:\/\//i.test(rawTarget)
        ? new URL(rawTarget)
        : new URL(rawTarget, 'https://www.noon.com');
    } catch {
      parsed = null;
    }
    if (parsed) {
      let segments = cleanPath(parsed.pathname)
        .split('/')
        .filter(Boolean)
        .map(decodeSegment);
      let inferredSite = null;
      if (segments.length && SITES[segments[0].toLowerCase()]) {
        inferredSite = segments[0].toLowerCase();
        segments = segments.slice(1);
      }
      if (segments[0] && segments[0].toLowerCase() === 'search') {
        const q = parsed.searchParams.get('q')?.trim();
        if (!q) {
          throw new NoonToolError(
            ERROR_CODES.INVALID_ARGS,
            'Search URL is missing the ?q=<keyword> query parameter.',
            'Pass --query "<keyword>" or a Noon search URL containing ?q=...',
          );
        }
        return {
          sourceType: 'search',
          query: q,
          targetKey: normalizeSearchTargetKey(q),
          slug: null,
          inferredSite,
        };
      }
    }
  }

  const normalized = normalizeCategorySlug(rawTarget);
  return {
    sourceType: 'category',
    slug: normalized.slug,
    query: null,
    targetKey: normalized.slug,
    inferredSite: normalized.inferredSite,
  };
}

export function normalizeCategorySlug(slugOrUrl) {
  const raw = String(slugOrUrl ?? '').trim();
  if (!raw) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      'Category slug or URL is required.',
      'Example: noon category data-storage --site uae-en',
    );
  }
  let inferredSite = null;
  let pathPart = raw;
  let parsedSearchParams = null;

  const looksLikeUrl = looksLikeNoonUrl(raw);
  if (looksLikeUrl) {
    try {
      const parsed = /^https?:\/\//i.test(raw)
        ? new URL(raw)
        : new URL(raw, 'https://www.noon.com');
      pathPart = parsed.pathname;
      parsedSearchParams = parsed.searchParams;
    } catch {
      pathPart = raw.split(/[?#]/)[0];
    }
  } else {
    pathPart = raw.split(/[?#]/)[0];
  }

  let segments = cleanPath(pathPart)
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });

  if (segments.length && SITES[segments[0].toLowerCase()]) {
    inferredSite = segments[0].toLowerCase();
    segments = segments.slice(1);
  }
  // A Noon search URL is not a category path: guide callers to keyword search.
  if (segments[0] && segments[0].toLowerCase() === 'search') {
    const hasQuery = Boolean(parsedSearchParams?.get('q'));
    if (segments.length === 1 || hasQuery) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        `"${slugOrUrl}" is a Noon search URL, not a category path.`,
        'Use --query "<keyword>" (e.g. noon market-summary --query "sata ssd") or "noon search <keyword>".',
      );
    }
    segments = segments.slice(1);
  }
  const slugPath = segments.join('/').toLowerCase().replace(/^\/+|\/+$/g, '');
  if (!slugPath) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Could not extract a category path from "${slugOrUrl}".`,
      'Pass a category slug (e.g. data-storage) or a full Noon category URL.',
    );
  }
  const slug = CATEGORY_ALIASES[slugPath] || slugPath;
  return { slug, inferredSite };
}

export function normalizeSkuInput(skuOrUrl) {
  const raw = String(skuOrUrl ?? '').trim();
  if (!raw) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      'SKU or Noon product URL is required.',
      'Example: noon pdp N70139107V --site uae-en',
    );
  }
  const looksLikeUrl = /^https?:\/\//i.test(raw) || /(?:^|\.)noon\.com\//i.test(raw) || raw.startsWith('/');
  if (!looksLikeUrl) {
    return { sku: raw, pdpUrl: null, inferredSite: null };
  }

  let parsed;
  try {
    parsed = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw, 'https://www.noon.com');
  } catch {
    return { sku: raw, pdpUrl: null, inferredSite: null };
  }
  const segments = cleanPath(parsed.pathname).split('/').filter(Boolean);
  let inferredSite = null;
  if (segments.length && SITES[segments[0].toLowerCase()]) {
    inferredSite = segments[0].toLowerCase();
  }
  // Standard Noon PDP pattern: /<site>/<slug>/<SKU>/p/ or /<site>/-/<SKU>/p/
  let sku = null;
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i].toLowerCase() === 'p' && i >= 1) {
      const prev = segments[i - 1];
      if (prev && prev.toLowerCase() !== 'p') {
        sku = decodeURIComponent(prev);
        break;
      }
    }
  }
  if (!sku) {
    const skuParam = parsed.searchParams.get('sku');
    if (skuParam) sku = skuParam.trim();
  }
  if (!sku) {
    // Fallback: last meaningful segment before /p.
    const fallback = segments.filter((s) => s.toLowerCase() !== 'p').pop();
    if (fallback) sku = decodeURIComponent(fallback);
  }
  if (!sku) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Could not extract a SKU from "${skuOrUrl}".`,
      'Pass a raw SKU (e.g. N70139107V) or a Noon product URL containing /<SKU>/p/.',
    );
  }
  return {
    sku,
    pdpUrl: parsed.toString(),
    inferredSite,
  };
}
