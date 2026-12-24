# Noon UAE Data API & Scraping Feasibility Audit Implementation Plan

> **For agentic workers:** Stage 1 (offline build & unit tests) and Stage 2 (live execution & data export) are delegated to `dsh` (`deepseek-flash`) with independent verification and final synthesis by the main agent (Gemini). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and run a compliant, two-stage Node.js v24 CDP audit toolkit in `e:\noon` that discovers Noon UAE's real backend JSON APIs across four storefront surfaces, verifies three-layer usability (passive capture, in-browser same-origin `fetch`, standalone proxy HTTP), inventories all fields across eight e-commerce research dimensions (including time-dimension signals), and exports sanitized JSON samples, a 2-page CSV/XLSX sample dataset, and a comprehensive Chinese audit report.

**Architecture:** Use Node.js v24 ESM with minimal pure-JS dependencies (`ws` for deterministic loopback-only Chrome 159 `DevToolsActivePort` CDP control with 60s user-approval wait; `exceljs` for multi-sheet `.xlsx` generation and read-back verification; Windows built-in `curl.exe -x http://127.0.0.1:17897` for Layer 3 standalone proxy checks). Never touch user's existing Chrome tabs—open one isolated working tab sharing Chrome's session, sanitize everything in memory before writing to disk, and split cleanly into Stage 1 (offline code + unit tests) -> User Chrome remote-debugging checkpoint -> Stage 2 (live capture, export, and report).

**Tech Stack:** Node.js `v24.15.0` (ESM, built-in `node:test`), `ws`, `exceljs`, Windows `curl.exe`, Chrome `159.0.8154.110` (`chrome://inspect/#remote-debugging`).

**Spec:** `e:\noon\docs\superpowers\specs\2026-12-24-noon-api-audit-design.md`

## Global Constraints

- **Workspace:** `e:\noon` (Windows). Create `.antigravityignore` excluding `node_modules/`, `*.log`, `samples/raw/`, `*.tmp`.
- **Proxy Iron Rule:** Every external network call (including `npm install` and Layer 3 `curl.exe` probes) MUST route through `http://127.0.0.1:17897`. NEVER pass `--noproxy`, NEVER clear proxy env vars for public hosts. Only loopback `127.0.0.1` / `localhost` (CDP WebSocket) connects directly.
- **Zero CAPTCHA/WAF Bypass:** Never solve, wait out, spoof TLS, or bypass 403/429/CAPTCHA/JS challenges. Stop probing the blocked endpoint immediately and record exact status/headers/behavior.
- **In-Memory Zero-PII Redaction:** Never read Chrome's `Cookies` / `Login Data` DBs. Never write unsanitized raw payloads, cookies, tokens, emails, phones, exact street addresses, or lat/lng to disk. Replace redacted values with `"[REDACTED]"` (preserving key structure).
- **Zero User-Tab Interference:** Never navigate, reload, or close user's existing tabs. Open 1 temporary working tab via `Target.createTarget` and close only that tab in `finally`. Throttle synthetic Layer 2 `fetch` calls to >= 2000ms apart.

## Review Focus

1. **Loopback CDP vs. `HTTP_PROXY` collision:** If `HTTP_PROXY=http://127.0.0.1:17897` is set in the shell, a naive WebSocket client may route `ws://127.0.0.1:<port>` through the proxy and fail; `cdp-client.mjs` must strictly allow loopback-only hosts (`127.0.0.1`/`localhost`) and connect directly without proxy, while rejecting any non-loopback CDP URL.
2. **CDP `Network.getResponseBody` race & eviction:** Reading body on `responseReceived` fails or truncates; `audit-noon.mjs` must enable large CDP buffers (`50MB`/`10MB`), collect candidate `requestId`s on `responseReceived`, and call `getResponseBody` only on `loadingFinished` (handling `base64Encoded` and `loadingFailed`).
3. **PII over-redaction vs. under-redaction:** Redacting `seller_name` or `city` ("Dubai") would ruin market research, while leaking `customer_email`, `phone`, `street_address`, or `Cookie`/`Set-Cookie` violates compliance; `sanitize.mjs` must redact sensitive headers & personal/account PII while preserving public catalog/seller/fulfillment/coarse-city fields and preserving all key paths.
4. **Time-field false positives & false negatives:** Numeric prices/SKUs/counts (e.g., `299`, `1024`) must NOT be misclassified as Unix timestamps, while ISO-8601 strings (`2026-12-20T...`), valid Unix seconds/ms (2015–2035), and date/time keys (`created_at`, `edd`, `delivery_date`, `deal_end_time`) MUST be flagged `isTimeField: true`.
5. **Layer 3 `POST` / custom-header fidelity & cookie stripping:** Replaying a `POST` or `x-locale`-gated endpoint as a bare `GET` causes false negatives, while accidentally replaying `Cookie`/`Authorization` violates Layer 3 isolation; `buildCurlArgs` must preserve method, sanitized body, and non-sensitive headers while stripping all auth/cookie headers and always forcing `-x http://127.0.0.1:17897`.

---

## File Structure

| File | Responsibility |
|---|---|
| `.antigravityignore` | Exclude `node_modules/`, logs, temporary files, and any raw captures from agent context |
| `package.json` | ESM package config, `ws` + `exceljs` deps, npm scripts (`test`, `audit`, `probe-http`, `export`) |
| `src/sanitize.mjs` | Header/JSON in-memory redactor (`"[REDACTED]"`), time-field detector, recursive JSON schema & coverage scanner |
| `src/cdp-client.mjs` | `DevToolsActivePort` parser, strict loopback WS CDP client (60s Allow wait), isolated working-tab lifecycle |
| `src/audit-noon.mjs` | Layer 1 3-channel capture (Network XHR/RSC + SSR embedded data + light UI interaction across 4 surfaces) + Layer 2 throttled in-browser `fetch` + per-endpoint block stop |
| `src/probe-http.mjs` | Layer 3 standalone proxy `curl.exe -x http://127.0.0.1:17897` verifier + usability matrix classifier |
| `src/export-report.mjs` | Resilient Noon product extractor, normalized CSV (UTF-8 BOM) + 3-sheet `.xlsx` writer (`exceljs`), schema inventory & draft Markdown report generator |
| `tests/offline.test.mjs` | Comprehensive `node:test` offline unit suite covering all 5 modules and all 5 Review Focus items |
| `README.md` | Concise Chinese runbook for Chrome 159 `chrome://inspect/#remote-debugging` setup and re-running the audit |

---

## Stage 1 Tasks (Offline Build & Unit Verification — Executed by `dsh`)

### Task 1: Workspace Scaffold & Proxy-Safe Dependencies

**Files:**
- Create: `e:\noon\.antigravityignore`
- Create: `e:\noon\package.json`

**Interfaces:**
- Produces: Node ESM project (`"type": "module"`) with `ws` and `exceljs` installed cleanly via `http://127.0.0.1:17897`, plus scripts: `test`, `audit`, `probe-http`, `export`.

- [ ] **Step 1: Create `.antigravityignore` and `package.json`**
  - `.antigravityignore` excludes: `node_modules/`, `*.log`, `*.tmp`, `samples/raw/`, `.DS_Store`.
  - `package.json` sets `"name": "noon-api-audit"`, `"version": "0.1.0"`, `"type": "module"`, `"scripts": { "test": "node --test tests/offline.test.mjs", "audit": "node src/audit-noon.mjs", "probe-http": "node src/probe-http.mjs", "export": "node src/export-report.mjs" }`.
- [ ] **Step 2: Install `ws` and `exceljs` strictly via proxy `http://127.0.0.1:17897`**
  - Run: `npm install --proxy http://127.0.0.1:17897 --https-proxy http://127.0.0.1:17897 ws exceljs`
  - Expected: `node_modules/ws` and `node_modules/exceljs` installed with exit code 0.

---

### Task 2: In-Memory Sanitizer, Time-Field Detector & Recursive Schema Scanner

**Files:**
- Create: `e:\noon\src\sanitize.mjs`
- Create/Update: `e:\noon\tests\offline.test.mjs`

**Interfaces:**
- Produces:
  - `isSensitiveHeader(name: string): boolean`
  - `sanitizeHeaders(headers: Record<string, unknown>): Record<string, string>`
  - `sanitizeJson(value: unknown, path?: string[]): unknown`
  - `isTimeField(key: string, value: unknown): boolean`
  - `scanSchema(samples: unknown[], rootLabel?: string): Array<{ path: string, types: string[], nonNullCount: number, totalCount: number, coveragePct: number, isTimeField: boolean, sampleValue: string }>`

- [ ] **Step 1: Write failing unit tests in `tests/offline.test.mjs`**
  - Verify `sanitizeHeaders` redacts `Cookie`, `Set-Cookie`, `Authorization`, `x-csrf-token`, `x-xsrf-token`, `x-api-key` to `"[REDACTED]"` while preserving `x-locale`, `x-platform`, `content-type`, `server`, `cf-ray`.
  - Verify `sanitizeJson` replaces `user.email`, `account.phone`, `deliveryAddress.street`, `deliveryAddress.lat`, `deliveryAddress.lng`, `customer_name` with `"[REDACTED]"` (keeping all keys intact), while preserving `seller_name`, `brand`, `sku`, `price`, `fulfillment_type`, and coarse `city: "Dubai"`.
  - Verify `isTimeField` returns `true` for `created_at: "2026-12-10T08:30:00Z"`, `edd: "2026-12-25"`, `updatedAt: 1766540000`, `tsMs: 1766540000000`, and `false` for `price: 299.5`, `sku: "N53829102A"`, `rating_count: 1024`.
  - Verify `scanSchema` aggregates nested paths across arrays (`hits[].price`, `hits[].created_at`), computes accurate `coveragePct`, and flags `isTimeField`.
- [ ] **Step 2: Run `node --test tests/offline.test.mjs` and confirm failure**
- [ ] **Step 3: Implement `src/sanitize.mjs`**
- [ ] **Step 4: Run `node --test tests/offline.test.mjs` and confirm PASS**

---

### Task 3: Chrome 159 `DevToolsActivePort` Loopback CDP Client

**Files:**
- Create: `e:\noon\src\cdp-client.mjs`
- Update: `e:\noon\tests\offline.test.mjs`

**Interfaces:**
- Produces:
  - `parseDevToolsActivePort(rawText: string): { port: number, wsPath: string, wsUrl: string }`
  - `assertLoopbackWsUrl(wsUrl: string): void`
  - `resolveCdpWsUrl(options?: { port?: number, ws?: string, activePortFile?: string }): { wsUrl: string, port: number | null, source: string }`
  - `class CdpClient`:
    - `connect(wsUrl: string, options?: { handshakeTimeoutMs?: number }): Promise<void>`
    - `send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>`
    - `on(method: string, handler: (params: unknown, sessionId?: string) => void): () => void`
    - `getTargets(): Promise<Array<Record<string, unknown>>>`
    - `openWorkingTab(url?: string): Promise<{ targetId: string, sessionId: string }>`
    - `closeWorkingTab(targetId: string): Promise<void>`
    - `close(): Promise<void>`

- [ ] **Step 1: Add failing unit tests in `tests/offline.test.mjs`**
  - Verify `parseDevToolsActivePort("54321\n/devtools/browser/abc-123\n")` returns `{ port: 54321, wsPath: "/devtools/browser/abc-123", wsUrl: "ws://127.0.0.1:54321/devtools/browser/abc-123" }`.
  - Verify `assertLoopbackWsUrl` accepts `ws://127.0.0.1:9222/...` and `ws://localhost:9222/...`, and throws on `ws://example.com:9222/...`.
  - Verify `resolveCdpWsUrl` with a non-existent `activePortFile` throws a clear actionable error mentioning `chrome://inspect/#remote-debugging`.
- [ ] **Step 2: Implement `src/cdp-client.mjs`**
  - Uses `ws` (`new WebSocket(wsUrl, { handshakeTimeout: handshakeTimeoutMs ?? 60000 })`) explicitly without any HTTP proxy agent so loopback CDP is never hijacked by `HTTP_PROXY`.
  - Prints a clear console prompt before opening the browser WS instructing the user to click Chrome's native Allow dialog if shown.
  - Supports `Target.createTarget`, `Target.attachToTarget({ targetId, flatten: true })`, and `Target.closeTarget`.
- [ ] **Step 3: Run `node --test tests/offline.test.mjs` and confirm PASS**

---

### Task 4: Four-Surface Layer 1 & Layer 2 Auditor (`src/audit-noon.mjs`)

**Files:**
- Create: `e:\noon\src\audit-noon.mjs`
- Update: `e:\noon\tests\offline.test.mjs`

**Interfaces:**
- Consumes: `src/cdp-client.mjs` (`resolveCdpWsUrl`, `CdpClient`), `src/sanitize.mjs` (`sanitizeHeaders`, `sanitizeJson`).
- Produces:
  - `shouldCaptureResponse(url: string, mimeType: string): boolean`
  - `classifySurface(url: string, currentStage: string): 'category' | 'detail' | 'reviews' | 'search' | 'other'`
  - `detectBlockSignal({ status, contentType, bodySnippet, error }): { blocked: boolean, reason: string | null }`
  - `buildInPageFetchScript(spec: { url: string, method: string, headers: Record<string, string>, body?: string | null }): string`
  - `runAudit(options?: { port?: number, ws?: string, outDir?: string }): Promise<AuditSummary>` (also executable directly as CLI `node src/audit-noon.mjs`)

- [ ] **Step 1: Add failing unit tests in `tests/offline.test.mjs`**
  - Verify `shouldCaptureResponse` captures `/_svc/catalog/api/v3/u/...`, `/_next/data/...`, `application/json`, `text/x-component`, and ignores images/CSS/fonts/analytics beacons.
  - Verify `detectBlockSignal` flags HTTP `403`, `429`, Cloudflare/Akamai challenge HTML, CAPTCHA keywords, and timeout errors as `{ blocked: true, reason: ... }`, and returns `{ blocked: false, reason: null }` for HTTP `200` JSON.
- [ ] **Step 2: Implement `src/audit-noon.mjs`**
  - Opens 1 isolated working tab via `openWorkingTab()`, sets `Network.enable({ maxTotalBufferSize: 52428800, maxResourceBufferSize: 10485760 })`, `Page.enable`, `Runtime.enable`.
  - Tracks requests via `Network.requestWillBeSent` (recording method, URL, sanitized request body, non-sensitive headers), marks candidate responses on `Network.responseReceived`, and fetches body ONLY on `Network.loadingFinished` via `Network.getResponseBody`.
  - Walks 4 surfaces sequentially with 2–3s human-pace pauses:
    1. **Category (`data-storage`)**: navigate to target URL, extract `#__NEXT_DATA__` / `self.__next_f` / `application/ld+json` + coarse session metadata (logged-in boolean, locale, coarse city/emirate), navigate to Page 2 (via click or `?page=2`), and inspect available sort options (explicitly checking whether `New Arrivals` / newest sort exists) and facets.
    2. **Product Detail (1–2 PDPs)**: pick up to 2 representative SKUs from Page 1 (prioritizing 1 high-review SKU and 1 Express/multi-offer SKU), navigate to each PDP, extract SSR + XHR, click "all offers" / seller drawer if present.
    3. **Product Reviews**: scroll to reviews section on the high-review PDP, trigger review list / sort-by-newest if present to capture review endpoint, query/body params, and timestamps.
    4. **Keyword Search**: navigate to `https://www.noon.com/uae-en/search/?q=ssd`, capture search JSON + SSR payload.
  - **Layer 2 (In-Browser Same-Origin `fetch`)**: for deduplicated discovered JSON endpoints (category p1, category p2, detail, reviews, search), executes throttled (>= 2000ms spacing) same-origin `fetch(..., { method, headers, body, credentials: 'include' })` via `Runtime.evaluate({ awaitPromise: true, returnByValue: true })`. Records status, content-type, byte size, item count, pagination caps (`nbHits`, `nbPages`, `hitsPerPage`), and time-related keys. Immediately stops probing any endpoint that hits a block signal (`detectBlockSignal`).
  - Sanitizes ALL payloads & headers in memory before writing `samples/sanitized/*.json` and `samples/audit-summary.json`.
  - Always closes the temporary working tab in `finally`.
- [ ] **Step 3: Run `node --test tests/offline.test.mjs` and confirm PASS**

---

### Task 5: Layer 3 Standalone Proxy HTTP Verifier (`src/probe-http.mjs`)

**Files:**
- Create: `e:\noon\src\probe-http.mjs`
- Update: `e:\noon\tests\offline.test.mjs`

**Interfaces:**
- Consumes: `samples/audit-summary.json`, `src/sanitize.mjs` (`isSensitiveHeader`, `sanitizeHeaders`), `src/audit-noon.mjs` (`detectBlockSignal`).
- Produces:
  - `buildCurlArgs(endpoint: { url: string, method?: string, headers?: Record<string, string>, postData?: string | null }, options?: { proxyUrl?: string, timeoutSec?: number }): string[]`
  - `classifyEndpointUsability(layer1Ok: boolean, layer2Ok: boolean, layer3Result: { status: number, isJson: boolean, blocked: boolean }): 'standalone_http_ok' | 'browser_fetch_only' | 'passive_capture_only' | 'blocked'`
  - `runHttpProbes(options?: { summaryPath?: string, outPath?: string, proxyUrl?: string }): Promise<HttpProbeReport>` (CLI `node src/probe-http.mjs`)

- [ ] **Step 1: Add failing unit tests in `tests/offline.test.mjs`**
  - Verify `buildCurlArgs` ALWAYS includes `'-x', 'http://127.0.0.1:17897'`, NEVER includes `'--noproxy'`, strips `Cookie`, `Authorization`, `x-csrf-token`, preserves `x-locale` / `x-platform` / `Accept`, and includes `-X POST --data-raw <bodyJson>` when `method === 'POST'`.
  - Verify `classifyEndpointUsability` maps all 4 matrix states accurately.
- [ ] **Step 2: Implement `src/probe-http.mjs`**
  - Executes 1 clean `curl.exe` request per deduplicated discovered endpoint strictly through `http://127.0.0.1:17897` (`timeoutSec = 15`), capturing exit code, HTTP status, elapsed ms, sanitized response headers (`server`, `content-type`, `cf-ray`, `x-akamai-*`, `date`, `last-modified`, `etag`), and top-level JSON keys or short error snippet.
  - Writes `samples/http-probe-results.json`.
- [ ] **Step 3: Run `node --test tests/offline.test.mjs` and confirm PASS**

---

### Task 6: Resilient Sample Exporter (CSV + XLSX), Schema Inventory & Draft Report (`src/export-report.mjs` + `README.md`)

**Files:**
- Create: `e:\noon\src\export-report.mjs`
- Create: `e:\noon\README.md`
- Update: `e:\noon\tests\offline.test.mjs`

**Interfaces:**
- Consumes: `src/sanitize.mjs` (`scanSchema`, `isTimeField`), `samples/audit-summary.json`, `samples/http-probe-results.json`, `samples/sanitized/*.json`, `exceljs`.
- Produces:
  - `extractProductHits(payload: unknown): Array<Record<string, unknown>>`
  - `normalizeProductRow(hit: Record<string, unknown>, meta: { page: number, rankOnPage: number, capturedAtUtc: string, sourceLayer: string }): Record<string, unknown>`
  - `toUtf8BomCsv(rows: Array<Record<string, unknown>>, columns: string[]): string`
  - `writeSampleWorkbook(xlsxPath: string, data: { products: Array<Record<string, unknown>>, schemaRows: Array<Record<string, unknown>>, usabilityMatrix: Array<Record<string, unknown>> }): Promise<void>`
  - `runExport(options?: { rootDir?: string }): Promise<ExportResult>` (CLI `node src/export-report.mjs`)

- [ ] **Step 1: Add failing unit tests in `tests/offline.test.mjs`**
  - Verify `extractProductHits` extracts product arrays from both `{ hits: [...] }` and nested Next.js SSR shapes (`{ props: { pageProps: { catalog: { hits: [...] } } } }`).
  - Verify `normalizeProductRow` outputs all required core columns including `captured_at_utc`, `is_sponsored`, `delivery_eta`, `listing_time_fields`, `badges_or_nudges`, `stock_hint`, and preserves Arabic/English titles.
  - Verify `toUtf8BomCsv` starts with `\uFEFF` and properly escapes embedded commas, quotes, and newlines.
  - Verify `writeSampleWorkbook` writes a temporary `.xlsx`, reads it back with `exceljs`, and asserts sheets `['Products', 'Field_Schema', 'API_Usability_Matrix']`, header columns (including `is_time_field` on `Field_Schema`), and exact row counts.
- [ ] **Step 2: Implement `src/export-report.mjs` and `README.md`**
  - Authoritative source rule: prefer Layer 2 category pages 1–2; fall back to Layer 1 with explicit discrepancy note if Layer 2 was blocked.
  - Generates `exports/data-storage-sample.csv`, `exports/data-storage-sample.xlsx`, `samples/schema-inventory.json`, and initial structured `reports/noon-api-audit-report.md` covering all 8 e-commerce research dimensions + dedicated Time-Dimension Availability section.
- [ ] **Step 3: Run full test suite `node --test tests/offline.test.mjs` and confirm ALL PASS**

---

## Human Checkpoint (Between Stage 1 and Stage 2)

1. Main agent verifies Stage 1 files, compliance boundaries (proxy & zero-PII), and runs `node --test tests/offline.test.mjs`.
2. User opens `chrome://inspect/#remote-debugging` in Chrome 159 (`159.0.8154.110`) and toggles remote debugging ON.
3. When Stage 2 starts, user clicks "Allow" on Chrome's native debugging authorization prompt.

---

## Stage 2 Tasks (Live Audit, Export & Final Synthesis)

### Task 7: Live Execution via `dsh` & Independent Main-Agent Verification
- [ ] **Step 1:** `dsh` runs `npm run audit` -> `npm run probe-http` -> `npm run export` in `e:\noon`.
- [ ] **Step 2:** Main agent (Gemini) independently inspects:
  - Sanitization compliance check (grep across `samples/`, `exports/`, `reports/` ensuring zero leaked cookies, tokens, emails, phones, or exact addresses).
  - Structural & content check of `exports/data-storage-sample.csv` and `exports/data-storage-sample.xlsx` (row counts, non-empty key fields, encoding).
  - Real endpoint findings across all 4 surfaces and all 8 research dimensions (especially time-dimension fields & sales proxies).
- [ ] **Step 3:** Main agent (Gemini) enriches/finalizes `reports/noon-api-audit-report.md` with deep e-commerce research metric recommendations and Phase 2 collection architecture guidance before reporting final results to the user.
