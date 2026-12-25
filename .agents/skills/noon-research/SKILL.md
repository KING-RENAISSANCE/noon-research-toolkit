---
name: noon-research
description: Research Noon marketplace (UAE / Saudi / Egypt) categories, keywords, products, reviews, market structure and time-series price/BSR snapshots using the local noon-research-toolkit CLI or MCP server. Use when the user asks for Noon market research, competitor/price/BSR tracking, review VOC analysis, new-arrival winners, or cross-site UAE/Saudi/Egypt comparisons.
---

# Noon Market Research Skill

Use this skill for any Noon.com marketplace research task. The toolkit (v1.6.0) is **local-first**: it talks to Noon through a dedicated isolated Chrome profile on loopback CDP port **9333** and stores time-series snapshots in a local SQLite database (`<NOON_HOME>/snapshots.sqlite`, default `~/.noon-cli/snapshots.sqlite`).

## 1. Choose the Interface

- **Prefer the `noon` CLI** when you have terminal access (token-efficient, uniform JSON envelope, easy file export to JSON/CSV/XLSX).
- **Use the `noon-mcp` MCP server** when the client cannot run shell commands or prefers native tool calls. The 19 MCP tools map 1:1 to CLI commands (v1.2 added `noon_pdp_batch`; v1.3 added persistent-session auto-reconnect on Chrome restart; v1.4 had 17 tools incl. `noon_download_images`; v1.5 added the 18th `noon_reviews_batch` and 19th `noon_fx`; v1.6 adds fulfillment/delivery signals, `--with-earliest` / `withEarliest`, and `earliest_review_date` on existing tools without changing the 19-tool count).
- Both surfaces share the exact same `src/core/` engine, the same error codes and the same JSON envelopes.

> **Skill folders (e.g. `~/.workbuddy/skills/noon-research/`) contain ONLY `SKILL.md`, NOT `bin/noon.mjs`. Never run `node <skill-dir>/bin/noon.mjs`. Use global `noon` if linked, otherwise use the 19 mounted `noon_*` MCP tools directly.**
>
> **CLI fallback (Round 2 §0):** if `noon` is not on PATH (`where noon` / `which noon` finds nothing), locate the cloned repo and run `node <toolkit-dir>/bin/noon.mjs ...` directly (e.g. `node E:\noon\bin\noon.mjs fx AED/CNY`), and verify `npm link` / `where noon`.

### MCP Parameter Cheat-Sheet

- `sweepSorts` / `sorts`: merge multiple sort slices (`popularity,price_asc,price_desc,new_arrivals`) for broader coverage; check `matched_sorts` and `rank_on_page`.
- `startPage`: 1-based starting page for sharded pagination (category `pages: 1..50`, search `pages: 1..10`; e.g. `startPage: 11, pages: 2` fetches pages 11–12).
- `exactTitle`: case-insensitive word-boundary title match supporting `|` terms (e.g. `msata|ngff`, `M.2`, `2.5"`); use `titleInclude` / `titleExclude` for free regex.
- `keepOffers`: preserve distinct seller offers per SKU (dedupe by `sku + offer_code`) with `offer_count_in_listing` / `seen_offer_codes`.
- `rankBy` / `top`: local ranking (`rating_count|rating_value|bsr|effective_price_asc|effective_price_desc|discount_pct`) and top-N slice after dedupe/title filters.
- `includeFacets`: full raw `facets` are omitted from inline responses by default; compact `facetSummary` is always returned and `facetsOmittedInline: true` flags the omission. Set `includeFacets: true` only when raw facets are truly needed.
- Best practice for large results: set `inlineLimit: 1` and pass `outPath` (`.json`/`.csv`/`.xlsx`) so the full list (and full `facets` for full JSON exports) lands on disk instead of flooding the context window.
- `noon_reviews`: `mode: "full"|"images"` (default `full`; `auto`/`ssr` normalize to `full`), `page`, `pages` (`1..20`), `allPages`, `imagesOnly`, `grouped`, `ratings`, `verifiedOnly`, `sort`, `withAiSummary`, `withEarliest`.
- `noon_reviews_batch`: `skus` / `inputPath`, `mode`, `grouped` (batch default `false`), `page`, `pages`, `allPages`, `ratings`, `verifiedOnly`, `imagesOnly`, `sort`, `withAiSummary`, `withEarliest`, `checkpointPath`, `resume`, `inlineLimit`, `outPath`, `format`; WAF partial export uses 3-sheet XLSX `Summary` / `Reviews` / `Meta`.
- `noon_pdp` / `noon_pdp_batch`: fulfillment signals on `allOffers` / batch `Products` and `Offers` rows: `fulfillment_flags`, `is_fbn`, `is_global`, `is_longhaul`, `is_marketplace`, `is_cross_border_official`, `fulfillment_channel`, `fulfillment_channel_note`, `delivery_eta_text`, `estimated_delivery_date`, `estimated_delivery_date_iso`, `delivery_days_estimate`, `offer_badges`, `store_name`, `partner_code`.
- `noon_fx`: `pair` / `base` / `quote` / `site` (default `AED/CNY`), `source` (`auto|boc|jsdelivr`), `quoteType` (`spot_sell|spot_buy|boc_conversion|cash_sell|cash_buy`), `outPath`, `format` — zero Chrome.

| Goal | CLI | MCP tool |
|---|---|---|
| Start isolated Chrome | `noon browser start` | `noon_browser_start` |
| Check Chrome status | `noon browser status` | `noon_browser_status` |
| Diagnose CDP/site/SQLite | `noon doctor --site uae-en` | `noon_doctor` |
| Category tree | `noon categories --query storage` | `noon_categories` |
| Category listing | `noon category data-storage` | `noon_category` |
| Keyword search | `noon search ssd` or `noon search "https://www.noon.com/saudi-en/search/?q=SATA%20SSD"` | `noon_search` |
| Search suggestions | `noon suggest ssd` / `noon suggest "SATA Solid State Drive" --no-fallback` | `noon_suggest` |
| Product detail | `noon pdp N70139107V --fast --out pdp.json` or `--ssr --no-carousels` | `noon_pdp` |
| Batch product detail | `noon pdp --batch skus.txt --out pdp-batch.xlsx` | `noon_pdp_batch` |
| PDP fulfillment/delivery signals | `noon pdp N70139107V --fast` (see `fulfillment_channel`, `delivery_days_estimate`) | `noon_pdp` |
| Product images / thumbnails | `noon images products.json --out-dir exports/images --embed-xlsx exports/thumbs.xlsx` | `noon_download_images` |
| Reviews / VOC | `noon reviews N70139107V --with-ai-summary` | `noon_reviews` |
| Full-text reviews (multi-page, variant attribution) | `noon reviews N70139107V --mode full --page 1 --pages 3` / `--all-pages` | `noon_reviews` (`mode: "full"`) |
| Image-only reviews | `noon reviews N70139107V --mode images --pages 2` | `noon_reviews` (`mode: "images"`) |
| Variant-level review counts | `noon reviews N1 --no-grouped` (single default `grouped=true`) | `noon_reviews` (`grouped: false`) |
| Earliest/latest review date proxy | `noon reviews N70139107V --with-earliest` | `noon_reviews` (`withEarliest: true`) |
| Batch reviews + checkpoint | `noon reviews --batch skus.txt --no-grouped --out reviews.xlsx` | `noon_reviews_batch` |
| FX rate (zero Chrome) | `noon fx AED/CNY` or `noon fx EGP/CNY --source auto` | `noon_fx` |
| Market structure | `noon market-summary data-storage --pages 2` or `noon market-summary --query "sata ssd"` | `noon_market_summary` |
| New-arrival winners | `noon new-winners data-storage --window 30_days` or `noon new-winners --query "sata ssd"` | `noon_new_winners` |
| Save snapshot | `noon snapshot save data-storage` or `noon snapshot save --query "SATA SSD"` | `noon_snapshot_save` |
| List snapshots | `noon snapshot list --query "SATA SSD"` | `noon_snapshot_list` |
| Diff snapshots | `noon snapshot diff --query "SATA SSD"` | `noon_snapshot_diff` |
| SKU history | `noon snapshot history N70139107V --days 90` | `noon_snapshot_history` |
| Title regex filter | `--title-include "^samsung" --title-exclude "portable"` on `category` / `search` / `market-summary` / `new-winners` | `titleInclude` / `titleExclude` |
| Multi-sort coverage | `--sweep-sorts` / `--sorts popularity,price_asc,price_desc,new_arrivals` on catalog/market-summary/new-winners/snapshot | `sweepSorts` / `sorts` |
| Multi-offer transparency | `--keep-offers` on `category` / `search` / `snapshot save` | `keepOffers` |
| Local ranking / Top-N | `--rank-by rating_count\|rating_value\|bsr\|effective_price_asc\|effective_price_desc\|discount_pct` / `--top <n>` | `rankBy` / `top` |
| Exact title word-boundary filter | `--exact-title "msata\|ngff"` on `category` / `search` / `market-summary` / `new-winners` | `exactTitle` |
| Sharded category pagination | `--pages 1..50` / `--start-page <n>` (search max 1..10) | `pages` / `startPage` |
| Inline facet trimming | full `facets` in exported files; compact inline | `includeFacets` |
| Same-day snapshot replace | `noon snapshot save ... --replace-today` | `replaceSameDay` |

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

- **Price fields and the `best_price` correction (v1.3.0).** `price` is the listing original/list (strikethrough) price and `sale_price` is the promotional price. **`best_price` is Best Price with offers** — a conditional coupon/offer price (for example the new-user coupon code `FIRST15`), **NOT a historical minimum price**. Search/category hits normally return `best_price: null`; carousels and PDP carry conditional coupon offers in v3 API `discountTags` / `bestPriceWithOffers` / `paymentOffers` / `cobrandCashback` or in `--ssr` DOM `[data-qa="pdp-best-price-v2"]`. The historical minimum price window is `lowest_price_window` (derived from `nudges[code="price"]`: `7_days` / `30_days` / `365_days`) and the `--price-drop` filter — never read `best_price` as historical minimum. **Strikethrough/listing price caveat:** listing `price` and PDP `listPrice` can come from different source semantics, so do not assume PDP `listPrice` equals the listing's strikethrough `price`; compare across pages with `effective_price` / `salePrice` instead. v1.1 adds **`effective_price`** = `sale_price ?? price ?? best_price` (the actual selling price) to every normalized row, and outputs `priceField: "effective_price (sale_price ?? price ?? best_price)"` in catalog and summary responses. Use `effective_price` (not raw `price`) for price bands and price-drop analysis.
- **CRITICAL `stock` caveat (v1.3.0).** API `stock` is a **regional/offer-level quota** (typically 1–3, capped at 10, fluctuates minute-to-minute) and is **NOT total seller warehouse stock**. The frontend `"Only X left"` text comes from **`low_stock_nudge_value`**, which can differ from `stock`; never treat `stock` as full inventory or a direct cross-channel sales-volume measure. Catalog rows expose `low_stock_nudge_value` (explicit API value or regex fallback from `"Only X left"` / `"Last X"` text), `lowest_price_window`, and `nudges_structured` (`[{ code, text }]`), while keeping `stock`, `low_stock_nudge`, `is_selling_fast`, and `badges_or_nudges` intact.
- **Historical 30-day no-backfill caveat (v1.3.0).** Noon's 7/30/365-day lowest-price and new-arrival windows (`--price-drop`, `--new-arrivals`, `lowest_price_window`) are server-side current-state flags/filters only; there is no native historical time-series backfill. Local SQLite snapshots accumulate only from your first capture forward, so use `snapshot save` repeatedly (or `--replace-today` for same-day refreshes) to build 30-day/90-day history; never claim historical 30-day coverage that was not collected.
- **Brand dictionary, case-folding and `brand_source`.** Raw `brand` and `brand_code` are preserved untouched. v1.2 builds the official brand facet dictionary from `facets[code="brand"]` (`extractBrandFacetMap`) and populates **`brand_canonical`** + **`brand_source`**: `brand` (raw brand non-empty), `brand_facet` (`brand: null` + `brand_code: "kingspec"` -> `KingSpec` via the official dictionary), `brand_code` (code-only fallback, reusing same-batch `brand`+`brand_code` mappings when available), `generic` (`brand_code: "generic"` -> `(generic)`, tracked separately), or `unknown` (`(unknown)`). Case variants (`crucial`/`Crucial`/`CRUCIAL`, `sandisk`/`SanDisk`) still merge to one canonical label. `market-summary` reports `brandNormalization: "case-folded"`, `unknownBrandCount` / `unknownBrandSharePct`, `genericBrandCount` / `genericBrandSharePct`, and `brandSourceBreakdown`; all shares sum consistently.
- **Native `plp_specifications` and `is_selling_fast`.** Catalog rows expose cleaned `plp_specifications` (object or `null`) and `is_selling_fast` (`true` when the hit flag is true, a nudge has `code: "selling_fast"`, or nudge text matches `/selling\s*(?:out\s*)?fast/i`). `market-summary` reports `sellingFast: { count, sharePct }` over organic items.
- **Shared review pools (important).** Noon shares the same review pool across variant SKUs (e.g. 4 capacity variants with identical `brand` + `rating_value` + `rating_count`). **Never sum `rating_count` across variants naively.** v1.2 annotates rows with `suspected_shared_review_pool`, `review_pool_key`, `review_pool_sku_count`, exposes catalog-level `sharedReviewPoolGroupCount` / `sharedReviewPoolSkuCount`, and adds to `market-summary.ratingStats`: `dedupedSeriesRatingCount` (each shared pool counted once), `sharedReviewPoolGroupCount`, `sharedReviewPoolSkuCount`, `sharedReviewPoolGroups`, and `sharedReviewPoolWarning`. `ratingStats.totalRatingCount` remains the raw SKU sum for backwards compatibility; use `dedupedSeriesRatingCount` for series-level review scale.
- **High ad share and pagination caps with coverage metrics.** Noon search pages can contain a high ad ratio (~35%+ typical). Catalog results expose fetch-level `adCount`, `adSharePct`, and `organicRawCount = rawRowCount - adCount`; use `--exclude-ads` / `--dedupe` for listings and trust `market-summary` / `new-winners` which exclude ads and dedupe by SKU. Search results can only be fetched for `--pages 1..10`; **category results support `--pages 1..50` plus `--start-page <n>` (`startPage`)** for sharded deep pagination (`maxPagesAllowed`, `startPage`, `endPage` are returned). When `nbHits > nbPages * effectivePerPage` (`effectivePerPage` = `hitsPerPage` or first-page hit count or 50), `pagesCapped: true` flags that total hits were truncated by the page cap -- never treat `nbHits` as fully collected. v1.2 adds `coveragePct` (`organicUniqueBeforeFilter / nbHits`, capped at 100), `coverageNote`, and `organicUniqueBeforeFilter`; v1.4 adds `bsrCoveragePct` and `ratedCoveragePct` over final items (also in CLI/MCP `meta`). `--sweep-sorts` (default `popularity,price_asc,price_desc,new_arrivals`; `--sorts` custom list) merges multiple sort slices with cross-slice SKU dedupe, writes `matched_sorts` per row (e.g. `popularity,price_asc`), and reports `sweepSorts`, `sortsFetched`, and `perSliceStats`. `rating` duplicates `popularity` on Noon so it is not in `DEFAULT_SWEEP_SORTS`.
- **Title regex filters.** `--title-include <regex>` / `--title-exclude <regex>` (MCP: `titleInclude` / `titleExclude`) are case-insensitive JavaScript regexes applied to `item.name || ''` after dedupe/ads filtering in `category`/`search` (and keyword/category `market-summary`/`new-winners`). Invalid regex throws `INVALID_ARGS`. Output records `filteredOutCount` and `titleMatchSharePct` (kept / pre-filter share), while fetch-level `rawRowCount`, `adCount`, `adSharePct` stay intact and `filters.titleInclude` / `filters.titleExclude` are echoed.
- **`suggest` prefers short roots.** Noon suggestions match short prefixes/roots; multi-word long phrases (e.g. `"SATA Solid State Drive"`) often return 0 items. v1.1 returns a `hint` and, unless `--no-fallback` (MCP `fallback: false`) is passed, tries at most two bounded fallback candidates sequentially (3+ tokens: first two words then first word; 2 tokens: first word; exact `q` excluded case-insensitively) and stops on the first non-empty hit, populating `fallbackQuery`, `fallbackCount`, `fallbackSuggestions` while `suggestions` remains `[]`. WAF errors during fallback propagate immediately with zero retries.
- **Ads overlap organic listings.** Noon catalog hits contain `is_ad` (normalized to `is_sponsored`). Use `--exclude-ads` and/or `--dedupe` for listings, and trust `market-summary` / `new-winners` which always exclude ads and dedupe by SKU before computing brand share, seller share, price quantiles and rankings.
- **Default fulfillment is `all`.** Do not assume Rocket-only. Pass `--fulfillment rocket|express|global` only when the user explicitly wants that channel. `nbHits` reflects the chosen filter.
- **Fulfillment & delivery caveat (v1.6.0).** Noon flags distinguish `rocket` (Supermall / noon Express 60-minute promise), `fbn` (Fulfilled by Noon local warehouse), `global` (official cross-border noon Global, `is_global: true`, `is_cross_border_official: true`) and `longhaul` (Noon tooltip: *"Sourced by the seller after you order, so delivery takes longer than usual"* — extended seller sourcing lead time; `is_longhaul: true`, `is_global: false`, `is_cross_border_official: false`, NOT officially labeled cross-border by Noon). `parseEstimatedDeliveryDate` handles Noon's PDP v3 `MM-DD-YYYY, HH:mm:ss` timestamp (`estimated_delivery_date`) while keeping HTML-cleaned human-readable `delivery_eta_text` (`GET IN <b>1 HR 30 MINS</b>` -> 0 days; `Get it <b>Tomorrow</b>` -> 1; `Get it by <b>27 Dec</b>` -> calendar day diff).
- **Review count scopes & earliest-date proxy (v1.6.0).** `earliestReviewDate` / `latestReviewDate` come from `extractReviewDateBounds`; by default they only cover fetched pages (`earliestReviewDateComplete: false`). `--with-earliest` / `withEarliest` performs a 1-jump fetch of the last page under `sort=time` when `totalPages > endPage` (no extra pages, no WAF retries) and sets `earliestReviewDateScope: "time_sort_last_page"` / complete true. **Listing-date proxy (上架时间说明)：Noon exposes no official product listing/launch date (`listedAt`); `earliest_review_date` is strictly this listing's earliest written review date（该链接的最早评论时间，非官方上架日期）.** Batch `summaryRows` expose `earliest_review_date`, `latest_review_date`, `earliest_review_date_complete`, `earliest_review_date_scope`, `earliest_review_date_note`. **241 vs 72 vs 12 vs 11:** `241` = family star rating count (`product_rating.count`, includes star-only ratings), `72` = family written comments (`familyCommentCount` / `summary.totalCommentCount`), `12` = variant written comments (`grouped=false` `summary.commentCount`), `11` = photo-only unique reviews (`mode=images` / `images-list`, e.g. 22 photo rows deduped to 11); never sum variants or equate these scopes.
- **Facets can show `count: 0`.** Some Noon `facets[].data[].count` values are zeroed; treat facets as available filter values, not reliable counts. Pagination totals (`nbHits`, `nbPages`) come from the catalog response.
- **BSR is inside nudges.** Parse `best_seller_rank` and the `#N in <Category>` nudge text; normalized rows expose `bsr_numeric`, `best_seller_rank`, `bsr_category`.
- **Reviews include machine translations.** `commentTranslation` / `titleTranslation` come from Noon; original Arabic/English text is preserved in `comment` / `title`. Use `--with-ai-summary` for Noon's official review summary.
- **New-arrival and price-drop windows** are filter facets: `--new-arrivals 7_days|30_days|60_days`, `--price-drop 7_days|30_days|365_days`. Availability may differ by site; if a window returns no hits, report that honestly.
- **Rate limit & circuit breaker.** The session serializes calls FIFO and enforces a minimum interval (default 1800ms, never below 1500ms). Transient cold-start `status: 0` network errors (`Failed to fetch`) are retried at most once and otherwise reported as `NETWORK_ERROR` (distinct from WAF). If Noon returns HTTP 403/429, a CAPTCHA or a JS/WAF challenge, the toolkit immediately stops with zero retries and returns `WAF_OR_CAPTCHA_BLOCKED`. **Do not retry WAF blocks in a loop, do not bypass, do not spoof.** Ask the user to verify manually in the isolated Chrome window and resume later.

## 6. v1.6.0 / v1.5.0 / v1.4.0 / v1.3.0 Capabilities, Coverage, Images, Reviews, FX & Real-World Caveats

- **v1.6.0 fulfillment & delivery signals.** Added/exported `parseEstimatedDeliveryDate` and `classifyFulfillmentChannel`; `normalizeApiOffer`, `normalizePdpApiResponse` and `flattenPdpForBatch` now expose `fulfillment_flags`, `is_fbn`, `is_global`, `is_longhaul`, `is_marketplace`, `is_cross_border_official`, `fulfillment_channel`, `fulfillment_channel_note`, `delivery_eta_text`, `estimated_delivery_date`, `estimated_delivery_date_iso`, `delivery_days_estimate`, `offer_badges`, `store_name`, `partner_code` (PDP `--batch` `Products` rows and `Offers` sheet; `normalizePdpApiResponse` exposes both snake_case and camelCase). Channel priority: `rocket` > `fbn` > `express` > `global` > `longhaul` > `marketplace` > `unknown`; missing flags with `store_name`/`partner_code` infer `marketplace`. Only `global` sets `is_global: true` and `is_cross_border_official: true`; `longhaul` means *"Sourced by the seller after you order, so delivery takes longer than usual"* (`is_longhaul: true`, `is_global: false`, `is_cross_border_official: false`).
- **v1.6.0 review date bounds & `withEarliest`.** Added/exported `extractReviewDateBounds`; `fetchReviews` / `noon reviews` accept `withEarliest` (CLI `--with-earliest`, MCP `withEarliest`) and return `earliestReviewDate`, `latestReviewDate`, `earliestReviewDateComplete`, `earliestReviewDateScope`, `earliestReviewDateNote` plus explicit listing-date-proxy caveats (**上架时间说明：Noon 无官方上架日期字段，`earliest_review_date` 严格为该链接的最早评论时间，非官方上架日期**). When `sort=time` and `totalPages > endPage`, `withEarliest` performs exactly one last-page jump fetch (`1-jump last-page fetch`), keeps the requested page reviews separate, increments `pagesFetched`, and marks complete with scope `time_sort_last_page`. Non-time sorts never jump and stay incomplete unless all pages were fetched; WAF/403 aborts immediately with 0 retries. `fetchReviewsBatch` / `flattenReviewsBatchSku` add `earliest_review_date`, `latest_review_date`, `earliest_review_date_complete`, `earliest_review_date_scope`, `earliest_review_date_note`, `with_earliest` to `summaryRows`.
- **241 vs 72 vs 12 vs 11 review count explanation.** A Noon product (e.g. Samsung 870 EVO) can show four different numbers at once: `241` is the family-level star rating total (`product_rating.count`, including star-only ratings without text, shared across variants); `72` is the family-level written comment total (`familyCommentCount` / `summary.totalCommentCount`); `12` is the current variant-level written comment count (`grouped=false` `summary.commentCount` or breakdown comment sum); `11` is the photo-only unique review count from `mode=images` (`images-list`, e.g. 22 photo rows deduplicated by `uid` to 11). Never sum across variants and never treat `rating_count`, `familyCommentCount`, `variantCommentCount` and `mode=images` counts as the same scope; `earliestReviewDate` is strictly a listing-date proxy (that listing's earliest written review date / 该链接的最早评论时间).

- **v1.5.0 `noon reviews` dual modes (`--mode full|images`).** `full` (default; `auto`/`ssr` alias full) loads `customer-reviews/<slug>/<sku>/` SSR pages via `loadPageSnapshot` and reads `window.__TSR_ROUTER__.state.matches[].loaderData.reviewList` (snapshot exposes `reviewLoaderData`). It resolves `slug` / `offerCode` from explicit args, a Noon product URL (`/<slug>/<SKU>/`), or the fast v3 PDP API; paginates `page` / `pages 1..20` / `--all-pages`; dedupes across pages by `uid` (fallback `${sku}|${updatedAt}|${rating}|${title}|${comment}`); and attributes variants with `attributeReviewVariant` (`variant_label`, `variant_attributes`, `attribution_source`: `variant_tag|sku_match|sibling_sku_unlabeled|unknown`, `matched_target_sku`) plus `variantBreakdown` from `summarizeVariantBreakdown`. `images` calls `mp-trust-api/product-reviews/sku/images-list` (photo-bearing reviews only), dedupes photo rows by `uid` (merging `images[]`) across `hasMore` pages, and returns `rawPhotoRowCount` / `duplicatePhotoRowCount` / `rawTotalPhotoRows` / `reviewScope: "images_only"` with explicit caveats. `withAiSummary` works in both modes.
- **v1.5.0 `grouped=true/false` and Noon family-level star rating caveat.** Single-SKU default is `grouped=true` (family-level reviews + `breakdown`); `--no-grouped` / `grouped: false` returns variant-level `summary.commentCount` and sets `variant_comment_count_source: "grouped_false_summary"`. With `grouped=true`, `variantCommentCount` is the `breakdown` comment-count sum (`breakdown_comment_sum`) and `variantCommentSharePct` compares it to `familyCommentCount`. **Noon star rating and rating count are family/variant-level (shared across variant SKUs) — never treat them as SKU-specific or sum across variants.**
- **v1.5.0 batch reviews (`noon reviews --batch` / `noon_reviews_batch`, 18th MCP tool).** Accepts `.txt`/`.csv`/`.json`/`--skus`; batch default `grouped=false`; resumable NDJSON `checkpointPath` indexed by both requested `sku` and `summaryRow.sku`; flattens `summaryRows` (`variant_label`, `family_rating_value`, `family_rating_count`, `family_comment_count`, `variant_comment_count`, `variant_comment_count_source`, `variant_comment_share_pct`, `internal_comment_count`, `external_comment_count`, `image_only_count`, `star_5_comments..star_1_comments`, `fetched_unique_reviews`, `raw_row_count`, `duplicate_count`, `pages_fetched`, `total_pages`, `pages_capped`, `data_source`, `reviews_url`) and `reviewRows`; WAF aborts immediately with 0 retries and attaches `partialResult` in `error.details`; exports 3-sheet XLSX (`Summary`/`Reviews`/`Meta`), JSON `{ meta, summaryRows, reviewRowCount }`, or CSV (`summaryRows`).
- **v1.5.0 `noon fx` / `noon_fx` (19th MCP tool, zero Chrome).** Strict HTTPS host allowlist (`www.boc.cn`, `cdn.jsdelivr.net`), explicit `--proxy` or `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` via HTTP CONNECT tunnel, never `--noproxy`; HTTP 403/429 throws `WAF_OR_CAPTCHA_BLOCKED` with 0 retries. Parses BOC WHPJ HTML (`parseBocWhpjHtml`, `BOC_CURRENCY_MAP`) for `AED/CNY`, `SAR/CNY`, etc. (`bocQuotes` includes all 5 per-100 and per-1 rates + `publishedAt`); `CNY/AED` inverts correctly; `EGP/CNY` not listed on BOC falls back seamlessly to jsDelivr in `auto` mode with `fallbackFrom: "boc"` / `fallbackReason: "currency_not_listed_on_boc"`; `source: "boc"` throws `INVALID_ARGS` with remediation. Never opens Chrome.

- **v1.4.0 PDP batch field parity.** `pdp --batch` / `noon_pdp_batch` rows now include `best_seller_rank`, `bsr_numeric`, `bsr_category` (parsed from `best_seller.best_seller_explore_cta` rank/category_code/title with nudge fallback), `image_url`, `image_count`, `image_urls`, `description`, `feature_bullets`, `ai_overview` (JSON string when object), `low_stock_nudge_value`, `is_selling_fast`, `lowest_price_window`, `nudges_structured`, `best_price_stackable`, plus all existing coupon columns. `normalizePdpApiResponse` also exposes `bestSellerRank`, `bsrNumeric`, `bsrCategory`, `lowStockNudge`, `lowStockNudgeValue`, `isSellingFast`, `lowestPriceWindow`, `nudgesStructured`.
- **v1.4.0 category pagination and exact title filter.** Category supports `pages: 1..50` (search stays `1..10`) and `startPage` (1-based shard start). `--exact-title` / `exactTitle` uses `buildExactTitleRegex` word-boundary matching (`msata|ngff`, `M.2`, `2.5"` do not match unrelated substrings) and works alongside `titleInclude` / `titleExclude`; `filteredOutCount` / `titleMatchSharePct` include exact-title filtering. Catalog results include `bsrCoveragePct`, `ratedCoveragePct`, `startPage`, `endPage`, `maxPagesAllowed`.
- **v1.4.0 MCP facet payload trimming.** Inline list responses omit raw `facets` by default and return compact `facetSummary` (`[{ code, name, optionCount }]`) with `facetsOmittedInline: true`; pass `includeFacets: true` for raw facets inline. Full `outPath` JSON export keeps the full raw `facets` untouched.
- **v1.4.0 single-coupon stackability.** `parseConditionalCouponOffer`, v3 PDP normalization and SSR `bestPriceWithOffers` now always carry `stackable: false` and `couponRule: "best_single_coupon_only"` (best-single-coupon estimate only; never stack multiple coupons), explicitly `bestPriceWithOffers.stackable: false`; batch rows expose `best_price_stackable`.
- **v1.4.0 Noon CDN image downloader (`noon images` / `noon_download_images`).** Downloads images from `https://*.nooncdn.com` / `https://*.noon.com` only (HTTPS allowlist, never SSRF) with the local/system proxy or `--proxy`, never `--noproxy`, never `--no-proxy-server`. The request deliberately sends `Accept: image/jpeg,image/png,*/*;q=0.8` (omits AVIF/WebP) so `f.nooncdn.com` returns Excel-compatible JPEG/PNG. Supports JSON envelopes, CSV, and XLSX input; saves `<sku>.<ext>`, skips existing non-empty files on resume (`overwrite: false`), writes `manifest.json`, validates magic bytes (jpg/png/webp/avif), and aborts immediately on HTTP 403/429 (`WAF_OR_CAPTCHA_BLOCKED`, 0 retries) saving partial manifest/workbook. `--embed-xlsx` / `embedXlsxPath` writes a styled workbook with `Products` (thumbnail width 14, row height 65, embedded JPEG/PNG previews) and `Meta` sheets. This command does not open Chrome or `NoonSession`. 17 MCP tools total (`noon_download_images` is the 17th).
- **Real-world caveats (v1.4.0).**
  - **long-tail missing list brand/rating**: long-tail listing hits often omit `brand` / `rating_value` / `rating_count`; enrich them via `pdp_batch` (`noon pdp --batch` / `noon_pdp_batch`) instead of treating nulls as zero-rating/no-brand.
  - **seller specs dirty values & 1000/1024**: seller-entered specifications can be inconsistent/dirty (e.g. `1TB` vs `1000GB`, unit confusion `1000/1024`); normalize units carefully and verify against title/description rather than trusting one spec field.
  - **`Generic` hiding small brands**: a `brand_code: "generic"` (`Generic`) row can hide the real small brand; inspect `description`, `plp_specifications`, feature bullets and product image before concluding brand share.
  - **BSR head-only & `sweepSorts` `rank_on_page`**: list BSR only appears on head/top-ranked products and may be per-sort-slice; always record `page` + `rank_on_page` and use `sweepSorts` / `matched_sorts` to understand slice-specific positioning. Check `bsrCoveragePct` / `ratedCoveragePct` before extrapolating.

- **MCP persistent auto-reconnect (F-01, v1.3.0).** The CDP client exposes close listeners and `isConnected()` health checks; `NoonSession` detects simulated/socket close, reconnects **at most once** on a CDP disconnect, and throws structured `CHROME_NOT_READY` (never raw `UNKNOWN_ERROR`) if the reconnect/retry still fails. `403/429/CAPTCHA/WAF` always stops immediately with `WAF_OR_CAPTCHA_BLOCKED` and **0 retries** (never triggers reconnect retry). MCP `getSession()` resets unhealthy shared sessions; `noon_browser_start` resets the shared session when wsUrl changes or the session is unhealthy; `noon_browser_status` and `noon_doctor` return `mcpSession: { connected, wsUrl, matchesBrowser? }`.
- **PDP conditional coupon / best price (F-02, v1.3.0).** v3 PDP API normalizes `primaryOfferRaw.discount_tags` (fallback single `discount_tag_code` / `discount_tag_title` / `discount_tag_detail` / `discount_tag_terms`) into `discountTags` (`{ code, title, detail, terms, autoApplied, url }`), `allCouponCodes`, and `bestPriceWithOffers` (`{ price, save, couponCode, title, detail, terms, minOrderAmount, capAmount, conditional: true, source: "v3_discount_tags_estimated" }`; e.g. `FIRST15` 15% off 515 -> 437.75, save 77.25; `RAK50` capped at 50 with min order 300). It also extracts `paymentOffers` (`[{ name, message }]`) and `cobrandCashback`. `--ssr` reads `[data-qa="pdp-best-price-v2"]` and maps a valid price to `bestPriceWithOffers` (`source: "pdp_dom_best_price_v2"`); batch PDP rows add `best_price_with_offers`, `best_price_save`, `best_price_coupon_code`, `best_price_conditional`, `all_coupon_codes`.
- **Multi-offer transparency and pre/post-filter metadata (F-04 / F-07, v1.3.0).** `--keep-offers` (MCP `keepOffers`) dedupes by `sku + offer_code` so distinct seller offers of the same SKU are preserved while identical duplicate rows are removed; rows carry `offer_count_in_listing` and `seen_offer_codes`; catalog results and CLI/MCP `meta` expose `multiOfferSkuCount`, `hitsPerPageObserved` (e.g. `[50, 50]`), and `keepOffers`. `snapshot save` distinguishes fetch-level pre-filter values (`rawRowCount`, `adCount`, `adSharePct`, `fetchedRawRowCount`, `fetchedAdCount`, `fetchedAdSharePct`) from saved values (`savedRowCount`, `savedAdCount`).
- **Local ranking and Top-N (F-09, v1.3.0).** `--rank-by rating_count|rating_value|bsr|effective_price_asc|effective_price_desc|discount_pct` and `--top <n>` (MCP `rankBy` / `top`) run locally after dedupe and title filters; null/NaN metrics sort last; deterministic tie-breakers are `rating_count desc -> bsr_numeric asc -> sku asc`; invalid `rankBy`/`top` throws `INVALID_ARGS` before any network request.
- **Snapshot comparability and same-day replace (F-08, v1.3.0).** `snapshot diff` returns `comparable` and `comparabilityWarnings` both at top level and inside `summary`, warning when snapshots are same-day `< 1 hour` apart, have different `pagesFetched`, or different `fulfillmentFilter`. `snapshot save --replace-today` (MCP `replaceSameDay: true`) deletes existing same-site/sourceType/targetKey/same-day runs in the same transaction (cascading `product_snapshots`) and returns `replacedRunIds`. Historical 30-day data cannot be backfilled from Noon; only local snapshots accumulate forward.

- **Fast v3 PDP JSON API.** `noon pdp <sku>` defaults to `--mode auto`: it calls `GET /_vs/nc/mp-customer-catalog-api/api/v3/u/-/<SKU>/p/` first (`dataSource: "catalog_v3_pdp_api"`, typically ~0.5s) returning full `specifications`, `allOffers` (all competing sellers), `totalOffersCount` / `otherOffersCount` / `minOfferPrice` / `maxOfferPrice`, `groups`, `fbtOffers`, `bestSeller`, and `aiOverview`. If the API has no `product` or throws a non-WAF error, `auto` falls through to SSR JSON-LD (`dataSource: "pdp_ssr_ldjson"`). `--fast` forces API mode (throws `UPSTREAM_HTTP_ERROR` if no product); `--ssr` forces SSR JSON-LD (use when `earliestReviewDate` from JSON-LD is required); `--no-carousels` skips `/pdp/carousels`. MCP `noon_pdp` exposes `mode` and `withCarousels`.
- **Resumable batch PDP.** `noon pdp --batch <file>` (MCP `noon_pdp_batch`) accepts `.txt` (one SKU/URL per line, blank and `#` comments ignored), `.csv` (`sku` / `SKU` / `product_url` column), `.json` (v1.1 `{ items }` / `{ winners }` envelopes or arrays of strings/`{ sku }` objects), or `--skus s1,s2` (MCP `skus` / `inputPath`). It fetches sequentially and appends each completed SKU as an NDJSON checkpoint line (`<out>.checkpoint.jsonl` by default, override with `--checkpoint` / MCP `checkpointPath`); reruns skip already-`ok: true` SKUs automatically (`--no-resume` / `resume: false` disables). XLSX exports 4 sheets: `Products`, `Specifications`, `Offers`, `Meta`; JSON exports `{ meta, rows, specRowCount, offerRowCount }`. Non-WAF per-SKU failures are recorded in `errors` and the batch continues. Any `WAF_OR_CAPTCHA_BLOCKED` aborts remaining SKUs immediately with 0 retries, preserves partial rows in `error.details.partialResult`, and (when `--out`/`outPath` is set) writes the partial results before emitting the WAF error envelope with `savedTo` and `checkpointPath`.
- **Coverage / multi-sort passthrough.** `coveragePct`, `coverageNote`, `sweepSorts`, `sortsFetched`, `sharedReviewPoolGroupCount`, `sharedReviewPoolSkuCount` appear in `market-summary`, `new-winners`, CLI `meta`, MCP `buildExportMeta` JSON envelopes, and the XLSX `Meta` sheet.
- **MCP tool count and v1.4/v1.5/v1.6 params.** `noon-mcp` exposes 19 tools (v1.4.0 had 17 incl. `noon_pdp_batch` and `noon_download_images`; v1.5.0 adds `noon_reviews_batch` and `noon_fx`; v1.6 keeps 19 tools and adds fulfillment signals + `withEarliest`); catalog/search/snapshot tools accept `sweepSorts`, `sorts`, `startPage`, `exactTitle`, `includeFacets`, `keepOffers`, `rankBy`, `top`; `noon_snapshot_save` accepts `replaceSameDay`; `noon_reviews` accepts `mode`/`page`/`pages`/`allPages`/`imagesOnly`/`grouped`/`withAiSummary`/`withEarliest`; `noon_reviews_batch` accepts `withEarliest` and returns `earliest_review_date` in `summaryRows`; `noon_pdp` / `noon_pdp_batch` return `fulfillment_channel` + delivery fields (`delivery_eta_text`, `estimated_delivery_date_iso`, `delivery_days_estimate`) and `offer_badges`; `noon_browser_status` / `noon_doctor` report `mcpSession`; MCP persistent sessions auto-reconnect once after Chrome restarts and return structured `CHROME_NOT_READY` on persistent disconnect.

## 7. Common Research Workflows

### A. Category / Keyword Landscape
1. `noon categories --site uae-en --query storage` to resolve a category slug.
2. `noon category data-storage --site uae-en --pages 2 --exclude-ads --dedupe --format xlsx --out exports/storage.xlsx`.
3. Keyword workflows:
   ```bash
   noon search "sata ssd" --site uae-en --pages 2 --exclude-ads --dedupe
   noon search "sata ssd" --site uae-en --pages 2 --keep-offers --rank-by rating_count --top 20
   noon search "sata ssd" --site uae-en --pages 2 --sweep-sorts --exclude-ads --dedupe
   noon search "https://www.noon.com/saudi-en/search/?q=SATA%20SSD" --title-include "ssd" --title-exclude "portable"
   noon search "sata ssd" --site uae-en --rank-by effective_price_asc --top 10
   noon market-summary --query "sata ssd" --site saudi-en --pages 2 --sweep-sorts
   noon new-winners --query "sata ssd" --site uae-en --window 30_days --title-include "nvme|ssd"
   ```
4. For large results, MCP tools return only `inlineLimit` rows (default 20, max 50) plus totals; pass `outPath` to write full JSON/CSV/XLSX.

### B. Market Structure
```bash
noon market-summary data-storage --site uae-en --pages 2
noon market-summary --query "sata ssd" --site saudi-en --title-include "ssd"
noon market-summary "https://www.noon.com/egypt-en/search/?q=ssd" --pages 1
```
Returns total `nbHits`, `query`, `sourceType`, `targetKey`, `adSharePct`, `organicRawCount`, `pagesCapped`, `coveragePct` / `coverageNote` / `sweepSorts` / `sortsFetched`, deduplicated/case-folded brand Top 10 share, `genericBrandCount` / `genericBrandSharePct` / `brandSourceBreakdown`, BuyBox seller Top 10 share, price quantiles (using `effective_price`), fulfillment breakdown, BSR coverage/top ranked, `sellingFast`, rating buckets, `ratingStats.dedupedSeriesRatingCount` / `sharedReviewPoolWarning` / `sharedReviewPoolGroups`, low-stock ratio, `unknownBrandCount` / `unknownBrandSharePct`, `filteredOutCount` / `titleMatchSharePct`, and `filters`.

### C. New-Arrival Winners
```bash
noon new-winners data-storage --site saudi-en --window 30_days --min-rating 4 --limit 25
noon new-winners --query "sata ssd" --site uae-en --window 30_days --min-rating 4 --title-include "ssd"
```
Organic deduped new arrivals sorted by BSR presence, best BSR rank, rating count, rating value; results include `sourceType`, `query`, `filteredOutCount`, `pagesCapped`.

### D. Product Deep-Dive & Review VOC
```bash
noon pdp N70139107V --site uae-en --fast
noon pdp N70139107V --site uae-en --ssr --no-carousels
noon pdp N70139107V --site uae-en --out exports/pdp.json
noon pdp --batch exports/skus.txt --site uae-en --out exports/pdp-batch.xlsx
noon pdp --batch exports/skus.csv --checkpoint exports/pdp.checkpoint.jsonl --out exports/pdp-batch.json
noon reviews N70139107V --site uae-en --verified --ratings 1,2,3 --with-ai-summary
noon reviews N70139107V --site uae-en --mode full --page 1 --pages 3 --no-grouped
noon reviews N70139107V --site uae-en --mode images --pages 2
noon reviews N70139107V --site uae-en --mode full --page 1 --with-earliest
noon reviews --batch exports/skus.txt --site uae-en --no-grouped --out exports/reviews.xlsx
noon reviews --batch exports/skus.txt --site uae-en --with-earliest --out exports/reviews-earliest.xlsx
noon fx AED/CNY
noon fx EGP/CNY --source auto --quote-type spot_sell
```
Use `pdp` (v1.2/v1.3) for the fast v3 PDP JSON API: full `specifications`, `allOffers` competing sellers, `totalOffersCount` / `otherOffersCount` / `minOfferPrice` / `maxOfferPrice`, `groups`, `fbtOffers`, `bestSeller`, `aiOverview`, `discountTags` / `allCouponCodes` / `bestPriceWithOffers` / `paymentOffers` / `cobrandCashback`, and optional `pdp/carousels` (`deal_expires`). Use `--ssr` when you need JSON-LD fields such as `earliestReviewDate` / offer validity (`validFrom`, `priceValidUntil`) or DOM `[data-qa="pdp-best-price-v2"]` conditional best-price offers (`bestPriceWithOffers` with `source: "pdp_dom_best_price_v2"`). Use `pdp --batch <file>` for resumable multi-SKU capture: auto NDJSON checkpoint (`--checkpoint`, `--no-resume`), XLSX with 4 sheets (`Products`, `Specifications`, `Offers`, `Meta`), JSON `{ meta, rows }`, coupon columns `best_price_with_offers` / `best_price_save` / `best_price_coupon_code` / `best_price_conditional` / `all_coupon_codes`; a WAF block aborts immediately with 0 retries and partial results are saved when `--out` is set. Use `reviews` (v1.5 dual modes `full` / `images`) for original text + translations + variants + variant attribution; use `reviews --batch` for multi-SKU review VOC export. Use `fx` / `noon_fx` for CNY FX rates without opening Chrome.

### E. Time-Series Tracking (SQLite)
```bash
noon snapshot save data-storage --site uae-en --pages 2
noon snapshot save data-storage --site uae-en --pages 2 --replace-today
noon snapshot list --site uae-en --target data-storage
noon snapshot diff --site uae-en --target data-storage
noon snapshot save --query "SATA SSD" --site uae-en --pages 2
noon snapshot list --site uae-en --query "SATA SSD"
noon snapshot diff --site uae-en --query "SATA SSD" --source-type search
noon snapshot history N70139107V --site uae-en --days 90
```
Snapshots persist 4 tables: `snapshot_runs`, `product_snapshots`, `sku_first_seen` (preserves first-seen/earliest review date), and `sku_seller_sightings` (unique seller / 90-day tracking). Keyword snapshots use `sourceType: "search"` and `targetKey: "search:<normalized keyword>"`, isolated from category snapshots; `diff` resolves earlier runs with matching `source_type` and reports `sourceType` plus new/dropped SKUs, price changes, BSR movers, rating velocity, stock changes and BuyBox seller switches with 90-day seller counts. v1.3 `diff` adds `comparable` and `comparabilityWarnings` (top-level and in `summary`) for same-day `< 1 hour` diffs, different `pagesFetched`, or different `fulfillmentFilter`; `snapshot save --replace-today` (MCP `replaceSameDay`) replaces a same-day same-site/source/target run and returns `replacedRunIds`. Remember historical 30-day windows cannot be backfilled (historical 30-day no-backfill) — only ongoing snapshots build history. Use `--db <path>` to isolate verification databases.

### F. Search Suggestions
```bash
noon suggest ssd --site uae-en
noon suggest "SATA Solid State Drive" --site uae-en
noon suggest "SATA Solid State Drive" --site uae-en --no-fallback
```
Returns `count`, `suggestions`, `hint`, `fallbackQuery`, `fallbackCount`, `fallbackSuggestions`. For long phrases with 0 hits, use the `hint` and `fallbackSuggestions` instead of repeating the same long phrase.

### G. Product Images & Thumbnail Workbook
```bash
noon images exports/products.json --out-dir exports/images --interval-ms 300
noon images exports/products.csv --out-dir exports/images --limit 50 --embed-xlsx exports/thumbs.xlsx
noon images exports/products.xlsx --out-dir exports/images --all-images --overwrite --embed-xlsx exports/thumbs.xlsx
```
MCP: `noon_download_images` with `inputPath` or inline `items`, `outDir`, optional `limit`, `intervalMs`, `overwrite`, `allImages`, `embedXlsxPath`, and `inlineLimit`. Outputs the wrapper envelope with `downloadedCount`, `skippedCount`, `failedCount`, `excelCompatibleCount`, `manifestPath`, `embedXlsxPath`, and truncated inline `results`. Do not launch Chrome for this command; it uses direct/proxy HTTPS requests to the Noon CDN.

## 8. Exports, Response Envelope & Error Handling

- **CLI/MCP response envelope:** every CLI command and MCP tool returns
  ```json
  { "ok": true, "meta": { "command": "...", "site": "uae-en", "currency": "AED", "savedTo": null }, "data": {}, "error": null }
  ```
  On failure `ok=false` and `error` has `{ code, message, remediation, details }`. Important codes: `CHROME_NOT_FOUND`, `CHROME_NOT_READY`, `WAF_OR_CAPTCHA_BLOCKED`, `NETWORK_ERROR`, `SITE_SWITCH_FAILED`, `INVALID_ARGS`, `SNAPSHOT_NOT_FOUND`, `UPSTREAM_HTTP_ERROR`. On CDP disconnect, the session reconnects once; persistent failure becomes `CHROME_NOT_READY` (never raw `UNKNOWN_ERROR`); WAF stops with 0 retries.
- **JSON file export (v1.1/v1.2/v1.3 envelope):** CLI and MCP exports write `{ "meta": {...}, "<listKey>": [...] }` for list results (`items`, `reviews`, `winners`, `categories`, `suggestions`, `snapshots`) and `{ "meta": {...}, "data": result }` for object results (`market-summary`, `snapshot diff`, `doctor`, `pdp`; MCP `noon_market_summary`); batch PDP exports `{ meta, rows, specRowCount, offerRowCount }`. `meta` includes `command`, `site`, `currency`, `sourceType`, `targetKey`, `query`, `rawRowCount`, `adCount`, `organicRawCount`, `adSharePct`, `pagesCapped`, `coveragePct`, `coverageNote`, `sweepSorts`, `sortsFetched`, `sharedReviewPoolGroupCount`, `sharedReviewPoolSkuCount`, `filteredOutCount`, `multiOfferSkuCount`, `hitsPerPageObserved`, `keepOffers`, `filters`, `fulfillment`, `savedTo`.
- **Legacy bare JSON array:** pass `--json-array` on the CLI to write only the array of rows (e.g. `items: [...]` becomes `[...]`).
- **XLSX `Meta` sheet:** when a metadata object is provided, XLSX exports automatically append a `Meta` worksheet with columns `field` / `value` listing every metadata key/value (nested objects such as `filters` are serialized with `JSON.stringify`); an explicit `Meta` sheet in `extraSheets` is not duplicated.
- When `CHROME_NOT_READY` occurs (including after a persistent CDP disconnect), guide the user to run `noon browser start` (not to touch their main browser); MCP sessions auto-reconnect once on Chrome restart. When `NETWORK_ERROR` occurs on cold start, verify the isolated Chrome window can load Noon and retry once. When `WAF_OR_CAPTCHA_BLOCKED` occurs, stop the batch and inform the user (0 retries, never reconnect-retry).
