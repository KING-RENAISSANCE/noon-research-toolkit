# Noon Research Agent Rules

- Use the `noon-research` MCP server or the `noon` CLI; both share the same local engine and JSON envelope.
- Prefer `--site uae-en` / `saudi-en` / `egypt-en` explicitly and keep the same `--site` across related commands and snapshots.
- First-run setup: tell the user to run `noon browser start` (dedicated isolated Chrome on port 9333, profile `<NOON_HOME>/chrome-profile`). Never touch the user's main Chrome profile or Cookies/Login Data.
- Respect proxy compliance: external requests must use the local compliant proxy `http://127.0.0.1:17897`; never bypass proxy (`--noproxy` / `--no-proxy-server`).
- If a tool returns `WAF_OR_CAPTCHA_BLOCKED`, stop immediately. Do not retry in a loop and never attempt to bypass CAPTCHA/WAF; ask the user to verify manually in the isolated Chrome window.
- For listings use `--exclude-ads` / `--dedupe` or `market-summary` / `new-winners` so ads are never double-counted against organic SKUs.
- Default fulfillment is `all`; only filter to `rocket`/`express`/`global` when requested.
- For large lists in MCP, use `inlineLimit` (max 50) and/or `outPath` to write full data to a file instead of flooding the context window.
- Snapshot DB defaults to `<NOON_HOME>/snapshots.sqlite`; use `dbPath`/`--db` for isolated verification databases.
