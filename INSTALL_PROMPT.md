# 给 AI Agent 的一键安装提示词

将下方代码块完整复制发给任意支持终端或 MCP 的 AI Agent（如 WorkBuddy、Antigravity、Claude Code、Codex、Cursor、OpenClaw 等），即可自动完成克隆、依赖安装、单元测试、客户端精准接入与隔离 Chrome 活体自检。

> **v1.7.1 新增能力（安装后即可使用，全部 100% 通用、与品类无关）**
> - **Facet 代码发现（`--list-facets` / MCP `listFacets: true`）**：仅抓第 1 页并返回 `items: []` 与紧凑 `availableFacets: [{ code, name, optionCount, options: [{ code, name, count }] }]`（原始 `facets[].data[].code` 仍在 `facets`）；facet 选项 `code` 因类目而异，必须从 `facets[].data[].code` / `--list-facets` 获取（真实示例：`--facet hdd_storage_capacity=1_0tb_2_0tb` 用于 `internal-solid-state-drives` 类目，不要用 `1_tb` 这类展示名/臆测值）。带 `--facet` 却 0 命中时返回 `facetZeroHitHint`，并透传到 `market-summary` / `new-winners` / `snapshot save` 与 CLI/MCP meta。
> - **全量目录行统一 `data_quality_warnings` + `dataQualitySummary`**：所有目录行（包括未启用 `--enrich-pdp` 的行）都有数组型 `data_quality_warnings`（干净行恒为 `[]`；通用品牌或 `plp_specifications` 与标题容量冲突会告警）；`collectCatalog` 返回 `dataQualitySummary: { rowsWithWarnings, totalWarnings, byCode }` 并透传 meta；`--enrich-pdp` 回填后会使用完整 `pdp.specifications` 重新计算。
> - **`--enrich-pdp` 字段透传 + `--enrich-pdp-after-rank`**：回填行额外附带 `pdp_specifications`、`category_code`、`variant_groups`（全部来自已抓取的 PDP，不额外发请求；已导出纯函数 `summarizePdpGroups`）；新增 `--enrich-pdp-after-rank`（MCP `enrichPdpAfterRank`）在 `--dedupe-review-pools` / `--rank-by` / `--top` 之后仅回填最终 Top-N，`enrichmentSummary.stage` 为 `after_rank`，WAF 仍 0 重试立即中止。
> - **共享评论池去重（`--dedupe-review-pools` / MCP `dedupeReviewPools`）**：排序前按 `review_pool_key` 将共享评论池的多变体折叠为 1 个确定性代表 SKU，保留 `review_pool_skus` / `review_pool_sku_count` / `review_pool_min_price` / `review_pool_max_price`，返回 `reviewPoolDedupeSummary`；**Noon 不提供官方销量字段，核心绝不伪造 `estimated_sales`**；建议用 `--dedupe-review-pools` + `noon reviews --with-earliest` + 多日 `snapshot diff` 做系列级观察。
> - **官方 `brandFacetMap` 大小写优先级修复**：`applyCanonicalBrands` 优先采用官方 facet 的混合/大写显示名（如 `Crucial`），即使小写原始品牌出现次数更多；原始 `brand: "crucial"` 与 `brand_source: "brand"` 保持不变，不在 `brandFacetMap` 中的品牌不会被盲目首字母大写。
> - **广告位透明度 `adSlotsPresent`**：`collectCatalog` 与 `computeMarketSummary` 返回 `adSlotsPresent: true|false`（基于 `--exclude-ads` 之前的原始抓取广告数），并透传到 CLI/MCP `makeMeta` / `metaFor`、`market-summary`、`new-winners`、`snapshot save`。
>
> **v1.7.0 能力（继续保留）**
> - **可选 PDP 回填（`--enrich-pdp` / MCP `enrichPdp`）**：`category` / `search` / `market-summary` / `new-winners` / `snapshot save` 支持在去重与标题过滤之后、本地排序（`--rank-by` / `--top`）之前按 SKU 顺序回填缺失的 `brand` / `rating_value` / `rating_count` / BSR / 卖家 / 履约字段；`--enrich-pdp-limit 1..200`（默认 50，非法参数在抓取前报 `INVALID_ARGS`）；默认只补缺失项（`--enrich-pdp-all` / `enrichPdpMissingOnly: false` 补全部有 SKU 的行）；输出 `enrichmentSummary`（含 `meta.enrichmentSummary`）；WAF 0 重试立即中止。
> - **官方属性 facet 过滤（`--facet <code>=<value>` / MCP `facets`）**：支持可重复 CLI `--facet hdd_storage_capacity=1_0tb_2_0tb` 或 MCP 对象 `{ "hdd_storage_capacity": "1_0tb_2_0tb" }`（选项 `code` 因类目而异，必须来自 `facets[].data[].code` / `--list-facets`），生成 `f[<code>][]=<value>` 并写入 `filters.facets`；非法 code/value 在抓取前报 `INVALID_ARGS`。
> - **长任务进度（CLI stderr + MCP `notifications/progress`）**：`pdp --batch`、`reviews --batch`、`images`、`category`/`search`（启用 `--enrich-pdp` 时）会向 **stderr** 输出 `[noon <label>] completed/total ok=... resumed=... failed=...` 进度行（`stdout` 保持纯净 JSON）；MCP 在客户端提供 `progressToken` 时发送 `notifications/progress`。进度回调异常不影响抓取。
> - **统一价格展示 / 品牌别名 / 数据质量告警 / 价格离群点**：新增 `price_display`（如 `AED 325.15`，覆盖列表 `SLIM_PRODUCT_COLUMNS`、PDP `offers`、批量 `Products` / `Offers`）；`--brand-aliases <json-or-file>`（MCP `brandAliases`）在不修改原始 `brand` / `brand_code` 的前提下输出 `brand_canonical` / `brand_source: "brand_alias"`，批量 PDP 跨批次大小写归一；导出 `detectDataQualityWarnings`（`generic_brand_verify_image` / `spec_capacity_mismatch` / `spec_unit_conversion_diff`，不误报多值标题如 `16GB RAM 1TB SSD` 或 `500MB/s`）并写入 `data_quality_warnings` / `data_quality_warning_codes` / `data_quality_warning_count` 与批量 `dataQualitySummary`；`market-summary` 新增 `priceOutliers`。
> - **PATH 自检**：安装后必须执行 `where noon`（Windows）/ `which noon`（macOS/Linux）与 `noon --version`；若全局 `noon` 不在 PATH，执行 `npm link` 或使用回退命令 `node <toolkit-dir>/bin/noon.mjs`。
>
> **v1.6.0 能力（继续保留）**
> - **v1.6.0 履约与配送信号**：`parseEstimatedDeliveryDate` / `classifyFulfillmentChannel` 已导出并接入 `normalizeApiOffer`、`normalizePdpApiResponse`、`flattenPdpForBatch`（PDP `--batch` 的 `Products` 行与 `Offers` 表）；输出 `fulfillment_flags`、`is_fbn`、`is_global`、`is_longhaul`、`is_marketplace`、`is_cross_border_official`、`fulfillment_channel`、`fulfillment_channel_note`、`delivery_eta_text`、`estimated_delivery_date`、`estimated_delivery_date_iso`、`delivery_days_estimate`、`offer_badges`、`store_name`、`partner_code`；`GET IN <b>1 HR 30 MINS</b>` 解析当天（0 天）、`Get it <b>Tomorrow</b>` 解析次日（1 天）、`Get it by <b>27 Dec</b>` 按参考日计算 ISO 日期与天数；`global` 为官方跨境（`is_global: true` 且 `is_cross_border_official: true`），`longhaul` 含义为 Noon 提示 *"Sourced by the seller after you order, so delivery takes longer than usual"*（卖家接单后采购/延长备货周期），仅 `is_longhaul: true`、`is_global: false`、`is_cross_border_official: false`，并非官方跨境标签。
> - **v1.6.0 评论日期边界与 `withEarliest`**：新增并导出 `extractReviewDateBounds`；`noon reviews` 支持 `--with-earliest`（MCP `withEarliest`），在 `sort=time` 且 `totalPages > endPage` 时做 1 次末页跳转抓取（1-jump last-page fetch），输出 `earliestReviewDate` / `latestReviewDate` / `earliestReviewDateComplete` / `earliestReviewDateScope` / `earliestReviewDateNote` 并在 caveats 中声明**上架时间说明：Noon 无官方上架日期字段，`earliest_review_date` 严格为该链接的最早评论时间（listing date proxy，非官方上架日期）**；`noon reviews --batch` / `noon_reviews_batch` 的 `summaryRows` 增加 `earliest_review_date`、`latest_review_date`、`earliest_review_date_complete`、`earliest_review_date_scope`、`earliest_review_date_note`。
> - **241 vs 72 vs 12 vs 11 评论口径**：`241` = 系列级星级评分总数（`product_rating.count`，含纯星级无文字）；`72` = 系列级文字评论总数（`familyCommentCount` / `summary.totalCommentCount`）；`12` = 当前变体级文字评论数（`grouped=false` 的 `summary.commentCount`）；`11` = `mode=images`（`images-list`）按 `uid` 去重后的含图评论条数（如 22 条照片行去重为 11 条）；不要跨变体相加或混用口径。
> **v1.5.0 新增能力（继续保留）**
> - **评论双模式（`noon reviews --mode full|images` / `noon_reviews`）**：`full`（默认，`auto`/`ssr` 归一化为 `full`）经 TanStack Router `reviewLoaderData` 抓全量文字评论（`page` / `pages 1..20` / `--all-pages`，跨页按 `uid` 去重，变体归因 `variant_label` / `variant_attributes` / `attribution_source` / `variantBreakdown`）；`images` 调 `images-list` 只取带图评论并按 `uid` 合并去重 photo row；`grouped=true/false`（`--grouped` / `--no-grouped`）区分系列级与变体级评论口径（精确 `variantCommentCount`）。Noon 星级是系列/变体共享（family-level），不要当作单个 SKU 独立评分或跨变体相加。
> - **批量评论（第 18 个 MCP 工具 `noon_reviews_batch`）**：`noon reviews --batch <file>` 支持 `.txt`/`.csv`/`.json`/`--skus`，批量默认 `grouped=false`，NDJSON checkpoint 断点续跑；输出 `summaryRows` 与 `reviewRows`；WAF 立即中止（0 重试）并附带 `partialResult`，3 表 XLSX `Summary` / `Reviews` / `Meta`、JSON `{ meta, summaryRows, reviewRowCount }`、CSV `summaryRows`。
> - **汇率（第 19 个 MCP 工具 `noon_fx`，零 Chrome）**：`noon fx AED/CNY` 纯 HTTPS 调中行 WHPJ（支持 `--source auto|boc|jsdelivr`、`--quote-type spot_sell|spot_buy|boc_conversion|cash_sell|cash_buy`），`SAR/CNY`、`CNY/AED` 取倒数正常反算；`EGP/CNY` 等未挂牌币种在 `auto` 下回退 jsDelivr 并标注 `fallbackFrom: "boc"` / `fallbackReason: "currency_not_listed_on_boc"`；遵循显式 `--proxy` 或 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`，HTTP 403/429 立即 `WAF_OR_CAPTCHA_BLOCKED`（0 重试）。
> - **CLI 回退（Round 2 §0）**：如果 `noon` 不在 PATH（`where noon` / `which noon` 查不到），先定位克隆的仓库目录并直接运行 `node <toolkit-dir>/bin/noon.mjs ...`，同时检查是否已 `npm link`。
>
> **v1.4.0 能力（继续保留）**
> - **PDP 批量字段对齐**：`noon pdp --batch` / `noon_pdp_batch` 新增 `best_seller_rank`、`image_url`、`description`、`feature_bullets`、`ai_overview`、`best_price_stackable` 等列；券后价 `bestPriceWithOffers.stackable: false`（`stackable` 单券不可叠加）。
> - **类目深翻页与精确标题**：类目支持 `pages: 1..50` + `startPage`（搜索仍 1..10）；`exactTitle` / `--exact-title` 词边界过滤（如 `msata|ngff`）；输出 `bsrCoveragePct` / `ratedCoveragePct`。
> - **MCP facet 精简**：内联默认用 `facetSummary` 替代原始 `facets`（`facetsOmittedInline: true`），需要完整 facets 时传 `includeFacets: true`；`outPath` 完整导出保留完整 facets。
> - **图片下载器（第 17 个 MCP 工具）**：`noon images` / `noon_download_images` 遵循系统/本机代理下载 Noon CDN 图片并断点续跑，支持 `--embed-xlsx` 生成缩略图 Excel；仅允许 HTTPS nooncdn.com / noon.com，遇 WAF 403/429 立即停止 0 重试；不需要启动 Chrome。
> - **真实数据 caveat**：长尾列表可能缺品牌/评分（用 pdp_batch 补全）、卖家 specs 有脏值及 1000/1024 换算、`Generic` 可能掩盖小品牌、BSR 仅头部可见且受 `sweepSorts` / `rank_on_page` 影响。
> - **Skill 文件夹提示**：skill 目录（如 `~/.workbuddy/skills/noon-research/`）只包含 `SKILL.md`，不包含 `bin/noon.mjs`；不要到 skill 文件夹里寻找或执行 `node <skill-dir>/bin/noon.mjs`，请使用全局 `noon` 或 19 个已挂载 MCP 工具（v1.4.0 为 17 个，v1.5.0 新增 `noon_reviews_batch` 与 `noon_fx`）。
>
> **v1.3.0 能力与语义修正（继续保留）**
> - **`stock` 重要 caveat**：API `stock` 是区域/offer 级库存配额（regional/offer-level quota，通常 1–3，capped at 10，分钟级 fluctuate minute-to-minute，NOT total seller warehouse stock），**不是**卖家仓库总库存；前端 `"Only X left"` 来自 `low_stock_nudge_value`，两者不要混用。
> - **`best_price` 语义修正**：`best_price` 是 **Best Price with offers**（conditional coupon/offer price，条件性优惠券/支付优惠价，如 `FIRST15`），**不是历史最低价**；搜索/类目命中通常为 `null`，条件性券后价见 PDP/轮播的 `discountTags` / `bestPriceWithOffers` / `paymentOffers`（v3 API）或 `[data-qa="pdp-best-price-v2"]`（`--ssr`）。历史最低价窗口看 `lowest_price_window`（来自 `nudges[code="price"]`）与 `--price-drop`。列表 `price` 与 PDP `listPrice` 划线价（strikethrough）口径可能不同，比较优先用 `effective_price` / `salePrice`。
> - **MCP 自动重连**：专用 Chrome 重启/断开后 MCP 自动重连一次，持续断连返回 `CHROME_NOT_READY`（非 `UNKNOWN_ERROR`）；WAF 403/429/CAPTCHA 始终立即停止且 0 重试。
> - **PDP 与目录字段**：PDP `discountTags` / `allCouponCodes` / `bestPriceWithOffers` / `paymentOffers` / `cobrandCashback`；目录 `low_stock_nudge_value` / `lowest_price_window` / `nudges_structured`；批量 PDP 新增 `best_price_with_offers` / `best_price_save` / `best_price_coupon_code` / `best_price_conditional` / `all_coupon_codes` 列。
> - **多报价与本地排序**：`--keep-offers`（MCP `keepOffers`）保留同 SKU 多卖家报价并输出 `offer_count_in_listing` / `seen_offer_codes` / `multiOfferSkuCount` / `hitsPerPageObserved`；`--rank-by` / `--top`（MCP `rankBy` / `top`）本地排序取 Top N。
> - **快照可比性与同日替换**：`snapshot diff` 输出 `comparable` / `comparabilityWarnings`；`snapshot save --replace-today`（MCP `replaceSameDay`）替换同日 run 并返回 `replacedRunIds`。
> - **历史 30 天不回填 caveat**：Noon 历史窗口只是服务端当前状态标签/筛选器，本地 SQLite 快照无法回填过去 30 天历史（historical 30-day no-backfill），需从首次采集起持续累积。
> - 兼容保留 v1.2 能力：官方品牌字典/`brand_source`、共享评论池去重评分、`coveragePct` / `--sweep-sorts`、快速 v3 PDP API 与可断点续跑 `noon pdp --batch`（4 表 XLSX），v1.5.0 MCP 共 19 个工具。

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
