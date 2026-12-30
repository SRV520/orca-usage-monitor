# AGENTS.md — `orca-usage-monitor`

Local-only Orca plugin (`trusted-worker` + native `"ui": "components"` panel + optional status bar pill) that tracks live 5-hour/weekly/monthly quotas (including multi-account setups), token breakdowns, and API cost across **Antigravity**, **Codex**, **Claude Code**, **OpenCode**, and **Gemini CLI**.

## Architecture
- `orca-plugin.json` — manifest v2 (`id: "usage-monitor"`, no `publisher`, `engines.orca: ">=1.4.248"`).
- `src/protocol.ts` — shared panel ↔ worker contract and data types (zero `node:*` imports).
- `src/i18n.ts` — EN / RU dictionary with automatic detection from Orca `env.locale`.
- `src/pricing.ts` — built-in official public API rate table (Google Gemini, Anthropic Claude, OpenAI/Codex, DeepSeek, xAI Grok; `estimated: false` on all built-in entries; `~` only when a user marks `estimated: true` in `customPricingJson`), `<provider>/` prefix stripping, effort-level splitting, and `codex-auto-review` exemption.
- `src/parsers.ts` — pure parsers for Antigravity, Codex (subtracts `cached_input_tokens`, deduplicates `token_count`, handles forked rollouts), Claude Code (cross-file deduplication by `message.id`), OpenCode (assistant/compaction JSON messages), and Gemini CLI (`.json`/`.jsonl` with `id` rewrites, `$patch`, and `$rewindTo`).
- `src/aggregator.ts` / `src/format.ts` — period aggregation (`today`, `7d`, `quota_week`, `30d`, `all`), effort-level grouping, cache share, auto-hiding unused OpenCode/Gemini CLI filters, multi-account 100% weekly quota equivalent (excluding `codex-auto-review`) with `weekly <= session` cold-start causality & cost protection and `<10%` preliminary flag, daily budget progress, and formatting.
- `src/export.ts` — pure CSV (UTF-8 BOM, including `cost_partial` boolean column) and Markdown report generators (with partial-cost warning) saved via Orca `files.saveAs`.
- `src/scanner.ts` — cross-platform log discovery (Windows, running WSL distros without booting stopped VMs, macOS, Linux, standalone Antigravity IDE/CLI, Orca managed multi-account roots for Codex/Claude/OpenCode, OpenCode SQLite `opencode.db` via built-in `node:sqlite` with WAL cache & session-claiming deduplication plus legacy `storage/message/*.json`, Gemini CLI `~/.gemini/tmp/*/chats/session-*.{json,jsonl}`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `OPENCODE_DB`, `OPENCODE_DATA`, `GEMINI_DATA_DIR`, `extraLogFolders`) with sharded incremental cache in `orca.storage` and compact hourly `recentBuckets`.
- `src/quotas.ts` — local `orca account list --json` reader with 30s timeout, retry backoff, multi-account numbering (`#1` active, `#2`, `#3`…), OpenCode Go (`5h/wk/mo`) & Gemini CLI quotas, durable `quotaResets:v2` mid-window reset tracker (surviving wake-from-sleep errors and transient `0%` glitch rebounds), cold-boot warmup bucket preservation, path/email-free error sanitization, and stripping of all account identifiers (`email`, `accountId`, `providerAccountId`, `subject`, `displayName`).
- `src/worker.ts` — Node worker with non-blocking initial `getSnapshot`, warmup follow-up polling, persistent cold-start reset anchor recording, queued refresh on settings change, background self-healing on quota errors, 6s deferred boot refresh, auto-refresh timer, and `statusBar.update`.
- `src/panel.tsx` — native Orca components sidebar panel (no DOM tags, no React hooks, no build step) with inline subscription toggles (`showAntigravity`, `showCodex`, `showClaude`, `showOpenCode`, `showGeminiCli`), dynamic provider filter hiding, multi-account `active` badges, subtle muted post-reset / `<10%` preliminary captions, narrow-sidebar overflow protection, and deduplicated `usage.changed` handling.
- `src/panel.check.ts` — mock check scenarios (`loadedEn`, `loadedRu`, `empty`, `unpricedAndErrors`).

## Checks
```bash
npx tsc -p .
orca plugin test . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin inspect . --json
```

## Rules
- Keep zero external network requests and zero runtime npm dependencies.
- Never commit `node_modules/`, `.orca/`, secrets, emails, or account IDs.
- Never run `--approve` on behalf of a user.
