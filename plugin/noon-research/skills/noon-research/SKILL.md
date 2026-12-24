---
name: noon-research
description: Research Noon marketplace (UAE / Saudi / Egypt) categories, keywords, products, reviews, market structure and time-series price/BSR snapshots using the local noon-research-toolkit CLI or MCP server. Use when the user asks for Noon market research, competitor/price/BSR tracking, review VOC analysis, new-arrival winners, or cross-site UAE/Saudi/Egypt comparisons.
---

# Noon Market Research Skill

Use this skill for any Noon.com marketplace research task. The toolkit (v1.1.0) is **local-first**: it talks to Noon through a dedicated isolated Chrome profile on loopback CDP port **9333** and stores time-series snapshots in a local SQLite database (`<NOON_HOME>/snapshots.sqlite`, default `~/.noon-cli/snapshots.sqlite`).

## 1. Choose the Interface

- **Prefer the `noon` CLI** when you have terminal access (token-efficient, uniform JSON envelope, easy file export to JSON/CSV/XLSX).
- **Use the `noon-mcp` MCP server** when the client cannot run shell commands or prefers native tool calls. The 15 MCP tools map 1:1 to CLI commands.
- Both surfaces share the exact same `src/core/` engine, the same error codes and the same JSON envelopes.

| Goal | CLI | MCP tool |
|---|---|---|
| Start isolated Chrome | `noon browser start` | `noon_browser_start` |
| Check Chrome status | `noon browser status` | `noon_browser_status` |
| Diagnose CDP/site/SQLite | `noon doctor --site uae-en` | `noon_doctor` |
| Category tree | `noon categories --query storage` | `noon_categories` |
| Category listing | `noon category data-storage` | `noon_category` |
| Keyword search | `noon search ssd` or `noon search "https://www.noon.com/saudi-en/search/?q=SATA%20SSD"` | `noon_search` |
| Search suggestions | `noon suggest ssd` / `noon suggest "SATA Solid State Drive" --no-fallback` | `noon_suggest` |
| Product detail | `noon pdp N70139107V --out pdp.json` | `noon_pdp` |
| Reviews / VOC | `noon reviews N70139107V --with-ai-summary` | `noon_reviews` |
| Market structure | `noon market-summary data-storage --pages 2` or `noon market-summary --query "sata ssd"` | `noon_market_summary` |
| New-arrival winners | `noon new-winners data-storage --window 30_days` or `noon new-winners --query "sata ssd"` | `noon_new_winners` |
| Save snapshot | `noon snapshot save data-storage` or `noon snapshot save --query "SATA SSD"` | `noon_snapshot_save` |
| List snapshots | `noon snapshot list --query "SATA SSD"` | `noon_snapshot_list` |
| Diff snapshots | `noon snapshot diff --query "SATA SSD"` | `noon_snapshot_diff` |
| SKU history | `noon snapshot history N70139107V --days 90` | `noon_snapshot_history` |
| Title regex filter | `--title-include "^samsung" --title-exclude "portable"` on `category` / `search` / `market-summary` / `new-winners` | `titleInclude` / `titleExclude` |

## 2. First-Run Setup (Chrome Isolated Mode)

1. Install dependencies and link the binaries (respecting the machine's existing network/proxy settings if any):
   ```bash
   npm install
   npm link
   ```
   (In this workspace dependencies are already installed; `node bin/noon.mjs ...` works without linking.)
2. Ask the user to run `noon browser start` (or call `noon_browser_start`). This launches a **dedicated isolated Chrome** with:
   - profile `<NOON_HOME>/chrome-profile` (default `~/.noon-cli/chrome-profile`),
   - debug port `9333` (never conflicts with the user's main browser port 9222),
   - no `--no-proxy-server` flag; the system/compliant proxy is respected.
3. In that dedicated Chrome window, the user should open `https://www.noon.com/uae-en/` (or any site) and log in manually **once** if needed. After that, the user's normal Chrome is never touched and no repeated remote-debugging Allow dialog appears.
4. Verify with `noon browser status` and `noon doctor --site uae-en`.

Never read or decrypt the main Chrome `Cookies` / `Login Data` databases. Never pass `--no-proxy-server` or `--noproxy`. Only loopback `127.0.0.1` / `localhost` CDP WebSockets connect directly.

## 3. Multi-Site Usage (UAE / Saudi / Egypt)

`--site` is a first-class option on every data command:

| Site | Locale | Country | Currency | Typical cities |
|---|---|---|---|---|
| `uae-en` (default) | `en-ae` | `ae` | `AED` | Dubai / Abu Dhabi |
| `uae-ar` | `ar-ae` | `ae` | `AED` | Dubai / Abu Dhabi |
| `saudi-en` | `en-sa` | `sa` | `SAR` | Riyadh / Jeddah |
| `saudi-ar` | `ar-sa` | `sa` | `SAR` | Riyadh / Jeddah |
| `egypt-en` | `en-eg` | `eg` | `EGP` | Cairo / Alexandria |

The session automatically navigates its working tab to `https://www.noon.com/<site>/` whenever the requested site differs from the current tab context, refreshes site cookies/zone headers, and tags every output and SQLite row with the correct site and currency. Always pass the same `--site` to follow-up snapshot commands. When a Noon search URL is passed to `search` / `market-summary` / `new-winners` / `snapshot save`, the site is inferred from the URL path (`/<site>/search/?q=...`) unless `--site` is explicitly set.

Example three-site comparison:
```bash
noon category data-storage --site uae-en --fulfillment all --pages 1
noon category data-storage --site saudi-en --fulfillment all --pages 1
noon category data-storage --site egypt-en --fulfillment all --pages 1
```

## 4. Keyword / Category / Search-URL Target Resolution (v1.1)

- `market-summary`, `new-winners` and `snapshot save` accept a positional `<slug-or-url>` (category slug, category URL, or Noon search URL) **or** `--query "<keyword>"` / `--keyword "<keyword>"` (MCP: `query` / `keyword`). `--query` / `--keyword` take priority over the positional target.
- Search URLs are auto-detected and parsed (`https://www.noon.com/saudi-en/search/?q=SATA%20SSD` -> keyword `SATA SSD`, inferred site `saudi-en`). A search URL missing `?q=<keyword>` fails with `INVALID_ARGS` and tells you to pass `--query "<keyword>"` or a URL containing `?q=...`.
- `noon search` also accepts a pasted Noon search URL directly. `noon category` still requires a category path; if given a `/search/?q=...` URL it throws `INVALID_ARGS` with remediation mentioning `--query` or `noon search`.
- Search target keys are normalized to `search:<lowercased, whitespace-collapsed keyword>` (e.g. `search:sata ssd`). Snapshots store `sourceType: "search"` and `targetKey: "search:sata ssd"` so keyword snapshots stay isolated from category snapshots (`sourceType: "category"`). `snapshot list` / `snapshot diff` accept `--query` / `--keyword`, `--source-type category|search`, and normalize `--target "search:SATA SSD"` to `search:sata ssd`.

## 5. Noon Field & Filter Caveats (Important)

- **Price fields.** `price` is the original/list (strikethrough) price, `sale_price` is the promotional price, and `best_price` is Noon's "best price" historical minimum badge which is often `null`/empty. v1.1 adds **`effective_price`** = `sale_price ?? price ?? best_price` (the actual selling price) to every normalized row, and outputs `priceField: "effective_price (sale_price ?? price ?? best_price)"` in catalog and summary responses. Use `effective_price` (not raw `price`) for price bands and price-drop analysis.
- **Brand case-folding.** Raw `brand` is preserved untouched; v1.1 also populates **`brand_canonical`** by case-folding (`brand.toLowerCase()`) and choosing a canonical display label per folded key (most frequent variant; ties prefer mixed-case like `Crucial`/`SanDisk`, then uppercase, then alphabetical). `crucial` / `Crucial` / `CRUCIAL` merge into one brand and `sandisk` / `SanDisk` merge into `SanDisk`. `market-summary` groups by the folded key, reports `brandNormalization: "case-folded"`, and exposes `unknownBrandCount` / `unknownBrandSharePct`; missing brands still count under `(unknown)` so shares sum consistently.
- **High ad share and search 10-page cap.** Noon search pages can contain a high ad ratio (~35%+ typical). Catalog results expose fetch-level `adCount`, `adSharePct`, and `organicRawCount = rawRowCount - adCount`; use `--exclude-ads` / `--dedupe` for listings and trust `market-summary` / `new-winners` which exclude ads and dedupe by SKU. Search results can only be fetched for `--pages 1..10`; when `nbHits > nbPages * effectivePerPage` (`effectivePerPage` = `hitsPerPage` or first-page hit count or 50), `pagesCapped: true` flags that total hits were truncated by the page cap -- never treat `nbHits` as fully collected.
- **Title regex filters.** `--title-include <regex>` / `--title-exclude <regex>` (MCP: `titleInclude` / `titleExclude`) are case-insensitive JavaScript regexes applied to `item.name || ''` after dedupe/ads filtering in `category`/`search` (and keyword/category `market-summary`/`new-winners`). Invalid regex throws `INVALID_ARGS`. Output records `filteredOutCount` and `titleMatchSharePct` (kept / pre-filter share), while fetch-level `rawRowCount`, `adCount`, `adSharePct` stay intact and `filters.titleInclude` / `filters.titleExclude` are echoed.
- **`suggest` prefers short roots.** Noon suggestions match short prefixes/roots; multi-word long phrases (e.g. `"SATA Solid State Drive"`) often return 0 items. v1.1 returns a `hint` and, unless `--no-fallback` (MCP `fallback: false`) is passed, tries at most two bounded fallback candidates sequentially (3+ tokens: first two words then first word; 2 tokens: first word; exact `q` excluded case-insensitively) and stops on the first non-empty hit, populating `fallbackQuery`, `fallbackCount`, `fallbackSuggestions` while `suggestions` remains `[]`. WAF errors during fallback propagate immediately with zero retries.
- **Ads overlap organic listings.** Noon catalog hits contain `is_ad` (normalized to `is_sponsored`). Use `--exclude-ads` and/or `--dedupe` for listings, and trust `market-summary` / `new-winners` which always exclude ads and dedupe by SKU before computing brand share, seller share, price quantiles and rankings.
- **Default fulfillment is `all`.** Do not assume Rocket-only. Pass `--fulfillment rocket|express|global` only when the user explicitly wants that channel. `nbHits` reflects the chosen filter.
- **Facets can show `count: 0`.** Some Noon `facets[].data[].count` values are zeroed; treat facets as available filter values, not reliable counts. Pagination totals (`nbHits`, `nbPages`) come from the catalog response.
- **BSR is inside nudges.** Parse `best_seller_rank` and the `#N in <Category>` nudge text; normalized rows expose `bsr_numeric`, `best_seller_rank`, `bsr_category`.
- **Reviews include machine translations.** `commentTranslation` / `titleTranslation` come from Noon; original Arabic/English text is preserved in `comment` / `title`. Use `--with-ai-summary` for Noon's official review summary.
- **New-arrival and price-drop windows** are filter facets: `--new-arrivals 7_days|30_days|60_days`, `--price-drop 7_days|30_days|365_days`. Availability may differ by site; if a window returns no hits, report that honestly.
- **Rate limit & circuit breaker.** The session serializes calls FIFO and enforces a minimum interval (default 1800ms, never below 1500ms). Transient cold-start `status: 0` network errors (`Failed to fetch`) are retried at most once and otherwise reported as `NETWORK_ERROR` (distinct from WAF). If Noon returns HTTP 403/429, a CAPTCHA or a JS/WAF challenge, the toolkit immediately stops with zero retries and returns `WAF_OR_CAPTCHA_BLOCKED`. **Do not retry WAF blocks in a loop, do not bypass, do not spoof.** Ask the user to verify manually in the isolated Chrome window and resume later.

## 6. Common Research Workflows

### A. Category / Keyword Landscape
1. `noon categories --site uae-en --query storage` to resolve a category slug.
2. `noon category data-storage --site uae-en --pages 2 --exclude-ads --dedupe --format xlsx --out exports/storage.xlsx`.
3. Keyword workflows:
   ```bash
   noon search "sata ssd" --site uae-en --pages 2 --exclude-ads --dedupe
   noon search "https://www.noon.com/saudi-en/search/?q=SATA%20SSD" --title-include "ssd" --title-exclude "portable"
   noon market-summary --query "sata ssd" --site saudi-en --pages 2
   noon new-winners --query "sata ssd" --site uae-en --window 30_days --title-include "nvme|ssd"
   ```
4. For large results, MCP tools return only `inlineLimit` rows (default 20, max 50) plus totals; pass `outPath` to write full JSON/CSV/XLSX.

### B. Market Structure
```bash
noon market-summary data-storage --site uae-en --pages 2
noon market-summary --query "sata ssd" --site saudi-en --title-include "ssd"
noon market-summary "https://www.noon.com/egypt-en/search/?q=ssd" --pages 1
```
Returns total `nbHits`, `query`, `sourceType`, `targetKey`, `adSharePct`, `organicRawCount`, `pagesCapped`, deduplicated/case-folded brand Top 10 share, BuyBox seller Top 10 share, price quantiles (using `effective_price`), fulfillment breakdown, BSR coverage/top ranked, rating buckets, low-stock ratio, `unknownBrandCount` / `unknownBrandSharePct`, `filteredOutCount` / `titleMatchSharePct`, and `filters`.

### C. New-Arrival Winners
```bash
noon new-winners data-storage --site saudi-en --window 30_days --min-rating 4 --limit 25
noon new-winners --query "sata ssd" --site uae-en --window 30_days --min-rating 4 --title-include "ssd"
```
Organic deduped new arrivals sorted by BSR presence, best BSR rank, rating count, rating value; results include `sourceType`, `query`, `filteredOutCount`, `pagesCapped`.

### D. Product Deep-Dive & Review VOC
```bash
noon pdp N70139107V --site uae-en
noon pdp N70139107V --site uae-en --out exports/pdp.json
noon reviews N70139107V --site uae-en --verified --ratings 1,2,3 --with-ai-summary
```
Use `pdp` for JSON-LD specs, offer validity (`validFrom`, `priceValidUntil`), `earliestReviewDate`, `otherOffersCount`, and `pdp/carousels` competitor/flash-deal streams (`deal_expires`). Use `reviews` for original text + translations + variants. `pdp --out` writes a `{ meta, data }` JSON envelope (or XLSX with `Meta` sheet).

### E. Time-Series Tracking (SQLite)
```bash
noon snapshot save data-storage --site uae-en --pages 2
noon snapshot list --site uae-en --target data-storage
noon snapshot diff --site uae-en --target data-storage
noon snapshot save --query "SATA SSD" --site uae-en --pages 2
noon snapshot list --site uae-en --query "SATA SSD"
noon snapshot diff --site uae-en --query "SATA SSD" --source-type search
noon snapshot history N70139107V --site uae-en --days 90
```
Snapshots persist 4 tables: `snapshot_runs`, `product_snapshots`, `sku_first_seen` (preserves first-seen/earliest review date), and `sku_seller_sightings` (unique seller / 90-day tracking). Keyword snapshots use `sourceType: "search"` and `targetKey: "search:<normalized keyword>"`, isolated from category snapshots; `diff` resolves earlier runs with matching `source_type` and reports `sourceType` plus new/dropped SKUs, price changes, BSR movers, rating velocity, stock changes and BuyBox seller switches with 90-day seller counts. Use `--db <path>` to isolate verification databases.

### F. Search Suggestions
```bash
noon suggest ssd --site uae-en
noon suggest "SATA Solid State Drive" --site uae-en
noon suggest "SATA Solid State Drive" --site uae-en --no-fallback
```
Returns `count`, `suggestions`, `hint`, `fallbackQuery`, `fallbackCount`, `fallbackSuggestions`. For long phrases with 0 hits, use the `hint` and `fallbackSuggestions` instead of repeating the same long phrase.

## 7. Exports, Response Envelope & Error Handling

- **CLI/MCP response envelope:** every CLI command and MCP tool returns
  ```json
  { "ok": true, "meta": { "command": "...", "site": "uae-en", "currency": "AED", "savedTo": null }, "data": {}, "error": null }
  ```
  On failure `ok=false` and `error` has `{ code, message, remediation, details }`. Important codes: `CHROME_NOT_FOUND`, `CHROME_NOT_READY`, `WAF_OR_CAPTCHA_BLOCKED`, `NETWORK_ERROR`, `SITE_SWITCH_FAILED`, `INVALID_ARGS`, `SNAPSHOT_NOT_FOUND`, `UPSTREAM_HTTP_ERROR`.
- **JSON file export (v1.1 envelope):** CLI and MCP exports write `{ "meta": {...}, "<listKey>": [...] }` for list results (`items`, `reviews`, `winners`, `categories`, `suggestions`, `snapshots`) and `{ "meta": {...}, "data": result }` for object results (`market-summary`, `snapshot diff`, `doctor`, `pdp`; MCP `noon_market_summary`). `meta` includes `command`, `site`, `currency`, `sourceType`, `targetKey`, `query`, `rawRowCount`, `adCount`, `organicRawCount`, `adSharePct`, `pagesCapped`, `filteredOutCount`, `filters`, `fulfillment`, `savedTo`.
- **Legacy bare JSON array:** pass `--json-array` on the CLI to write only the array of rows (e.g. `items: [...]` becomes `[...]`).
- **XLSX `Meta` sheet:** when a metadata object is provided, XLSX exports automatically append a `Meta` worksheet with columns `field` / `value` listing every metadata key/value (nested objects such as `filters` are serialized with `JSON.stringify`); an explicit `Meta` sheet in `extraSheets` is not duplicated.
- When `CHROME_NOT_READY` occurs, guide the user to run `noon browser start` (not to touch their main browser). When `NETWORK_ERROR` occurs on cold start, verify the isolated Chrome window can load Noon and retry once. When `WAF_OR_CAPTCHA_BLOCKED` occurs, stop the batch and inform the user.
