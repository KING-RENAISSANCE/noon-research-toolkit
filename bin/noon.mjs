#!/usr/bin/env node
// Noon CLI entry point. All commands emit a single JSON envelope on stdout.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { ERROR_CODES, NoonToolError, makeOkEnvelope, makeErrorEnvelope } from '../src/core/errors.mjs';
import {
  resolveSite,
  normalizeSearchTargetKey,
  parseCatalogTarget,
  parseSearchInput,
} from '../src/core/site-registry.mjs';
import {
  DEFAULT_ISOLATED_PORT,
  startManagedBrowser,
  getManagedBrowserStatus,
  stopManagedBrowser,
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
import { exportDataToFile } from '../src/core/exporters.mjs';
import { downloadProductImages } from '../src/core/image-downloader.mjs';
import { fetchFxRate } from '../src/core/fx.mjs';

const packagePath = fileURLToPath(new URL('../package.json', import.meta.url));
let packageVersion = '1.7.1';
try {
  packageVersion = JSON.parse(fs.readFileSync(packagePath, 'utf8')).version || packageVersion;
} catch {
  // keep fallback
}

const USAGE = `noon — Noon multi-site market research CLI

Usage:
  noon browser start|status|stop [--cdp-port 9333] [--chrome-path <path>]
  noon doctor [--site uae-en]
  noon categories [--site uae-en] [--query <keyword>]
  noon category <slug-or-url> [--site uae-en] [--pages 1..50] [--start-page <n>] [--fulfillment all|rocket|express|global]
       [--sort popularity|price_asc|price_desc] [--new-arrivals 7_days|30_days|60_days]
       [--price-drop 7_days|30_days|365_days] [--brand <b>] [--partner <p>]
       [--title-include <regex>] [--title-exclude <regex>] [--exact-title <terms>]
       [--sweep-sorts] [--sorts popularity,price_asc,price_desc,new_arrivals]
       [--facet <code>=<value>]... [--brand-aliases <json-or-file>]
       [--enrich-pdp] [--enrich-pdp-limit 1..200] [--enrich-pdp-all] [--enrich-pdp-after-rank]
       [--exclude-ads] [--dedupe] [--keep-offers] [--dedupe-review-pools] [--list-facets]
       [--rank-by rating_count|rating_value|bsr|effective_price_asc|effective_price_desc|discount_pct] [--top <n>]
       [--format json|csv|xlsx] [--out <file>]
  noon search <query-or-search-url> [same filters/export flags as category]
  noon suggest <query> [--site uae-en] [--no-fallback]
  noon pdp <sku> [--site uae-en] [--fast|--ssr|--no-carousels] [--mode auto|api|ssr]
       [--with-carousels] [--format json|csv|xlsx] [--out <file>]
  noon pdp --batch <file> [--skus s1,s2] [--checkpoint <jsonl>] [--no-resume] [--out <file>]
       [--site uae-en] [--mode api|ssr|auto] [--brand-aliases <json-or-file>] [--format json|csv|xlsx]
  noon images <input-file> --out-dir <dir> [--limit N] [--interval-ms 300] [--overwrite]
       [--all-images] [--embed-xlsx <out.xlsx>] [--proxy <url>]
  noon reviews <sku> [--site uae-en] [--mode full|images] [--page <n>] [--pages 1..20] [--all-pages]
       [--ratings 1,2,3] [--verified] [--images-only] [--sort time|high|low|helpful]
       [--grouped|--no-grouped] [--with-ai-summary] [--with-earliest] [--format json|csv|xlsx] [--out <file>]
  noon reviews --batch <file> [--skus s1,s2] [--site uae-en] [--mode full|images]
       [--page <n>] [--pages 1..20] [--all-pages] [--grouped|--no-grouped]
       [--ratings 1,2,3] [--verified] [--images-only] [--sort time|high|low|helpful]
       [--with-ai-summary] [--with-earliest] [--checkpoint <jsonl>] [--no-resume] [--format json|csv|xlsx] [--out <file>]
  noon fx [pair] [--pair AED/CNY] [--base AED] [--quote CNY] [--site uae-en]
       [--source auto|boc|jsdelivr] [--quote-type spot_sell|spot_buy|boc_conversion|cash_sell|cash_buy]
       [--proxy <url>] [--format json|csv|xlsx] [--out <file>]
  noon market-summary [slug-or-url] [--query <keyword>] [--keyword <keyword>] [--site uae-en]
       [--pages 1..50] [--start-page <n>] [--exact-title <terms>] [--title-include <regex>] [--title-exclude <regex>]
       [--facet <code>=<value>]... [--brand-aliases <json-or-file>] [--enrich-pdp] [--enrich-pdp-limit 1..200] [--enrich-pdp-all] [--enrich-pdp-after-rank]
       [--dedupe-review-pools] [--list-facets]
       [--format json|csv|xlsx] [--out <file>]
  noon new-winners [slug-or-url] [--query <keyword>] [--keyword <keyword>] [--site uae-en]
       [--window 30_days] [--min-rating 0] [--limit 25] [--title-include <regex>] [--title-exclude <regex>]
       [--facet <code>=<value>]... [--brand-aliases <json-or-file>] [--enrich-pdp] [--enrich-pdp-limit 1..200] [--enrich-pdp-all] [--enrich-pdp-after-rank]
       [--dedupe-review-pools] [--list-facets]
  noon snapshot save [slug-or-url] [--query <keyword>] [--keyword <keyword>] [--site uae-en] [--pages 1..50] [--db <sqlite>]
       [--replace-today] [--keep-offers] [--rank-by <metric>] [--top <n>]
       [--facet <code>=<value>]... [--brand-aliases <json-or-file>] [--enrich-pdp] [--enrich-pdp-limit 1..200] [--enrich-pdp-all] [--enrich-pdp-after-rank]
       [--dedupe-review-pools] [--list-facets]
  noon snapshot list [--site <site>] [--target <target>] [--query <keyword>] [--keyword <keyword>]
       [--source-type category|search] [--limit 20] [--db <sqlite>] [--format json|csv|xlsx] [--out <file>]
  noon snapshot diff [--from <runId>] [--to <runId>] [--site <site>] [--target <target>]
       [--query <keyword>] [--keyword <keyword>] [--source-type category|search] [--db <sqlite>] [--out <file>]
  noon snapshot history <sku> [--site <site>] [--days 90] [--db <sqlite>]

Global options:
  --site <uae-en|uae-ar|saudi-en|saudi-ar|egypt-en>
  --cdp-port <port> --cdp-ws <ws://127.0.0.1:...> --attach-default --no-auto-launch
  --db <sqlite-path> --format json|csv|xlsx --out <path> --json-array --quiet
  --help --version

Exit code is non-zero when the JSON envelope has ok=false.`;

const PARSE_OPTIONS = {
  site: { type: 'string' },
  'cdp-port': { type: 'string' },
  'cdp-ws': { type: 'string' },
  'attach-default': { type: 'boolean' },
  'no-auto-launch': { type: 'boolean' },
  db: { type: 'string' },
  format: { type: 'string' },
  out: { type: 'string' },
  quiet: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  query: { type: 'string' },
  pages: { type: 'string' },
  fulfillment: { type: 'string' },
  sort: { type: 'string' },
  'new-arrivals': { type: 'string' },
  'price-drop': { type: 'string' },
  brand: { type: 'string' },
  partner: { type: 'string' },
  'exclude-ads': { type: 'boolean' },
  dedupe: { type: 'boolean' },
  'keep-offers': { type: 'boolean' },
  'rank-by': { type: 'string' },
  top: { type: 'string' },
  'replace-today': { type: 'boolean' },
  window: { type: 'string' },
  ratings: { type: 'string' },
  verified: { type: 'boolean' },
  grouped: { type: 'boolean' },
  'with-ai-summary': { type: 'boolean' },
  'with-earliest': { type: 'boolean' },
  from: { type: 'string' },
  to: { type: 'string' },
  limit: { type: 'string' },
  days: { type: 'string' },
  target: { type: 'string' },
  'min-rating': { type: 'string' },
  'chrome-path': { type: 'string' },
  'start-url': { type: 'string' },
  timeout: { type: 'string' },
  keyword: { type: 'string' },
  'title-include': { type: 'string' },
  'title-exclude': { type: 'string' },
  'exact-title': { type: 'string' },
  'enrich-pdp': { type: 'boolean' },
  'enrich-pdp-limit': { type: 'string' },
  'enrich-pdp-all': { type: 'boolean' },
  'enrich-pdp-missing-only': { type: 'boolean' },
  'enrich-pdp-after-rank': { type: 'boolean' },
  'dedupe-review-pools': { type: 'boolean' },
  'list-facets': { type: 'boolean' },
  facet: { type: 'string', multiple: true },
  'brand-aliases': { type: 'string' },
  'start-page': { type: 'string' },
  'out-dir': { type: 'string' },
  'interval-ms': { type: 'string' },
  overwrite: { type: 'boolean' },
  'all-images': { type: 'boolean' },
  'embed-xlsx': { type: 'string' },
  proxy: { type: 'string' },
  'no-fallback': { type: 'boolean' },
  'json-array': { type: 'boolean' },
  'source-type': { type: 'string' },
  'sweep-sorts': { type: 'boolean' },
  sorts: { type: 'string' },
  batch: { type: 'string' },
  skus: { type: 'string' },
  checkpoint: { type: 'string' },
  'no-resume': { type: 'boolean' },
  mode: { type: 'string' },
  fast: { type: 'boolean' },
  ssr: { type: 'boolean' },
  'with-carousels': { type: 'boolean' },
  'no-carousels': { type: 'boolean' },
  page: { type: 'string' },
  'all-pages': { type: 'boolean' },
  'no-grouped': { type: 'boolean' },
  'images-only': { type: 'boolean' },
  pair: { type: 'string' },
  base: { type: 'string' },
  quote: { type: 'string' },
  source: { type: 'string' },
  'quote-type': { type: 'string' },
};

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function createCliProgressReporter(label, { quiet = false, every = 5 } = {}) {
  if (quiet) return null;
  return (evt) => {
    try {
      if (!evt || typeof evt !== 'object') return;
      const completed = Number(evt.completed ?? 0);
      const total = Number(evt.total ?? 0);
      const everyN = Number(every) > 0 ? Number(every) : 5;
      if (!(completed % everyN === 0 || completed === total)) return;
      const succeeded = evt.succeeded ?? 0;
      const resumed = evt.resumed ?? 0;
      const failed = evt.failed ?? 0;
      const elapsedMs = Number(evt.elapsedMs ?? 0);
      process.stderr.write(
        `[noon ${label}] ${completed}/${total} ok=${succeeded} resumed=${resumed} failed=${failed}${evt.sku ? ` sku=${evt.sku}` : ''} (${(elapsedMs / 1000).toFixed(1)}s)\n`,
      );
    } catch {
      // progress output must never break the command
    }
  };
}

function parseNumberOption(value, name) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, `Option --${name} must be a number (got "${value}").`);
  }
  return n;
}

function buildCdpOptions(opts) {
  const cdp = {};
  if (opts['cdp-ws']) cdp.ws = opts['cdp-ws'];
  const port = parseNumberOption(opts['cdp-port'], 'cdp-port');
  if (port !== undefined) cdp.port = port;
  if (opts['attach-default']) cdp.attachDefault = true;
  if (opts['no-auto-launch']) cdp.autoLaunch = false;
  const timeout = parseNumberOption(opts.timeout, 'timeout');
  if (timeout !== undefined) cdp.navigationTimeoutMs = timeout;
  return cdp;
}

function resolveFormat(opts, outPath) {
  if (opts.format) {
    const fmt = String(opts.format).toLowerCase();
    if (!['json', 'csv', 'xlsx'].includes(fmt)) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, `Unsupported --format "${opts.format}". Use json, csv, or xlsx.`);
    }
    return fmt;
  }
  if (outPath) {
    const ext = path.extname(outPath).toLowerCase().replace(/^\./, '');
    if (ext === 'csv' || ext === 'xlsx' || ext === 'json') return ext;
  }
  return 'json';
}

function makeMeta(command, result, opts, extra = {}) {
  let siteKey = result?.site || opts.site || 'uae-en';
  let currency = result?.currency || null;
  try {
    const siteConfig = resolveSite(siteKey);
    siteKey = siteConfig.site;
    currency = currency || siteConfig.currency;
  } catch {
    // leave raw values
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

async function maybeExport(opts, result, rows, sheetName, exportOptions = {}) {
  const outPath = opts.out;
  const format = resolveFormat(opts, outPath);
  if (format !== 'json' && !outPath) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `--format ${format} requires --out <file path>.`,
    );
  }
  if (!outPath) return { savedTo: null };
  const command = exportOptions.command || sheetName || 'export';
  const listKey = Object.prototype.hasOwnProperty.call(exportOptions, 'listKey')
    ? exportOptions.listKey
    : 'items';
  const savedTarget = path.resolve(String(outPath));
  const meta = makeMeta(command, result, opts, { savedTo: savedTarget });
  const exported = await exportDataToFile(outPath, rows ?? result, {
    format,
    sheetName,
    meta,
    listKey,
    jsonEnvelope: !opts['json-array'],
    rawData: exportOptions.rawData ?? null,
  });
  return { savedTo: exported.savedTo };
}

async function withSession(opts, fn) {
  const session = new NoonSession({ cdpOptions: buildCdpOptions(opts), persistentTab: false });
  await session.connect();
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

function getCatalogOptions(opts, positionalSlug, siteKey) {
  return {
    site: siteKey ?? opts.site,
    slugOrUrl: positionalSlug,
    pages: parseNumberOption(opts.pages, 'pages') ?? 1,
    fulfillment: opts.fulfillment || 'all',
    sort: opts.sort,
    newArrivals: opts['new-arrivals'],
    priceDrop: opts['price-drop'],
    brand: opts.brand,
    partner: opts.partner,
    excludeAds: Boolean(opts['exclude-ads']),
    dedupe: Boolean(opts.dedupe),
    keepOffers: Boolean(opts['keep-offers']),
    rankBy: opts['rank-by'],
    top: parseNumberOption(opts.top, 'top'),
    titleInclude: opts['title-include'],
    titleExclude: opts['title-exclude'],
    exactTitle: opts['exact-title'],
    startPage: parseNumberOption(opts['start-page'], 'start-page'),
    sweepSorts: Boolean(opts['sweep-sorts']),
    sorts: opts.sorts,
    facets: opts.facet,
    brandAliases: opts['brand-aliases'],
    enrichPdp: Boolean(opts['enrich-pdp']),
    enrichPdpLimit: parseNumberOption(opts['enrich-pdp-limit'], 'enrich-pdp-limit'),
    enrichPdpMissingOnly: opts['enrich-pdp-all'] ? false : true,
    enrichPdpAfterRank: Boolean(opts['enrich-pdp-after-rank']),
    dedupeReviewPools: Boolean(opts['dedupe-review-pools']),
    listFacets: Boolean(opts['list-facets']),
    onProgress: opts['enrich-pdp']
      ? createCliProgressReporter('enrich-pdp', { quiet: Boolean(opts.quiet) })
      : undefined,
  };
}

async function exportPdpBatchResult(opts, result, command = 'pdp batch') {
  const outPath = opts.out;
  const format = resolveFormat(opts, outPath);
  if (format !== 'json' && !outPath) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `--format ${format} requires --out <file path>.`,
    );
  }
  if (!outPath) return { savedTo: null };
  const savedTarget = path.resolve(String(outPath));
  const meta = makeMeta(command, result, opts, { savedTo: savedTarget });
  if (format === 'json') {
    await fs.promises.mkdir(path.dirname(savedTarget), { recursive: true });
    if (opts['json-array']) {
      await fs.promises.writeFile(
        savedTarget,
        JSON.stringify(result.rows ?? [], null, 2),
        'utf8',
      );
    } else {
      await fs.promises.writeFile(
        savedTarget,
        JSON.stringify(
          {
            meta,
            rows: result.rows ?? [],
            specRowCount: (result.specRows ?? []).length,
            offerRowCount: (result.offerRows ?? []).length,
          },
          null,
          2,
        ),
        'utf8',
      );
    }
    return { savedTo: savedTarget };
  }
  if (format === 'csv') {
    const exported = await exportDataToFile(outPath, result.rows ?? [], {
      format,
      sheetName: 'Products',
      meta,
    });
    return { savedTo: exported.savedTo };
  }
  const exported = await exportDataToFile(outPath, result.rows ?? [], {
    format,
    sheetName: 'Products',
    extraSheets: [
      { name: 'Specifications', rows: result.specRows ?? [] },
      { name: 'Offers', rows: result.offerRows ?? [] },
    ],
    meta,
  });
  return { savedTo: exported.savedTo };
}

async function exportReviewsBatchResult(opts, result, command = 'reviews batch') {
  const outPath = opts.out;
  const format = resolveFormat(opts, outPath);
  if (format !== 'json' && !outPath) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `--format ${format} requires --out <file path>.`,
    );
  }
  if (!outPath) return { savedTo: null };
  const savedTarget = path.resolve(String(outPath));
  const meta = {
    ...makeMeta(command, result, opts, { savedTo: savedTarget }),
    summaryRowCount: (result.summaryRows ?? []).length,
    reviewRowCount: (result.reviewRows ?? []).length,
  };
  if (format === 'json') {
    await fs.promises.mkdir(path.dirname(savedTarget), { recursive: true });
    if (opts['json-array']) {
      await fs.promises.writeFile(
        savedTarget,
        JSON.stringify(result.summaryRows ?? [], null, 2),
        'utf8',
      );
    } else {
      await fs.promises.writeFile(
        savedTarget,
        JSON.stringify(
          {
            meta,
            summaryRows: result.summaryRows ?? [],
            reviewRows: result.reviewRows ?? [],
            reviewRowCount: (result.reviewRows ?? []).length,
          },
          null,
          2,
        ),
        'utf8',
      );
    }
    return { savedTo: savedTarget };
  }
  if (format === 'csv') {
    const exported = await exportDataToFile(outPath, result.summaryRows ?? [], {
      format,
      sheetName: 'Summary',
      meta,
    });
    return { savedTo: exported.savedTo };
  }
  const exported = await exportDataToFile(outPath, result.summaryRows ?? [], {
    format,
    sheetName: 'Summary',
    extraSheets: [{ name: 'Reviews', rows: result.reviewRows ?? [] }],
    meta,
  });
  return { savedTo: exported.savedTo };
}

function validateReviewsCliOptions(opts) {
  const mode = String(opts.mode ?? 'full').trim().toLowerCase() || 'full';
  if (!['full', 'auto', 'ssr', 'images'].includes(mode)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid reviews mode "${opts.mode}". Use full or images.`,
      'Pass --mode full|images (auto/ssr are accepted as aliases for full).',
    );
  }
  const page = parseNumberOption(opts.page, 'page');
  if (page !== undefined && (!Number.isInteger(page) || page < 1)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid review page "${opts.page}". Must be an integer >= 1.`,
    );
  }
  const pages = parseNumberOption(opts.pages, 'pages');
  if (pages !== undefined && (!Number.isInteger(pages) || pages < 1 || pages > 20)) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid review pages "${opts.pages}". Must be an integer between 1 and 20.`,
      'Pass --pages 1..20 (or --all-pages to fetch up to 20 pages and stop early at the last page).',
    );
  }
  return { mode, page, pages };
}

function resolveSnapshotTargetFilter(opts) {
  const rawQuery = opts.query || opts.keyword;
  let targetKey = opts.target || null;
  let sourceType = opts['source-type'] || null;
  if (rawQuery) {
    targetKey = normalizeSearchTargetKey(rawQuery);
    sourceType = sourceType || 'search';
  } else if (targetKey && String(targetKey).startsWith('search:')) {
    targetKey = normalizeSearchTargetKey(targetKey);
  }
  return { targetKey, sourceType };
}

async function runCommand(opts, positionals) {
  const command = positionals[0];
  if (!command) {
    return {
      envelope: makeOkEnvelope(
        makeMeta('help', null, opts),
        { version: packageVersion, usage: USAGE, commands: [
          'browser start|status|stop', 'doctor', 'categories', 'category', 'search', 'suggest',
          'pdp', 'images', 'reviews', 'fx', 'market-summary', 'new-winners',
          'snapshot save|list|diff|history',
        ] },
      ),
      exitCode: 0,
    };
  }

  if (command === 'browser') {
    const sub = positionals[1];
    if (sub === 'start') {
      const port = parseNumberOption(opts['cdp-port'], 'cdp-port') ?? DEFAULT_ISOLATED_PORT;
      const data = await startManagedBrowser({
        port,
        chromePath: opts['chrome-path'],
        startUrl: opts['start-url'],
        timeoutMs: parseNumberOption(opts.timeout, 'timeout'),
      });
      return { envelope: makeOkEnvelope(makeMeta('browser start', data, opts), data), exitCode: 0 };
    }
    if (sub === 'status') {
      const port = parseNumberOption(opts['cdp-port'], 'cdp-port') ?? DEFAULT_ISOLATED_PORT;
      const data = await getManagedBrowserStatus({ port });
      return { envelope: makeOkEnvelope(makeMeta('browser status', data, opts), data), exitCode: 0 };
    }
    if (sub === 'stop') {
      const port = parseNumberOption(opts['cdp-port'], 'cdp-port') ?? DEFAULT_ISOLATED_PORT;
      const data = await stopManagedBrowser({ port });
      return { envelope: makeOkEnvelope(makeMeta('browser stop', data, opts), data), exitCode: 0 };
    }
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon browser start|status|stop');
  }

  if (command === 'snapshot') {
    const sub = positionals[1];
    const dbPath = opts.db || defaultDbPath();
    if (sub === 'list') {
      const store = new SnapshotStore(dbPath);
      try {
        const limit = parseNumberOption(opts.limit, 'limit') ?? 20;
        const snapshotFilter = resolveSnapshotTargetFilter(opts);
        const snapshots = store.listSnapshots({
          site: opts.site,
          targetKey: snapshotFilter.targetKey,
          sourceType: snapshotFilter.sourceType,
          limit,
        });
        const result = { snapshots, runs: snapshots, count: snapshots.length, dbPath: store.dbPath };
        const exported = await maybeExport(opts, result, snapshots, 'Snapshots', {
          command: 'snapshot list',
          listKey: 'snapshots',
        });
        const meta = makeMeta('snapshot list', result, opts, exported);
        return { envelope: makeOkEnvelope(meta, { ...result, savedTo: exported.savedTo }), exitCode: 0 };
      } finally {
        store.close();
      }
    }
    if (sub === 'diff') {
      const store = new SnapshotStore(dbPath);
      try {
        const fromRunId = parseNumberOption(opts.from, 'from');
        const toRunId = parseNumberOption(opts.to, 'to');
        const snapshotFilter = resolveSnapshotTargetFilter(opts);
        const result = store.diffSnapshots({
          fromRunId,
          toRunId,
          site: opts.site,
          targetKey: snapshotFilter.targetKey,
          sourceType: snapshotFilter.sourceType,
        });
        const exported = await maybeExport(opts, result, [result], 'Diff', {
          command: 'snapshot diff',
          listKey: null,
          rawData: result,
        });
        const meta = makeMeta('snapshot diff', result, opts, exported);
        return { envelope: makeOkEnvelope(meta, result), exitCode: 0 };
      } finally {
        store.close();
      }
    }
    if (sub === 'history') {
      const sku = positionals[2];
      if (!sku) {
        throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon snapshot history <sku> [--site <site>] [--days 90]');
      }
      const store = new SnapshotStore(dbPath);
      try {
        const days = parseNumberOption(opts.days, 'days') ?? 90;
        const result = store.getSkuHistory({ site: opts.site, sku, days });
        const exported = await maybeExport(opts, result, result.snapshots, 'SkuHistory', {
          command: 'snapshot history',
          listKey: 'snapshots',
        });
        const meta = makeMeta('snapshot history', result, opts, exported);
        return { envelope: makeOkEnvelope(meta, result), exitCode: 0 };
      } finally {
        store.close();
      }
    }
    if (sub === 'save') {
      const target = parseCatalogTarget({
        target: positionals[2],
        query: opts.query,
        keyword: opts.keyword,
      });
      let savedItems = [];
      const result = await withSession(opts, async (session) => {
        const siteKey = opts.site || target.inferredSite || undefined;
        const catalog =
          target.sourceType === 'search'
            ? await fetchSearch(session, {
                ...getCatalogOptions(opts, target.query, siteKey),
                query: target.query,
              })
            : await fetchCategory(session, getCatalogOptions(opts, target.slug, siteKey));
        savedItems = catalog.items;
        const store = new SnapshotStore(dbPath);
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
            replaceSameDay: Boolean(opts['replace-today']),
          });
          return {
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
        } finally {
          store.close();
        }
      });
      const exported = await maybeExport(opts, result, savedItems, 'Snapshot', {
        command: 'snapshot save',
        listKey: 'items',
      });
      const meta = makeMeta('snapshot save', result, opts, exported);
      return { envelope: makeOkEnvelope(meta, result), exitCode: 0 };
    }
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon snapshot save|list|diff|history');
  }

  if (command === 'doctor') {
    const result = await withSession(opts, (session) =>
      runDoctor(session, { site: opts.site, dbPath: opts.db || defaultDbPath() }),
    );
    const exported = await maybeExport(opts, result, [result], 'Doctor', {
      command: 'doctor',
      listKey: null,
      rawData: result,
    });
    return { envelope: makeOkEnvelope(makeMeta('doctor', result, opts, exported), result), exitCode: 0 };
  }

  if (command === 'categories') {
    const result = await withSession(opts, (session) =>
      fetchCategories(session, { site: opts.site, query: opts.query }),
    );
    const exported = await maybeExport(opts, result, result.categories, 'Categories', {
      command: 'categories',
      listKey: 'categories',
    });
    const meta = makeMeta('categories', result, opts, exported);
    return { envelope: makeOkEnvelope(meta, result), exitCode: 0 };
  }

  if (command === 'category') {
    const slug = positionals[1];
    if (!slug) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon category <slug-or-url> [--site <site>]');
    }
    const result = await withSession(opts, (session) =>
      fetchCategory(session, getCatalogOptions(opts, slug)),
    );
    const exported = await maybeExport(opts, result, result.items, 'Products', {
      command: 'category',
      listKey: 'items',
    });
    const meta = makeMeta('category', result, opts, exported);
    return { envelope: makeOkEnvelope(meta, { ...result, savedTo: exported.savedTo }), exitCode: 0 };
  }

  if (command === 'search') {
    const rawInput = positionals[1] ?? opts.query ?? opts.keyword;
    if (!rawInput) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon search <query-or-search-url> [--site <site>]');
    }
    const parsedInput = parseSearchInput(rawInput);
    const siteKey = opts.site || parsedInput.inferredSite || undefined;
    const result = await withSession(opts, (session) =>
      fetchSearch(session, {
        ...getCatalogOptions(opts, parsedInput.query, siteKey),
        query: parsedInput.query,
      }),
    );
    const exported = await maybeExport(opts, result, result.items, 'Products', {
      command: 'search',
      listKey: 'items',
    });
    const meta = makeMeta('search', result, opts, exported);
    return { envelope: makeOkEnvelope(meta, { ...result, savedTo: exported.savedTo }), exitCode: 0 };
  }

  if (command === 'suggest') {
    const query = positionals[1] ?? opts.query ?? opts.keyword;
    if (!query) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon suggest <query> [--site <site>]');
    }
    const result = await withSession(opts, (session) =>
      fetchSuggestions(session, {
        site: opts.site,
        query,
        fallback: !opts['no-fallback'],
      }),
    );
    const suggestRows = result.suggestions.length
      ? result.suggestions.map((s) => ({ query: s, isFallback: false }))
      : (result.fallbackSuggestions || []).map((s) => ({
          query: s,
          isFallback: true,
          fallbackQuery: result.fallbackQuery || null,
        }));
    const exported = await maybeExport(opts, result, suggestRows, 'Suggestions', {
      command: 'suggest',
      listKey: null,
      rawData: result,
    });
    return { envelope: makeOkEnvelope(makeMeta('suggest', result, opts, exported), result), exitCode: 0 };
  }

  if (command === 'pdp') {
    if (opts.batch || opts.skus) {
      const checkpointPath =
        opts.checkpoint || (opts.out ? `${path.resolve(String(opts.out))}.checkpoint.jsonl` : null);
      const batchMode = opts.ssr ? 'ssr' : opts.fast ? 'api' : opts.mode || 'api';
      const withCarousels = Boolean(opts['with-carousels']) && !opts['no-carousels'];
      let batchResult;
      try {
        batchResult = await withSession(opts, (session) =>
          fetchPdpBatch(session, {
            site: opts.site,
            skus: opts.skus,
            inputPath: opts.batch,
            mode: batchMode,
            withCarousels,
            checkpointPath,
            resume: !opts['no-resume'],
            brandAliases: opts['brand-aliases'],
            onProgress: createCliProgressReporter('pdp-batch', {
              quiet: Boolean(opts.quiet),
            }),
          }),
        );
      } catch (err) {
        const partial = err?.details?.partialResult;
        if (
          err instanceof NoonToolError &&
          err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED &&
          partial
        ) {
          let savedTo = null;
          if (opts.out && Array.isArray(partial.rows) && partial.rows.length > 0) {
            const exported = await exportPdpBatchResult(opts, partial, 'pdp batch');
            savedTo = exported.savedTo;
          }
          throw new NoonToolError(err.code, err.message, err.remediation, {
            ...(err.details && typeof err.details === 'object' ? err.details : {}),
            savedTo,
            checkpointPath: partial.checkpointPath ?? checkpointPath,
          });
        }
        throw err;
      }
      const exported = await exportPdpBatchResult(opts, batchResult, 'pdp batch');
      const meta = makeMeta('pdp batch', batchResult, opts, exported);
      return {
        envelope: makeOkEnvelope(
          meta,
          exported.savedTo ? { ...batchResult, savedTo: exported.savedTo } : batchResult,
        ),
        exitCode: 0,
      };
    }
    const skuOrUrl = positionals[1];
    if (!skuOrUrl) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        'Usage: noon pdp <sku-or-url> [--site <site>] [--fast|--ssr] or noon pdp --batch <file>',
      );
    }
    const mode = opts.ssr ? 'ssr' : opts.fast ? 'api' : opts.mode || 'auto';
    const withCarousels = opts['no-carousels'] ? false : true;
    const result = await withSession(opts, (session) =>
      fetchPdp(session, { site: opts.site, skuOrUrl, mode, withCarousels }),
    );
    const exported = await maybeExport(opts, result, [result], 'PDP', {
      command: 'pdp',
      listKey: null,
      rawData: result,
    });
    const meta = makeMeta('pdp', result, opts, exported);
    return {
      envelope: makeOkEnvelope(
        meta,
        exported.savedTo ? { ...result, savedTo: exported.savedTo } : result,
      ),
      exitCode: 0,
    };
  }

  if (command === 'images') {
    const inputFile = positionals[1];
    if (!inputFile) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        'Usage: noon images <input-file> --out-dir <dir> [--limit N] [--interval-ms 300] [--overwrite] [--all-images] [--embed-xlsx <out.xlsx>] [--proxy <url>]',
      );
    }
    const outDir = opts['out-dir'];
    if (!outDir) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        'Usage: noon images <input-file> --out-dir <dir> [--limit N] [--interval-ms 300] [--overwrite] [--all-images] [--embed-xlsx <out.xlsx>] [--proxy <url>]',
      );
    }
    const intervalRaw = parseNumberOption(opts['interval-ms'], 'interval-ms');
    const limitRaw = parseNumberOption(opts.limit, 'limit');
    const result = await downloadProductImages({
      inputPath: inputFile,
      outDir,
      limit: limitRaw,
      intervalMs: intervalRaw ?? 300,
      overwrite: Boolean(opts.overwrite),
      allImages: Boolean(opts['all-images']),
      embedXlsxPath: opts['embed-xlsx'] || null,
      proxyUrl: opts.proxy || undefined,
      onProgress: createCliProgressReporter('images', { quiet: Boolean(opts.quiet) }),
    });
    const meta = makeMeta('images', result, opts, { savedTo: result.manifestPath ?? null });
    return { envelope: makeOkEnvelope(meta, result), exitCode: 0 };
  }

  if (command === 'reviews') {
    const groupedOpt = opts['no-grouped'] ? false : opts.grouped ? true : undefined;
    const validated = validateReviewsCliOptions(opts);
    if (opts.batch || opts.skus) {
      const checkpointPath =
        opts.checkpoint ||
        (opts.out ? `${path.resolve(String(opts.out))}.checkpoint.jsonl` : null);
      let batchResult;
      try {
        batchResult = await withSession(opts, (session) =>
          fetchReviewsBatch(session, {
            site: opts.site,
            skus: opts.skus,
            inputPath: opts.batch,
            mode: validated.mode,
            grouped: groupedOpt,
            page: validated.page,
            pages: validated.pages,
            allPages: Boolean(opts['all-pages']),
            ratings: opts.ratings,
            verifiedOnly: Boolean(opts.verified),
            imagesOnly: Boolean(opts['images-only']),
            sort: opts.sort,
            withAiSummary: Boolean(opts['with-ai-summary']),
            withEarliest: Boolean(opts['with-earliest']),
            checkpointPath,
            resume: !opts['no-resume'],
            onProgress: createCliProgressReporter('reviews-batch', {
              quiet: Boolean(opts.quiet),
            }),
          }),
        );
      } catch (err) {
        const partial = err?.details?.partialResult;
        if (
          err instanceof NoonToolError &&
          err.code === ERROR_CODES.WAF_OR_CAPTCHA_BLOCKED &&
          partial
        ) {
          let savedTo = null;
          if (
            opts.out &&
            ((partial.summaryRows?.length ?? 0) > 0 || (partial.reviewRows?.length ?? 0) > 0)
          ) {
            const exported = await exportReviewsBatchResult(opts, partial, 'reviews batch');
            savedTo = exported.savedTo;
          }
          throw new NoonToolError(err.code, err.message, err.remediation, {
            ...(err.details && typeof err.details === 'object' ? err.details : {}),
            savedTo,
            checkpointPath: partial.checkpointPath ?? checkpointPath,
          });
        }
        throw err;
      }
      const exported = await exportReviewsBatchResult(opts, batchResult, 'reviews batch');
      const meta = makeMeta('reviews batch', batchResult, opts, exported);
      meta.summaryRowCount = (batchResult.summaryRows ?? []).length;
      meta.reviewRowCount = (batchResult.reviewRows ?? []).length;
      return {
        envelope: makeOkEnvelope(
          meta,
          exported.savedTo ? { ...batchResult, savedTo: exported.savedTo } : batchResult,
        ),
        exitCode: 0,
      };
    }
    const sku = positionals[1];
    if (!sku) {
      throw new NoonToolError(
        ERROR_CODES.INVALID_ARGS,
        'Usage: noon reviews <sku> [--site <site>] or noon reviews --batch <file>',
      );
    }
    const result = await withSession(opts, (session) =>
      fetchReviews(session, {
        site: opts.site,
        sku,
        mode: validated.mode,
        page: validated.page,
        pages: validated.pages,
        allPages: Boolean(opts['all-pages']),
        ratings: opts.ratings,
        verifiedOnly: Boolean(opts.verified),
        imagesOnly: Boolean(opts['images-only']),
        sort: opts.sort,
        grouped: groupedOpt,
        withAiSummary: Boolean(opts['with-ai-summary']),
        withEarliest: Boolean(opts['with-earliest']),
      }),
    );
    const exported = await maybeExport(opts, result, result.reviews, 'Reviews', {
      command: 'reviews',
      listKey: 'reviews',
    });
    const meta = makeMeta('reviews', result, opts, exported);
    return { envelope: makeOkEnvelope(meta, { ...result, savedTo: exported.savedTo }), exitCode: 0 };
  }

  if (command === 'fx') {
    const result = await fetchFxRate({
      pair: positionals[1] || opts.pair,
      base: opts.base,
      quote: opts.quote,
      site: opts.site,
      source: opts.source || 'auto',
      quoteType: opts['quote-type'] || 'spot_sell',
      proxyUrl: opts.proxy,
    });
    const exported = await maybeExport(opts, result, [result], 'Fx', {
      command: 'fx',
      listKey: null,
      rawData: result,
    });
    const meta = makeMeta('fx', result, opts, exported);
    return {
      envelope: makeOkEnvelope(
        meta,
        exported.savedTo ? { ...result, savedTo: exported.savedTo } : result,
      ),
      exitCode: 0,
    };
  }

  if (command === 'market-summary') {
    const target = parseCatalogTarget({
      target: positionals[1],
      query: opts.query,
      keyword: opts.keyword,
    });
    const result = await withSession(opts, async (session) => {
      const siteKey = opts.site || target.inferredSite || undefined;
      const summaryCatalogOptions = {
        ...getCatalogOptions(
          opts,
          target.sourceType === 'search' ? target.query : target.slug,
          siteKey,
        ),
        excludeAds: true,
        dedupe: true,
      };
      const catalog =
        target.sourceType === 'search'
          ? await fetchSearch(session, {
              ...summaryCatalogOptions,
              query: target.query,
            })
          : await fetchCategory(session, summaryCatalogOptions);
      const summary = computeMarketSummary(catalog);
      return {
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
    });
    const exported = await maybeExport(opts, result, [result], 'MarketSummary', {
      command: 'market-summary',
      listKey: null,
      rawData: result,
    });
    return { envelope: makeOkEnvelope(makeMeta('market-summary', result, opts, exported), result), exitCode: 0 };
  }

  if (command === 'new-winners') {
    const target = parseCatalogTarget({
      target: positionals[1],
      query: opts.query,
      keyword: opts.keyword,
    });
    const windowName = opts.window || '30_days';
    const result = await withSession(opts, async (session) => {
      const siteKey = opts.site || target.inferredSite || undefined;
      const catalogOptions = {
        ...getCatalogOptions(
          opts,
          target.sourceType === 'search' ? target.query : target.slug,
          siteKey,
        ),
        excludeAds: true,
        dedupe: true,
        newArrivals: windowName,
      };
      const catalog =
        target.sourceType === 'search'
          ? await fetchSearch(session, { ...catalogOptions, query: target.query })
          : await fetchCategory(session, catalogOptions);
      const winners = findNewWinners(catalog, {
        minRating: parseNumberOption(opts['min-rating'], 'min-rating') ?? 0,
        limit: parseNumberOption(opts.limit, 'limit') ?? 25,
      });
      return {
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
    });
    const exported = await maybeExport(opts, result, result.winners, 'NewWinners', {
      command: 'new-winners',
      listKey: 'winners',
    });
    const meta = makeMeta('new-winners', result, opts, exported);
    return { envelope: makeOkEnvelope(meta, { ...result, savedTo: exported.savedTo }), exitCode: 0 };
  }

  throw new NoonToolError(
    ERROR_CODES.INVALID_ARGS,
    `Unknown command "${command}".`,
    'Run "noon --help" to see all commands.',
  );
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: PARSE_OPTIONS,
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    writeJson(makeErrorEnvelope({ command: 'cli' }, new NoonToolError(ERROR_CODES.INVALID_ARGS, err.message, 'Run "noon --help".')));
    process.exitCode = 1;
    return;
  }
  const { values: opts, positionals } = parsed;

  if (opts.help) {
    writeJson(makeOkEnvelope(makeMeta('help', null, opts), { version: packageVersion, usage: USAGE }));
    return;
  }
  if (opts.version) {
    writeJson(makeOkEnvelope(makeMeta('version', null, opts), { version: packageVersion }));
    return;
  }

  try {
    const { envelope, exitCode } = await runCommand(opts, positionals);
    writeJson(envelope);
    process.exitCode = exitCode;
  } catch (err) {
    const meta = {
      command: positionals[0] ? [positionals[0], positionals[1]].filter(Boolean).join(' ') : 'cli',
      site: opts.site || 'uae-en',
      currency: null,
      capturedAtUtc: new Date().toISOString(),
      savedTo: null,
    };
    writeJson(makeErrorEnvelope(meta, err));
    process.exitCode = 1;
  }
}

main();
