# AGENTS.md — `orca-usage-monitor`

Local-only Orca plugin (`trusted-worker` + native `"ui": "components"` panel + optional status bar pill) that tracks live 5-hour and weekly quotas, token breakdowns, and estimated API cost across **Antigravity**, **Codex**, and **Claude Code**.

## Architecture
- `orca-plugin.json` — manifest v2 (`id: "usage-monitor"`, no `publisher`, `engines.orca: ">=1.4.248"`).
- `src/protocol.ts` — shared panel ↔ worker contract and data types (zero `node:*` imports).
- `src/i18n.ts` — EN / RU dictionary with automatic detection from Orca `env.locale`.
- `src/pricing.ts` — built-in open API rate table (`estimated` marked with `~`) + `customPricingJson` override support.
- `src/parsers.ts` — line-by-line JSONL parsers for Antigravity, Codex (subtracts `cached_input_tokens`, deduplicates `token_count`, handles forked rollouts), and Claude Code (cross-file deduplication by `message.id`).
- `src/aggregator.ts` / `src/format.ts` — period aggregation (`today`, `7d`, `quota_week`, `30d`, `all`), cache share, 100% weekly quota equivalent, and formatting.
- `src/scanner.ts` — cross-platform log discovery (Windows, running WSL distros without booting stopped VMs, macOS, Linux, standalone Antigravity IDE, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `extraLogFolders`) with sharded incremental cache in `orca.storage`.
- `src/quotas.ts` — local `orca account list --json` reader that strips all account identifiers (`email`, `accountId`, `providerAccountId`, `subject`).
- `src/worker.ts` — Node worker handling panel requests, auto-refresh timer, settings changes, and `statusBar.update`.
- `src/panel.tsx` — native Orca components sidebar panel (no DOM tags, no React hooks, no build step).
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
