---
name: noon-research
description: Research Noon marketplace (UAE / Saudi / Egypt) categories, keywords, products, reviews, market structure and time-series price/BSR snapshots using the local noon-research-toolkit CLI or MCP server. Use when the user asks for Noon market research, competitor/price/BSR tracking, review VOC analysis, new-arrival winners, or cross-site UAE/Saudi/Egypt comparisons.
---

# Noon Market Research Skill

Use this skill for any Noon.com marketplace research task. The toolkit is **local-first**: it talks to Noon through a dedicated isolated Chrome profile on loopback CDP port **9333** and stores time-series snapshots in a local SQLite database (`<NOON_HOME>/snapshots.sqlite`, default `~/.noon-cli/snapshots.sqlite`).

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
| Keyword search | `noon search ssd` | `noon_search` |
| Search suggestions | `noon suggest ssd` | `noon_suggest` |
| Product detail | `noon pdp N70139107V` | `noon_pdp` |
| Reviews / VOC | `noon reviews N70139107V --with-ai-summary` | `noon_reviews` |
| Market structure | `noon market-summary data-storage --pages 2` | `noon_market_summary` |
| New-arrival winners | `noon new-winners data-storage --window 30_days` | `noon_new_winners` |
| Save snapshot | `noon snapshot save data-storage` | `noon_snapshot_save` |
| List snapshots | `noon snapshot list` | `noon_snapshot_list` |
| Diff snapshots | `noon snapshot diff` | `noon_snapshot_diff` |
| SKU history | `noon snapshot history N70139107V --days 90` | `noon_snapshot_history` |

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

The session automatically navigates its working tab to `https://www.noon.com/<site>/` whenever the requested site differs from the current tab context, refreshes site cookies/zone headers, and tags every output and SQLite row with the correct site and currency. Always pass the same `--site` to follow-up snapshot commands.

Example three-site comparison:
```bash
noon category data-storage --site uae-en --fulfillment all --pages 1
noon category data-storage --site saudi-en --fulfillment all --pages 1
noon category data-storage --site egypt-en --fulfillment all --pages 1
```

## 4. Noon Field & Filter Caveats (Important)

- **Ads overlap organic listings.** Noon catalog hits contain `is_ad` (normalized to `is_sponsored`). Use `--exclude-ads` and/or `--dedupe` for listings, and trust `market-summary` / `new-winners` which always exclude ads and dedupe by SKU before computing brand share, seller share, price quantiles and rankings.
- **Default fulfillment is `all`.** Do not assume Rocket-only. Pass `--fulfillment rocket|express|global` only when the user explicitly wants that channel. `nbHits` reflects the chosen filter.
- **Facets can show `count: 0`.** Some Noon `facets[].data[].count` values are zeroed; treat facets as available filter values, not reliable counts. Pagination totals (`nbHits`, `nbPages`) come from the catalog response.
- **BSR is inside nudges.** Parse `best_seller_rank` and the `#N in <Category>` nudge text; normalized rows expose `bsr_numeric`, `best_seller_rank`, `bsr_category`.
- **Reviews include machine translations.** `commentTranslation` / `titleTranslation` come from Noon; original Arabic/English text is preserved in `comment` / `title`. Use `--with-ai-summary` for Noon's official review summary.
- **New-arrival and price-drop windows** are filter facets: `--new-arrivals 7_days|30_days|60_days`, `--price-drop 7_days|30_days|365_days`. Availability may differ by site; if a window returns no hits, report that honestly.
- **Rate limit & circuit breaker.** The session serializes calls FIFO and enforces a minimum interval (default 1800ms, never below 1500ms). Transient cold-start `status: 0` network errors (`Failed to fetch`) are retried at most once and otherwise reported as `NETWORK_ERROR` (distinct from WAF). If Noon returns HTTP 403/429, a CAPTCHA or a JS/WAF challenge, the toolkit immediately stops with zero retries and returns `WAF_OR_CAPTCHA_BLOCKED`. **Do not retry WAF blocks in a loop, do not bypass, do not spoof.** Ask the user to verify manually in the isolated Chrome window and resume later.

## 5. Common Research Workflows

### A. Category / Keyword Landscape
1. `noon categories --site uae-en --query storage` to resolve a category slug.
2. `noon category data-storage --site uae-en --pages 2 --exclude-ads --dedupe --format xlsx --out exports/storage.xlsx`.
3. For large results, MCP tools return only `inlineLimit` rows (default 20, max 50) plus totals; pass `outPath` to write full JSON/CSV/XLSX.

### B. Market Structure
```bash
noon market-summary data-storage --site uae-en --pages 2
```
Returns total `nbHits`, ad share, deduplicated brand Top 10 share, BuyBox seller Top 10 share, price quantiles (min/p25/median/p75/max), fulfillment breakdown, BSR coverage/top ranked, rating buckets and low-stock ratio.

### C. New-Arrival Winners
```bash
noon new-winners data-storage --site saudi-en --window 30_days --min-rating 4 --limit 25
```
Organic deduped new arrivals sorted by BSR presence, best BSR rank, rating count, rating value.

### D. Product Deep-Dive & Review VOC
```bash
noon pdp N70139107V --site uae-en
noon reviews N70139107V --site uae-en --verified --ratings 1,2,3 --with-ai-summary
```
Use `pdp` for JSON-LD specs, offer validity (`validFrom`, `priceValidUntil`), `earliestReviewDate`, `otherOffersCount`, and `pdp/carousels` competitor/flash-deal streams (`deal_expires`). Use `reviews` for original text + translations + variants.

### E. Time-Series Tracking (SQLite)
```bash
noon snapshot save data-storage --site uae-en --pages 2
noon snapshot list --site uae-en --target data-storage
noon snapshot diff --site uae-en --target data-storage
noon snapshot history N70139107V --site uae-en --days 90
```
Snapshots persist 4 tables: `snapshot_runs`, `product_snapshots`, `sku_first_seen` (preserves first-seen/earliest review date), and `sku_seller_sightings` (unique seller / 90-day tracking). `diff` reports new/dropped SKUs, price changes, BSR movers, rating velocity, stock changes and BuyBox seller switches with 90-day seller counts. Use `--db <path>` to isolate verification databases.

## 6. Response Envelope & Error Handling

Every CLI command and MCP tool returns:
```json
{ "ok": true, "meta": { "command": "...", "site": "uae-en", "currency": "AED", "savedTo": null }, "data": {}, "error": null }
```
On failure `ok=false` and `error` has `{ code, message, remediation, details }`. Important codes: `CHROME_NOT_FOUND`, `CHROME_NOT_READY`, `WAF_OR_CAPTCHA_BLOCKED`, `NETWORK_ERROR`, `SITE_SWITCH_FAILED`, `INVALID_ARGS`, `SNAPSHOT_NOT_FOUND`, `UPSTREAM_HTTP_ERROR`.

When `CHROME_NOT_READY` occurs, guide the user to run `noon browser start` (not to touch their main browser). When `NETWORK_ERROR` occurs on cold start, verify the isolated Chrome window can load Noon and retry once. When `WAF_OR_CAPTCHA_BLOCKED` occurs, stop the batch and inform the user.
