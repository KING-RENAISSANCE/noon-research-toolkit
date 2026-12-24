# Noon 多站电商调研工具包（CLI + MCP + Skill + SQLite）

Noon 阿联酋 / 沙特 / 埃及多站本地优先（Local-First）市场调研工具包。一套 `src/core/` 引擎同时驱动：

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

## 环境要求

- Node.js `>= 22.5.0`（推荐 Node 24 LTS；Node 22 下 `node:sqlite` 会向 `stderr` 打印 `ExperimentalWarning`，不影响 `stdout` JSON 输出）
- Google Chrome（自动探测 Windows / macOS / Linux 常见路径，也可用 `NOON_CHROME_PATH` 或 `--chrome-path` 指定）
- 依赖：`ws`、`exceljs`、`@modelcontextprotocol/sdk`、`zod`

## 安装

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

全局选项：`--site uae-en|uae-ar|saudi-en|saudi-ar|egypt-en`、`--cdp-port`、`--cdp-ws`、`--attach-default`、`--no-auto-launch`、`--db <sqlite>`、`--format json|csv|xlsx`、`--out <path>`、`--quiet`、`--help`、`--version`。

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

# 三站对比（自动切换站点上下文与币种 AED / SAR / EGP）
noon category data-storage --site saudi-en --fulfillment all --pages 1
noon category data-storage --site egypt-en --fulfillment all --pages 1

# 关键词搜索 / 联想词
noon search ssd --site uae-en
noon suggest ssd --site uae-en

# 商品详情与评论 VOC（含 AI 摘要）
noon pdp N70139107V --site uae-en
noon reviews N70139107V --site uae-en --verified --ratings 1,2,3 --with-ai-summary

# 类目格局与新品黑马
noon market-summary data-storage --site uae-en --pages 2
noon new-winners data-storage --site saudi-en --window 30_days --min-rating 4 --limit 25
```

筛选参数：`--fulfillment all|rocket|express|global`、`--sort popularity|price_asc|price_desc`、`--new-arrivals 7_days|30_days|60_days`、`--price-drop 7_days|30_days|365_days`、`--brand <brand>`、`--partner <seller>`。

## SQLite 时序快照

默认数据库：`<NOON_HOME>/snapshots.sqlite`（`--db` 可覆盖）。4 张表：`snapshot_runs`、`product_snapshots`、`sku_first_seen`、`sku_seller_sightings`。

```powershell
noon snapshot save data-storage --site uae-en --pages 2
noon snapshot list --site uae-en --target data-storage
noon snapshot diff --site uae-en --target data-storage
noon snapshot history N70139107V --site uae-en --days 90
```

`snapshot diff` 输出新上榜/掉榜 SKU、价格变动、BSR 涨跌、评分数增量与日均评速、库存变化、BuyBox 卖家切换及 90 天跟卖卖家去重数。

## MCP Server 接入

`noon-mcp` 是薄层 stdio MCP Server，提供 15 个 `noon_*` 工具，复用常驻工作 Tab 与 FIFO 互斥锁；列表型工具支持 `inlineLimit`（默认 20，最大 50）与 `outPath` 完整落盘；`stdout` 零杂音。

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
> - **WorkBuddy** 用户重启后，打开主界面 **「MCP 服务管理」→「我的 MCP」**，在 `noon-research` 条目下点击 **「信任」** 完成首次授权即可启用全部 15 个工具。

## Skill 与 Antigravity Plugin

- 跨 Agent Skill：`.agents/skills/noon-research/SKILL.md`（适用于 Antigravity、Claude Code、Codex、Cursor 等）。
- Antigravity Plugin 目录：`plugin/noon-research/`
  - `plugin.json`（仅官方字段：`name` / `displayName` / `version` / `description` / `suggestedPrompts`）
  - `mcp_config.json`（命名空间 server `"noon-research"`）
  - `rules/AGENTS.md`（合规护栏与调用规范）
  - `skills/noon-research/SKILL.md`（与 `.agents` 同源）

## 测试与校验

```powershell
node --check bin/noon.mjs bin/noon-mcp.mjs src/*.mjs src/core/*.mjs
npm test            # 一期 tests/offline.test.mjs + 二期 tests/toolkit.test.mjs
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
bin/noon.mjs                 CLI 入口（14 类子命令，统一 JSON 信封）
bin/noon-mcp.mjs             stdio MCP Server（15 个 noon_* 工具）
src/cdp-client.mjs           回环 CDP 客户端（stderr 日志，零 console.log）
src/core/errors.mjs          错误码与统一信封
src/core/site-registry.mjs   五站点注册表与类目/SKU 归一化
src/core/browser-manager.mjs 隔离 Chrome（端口 9333）与 CDP 解析
src/core/noon-session.mjs    多站会话、FIFO 串行锁、限频与同源 fetch
src/core/noon-api.mjs        类目/搜索/联想/详情/评论原子接口
src/core/analytics.mjs       去广告去重、分位数、市场格局、新品黑马
src/core/snapshot-store.mjs  node:sqlite WAL 时序快照库
src/core/exporters.mjs       JSON / UTF-8 BOM CSV / XLSX 导出
.agents/skills/noon-research/SKILL.md
plugin/noon-research/*
examples/mcp_config.json
tests/offline.test.mjs       一期 20 项离线测试
tests/toolkit.test.mjs       二期全套离线测试
```
