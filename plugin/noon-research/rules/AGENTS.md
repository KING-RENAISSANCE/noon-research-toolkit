# Noon Research Agent Rules

- Use the `noon-research` MCP server or the `noon` CLI; both share the same local engine and JSON envelope.
- Prefer `--site uae-en` / `saudi-en` / `egypt-en` explicitly and keep the same `--site` across related commands and snapshots.
- First-run setup: tell the user to run `noon browser start` (dedicated isolated Chrome on port 9333, profile `<NOON_HOME>/chrome-profile`). Never touch the user's main Chrome profile or Cookies/Login Data.
- Respect the user's configured network and proxy environment; never pass `--noproxy` or `--no-proxy-server`.
- If a tool returns `WAF_OR_CAPTCHA_BLOCKED`, stop immediately. Do not retry in a loop and never attempt to bypass CAPTCHA/WAF; ask the user to verify manually in the isolated Chrome window.
- For listings use `--exclude-ads` / `--dedupe` or `market-summary` / `new-winners` so ads are never double-counted against organic SKUs.
- Default fulfillment is `all`; only filter to `rocket`/`express`/`global` when requested.
- For keyword research use `--query` / `--keyword` (or paste a Noon search URL) on `search`, `market-summary`, `new-winners`, and `snapshot save|list|diff`; keyword targets normalize to `search:<keyword>` and stay isolated from category snapshots. Use `--title-include` / `--title-exclude` for case-insensitive title regex filtering.
- Prefer `effective_price` (`sale_price ?? price ?? best_price`) as the actual selling price; `price` is the list/strikethrough price and `best_price` is often null. Brand case variants merge via `brand_canonical` / case-folded summary aggregation. Check `adSharePct` / `organicRawCount` and `pagesCapped` (search is capped at 10 pages).
- For large lists in MCP, use `inlineLimit` (max 50) and/or `outPath` to write full data to a file instead of flooding the context window.
- JSON exports use the v1.1 `{ meta, items }` / `{ meta, data }` envelope by default (`--json-array` for a legacy bare array); XLSX exports add a `Meta` sheet automatically.
- Snapshot DB defaults to `<NOON_HOME>/snapshots.sqlite`; use `dbPath`/`--db` for isolated verification databases.
