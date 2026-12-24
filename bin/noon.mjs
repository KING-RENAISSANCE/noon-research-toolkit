#!/usr/bin/env node
// Noon CLI entry point. All commands emit a single JSON envelope on stdout.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { ERROR_CODES, NoonToolError, makeOkEnvelope, makeErrorEnvelope } from '../src/core/errors.mjs';
import { resolveSite } from '../src/core/site-registry.mjs';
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
  fetchReviews,
} from '../src/core/noon-api.mjs';
import { computeMarketSummary, findNewWinners } from '../src/core/analytics.mjs';
import { SnapshotStore, defaultDbPath } from '../src/core/snapshot-store.mjs';
import { exportDataToFile } from '../src/core/exporters.mjs';

const packagePath = fileURLToPath(new URL('../package.json', import.meta.url));
let packageVersion = '1.0.0';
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
  noon category <slug-or-url> [--site uae-en] [--pages 1..10] [--fulfillment all|rocket|express|global]
       [--sort popularity|price_asc|price_desc] [--new-arrivals 7_days|30_days|60_days]
       [--price-drop 7_days|30_days|365_days] [--brand <b>] [--partner <p>]
       [--exclude-ads] [--dedupe] [--format json|csv|xlsx] [--out <file>]
  noon search <query> [same filters/export flags as category]
  noon suggest <query> [--site uae-en]
  noon pdp <sku-or-url> [--site uae-en]
  noon reviews <sku> [--site uae-en] [--ratings 1,2,3] [--verified] [--sort time|high|low|helpful]
       [--grouped] [--with-ai-summary] [--format json|csv|xlsx] [--out <file>]
  noon market-summary <slug-or-url> [--site uae-en] [--pages 1..10] [...]
  noon new-winners <slug-or-url> [--site uae-en] [--window 30_days] [--min-rating 0] [--limit 25]
  noon snapshot save <slug-or-url> [--site uae-en] [--pages 1..10] [--db <sqlite>]
  noon snapshot list [--site <site>] [--target <target>] [--limit 20] [--db <sqlite>]
  noon snapshot diff [--from <runId>] [--to <runId>] [--site <site>] [--target <target>] [--db <sqlite>]
  noon snapshot history <sku> [--site <site>] [--days 90] [--db <sqlite>]

Global options:
  --site <uae-en|uae-ar|saudi-en|saudi-ar|egypt-en>
  --cdp-port <port> --cdp-ws <ws://127.0.0.1:...> --attach-default --no-auto-launch
  --db <sqlite-path> --format json|csv|xlsx --out <path> --quiet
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
  window: { type: 'string' },
  ratings: { type: 'string' },
  verified: { type: 'boolean' },
  grouped: { type: 'boolean' },
  'with-ai-summary': { type: 'boolean' },
  from: { type: 'string' },
  to: { type: 'string' },
  limit: { type: 'string' },
  days: { type: 'string' },
  target: { type: 'string' },
  'min-rating': { type: 'string' },
  'chrome-path': { type: 'string' },
  'start-url': { type: 'string' },
  timeout: { type: 'string' },
};

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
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

async function maybeExport(opts, result, rows, sheetName) {
  const outPath = opts.out;
  const format = resolveFormat(opts, outPath);
  if (format !== 'json' && !outPath) {
    throw new NoonToolError(
      ERROR_CODES.INVALID_ARGS,
      `--format ${format} requires --out <file path>.`,
    );
  }
  if (!outPath) return { savedTo: null };
  const exported = await exportDataToFile(outPath, rows ?? result, { format, sheetName });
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
  };
}

async function runCommand(opts, positionals) {
  const command = positionals[0];
  if (!command) {
    return {
      envelope: makeOkEnvelope(
        makeMeta('help', null, opts),
        { version: packageVersion, usage: USAGE, commands: [
          'browser start|status|stop', 'doctor', 'categories', 'category', 'search', 'suggest',
          'pdp', 'reviews', 'market-summary', 'new-winners',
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
        const snapshots = store.listSnapshots({
          site: opts.site,
          targetKey: opts.target,
          limit,
        });
        const result = { snapshots, runs: snapshots, count: snapshots.length, dbPath: store.dbPath };
        const exported = await maybeExport(opts, result, snapshots, 'Snapshots');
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
        const result = store.diffSnapshots({
          fromRunId,
          toRunId,
          site: opts.site,
          targetKey: opts.target,
        });
        const exported = await maybeExport(opts, result, [result], 'Diff');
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
        const exported = await maybeExport(opts, result, result.snapshots, 'SkuHistory');
        const meta = makeMeta('snapshot history', result, opts, exported);
        return { envelope: makeOkEnvelope(meta, result), exitCode: 0 };
      } finally {
        store.close();
      }
    }
    if (sub === 'save') {
      const slug = positionals[2];
      if (!slug) {
        throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon snapshot save <slug-or-url> [--site <site>]');
      }
      const result = await withSession(opts, async (session) => {
        const catalog = await fetchCategory(session, getCatalogOptions(opts, slug));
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
          });
          return {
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
        } finally {
          store.close();
        }
      });
      const exported = await maybeExport(opts, result, result.savedItems || [], 'Snapshot');
      const meta = makeMeta('snapshot save', result, opts, exported);
      return { envelope: makeOkEnvelope(meta, result), exitCode: 0 };
    }
    throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon snapshot save|list|diff|history');
  }

  if (command === 'doctor') {
    const result = await withSession(opts, (session) =>
      runDoctor(session, { site: opts.site, dbPath: opts.db || defaultDbPath() }),
    );
    const exported = await maybeExport(opts, result, [result], 'Doctor');
    return { envelope: makeOkEnvelope(makeMeta('doctor', result, opts, exported), result), exitCode: 0 };
  }

  if (command === 'categories') {
    const result = await withSession(opts, (session) =>
      fetchCategories(session, { site: opts.site, query: opts.query }),
    );
    const exported = await maybeExport(opts, result, result.categories, 'Categories');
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
    const exported = await maybeExport(opts, result, result.items, 'Products');
    const meta = makeMeta('category', result, opts, exported);
    return { envelope: makeOkEnvelope(meta, { ...result, savedTo: exported.savedTo }), exitCode: 0 };
  }

  if (command === 'search') {
    const query = positionals[1] ?? opts.query;
    if (!query) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon search <query> [--site <site>]');
    }
    const result = await withSession(opts, (session) =>
      fetchSearch(session, { ...getCatalogOptions(opts, query), query }),
    );
    const exported = await maybeExport(opts, result, result.items, 'Products');
    const meta = makeMeta('search', result, opts, exported);
    return { envelope: makeOkEnvelope(meta, { ...result, savedTo: exported.savedTo }), exitCode: 0 };
  }

  if (command === 'suggest') {
    const query = positionals[1] ?? opts.query;
    if (!query) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon suggest <query> [--site <site>]');
    }
    const result = await withSession(opts, (session) =>
      fetchSuggestions(session, { site: opts.site, query }),
    );
    const exported = await maybeExport(opts, result, result.suggestions.map((s) => ({ query: s })), 'Suggestions');
    return { envelope: makeOkEnvelope(makeMeta('suggest', result, opts, exported), result), exitCode: 0 };
  }

  if (command === 'pdp') {
    const skuOrUrl = positionals[1];
    if (!skuOrUrl) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon pdp <sku-or-url> [--site <site>]');
    }
    const result = await withSession(opts, (session) =>
      fetchPdp(session, { site: opts.site, skuOrUrl }),
    );
    return { envelope: makeOkEnvelope(makeMeta('pdp', result, opts), result), exitCode: 0 };
  }

  if (command === 'reviews') {
    const sku = positionals[1];
    if (!sku) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon reviews <sku> [--site <site>]');
    }
    const result = await withSession(opts, (session) =>
      fetchReviews(session, {
        site: opts.site,
        sku,
        ratings: opts.ratings,
        verifiedOnly: Boolean(opts.verified),
        sort: opts.sort,
        grouped: opts.grouped,
        withAiSummary: Boolean(opts['with-ai-summary']),
      }),
    );
    const exported = await maybeExport(opts, result, result.reviews, 'Reviews');
    const meta = makeMeta('reviews', result, opts, exported);
    return { envelope: makeOkEnvelope(meta, { ...result, savedTo: exported.savedTo }), exitCode: 0 };
  }

  if (command === 'market-summary') {
    const slug = positionals[1];
    if (!slug) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon market-summary <slug-or-url> [--site <site>]');
    }
    const result = await withSession(opts, async (session) => {
      const catalog = await fetchCategory(session, getCatalogOptions(opts, slug));
      const summary = computeMarketSummary(catalog);
      return { ...summary, capturedAtUtc: catalog.capturedAtUtc, nbHits: catalog.nbHits, nbPages: catalog.nbPages, pagesFetched: catalog.pagesFetched, rawRowCount: catalog.rawRowCount, adCount: catalog.adCount };
    });
    const exported = await maybeExport(opts, result, [result], 'MarketSummary');
    return { envelope: makeOkEnvelope(makeMeta('market-summary', result, opts, exported), result), exitCode: 0 };
  }

  if (command === 'new-winners') {
    const slug = positionals[1];
    if (!slug) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'Usage: noon new-winners <slug-or-url> [--site <site>] [--window 30_days]');
    }
    const windowName = opts.window || '30_days';
    const result = await withSession(opts, async (session) => {
      const catalog = await fetchCategory(session, {
        ...getCatalogOptions(opts, slug),
        newArrivals: windowName,
      });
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
        fulfillment: catalog.fulfillment,
      };
    });
    const exported = await maybeExport(opts, result, result.winners, 'NewWinners');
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
