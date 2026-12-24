# Noon UAE 电商数据接口与调研可行性摸底设计文档

- **设计日期**：2026-12-24
- **工作目录**：`e:\noon`
- **目标站点与入口**：`https://www.noon.com/uae-en/electronics-and-mobiles/computers-and-accessories/computer-accessories/data-storage/`
- **分工定位**：
  - **主架构与评审（Gemini）**：负责本设计文档、实施计划、安全/合规边界审查、阶段验收，以及最终调研指标与二期采集架构建议。
  - **工程实施与数据处理（`dsh` / `deepseek-flash`）**：负责工程脚手架、CDP 探针脚本、脱敏与递归 Schema 扫描、单测、实测执行与 CSV/Excel 样本导出等重体力工作。

---

## 1. 背景与核心目标（Why & What）

我们希望评估中东电商平台 **Noon（阿联酋英文站 `uae-en`）** 到底能稳定获取哪些高质量市场调研数据，并明确回答「**优先用数据接口，其次才考虑爬虫**」的技术可行性边界，为后续选品、竞品监控与品类研究打基础。

### 已知一手事实（摸底前提）
1. **官方接口现状**：Noon **没有面向外部市场调研的公开 Open API**；官方 Noon Partner API（Seller Lab）仅向已入驻商家开放，且只能访问自家店铺的刊登、库存、订单与财务报表。
2. **WAF 拦截实测**：首轮经本机合规代理 `http://127.0.0.1:17897` 对 `robots.txt`、`data-storage` 类目页及 `/_svc/catalog/api/v3/u/...` 做裸 `curl` 轻量探测，代理隧道建立成功，但 Noon 侧 **15 秒零字节超时**（典型 Akamai/WAF 对非浏览器 TLS 指纹或出口的静默丢包）。
3. **本机运行环境**：`e:\noon` 当前为空目录；已安装 **Node.js v24.15.0**（原生内置 `WebSocket` 与 `fetch`）、**Python 3.10.11** 及 **Chrome 159.0.8154.110**（原生支持地址栏 `chrome://inspect/#remote-debugging` 免重启开启本地 CDP 调试，且连入时由 Chrome 弹出原生授权框）。

### 一期摸底目标（Goals）
1. **四类页面全链路接口与内嵌数据发现**：覆盖类目列表（含翻页/筛选 Facets/排序）、1~2 个代表性商品详情页（含规格参数、履约方式与多卖家跟卖报价）、商品买家评论、站内关键词搜索。
2. **三层接口可用性实证矩阵**：通过统一实验给出每个接口在「被动监听」「已登录浏览器内同源 `fetch` 直调」「脱离浏览器常规代理 HTTP 直调」三层的真实可用性、分页上限与风控边界。
3. **八大电商调研维度字段盘点**：不只是堆砌 JSON 键名，而是把真实返回的字段逐一映射到选品与市场研究最关心的八大维度（尤其是 Noon 隐性销量代理信号、**时间维度与生命周期/活跃度信号**、跟卖结构、广告位区分与 Facets 类目盘子计数）。
4. **可立即核验的一期交付包**：产出全景调研报告（Markdown）、四类脱敏原始 JSON 样本、`data-storage` 前 2 页（约 50~100 条）CSV + Excel 样本表，以及可复用的 CDP 探针工程。

### 非目标（Non-Goals）
- 一期不做全类目/多类目大规模生产级采集、定时调度入库或可视化 BI 看板。
- 一期不扩展阿语站（`uae-ar`）、沙特站（`saudi-en`）或埃及站（`egypt-en`）（二期按需扩展）。
- 一期不接入 Noon Seller Partner API。

### 不可逾越的合规与安全红线（Anti-Goals）
1. **零直连 / 零大陆 IP 出站**：任何公网请求（含 `npm` 安装依赖与 Layer 3 代理 HTTP 实测）必须严格经 `http://127.0.0.1:17897` 出站；仅本机回环地址 `127.0.0.1` / `localhost`（CDP WebSocket）允许本地直连。
2. **零验证码 / 零反爬绕过**：严禁破解、计算、等待或绕过任何 CAPTCHA、JS 质询、TLS 指纹伪造或访问控制；任一接口遇到 403/429/验证码/质询/超时，**立即停止对该接口的进一步探测**（不重试、不绕过），如实记录 HTTP 状态码与响应头。
3. **零凭证与零隐私落盘**：严禁读取或解密 Chrome 本地 `Cookies` / `Login Data` 数据库；**内存级先脱敏再写盘**（绝不先落原始文件再清理），严禁在仓库、日志、样本或报告中写入 Cookie、Token、邮箱、手机号、精确收货地址、经纬度或个人账号 ID。
4. **零破坏性浏览器操作**：严禁关闭、刷新或跳转用户现有 Chrome 标签页；严禁修改用户购物车、收藏、收货地址或账号设置；所有主动 `fetch` 验证严格限频（间隔 ≥ 2 秒，总计约 6~10 次请求）。

---

## 2. 技术路线对比与选型（Approaches）

| 方案 | 核心实现 | 优势 | 权衡 / 缺点 | 结论 |
|---|---|---|---|---|
| **方案 A：Node.js v24 原生 CDP 探针 + 轻量表格导出** | 利用 Node v24 内置 `WebSocket` 直连 Chrome 159 `DevToolsActivePort`，通过原生 CDP 协议（`Target`/`Network`/`Page`/`Runtime`）抓包与同源 `fetch` 验证；仅装轻量 `.xlsx` 写入依赖（经 `17897` 代理） | 零 ~200MB Chromium 下载；精准控制 Chrome 159 动态 `DevToolsActivePort` 握手、60s 授权等待与 `Network` 缓冲区大小；直接复用用户现有登录态；产物 CSV/JSON 与后续 Python 分析完全解耦 | 若二期重度用 Python `pandas` 做分析，需另建分析脚本读取导出的 CSV/JSON | **已选定** |
| **方案 B：Python 3.10 `.venv` + `playwright-core` + `openpyxl`** | 建 Python 虚拟环境，用 `playwright-core` 走 `connect_over_cdp` 连现有 Chrome | 全程 Python 栈统一 | 需新建 `.venv` 并装多层依赖；`playwright-core` 对接 Chrome 159 新版 `DevToolsActivePort` 浏览器级 WS 授权流程兼容性较脆、报错不直观 | 淘汰 |
| **方案 C：单独带 `--remote-debugging-port=9222` 启动新 Chrome 配置** | 隔离新配置启动独立 Chrome 并人工重新登录 Noon | 不动主 Chrome 任何调试开关 | 必须重新登录并配置地址，违背「直接复用已登录 Chrome」的核心便利 | 淘汰 |

---

## 3. Noon 页面架构陷阱与应对架构（核心设计）

基于 Noon（Next.js 架构）与 Chrome 159 CDP 的真实工程特性，本设计提前规避 5 个常见坑：

### 3.1 三通道同时采集（避免漏掉 SSR 首屏数据）
Noon 列表页第 1 页或详情页核心信息往往由 **SSR 直接嵌在 HTML 中**，首屏未必会触发 `/_svc/` XHR，只有翻到第 2 页、切换排序/筛选、滚动到评论区或点击「查看全部卖家报价」时才会发 XHR。因此 Layer 1 必须同时监控三类数据通道：
1. **Network XHR / Fetch / RSC 流**：捕获所有 `application/json`、`text/x-component`（Next.js App Router RSC）及 URL 匹配 `/_svc/|/_next/data/|/api/|review|offer|catalog|search` 的响应。
2. **页面内嵌数据提取**：在目标页面加载完毕后，通过 `Runtime.evaluate` 只读提取 `#__NEXT_DATA__`、`self.__next_f` Flight 数据块及 `<script type="application/ld+json">` 结构化数据。
3. **轻量自然交互触发**：在隔离工作 Tab 内执行真实翻页（跳至第 2 页）、点击一个筛选/排序（观察参数变化）、滚动到 PDP 评论区并展开多卖家报价（如存在），确保所有懒加载接口都被真实触发。

### 3.2 Chrome 159 CDP 连接与零干扰 Tab 策略
- **定位入口**：默认读取 `%LOCALAPPDATA%\Google\Chrome\User Data\DevToolsActivePort`（第 1 行端口，第 2 行 `/devtools/browser/<uuid>`），同时支持 CLI 参数 `--port` / `--ws` 覆盖。
- **回环代理隔离**：仅当目标主机严格校验为 `127.0.0.1` 或 `localhost` 时，确保本地 CDP WebSocket 走本地回环直连而不被 `HTTP_PROXY=127.0.0.1:17897` 劫持；**严禁对任何非回环域名做直连**。
- **授权等待与友好失败**：若 `DevToolsActivePort` 不存在，立即退出并打印开启 `chrome://inspect/#remote-debugging` 的 2 步指引；若存在则发起 WS 连接并在控制台明确提示用户点击 Chrome 原生「允许」弹窗，握手超时设为 **60 秒**。
- **独立工作 Tab 隔离**：绝不跳转或刷新用户现有标签页。通过 `Target.createTarget({ url: 'about:blank' })` 在同一浏览器上下文内新开 **1 个临时工作 Tab**（自动共享当前登录态与阿联酋配送上下文），用 `Target.attachToTarget({ targetId, flatten: true })` 挂载执行摸底，结束时仅关闭该临时工作 Tab。
- **CDP `Network` 抓包防丢失**：
  - 启用 `Network.enable({ maxTotalBufferSize: 52428800, maxResourceBufferSize: 10485760 })` 防止大体积 Catalog JSON 被缓冲区淘汰。
  - 在 `Network.requestWillBeSent` 记录方法、URL、请求体、非敏感请求头；在 `Network.responseReceived` 登记候选 `requestId` 与状态码/响应头；**严格等到 `Network.loadingFinished` 后再调 `Network.getResponseBody`**（正确处理 `base64Encoded`）。

### 3.3 内存级脱敏与 Schema 完整性保护
- **先脱敏、再落盘**：任何抓到的请求头、响应头与 JSON 数据必须在内存中经过 `sanitize.mjs` 处理后才允许写入磁盘，仓库中不落任何未脱敏原始文件。
- **保结构脱敏（占位符取代删除）**：
  - 敏感头键名匹配 `/cookie|set-cookie|authorization|token|csrf|xsrf|session|auth|signature|api[-_]?key/i` 一律替换为 `"[REDACTED]"`。
  - 个人/账户/收货地址上下文中的 PII 键（如 `email`, `phone`, `mobile`, `address`, `street`, `building`, `apartment`, `landmark`, `customer_name`, `first_name`, `last_name`, `user_id`, `member_id`, `latitude`, `longitude`, `lat`, `lng`, `postcode`, `zip`）值替换为 `"[REDACTED]"`，**保留键名**以确保递归字段字典 100% 完整。
  - 公开商品与卖家展示字段（如品牌、公开卖家名、店铺编码、FBN/Express 履约标识、粗粒度配送城市/酋长国如 `Dubai`）正常保留；同时记录粗粒度审计上下文元数据（是否已登录、站点 `uae-en`、粗粒度城市）。

### 3.4 三层接口可用性实证协议

| 验证层级 | 执行方式 | 验证内容与产出 | 遇阻策略 |
|---|---|---|---|
| **Layer 1：被动捕获** | 工作 Tab 正常加载四类页面 + 轻交互（翻页/滚评论/看跟卖/搜索） | 发现全部真实接口 URL 模板、HTTP 方法（`GET`/`POST`）、参数结构、非敏感请求头（如 `x-locale`, `x-platform`, `x-cms`, `x-content`, `x-mp`, `RSC`）与完整返回结构 | 若页面本身出现登录失效或验证码，停止该页面并提示用户确认，不绕过 |
| **Layer 2：浏览器内同源 `fetch` 直调** | 在已登录 Noon 工作 Tab 内通过 `Runtime.evaluate` 限频（≥ 2s 间隔）按捕获到的原方法与非敏感头调用 `fetch(..., { credentials: 'include' })` | 验证脱离 DOM 解析、直接按参数拉取 JSON 的能力：类目 `page=1` & `page=2`（并核查 `nbHits`/`nbPages`/`hitsPerPage` 翻页上限）、PDP 详情、评论分页、关键词搜索 | 单接口遇 403/429/验证码/非 JSON 响应立即停测该接口并记录，不重试不绕过 |
| **Layer 3：脱离浏览器独立代理 HTTP 实测** | Node 进程严格经 `http://127.0.0.1:17897` 对去重后的发现接口各发 **1 次**请求（复现原 HTTP 方法、脱敏请求体与非敏感应用头，**零 Cookie、零伪造**，15s 超时） | 明确判定每个接口属于：`可独立代理直调` / `仅限浏览器上下文 fetch 直调` / `仅限页面加载被动监听`；记录状态码、耗时与 CDN/WAF 响应头 | 超时/403/401 立即停止并原样归档结论 |

---

## 4. 八大电商调研维度重点盘点清单

最终报告 `reports/noon-api-audit-report.md` 与字段字典必须围绕以下 8 个业务维度逐项核查「**有 / 无 / 在哪个接口 / 字段路径 / 样本覆盖率**」：

1. **商品唯一标识与变体归组**：`sku`、`offer_code`、父子变体/型号分组字段（如 `sku_config` / `variants` / `groups`，用于合并同款不同容量）、`brand`、`brand_code`、类目路径与面包屑、主图/多图 URL。
2. **定价与促销体系**：原价（划线价）、现售价、折扣金额与折扣率、货币、Noon VIP / Supermall / Cashback / Coupon / 分期（Tabby/Tamara）/ COD 标记。
3. **履约模式与 BuyBox 跟卖竞争**：`Express`（FBN 仓发）vs `Market`（自发货）、BuyBox 胜出卖家名与编码、卖家评分、同款其他卖家报价数量与多报价明细（各卖家价格、履约方式、时效）、预计送达承诺。
4. **销量代理、热度与广告位识别（高价值重点）**：
   - 评分、评分数、文字评论数
   - 热度与社会认同提示（`nudges` / `flags` / `badges`，如 Best Seller、Top Rated、近期销量提示、加购人数提示、类目榜单名次等）
   - 库存深度/紧俏信号（`stock`、`max_qty`、低库存提示——决定未来能否做跨天库存差估算日销）
   - **广告位标记**（`is_sponsored` / `ad_*`——区分自然坑位与付费广告位）
5. **类目筛选器与盘子规模（Facets & Pagination）**：总商品数（`nbHits`）、单页条数、实际可翻页上限（`nbPages` 或截断阈值）、筛选器聚合计数（品牌分布、价格区间分布、属性分布、Express 占比）。
6. **商品详情与结构化参数**：核心卖点（highlights）、结构化规格表（容量、接口协议、传输速度、质保等键值）、描述正文。
7. **买家评价与 VOC**：单条评论文本（英/阿语）、星级、时间、是否已验证购买、对应购买变体、点赞数、星级柱状分布与评分细分维度。
8. **时间维度与生命周期 / 活跃度信号（专项重点排查）**：
   - **商品上架与更新时间戳**：重点排查列表/详情接口中是否暴露 `created_at`、`launch_date`、`first_live_date`、`release_date`、`published_at`、`updated_at` 等字段，并验证类目接口是否支持 `New Arrivals`（按新品上架时间排序）。
   - **评论时间分布与近期增速代理**：重点检查评论接口返回的精确评论时间戳（`created_at` / `review_date` / Unix epoch），以及是否支持按**最新时间排序**（`sort=newest` / `latest`）——若商品无直接上架时间，可用「最早评论时间」推断最晚上架时间，用「近 30/90 天评论密度」衡量当前真实活跃度。
   - **促销活动与配送时效时间**：排查闪购/促销/优惠券起止时间（`deal_end_time`、`promo_start/end`、`countdown`）以及履约预计送达时间/截单时间（`edd`、`delivery_date`、`cutoff_time`）。
   - **服务端时间与采集快照口径**：核查 HTTP 响应头（`Date`、`Last-Modified`、`ETag`）与 JSON 服务端时间戳；自动扫描全部响应中键名或值符合日期/时间戳模式的字段并单独成表；并在报告中明确区分「**接口原生可读的时间字段**」与「**需二期定期快照积累的时序趋势**（价格曲线、排名变化、库存差值、评论周增量）」。

---

## 5. 工程结构与交付产物规格（`e:\noon`）

```text
e:\noon\
├── .antigravityignore                                # 排除 node_modules/、临时日志与大产物
├── package.json                                      # Node ESM 配置与轻量 xlsx 依赖
├── README.md                                         # 开启 Chrome 159 调试与复跑指南
├── docs/superpowers/specs/
│   └── 2026-12-24-noon-api-audit-design.md           # 本设计文档
├── src/
│   ├── cdp-client.mjs                                # DevToolsActivePort 解析、60s 授权等待、隔离工作 Tab 管理
│   ├── sanitize.mjs                                  # 内存级 PII/凭证脱敏（保结构）与递归 JSON Schema/覆盖率扫描器
│   ├── audit-noon.mjs                                # 四类页面 Layer 1 三通道捕获 + Layer 2 同源 fetch 限频验证
│   ├── probe-http.mjs                                # Layer 3 严格走 127.0.0.1:17897 代理的独立 HTTP 对比验证
│   └── export-report.mjs                             # 样本归一化（CSV + 多 Sheet XLSX）与自动字段字典生成器
├── tests/
│   └── offline.test.mjs                              # 离线单元测试（脱敏、Schema 扫描、CSV/XLSX 导出、CDP 参数解析）
├── samples/
│   ├── sanitized/                                    # 四类页面脱敏 JSON 样本（category/detail/reviews/search/ssr）
│   ├── audit-summary.json                            # 机器可读接口目录、上下文元数据与 Layer 1/2 实测结果
│   └── http-probe-results.json                       # Layer 3 代理 HTTP 对比实测结果
├── exports/
│   ├── data-storage-sample.csv                       # UTF-8 BOM，data-storage 前 2 页（约 50~100 条）样本
│   └── data-storage-sample.xlsx                      # 多 Sheet：Products / Field_Schema / API_Usability_Matrix
└── reports/
    └── noon-api-audit-report.md                      # 最终中文全景调研报告（含二期采集路线建议）
```

### 样本导出权威口径与异常处理
- **主数据源选择**：`exports/data-storage-sample.csv` / `.xlsx` 默认以 **Layer 2 同源 `fetch` 拉取的第 1~2 页结构化 JSON** 为权威源；若 Layer 2 受阻则回退至 Layer 1 捕获的第 1~2 页响应，并在报告中说明两层之间是否存在排序/广告位差异。
- **部分遇阻优雅降级**：若某一页面/接口遇阻（403/429/验证码/超时），仅停止该接口，已成功采集的其他接口照常完成脱敏、导出与报告生成，并在报告顶部明确标注覆盖状态（完整 / 部分受阻）。
- **核心样本表列（动态扩展）**：固定包含 `captured_at_utc`, `page`, `rank_on_page`, `is_sponsored`, `sku`, `offer_code`, `brand`, `name`, `price`, `sale_price`, `discount_pct`, `currency`, `is_express`, `fulfillment_type`, `rating_value`, `rating_count`, `badges_or_nudges`, `stock_hint`, `seller_name`, `delivery_eta`, `listing_time_fields`, `product_url`, `image_url`，并自动附加实测发现的高价值字段与全部时间类字段。
- **专项时间字段清单**：`export-report.mjs` 的递归 Schema 扫描器额外内置时间字段探测器（匹配键名 `date|time|_at|created|updated|launch|release|publish|expiry|start|end|edd|eta|timestamp` 及 ISO-8601 / Unix 时间戳值），在 `Field_Schema` Sheet 中标记 `is_time_field`，并在报告中单独列出「时间维度可获取性专章」。

---

## 6. 两阶段执行流与人工协同节点

1. **Stage 1（离线开发与测试 — `dsh` 干活，Gemini 验收）**
   - `dsh` 创建 `.antigravityignore`、`package.json`、`src/*.mjs`、`tests/offline.test.mjs`、`README.md`。
   - 跑通 `node --test tests/offline.test.mjs`，验证脱敏零泄露、Schema 递归统计、CSV/XLSX 读写结构完整。
   - Gemini 复核关键代码 diff、安全边界（代理与零 PII 规则）与测试输出。
2. **人工检查点（仅需约 30 秒）**
   - 你在当前已登录的 Chrome 159 地址栏输入 `chrome://inspect/#remote-debugging`，打开远程调试开关。
   - 确认后我启动 Stage 2，Chrome 弹出原生「允许远程调试」提示时点一次「允许」。
3. **Stage 2（实测摸底、导出与报告 — `dsh` 执行脚本与数据处理，Gemini 复核与撰写深度调研结论）**
   - `dsh` 运行 `audit-noon.mjs`（Layer 1 + Layer 2）→ `probe-http.mjs`（Layer 3 代理对比）→ `export-report.mjs`（生成 CSV/XLSX 与完整字段字典初稿）。
   - Gemini 亲自检查脱敏合规性、实测数据质量与接口边界，补齐高价值调研指标建议与二期采集架构推荐，交付最终 `reports/noon-api-audit-report.md`。

---

## 7. 交由实现者（`dsh`）自主决定的细节

- `src/*.mjs` 内部辅助函数拆分与 CLI 参数解析细节。
- 轻量 `.xlsx` 写入方案选择（通过代理 `http://127.0.0.1:17897` 安装轻量 `xlsx`/`exceljs` 或纯 Node 生成标准 OOXML），以自动化回读校验 Sheet 名、表头与行数无误为准。
- 根据实测 Noon 真实 JSON 结构自适应映射抽取路径（不写死过时文档里的猜测字段名）。
