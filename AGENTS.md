# AGENTS.md — `orca-usage-monitor`

Local-only Orca plugin (`trusted-worker` + native `"ui": "components"` panel + optional status bar pill) that tracks live 5-hour and weekly quotas, token breakdowns, and API cost across **Antigravity**, **Codex**, and **Claude Code**.

## Architecture
- `orca-plugin.json` — manifest v2 (`id: "usage-monitor"`, no `publisher`, `engines.orca: ">=1.4.248"`).
- `src/protocol.ts` — shared panel ↔ worker contract and data types (zero `node:*` imports).
- `src/i18n.ts` — EN / RU dictionary with automatic detection from Orca `env.locale`.
- `src/pricing.ts` — built-in official public API rate table (`estimated: false` on all built-in entries; `~` only when a user marks `estimated: true` in `customPricingJson`), effort-level splitting, and `codex-auto-review` exemption.
- `src/parsers.ts` — line-by-line JSONL parsers for Antigravity, Codex (subtracts `cached_input_tokens`, deduplicates `token_count`, handles forked rollouts), and Claude Code (cross-file deduplication by `message.id`).
- `src/aggregator.ts` / `src/format.ts` — period aggregation (`today`, `7d`, `quota_week`, `30d`, `all`), effort-level grouping, cache share, 100% weekly quota equivalent (excluding `codex-auto-review`), daily budget progress, and formatting.
- `src/export.ts` — pure CSV (UTF-8 BOM) and Markdown report generators saved via Orca `files.saveAs`.
- `src/scanner.ts` — cross-platform log discovery (Windows, running WSL distros without booting stopped VMs, macOS, Linux, standalone Antigravity IDE, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `extraLogFolders`) with sharded incremental cache in `orca.storage` and compact hourly `recentBuckets`.
- `src/quotas.ts` — local `orca account list --json` reader with 30s timeout, retry backoff, cold-boot warmup bucket preservation, path-free error sanitization, and stripping of all account identifiers (`email`, `accountId`, `providerAccountId`, `subject`).
- `src/worker.ts` — Node worker with non-blocking initial `getSnapshot`, warmup follow-up polling, queued refresh on settings change, background self-healing on quota errors, 6s deferred boot refresh, auto-refresh timer, and `statusBar.update`.
- `src/panel.tsx` — native Orca components sidebar panel (no DOM tags, no React hooks, no build step) with inline subscription toggles (`showAntigravity`, `showCodex`, `showClaude`), dynamic provider filter hiding, and deduplicated `usage.changed` handling.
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
