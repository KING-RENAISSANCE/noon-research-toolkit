# Noon UAE 电商数据接口与调研可行性摸底全景报告

- **报告日期**：2026-12-24（实测快照时间：`2026-12-24T04:10–04:14 UTC` / 阿联酋时间 `08:10–08:14 GST`）
- **目标站点**：Noon UAE 英文站（`https://www.noon.com/uae-en/`，粗粒度配送上下文：`Dubai, UAE`）
- **目标类目**：`Electronics & Mobiles > Computers & Accessories > Computer Accessories > Data Storage`
- **工作区与样本**：
  - 样本导出：`exports/data-storage-sample.csv`（UTF-8 BOM，123 条）与 `exports/data-storage-sample.xlsx`（`Products` / `Field_Schema` 1,527 字段 / `API_Usability_Matrix`）
  - 脱敏原始样本：`samples/sanitized/`（全部 4 类页面 Layer 1 + Layer 2 响应）
  - 实测汇总：`samples/audit-summary.json`、`samples/http-probe-results.json`、`samples/schema-inventory.json`

---

## 1. 核心结论（Executive Summary）

1. **有没有可用的数据接口？—— 有，且数据结构极富调研价值，但受 Akamai WAF 保护，必须走「浏览器上下文同源 `fetch`」而非裸 HTTP 直调。**
   - **官方 API**：Noon 无面向外部选品/市场调研的公开 Open API（Noon Partner API 仅服务已入驻商家管理自家店铺）。
   - **前端微服务 JSON 接口（重大发现）**：Noon 现网已将前端微服务网关升级至 **`/_vs/...`**（不再是旧资料里的 `/_svc/catalog/api/v3/u/...`）。其中核心类目与搜索接口 **`GET /_vs/nc/mp-customer-catalog-api/api/v3/u/...`** 一次返回 ~60 条完整商品 JSON、细分小类目 BSR 排名、实时剩余库存 `stock`、卖家名与卖家评分、广告位标记 `is_ad`、30天/7天最低价提示及全部筛选器（含新品时间窗口与历史低价时间窗口）。
   - **三层可用性实证**：
     - **Layer 3（脱离浏览器经 `http://127.0.0.1:17897` 独立 HTTP，零 Cookie）**：**20/20 个接口全部被 `AkamaiGHost` 拦截返回 HTTP `403 Access Denied`**（耗时 25–42ms，HTML 错误页）。结论明确：**普通独立 HTTP 脚本直调不可行**。
     - **Layer 2（已登录 Chrome 上下文内同源 `fetch`，限频 ≥2s）**：**5/5 核心业务接口全部 `200 OK` 返回完整 JSON（0 次拦截）**——类目第 1/2 页、关键词搜索、PDP 关联推荐、评论摘要接口均无需 DOM 解析即可直接按参数拉取 JSON。
     - **Layer 1（页面加载被动监听 + SSR LD+JSON）**：完整捕获 17 个同源接口 + 商品详情 JSON-LD（含历史评论精确 ISO 时间戳、规格属性、报价有效期）。
2. **本次 123 条 `data-storage` 样本关键数据质量与实战踩坑提示（非常重要）**：
   - **Supermall/Rocket 筛选子集 vs 全量类目**：本次 Layer 1 轻交互点击了「Direct from brand（Supermall 60分钟达）」，触发的列表 XHR 带有 `f[fulfillment][]=rocket` 参数，因此该子集 `nbHits = 154, nbPages = 4`；而页面原始分页链接显示**全量 `data-storage` 类目超过 50 页（约 2,500–3,000+ SKU）**。二期采集时只需去掉 `f[fulfillment][]=rocket`（或分别按 `rocket` / `express` / `global` 过滤）即可拉取全类目。
   - **广告位重复导致 SKU 去重必做**：前 2 页共返回 **123 条**记录（第 1 页 62 条、第 2 页 61 条），其中包含 **24 条广告位（`is_ad: true`，占比 19.5%）**，去重后实际唯一 SKU 为 **104 个**（19 个广告品在自然坑位或跨页重复出现）。做市场份额/价格带统计前必须按 `is_ad` 分离或按 `sku` 去重。
   - **`facets[].data[].count` 当前全为 `0`**：Noon 现网列表接口的筛选器只返回枚举值与过滤 `code`（如品牌、卖家 ID `p_9404`、新品时间窗），不返回各枚举项的计数（`count: 0`）；精确盘子统计需看顶层 `nbHits` 或聚合翻页后的 `hits[]`。
   - **`stock` 是区域/offer 级配额（非总库存）**：本批 `rocket` 子集中 119/123 条 `stock <= 5`；后续复核确认该配额上限（通常 1–3、封顶 <= 10、分钟级波动）跨渠道普遍适用，并非仅限 Rocket 微仓，且表示区域/offer 级库存配额而非卖家仓库总库存，也不等同于前端 `low_stock_nudge_value`（前端 “Only X left” 提示取自 `low_stock_nudge_value`）。后续做库存差值估销需结合多渠道快照验证，切勿将 `stock` 当作全国/全仓库存。

---

## 2. 四类页面真实接口目录与三层可用性矩阵

### 2.1 核心业务接口清单（已验证可复用于二期调研）

| 业务场景 | 真实接口 URL 模板 | 方法 | L1 被动 | L2 浏览器 `fetch` | L3 独立代理 HTTP | 分页/规模实测 | 核心调研价值 |
|---|---|---|---|---|---|---|---|
| **类目列表（核心主力）** | `https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/<category_path>/?ps=true&sort[by]=popularity&sort[dir]=desc&page=<N>` | `GET` | 200 JSON | **200 JSON**（p1=62条, p2=61条） | 403 (`AkamaiGHost`) | `rocket` 子集 `nbHits=154, nbPages=4`；全类目页面见 `page=50` | **含金量最高**：单接口囊括价格、优惠价、BSR 排名、库存、卖家与卖家评分、广告标记、履约、时间窗口筛选器 |
| **站内关键词搜索** | `https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search/?ps=true&q=<keyword>&sort[by]=popularity&sort[dir]=desc&page=<N>` | `GET` | 200 JSON | **200 JSON**（58条） | 403 (`AkamaiGHost`) | `q=ssd` (`rocket`) `nbHits=997, nbPages=7` | 与类目接口同构，额外含 `magicSearchPills` 与 `conversationalFilters`（对话式需求标签） |
| **搜索下拉联想词** | `https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/suggestions?q=<keyword>` | `GET` | 200 JSON | 未单测（同源可用） | 403 (`AkamaiGHost`) | 关键词联想列表 | 关键词拓展、长尾需求词与热搜词挖掘 |
| **全站类目导航树** | `https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/desktop-navigation/` | `GET` | 200 JSON | 未单测（同源可用） | 403 (`AkamaiGHost`) | 全站类目树 | 一键拉取阿联酋站全量类目路径与层级结构 |
| **PDP 关联/竞品推荐** | `https://www.noon.com/_vs/mp/mp-customer-discovery-api/api/pdp/carousels` | `POST` | 200 JSON | **200 JSON**（75条） | 403 (`AkamaiGHost`) | 含 `same_brand` / `other_brands` / `sponsored` / `vertical_sponsored` | 竞品关联图谱、同类广告投放对手、且带 `deal_expires` 闪购截止时间 |
| **买家评价与晒图（VOC）** | `https://www.noon.com/_vs/mp/mp-trust-api/product-reviews/sku/images-list` | `POST` | 200 JSON（47.6KB） | 同源可用（`POST` JSON body） | 403 (`AkamaiGHost`) | Body 支持 `sku`, `ratings`, `verifiedPurchase`, `sortFilter`, `grouped` | 返回阿/英原文 + **服务端自带英译**（`commentTranslation`）、购买变体、精确日期 `updatedAt`、有用数、已验证购买 |
| **AI 评论摘要** | `https://www.noon.com/_vs/mp/mp-trust-api/product-reviews/ai-summary/get` | `POST` | 200 JSON | **200 JSON** | 403 (`AkamaiGHost`) | `showSummary`, `reviewsSummary` | 大评商品可直拿 Noon 官方 AI 提炼的优缺点总结 |
| **PDP 核心详情与历史评论** | 页面 SSR HTML 内嵌 `<script type="application/ld+json">` + TanStack `_serverFn` | 页面加载 | 200（6 组 LD+JSON） | 需页面加载/SSR | 403 (`AkamaiGHost`) | 含 `Product`、`Offer`、`Review`、`BreadcrumbList` | 含 `additionalProperty` 规格、`validFrom`/`priceValidUntil`、及最早追溯至 **2022 年**的 `review[].datePublished` |

> **Layer 3 汇总结论（20/20 去重端点）**：`standalone_http_ok = 0`、`browser_fetch_only = 7`、`passive_capture_only = 13`、`blocked = 0`（全部接口在浏览器会话内均正常 200 返回，脱离浏览器后 100% 触发 `AkamaiGHost` HTTP 403）。

### 2.2 已验证的高价值查询参数速查（Catalog & Search API）

- **分页**：`page=1`, `page=2`, ...
- **排序**：`sort[by]=popularity&sort[dir]=desc`（可进一步探测 `price` / `rating` 等排序键）
- **履约过滤**：`f[fulfillment][]=rocket`（Supermall 60分钟达）｜ `express`（FBN 1–2日达）｜ `global`（跨境直邮）；不传则返回全渠道
- **新品时间窗过滤（重大发现）**：`f[new_arrivals][]=7_days` ｜ `30_days` ｜ `60_days`
- **历史最低价时间窗过滤（重大发现）**：`f[min_offer_price][]=7_days` ｜ `30_days` ｜ `365_days`
- **按竞争对手店铺反查全店商品**：`f[partner][]=p_9404`（`noon`）、`p_20862`（`Electronics Collection`）、`p_16613`（`S3 TECHNOLOGY LLC`）等（卖家编码可从 `facets[code="partner"]` 直接获取）
- **按细分属性过滤**：`f[brand][]=sandisk`、`f[deal_tag][]=mega-deal`、`f[usb_generation][]`、`f[usb_storage_capacity][]`、`f[hdd_storage_capacity][]`、`f[connection_type][]`
- **必需非敏感应用头**（浏览器同源 `fetch` 自动携带）：`x-locale: en-ae`、`x-platform: web`、`x-content: desktop`、`x-cms: v2`、`x-mp-country: ae`、`x-ecom-zonecode: AE_DXB-S14`、`x-rocket-enabled: true`、`Accept: application/json`。

---

## 3. 八大电商调研维度字段实测盘点（含 123 条实测覆盖率）

| 调研维度 | 实测可用度 | 核心真实字段路径（来自实测样本） | 123 条样本覆盖率与实测示例 |
|---|---|---|---|
| **1. 商品标识与变体归组** | **极高** | `hits[].sku`、`catalog_sku`、`sku_config`（父子变体组）、`offer_code`（具体报价 ID）、`brand`、`brand_code`、`name`、`pdp_url`、`image_urls[]`、`video_config`、`wishlist_data.cat_id`（叶子类目 ID） | `sku`/`offer_code`/`name`/`pdp_url`/`image_urls` **100%**；`brand` **91.1%**（112/123）；`video_config` 9 条；唯一 SKU 104 个 |
| **2. 定价与促销体系** | **极高** | `hits[].price`（划线价）、`sale_price`（现价）、`best_price.tag_v2.best_price`（**Best Price with offers** 条件性券后最优价，非历史最低价）、`deal_tag.text`（如 `Mega Deal`）、`discount_tag_code` / `discount_tag_title` / `discount_tag_terms` | 现价区间 **AED 19.58–2,760**（中位数 AED 152）；`best_price` **97.6%**（120/123，条件性券后优惠估算，非历史最低价；历史最低价窗口应看 `nudges[code="price"]`）；`deal_tag` 16 条；满减券字段 3 条 |
| **3. 履约与 BuyBox 卖家竞争** | **高** | `hits[].store_name`（BuyBox 卖家名）、`partner_ratings_sellerlab.{positive_seller_rating, partner_rating, num_of_rating}`、`flags[]`（`rocket`/`express`/`nano`/`vat_refund_eligible`）、`estimated_delivery_date`、`facets[code="partner"]`（卖家 ID 映射） | `store_name` **100%**（前三大卖家：`noon` 33条、`Electronics Collection` 24条、`S3 TECHNOLOGY LLC` 16条）；**卖家评分 91.9%**（113/123，含历史总评分数如 `19,301`！）；PDP 可见 `"2 offers from other sellers"` / `"5 offers from other sellers"` |
| **4. 销量代理、热度与广告位** | **极高（核心惊喜）** | `hits[].best_seller_rank`（如 `#16`）、`nudges[]`（`cbs` 细分小类目排名 / `selling_fast` / `stock_left` / `price` 30天最低价）、`is_bestseller`、`product_rating.{value, count, best_rating}`、`stock`、`low_stock_nudge_value`、`is_ad`、`ad_tag_config` | **细分 BSR 排名 69.1%**（85/123，如 `#1 in Memory Card`、`#1 in USB Flash Drives`、`#16 in Internal Solid State Drives`）；**商品评分 95.1%**（117/123）；**库存 `stock` 100% 填充（区域/offer 级配额，非卖家仓库总库存；前端 “Only X left” 看 `low_stock_nudge_value`）**；`best_price` 为条件性券后最优价（Best Price with offers，非历史最低价）；精准标记 **24 条广告位（`is_ad: true`）** 与 9 条 Best Seller |
| **5. 类目筛选器与盘子规模** | **中高（有坑已踩明）** | `nbHits`、`nbPages`、`breadcrumbs[]`、`facets[]`（18 组筛选器：品牌 26 个、卖家 30 个、价格区间 `19–3459 AED`、容量、接口 `connection_type`、USB 代际、颜色、成色） | `nbHits`/`nbPages` 精确可用；注意 `facets[].data[].count` 现网均为 `0`，需靠翻页 `hits[]` 或单条件请求 `nbHits` 统计份额 |
| **6. 商品详情与规格参数** | **中** | 列表页 `hits[].plp_specifications`（本次为空 `{}`）；PDP `ssr.ldJson[Product].additionalProperty[]`（如 `Storage Capacity: 4 TB`）、`description`、`model`、`manufacturer`、`color`；PDP 推荐流 `pdp/carousels` | 列表标题已高度结构化（含容量/接口/读写速度/型号）；完整全量参数表需解析 PDP 页面 DOM 或 `_serverFn` 载荷 |
| **7. 买家评价与 VOC** | **极高** | `POST /_vs/mp/mp-trust-api/product-reviews/sku/images-list`：`images[].{sku, rating, title, comment, language, titleTranslation, commentTranslation, updatedAt, helpfulCount, isVerifiedPurchase, productGroupVariant[]}` + `ai-summary/get` + LD+JSON `review[]` | **实测自带阿语→英语翻译**（如 `commentTranslation` 指出三星 SSD 假货辨别痛点与推荐官方 `noon` 自营！）、精确关联到变体（`Storage Capacity: 500 GB`）及是否已验证购买 |
| **8. 时间维度与生命周期信号** | **高（专章详述）** | 见下方第 4 章全量拆解 | 自动扫出 **16 类时间字段** + **2 组时间窗口筛选器**（新品 7/30/60 天 + 低价 7/30/365 天） |

---

## 4. 时间维度可获取性专章（专项回答）

本次全量扫描 1,527 个字段路径并结合 Facets 实测，彻底摸清了 Noon 在**时间维度**上「能直接拿到什么」和「必须靠定期快照沉淀什么」：

### 4.1 接口原生可直接获取的时间信号（实测已验证）

| 时间维度类别 | 获取途径 / 字段路径 | 实测真实示例 | 市场调研用途 |
|---|---|---|---|
| **新品上架时间窗口（类目级）** | `facets[code="new_arrivals"]` 参数 `f[new_arrivals][]=7_days` / `30_days` / `60_days` | `Last 7 Days` / `Last 30 Days` / `Last 60 Days` | **直接筛出近 7/30/60 天上架新品**，叠加 `best_seller_rank` 与评论数秒找「新品黑马」 |
| **历史最低价时间窗口（SKU级+类目级）** | `f[min_offer_price][]=7_days` / `30_days` / `365_days` 及 `hits[].nudges[code="price"]` | `"Lowest price in 30 days"` / `"Lowest price in 7 days"` / `"Lowest price in a year"` | 无需历史库即可即时判断当前是否处于近 7 天 / 30 天 / 1 年价格低谷 |
| **商品评论精确时间（推算最晚上架时间 + 近期活跃度）** | ① PDP `ssr.ldJson[Product].review[].datePublished`<br>② 评论接口 `images[].updatedAt` | ① `2022-04-19T12:58:50Z`、`2023-03-05T19:09:57Z`、`2025-08-29T14:42:55Z`<br>② `2025-05-22` | ① **最早评论日期 = 商品最晚上架时间强代理**（实测三星 870 EVO 可追溯至 2022-04）<br>② 按时间统计近 30/90 天评论密度衡量近期活跃度 |
| **闪购/促销精确截止时间** | `pdp/carousels` -> `vertical_sponsored.hits[].deal_expires`；PDP LD+JSON `offers.validFrom` / `priceValidUntil` | `2026-12-24T06:00Z`、`2026-12-24T23:59:59.999Z` | 监控竞品促销节奏与闪购窗口期 |
| **履约与配送时效 ETA** | `hits[].estimated_delivery_date`（100% 覆盖）、LD+JSON `shippingDetails.deliveryTime` | `GET IN <b>1 HR 30 MINS</b>`、`Get it <b>Tomorrow</b>`、`Get it by <b>27 Dec</b>` | 量化履约竞争力（60分钟达 vs 次日达 vs 跨境多日达） |
| **素材上传/更新时间戳（弱代理）** | `hits[].image_key` 路径中的 Unix 秒级戳；`video_config.url` 路径日期 | `1772090563`、`.../20250516/...` | 辅助判断主图/视频最近一次焕新优化时间 |
| **服务端与采集快照时间** | HTTP 响应头 `date` + 导出表统一 `captured_at_utc` | `Thu, 24 Dec 2026 04:10:11 GMT` / `2026-12-24T04:12:18.132Z` | 为二期每日/每周时序入库提供统一基准时间戳 |

### 4.2 原生接口 **不直接返回**、需二期定时快照沉淀的时序指标
- **精确商品首次创建日期 `created_at`**：列表与详情 JSON 均未直接暴露精准建档日（需结合 `f[new_arrivals]` 窗口 + 最早评论日期 + 首次收录快照交叉锁定）。
- **历史价格走势曲线、BSR 排名波动、日销估算与 90 天跟卖变化**：Noon 前台只给当前截面快照，必须通过二期每日/每周定时增量抓取 `sku + sale_price + best_seller_rank + rating_count + stock + store_name + offers_count` 自行落库计算差值与曲线。

---

## 5. 「NOON数据卖家助手」截图指标 vs Noon 原生接口可获取性对照表

针对你发来的第三方 Chrome 插件截图，结合本次真实抓包证据逐项拆解（**本报告 100% 来自 Noon 原生接口，未采集也未逆向任何第三方插件接口**）：

| 插件截图展示指标 | Noon 原生接口能否直接获取？ | 对应原生来源 / 自建实现方案 |
|---|---|---|
| **商品 ID / 品牌 / 类目** | **✅ 直接获取（100%）** | 列表 API：`sku`、`brand`、`breadcrumbs`、`wishlist_data.cat_id` |
| **发货模式（FBN / Express / Supermall）** | **✅ 直接获取（100%）** | 列表 API：`flags`（`rocket`/`express`）+ `f[fulfillment][]` 筛选器 |
| **配送天数** | **✅ 直接获取（100%）** | 列表 API：`estimated_delivery_date`（解析 `1 HR 30 MINS` / `Tomorrow` / `27 Dec` 换算天数） |
| **当前店铺名 & 店铺评分（好评率）** | **✅ 直接获取（92%–100%）** | 列表 API 直接给 `store_name` + `partner_ratings_sellerlab.{positive_seller_rating, partner_rating, num_of_rating}`，连详情页都不用进！ |
| **类目小榜排名（BSR）** | **✅ 直接获取（69%）** | 列表 API 直接给 `best_seller_rank` 与 `nudges[code="cbs"]`（如 `#1 in Memory Card`） |
| **当前跟卖卖家数** | **✅ 详情页可获取** | 实测 PDP 页面明确渲染 `"2 offers from other sellers"` / `"5 offers from other sellers"`（进入详情页提取报价抽屉即可） |
| **预估上架时间** | **🟡 近似可自算** | Noon 无原生 `created_at`；用 **新品筛选 `f[new_arrivals][]=7/30/60_days` + 评论最早日期 `datePublished` + 自有库首次收录日** 三者交叉估算即可做到同等效果 |
| **预估月销量 / 预估销售额** | **❌ 无原生明文（需建模估算）** | Noon 前台不暴露真实月销；插件自身也是基于 **BSR 排名 + 评论增量速度 + `selling_fast` 提示 + 跨天库存差值** 做回归估算。二期建每日快照库后可自建同类热度/销量指数 |
| **当天浏览 / 下单数、月浏览人数** | **❌ 本次样本未见原生数值** | 123 条列表与 2 个详情样本中未见浏览量/当日下单数原始字段，属第三方估算模型或特定品类偶发 nudge |
| **90 天总跟卖商家数** | **❌ 无原生历史（需二期快照累计）** | 典型时序统计：二期每天定时抓同一 SKU 的报价卖家列表，在本地库做 90 天窗口去重计数即可完全自建 |

---

## 6. 样本数据快速画像（`data-storage` Supermall 前 2 页 123 条）

- **样本规模**：123 行记录（含 24 条广告位、99 条自然位；去重后 104 个唯一 SKU），已全部落盘至 `exports/data-storage-sample.csv`（UTF-8 BOM）与 `exports/data-storage-sample.xlsx`（3 个 Sheet）。
- **品牌头部集中度（前 2 页按曝光条数）**：SanDisk（37 条，30.1%）断层第一，其次 Faster（14）、Samsung（12）、WD（10）、Lexar（10）、M.A&F's（7）、Tangem（6）、Seagate（4）。
- **卖家格局（BuyBox）**：Noon 官方自营（`noon`，33 条，26.8%）居首，其次 `Electronics Collection`（24）、`S3 TECHNOLOGY LLC`（16，19,301 条店铺评价的老牌大卖）、`Faster`（14）。
- **价格带**：AED 19.58 – AED 2,760，中位数 **AED 152**；97.6% 带有 `best_price` 条件性券后优惠标签（Best Price with offers，非历史最低价），16 款带 `Mega Deal` 等大促标签。

---

## 7. 二期自动化调研采集架构建议（Phase 2 Blueprint）

基于本次实测结果（**Layer 2 浏览器同源 `fetch` 100% 畅通，Layer 3 独立 HTTP 100% 被 Akamai 403**），二期最佳性价比且 100% 合规的落地架构如下：

1. **采用「专用隔离 Chrome 配置 + CDP 混合同源 `fetch` 采集器」（彻底免反复点弹窗 + 免 DOM 脆弱解析）**
   - 用独立配置目录启动专属采集浏览器：`chrome.exe --user-data-dir="e:\noon\.chrome-profile" --remote-debugging-port=9222`（仅需在专用窗口登录一次 Noon 并设好 Dubai 配送区，日常主浏览器完全不受影响，此后无人值守运行不再弹出授权框）。
   - 采集器通过 CDP 保持 1 个常驻 `www.noon.com` 标签页，直接调用同源 `fetch` 分页拉取 `/_vs/nc/mp-customer-catalog-api/api/v3/u/...` 全类目 JSON（**单次请求 50+ SKU，比 DOM 翻页快 10 倍且零选择器维护成本**），限频 ≥ 2–3 秒/页，遇任何 403/429/验证码立即暂停告警。
2. **两级采集策略（宽表低成本全扫 + 精选 SKU 深挖）**
   - **每日轻量全扫（列表 API，极低请求量）**：对目标类目（去掉 `f[fulfillment][]=rocket` 拉全量，外加分别拉 1 次 `f[new_arrivals][]=30_days` 与 `f[min_offer_price][]=30_days`）写入本地 **SQLite / Parquet 日快照表**（主键 `snapshot_date + sku + offer_code`，区分 `is_ad`）。仅需几十次请求即可跟踪整个类目数千 SKU 的价格曲线、BSR 排名走势、评分数日增量、新品入榜、低库存变动与 BuyBox 卖家切换。
   - **重点 SKU 周度深挖（详情 + 评论 API）**：仅对进入 BSR 前 50 / 新品起量 / 重点竞品 SKU，调用评论接口 `POST /_vs/mp/mp-trust-api/product-reviews/sku/images-list`（自带阿语→英语翻译！）与 PDP 详情提取完整规格、多卖家报价数和差评痛点做 VOC 分析。
3. **合规与脱敏护栏常驻**：延续本工程的 `sanitize.mjs` 内存级脱敏（含 `x-lat`/`x-lng`/`x-visitor-id` 等头屏蔽）与 `127.0.0.1:17897` 代理规范，绝不绕过任何 WAF 或验证码。
