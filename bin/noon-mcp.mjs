#!/usr/bin/env node
// Thin stdio MCP server exposing the shared src/core Noon engine.
// stdout is reserved 100% for MCP JSON-RPC frames. ZERO console.log in this process.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { ERROR_CODES, NoonToolError, makeOkEnvelope, makeErrorEnvelope } from '../src/core/errors.mjs';
import { resolveSite, normalizeSkuInput } from '../src/core/site-registry.mjs';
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
  fetchReviews,
} from '../src/core/noon-api.mjs';
import { computeMarketSummary, findNewWinners } from '../src/core/analytics.mjs';
import { SnapshotStore, defaultDbPath } from '../src/core/snapshot-store.mjs';
import { exportDataToFile } from '../src/core/exporters.mjs';

const VERSION = '1.0.0';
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
  if (sharedSession) return sharedSession;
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
  return {
    command,
    site: siteKey,
    currency,
    capturedAtUtc: result?.capturedAtUtc || new Date().toISOString(),
    pagesFetched: result?.pagesFetched ?? null,
    nbHits: result?.nbHits ?? null,
    nbPages: result?.nbPages ?? null,
    rawRowCount: result?.rawRowCount ?? (items ? items.length : null),
    uniqueSkuCount: result?.uniqueSkuCount ?? result?.organicUniqueSkuCount ?? null,
    adCount: result?.adCount ?? null,
    savedTo: extra.savedTo ?? null,
  };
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

async function truncateListResult(result, listKey, args) {
  const inlineLimit = clampInlineLimit(args.inlineLimit);
  const data = { ...result };
  const fullList = Array.isArray(result?.[listKey]) ? result[listKey] : null;
  let savedTo = null;
  if (args.outPath) {
    const format = guessFormat(args.format, args.outPath);
    const exported = await exportDataToFile(args.outPath, fullList || result, {
      format,
      sheetName: listKey === 'reviews' ? 'Reviews' : 'Products',
    });
    savedTo = exported.savedTo;
  }
  if (fullList) {
    data.totalRows = fullList.length;
    data.inlineLimit = inlineLimit;
    data.previewCount = Math.min(fullList.length, inlineLimit);
    data.truncated = fullList.length > inlineLimit;
    data[listKey] = fullList.slice(0, inlineLimit);
  }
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
  pages: z.coerce.number().int().min(1).max(10).optional().describe('Pages to fetch (1..10, default 1)'),
  fulfillment: z.enum(['all', 'rocket', 'express', 'global']).optional().describe('Fulfillment filter (default all)'),
  sort: z.string().optional().describe('Sort: popularity, price_asc, price_desc'),
  newArrivals: z.string().optional().describe('New arrivals window: 7_days, 30_days, 60_days'),
  priceDrop: z.string().optional().describe('Price drop window: 7_days, 30_days, 365_days'),
  brand: z.string().optional(),
  partner: z.string().optional(),
  excludeAds: z.boolean().optional(),
  dedupe: z.boolean().optional(),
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
    newArrivals: args.newArrivals,
    priceDrop: args.priceDrop,
    brand: args.brand,
    partner: args.partner,
    excludeAds: Boolean(args.excludeAds),
    dedupe: Boolean(args.dedupe),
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
      const { data, savedTo } = await truncateListResult(result, 'categories', args);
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
  async (args) =>
    toolHandler('category', args, async () => {
      const session = await getSession();
      const result = await fetchCategory(session, catalogOptions(args, { slugOrUrl: args.slugOrUrl }));
      const { data, savedTo } = await truncateListResult(result, 'items', args);
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_search',
  {
    description: 'Keyword search on a Noon site with filters, ad exclusion/dedupe and optional full-data export.',
    inputSchema: {
      query: z.string().describe('Search keyword'),
      ...catalogShape,
    },
  },
  async (args) =>
    toolHandler('search', args, async () => {
      const session = await getSession();
      const result = await fetchSearch(session, catalogOptions(args, { query: args.query }));
      const { data, savedTo } = await truncateListResult(result, 'items', args);
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_suggest',
  {
    description: 'Fetch real-time Noon search suggestions for a keyword.',
    inputSchema: {
      query: z.string().describe('Search keyword for suggestions'),
      site: z.string().optional(),
    },
  },
  async (args) =>
    toolHandler('suggest', args, async () => {
      const session = await getSession();
      const data = await fetchSuggestions(session, { site: args.site, query: args.query });
      return { data };
    }),
);

server.registerTool(
  'noon_pdp',
  {
    description: 'Load a product detail page and extract JSON-LD specs, offer validity, earliest review date, other offers count and related carousels.',
    inputSchema: {
      skuOrUrl: z.string().describe('Noon SKU or product URL'),
      site: z.string().optional(),
    },
  },
  async (args) =>
    toolHandler('pdp', args, async () => {
      const session = await getSession();
      const data = await fetchPdp(session, { site: args.site, skuOrUrl: args.skuOrUrl });
      return { data };
    }),
);

server.registerTool(
  'noon_reviews',
  {
    description: 'Fetch product reviews (with server translations) and optional AI review summary for a SKU.',
    inputSchema: {
      sku: z.string().describe('Noon SKU'),
      site: z.string().optional(),
      ratings: z.string().optional().describe('Comma-separated ratings, e.g. "1,2,3"'),
      verifiedOnly: z.boolean().optional(),
      sort: z.string().optional().describe('Review sort: time, high, low, helpful (default time)'),
      grouped: z.boolean().optional().describe('Group variant reviews (default true)'),
      withAiSummary: z.boolean().optional(),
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
        ratings: args.ratings,
        verifiedOnly: Boolean(args.verifiedOnly),
        sort: args.sort,
        grouped: args.grouped,
        withAiSummary: Boolean(args.withAiSummary),
      });
      const { data, savedTo } = await truncateListResult(result, 'reviews', args);
      return { data, metaExtra: { savedTo } };
    }),
);

server.registerTool(
  'noon_market_summary',
  {
    description: 'Fetch category pages and compute a market summary: total hits, ad share, brand/seller Top 10 share, price quantiles, fulfillment, BSR, ratings and low stock.',
    inputSchema: {
      slugOrUrl: z.string().describe('Category slug or full Noon category URL'),
      ...catalogShape,
    },
  },
  async (args) =>
    toolHandler('market-summary', args, async () => {
      const session = await getSession();
      const catalog = await fetchCategory(session, catalogOptions(args, { slugOrUrl: args.slugOrUrl }));
      const summary = computeMarketSummary(catalog);
      const data = {
        ...summary,
        capturedAtUtc: catalog.capturedAtUtc,
        nbHits: catalog.nbHits,
        nbPages: catalog.nbPages,
        pagesFetched: catalog.pagesFetched,
        rawRowCount: catalog.rawRowCount,
        adCount: catalog.adCount,
      };
      return { data };
    }),
);

server.registerTool(
  'noon_new_winners',
  {
    description: 'Find new-arrival breakout products in a category using a new_arrivals window, organic dedupe and BSR/rating ranking.',
    inputSchema: {
      slugOrUrl: z.string().describe('Category slug or full Noon category URL'),
      window: z.string().optional().describe('New arrivals window: 7_days, 30_days, 60_days (default 30_days)'),
      minRating: z.coerce.number().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
      ...catalogShape,
    },
  },
  async (args) =>
    toolHandler('new-winners', args, async () => {
      const session = await getSession();
      const windowName = args.window || '30_days';
      const catalog = await fetchCategory(
        session,
        catalogOptions(args, { slugOrUrl: args.slugOrUrl, newArrivals: windowName }),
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
      };
      const { data, savedTo } = await truncateListResult(result, 'winners', args);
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
      dbPath: z.string().optional(),
      db: z.string().optional(),
      inlineLimit: catalogShape.inlineLimit,
      outPath: catalogShape.outPath,
      format: catalogShape.format,
      ...catalogShape,
    },
  },
  async (args) =>
    toolHandler('snapshot save', args, async () => {
      const session = await getSession();
      const target = args.slugOrUrl || args.target;
      if (!target && !args.query) {
        throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'slugOrUrl (or query) is required for noon_snapshot_save.');
      }
      let catalog;
      if (args.query) {
        catalog = await fetchSearch(session, catalogOptions(args, { query: args.query }));
      } else {
        catalog = await fetchCategory(session, catalogOptions(args, { slugOrUrl: target }));
      }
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
        });
        const data = {
          ...saved,
          site: catalog.site,
          currency: catalog.currency,
          targetKey: catalog.targetKey,
          nbHits: catalog.nbHits,
          nbPages: catalog.nbPages,
          pagesFetched: catalog.pagesFetched,
          rawRowCount: catalog.rawRowCount,
          adCount: catalog.adCount,
          dbPath: store.dbPath,
        };
        return { data };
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
      limit: z.coerce.number().int().min(1).max(500).optional(),
      dbPath: z.string().optional(),
      db: z.string().optional(),
    },
  },
  async (args) =>
    toolHandler('snapshot list', args, async () => {
      const store = new SnapshotStore(args.dbPath || args.db || defaultDbPath());
      try {
        const snapshots = store.listSnapshots({
          site: args.site,
          targetKey: args.targetKey || args.target,
          sourceType: args.sourceType,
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
      dbPath: z.string().optional(),
      db: z.string().optional(),
    },
  },
  async (args) =>
    toolHandler('snapshot diff', args, async () => {
      const store = new SnapshotStore(args.dbPath || args.db || defaultDbPath());
      try {
        const data = store.diffSnapshots({
          fromRunId: args.fromRunId,
          toRunId: args.toRunId,
          site: args.site,
          targetKey: args.targetKey || args.target,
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
