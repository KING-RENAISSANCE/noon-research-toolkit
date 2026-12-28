#!/usr/bin/env node
// Thin stdio MCP server exposing the shared src/core Noon engine.
// stdout is reserved 100% for MCP JSON-RPC frames. ZERO console.log in this process.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ERROR_CODES, NoonToolError, makeOkEnvelope, makeErrorEnvelope } from '../src/core/errors.mjs';
import {
  resolveSite,
  normalizeSkuInput,
  normalizeSearchTargetKey,
  parseCatalogTarget,
} from '../src/core/site-registry.mjs';
import {
  DEFAULT_ISOLATED_PORT,
  startManagedBrowser,
  getManagedBrowserStatus,
} from '../src/core/browser-manager.mjs';
import { NoonSession } from '../src/core/noon-session.mjs';
import {
  runDoctor,
  fetchCategories,
  fetchCategory,
  fetchSearch,
  fetchSuggestions,
  fetchPdp,
  fetchPdpBatch,
  fetchReviews,
  fetchReviewsBatch,
} from '../src/core/noon-api.mjs';
import { computeMarketSummary, findNewWinners } from '../src/core/analytics.mjs';
import { SnapshotStore, defaultDbPath } from '../src/core/snapshot-store.mjs';
import { exportDataToFile, trimFacetsForInline } from '../src/core/exporters.mjs';
import { downloadProductImages } from '../src/core/image-downloader.mjs';
import { fetchFxRate } from '../src/core/fx.mjs';

const packagePath = fileURLToPath(new URL('../package.json', import.meta.url));
let VERSION = '1.7.1';
try {
  VERSION = JSON.parse(fs.readFileSync(packagePath, 'utf8')).version || VERSION;
} catch {
  // keep fallback
}
const MAX_INLINE_LIMIT = 50;
const DEFAULT_INLINE_LIMIT = 20;

let sharedSession = null;
let sharedSessionPromise = null;
let shuttingDown = false;
let shutdownTimer = null;
let cleanupDone = false;

function diag(...args) {
  try {
    console.error(...args);
  } catch {
    // ignore stderr failures
  }
}

async function getSession() {
  if (sharedSession) {
    if (typeof sharedSession.isHealthy !== 'function' || sharedSession.isHealthy()) {
      return sharedSession;
    }
    await resetSharedSession();
  }
  if (!sharedSessionPromise) {
    sharedSessionPromise = (async () => {
      const session = new NoonSession({ persistentTab: true });
      await session.connect();
      sharedSession = session;
      return session;
    })().catch((err) => {
      sharedSessionPromise = null;
      throw err;
    });
  }
  return sharedSessionPromise;
}

async function resetSharedSession() {
  const session = sharedSession;
  const pending = sharedSessionPromise;
  sharedSession = null;
  sharedSessionPromise = null;
  let toClose = session;
  if (!toClose && pending) {
    try {
      toClose = await pending;
    } catch {
      toClose = null;
    }
    if (sharedSession && sharedSession === toClose) {
      sharedSession = null;
    }
  }
  if (toClose) {
    try {
      await toClose.close();
    } catch {
      // ignore best-effort session close errors
    }
  }
}

function jsonResponse(envelope) {
  return {
    content: [{ type: 'text', text: JSON.stringify(envelope) }],
    ...(envelope.ok ? {} : { isError: true }),
  };
}

function metaFor(command, result, args = {}, extra = {}) {
  let siteKey = result?.site || args.site || 'uae-en';
  let currency = result?.currency || null;
  try {
    const config = resolveSite(siteKey);
    siteKey = config.site;
    currency = currency || config.currency;
  } catch {
    // keep raw
  }
  const items = Array.isArray(result?.items)
    ? result.items
    : Array.isArray(result?.reviews)
      ? result.reviews
      : null;
  const rowCount =
    result?.rawRowCount ??
    result?.totalRows ??
    (items ? items.length : Array.isArray(result?.rows) ? result.rows.length : null);
  return {
    command,
    site: siteKey,
    currency,
    capturedAtUtc: result?.capturedAtUtc || new Date().toISOString(),
    pagesFetched: result?.pagesFetched ?? null,
    nbHits: result?.nbHits ?? null,
    nbPages: result?.nbPages ?? null,
    rawRowCount: rowCount,
    uniqueSkuCount: result?.uniqueSkuCount ?? result?.organicUniqueSkuCount ?? null,
    adCount: result?.adCount ?? null,
    adSlotsPresent:
      result?.adSlotsPresent ?? (result?.adCount != null ? result.adCount > 0 : null),
    organicRawCount: result?.organicRawCount ?? null,
    adSharePct: result?.adSharePct ?? null,
    sourceType: result?.sourceType ?? null,
    targetKey: result?.targetKey ?? null,
    query: result?.query ?? null,
    fulfillment: result?.fulfillment ?? null,
    filters: result?.filters ?? null,
    pagesCapped: result?.pagesCapped ?? null,
    coveragePct: result?.coveragePct ?? null,
    coverageNote: result?.coverageNote ?? null,
    sweepSorts: result?.sweepSorts ?? false,
    sortsFetched: result?.sortsFetched ?? null,
    sharedReviewPoolGroupCount: result?.sharedReviewPoolGroupCount ?? null,
    sharedReviewPoolSkuCount: result?.sharedReviewPoolSkuCount ?? null,
    ...(result?.enrichmentSummary ? { enrichmentSummary: result.enrichmentSummary } : {}),
    ...(result?.facetZeroHitHint ? { facetZeroHitHint: result.facetZeroHitHint } : {}),
    ...(result?.dataQualitySummary && result.dataQualitySummary.totalWarnings > 0
      ? { dataQualitySummary: result.dataQualitySummary }
      : {}),
    ...(result?.reviewPoolDedupeSummary
      ? { reviewPoolDedupeSummary: result.reviewPoolDedupeSummary }
      : {}),
    filteredOutCount: result?.filteredOutCount ?? null,
    titleMatchSharePct: result?.titleMatchSharePct ?? null,
    multiOfferSkuCount: result?.multiOfferSkuCount ?? null,
    hitsPerPageObserved: result?.hitsPerPageObserved ?? null,
    bsrCoveragePct: result?.bsrCoveragePct ?? null,
    ratedCoveragePct: result?.ratedCoveragePct ?? null,
    startPage: result?.startPage ?? null,
    endPage: result?.endPage ?? null,
    keepOffers: result?.keepOffers ?? false,
    savedRowCount: result?.savedRowCount ?? null,
    savedAdCount: result?.savedAdCount ?? null,
    fetchedRawRowCount: result?.fetchedRawRowCount ?? null,
    fetchedAdCount: result?.fetchedAdCount ?? null,
    fetchedAdSharePct: result?.fetchedAdSharePct ?? null,
    savedTo: extra.savedTo ?? null,
  };
}

function createMcpProgressReporter(extra) {
  const token = extra?._meta?.progressToken;
  if (
    token === undefined ||
    token === null ||
    typeof extra?.sendNotification !== 'function'
  ) {
    return null;
  }
  return (evt) => {
    try {
      Promise.resolve(
        extra.sendNotification({
          method: 'notifications/progress',
          params: {
            progressToken: token,
            progress: Number(evt?.completed ?? 0),
            ...(Number.isFinite(Number(evt?.total)) ? { total: Number(evt.total) } : {}),
            ...(evt?.message ? { message: String(evt.message) } : {}),
          },
        }),
      ).catch(() => {});
    } catch {
      // progress notifications must never break a tool call
    }
  };
}

function buildExportMeta(command, result, args) {
  return {
    ...metaFor(command, result, args),
    sourceType: result?.sourceType ?? null,
    targetKey: result?.targetKey ?? null,
    query: result?.query ?? null,
    fulfillment: result?.fulfillment ?? null,
    filters: result?.filters ?? null,
    organicRawCount: result?.organicRawCount ?? null,
    adSharePct: result?.adSharePct ?? null,
    pagesCapped: result?.pagesCapped ?? null,
    coveragePct: result?.coveragePct ?? null,
    coverageNote: result?.coverageNote ?? null,
    sweepSorts: result?.sweepSorts ?? false,
    sortsFetched: result?.sortsFetched ?? null,
    sharedReviewPoolGroupCount: result?.sharedReviewPoolGroupCount ?? null,
    sharedReviewPoolSkuCount: result?.sharedReviewPoolSkuCount ?? null,
    filteredOutCount: result?.filteredOutCount ?? null,
  };
}

function resolveSnapshotFilter(args = {}) {
  const rawQuery = args.query || args.keyword;
  let targetKey = args.targetKey || args.target || null;
  let sourceType = args.sourceType || null;
  if (rawQuery) {
    targetKey = normalizeSearchTargetKey(rawQuery);
    sourceType = sourceType || 'search';
  } else if (targetKey && String(targetKey).startsWith('search:')) {
    targetKey = normalizeSearchTargetKey(targetKey);
  }
  return { targetKey, sourceType };
}

function clampInlineLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_INLINE_LIMIT;
  return Math.min(MAX_INLINE_LIMIT, Math.trunc(n));
}

function guessFormat(format, outPath) {
  if (format && ['json', 'csv', 'xlsx'].includes(String(format).toLowerCase())) {
    return String(format).toLowerCase();
  }
  if (outPath) {
    const ext = String(outPath).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
    if (ext === 'csv' || ext === 'xlsx' || ext === 'json') return ext;
  }
  return 'json';
}

async function exportSingleResult(result, args, command, sheetName) {
  if (!args.outPath) return { savedTo: null };
  const format = guessFormat(args.format, args.outPath);
  const meta = {
    ...buildExportMeta(command, result, args),
    savedTo: path.resolve(String(args.outPath)),
  };
  const exported = await exportDataToFile(args.outPath, [result], {
    format,
    sheetName,
    meta,
    listKey: null,
    jsonEnvelope: true,
    rawData: result,
  });
  return { savedTo: exported.savedTo };
}

async function truncateListResult(result, listKey, args, command = null) {
  const inlineLimit = clampInlineLimit(args.inlineLimit);
  const data = { ...result };
  const fullList = Array.isArray(result?.[listKey]) ? result[listKey] : null;
  let savedTo = null;
  if (args.outPath) {
    const format = guessFormat(args.format, args.outPath);
    const meta = {
      ...buildExportMeta(command || listKey, result, args),
      savedTo: path.resolve(String(args.outPath)),
    };
    const exported = await exportDataToFile(args.outPath, fullList || result, {
      format,
      sheetName: listKey === 'reviews' ? 'Reviews' : 'Products',
      meta,
      listKey,
      jsonEnvelope: true,
    });
    if (format === 'json' && Array.isArray(result?.facets)) {
      try {
        const exportedPath = path.resolve(String(args.outPath));
        const envelope = JSON.parse(await fs.promises.readFile(exportedPath, 'utf8'));
        envelope.facets = result.facets;
        await fs.promises.writeFile(exportedPath, JSON.stringify(envelope, null, 2), 'utf8');
      } catch {
        // Best-effort facets preservation in full JSON export.
      }
    }
    savedTo = exported.savedTo;
  }
  if (fullList) {
    data.totalRows = fullList.length;
    data.inlineLimit = inlineLimit;
    data.previewCount = Math.min(fullList.length, inlineLimit);
    data.truncated = fullList.length > inlineLimit;
    data[listKey] = fullList.slice(0, inlineLimit);
  }
  trimFacetsForInline(data, { includeFacets: Boolean(args.includeFacets) });
  if (savedTo) data.savedTo = savedTo;
  return { data, savedTo };
}

async function toolHandler(command, args, fn) {
  const emptyMeta = {
    command,
    site: args?.site || 'uae-en',
    currency: null,
    capturedAtUtc: new Date().toISOString(),
    savedTo: null,
  };
  try {
    const { data, metaExtra = {} } = await fn();
    const envelope = makeOkEnvelope(metaFor(command, data, args, metaExtra), data);
    return jsonResponse(envelope);
  } catch (err) {
    if (!(err instanceof NoonToolError)) {
      diag(`[noon-mcp] ${command} failed: ${err?.message || err}`);
    }
    return jsonResponse(makeErrorEnvelope(emptyMeta, err));
  }
}

const server = new McpServer({ name: 'noon-research', version: VERSION });

const catalogShape = {
  site: z.string().optional().describe('Noon site: uae-en, uae-ar, saudi-en, saudi-ar, egypt-en (default uae-en)'),
  pages: z.coerce.number().int().min(1).max(50).optional().describe('Pages to fetch (search: 1..10, category: 1..50; default 1)'),
  startPage: z.coerce.number().int().min(1).max(50).optional().describe('1-based starting page for sharded pagination (default 1)'),
  exactTitle: z.string().optional().describe('Case-insensitive word-boundary title match (supports |-separated terms, e.g. "msata|ngff")'),
  includeFacets: z.boolean().optional().describe('Include full raw facets array inline (default false; compact facetSummary is always returned)'),
  fulfillment: z.enum(['all', 'rocket', 'express', 'global']).optional().describe('Fulfillment filter (default all)'),
  sort: z.string().optional().describe('Sort: popularity, price_asc, price_desc'),
  sweepSorts: z.boolean().optional().describe('Merge multiple sort slices (default popularity, price_asc, price_desc, new_arrivals) for broader coverage'),
  sorts: z.string().optional().describe('Comma-separated sort keys for multi-sort sweep, e.g. "popularity,price_asc,new_arrivals"'),
  newArrivals: z.string().optional().describe('New arrivals window: 7_days, 30_days, 60_days'),
  priceDrop: z.string().optional().describe('Price drop window: 7_days, 30_days, 365_days'),
  brand: z.string().optional(),
  partner: z.string().optional(),
  excludeAds: z.boolean().optional(),
  dedupe: z.boolean().optional(),
  keepOffers: z.boolean().optional().describe('Keep distinct seller offers per SKU (dedupe by sku + offer_code)'),
  rankBy: z.string().optional().describe('Local ranking: rating_count, rating_value, bsr, effective_price_asc, effective_price_desc, discount_pct'),
  top: z.coerce.number().int().min(1).optional().describe('Keep only the top N items after local ranking'),
  titleInclude: z.string().optional().describe('Case-insensitive regex filter: keep products whose name matches'),
  titleExclude: z.string().optional().describe('Case-insensitive regex filter: drop products whose name matches'),
  facets: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .optional()
    .describe('Official Noon attribute facets using facets[].data[].code (codes vary by category; discover via listFacets: true), e.g. { "hdd_storage_capacity": "1_0tb_2_0tb" }'),
  brandAliases: z
    .record(z.string(), z.string())
    .optional()
    .describe('Brand alias map ({ rawBrandOrCode: canonicalBrand }) applied without mutating raw brand fields'),
  enrichPdp: z
    .boolean()
    .optional()
    .describe('Backfill missing brand/rating/BSR/seller fields from the PDP API before ranking'),
  enrichPdpLimit: z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Maximum PDP backfill candidates (1..200, default 50)'),
  enrichPdpMissingOnly: z
    .boolean()
    .optional()
    .describe('Only enrich items missing brand or rating_count (default true)'),
  enrichPdpAfterRank: z
    .boolean()
    .optional()
    .describe('Run PDP enrichment AFTER dedupeReviewPools/rankBy/top so only final Top-N winners are enriched (default false: enrich before ranking)'),
  dedupeReviewPools: z
    .boolean()
    .optional()
    .describe('Collapse SKUs sharing the same review_pool_key into 1 representative SKU before rankBy/top so multi-variant families do not flood Top-N rankings'),
  listFacets: z
    .boolean()
    .optional()
    .describe('Fetch page 1 and return compact availableFacets [{ code, name, optionCount, options: [{ code, name, count }] }] with items: [] so you can discover valid official facet codes'),
  inlineLimit: z.coerce.number().int().min(1).max(MAX_INLINE_LIMIT).optional().describe('Max rows inline (default 20, max 50)'),
  outPath: z.string().optional().describe('Optional file path (.json/.csv/.xlsx) for full data'),
  format: z.enum(['json', 'csv', 'xlsx']).optional(),
};

function catalogOptions(args, extra = {}) {
  return {
    site: args.site,
    pages: args.pages ?? 1,
    fulfillment: args.fulfillment ?? 'all',
    sort: args.sort,
    sweepSorts: Boolean(args.sweepSorts),
    sorts: args.sorts,
    newArrivals: args.newArrivals,
    priceDrop: args.priceDrop,
    brand: args.brand,
    partner: args.partner,
    excludeAds: Boolean(args.excludeAds),
    dedupe: Boolean(args.dedupe),
    keepOffers: Boolean(args.keepOffers),
    rankBy: args.rankBy,
    top: args.top,
    titleInclude: args.titleInclude,
    titleExclude: args.titleExclude,
    startPage: args.startPage,
    exactTitle: args.exactTitle,
    facets: args.facets,
    brandAliases: args.brandAliases,
    enrichPdp: args.enrichPdp,
    enrichPdpLimit: args.enrichPdpLimit,
    enrichPdpMissingOnly: args.enrichPdpMissingOnly,
    enrichPdpAfterRank: Boolean(args.enrichPdpAfterRank),
    dedupeReviewPools: Boolean(args.dedupeReviewPools),
    listFacets: Boolean(args.listFacets),
    ...extra,
  };
}

server.registerTool(
  'noon_browser_start',
  {
    description: 'Start the dedicated isolated Chrome (profile <NOON_HOME>/chrome-profile, port 9333) and return its loopback CDP status.',
    inputSchema: {
      port: z.coerce.number().int().min(1).max(65535).optional(),
      chromePath: z.string().optional(),
      startUrl: z.string().optional(),
    },
  },
  async (args) =>
    toolHandler('browser start', args, async () => {
      const data = await startManagedBrowser({
        port: args.port ?? DEFAULT_ISOLATED_PORT,
        chromePath: args.chromePath,
        startUrl: args.startUrl,
      });
      if (
        sharedSession &&
        (!sharedSession.isHealthy() ||
          (data.wsUrl && sharedSession.resolvedCdp?.wsUrl !== data.wsUrl))
      ) {
        await resetSharedSession();
      }
      return { data };
    }),
);

server.registerTool(
  'noon_browser_status',
  {
    description: 'Check whether the dedicated isolated Chrome is running on its loopback CDP port.',
    inputSchema: {
      port: z.coerce.number().int().min(1).max(65535).optional(),
    },
  },
  async (args) =>
    toolHandler('browser status', args, async () => {
      const data = await getManagedBrowserStatus({ port: args.port ?? DEFAULT_ISOLATED_PORT });
      data.mcpSession = {
        connected: Boolean(sharedSession && sharedSession.isHealthy()),
        wsUrl: sharedSession?.resolvedCdp?.wsUrl || null,
        matchesBrowser: Boolean(
          sharedSession &&
            sharedSession.isHealthy() &&
            data.wsUrl &&
            sharedSession.resolvedCdp?.wsUrl === data.wsUrl,
        ),
      };
      return { data };
    }),
);

server.registerTool(
  'noon_doctor',
  {
    description: 'Check CDP connectivity, current site/locale/currency/coarse delivery area, WAF status and SQLite snapshot DB status.',
    inputSchema: {
      site: z.string().optional(),
      dbPath: z.string().optional(),
      db: z.string().optional(),
    },
  },
  async (args) =>
    toolHandler('doctor', args, async () => {
      const session = await getSession();
      const data = await runDoctor(session, {
        site: args.site,
        dbPath: args.dbPath || args.db || defaultDbPath(),
      });
      data.mcpSession = {
        connected: session.isHealthy(),
        wsUrl: session.resolvedCdp?.wsUrl || null,
      };
      return { data };
    }),
);

server.registerTool(
  'noon_categories',
  {
    description: 'Fetch the full Noon desktop navigation category tree, optionally filtered by a keyword.',
    inputSchema: {
      site: z.string().optional(),
      query: z.string().optional(),
      inlineLimit: catalogShape.inlineLimit,
      outPath: catalogShape.outPath,
      format: catalogShape.format,
    },
  },
  async (args) =>
    toolHandler('categories', args, async () => {
      const session = await getSession();
      const result = await fetchCategories(session, { site: args.site, query: args.query });
      const { data, savedTo } = await truncateListResult(result, 'categories', args, 'categories');
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_category',
  {
    description: 'Fetch category listing products from the Noon catalog API with filters, ad exclusion, dedupe and optional export.',
    inputSchema: {
      slugOrUrl: z.string().describe('Category slug (e.g. data-storage) or full Noon category URL'),
      ...catalogShape,
    },
  },
  async (args, extra) =>
    toolHandler('category', args, async () => {
      const session = await getSession();
      const result = await fetchCategory(
        session,
        catalogOptions(args, {
          slugOrUrl: args.slugOrUrl,
          onProgress: createMcpProgressReporter(extra),
        }),
      );
      const { data, savedTo } = await truncateListResult(result, 'items', args, 'category');
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_search',
  {
    description: 'Keyword search on a Noon site with filters, ad exclusion/dedupe and optional full-data export.',
    inputSchema: {
      query: z.string().describe('Search keyword or Noon search URL containing ?q=...'),
      ...catalogShape,
    },
  },
  async (args, extra) =>
    toolHandler('search', args, async () => {
      const session = await getSession();
      const result = await fetchSearch(
        session,
        catalogOptions(args, {
          query: args.query,
          onProgress: createMcpProgressReporter(extra),
        }),
      );
      const { data, savedTo } = await truncateListResult(result, 'items', args, 'search');
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_suggest',
  {
    description: 'Fetch real-time Noon search suggestions for a keyword (long multi-word phrases return a hint and bounded short-root fallback).',
    inputSchema: {
      query: z.string().describe('Search keyword for suggestions'),
      site: z.string().optional(),
      fallback: z.boolean().optional().describe('Auto-fallback to short prefix roots on 0-hit multi-word phrases (default true)'),
    },
  },
  async (args) =>
    toolHandler('suggest', args, async () => {
      const session = await getSession();
      const data = await fetchSuggestions(session, {
        site: args.site,
        query: args.query,
        fallback: args.fallback ?? true,
      });
      return { data };
    }),
);

server.registerTool(
  'noon_pdp',
  {
    description: 'Load a product detail page via the fast v3 PDP JSON API (auto/api) or SSR JSON-LD (ssr), extracting full specifications, all offers with fulfillment signals (fulfillment_flags, is_fbn, is_global, is_longhaul, is_marketplace, is_cross_border_official, fulfillment_channel, delivery_eta_text, estimated_delivery_date_iso, delivery_days_estimate, offer_badges), groups, offer validity, earliest review date and related carousels.',
    inputSchema: {
      skuOrUrl: z.string().describe('Noon SKU or product URL'),
      site: z.string().optional(),
      mode: z.enum(['auto', 'api', 'ssr']).optional().describe('PDP data source: auto (v3 API with SSR fallback), api, or ssr'),
      withCarousels: z.boolean().optional().describe('Fetch /pdp/carousels related product streams (default true)'),
    },
  },
  async (args) =>
    toolHandler('pdp', args, async () => {
      const session = await getSession();
      const data = await fetchPdp(session, {
        site: args.site,
        skuOrUrl: args.skuOrUrl,
        mode: args.mode,
        withCarousels: args.withCarousels,
      });
      return { data };
    }),
);

server.registerTool(
  'noon_pdp_batch',
  {
    description: 'Fetch many PDPs sequentially via the fast v3 PDP JSON API (or SSR) with resumable NDJSON checkpointing; flattens per-offer fulfillment signals (fulfillment_channel, is_fbn/is_global/is_longhaul/is_marketplace/is_cross_border_official, delivery_eta_text, estimated_delivery_date_iso, delivery_days_estimate, offer_badges, store_name, partner_code); exports Products/Specifications/Offers/Meta XLSX sheets or a { meta, rows } JSON envelope.',
    inputSchema: {
      skus: z.array(z.string()).optional().describe('Array of SKUs or Noon product URLs'),
      inputPath: z.string().optional().describe('Path to a .txt/.csv/.json batch SKU file'),
      site: z.string().optional(),
      mode: z.enum(['api', 'ssr', 'auto']).optional().describe('PDP data source (default api)'),
      withCarousels: z.boolean().optional().describe('Fetch /pdp/carousels for each PDP (default false)'),
      brandAliases: z
        .record(z.string(), z.string())
        .optional()
        .describe('Brand alias map applied cross-batch to brand_canonical/brand_source without mutating raw brand'),
      checkpointPath: z.string().optional().describe('NDJSON checkpoint path for resume'),
      resume: z.boolean().optional().describe('Resume from checkpointPath when present (default true)'),
      inlineLimit: catalogShape.inlineLimit,
      outPath: catalogShape.outPath,
      format: catalogShape.format,
    },
  },
  async (args, extra) =>
    toolHandler('pdp batch', args, async () => {
      const session = await getSession();
      const inlineLimit = clampInlineLimit(args.inlineLimit);
      const doExport = async (batchResult) => {
        const resolved = path.resolve(String(args.outPath));
        const format = guessFormat(args.format, args.outPath);
        const meta = {
          ...buildExportMeta('pdp batch', batchResult, args),
          savedTo: resolved,
          specRowCount: (batchResult.specRows || []).length,
          offerRowCount: (batchResult.offerRows || []).length,
        };
        if (format === 'json') {
          await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
          await fs.promises.writeFile(
            resolved,
            JSON.stringify(
              {
                meta,
                rows: batchResult.rows || [],
                specRowCount: (batchResult.specRows || []).length,
                offerRowCount: (batchResult.offerRows || []).length,
              },
              null,
              2,
            ),
            'utf8',
          );
          return resolved;
        }
        const exported = await exportDataToFile(args.outPath, batchResult.rows || [], {
          format,
          sheetName: 'Products',
          extraSheets:
            format === 'xlsx'
              ? [
                  { name: 'Specifications', rows: batchResult.specRows || [] },
                  { name: 'Offers', rows: batchResult.offerRows || [] },
                ]
              : [],
          meta,
          listKey: 'rows',
          jsonEnvelope: true,
        });
        return exported.savedTo;
      };
      let result;
      try {
        result = await fetchPdpBatch(session, {
          site: args.site,
          skus: args.skus,
          inputPath: args.inputPath,
          mode: args.mode ?? 'api',
          withCarousels: args.withCarousels ?? false,
          checkpointPath: args.checkpointPath,
          resume: args.resume,
          brandAliases: args.brandAliases,
          onProgress: createMcpProgressReporter(extra),
        });
      } catch (err) {
        const partial = err?.details?.partialResult;
        if (
          err instanceof NoonToolError &&
          err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED &&
          partial
        ) {
          let savedTo = null;
          if (args.outPath && Array.isArray(partial.rows) && partial.rows.length > 0) {
            savedTo = await doExport(partial);
          }
          throw new NoonToolError(err.code, err.message, err.remediation, {
            ...(err.details && typeof err.details === 'object' ? err.details : {}),
            savedTo,
            checkpointPath: partial.checkpointPath ?? args.checkpointPath ?? null,
          });
        }
        throw err;
      }
      let savedTo = null;
      if (args.outPath) savedTo = await doExport(result);
      const data = {
        ...result,
        totalRows: result.rows.length,
        inlineLimit,
        previewCount: Math.min(result.rows.length, inlineLimit),
        truncated: result.rows.length > inlineLimit,
        rows: result.rows.slice(0, inlineLimit),
        specRows: result.specRows.slice(0, inlineLimit),
        offerRows: result.offerRows.slice(0, inlineLimit),
        specRowCount: result.specRows.length,
        offerRowCount: result.offerRows.length,
      };
      if (savedTo) data.savedTo = savedTo;
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_download_images',
  {
    description:
      'Proxy-compliant resumable Noon CDN image downloader: reads image URLs from a .json/.csv/.xlsx file or items array, saves SKU-named images plus manifest.json, and optionally embeds JPEG/PNG thumbnails into an ExcelJS XLSX workbook. Does not open Chrome.',
    inputSchema: {
      inputPath: z.string().optional().describe('Path to a .json/.csv/.xlsx file containing sku + image_url columns'),
      items: z.array(z.record(z.string(), z.any())).optional().describe('Inline product objects with sku and image_url/imageUrl/images/image_urls'),
      outDir: z.string().describe('Output directory for downloaded images and manifest.json'),
      limit: z.coerce.number().int().min(1).max(1000).optional().describe('Maximum number of image targets to process'),
      intervalMs: z.coerce.number().int().min(100).max(10000).optional().describe('Delay between downloads in milliseconds (default 300, min 100)'),
      overwrite: z.boolean().optional().describe('Overwrite existing resumable files instead of skipping them'),
      allImages: z.boolean().optional().describe('Download all images per product instead of only the primary image'),
      embedXlsxPath: z.string().optional().describe('Optional .xlsx output path with embedded JPEG/PNG thumbnails'),
      inlineLimit: catalogShape.inlineLimit,
    },
  },
  async (args, extra) =>
    toolHandler('images', args, async () => {
      const result = await downloadProductImages({
        inputPath: args.inputPath,
        items: args.items,
        outDir: args.outDir,
        limit: args.limit,
        intervalMs: args.intervalMs,
        overwrite: Boolean(args.overwrite),
        allImages: Boolean(args.allImages),
        embedXlsxPath: args.embedXlsxPath,
        onProgress: createMcpProgressReporter(extra),
      });
      const inlineLimit = clampInlineLimit(args.inlineLimit);
      const fullResults = Array.isArray(result.results) ? result.results : [];
      const data = {
        ...result,
        totalRows: fullResults.length,
        inlineLimit,
        previewCount: Math.min(fullResults.length, inlineLimit),
        truncated: fullResults.length > inlineLimit,
        results: fullResults.slice(0, inlineLimit),
      };
      return { data };
    }),
);

server.registerTool(
  'noon_reviews',
  {
    description: 'Fetch product reviews (with server translations) and optional AI review summary for a SKU. mode=full reads the TanStack Router reviewLoaderData SSR page (full written reviews, multi-page, variant attribution); mode=images reads the trust-api images-list endpoint (photo-only reviews). withEarliest performs a 1-jump last-page fetch under sort=time (when totalPages > endPage) and returns earliestReviewDate/latestReviewDate/earliestReviewDateComplete/earliestReviewDateScope/earliestReviewDateNote with listing-date-proxy caveats.',
    inputSchema: {
      sku: z.string().describe('Noon SKU'),
      site: z.string().optional(),
      mode: z.enum(['full', 'auto', 'ssr', 'images']).optional().describe('Review source mode: full (default; auto/ssr alias full) or images (photo-only trust API)'),
      page: z.coerce.number().int().min(1).optional().describe('1-based start page (default 1)'),
      pages: z.coerce.number().int().min(1).max(20).optional().describe('Pages to fetch 1..20 (default 1)'),
      allPages: z.boolean().optional().describe('Fetch up to 20 pages and stop early when pagination ends'),
      imagesOnly: z.boolean().optional().describe('Filter full-mode reviews to reviews with images'),
      ratings: z.string().optional().describe('Comma-separated ratings, e.g. "1,2,3"'),
      verifiedOnly: z.boolean().optional(),
      sort: z.string().optional().describe('Review sort: time, high, low, helpful (default time)'),
      grouped: z.boolean().optional().describe('Group variant reviews (default true for single SKU)'),
      withAiSummary: z.boolean().optional(),
      withEarliest: z
        .boolean()
        .optional()
        .describe('Time-sort 1-jump last-page fetch to estimate earliestReviewDate/latestReviewDate (listing-date proxy)'),
      inlineLimit: catalogShape.inlineLimit,
      outPath: catalogShape.outPath,
      format: catalogShape.format,
    },
  },
  async (args) =>
    toolHandler('reviews', args, async () => {
      const session = await getSession();
      const result = await fetchReviews(session, {
        site: args.site,
        sku: args.sku,
        mode: args.mode ?? 'full',
        page: args.page,
        pages: args.pages,
        allPages: Boolean(args.allPages),
        imagesOnly: Boolean(args.imagesOnly),
        ratings: args.ratings,
        verifiedOnly: Boolean(args.verifiedOnly),
        sort: args.sort,
        grouped: args.grouped,
        withAiSummary: Boolean(args.withAiSummary),
        withEarliest: Boolean(args.withEarliest),
      });
      const { data, savedTo } = await truncateListResult(result, 'reviews', args, 'reviews');
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_reviews_batch',
  {
    description: 'Fetch reviews for many SKUs sequentially (mode=full full-text SSR or mode=images photo-only), with resumable NDJSON checkpointing, per-SKU summary/review flattening, withEarliest (1-jump last-page time-sort fetch) propagating earliest_review_date/latest_review_date/earliest_review_date_complete/earliest_review_date_scope/earliest_review_date_note to summaryRows, WAF 0-retry partial export, and 3-sheet XLSX (Summary/Reviews/Meta) or JSON/CSV export.',
    inputSchema: {
      skus: z.array(z.string()).optional().describe('Array of SKUs or Noon product URLs'),
      inputPath: z.string().optional().describe('Path to a .txt/.csv/.json batch SKU file'),
      site: z.string().optional(),
      mode: z.enum(['full', 'auto', 'ssr', 'images']).optional().describe('Review mode (default full; auto/ssr alias full; images = photo-only)'),
      grouped: z.boolean().optional().describe('Group variant reviews (default false for batch)'),
      page: z.coerce.number().int().min(1).optional(),
      pages: z.coerce.number().int().min(1).max(20).optional(),
      allPages: z.boolean().optional(),
      ratings: z.string().optional().describe('Comma-separated ratings, e.g. "1,2,3"'),
      verifiedOnly: z.boolean().optional(),
      imagesOnly: z.boolean().optional(),
      sort: z.string().optional().describe('Review sort: time, high, low, helpful'),
      withAiSummary: z.boolean().optional(),
      withEarliest: z
        .boolean()
        .optional()
        .describe('Time-sort 1-jump last-page fetch to estimate earliest_review_date / latest_review_date per SKU'),
      checkpointPath: z.string().optional().describe('NDJSON checkpoint path for resume'),
      resume: z.boolean().optional().describe('Resume from checkpointPath when present (default true)'),
      inlineLimit: catalogShape.inlineLimit,
      outPath: catalogShape.outPath,
      format: catalogShape.format,
    },
  },
  async (args, extra) =>
    toolHandler('reviews batch', args, async () => {
      const session = await getSession();
      const inlineLimit = clampInlineLimit(args.inlineLimit);
      const doExport = async (batchResult) => {
        const resolved = path.resolve(String(args.outPath));
        const format = guessFormat(args.format, args.outPath);
        const meta = {
          ...buildExportMeta('reviews batch', batchResult, args),
          savedTo: resolved,
          summaryRowCount: (batchResult.summaryRows || []).length,
          reviewRowCount: (batchResult.reviewRows || []).length,
        };
        if (format === 'json') {
          await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
          await fs.promises.writeFile(
            resolved,
            JSON.stringify(
              {
                meta,
                summaryRows: batchResult.summaryRows || [],
                reviewRows: batchResult.reviewRows || [],
                reviewRowCount: (batchResult.reviewRows || []).length,
              },
              null,
              2,
            ),
            'utf8',
          );
          return resolved;
        }
        if (format === 'csv') {
          const exported = await exportDataToFile(args.outPath, batchResult.summaryRows || [], {
            format,
            sheetName: 'Summary',
            meta,
          });
          return exported.savedTo;
        }
        const exported = await exportDataToFile(args.outPath, batchResult.summaryRows || [], {
          format,
          sheetName: 'Summary',
          extraSheets: [{ name: 'Reviews', rows: batchResult.reviewRows || [] }],
          meta,
        });
        return exported.savedTo;
      };
      let result;
      try {
        result = await fetchReviewsBatch(session, {
          site: args.site,
          skus: args.skus,
          inputPath: args.inputPath,
          mode: args.mode ?? 'full',
          grouped: args.grouped ?? false,
          page: args.page,
          pages: args.pages,
          allPages: Boolean(args.allPages),
          ratings: args.ratings,
          verifiedOnly: Boolean(args.verifiedOnly),
          imagesOnly: Boolean(args.imagesOnly),
          sort: args.sort,
          withAiSummary: Boolean(args.withAiSummary),
          withEarliest: Boolean(args.withEarliest),
          checkpointPath: args.checkpointPath,
          resume: args.resume,
          onProgress: createMcpProgressReporter(extra),
        });
      } catch (err) {
        const partial = err?.details?.partialResult;
        if (
          err instanceof NoonToolError &&
          err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED &&
          partial
        ) {
          let savedTo = null;
          if (
            args.outPath &&
            ((partial.summaryRows?.length ?? 0) > 0 || (partial.reviewRows?.length ?? 0) > 0)
          ) {
            savedTo = await doExport(partial);
          }
          throw new NoonToolError(err.code, err.message, err.remediation, {
            ...(err.details && typeof err.details === 'object' ? err.details : {}),
            savedTo,
            checkpointPath: partial.checkpointPath ?? args.checkpointPath ?? null,
          });
        }
        throw err;
      }
      let savedTo = null;
      if (args.outPath) savedTo = await doExport(result);
      const summaryRows = result.summaryRows || [];
      const reviewRows = result.reviewRows || [];
      const data = {
        ...result,
        totalRows: summaryRows.length,
        inlineLimit,
        previewCount: Math.min(summaryRows.length, inlineLimit),
        truncated: summaryRows.length > inlineLimit,
        summaryRows: summaryRows.slice(0, inlineLimit),
        reviewRows: reviewRows.slice(0, inlineLimit),
        summaryRowCount: summaryRows.length,
        reviewRowCount: reviewRows.length,
      };
      if (savedTo) data.savedTo = savedTo;
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_fx',
  {
    description: 'Fetch a CNY FX rate without Chrome: Bank of China WHPJ (spot_buy/spot_sell/boc_conversion/cash_buy/cash_sell) with automatic jsDelivr mid-market fallback when a currency is not listed on BOC. Respects explicit proxy or system HTTPS_PROXY/HTTP_PROXY/ALL_PROXY; aborts on HTTP 403/429 with WAF_OR_CAPTCHA_BLOCKED and 0 retries.',
    inputSchema: {
      pair: z.string().optional().describe('Currency pair: AED/CNY, AED-CNY, AED_CNY, AEDCNY (default AED/CNY)'),
      base: z.string().optional().describe('Base currency ISO code (3 letters)'),
      quote: z.string().optional().describe('Quote currency ISO code (default CNY when base is given)'),
      site: z.string().optional().describe('Noon site used to infer base currency when base/pair omitted'),
      source: z.enum(['auto', 'boc', 'jsdelivr']).optional().describe('Rate source (default auto: BOC first for CNY pairs, jsDelivr fallback)'),
      quoteType: z.enum(['spot_sell', 'spot_buy', 'boc_conversion', 'cash_sell', 'cash_buy']).optional().describe('BOC quote column (default spot_sell)'),
      outPath: catalogShape.outPath,
      format: catalogShape.format,
    },
  },
  async (args) =>
    toolHandler('fx', args, async () => {
      const data = await fetchFxRate({
        pair: args.pair,
        base: args.base,
        quote: args.quote,
        site: args.site,
        source: args.source || 'auto',
        quoteType: args.quoteType || 'spot_sell',
      });
      const { savedTo } = await exportSingleResult(data, args, 'fx', 'Fx');
      if (savedTo) data.savedTo = savedTo;
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_market_summary',
  {
    description: 'Fetch category or keyword search pages and compute a market summary: total hits, ad share, brand/seller Top 10 share, price quantiles, fulfillment, BSR, ratings and low stock.',
    inputSchema: {
      slugOrUrl: z.string().optional().describe('Category slug or full Noon category URL (optional when query/keyword is provided)'),
      query: z.string().optional().describe('Keyword search query or Noon search URL containing ?q=...'),
      keyword: z.string().optional().describe('Alias for query'),
      ...catalogShape,
    },
  },
  async (args, extra) =>
    toolHandler('market-summary', args, async () => {
      const session = await getSession();
      const target = parseCatalogTarget({
        target: args.slugOrUrl,
        query: args.query,
        keyword: args.keyword,
      });
      const siteKey = args.site || target.inferredSite || undefined;
      const progressReporter = createMcpProgressReporter(extra);
      const catalog =
        target.sourceType === 'search'
          ? await fetchSearch(
              session,
              catalogOptions(args, {
                site: siteKey,
                query: target.query,
                excludeAds: true,
                dedupe: true,
                onProgress: progressReporter,
              }),
            )
          : await fetchCategory(
              session,
              catalogOptions(args, {
                site: siteKey,
                slugOrUrl: target.slug,
                excludeAds: true,
                dedupe: true,
                onProgress: progressReporter,
              }),
            );
      const summary = computeMarketSummary(catalog);
      const data = {
        ...summary,
        capturedAtUtc: catalog.capturedAtUtc,
        nbHits: catalog.nbHits,
        nbPages: catalog.nbPages,
        pagesFetched: catalog.pagesFetched,
        rawRowCount: catalog.rawRowCount,
        adCount: catalog.adCount,
        adSlotsPresent: catalog.adSlotsPresent ?? summary.adSlotsPresent ?? null,
        organicRawCount: catalog.organicRawCount,
        adSharePct: catalog.adSharePct,
        pagesCapped: catalog.pagesCapped,
        filteredOutCount: catalog.filteredOutCount,
        titleMatchSharePct: catalog.titleMatchSharePct,
        keepOffers: catalog.keepOffers,
        multiOfferSkuCount: catalog.multiOfferSkuCount,
        hitsPerPageObserved: catalog.hitsPerPageObserved,
        bsrCoveragePct: catalog.bsrCoveragePct,
        ratedCoveragePct: catalog.ratedCoveragePct,
        startPage: catalog.startPage,
        endPage: catalog.endPage,
        enrichmentSummary: catalog.enrichmentSummary ?? null,
        facetZeroHitHint: catalog.facetZeroHitHint ?? null,
        dataQualitySummary: catalog.dataQualitySummary ?? null,
        dedupeReviewPools: catalog.dedupeReviewPools ?? false,
        reviewPoolDedupeSummary: catalog.reviewPoolDedupeSummary ?? null,
        filters: catalog.filters,
        query: catalog.query,
        sourceType: catalog.sourceType,
        targetKey: catalog.targetKey,
      };
      const { savedTo } = await exportSingleResult(data, args, 'market-summary', 'MarketSummary');
      if (savedTo) data.savedTo = savedTo;
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_new_winners',
  {
    description: 'Find new-arrival breakout products in a category or keyword search using a new_arrivals window, organic dedupe and BSR/rating ranking.',
    inputSchema: {
      slugOrUrl: z.string().optional().describe('Category slug or full Noon category URL (optional when query/keyword is provided)'),
      query: z.string().optional().describe('Keyword search query or Noon search URL containing ?q=...'),
      keyword: z.string().optional().describe('Alias for query'),
      window: z.string().optional().describe('New arrivals window: 7_days, 30_days, 60_days (default 30_days)'),
      minRating: z.coerce.number().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
      ...catalogShape,
    },
  },
  async (args, extra) =>
    toolHandler('new-winners', args, async () => {
      const session = await getSession();
      const target = parseCatalogTarget({
        target: args.slugOrUrl,
        query: args.query,
        keyword: args.keyword,
      });
      const siteKey = args.site || target.inferredSite || undefined;
      const windowName = args.window || '30_days';
      const progressReporter = createMcpProgressReporter(extra);
      const catalog =
        target.sourceType === 'search'
          ? await fetchSearch(
              session,
              catalogOptions(args, {
                site: siteKey,
                query: target.query,
                excludeAds: true,
                dedupe: true,
                newArrivals: windowName,
                onProgress: progressReporter,
              }),
            )
          : await fetchCategory(
              session,
              catalogOptions(args, {
                site: siteKey,
                slugOrUrl: target.slug,
                excludeAds: true,
                dedupe: true,
                newArrivals: windowName,
                onProgress: progressReporter,
              }),
            );
      const winners = findNewWinners(catalog, {
        minRating: args.minRating ?? 0,
        limit: args.limit ?? 25,
      });
      const result = {
        ...winners,
        capturedAtUtc: catalog.capturedAtUtc,
        pagesFetched: catalog.pagesFetched,
        nbPages: catalog.nbPages,
        rawRowCount: catalog.rawRowCount,
        adCount: catalog.adCount,
        adSlotsPresent:
          catalog.adSlotsPresent ?? (catalog.adCount != null ? catalog.adCount > 0 : null),
        organicRawCount: catalog.organicRawCount,
        adSharePct: catalog.adSharePct,
        fulfillment: catalog.fulfillment,
        keepOffers: catalog.keepOffers,
        multiOfferSkuCount: catalog.multiOfferSkuCount,
        hitsPerPageObserved: catalog.hitsPerPageObserved,
        bsrCoveragePct: catalog.bsrCoveragePct,
        ratedCoveragePct: catalog.ratedCoveragePct,
        startPage: catalog.startPage,
        endPage: catalog.endPage,
        enrichmentSummary: catalog.enrichmentSummary ?? null,
        facetZeroHitHint: catalog.facetZeroHitHint ?? null,
        dataQualitySummary: catalog.dataQualitySummary ?? null,
        dedupeReviewPools: catalog.dedupeReviewPools ?? false,
        reviewPoolDedupeSummary: catalog.reviewPoolDedupeSummary ?? null,
      };
      const { data, savedTo } = await truncateListResult(result, 'winners', args, 'new-winners');
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_snapshot_save',
  {
    description: 'Fetch a category (or search) snapshot and persist it atomically into the local node:sqlite time-series database.',
    inputSchema: {
      slugOrUrl: z.string().optional().describe('Category slug or full Noon category URL'),
      target: z.string().optional().describe('Alias for slugOrUrl'),
      query: z.string().optional().describe('If provided, save a keyword search snapshot instead of a category'),
      keyword: z.string().optional().describe('Alias for query'),
      dbPath: z.string().optional(),
      db: z.string().optional(),
      inlineLimit: catalogShape.inlineLimit,
      outPath: catalogShape.outPath,
      format: catalogShape.format,
      replaceSameDay: z
        .boolean()
        .optional()
        .describe('Replace an existing same-day run for the same site/sourceType/targetKey'),
      ...catalogShape,
    },
  },
  async (args, extra) =>
    toolHandler('snapshot save', args, async () => {
      const session = await getSession();
      const target = parseCatalogTarget({
        target: args.slugOrUrl || args.target,
        query: args.query,
        keyword: args.keyword,
      });
      const siteKey = args.site || target.inferredSite || undefined;
      const progressReporter = createMcpProgressReporter(extra);
      const catalog =
        target.sourceType === 'search'
          ? await fetchSearch(
              session,
              catalogOptions(args, { site: siteKey, query: target.query, onProgress: progressReporter }),
            )
          : await fetchCategory(
              session,
              catalogOptions(args, { site: siteKey, slugOrUrl: target.slug, onProgress: progressReporter }),
            );
      const store = new SnapshotStore(args.dbPath || args.db || defaultDbPath());
      try {
        const saved = store.saveSnapshot({
          site: catalog.site,
          currency: catalog.currency,
          sourceType: catalog.sourceType,
          targetKey: catalog.targetKey,
          fulfillmentFilter: catalog.fulfillment,
          params: { ...catalog.filters, fulfillment: catalog.fulfillment, pages: catalog.pagesFetched },
          nbHits: catalog.nbHits,
          nbPages: catalog.nbPages,
          pagesFetched: catalog.pagesFetched,
          items: catalog.items,
          capturedAtUtc: catalog.capturedAtUtc,
          replaceSameDay: Boolean(args.replaceSameDay),
        });
        const data = {
          ...saved,
          site: catalog.site,
          currency: catalog.currency,
          sourceType: catalog.sourceType,
          query: catalog.query,
          targetKey: catalog.targetKey,
          nbHits: catalog.nbHits,
          nbPages: catalog.nbPages,
          pagesFetched: catalog.pagesFetched,
          rawRowCount: catalog.rawRowCount,
          adCount: catalog.adCount,
          adSlotsPresent:
            catalog.adSlotsPresent ?? (catalog.adCount != null ? catalog.adCount > 0 : null),
          savedRowCount: saved.rowCount,
          savedAdCount: saved.adCount,
          fetchedRawRowCount: catalog.rawRowCount,
          fetchedAdCount: catalog.adCount,
          fetchedAdSharePct: catalog.adSharePct,
          keepOffers: catalog.keepOffers,
          multiOfferSkuCount: catalog.multiOfferSkuCount,
          hitsPerPageObserved: catalog.hitsPerPageObserved,
          bsrCoveragePct: catalog.bsrCoveragePct,
          ratedCoveragePct: catalog.ratedCoveragePct,
          startPage: catalog.startPage,
          endPage: catalog.endPage,
          rankBy: catalog.rankBy,
          top: catalog.top,
          enrichmentSummary: catalog.enrichmentSummary ?? null,
          organicRawCount: catalog.organicRawCount,
          adSharePct: catalog.adSharePct,
          pagesCapped: catalog.pagesCapped,
          coveragePct: catalog.coveragePct,
          coverageNote: catalog.coverageNote,
          sweepSorts: catalog.sweepSorts,
          sortsFetched: catalog.sortsFetched,
          sharedReviewPoolGroupCount: catalog.sharedReviewPoolGroupCount,
          sharedReviewPoolSkuCount: catalog.sharedReviewPoolSkuCount,
          filteredOutCount: catalog.filteredOutCount,
          facetZeroHitHint: catalog.facetZeroHitHint ?? null,
          dataQualitySummary: catalog.dataQualitySummary ?? null,
          dedupeReviewPools: catalog.dedupeReviewPools ?? false,
          reviewPoolDedupeSummary: catalog.reviewPoolDedupeSummary ?? null,
          filters: catalog.filters,
          dbPath: store.dbPath,
        };
        let savedTo = null;
        if (args.outPath) {
          const format = guessFormat(args.format, args.outPath);
          const meta = {
            ...buildExportMeta('snapshot save', data, args),
            savedTo: path.resolve(String(args.outPath)),
          };
          const exported = await exportDataToFile(args.outPath, catalog.items, {
            format,
            sheetName: 'Snapshot',
            meta,
            listKey: 'items',
            jsonEnvelope: true,
          });
          savedTo = exported.savedTo;
          data.savedTo = savedTo;
        }
        return { data, metaExtra: { savedTo } };
      } finally {
        store.close();
      }
    }),
);

server.registerTool(
  'noon_snapshot_list',
  {
    description: 'List snapshot runs stored in the local SQLite time-series database.',
    inputSchema: {
      site: z.string().optional(),
      targetKey: z.string().optional(),
      target: z.string().optional(),
      sourceType: z.string().optional(),
      query: z.string().optional().describe('Keyword query; resolves targetKey to normalized search:<keyword>'),
      keyword: z.string().optional().describe('Alias for query'),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      dbPath: z.string().optional(),
      db: z.string().optional(),
    },
  },
  async (args) =>
    toolHandler('snapshot list', args, async () => {
      const store = new SnapshotStore(args.dbPath || args.db || defaultDbPath());
      try {
        const filter = resolveSnapshotFilter(args);
        const snapshots = store.listSnapshots({
          site: args.site,
          targetKey: filter.targetKey,
          sourceType: filter.sourceType,
          limit: args.limit ?? 20,
        });
        const data = { snapshots, runs: snapshots, count: snapshots.length, dbPath: store.dbPath };
        return { data };
      } finally {
        store.close();
      }
    }),
);

server.registerTool(
  'noon_snapshot_diff',
  {
    description: 'Diff two snapshot runs (or the latest two for a site+target), computing new/dropped SKUs, price, BSR, rating velocity, stock and BuyBox seller switches.',
    inputSchema: {
      fromRunId: z.coerce.number().int().optional(),
      toRunId: z.coerce.number().int().optional(),
      site: z.string().optional(),
      targetKey: z.string().optional(),
      target: z.string().optional(),
      sourceType: z.string().optional(),
      query: z.string().optional().describe('Keyword query; resolves targetKey to normalized search:<keyword>'),
      keyword: z.string().optional().describe('Alias for query'),
      dbPath: z.string().optional(),
      db: z.string().optional(),
    },
  },
  async (args) =>
    toolHandler('snapshot diff', args, async () => {
      const store = new SnapshotStore(args.dbPath || args.db || defaultDbPath());
      try {
        const filter = resolveSnapshotFilter(args);
        const data = store.diffSnapshots({
          fromRunId: args.fromRunId,
          toRunId: args.toRunId,
          site: args.site,
          targetKey: filter.targetKey,
          sourceType: filter.sourceType,
        });
        return { data };
      } finally {
        store.close();
      }
    }),
);

server.registerTool(
  'noon_snapshot_history',
  {
    description: 'Return a SKU time-series history (prices/BSR/ratings/stock), first-seen metadata and 90-day unique seller sightings.',
    inputSchema: {
      sku: z.string().optional(),
      skuOrUrl: z.string().optional(),
      site: z.string().optional(),
      days: z.coerce.number().int().min(1).max(3650).optional(),
      dbPath: z.string().optional(),
      db: z.string().optional(),
    },
  },
  async (args) =>
    toolHandler('snapshot history', args, async () => {
      const rawInput = args.sku || args.skuOrUrl;
      if (!rawInput) {
        throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'sku is required for noon_snapshot_history.');
      }
      const normalized = normalizeSkuInput(rawInput);
      const store = new SnapshotStore(args.dbPath || args.db || defaultDbPath());
      try {
        const data = store.getSkuHistory({
          site: args.site || normalized.inferredSite || undefined,
          sku: normalized.sku,
          days: args.days ?? 90,
        });
        return { data };
      } finally {
        store.close();
      }
    }),
);

async function cleanup() {
  if (cleanupDone) return;
  cleanupDone = true;
  const session = sharedSession;
  sharedSession = null;
  sharedSessionPromise = null;
  if (session) {
    try {
      await session.close();
    } catch {
      // ignore
    }
  }
  try {
    await server.close();
  } catch {
    // ignore
  }
}

function scheduleShutdown(delayMs) {
  if (shuttingDown || shutdownTimer) return;
  const delay = Math.max(0, Number(delayMs) || 0);
  if (delay === 0) {
    shuttingDown = true;
    cleanup().finally(() => process.exit(0));
    return;
  }
  shutdownTimer = setTimeout(() => {
    shutdownTimer = null;
    if (shuttingDown) return;
    shuttingDown = true;
    cleanup().finally(() => process.exit(0));
  }, delay);
}

process.on('SIGINT', () => scheduleShutdown(0));
process.on('SIGTERM', () => scheduleShutdown(0));
// Allow any already-buffered JSON-RPC frames to be answered/flushed before exiting on EOF.
process.stdin.on('end', () => scheduleShutdown(200));
process.stdin.on('close', () => scheduleShutdown(200));
process.on('uncaughtException', (err) => {
  diag(`[noon-mcp] uncaughtException: ${err?.stack || err}`);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  diag(`[noon-mcp] unhandledRejection: ${err?.stack || err}`);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  diag(`[noon-mcp] fatal: ${err?.stack || err}`);
  process.exit(1);
});
