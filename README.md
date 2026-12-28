# Noon 多站电商调研工具包（CLI + MCP + Skill + SQLite）

Noon 阿联酋 / 沙特 / 埃及多站本地优先（Local-First）市场调研工具包（**v1.7.1**，新增 6 项 100% 通用能力：facet 代码发现 `--list-facets` / `listFacets: true` + `facetZeroHitHint`、全量目录行统一 `data_quality_warnings` + `dataQualitySummary`、`--enrich-pdp` 透传 `pdp_specifications` / `category_code` / `variant_groups` + `--enrich-pdp-after-rank`、共享评论池去重 `--dedupe-review-pools` + `reviewPoolDedupeSummary`（**Noon 无官方销量字段，核心绝不伪造 `estimated_sales`**）、官方 `brandFacetMap` 大小写优先级修复与 `adSlotsPresent`；并保留 v1.7.0 的可选 PDP 回填 `--enrich-pdp` / `enrichPdp`（`enrichmentSummary`）、官方属性 facet `--facet <code>=<value>` / `facets`、长任务进度（CLI stderr + MCP `notifications/progress`）、统一 `price_display` 与 `--brand-aliases` / `brandAliases` 品牌别名归一、通用 `detectDataQualityWarnings`（`data_quality_warnings`）与 `market-summary.priceOutliers`；同时补充平台硬限制与 `longhaul` 业务判断口径；并保留 v1.6.0 的履约/配送时效信号 `parseEstimatedDeliveryDate` / `classifyFulfillmentChannel`（`fulfillment_flags` / `is_fbn` / `is_global` / `is_longhaul` / `is_marketplace` / `is_cross_border_official` / `fulfillment_channel` / `delivery_eta_text` / `estimated_delivery_date_iso` / `delivery_days_estimate` / `offer_badges` / `store_name` / `partner_code`）、评论最早/最晚日期与 `withEarliest`（CLI `--with-earliest`）1 跳末页抓取、`earliest_review_date` 与 241/72/12/11 评论口径解释；并保留 v1.5.0 的 `noon reviews` 双模式 `full` / `images`（TanStack Router `reviewLoaderData` 全量评论 vs trust-api 图片评论）、`grouped=true/false` 变体评论口径与 `variantBreakdown` 归因、`noon reviews --batch` / `noon_reviews_batch` 断点续跑批量评论、零 Chrome 的 `noon fx` / `noon_fx` 汇率查询（中行 WHPJ + jsDelivr 回退），MCP 共 **19** 个工具；并保留 v1.4.0 的 PDP `--batch` 全字段对齐、类目 `--pages 1..50` + `--start-page` 深翻页、`--exact-title` 词边界过滤、MCP `facetSummary` 内联精简、`bestPriceWithOffers.stackable: false`、`bsrCoveragePct` / `ratedCoveragePct` 以及 Noon CDN 图片下载器 `noon images` / `noon_download_images`）。一套 `src/core/` 引擎同时驱动：

- **`noon` CLI**：统一 JSON 响应信封，支持 JSON / UTF-8 BOM CSV / ExcelJS XLSX 导出与大结果落盘。
- **`noon-mcp` 薄层 stdio MCP Server**：基于官方 `@modelcontextprotocol/sdk` + `zod`，`stdout` 100% 纯净用于 JSON-RPC 帧通信。
- **跨 Agent Skill 与 Antigravity Plugin**：`.agents/skills/noon-research/SKILL.md` 与 `plugin/noon-research/`。
- **本地 SQLite 时序快照库**：基于 Node 内置 `node:sqlite`（`DatabaseSync`，零原生编译），自动沉淀价格、BSR、评分数、库存、首次收录与 90 天跟卖卖家历史。

> **合规与安全边界**
> - 工具默认遵循本机系统网络与代理配置（绝不传 `--no-proxy-server` 绕过系统代理）；仅 Chrome 远程调试 CDP 使用本机回环地址 `127.0.0.1` / `localhost`。
> - 遇 `403` / `429` / CAPTCHA / WAF / JS 质询立即熔断停止，返回 `WAF_OR_CAPTCHA_BLOCKED`；不重试、不绕过、不伪造。
> - 内置专用隔离 Chrome（配置目录 `<NOON_HOME>/chrome-profile`，端口 **`9333`**），绝不读取或触碰用户主 Chrome 的 `Cookies` / `Login Data`。
> - 所有落盘/日志/SQLite 元数据均经 `src/sanitize.mjs` 内存级脱敏。
> - `src/core/*` 与 `src/cdp-client.mjs` 严禁 `console.log()`，保证 MCP `stdout` 零污染。

## v1.7.1 新能力（Facet 发现 / 全量数据质量告警 / 排序后回填 / 共享评论池去重 / 品牌大小写 / 广告位透明）

- **Facet 代码发现（`--list-facets` / MCP `listFacets: true`）+ `facetZeroHitHint`**：`collectCatalog` 支持 `listFacets: true`，只抓第 1 页（单排序、忽略 `enrichPdp` / `sweepSorts` / 排序）并返回 `items: []`、`listFacets: true`、紧凑 `availableFacets: [{ code, name, optionCount, options: [{ code, name, count }] }]`（由导出的纯函数 `extractAvailableFacets` 生成）、原始 `facets`、`breadcrumbs`、`nbHits` / `nbPages` / `pagesFetched` / `rawRowCount` / `adCount` / `adSlotsPresent` 与 `facetZeroHitHint`。**关键事实：facet 选项 `code` 因类目而异，且必须使用官方 `facets[].data[].code`（不是展示名，也不是跨类目猜测值）**；真实类目验证示例：`hdd_storage_capacity=1_0tb_2_0tb` 适用于 `internal-solid-state-drives`（不要写 `1_tb`）。使用 `--facet` 但返回 0 命中（`nbHits === 0 || rawRowCount === 0`）时返回 `facetZeroHitHint`，并透传到 CLI/MCP `meta` 与 `market-summary` / `new-winners` / `snapshot save` 结果。MCP 内联裁剪只删除原始 `facets`，保留 `availableFacets` 供直接读取合法 code。
- **全量目录行统一 `data_quality_warnings` + `dataQualitySummary`**：`SLIM_PRODUCT_COLUMNS` 在 `plp_specifications` 后新增 `data_quality_warnings`；`normalizeCatalogHit` 初始化为 `[]`。`collectCatalog` 在品牌归一、去重与标题过滤之后、回填/排序之前对**每一行**运行 `detectDataQualityWarnings`（未启用 `--enrich-pdp` 的行也基于 `brand_source` / `brand_code` / `brand` / `name` / `plp_specifications` 检查；干净行恒为 `[]`，通用品牌或 `plp_specifications` 与标题容量冲突会告警）。`--enrich-pdp` 回填某行后会在重新 `applyCanonicalBrands` 后用完整 `pdp.specifications` 刷新该行告警；结果返回 `dataQualitySummary: { rowsWithWarnings, totalWarnings, byCode }` 并在 `totalWarnings > 0` 时透传 CLI/MCP `meta`。
- **`--enrich-pdp` 字段透传 + `--enrich-pdp-after-rank`**：回填行在原有字段基础上额外附带 `pdp_specifications`（对象，无则 `{}`）、`category_code`（`pdp.categoryCode ?? null`）与 `variant_groups`（由导出的纯函数 `summarizePdpGroups` 归一为 `[{ code, name, selected, options: [{ name, sku, selected }] }]`），全部复用已抓取的 PDP，零额外请求。新增 `--enrich-pdp-after-rank`（MCP `enrichPdpAfterRank`）：开启后在 `--dedupe-review-pools` / `--rank-by` / `--top` 之后才执行 PDP 回填，只回填最终 Top-N 行，`enrichmentSummary.stage` 为 `"after_rank"`（默认 `"before_rank"` 保持 v1.7.0 行为）；WAF 403/429 仍 0 重试立即中止。
- **共享评论池去重（`--dedupe-review-pools` / MCP `dedupeReviewPools`）与“不伪造销量”原则**：导出纯函数 `collapseSharedReviewPools(items, { minRatingCount = 5 })`，先 `annotateSharedReviewPools`，把 `suspected_shared_review_pool === true` 且共享同一 `review_pool_key` 的多 SKU 组折叠为 1 个确定性代表（优先非广告、有 `bsr_numeric` 且最小、最低 `effective_price`、最早 `(page, rank_on_page)`、最后按 `sku` 字典序），保留 `review_pool_skus` / `review_pool_sku_count` / `review_pool_min_price` / `review_pool_max_price` 并保持首次出现顺序。`collectCatalog` 在去重/标题过滤（及排序前回填）之后、`rankBy` / `top` **之前**执行折叠，返回 `dedupeReviewPools` 与 `reviewPoolDedupeSummary: { collapsedPoolCount, droppedVariantCount, beforeCount, afterCount }`（禁用时为 `null`）。**Noon 平台不提供官方销量字段，`src/core/` 绝不伪造 `estimated_sales`（例如用 `rating_count / 0.025` 反推销量）**；需要判断系列热度时，推荐组合 `--dedupe-review-pools` + `noon reviews --with-earliest`（该链接最早评论时间代理）+ 多日 `snapshot save` / `snapshot diff` 做时间序列观察。
- **官方 `brandFacetMap` 大小写优先级修复**：`applyCanonicalBrands` 从 `brandFacetMap` 构建小写索引的官方显示名表，并优先采用官方 facet 的混合/大写显示名（如 `"Crucial"`、`"Samsung"`、`"SanDisk"`、`"WD"`、`"Kingston"`）。即使 10 行小写 `brand: "crucial"` 而官方 facet 仅 1 次，也输出 `brand_canonical: "Crucial"`，同时保留原始 `brand: "crucial"` 与 `brand_source: "brand"`；`brand_aliases` 仍具最高优先级；不在 `brandFacetMap` 中的品牌不会被盲目首字母大写。
- **广告位透明度 `adSlotsPresent`**：`collectCatalog`（基于 `--exclude-ads` 之前的原始抓取命中）与 `computeMarketSummary`（基于 `fetchedAdCount`）显式返回 `adSlotsPresent: adCount > 0`，并透传到 CLI `makeMeta`、`market-summary`、`new-winners`、`snapshot save` 与 MCP `metaFor` / `noon_market_summary` / `noon_new_winners` / `noon_snapshot_save`；即使启用 `excludeAds: true`，只要原始抓取存在广告位仍为 `true`。

## v1.7.0 新能力（PDP 回填 / 官方 facet / 进度 / 价格展示与品牌别名 / 数据质量与离群点）

- **可选 PDP 回填（`--enrich-pdp` / MCP `enrichPdp`）**：`category` / `search` / `market-summary` / `new-winners` / `snapshot save` 支持在去广告、去重、标题/精确标题过滤之后、**本地排序（`--rank-by` / `--top`）之前**按 SKU 顺序调用 v3 PDP API 回填缺失的 `brand` / `brand_code` / `rating_value` / `rating_count` / `best_seller_rank` / `bsr_numeric` / `bsr_category` / `image_url` / `seller_name` 及履约配送字段（`fulfillment_channel` / `fulfillment_flags` / `is_fbn` / `is_global` / `is_longhaul` / `is_marketplace` / `is_cross_border_official` / `delivery_eta_text` / `estimated_delivery_date` / `estimated_delivery_date_iso` / `delivery_days_estimate` / `store_name` / `partner_code` / `best_price_with_offers` / `best_price_coupon_code`）。`--enrich-pdp-limit 1..200`（默认 50，非法值在抓取前抛 `INVALID_ARGS`）；默认只补缺失品牌或 `rating_count` 的行，`--enrich-pdp-all`（MCP `enrichPdpMissingOnly: false`）补全部有 SKU 的行；单行非 WAF 失败记录到 `errors` 并继续，**遇 WAF 0 重试立即中止（包括回填循环内）**；结果与 `meta` 返回 `enrichmentSummary`（`enabled` / `missingOnly` / `limit` / `candidates` / `attempted` / `enriched` / `skipped` / `failed` / `capped` / `errors`），`filters` 记录 `enrichPdp` / `enrichPdpLimit` / `enrichPdpMissingOnly`，回填行带 `pdp_enriched` 与 `data_quality_warnings`。
- **官方属性 facet 过滤（`--facet <code>=<value>` / MCP `facets`）**：纯函数 `parseFacetFilters` 支持字符串 `"hdd_storage_capacity=1_0tb_2_0tb"`、可重复 CLI 数组 `--facet code=value`、或 MCP 对象 `{ code: string | string[] }`；**选项 code 因类目而异，必须来自 `facets[].data[].code`（可用 `--list-facets` / `listFacets: true` 发现）**，真实类目示例为 `internal-solid-state-drives` 的 `hdd_storage_capacity=1_0tb_2_0tb`。校验 code 匹配 `/^[a-z0-9][a-z0-9_-]*$/i`、值非空并去重，非法输入在抓取前抛 `INVALID_ARGS`。`buildCatalogApiUrl` 输出 `f[<code>][]=<value>`，`collectCatalog` 将解析结果写入 `filters.facets`。
- **长任务进度（CLI stderr + MCP `notifications/progress`）**：`emitProgress` 安全吞掉同步异常与 rejected promise，进度回调永不破坏抓取。`pdp --batch`（`stage: "pdp_batch"`）、`reviews --batch`（`stage: "reviews_batch"`）、`images`（`stage: "images"`）、`category`/`search` 启用 `--enrich-pdp` 时（`stage: "enrich_pdp"`）逐步发送 `{ stage, completed, total, succeeded, resumed, failed, sku, elapsedMs, message }`。CLI 通过 `createCliProgressReporter` 只写 **`process.stderr`**（`[noon <label>] completed/total ok=... resumed=... failed=... sku=... (x.xs)`），`stdout` 保持 100% 纯 JSON；MCP 在客户端提供 `progressToken` 时通过 `createMcpProgressReporter` 发送 `notifications/progress`。`--quiet` 可关闭 CLI 进度行。
- **统一 `price_display`、品牌别名与跨批次品牌归一**：导出纯函数 `formatPriceDisplay(amount, currency)`（如 `"AED 325.15"`、`"SAR 199.00"`，无币种时返回两位小数字符串），覆盖 `SLIM_PRODUCT_COLUMNS`（紧跟 `effective_price`）、`normalizeCatalogHit`、`normalizeApiOffer`、PDP API/SSR `offers`（`priceDisplay` + `price_display`）以及 `flattenPdpForBatch` 的 `Products` / `Offers` 行。导出 `normalizeBrandAliases`（纯函数、不引入 `fs`）与 `parseBrandAliasesInput`（支持对象、JSON 字符串或 JSON 文件路径，错误统一 `INVALID_ARGS`）；`--brand-aliases <json-or-file>`（MCP `brandAliases`）优先按原始 `brand`（小写）再按 `brand_code` 匹配，命中时仅设置 `brand_canonical` 与 `brand_source: "brand_alias"`，**绝不改动原始 `brand` / `brand_code`**；`applyCanonicalBrands` 同时跨全部行做大小写折叠（`Somnambulist` + `SomnAmbulist`、`crucial` + `Crucial` 合并），`fetchPdpBatch` 在返回前及 WAF 中止时对已完成 + 断点续跑的全部行重新归一。
- **通用数据质量告警（`detectDataQualityWarnings`）与 `priceOutliers`**：导出纯函数 `detectDataQualityWarnings(record)`（绝不修改输入），输出 `{ code, severity, field, message, details }[]`：`generic_brand_verify_image`（info，`brand_source === "generic"` 或 `brand` / `brand_code` 为 `generic`）、`spec_unit_conversion_diff`（info，容量类规格与标题差异 1%–5%，如 `1 TB` vs `1024 GB` / `500 GB` vs `512 GB`）、`spec_capacity_mismatch`（warn，差异 ≥ 2 倍）；解析时忽略传输/频率单位（`/s` / `ps` / `bps` / `hz` / `rpm`），对多值标题（如 `16GB RAM 1TB SSD`）和多值规格任一近邻匹配即跳过，**不会对 `16GB RAM 1TB SSD` 或 `500MB/s` 产生误报**。单 PDP 输出 `dataQualityWarnings`，批量 PDP 行输出 `data_quality_warnings` / `data_quality_warning_codes` / `data_quality_warning_count` 与顶层 `dataQualitySummary: { rowsWithWarnings, totalWarnings, byCode }`，并在品牌别名归一后刷新。`market-summary` 新增 `priceOutliers`：当有效价格 >= 5 个且中位数 > 0 时，以中位数 0.25x / 4x 为低/高阈值，输出 `{ median, lowThreshold, highThreshold, count, items }`（按偏离中位数程度降序、按 SKU 决胜、最多 20 条，含 `price_display`、`ratioToMedian`、`direction`），否则返回空 items；不修改价格或分位数。
- **平台硬限制（Platform Hard Limits）**：
  1. `ratingsByVariant`（按变体拆分的纯星级评分数）即使传 `review_grouped=0` 也不会由 Noon 暴露；`star_5_comments..star_1_comments` 严格只统计**文字评论数**，不含纯星级评分。不要臆造或把文字评论数当作星级总数。
  2. 目录列表命中不含 `category_code`（`category_code` 只可能来自 PDP/详情；启用 `--enrich-pdp` 后回填行会附带 `category_code`）；请用官方 `--facet <code>=<value>`（先用 `--list-facets` 获取该类目真实 option code）配合 `--exact-title` / `--title-include` / `--title-exclude` 精确圈定目标品类/容量。
  3. `earliest_review_date` 严格是**该链接的最早评论时间**（listing-date proxy，非 Noon 官方上架/创建日期；`grouped=false` 为当前 SKU 变体，`grouped=true` 为商品家族链接）。
- **`longhaul` 业务判断指南**：`is_global: true` 且 `is_cross_border_official: true` → 官方跨境（`noon Global`）；`is_fbn: true` 或本地 `marketplace` → 本地履约；`is_longhaul: true`（Noon 提示 *"Sourced by the seller after you order, so delivery takes longer than usual"*，`is_global: false`、`is_cross_border_official: false`）→ 延长采购/备货周期，**并非 Noon 官方跨境标签**，需由业务/分析人员结合 `delivery_days_estimate` 与 `delivery_eta_text` 自行判断归类。

## v1.6.0 新能力（履约/配送信号与评论最早日期代理）

- **履约与配送信号（v1.6.0）**：新增并导出纯函数 `parseEstimatedDeliveryDate`、`classifyFulfillmentChannel`；升级 `normalizeApiOffer`、`normalizePdpApiResponse` 与 `flattenPdpForBatch`（PDP `--batch` 的 `Products` 行与 `Offers` 表），统一输出 `fulfillment_flags`、`is_fbn`、`is_global`、`is_longhaul`、`is_marketplace`、`is_cross_border_official`、`fulfillment_channel`、`fulfillment_channel_note`、`delivery_eta_text`、`estimated_delivery_date`、`estimated_delivery_date_iso`、`delivery_days_estimate`、`offer_badges`、`store_name`、`partner_code`。
  - **渠道口径**：`rocket`（Supermall / noon Express 60 分钟达，`GET IN <b>1 HR 30 MINS</b>` -> 当天、`delivery_days_estimate: 0`）；`fbn`（Fulfilled by Noon 本地仓，`Get it <b>Tomorrow</b>` -> 次日、1 天）；`express`（express flag / legacy）；`global`（官方跨境 noon Global，`is_global: true` 且 `is_cross_border_official: true`）；`longhaul`（Noon 页面释义为 *"Sourced by the seller after you order, so delivery takes longer than usual"* 即卖家接单后采购/长备货周期，`is_longhaul: true`、`is_global: false`、`is_cross_border_official: false`，并非官方跨境标签）；`marketplace`（本地卖家自发货；无显式 flag 但存在 `store_name` / `partner_code` 时也会回退推断）；`unknown`。`offer_badges` 汇总 badges / nudges / deal tag / flags 展示文案。
  - **配送日期解析**：`parseEstimatedDeliveryDate` 清洗 HTML（`Get it by <b>27 Dec</b>` -> `delivery_eta_text: "Get it by 27 Dec"`），优先精确解析 Noon PDP v3 的 `estimated_delivery_date`（`MM-DD-YYYY, HH:mm:ss`，如 `01-05-2027, 17:00:00` -> `2027-01-05`）并保留人类可读的 `delivery_eta_text`，相对参考日计算 `estimated_delivery_date_iso`（`YYYY-MM-DD`）与 `delivery_days_estimate`（小时/当日=0、Tomorrow=1、显式日期按日历日差、`2-4 days` 取上界）；无法解析时为 `null`。
- **评论日期边界与 `withEarliest`（v1.6.0）**：新增并导出 `extractReviewDateBounds`；`fetchReviews` / `noon reviews` 新增 `withEarliest`（CLI `--with-earliest`，MCP `withEarliest`），在 `sort=time` 且 `totalPages > endPage` 时只做 **1 次末页跳转抓取（1-jump last-page fetch）**定位最早评论日期，不把末页评论混入请求页 `reviews`；返回 `earliestReviewDate`、`latestReviewDate`、`earliestReviewDateComplete`、`earliestReviewDateScope`、`earliestReviewDateNote`，并在 `caveats` 中明确说明：**上架时间代理口径——Noon 平台不提供官方上架日期字段，`earliest_review_date` 严格为「该链接的最早评论时间」（listing date proxy），并非官方上架/创建时间**（`grouped=false` 对应当前 SKU 变体最早评论时间，`grouped=true` 对应整个商品家族链接最早评论时间）。`earliestReviewDateScope` 取值：`time_sort_last_page`（withEarliest 跳末页，完整）、`all_pages`（已覆盖全部页）、`time_sort_fetched_pages` / `fetched_pages`（仅当前页范围，不完整）。`fetchReviewsBatch` / `flattenReviewsBatchSku` 将 `earliest_review_date`、`latest_review_date`、`earliest_review_date_complete`、`earliest_review_date_scope`、`earliest_review_date_note`、`with_earliest` 写入 `summaryRows`。
  - **241 vs 72 vs 12 vs 11 评论口径解释**：同一 Noon 商品（如 Samsung 870 EVO）常同时出现四个数字，并不矛盾：`241` 是系列级星级评分总数（`product_rating.count`，含未写文字的纯星级评分，跨所有变体共享）；`72` 是系列级全量文字评论总数（`familyCommentCount` / `summary.totalCommentCount`）；`12` 是当前变体级精确文字评论数（`grouped=false` 时 `summary.commentCount`，或 `breakdown` 评论数之和）；`11` 是仅带图评论通道（`mode=images` / `images-list`，22 行晒图按 `uid` 去重后仅剩 11 条带图评论）。**不要跨变体相加，也不要把 `rating_count`、`familyCommentCount`、`variantCommentCount`、`mode=images` 晒图评论数当同一口径。**

## v1.5.0 新能力（评论双模式 / 批量评论 / 汇率 / 19 MCP 工具）

- **`noon reviews` 双模式（`--mode full|images`，默认 `full`）**：
  - `mode: "full"`（`auto` / `ssr` 归一化为 `full`）：通过 `loadPageSnapshot` 读取 `window.__TSR_ROUTER__.state.matches[].loaderData.reviewList`（快照返回 `reviewLoaderData`），从 `customer-reviews/<slug>/<sku>/` SSR 页面分页抓取全量文字评论（`page` / `pages 1..20` / `--all-pages`，跨页按 `uid` 去重，记录 `rawRowCount` / `duplicateCount` / `uniqueReviewCount`），自动从 explicit `slug`/`offerCode`、Noon URL 或 v3 PDP API 解析 slug/offerCode，并用 `skuInfo.productGroupVariant` 做变体归因（`attributeReviewVariant`：`variant_label` / `variant_attributes` / `attribution_source` / `matched_target_sku`，`summary.variantBreakdown` 由 `summarizeVariantBreakdown` 聚合）。
  - `mode: "images"`：调用 `mp-trust-api/product-reviews/sku/images-list`（仅含图评论），按 `uid`（兜底复合键）对“每张图一行”的 photo row 去重合并 `images[]`，支持 `hasMore` 多页、`rawPhotoRowCount` / `duplicatePhotoRowCount` / `rawTotalPhotoRows` / `pagesCapped`，并显式返回 `caveats` 说明只含带图评论与行去重口径。
  - `grouped=true/false`：`--grouped` / 默认单个 SKU 为 `true`（系列级评论 + `breakdown` 汇总），`--no-grouped` 为 `false`（变体级 `summary.commentCount` 精确口径）。`summary` 同时给出 `familyRatingValue` / `familyRatingCount` / `commentCount` / `familyCommentCount` / `variantCommentCount` / `variantCommentCountSource`（`grouped_false_summary` 或 `breakdown_comment_sum`）/ `variantCommentSharePct` / `internalCommentCount` / `externalCommentCount` / `imageOnlyCount`。
  - **Noon 系列级星级 caveat**：Noon 的星级与评分总数是**系列/变体共享（family-level）**，不是单个 SKU 独立评分；请不要把星级或 `rating_count` 当作 SKU 独有数据，也不要跨变体直接相加。
- **`noon reviews --batch` / `noon_reviews_batch`（第 18 个 MCP 工具）**：支持 `.txt` / `.csv` / `.json` / `--skus` 批量抓取，`grouped` 批量默认 `false`，NDJSON `checkpoint` 断点续跑（同时按请求 `sku` 与 `summaryRow.sku` 索引），输出 `summaryRows`（含 `family_*` / `variant_*` / `internal_comment_count` / `external_comment_count` / `image_only_count` / `star_5_comments..star_1_comments` 等）与扁平化 `reviewRows`；遇 `WAF_OR_CAPTCHA_BLOCKED` 立即中止（0 重试）并把 `partialResult` 挂到 `error.details`，已抓取部分可落盘为 3 表 XLSX（`Summary` / `Reviews` / `Meta`）、JSON（`{ meta, summaryRows, reviewRowCount }`）或 CSV（`summaryRows`）。
- **`noon fx` / `noon_fx`（第 19 个 MCP 工具，零 Chrome）**：不打开 Chrome / CDP，纯 HTTPS 直连或遵循显式 `--proxy` / `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` 的 HTTP CONNECT 代理；严格 hosts 白名单仅 `www.boc.cn` 与 `cdn.jsdelivr.net`。支持 `AED/CNY`、`AED-CNY`、`AED_CNY`、`AEDCNY`、`--base` / `--quote` / 按 `--site` 推断币种，`--source auto|boc|jsdelivr`，`--quote-type spot_sell|spot_buy|boc_conversion|cash_sell|cash_buy`；`AED/CNY` / `SAR/CNY` 等中行挂牌币种直接解析中行 WHPJ 表格并返回 `bocQuotes`（5 组 per-100 与 per-1 汇率），`CNY/AED` 自动取倒数；未挂牌币种（如 `EGP/CNY`）在 `auto` 下无缝回退 jsDelivr 并标注 `fallbackFrom: "boc"` / `fallbackReason: "currency_not_listed_on_boc"`；HTTP 403/429 立即 `WAF_OR_CAPTCHA_BLOCKED`（0 重试）。
- **CLI 回退说明（Round 2 §0）**：如果 `noon` 不在 PATH（`where noon` / `which noon` 查不到），请先定位克隆下来的仓库目录，直接运行 `node <toolkit-dir>/bin/noon.mjs ...`（例如 `node E:\noon\bin\noon.mjs fx AED/CNY`），并检查是否已执行 `npm link`（必要时重新 `npm link` 后验证 `where noon`）。

## v1.4.0 新能力（PDP 字段对齐 / 类目深翻页 / MCP facet 精简 / CDN 图片下载器）

- **PDP `--batch` / `noon_pdp_batch` 全字段对齐**：批量 PDP 行在保持原有列不变的基础上新增 `best_seller_rank` / `bsr_numeric` / `bsr_category`（优先解析 `best_seller.best_seller_explore_cta` 的 `rank` / `category_code` / 标题，回退 nudge）、`image_url` / `image_count` / `image_urls`、`description`、`feature_bullets`、`ai_overview`（对象自动 JSON 字符串化）、`low_stock_nudge_value`、`is_selling_fast`、`lowest_price_window`、`nudges_structured`、`best_price_stackable`；`normalizePdpApiResponse` 同步暴露 `bestSellerRank` / `bsrNumeric` / `bsrCategory` / `lowStockNudge` / `lowStockNudgeValue` / `isSellingFast` / `lowestPriceWindow` / `nudgesStructured`。
- **类目分页 `pages: 1..50` + `startPage` + 精确标题过滤**：类目支持 `--pages 1..50`（CLI/MCP 都是），搜索仍严格限制 `1..10`；`--start-page <n>` / `startPage` 用于分片深翻页并返回 `startPage` / `endPage` / `maxPagesAllowed`；`--exact-title "msata|ngff"` / `exactTitle` 采用大小写不敏感词边界匹配（`M.2`、`2.5"` 等正则元字符已转义），过滤结果计入 `filteredOutCount` / `titleMatchSharePct`；目录结果与 CLI/MCP `meta` 增加 `bsrCoveragePct`、`ratedCoveragePct`。
- **MCP 内联 payload 精简**：列表型 MCP 返回默认删除原始 `facets`，改为紧凑 `facetSummary: [{ code, name, optionCount }]` 并标记 `facetsOmittedInline: true`；仅当显式传 `includeFacets: true` 时才内联完整 `facets`。`outPath` 完整 JSON 导出仍保留完整原始 `facets`，不会被裁剪。
- **单券不可叠加语义**：`parseConditionalCouponOffer`、v3 PDP 归一化与 SSR `bestPriceWithOffers` 均补充 `stackable: false` 与 `couponRule: "best_single_coupon_only"`（只估算最优单券，禁止多券叠加），批量 PDP 行新增 `best_price_stackable`。
- **遵循代理的 Noon CDN 图片下载器（`noon images` / 第 17 个 MCP 工具 `noon_download_images`）**：仅允许 `https://*.nooncdn.com` 与 `https://*.noon.com`（严格 hosts 白名单，拒绝 http/非 Noon 域/file，防 SSRF）；沿用 `--proxy` 或环境代理，绝不传 `--noproxy` / `--no-proxy-server`。请求头 `Accept: image/jpeg,image/png,*/*;q=0.8` 故意不含 AVIF/WebP，确保 `f.nooncdn.com` 返回 Excel 可嵌入的 JPEG/PNG。支持 `.json` 信封 / `.csv` / `.xlsx` / 内联 `items`，按 SKU 落盘 `<sku>.<ext>`，默认跳过已存在非空文件实现断点续跑（`--overwrite` 覆盖），校验 magic bytes（jpg/png/webp/avif），生成 `manifest.json`；遇 HTTP 403/429 立即 `WAF_OR_CAPTCHA_BLOCKED`（**0 重试**）并保存部分 manifest 与可选部分工作簿。`--embed-xlsx` / `embedXlsxPath` 生成带缩略图的 `Products`（thumbnail 列宽 14、含图行高 65）与 `Meta` 工作表；该命令不启动 Chrome / `NoonSession`。
- **四个真实世界数据 caveat**：① 长尾列表常缺 `brand` / `rating_value` / `rating_count`（**long-tail missing list brand/rating**），需用 `pdp_batch` 补全，不要把空值当无品牌/零评分；② 卖家手填 specs 可能存在脏值及 `1000/1024` 换算口径问题（**seller specs dirty values & 1000/1024**），请结合标题/描述校验；③ `brand_code: "generic"`（`Generic`）可能掩盖小品牌（**`Generic` hiding small brands**），需查看 `description` / 规格 / 图片；④ BSR 仅头部 SKU 可见且受排序切片影响（**BSR head-only & `sweepSorts` `rank_on_page`**），请结合 `page`、`rank_on_page`、`matched_sorts` 与 `bsrCoveragePct` / `ratedCoveragePct` 判断覆盖率。

## v1.3.0 新能力与语义修正（务必先读）

> **`stock` 重要警告（醒目）**：API `stock` 是**区域 / offer 级库存配额（regional/offer-level quota，典型 1–3、封顶 10、分钟级波动，NOT total seller warehouse stock）**，**不是**卖家仓库总库存，不能当作全国/全仓库存或直接用于跨渠道销量估算。前端商品页显示的 **`"Only X left"` 来自 `low_stock_nudge_value`**（API 可能返回 0–3 但前端提示仅剩 1 件等），两者口径不同，请分开使用并注明局限。
>
> **`best_price` 语义修正**：`best_price` 是 **Best Price with offers**（conditional coupon/offer price，条件性优惠券/支付优惠后的估算价，例如新用户券 `FIRST15`），**不是历史最低价**。搜索/类目命中通常返回 `best_price: null`；轮播与 PDP（v3 API 的 `discountTags` / `bestPriceWithOffers`，或 `--ssr` 页面 DOM `[data-qa="pdp-best-price-v2"]`）才携带条件性券后优惠。历史最低价时间窗口看 `lowest_price_window`（来自 `nudges[code="price"]`，取值 `7_days` / `30_days` / `365_days`）以及 `--price-drop` 筛选。
>
> **价格划线口径警告（listing price vs PDP listPrice strikethrough caveat）**：列表 `price` 与 PDP `listPrice` / 划线价的来源口径可能不同（PDP `listPrice` 不一定等于列表 `price` 的划线价），做跨页面价格比较请统一优先使用 `effective_price` / `salePrice`，不要把 `price` 或 `listPrice` 当作历史原价真相。
>
> **历史 30 天不回填 caveat**：Noon 的 7/30/365 天最低价与新品窗口（`--price-drop` / `--new-arrivals` / `lowest_price_window`）只是服务端当前状态标签/筛选器，没有原生历史时间序列接口；本地 SQLite 快照只能从**首次采集开始向后累积**，无法回填过去 30 天或更早历史（historical 30-day no-backfill）。

- **MCP 持久会话自动重连（F-01）**：CDP 客户端新增 close 监听与 `WebSocket` 健康检查；MCP 在专用 Chrome 重启/断开后自动重连一次，持久断连返回结构化 `CHROME_NOT_READY`（绝不会是裸 `UNKNOWN_ERROR`）；`403/429/CAPTCHA` 始终立即 `WAF_OR_CAPTCHA_BLOCKED` 且 **0 重试、绝不触发重连重试**。`noon_browser_status` / `noon_doctor` 返回 `mcpSession` 连接状态；`noon_browser_start` 在 wsUrl 变化或会话不健康时重置共享会话。
- **PDP 条件性券后价（F-02）**：v3 API 解析 primary offer 的 `discount_tags`（或 `discount_tag_code` / `discount_tag_title` / `discount_tag_detail` / `discount_tag_terms` 单字段回退），输出 `discountTags`、`allCouponCodes` 与 `bestPriceWithOffers`（`price` / `save` / `couponCode` / `title` / `detail` / `terms` / `minOrderAmount` / `capAmount` / `conditional: true` / `source: "v3_discount_tags_estimated"`）；同时提取 `paymentOffers`（`[{ name, message }]`）与 `cobrandCashback`。`--ssr` 解析 `[data-qa="pdp-best-price-v2"]` 输出 `bestPriceWithOffers`（`source: "pdp_dom_best_price_v2"`）；批量 PDP 行新增 `best_price_with_offers` / `best_price_save` / `best_price_coupon_code` / `best_price_conditional` / `all_coupon_codes` 列。
- **低库存 / 历史低价窗口 / 结构化 nudges（F-03、F-06）**：目录行新增 `low_stock_nudge_value`（优先 API 数值，其次从 `"Only X left"` / `"Last X"` 文本解析）、`lowest_price_window`（`7_days` / `30_days` / `365_days`）、`nudges_structured`（`[{ code, text }]`），并保留 `stock`、`low_stock_nudge`、`is_selling_fast`、`badges_or_nudges` 原字段。
- **多卖家报价透明化（F-04、F-07）**：`dedupeProducts(items, { keepOffers: true })` / CLI `--keep-offers` / MCP `keepOffers` 按 `sku + offer_code` 去重，保留同一 SKU 的不同报价并及时去重完全相同的重复行；每行标注 `offer_count_in_listing` 与 `seen_offer_codes`，目录结果暴露 `multiOfferSkuCount`、`hitsPerPageObserved`（每页实际 hits 数数组，如 `[50, 50]`）与 `keepOffers`，并透传到 CLI/MCP `meta`。`snapshot save` 明确区分抓取层（`rawRowCount` / `adCount` / `adSharePct` / `fetchedRawRowCount` / `fetchedAdCount` / `fetchedAdSharePct`）与入库层（`savedRowCount` / `savedAdCount`）。
- **本地排序与 Top-N（F-09）**：`--rank-by rating_count|rating_value|bsr|effective_price_asc|effective_price_desc|discount_pct` 与 `--top <n>`（MCP：`rankBy` / `top`）在去广告/去重/标题过滤之后本地排序，空值/NaN 始终排最后，确定性平手规则为 `rating_count desc -> bsr_numeric asc -> sku asc`；非法参数在发起网络请求前抛 `INVALID_ARGS`。
- **快照可比性守卫与同日替换（F-08）**：`snapshot diff` 返回 `comparable` 与 `comparabilityWarnings`（顶层与 `summary` 均有）：同日相隔不足 1 小时、`pagesFetched` 页深不同、`fulfillmentFilter` 履约筛选不同都会给出警告；`snapshot save --replace-today`（MCP：`replaceSameDay`）在同一事务内删除同站点/来源/目标/日期的旧 run（级联删除其 `product_snapshots`）并返回 `replacedRunIds`。

## 环境要求

- Node.js `>= 22.5.0`（推荐 Node 24 LTS；Node 22 下 `node:sqlite` 会向 `stderr` 打印 `ExperimentalWarning`，不影响 `stdout` JSON 输出）
- Google Chrome（自动探测 Windows / macOS / Linux 常见路径，也可用 `NOON_CHROME_PATH` 或 `--chrome-path` 指定）
- 依赖：`ws`、`exceljs`、`@modelcontextprotocol/sdk`、`zod`

## 给 AI Agent 的一键安装提示词（推荐）

如果你想让同事或自己电脑上的 AI 助手（WorkBuddy / Antigravity / Claude Code / Codex / Cursor / OpenClaw 等）**自动完成安装、配置和连通自检**，直接复制 [`INSTALL_PROMPT.md`](INSTALL_PROMPT.md) 或下方完整提示词发给它即可：

````markdown
请帮我在这台电脑上安装并配置 `noon-research-toolkit`（Noon 阿联酋/沙特/埃及多站电商调研 CLI + MCP + Skill 工具包），Git 仓库地址：https://github.com/KING-RENAISSANCE/noon-research-toolkit.git

请严格按以下步骤执行并逐项验证：

1. **检查运行环境（注意多版本 Node）**
   - 检查默认 `node -v`，以及系统常见路径（如 Windows `C:\Program Files\nodejs\node.exe`）是否存在更高版本的 Node；要求 Node.js `>= 22.5.0`（推荐优先使用 Node 24 LTS 的绝对路径，可避免 Node 22 下 `node:sqlite` 的 `ExperimentalWarning`）。若版本不足请先提示我升级。
   - 检查本机是否已安装 Google Chrome。
   - **PATH 自检（第 2 步 `npm link` 后立即执行）**：Windows 运行 `where noon`，macOS/Linux 运行 `which noon`，并执行 `noon --version` 确认输出 `1.7.1`；若 `which noon` / `where noon` 找不到命令，先重试 `npm link`，否则记录并使用回退命令 `node <toolkit-dir>/bin/noon.mjs`。

2. **拉取仓库、安装依赖、跑单测并注册命令**
   - `git clone https://github.com/KING-RENAISSANCE/noon-research-toolkit.git` 到合适目录（如 `~/noon-research-toolkit`）并进入目录（若目录已存在则 `git pull` 更新到最新）。
   - 执行 `npm install`（沿用本机现有网络环境，无需额外配置代理）。
   - 执行 `npm test`，确认全部离线单元测试通过（0 fail）。
   - 执行 `npm link` 注册全局命令 `noon` 和 `noon-mcp`；Windows 下若因先前链接残留报 `EEXIST`，先删掉 `%APPDATA%\npm\` 下旧的 `noon` / `noon.cmd` / `noon.ps1` / `noon-mcp` / `noon-mcp.cmd` / `noon-mcp.ps1` 后再重跑 `npm link`。运行 `noon --version` 确认 `1.7.1`，并运行 `noon --help` 确认输出合法 JSON 且包含 `noon images`、`--start-page`、`--exact-title`、`--enrich-pdp`、`--enrich-pdp-limit`、`--enrich-pdp-all`、`--enrich-pdp-after-rank`、`--dedupe-review-pools`、`--list-facets`、`--facet`、`--brand-aliases`、`noon reviews --mode full|images`、`noon reviews --batch`、`--with-earliest`、`noon fx`、`fulfillment_channel`（v1.7.1，MCP 共 19 个工具；若 `noon` 不在 PATH，先 `where noon` / `which noon` 检查 `npm link`，或直接运行 `node <toolkit-dir>/bin/noon.mjs ...`）。

3. **仅针对本机实际已安装的 Agent 客户端接入 Skill / MCP（未安装的客户端一律跳过，严禁为不存在的软件创建配置目录！）**
   - **先探测**：只检查以下目录是否已存在，不存在则跳过并说明“未安装，已跳过”：
     - **WorkBuddy**（若 `~/.workbuddy` 存在）：
       1. 将 `.agents/skills/noon-research/SKILL.md` 复制到 `~/.workbuddy/skills/noon-research/SKILL.md`（同步保留 `~/.agents/skills/noon-research/SKILL.md`）。
       2. 将 `noon-research` 合并写入 `~/.workbuddy/mcp.json`（保留我已有的其他 MCP），`command` 优先填本机 Node 24 绝对路径、`args` 填 `["<仓库绝对路径>/bin/noon-mcp.mjs"]`、`env` 填 `{"NOON_HOME": "<用户目录>/.noon-cli"}`。
       3. 明确提醒我：**完全退出并重启 WorkBuddy**，然后在主界面 **「MCP 服务管理」→「我的 MCP」** 找到 `noon-research` 点击 **「信任」** 完成首次授权。
     - **Antigravity**（仅当 `~/.gemini/config` 已存在且我确实安装了 Antigravity 时才执行）：将 `plugin/noon-research/` 复制到 `~/.gemini/config/plugins/noon-research/`（不要手改 `config.json`），否则直接跳过、不要创建 `~/.gemini` 目录。
     - **Claude Code / Codex / OpenClaw**（仅当对应配置目录已存在时）：将 `.agents/skills/noon-research/` 同步到对应全局 skills 目录。
     - **Cursor / Claude Desktop**（仅当对应配置文件已存在时）：参考 `examples/mcp_config.json` 合并 `noon-research`，保留原有配置并提醒我重启客户端生效。

4. **启动专用隔离 Chrome 并完成连通自检**
   - 执行 `noon browser start --start-url https://www.noon.com/uae-en/` 启动独立隔离配置（`~/.noon-cli/chrome-profile`、端口 `9333`）的专用 Chrome 窗口（不要用 `--attach-default` 连主浏览器，不要读取主浏览器 Cookie）。
   - 依次执行只读自检命令确认链路打通：
     - `noon doctor --site uae-en`
     - `noon suggest ssd --site uae-en`
   - 若冷启动偶发 `NETWORK_ERROR`（`status: 0`）可等待 2 秒重跑一次；若遇到真风控 `WAF_OR_CAPTCHA_BLOCKED`（403/429/验证码），立即停止并如实报告，不要重试或尝试绕过。
   - 专用 Chrome 被关闭/重启后，MCP 持久会话会自动重连一次；若持续失败返回 `CHROME_NOT_READY`（绝不是 `UNKNOWN_ERROR`），重新执行 `noon browser start` 即可。

5. **验收回报 & 输出「防呆上手卡片」（重要：让非技术用户装完立刻会用）**
   安装与自检完成后，**不要只丢一堆技术路径**，请用通俗易懂的中文分两部分回复我：
    - **第一部分（安装状态 + 我现在要不要点什么）**：
      - 一行汇报：安装目录、Node 版本、`npm test` 结果、已接入的客户端与隔离 Chrome `9333` 状态。**必须同时汇报 `noon --version` 状态与 `where noon` / `which noon` PATH 检查结果；如果全局 `noon` 不可用，必须明确打印回退命令 `node <toolkit-dir>/bin/noon.mjs`。**
     - **防呆提醒**：如果我用的是 **WorkBuddy**，加粗提醒我先**完全退出并重启 WorkBuddy**，再到主界面 **「MCP 服务管理」→「我的 MCP」** 对 `noon-research` 点一次 **「信任」**；如果是 Cursor / Claude Desktop 提醒重启一次；如果已全部就绪则直接告诉我「无需额外操作，现在就可以直接提问」。
   - **第二部分（接下来怎么用——直接给我 5 条可复制的大白话提问模板）**：
     - 参照仓库 `README.md` 的「安装完成后怎么用」，把下面 5 类场景整理成我可以直接复制改词发给你的提问示例：
       1. **看任意类目/关键词格局 + 导 Excel**（强调：可以直接贴任意 Noon 类目链接或搜索链接，也支持 `market-summary --query "关键词"`，自动去掉广告位，并可用 `--title-include`/`--title-exclude` 过滤标题；需要保留同 SKU 多卖家报价用 `--keep-offers`，需要本地排序取前 N 用 `--rank-by` / `--top`）
       2. **找近 30 天新品黑马**（支持类目或 `new-winners --query "关键词"`，阿联酋 / 沙特 / 埃及切换）
       3. **阿联酋 / 沙特 / 埃及三站跨国对比**（类目或关键词均可）
       4. **扒竞品评论与差评痛点（VOC）**（强调：直接贴 SKU 或商品链接，自带阿语→英语翻译 + AI 摘要）
       5. **长期盯盘（快照存档 + 跨天对比降价/涨榜/换卖家）**（支持 `snapshot save --query "关键词"` 关键词快照，与类目快照隔离；同日重复采集可用 `snapshot save --replace-today`，`snapshot diff` 会提示 `comparable` / `comparabilityWarnings`）
      - 另可提示：如需批量下载商品图片并生成带缩略图 Excel，可直接说「用 noon-research 下载这些商品的图片并生成缩略图表格」（`noon images` / `noon_download_images` + `--embed-xlsx`，不需要启动 Chrome；类目翻页支持 `pages: 1..50` 与 `startPage`，精确标题用 `exactTitle`，MCP 内联 facet 用 `facetSummary`，券后价 `stackable: false`）；v1.7.1 新增 `--list-facets`（返回 `availableFacets` 与 `facetZeroHitHint`，facet 选项 code 因类目而异且来自 `facets[].data[].code`，真实示例 `--facet hdd_storage_capacity=1_0tb_2_0tb`）、全量目录行 `data_quality_warnings` + `dataQualitySummary`、`--enrich-pdp` 透传 `pdp_specifications` / `category_code` / `variant_groups` 与 `--enrich-pdp-after-rank`（`enrichPdpAfterRank`，`stage: "after_rank"`）、`--dedupe-review-pools`（保留 `review_pool_skus` / `review_pool_sku_count` / `review_pool_min_price` / `review_pool_max_price` 并汇总 `reviewPoolDedupeSummary`；**Noon 无官方销量字段，核心绝不伪造 `estimated_sales`**，建议配合 `--dedupe-review-pools` + `reviews --with-earliest` + 多日 `snapshot diff`）、官方 `brandFacetMap` 大小写优先级修复（如 `Crucial` 优先）与 `adSlotsPresent`；v1.7.0 能力继续保留：`--enrich-pdp`（可选 PDP 回填，`--enrich-pdp-limit 1..200`、`--enrich-pdp-all`、`enrichmentSummary`）、官方属性 `--facet <code>=<value>` / MCP `facets`、长任务进度（CLI stderr / MCP `notifications/progress`）、`price_display`、`--brand-aliases` / `brandAliases`（不改原始 `brand`）、`data_quality_warnings` / `detectDataQualityWarnings` 与 `market-summary.priceOutliers`；平台硬限制：`ratingsByVariant` 不对外暴露，`star_5_comments..star_1_comments` 仅统计文字评论，目录列表无 `category_code`（用 `--facet` + `--exact-title` / `--title-include` / `--title-exclude`；`--enrich-pdp` 回填行可拿到 `category_code`），`earliest_review_date` 严格为**该链接的最早评论时间**；`longhaul`（*"Sourced by the seller after you order, so delivery takes longer than usual"*）仅 `is_longhaul: true`、`is_global: false`、`is_cross_border_official: false`，业务上结合 `delivery_days_estimate` 与 `delivery_eta_text` 判断；评论支持 `noon reviews --mode full|images`、`--no-grouped`、`--page`/`--pages 1..20`/`--all-pages`、`--with-earliest`（`withEarliest`，1 跳末页；**上架时间说明：Noon 无官方上架日期字段，`earliest_review_date` 严格为该链接的最早评论时间代理**；241/72/12/11 四级评论口径不同）与批量 `noon reviews --batch` / `noon_reviews_batch`（3 表 XLSX `Summary`/`Reviews`/`Meta`，摘要行含 `earliest_review_date`）；PDP 输出履约信号 `fulfillment_flags` / `is_fbn` / `is_global` / `is_longhaul` / `is_marketplace` / `is_cross_border_official` / `fulfillment_channel` / `delivery_eta_text` / `estimated_delivery_date_iso` / `delivery_days_estimate` / `offer_badges`；查汇率可用零 Chrome 的 `noon fx AED/CNY` / `noon_fx`（中行 WHPJ，未挂牌币种自动回退 jsDelivr）。
     - 最后用 3 句防呆提示收尾：① 提问时带上「用 noon-research」或直接贴 Noon 链接最稳；② 专用 Chrome 窗口（独立于主浏览器）如果不小心关了，直接让你「启动 noon 专用浏览器」即可；③ 以后想更新工具，直接让你去仓库目录 `git pull` 并跑 `npm test`。
````

## 安装完成后怎么用？（防呆上手指南）

装完之后**不需要背任何命令**，直接用大白话跟你的 AI 助手对话即可。按下面 3 步走零踩坑：

### 第一步：10 秒确认工具已激活
- **WorkBuddy 用户**：安装完后**必须完全退出并重启 WorkBuddy** → 点主界面 **「MCP 服务管理」→「我的 MCP」** → 找到 `noon-research` 点击 **「信任」**。
- **Antigravity 用户**：在插件管理页确认 `Noon Market Research` 已开启。
- **Cursor / Claude Desktop 用户**：完全重启一次客户端让 MCP 配置生效。
- **关于专用 Chrome 窗口**：安装过程会拉起一个**独立专用 Chrome 窗口**（端口 `9333`，与你日常浏览器完全隔离、互不干扰）。平时放着或最小化即可；**不要去改你日常主浏览器的远程调试设置**。

### 第二步：直接复制下面的大白话发给你的 AI（改链接/关键词就能用）

> **小技巧**：提问时带上 **「用 noon-research」** 或直接贴 Noon 链接，AI 命中工具最稳。

1. **看任意类目市场格局 + 导出 Excel（自动去广告位）**
   > 用 noon-research 帮我分析这个 Noon 类目：`https://www.noon.com/uae-en/electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage/`（或者直接用关键词 `market-summary --query "sata ssd"`），看前 2 页（去掉广告位），统计品牌份额 Top10、卖家 BuyBox 占比、实际成交价 `effective_price` 区间和 BSR 分布，把商品明细导出到桌面的 `noon-storage.xlsx`。

2. **挖近 30 天新品黑马（支持阿联酋 / 沙特 / 埃及）**
   > 用 noon-research 帮我找 Noon 沙特站（`saudi-en`）`data-storage` 类目（或关键词 `new-winners --query "sata ssd"`）近 30 天新上架、评分 ≥ 4.0 且有小类目 BSR 排名的潜力新品。

3. **阿联酋 / 沙特 / 埃及三站跨国对比**
   > 用 noon-research 对比 `ssd` 这个关键词在阿联酋（`uae-en`）、沙特（`saudi-en`）、埃及（`egypt-en`）三站的商品总数、`market-summary --query "ssd"` 的品牌份额、热搜联想词和头部实际成交价带，整理成对比表。

4. **扒竞品评论与中东买家痛点（自带阿语→英语翻译 + AI 摘要）**
   > 用 noon-research 拉一下 SKU `N20674786A`（也可以直接贴任意 Noon 商品链接）的买家评论和官方 AI 摘要，总结中东买家最在意的优点和差评槽点。

5. **长期盯盘（保存快照 + 跨天对比降价 / 涨榜 / 换卖家）**
   > 用 noon-research 给阿联酋站 `data-storage`（或关键词 `snapshot save --query "sata ssd"`）保存一次快照；然后对比最近两次快照，告诉我哪些商品降价了、谁的 BSR 涨得最快、谁库存告急、谁换了 BuyBox 卖家，以及核心 SKU 近 90 天被多少个卖家跟卖过。

### 第三步：遇到异常怎么处理？（防呆速查）

| 遇到什么情况 | 你只需要做什么 |
|---|---|
| 提示 `CHROME_NOT_READY` 或不小心关掉了专用 Chrome 窗口 | 直接跟 AI 说：**“帮我重新启动一下 noon 专用浏览器”**（或终端运行 `noon browser start`） |
| 提示 `NETWORK_ERROR`（首次冷启动偶发网络抖动） | 等 2 秒让 AI 重试一次即可；若仍失败，检查专用 Chrome 窗口里能否正常打开 `www.noon.com` |
| 提示 `WAF_OR_CAPTCHA_BLOCKED`（触发人机验证） | 切到弹出的专用 Chrome 窗口手动完成验证，再继续让 AI 查（工具严禁自动绕过验证码） |
| 仓库发布了新版本修复，想一键升级 | 直接跟 AI 说：**“进 `noon-research-toolkit` 目录执行 `git pull` 并跑一遍 `npm test`”** |

## 手动安装

```bash
git clone https://github.com/KING-RENAISSANCE/noon-research-toolkit.git
cd noon-research-toolkit
npm install
npm link
```

- 网络可直连 `registry.npmjs.org` 与 `www.noon.com` 时无需任何代理配置；若所在网络需要走代理，保留现有系统代理或环境变量 `HTTP_PROXY` / `HTTPS_PROXY`（Chrome 侧可选 `NOON_PROXY_URL`）即可。
- `npm link` 后即可全局使用 `noon` 与 `noon-mcp`；未 link 时也可以用 `node bin/noon.mjs` / `node bin/noon-mcp.mjs`。
- Windows 下若重复执行 `npm link` 遇到 `EEXIST`，先删除 `%APPDATA%\npm\` 下的旧 `noon` / `noon-mcp` shim 文件（`noon`、`noon.cmd`、`noon.ps1`、`noon-mcp`、`noon-mcp.cmd`、`noon-mcp.ps1`）再重跑 `npm link` 即可。

## 首次运行：启动专用隔离 Chrome

```powershell
noon browser start      # 启动 <NOON_HOME>/chrome-profile，监听 127.0.0.1:9333
noon browser status     # 查看运行状态
```

在弹出的专用 Chrome 窗口中打开 `https://www.noon.com/uae-en/`，按需**手动登录一次**即可长期复用；此后不再弹远程调试授权框，也不影响日常主浏览器。自定义状态目录可用环境变量 `NOON_HOME`（默认 `~/.noon-cli`，内含 `chrome-profile/`、`browser.json`、`snapshots.sqlite`）。

## CLI 使用示例

全局选项：`--site uae-en|uae-ar|saudi-en|saudi-ar|egypt-en`、`--cdp-port`、`--cdp-ws`、`--attach-default`、`--no-auto-launch`、`--db <sqlite>`、`--format json|csv|xlsx`、`--out <path>`、`--json-array`、`--quiet`、`--help`、`--version`。

所有命令输出统一 JSON 信封到 `stdout`（`ok=false` 时退出码非 0）：

```json
{ "ok": true, "meta": { "command": "category", "site": "uae-en", "currency": "AED", "savedTo": null }, "data": {}, "error": null }
```

```powershell
# 诊断（CDP / 站点 / 币种 / SQLite）
noon doctor --site uae-en

# 类目树与关键词搜类目
noon categories --site uae-en --query storage

# 类目列表采集（默认 fulfillment=all 不限渠道；支持多页与去广告去重）
noon category data-storage --site uae-en --pages 2 --exclude-ads --dedupe --format xlsx --out exports/storage-uae.xlsx
noon category data-storage --site uae-en --pages 2 --start-page 11 --exact-title "msata|ngff" --out exports/storage-deep.json
noon category internal-solid-state-drives --site uae-en --list-facets
noon category internal-solid-state-drives --site uae-en --facet hdd_storage_capacity=1_0tb_2_0tb --dedupe-review-pools --enrich-pdp --enrich-pdp-after-rank --enrich-pdp-limit 20 --rank-by rating_count --top 20
noon search ssd --site uae-en --pages 2 --keep-offers --rank-by rating_count --top 20
noon pdp --batch exports/skus.txt --site uae-en --brand-aliases exports/brand-aliases.json --out exports/pdp-batch.xlsx

# 三站对比（自动切换站点上下文与币种 AED / SAR / EGP）
noon category data-storage --site saudi-en --fulfillment all --pages 1
noon category data-storage --site egypt-en --fulfillment all --pages 1

# 关键词搜索 / 联想词
noon search ssd --site uae-en
noon search "https://www.noon.com/saudi-en/search/?q=SATA%20SSD"
noon search ssd --site uae-en --pages 3 --sweep-sorts
noon search ssd --site uae-en --sweep-sorts --sorts popularity,price_asc,new_arrivals
noon suggest ssd --site uae-en
noon suggest "SATA Solid State Drive" --site uae-en --no-fallback

# 商品详情与评论 VOC（含 AI 摘要）
noon pdp N70139107V --site uae-en --fast
noon pdp N70139107V --site uae-en --ssr --no-carousels
noon pdp --batch exports/skus.txt --site uae-en --out exports/pdp-batch.xlsx
noon pdp --batch exports/skus.csv --checkpoint exports/pdp.checkpoint.jsonl --out exports/pdp-batch.json
noon pdp N70139107V --site uae-en --out exports/pdp.json
noon images exports/products.json --out-dir exports/images --embed-xlsx exports/thumbs.xlsx
noon reviews N70139107V --site uae-en --verified --ratings 1,2,3 --with-ai-summary
noon reviews N70139107V --site uae-en --mode full --page 1 --pages 3 --no-grouped
noon reviews N70139107V --site uae-en --mode images --pages 2
noon reviews --batch exports/skus.txt --site uae-en --mode full --no-grouped --out exports/reviews-batch.xlsx
noon fx AED/CNY
noon fx EGP/CNY --source auto --quote-type spot_sell

# 类目/关键词格局与新品黑马（支持 --query / --keyword / 搜索 URL）
noon market-summary data-storage --site uae-en --pages 2
noon market-summary --query "sata ssd" --site saudi-en --title-include "ssd" --title-exclude "portable"
noon new-winners data-storage --site saudi-en --window 30_days --min-rating 4 --limit 25
noon new-winners --query "sata ssd" --site uae-en --window 30_days --min-rating 4

# 关键词快照（与类目快照按 sourceType + targetKey 隔离）
noon snapshot save --query "SATA SSD" --site uae-en --db exports/noon.sqlite
noon snapshot save data-storage --site uae-en --pages 2 --replace-today --db exports/noon.sqlite
noon snapshot list --query "SATA SSD" --site uae-en --db exports/noon.sqlite
noon snapshot diff --query "SATA SSD" --site uae-en --db exports/noon.sqlite
```

筛选参数：`--fulfillment all|rocket|express|global`、`--sort popularity|price_asc|price_desc`、`--new-arrivals 7_days|30_days|60_days`、`--price-drop 7_days|30_days|365_days`、`--brand <brand>`、`--partner <seller>`、`--title-include <regex>`、`--title-exclude <regex>`（大小写不敏感，作用于商品标题 `name`）、`--facet <code>=<value>`（可重复，官方属性 facet；option code 因类目而异，先用 `--list-facets` 查看 `facets[].data[].code`，真实示例 `hdd_storage_capacity=1_0tb_2_0tb` 用于 `internal-solid-state-drives`）、`--list-facets`、`--brand-aliases <json-or-file>`、`--enrich-pdp` / `--enrich-pdp-limit 1..200` / `--enrich-pdp-all` / `--enrich-pdp-after-rank`、`--dedupe-review-pools`。

## v1.1 关键词调研与关键语义（重要）

### 关键词 / 类目 / 搜索 URL 统一目标解析
- `market-summary`、`new-winners`、`snapshot save` 同时接受位置参数 `<slug-or-url>` 或 `--query "<keyword>"` / `--keyword "<keyword>"`，位置参数也可以直接贴 Noon 搜索链接（如 `https://www.noon.com/saudi-en/search/?q=SATA%20SSD`），自动提取关键词并推断站点（显式 `--site` 优先）。
- `noon search <search-url>` 同样支持直接粘贴 Noon 搜索链接；缺少 `?q=` 时返回 `INVALID_ARGS` 并提示使用 `--query` 或 `noon search`。若把搜索链接传给 `noon category` 等类目命令，也会明确报错并提示改用关键词方式。
- 搜索目标键统一为 `search:<小写、空白折叠后的关键词>`（例如 `search:sata ssd`），`snapshot list|diff` 支持 `--query`/`--keyword`、`--source-type category|search` 以及 `--target "search:SATA SSD"` 自动归一化。
- 标题正则过滤：`--title-include` / `--title-exclude`（MCP: `titleInclude` / `titleExclude`）在去广告/去重之后执行；输出 `filteredOutCount` 与 `titleMatchSharePct`，同时保留抓取层原始 `rawRowCount`、`adCount`、`adSharePct` 不丢失。

### 价格字段语义
- `price`：列表原价 / 划线价（strikethrough）；`sale_price`：促销价；**`best_price` 是 Best Price with offers**（条件性优惠券/支付优惠后的价格，例如新用户券 `FIRST15`），**不是历史最低价**。搜索/类目命中通常返回 `best_price: null`；条件性券后优惠在轮播和 PDP 的 `discountTags` / `bestPriceWithOffers`（v3 API）或 `[data-qa="pdp-best-price-v2"]`（`--ssr`）中提供。历史最低价窗口请看 `lowest_price_window`（来自 `nudges[code="price"]`）与 `--price-drop`。
- **`stock` 不是总库存**：API `stock` 是区域 / offer 级库存配额（regional/offer-level quota，通常 1–3，capped at 10，分钟级 fluctuates minute-to-minute），NOT total seller warehouse stock，不是卖家仓库总库存；前端 `"Only X left"` 来自 `low_stock_nudge_value`。`lowest_price_window`（`7_days` / `30_days` / `365_days`）来自 `nudges[code="price"]`；`nudges_structured` 为 `[{ code, text }]`。
- 列表 `price` 与 PDP `listPrice` / 划线价的来源口径可能不同，跨页面比较请优先使用 `effective_price` / `salePrice`。
- **`effective_price`**（v1.1 新增，商品行和汇总均标注 `priceField: "effective_price (sale_price ?? price ?? best_price)"`）：实际成交价，按 `sale_price ?? price ?? best_price` 顺序取第一个非空值；做价格带/降价分析请优先使用它。

### 品牌大小写归一
- 原始 `brand` 字段保持不变；v1.1 在采集阶段新增 `brand_canonical`（并按 `brand.toLowerCase()` 折叠统计），自动把 `crucial` / `Crucial` / `CRUCIAL` 合并为同一品牌（如 `Crucial`），`sandisk` / `SanDisk` 合并为 `SanDisk`。
- `market-summary` 输出 `brandNormalization: "case-folded"`、`unknownBrandCount` 与 `unknownBrandSharePct`；无品牌仍计入 `(unknown)` 以保证份额之和一致。
- 规范化规则：优先出现次数最多的写法；次数相同时优先同时含大小写的写法（如 `Crucial`、`SanDisk`），其次含大写的写法，最后按字母序。

### 广告占比与搜索 10 页上限
- Noon 搜索结果广告位占比可能很高（实测常见 ~35%+）；采集结果提供 `adCount`、`adSharePct`、`organicRawCount = rawRowCount - adCount`，汇总时请优先看自然位 `organicUniqueSkuCount` 与 `organicRawCount`。
- 搜索最多只能翻 1..10 页（`--pages 1..10`）；v1.4.0 起类目支持 `--pages 1..50` 并用 `--start-page` / `startPage` 分片深翻页。当响应 `nbHits > nbPages × effectivePerPage` 时（`effectivePerPage` 依次取 `hitsPerPage`、第一页命中数、50），`pagesCapped: true` 表示结果被页数上限截断，不能把 `nbHits` 当作已抓全量。

### `suggest` 短词根行为与自动回退
- Noon 联想词偏向短前缀/词根；多词长短语（如 `"SATA Solid State Drive"`）经常返回 0 条。此时返回 `hint` 并自动进行**最多 2 个有界候选**的顺序回退（3+ 词依次尝试前两个词、首词；2 词尝试首词），命中即停，结果写入 `fallbackQuery` / `fallbackCount` / `fallbackSuggestions`，原始 `suggestions` 仍为 `[]`。
- 使用 `--no-fallback`（MCP: `fallback: false`）可关闭自动回退；回退请求同样遵守串行限频，遇 403/429/CAPTCHA/WAF 立即停止并抛出 `WAF_OR_CAPTCHA_BLOCKED`（绝不重试/绕过）。

### 导出格式：JSON 信封与 XLSX `Meta` 表
- CLI/MCP 导出 JSON 默认使用 **v1.1 信封**：列表型输出 `{ "meta": {...}, "items": [...] }`（`reviews` / `winners` / `categories` / `suggestions` / `snapshots` 对应各自 `listKey`），对象型输出（`market-summary`、`snapshot diff`、`doctor`、`pdp` 以及 MCP 对象结果）为 `{ "meta": {...}, "data": {...} }`。`meta` 含 `command`、`site`、`currency`、`sourceType`、`targetKey`、`query`、`rawRowCount`、`adCount`、`organicRawCount`、`adSharePct`、`pagesCapped`、`filteredOutCount`、`filters` 等。
- 需要兼容旧版的裸数组 JSON（`items` 直接是数组）时，CLI 加 `--json-array`。
- XLSX 导出在 `meta` 存在时自动追加 **`Meta` 工作表**（两列 `field` / `value`，嵌套对象如 `filters` 会 JSON 序列化）；若 `extraSheets` 已显式包含名为 `Meta` 的表则不会重复追加。`pdp --out pdp.json` 现在也可直接落盘。

## v1.2 新能力（品牌字典 / 共享评论池 / 覆盖率 / v3 PDP API + 批量）

### 官方品牌字典与 `brand_source`
- 采集阶段从响应 `facets` 中 `code="brand"` 的字典（`facets[].data[]`）构建 `extractBrandFacetMap(facets)`，并结合商品自带的 `brand_code` 在 `applyCanonicalBrands(items, { brandFacetMap })` 中解析规范品牌。
- 原始 `brand` 与 `brand_code` 永远原样保留；新增 `brand_canonical` 与 `brand_source`，取值：
  - `brand`：原始 `brand` 非空；
  - `brand_facet`：`brand` 为空但 `brand_code` 命中官方品牌字典（如 `brand: null, brand_code: "kingspec"` -> `brand_canonical: "KingSpec"`）；
  - `brand_code`：`brand` 为空且字典未命中，但 `brand_code` 非空（优先复用同批数据中 `brand + brand_code` 的映射）；
  - `generic`：`brand_code` 为 `generic`（汇总归入 `(generic)`，不混入 `(unknown)`）；
  - `unknown`：无任何品牌信息（汇总归入 `(unknown)`）。
- `market-summary` 新增 `genericBrandCount`、`genericBrandSharePct` 与 `brandSourceBreakdown`（按 `brand_source` 计数），与既有 `unknownBrandCount`、`unknownBrandSharePct`、`brandShareTop10`、`brandCount` 并列输出。

### 原生 `plp_specifications` 与 `is_selling_fast`
- 目录命中新增 `plp_specifications`（清洗后的键值对对象；空对象/缺失为 `null`）与 `is_selling_fast`（`is_selling_fast === true`，或 nudge `code` 为 `selling_fast`，或文本匹配 `/selling\s*(?:out\s*)?fast/i`）。
- `market-summary` 新增 `sellingFast: { count, sharePct }`，统计自然位商品中 `is_selling_fast === true` 的占比。

### 共享评论池检测与去重评分总量
- Noon 会把同一商品系列/变体 SKU 的评论合并展示（例如不同容量/型号共享同一 `brand + rating_value + rating_count`），**直接把各 SKU 的 `rating_count` 相加会严重高估系列评论总量**。
- `annotateSharedReviewPools(items)` 按去重后的独立 SKU 聚合 `(brandKey | rating_value | rating_count)` 键；同一键覆盖 `>= 2` 个 SKU 即标记为疑似共享评论池：
  - 商品行新增 `suspected_shared_review_pool`、`review_pool_key`、`review_pool_sku_count`；
  - 目录结果暴露 `sharedReviewPoolGroupCount` 与 `sharedReviewPoolSkuCount`；
  - `market-summary.ratingStats` 保留兼容字段 `totalRatingCount`（SKU 简单求和），同时新增 `dedupedSeriesRatingCount`（同一共享池只计一次）、`sharedReviewPoolGroupCount`、`sharedReviewPoolSkuCount`、`sharedReviewPoolGroups`（Top 10）与 `sharedReviewPoolWarning`。做系列评论规模判断请使用 `dedupedSeriesRatingCount`。

### 覆盖率与多排序切片合并（`--sweep-sorts` / `--sorts`）
- 目录结果新增 `coveragePct`（`organicUniqueBeforeFilter / nbHits`，封顶 100）、`coverageNote`、`organicUniqueBeforeFilter`、`sweepSorts`、`sortsFetched`、`perSliceStats`（多排序时记录每个排序切片的 `pagesFetched` / `rawRows` / `organicUniqueSkus` / `nbHits` / `nbPages`）。
- `--sweep-sorts` 默认依次抓取 `popularity`、`price_asc`、`price_desc`、`new_arrivals` 四个排序切片（实测 `rating` 与 `popularity` 结果重复，故默认不含 `rating`）；`--sorts a,b,c`（MCP：`sweepSorts` / `sorts`）可自定义并校验未知排序键（抛 `INVALID_ARGS`）。多切片结果会跨切片按 SKU 去重（保留自然位、按需排除广告），并在每行写入 `matched_sorts`（如 `popularity,price_asc`）。
- 单排序受搜索/类目 10 页上限截断时，`coverageNote` 会提示改用 `--sweep-sorts`；多排序仍不足 `nbHits` 时也会给出覆盖比例提示。`coveragePct` / `coverageNote` / `sweepSorts` / `sortsFetched` 会一路透传到 `market-summary`、`new-winners`、JSON `meta` 与 XLSX `Meta` 表。

### 快速 v3 PDP JSON API 与可续跑批量抓取
- `noon pdp <sku>` 默认 `--mode auto`：优先调用 `GET /_vs/nc/mp-customer-catalog-api/api/v3/u/-/<SKU>/p/` 快速 v3 PDP JSON API（`dataSource: "catalog_v3_pdp_api"`，通常约 0.5 秒），返回完整 `specifications`、`allOffers`（同 SKU 多卖家报价）、`totalOffersCount` / `otherOffersCount` / `minOfferPrice` / `maxOfferPrice`、`groups`、`fbtOffers`、`bestSeller`、`aiOverview`；API 无 `product` 或非 WAF 错误时自动回退 SSR JSON-LD，兼容旧调用。`--fast` 强制 API 模式（无 `product` 直接抛 `UPSTREAM_HTTP_ERROR`），`--ssr` 强制 SSR JSON-LD（`dataSource: "pdp_ssr_ldjson"`，需要 `earliestReviewDate` 时使用）；`--no-carousels` 跳过 `pdp/carousels`。
- `noon pdp --batch <file>`（MCP：`noon_pdp_batch`）串行批量抓取 PDP，支持 `.txt`（逐行、忽略空行与 `#` 注释）、`.csv`（`sku` / `SKU` / `product_url` 列）、`.json`（v1.1 `{ items }` / `{ winners }` 或 SKU/对象数组），也可直接传 `--skus s1,s2`（MCP：`skus` / `inputPath`）。
- 批量默认 `checkpointPath = <out>.checkpoint.jsonl`（可用 `--checkpoint` / MCP `checkpointPath` 指定），每完成一个 SKU 立即追加一行 NDJSON `{ sku, ok, row, error }`；重跑时自动跳过已成功 SKU，`--no-resume`（MCP：`resume: false`）可禁用续跑。
- 批量导出：XLSX 固定 4 张表 **`Products` / `Specifications` / `Offers` / `Meta`**；JSON 为 `{ meta, rows, specRowCount, offerRowCount }` 信封；单 SKU 非 WAF 失败会记录到 `errors` 并继续后续 SKU。
- 任一 SKU 触发 `WAF_OR_CAPTCHA_BLOCKED`（403/429/CAPTCHA）立即中止剩余 SKU（0 重试），并在错误 `details.partialResult` 中附带已抓取行；CLI/MCP 若传了 `--out` / `outPath` 会先将已抓到的部分结果落盘，再返回带 `savedTo` 与 `checkpointPath` 的 WAF 错误信封，避免数据丢失。

## SQLite 时序快照

默认数据库：`<NOON_HOME>/snapshots.sqlite`（`--db` 可覆盖）。4 张表：`snapshot_runs`、`product_snapshots`、`sku_first_seen`、`sku_seller_sightings`。

```powershell
noon snapshot save data-storage --site uae-en --pages 2
noon snapshot list --site uae-en --target data-storage
noon snapshot diff --site uae-en --target data-storage
noon snapshot history N70139107V --site uae-en --days 90

# 关键词快照：sourceType='search'、targetKey='search:sata ssd'，与类目快照隔离
noon snapshot save --query "SATA SSD" --site uae-en --db exports/noon.sqlite
noon snapshot list --query "SATA SSD" --site uae-en --db exports/noon.sqlite
noon snapshot diff --query "SATA SSD" --site uae-en --source-type search --db exports/noon.sqlite
```

`snapshot diff` 输出 `sourceType`、新上榜/掉榜 SKU、价格变动、BSR 涨跌、评分数增量与日均评速、库存变化、BuyBox 卖家切换及 90 天跟卖卖家去重数；查找历史 run 时会按相同 `source_type` 隔离，避免类目与关键词快照混算。

v1.3.0 起 `snapshot diff` 额外输出 `comparable` 与 `comparabilityWarnings`（顶层和 `summary` 内都有），当同日快照间隔不足 1 小时、页深 `pagesFetched` 不一致或履约筛选 `fulfillmentFilter` 不一致时给出不可直接比较警告；`snapshot save --replace-today`（MCP：`replaceSameDay`）会在同一事务内替换同站点/来源/目标/日期的旧快照并返回 `replacedRunIds`。注意 Noon 历史 30 天窗口无法回填（historical 30-day no-backfill），只能靠连续快照自行沉淀时间序列。

## MCP Server 接入

`noon-mcp` 是薄层 stdio MCP Server，提供 **19 个** `noon_*` 工具（v1.2 新增 `noon_pdp_batch`，v1.4.0 为 17 个含 `noon_download_images`，v1.5.0 新增第 18 个 `noon_reviews_batch` 与第 19 个零 Chrome 的 `noon_fx`，v1.6.0 保持 19 个工具并新增履约/配送信号与 `withEarliest`，共 19 个），复用常驻工作 Tab、FIFO 互斥锁与 v1.3.0 自动重连（Chrome 重启后自动重连一次，持续断连返回 `CHROME_NOT_READY`，WAF 0 重试）；`noon_browser_status` / `noon_doctor` 返回 `mcpSession` 连接状态。列表型工具支持 `inlineLimit`（默认 20，最大 50）与 `outPath` 完整落盘；内联响应默认用 `facetSummary` 替代原始 `facets` 并标记 `facetsOmittedInline: true`（`includeFacets: true` 可内联完整 facets，`outPath` 导出保留完整 facets）；`stdout` 零杂音。`noon_market_summary` / `noon_new_winners` / `noon_snapshot_save|list|diff` 支持 `query` / `keyword` 与搜索 URL；目录/搜索类工具支持 `titleInclude` / `titleExclude`、`exactTitle`、`startPage`、`sweepSorts` / `sorts`、`keepOffers`、`rankBy`、`top`；`noon_suggest` 支持 `fallback`；`noon_pdp` 支持 `mode` / `withCarousels` 并返回 `fulfillment_channel` / `delivery_eta_text` / `estimated_delivery_date_iso` / `delivery_days_estimate` / `offer_badges`；`noon_pdp_batch` 支持 `skus` / `inputPath` / `checkpointPath` / `resume` 与 4 表 XLSX 导出（Products/Offers 含履约与配送列）及全字段对齐；`noon_download_images` 支持 `inputPath` / `items` / `outDir` / `limit` / `intervalMs` / `overwrite` / `allImages` / `embedXlsxPath`（纯 HTTP 下载，不占用 Chrome）；`noon_reviews` 支持 `mode` / `page` / `pages` / `allPages` / `imagesOnly` / `withEarliest`（`--with-earliest`，返回 `earliestReviewDate` / `latestReviewDate` / `earliestReviewDateComplete` / `earliestReviewDateScope` / `earliestReviewDateNote`）；`noon_reviews_batch` 支持 `skus` / `inputPath` / `mode` / `grouped` / `page` / `pages` / `allPages` / `ratings` / `verifiedOnly` / `imagesOnly` / `sort` / `withAiSummary` / `withEarliest` / `checkpointPath` / `resume` 与 WAF 部分导出及 3 表 XLSX（`summaryRows` 含 `earliest_review_date`）；`noon_fx` 支持 `pair` / `base` / `quote` / `site` / `source` / `quoteType`（零 Chrome）；`noon_snapshot_save` 支持 `replaceSameDay`；`outPath` 导出的 JSON 固定为 `{ meta, items }` / `{ meta, data }` 信封（批量 PDP 为 `{ meta, rows }`，批量评论为 `{ meta, summaryRows, reviewRowCount }`），XLSX 自动带 `Meta` 表。

可直接复制的配置见 [`examples/mcp_config.json`](examples/mcp_config.json)，适用于 Claude Desktop / Cursor / Codex / Antigravity：

```json
{
  "mcpServers": {
    "noon-research": {
      "command": "noon-mcp",
      "args": []
    }
  }
}
```

若未 `npm link`，或本机存在多版本 Node（例如会话默认 Node 22、系统安装了 Node 24），建议将 `command` 写成 Node 绝对路径、`args` 写成 `["<仓库绝对路径>/bin/noon-mcp.mjs"]` 最稳妥。手动调试：`npm run mcp`。

> **客户端接入提示（WorkBuddy / Cursor / Claude Desktop 等）**：
> - 手工编辑 `mcp.json` / `mcp_config.json` 后通常需要**完全重启客户端**才会重新加载。
> - **WorkBuddy** 用户重启后，打开主界面 **「MCP 服务管理」→「我的 MCP」**，在 `noon-research` 条目下点击 **「信任」** 完成首次授权即可启用全部 19 个工具（v1.4.0 为 17 个，v1.5.0 新增 `noon_reviews_batch` 与 `noon_fx`）。

## Skill 与 Antigravity Plugin

- **Skill 文件夹只包含 `SKILL.md`，不包含 `bin/noon.mjs`**：不要到 skill 文件夹里寻找或执行 `node <skill-dir>/bin/noon.mjs`；请使用已 `npm link` 的全局 `noon` 命令，或直接调用已挂载的 19 个 `noon_*` MCP 工具。**CLI 回退（Round 2 §0）**：如果 `noon` 不在 PATH，先定位克隆下来的仓库目录并运行 `node <toolkit-dir>/bin/noon.mjs ...`，再确认 `npm link` / `where noon`（Windows）或 `which noon`。
- 跨 Agent Skill：`.agents/skills/noon-research/SKILL.md`（适用于 Antigravity、Claude Code、Codex、Cursor 等）。
- Antigravity Plugin 目录：`plugin/noon-research/`
  - `plugin.json`（仅官方字段：`name` / `displayName` / `version` / `description` / `suggestedPrompts`）
  - `mcp_config.json`（命名空间 server `"noon-research"`）
  - `rules/AGENTS.md`（合规护栏与调用规范）
  - `skills/noon-research/SKILL.md`（与 `.agents` 同源）

## 测试与校验

```powershell
node --check bin/noon.mjs bin/noon-mcp.mjs src/cdp-client.mjs src/core/errors.mjs src/core/site-registry.mjs src/core/browser-manager.mjs src/core/noon-session.mjs src/core/noon-api.mjs src/core/analytics.mjs src/core/snapshot-store.mjs src/core/exporters.mjs src/core/image-downloader.mjs src/core/fx.mjs
npm test            # 一期 tests/offline.test.mjs + 二期/v1.1/v1.2/v1.3/v1.4/v1.5 tests/toolkit.test.mjs（全部离线，0 fail）
npm run test:phase1
npm run test:toolkit
```

## 兼容保留的一期脚本

```powershell
npm run audit       # 一期 Layer 1/2 摸底
npm run probe-http  # 一期 Layer 3 代理复核
npm run export      # 一期样本导出
```

一期产物（`samples/`、`exports/`、`reports/noon-api-audit-report.md`）保持兼容与只读保留。

## 目录结构

```text
bin/noon.mjs                 CLI 入口（统一 JSON 信封，v1.5 评论双模式/批量评论/汇率/分页/图片下载）
bin/noon-mcp.mjs             stdio MCP Server（19 个 noon_* 工具）
src/cdp-client.mjs           回环 CDP 客户端（close 监听/健康检查，stderr 日志，零 console.log）
src/core/errors.mjs          错误码与统一信封
src/core/site-registry.mjs   五站点注册表与类目/关键词/搜索 URL/SKU 统一解析
src/core/browser-manager.mjs 隔离 Chrome（端口 9333）与 CDP 解析
src/core/noon-session.mjs    多站会话、FIFO 串行锁、限频、自动重连与同源 fetch
src/core/noon-api.mjs        类目/搜索/联想/详情（含券后价）/评论原子接口
src/core/analytics.mjs       去广告去重、多报价透明化、本地排序、品牌归一、市场格局、新品黑马
src/core/snapshot-store.mjs  node:sqlite WAL 时序快照库
src/core/exporters.mjs       JSON 信封 / UTF-8 BOM CSV / XLSX（自动 Meta 表）
src/core/image-downloader.mjs 遵循代理的 Noon CDN 图片下载器（断点续跑 + 可选缩略图 XLSX）
src/core/fx.mjs              零 Chrome 汇率模块（中行 WHPJ + jsDelivr 回退，遵循代理）
.agents/skills/noon-research/SKILL.md
plugin/noon-research/*
examples/mcp_config.json
tests/offline.test.mjs       一期 20 项离线测试
tests/toolkit.test.mjs       二期 + v1.1 + v1.2 + v1.3 + v1.4 + v1.5 全套离线单元测试
```
