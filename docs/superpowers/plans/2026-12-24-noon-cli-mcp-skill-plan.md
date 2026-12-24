# Noon Multi-Site Market Research Toolkit (CLI + MCP + Skill + SQLite) Implementation Plan

> **For agentic workers:** Stage 1 (offline build, MCP/CLI/SQLite/Skill/Plugin implementation, and full unit tests) and Stage 2 (3-site live verification on `uae-en`, `saudi-en`, `egypt-en`) are delegated to `dsh` (`deepseek-flash`), with independent verification and final handoff by the main agent (Gemini).

**Goal:** Evolve `e:\noon` into a distributable, Local-First Node.js v24 toolkit exposing a unified `src/core/` Noon engine through three compatible surfaces—the `noon` CLI, a thin `stdio` MCP Server (`noon-mcp`), and cross-agent Skill + Antigravity Plugin bundles—backed by a dedicated isolated Chrome manager (port `9333`), native `node:sqlite` time-series snapshots, and 3-site (`uae-en`, `saudi-en`, `egypt-en`) verification.

**Architecture:** One pure-ESM core (`src/core/*`) owns Chrome profile management, loopback CDP session pooling with FIFO serialization and per-site auto-switching, Noon `/_vs/...` API calls, market analytics, native `node:sqlite` time-series persistence, and JSON/CSV/XLSX export. `bin/noon.mjs` and `bin/noon-mcp.mjs` are thin adapters sharing the exact same response envelope and error codes; all core diagnostic logs go strictly to `stderr` so MCP `stdout` stays 100% pure JSON-RPC 2.0.

**Tech Stack:** Node.js `>= 22.5.0` (verified on `v24.15.0`), built-in `node:sqlite` (`DatabaseSync`), `node:test`, `node:util` (`parseArgs`), `ws`, `exceljs`, `@modelcontextprotocol/sdk`, `zod`.

**Spec:** `e:\noon\docs\superpowers\specs\2026-12-24-noon-cli-mcp-skill-design.md`

## Global Constraints

- **Workspace:** `e:\noon` (preserve all Phase 1 files & keep all 20 tests in `tests/offline.test.mjs` passing).
- **Proxy Iron Rule:** Run `npm install --proxy http://127.0.0.1:17897 --https-proxy http://127.0.0.1:17897 @modelcontextprotocol/sdk zod`. Never use `--noproxy`, never pass `--no-proxy-server` to Chrome, never bypass proxy for public hosts. Only loopback `127.0.0.1`/`localhost` (CDP) connects directly.
- **Zero `stdout` Pollution:** `src/cdp-client.mjs` and every module under `src/core/` MUST NEVER call `console.log()`. All diagnostic logging goes to `console.error()` or an injected stderr logger.
- **Isolated Chrome Port `9333`:** Default managed profile lives under `<NOON_HOME>/chrome-profile` (`NOON_HOME` defaults to `~/.noon-cli`) and listens on port `9333` (avoiding default Chrome 159's port `9222`). Never read or touch default Chrome `Cookies`/`Login Data` DBs.
- **Zero WAF/CAPTCHA Bypass:** Stop immediately on HTTP 403/429/CAPTCHA/JS challenge and throw `NoonToolError('WAF_OR_CAPTCHA_BLOCKED', ...)`. Never retry or spoof.
- **In-Memory Sanitization:** All saved samples, headers, logs, and DB metadata pass through `src/sanitize.mjs` (redacting cookies, tokens, `x-lat`, `x-lng`, `x-visitor-id`, and personal PII).
- **Antigravity Plugin Schema Compliance:** `plugin/noon-research/plugin.json` may ONLY contain official top-level keys (`name`, `displayName`, `version`, `description`, `suggestedPrompts` — max 3 prompts). `plugin/noon-research/mcp_config.json` uses namespaced server key `"noon-research"`.

## Review Focus

1. **`stdio` MCP `stdout` purity:** Spawning `node bin/noon-mcp.mjs` and sending JSON-RPC `initialize` -> `notifications/initialized` -> `tools/list` -> `tools/call` (`noon_snapshot_list` with a temp SQLite path) must emit ONLY valid JSON-RPC frames on `stdout` with zero stray text lines.
2. **Isolated port `9333` & loopback safety:** `browser-manager.mjs` defaults to port `9333` under `<NOON_HOME>/chrome-profile`, never includes `--no-proxy-server` in launch args, and rejects any non-loopback `--cdp-ws`.
3. **Cross-site session switch (`uae-en` / `saudi-en` / `egypt-en`):** Switching `--site` inside `NoonSession` must navigate the working tab to `https://www.noon.com/<site>/`, refresh cached non-sensitive site headers (`x-locale`, `x-mp-country`, `x-ecom-zonecode`), and tag outputs & SQLite records with accurate site and currency (`AED`/`SAR`/`EGP`).
4. **Ad separation & deduplication accuracy:** When category results contain `is_ad: true` items overlapping organic SKUs, `--exclude-ads` / `--dedupe` and `computeMarketSummary` must never double-count SKUs in brand share, seller share, or price quantiles.
5. **SQLite snapshot diff & 90-day seller history (`node:sqlite`):** Saving T1 & T2 runs for the same `(site, target_key)` must accurately compute `newSkus`, `droppedSkus`, `priceChanges`, `bsrMovers`, `ratingVelocity`, `stockChanges`, `sellerBuyBoxSwitches`, preserve `sku_first_seen.first_seen_utc`, and track 90-day unique sellers in `sku_seller_sightings`.

---

## Stage 1 Tasks (Offline Build & Unit Verification — Executed by `dsh`)

### Task 1: Package Metadata, Proxy-Safe Dependencies & `cdp-client.mjs` Stderr Fix

**Files:**
- Modify: `e:\noon\package.json`
- Modify: `e:\noon\src\cdp-client.mjs`

**Interfaces:**
- Produces:
  - `package.json` with `"engines": { "node": ">=22.5.0" }`, `"bin": { "noon": "./bin/noon.mjs", "noon-mcp": "./bin/noon-mcp.mjs" }`, scripts `test` (runs both `tests/offline.test.mjs` and `tests/toolkit.test.mjs`), `test:phase1`, `test:toolkit`, `audit`, `probe-http`, `export`, `noon`, `mcp`, and dependencies `ws`, `exceljs`, `@modelcontextprotocol/sdk`, `zod`.
  - `src/cdp-client.mjs` routing connection notices to `console.error` (never `console.log`) so MCP `stdout` stays pure.

- [ ] **Step 1:** Update `package.json` metadata/bin/scripts and install `@modelcontextprotocol/sdk` and `zod` via `npm install --proxy http://127.0.0.1:17897 --https-proxy http://127.0.0.1:17897 @modelcontextprotocol/sdk zod`.
- [ ] **Step 2:** Replace `console.log(...)` in `src/cdp-client.mjs` with `console.error(...)` (or optional `options.logger`).
- [ ] **Step 3:** Run `npm run test:phase1` -> Expected: 20/20 PASS.

---

### Task 2: Structured Errors & Multi-Site Registry (`src/core/errors.mjs`, `src/core/site-registry.mjs`)

**Files:**
- Create: `e:\noon\src\core\errors.mjs`
- Create: `e:\noon\src\core\site-registry.mjs`

**Interfaces:**
- Produces in `src/core/errors.mjs`:
  - `ERROR_CODES`: `{ CHROME_NOT_FOUND, CHROME_NOT_READY, WAF_OR_CAPTCHA_BLOCKED, SITE_SWITCH_FAILED, INVALID_ARGS, SNAPSHOT_NOT_FOUND, UPSTREAM_HTTP_ERROR }`
  - `class NoonToolError extends Error { constructor(code, message, remediation?, details?) }`
  - `makeOkEnvelope(meta, data)` / `makeErrorEnvelope(meta, err)`
- Produces in `src/core/site-registry.mjs`:
  - `SITES` map for `uae-en`, `uae-ar`, `saudi-en`, `saudi-ar`, `egypt-en` (with `site`, `urlPrefix`, `locale`, `country`, `currency`, `defaultCity`)
  - `resolveSite(siteInput?: string): SiteConfig` (defaults to `uae-en`, throws `NoonToolError('INVALID_ARGS', ...)` on unknown site)
  - `normalizeCategorySlug(slugOrUrl: string): { slug: string, inferredSite: string | null }` (handles full Noon category URLs, leading/trailing slashes, and short slugs like `data-storage` -> expands known alias or passes path cleanly)
  - `normalizeSkuInput(skuOrUrl: string): { sku: string, pdpUrl: string | null, inferredSite: string | null }`

---

### Task 3: Dedicated Isolated Chrome Manager (`src/core/browser-manager.mjs`)

**Files:**
- Create: `e:\noon\src\core\browser-manager.mjs`

**Interfaces:**
- Consumes: `src/cdp-client.mjs` (`assertLoopbackWsUrl`, `resolveCdpWsUrl`), `src/core/errors.mjs`.
- Produces:
  - `DEFAULT_ISOLATED_PORT = 9333`
  - `getNoonHome(override?): string` (`override || process.env.NOON_HOME || path.join(os.homedir(), '.noon-cli')`)
  - `getChromeProfileDir(noonHome?): string` (`<noonHome>/chrome-profile`)
  - `findChromeExecutable(override?): string | null`
  - `buildChromeLaunchArgs({ profileDir, port, startUrl, proxyServer? }): string[]` (NEVER includes `--no-proxy-server`)
  - `queryLoopbackDebuggerVersion(port, timeoutMs?): Promise<{ wsUrl, browser, port } | null>`
  - `startManagedBrowser(options?): Promise<{ status, pid, port, wsUrl, profileDir, alreadyRunning }>`
  - `getManagedBrowserStatus(options?): Promise<{ running, port, wsUrl, browser, profileDir, pid }>`
  - `stopManagedBrowser(options?): Promise<{ stopped, pid, port }>`
  - `resolveOrLaunchCdp(options?): Promise<{ wsUrl, port, source, autoLaunched }>` (priority: `--cdp-ws` > `--cdp-port` > `--attach-default` > managed `9333` with optional `autoLaunch = true`)

---

### Task 4: Multi-Site CDP Session Pool & Throttled Same-Origin Fetch (`src/core/noon-session.mjs`)

**Files:**
- Create: `e:\noon\src\core\noon-session.mjs`

**Interfaces:**
- Consumes: `src/cdp-client.mjs`, `src/core/browser-manager.mjs`, `src/core/site-registry.mjs`, `src/core/errors.mjs`, `src/sanitize.mjs`, `src/audit-noon.mjs` (`detectBlockSignal`, `buildInPageFetchScript`).
- Produces:
  - `class NoonSession`:
    - `constructor({ cdpOptions?, minIntervalMs = 1800, persistentTab = false, clientFactory? })` (`clientFactory` allows clean dependency injection in offline unit tests!)
    - `connect(): Promise<void>`
    - `ensureSiteContext(siteKey: string): Promise<{ site, currency, locale, country, cachedHeaders, coarseCity, loggedInGuess }>` (serialized via FIFO mutex; navigates working tab to `https://www.noon.com/<site>/` when switching site or uninitialized, passively captures non-sensitive `/_vs/` request headers, caches per site)
    - `fetchApiJson({ site, url, method = 'GET', headers = {}, body = null }): Promise<{ status, contentType, elapsedMs, data, siteContext }>` (serialized via FIFO mutex, enforces `minIntervalMs`, replays cached site headers + non-sensitive caller headers with `credentials: 'include'`, runs `detectBlockSignal` and throws `WAF_OR_CAPTCHA_BLOCKED` immediately on any block, sanitizes output via `sanitizeJson`)
    - `loadPageSnapshot({ site, url, waitMs = 2200 }): Promise<{ url, title, ldJson, otherOffersCount, otherOffersText, capturedNetworkJson }>` (used by `pdp` and `doctor`; enables CDP `Network` with 50MB/10MB buffer and reads response bodies only on `loadingFinished`)
    - `close(): Promise<void>` (closes ONLY the created working tab + WS, never touches other tabs or shuts down managed Chrome)

---

### Task 5: Atomic Noon API Operations & Exporters (`src/core/noon-api.mjs`, `src/core/exporters.mjs`)

**Files:**
- Create: `e:\noon\src\core\noon-api.mjs`
- Create: `e:\noon\src\core\exporters.mjs`

**Interfaces:**
- Produces in `src/core/noon-api.mjs`:
  - `SLIM_PRODUCT_COLUMNS` (25 canonical fields: `captured_at_utc`, `site`, `page`, `rank_on_page`, `is_sponsored`, `sku`, `catalog_sku`, `sku_config`, `offer_code`, `brand`, `brand_code`, `name`, `price`, `sale_price`, `best_price`, `discount_pct`, `currency`, `is_express`, `fulfillment_type`, `delivery_eta`, `rating_value`, `rating_count`, `best_seller_rank`, `bsr_numeric`, `bsr_category`, `is_bestseller`, `stock`, `low_stock_nudge`, `seller_name`, `seller_rating`, `seller_positive_pct`, `seller_rating_count`, `deal_tag`, `badges_or_nudges`, `product_url`, `image_url`)
  - `normalizeCatalogHit(hit, { site, currency, page, rankOnPage, capturedAtUtc }): SlimProduct`
  - `parseBsrInfo(hit): { best_seller_rank, bsr_numeric, bsr_category }` (parses `#16 in Internal Solid State Drives` -> `{ best_seller_rank: '#16', bsr_numeric: 16, bsr_category: 'Internal Solid State Drives' }`)
  - `buildCatalogApiUrl({ site, slugOrSearch, isSearch, page, fulfillment, sort, newArrivals, priceDrop, brand, partner, query }): string`
    - When `fulfillment === 'all'` (default!), omits `f[fulfillment][]`.
    - Supports `fulfillment`: `rocket`, `express`, `global`.
    - Supports `newArrivals`: `7_days`, `30_days`, `60_days` -> `f[new_arrivals][]=...`.
    - Supports `priceDrop`: `7_days`, `30_days`, `365_days` -> `f[min_offer_price][]=...`.
    - Supports `brand`, `partner` -> `f[brand][]=...`, `f[partner][]=...`.
  - `runDoctor(session, { site, dbPath? }): Promise<DoctorResult>`
  - `fetchCategories(session, { site, query? }): Promise<CategoriesResult>`
  - `fetchCategory(session, options): Promise<CatalogResult>` (supports `pages` up to 10, `excludeAds`, `dedupe`, returns `{ items, facets, breadcrumbs, nbHits, nbPages, rawRowCount, uniqueSkuCount, adCount, currency, site }`)
  - `fetchSearch(session, options): Promise<CatalogResult>`
  - `fetchSuggestions(session, { site, query }): Promise<SuggestResult>`
  - `fetchPdp(session, { site, skuOrUrl }): Promise<PdpResult>` (extracts JSON-LD specs, `validFrom`/`priceValidUntil`, `earliestReviewDate`, `otherOffersCount`, and `pdp/carousels` competitor & flash-deal items)
  - `fetchReviews(session, { site, sku, ratings?, verifiedOnly?, sort?, grouped?, withAiSummary? }): Promise<ReviewsResult>` (calls `POST /_vs/mp/mp-trust-api/product-reviews/sku/images-list` + optional `POST /_vs/mp/mp-trust-api/product-reviews/ai-summary/get`)
- Produces in `src/core/exporters.mjs`:
  - `exportDataToFile(outPath, rows, { format?, sheetName?, extraSheets? }): Promise<{ savedTo, format, rowCount }>` (supports `.json`, UTF-8 BOM `.csv`, and styled `exceljs` `.xlsx`)

---

### Task 6: Market Analytics & New-Winners Engine (`src/core/analytics.mjs`)

**Files:**
- Create: `e:\noon\src\core\analytics.mjs`

**Interfaces:**
- Produces:
  - `dedupeProducts(items, { excludeAds = false }): { items, rawCount, adCount, duplicateCount, uniqueSkuCount }`
  - `computeQuantiles(numbers: number[]): { count, min, p25, median, p75, max, mean }`
  - `computeMarketSummary(catalogResult): MarketSummary` (ad share, organic deduplicated brand Top 10 share, BuyBox seller Top 10 share, price quantiles, fulfillment breakdown, BSR coverage & top ranked items, rating stats, low-stock <= 5 ratio, discount & deal stats)
  - `findNewWinners(catalogResult, { minRating = 0, limit = 25 }): NewWinnersResult` (filters organic deduplicated items, scores/sorts by presence of BSR rank -> lowest `bsr_numeric` -> `rating_count` desc -> `rating_value` desc)

---

### Task 7: Native `node:sqlite` Time-Series Snapshot Store (`src/core/snapshot-store.mjs`)

**Files:**
- Create: `e:\noon\src\core\snapshot-store.mjs`

**Interfaces:**
- Consumes: `node:sqlite` (`DatabaseSync`), `src/core/errors.mjs`.
- Produces:
  - `defaultDbPath(noonHome?): string` (`<noonHome>/snapshots.sqlite`)
  - `class SnapshotStore`:
    - `constructor(dbPath?: string)` (ensures parent dir exists, opens `DatabaseSync`, sets `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`, initializes the 4 schema tables + indexes idempotently)
    - `saveSnapshot({ site, currency, sourceType, targetKey, fulfillmentFilter, params, nbHits, nbPages, pagesFetched, items, capturedAtUtc?, earliestReviewMap? }): { runId, capturedAtUtc, rowCount, uniqueSkuCount, adCount, firstSeenNewCount }` (atomic transaction inserting `snapshot_runs`, `product_snapshots`, upserting `sku_first_seen` preserving earliest `first_seen_utc` & `earliest_review_utc`, and upserting `sku_seller_sightings` tracking `min_price`, `max_price`, `sighting_count`, `last_seen_utc`)
    - `listSnapshots({ site?, targetKey?, sourceType?, limit = 20 }): SnapshotRunRow[]`
    - `diffSnapshots({ fromRunId?, toRunId?, site?, targetKey? }): SnapshotDiffResult` (when IDs omitted, auto-picks latest 2 runs for `site + targetKey`; computes `newSkus`, `droppedSkus`, `priceChanges`, `bsrMovers`, `ratingVelocity`, `stockChanges`, `sellerBuyBoxSwitches` with 90-day seller count per switched SKU)
    - `getSkuHistory({ site, sku, days = 90 }): SkuHistoryResult` (returns chronological snapshots within window + `firstSeen` metadata + 90-day `sellerSightings` list and unique seller count)
    - `close(): void`

---

### Task 8: CLI (`bin/noon.mjs`) & Thin `stdio` MCP Server (`bin/noon-mcp.mjs`)

**Files:**
- Create: `e:\noon\bin\noon.mjs`
- Create: `e:\noon\bin\noon-mcp.mjs`

**Interfaces:**
- `bin/noon.mjs`:
  - Executable shebang `#!/usr/bin/env node`.
  - Uses `node:util` `parseArgs` cleanly across all 14 subcommands (`browser start|status|stop`, `doctor`, `categories`, `category`, `search`, `suggest`, `pdp`, `reviews`, `market-summary`, `new-winners`, `snapshot save|list|diff|history`, plus `--help` and `--version`).
  - Global options: `--site`, `--cdp-port`, `--cdp-ws`, `--attach-default`, `--no-auto-launch`, `--db`, `--format json|csv|xlsx`, `--out`, `--quiet`.
  - Prints strictly clean JSON envelope to `stdout` (or summary envelope when `--out` writes CSV/XLSX), non-zero exit code on `ok: false`.
- `bin/noon-mcp.mjs`:
  - Executable shebang `#!/usr/bin/env node`.
  - Uses `@modelcontextprotocol/sdk/server/mcp.js` (`McpServer`) + `@modelcontextprotocol/sdk/server/stdio.js` (`StdioServerTransport`) + `zod`.
  - Registers all 14 `noon_*` tools (`noon_browser_start`, `noon_browser_status`, `noon_doctor`, `noon_categories`, `noon_category`, `noon_search`, `noon_suggest`, `noon_pdp`, `noon_reviews`, `noon_market_summary`, `noon_new_winners`, `noon_snapshot_save`, `noon_snapshot_list`, `noon_snapshot_diff`, `noon_snapshot_history`).
  - Maintains 1 shared persistent `NoonSession` (`persistentTab: true`) with FIFO queue; supports `inlineLimit` (default `20`, max `50`) and optional `outPath` on list-returning tools so Agent context windows are never flooded.
  - Registers graceful cleanup on `SIGINT`, `SIGTERM`, and `process.stdin.on('end')`.
  - ZERO `console.log()` calls anywhere in the process!

---

### Task 9: Cross-Agent Skill, Antigravity Plugin Bundle, MCP Examples, README & Full Offline Test Suite

**Files:**
- Create: `e:\noon\.agents\skills\noon-research\SKILL.md`
- Create: `e:\noon\plugin\noon-research\plugin.json`
- Create: `e:\noon\plugin\noon-research\mcp_config.json`
- Create: `e:\noon\plugin\noon-research\rules\AGENTS.md`
- Create: `e:\noon\plugin\noon-research\skills\noon-research\SKILL.md`
- Create: `e:\noon\examples\mcp_config.json`
- Modify: `e:\noon\README.md`
- Create: `e:\noon\tests\toolkit.test.mjs`

**Interfaces:**
- `plugin/noon-research/plugin.json`: ONLY official keys `name` (`"noon-research"`), `displayName` (`"Noon Market Research"`), `version` (`"1.0.0"`), `description`, `suggestedPrompts` (3 concise Chinese/English prompts).
- `plugin/noon-research/mcp_config.json`: `{ "mcpServers": { "noon-research": { "command": "noon-mcp", "args": [] } } }`.
- `tests/toolkit.test.mjs`: `node:test` offline suite pinning ALL 5 Review Focus items:
  1. `site-registry` & `normalizeCategorySlug` & `normalizeSkuInput` & `buildCatalogApiUrl` (including `fulfillment=all` omitting `f[fulfillment][]`, `new_arrivals`, `min_offer_price`, `partner`)
  2. `browser-manager` (port `9333` default, `<NOON_HOME>/chrome-profile`, zero `--no-proxy-server`, non-loopback rejection)
  3. `NoonSession` with injected mock CDP client verifying cross-site switch (`uae-en` -> `saudi-en` -> `egypt-en`), FIFO serialization, header caching, and immediate `WAF_OR_CAPTCHA_BLOCKED` stop
  4. `analytics.mjs` (`computeMarketSummary`, `findNewWinners`, ad dedupe accuracy — zero SKU double-counting)
  5. `SnapshotStore` with real temp `node:sqlite` DB testing `saveSnapshot` (T1 & T2), `listSnapshots`, `diffSnapshots` (new/dropped SKUs, price delta, BSR mover, review velocity, stock delta, BuyBox switch), `sku_first_seen` preservation, and 90-day `sku_seller_sightings` in `getSkuHistory`
  6. CLI `bin/noon.mjs` subprocess tests (`--help`, `snapshot list` against temp DB -> valid JSON envelope on `stdout`)
  7. **Real `stdio` MCP subprocess test**: spawn `node bin/noon-mcp.mjs`, exchange real MCP JSON-RPC `initialize` -> `notifications/initialized` -> `tools/list` (assert all 14+ `noon_*` tools present) -> `tools/call` (`noon_snapshot_list` with temp DB) -> assert EVERY line emitted on `stdout` parses as valid JSON-RPC with zero pollution!
  8. Validate `plugin/noon-research/plugin.json` schema (only allowed keys, valid JSON) and `plugin/noon-research/mcp_config.json`.

- [ ] **Verification:** Run `npm test` (both `tests/offline.test.mjs` and `tests/toolkit.test.mjs`) -> 100% PASS, and `node --check bin/*.mjs src/*.mjs src/core/*.mjs`.

---

## Human Checkpoint (Between Stage 1 and Stage 2)

1. Gemini independently verifies Stage 1 code, MCP `stdout` cleanliness, `plugin.json` schema, proxy compliance, and runs `npm test`.
2. Launch `noon browser start` (dedicated isolated Chrome on port `9333`, `~/.noon-cli/chrome-profile`). User verifies Noon loads cleanly in that window (optionally logs in once — **zero Allow dialogs ever again!**).

---

## Stage 2 Tasks (3-Site Live Verification & Final Handoff)

### Task 10: Live 3-Site End-to-End Verification (`uae-en`, `saudi-en`, `egypt-en`)
- [ ] **Step 1:** `dsh` runs live verification against the managed port `9333` Chrome across all 3 sites:
  - `noon doctor --site uae-en`, `saudi-en`, `egypt-en`
  - `noon category data-storage --site <site> --fulfillment all --pages 1` (verify `AED` / `SAR` / `EGP` + full-catalog `nbHits`!)
  - `noon search ssd --site <site>` + `noon suggest ssd --site <site>`
  - `noon market-summary data-storage --site uae-en --pages 2` + `noon new-winners data-storage --site uae-en --window 30_days`
  - `noon pdp` + `noon reviews --with-ai-summary` on a high-review UAE SKU
  - `noon snapshot save` (2 snapshots into temp/project verification DB) -> `snapshot list` -> `snapshot diff` -> `snapshot history`
  - Live `bin/noon-mcp.mjs` stdio handshake + live `noon_doctor` + `noon_suggest` tool call!
- [ ] **Step 2:** Gemini independently reviews live 3-site outputs, verifies zero PII leaks, verifies `npm test` 100% pass, checks `npm link` / installation docs, and delivers final Phase 2 verification report & quick-start guide to the user.
