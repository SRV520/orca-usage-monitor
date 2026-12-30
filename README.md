# Usage & Quota Monitor for Orca

![Usage & Quota Monitor cover](assets/cover.png)

A lightweight, **100% local** Orca plugin (`trusted-worker` + native `"ui": "components"` sidebar panel + optional status bar pill) that shows in one view:

- **Live quotas (including multi-account setups)** — 5-hour, weekly, and monthly windows with reset countdowns for **Antigravity · Gemini**, **Antigravity · Claude/GPT**, **Codex**, **Claude Code**, **OpenCode Go**, and **Gemini CLI** via local `orca account list --json`. When multiple accounts exist for a provider, they are anonymized and numbered (`#1` active, `#2`, `#3`…); unused OpenCode and Gemini CLI entries stay hidden automatically until data or a connected quota exists;
- **Token breakdown** (new input, cache read/write, cache %, output + informational thinking/reasoning) by day and by model across **Antigravity**, **Codex**, **Claude Code**, **OpenCode** (SQLite `opencode.db` + legacy JSON), and **Gemini CLI**;
- **API cost** from built-in official public API rates across Google Gemini (including Helium & Argon), Anthropic Claude (including Fable 5.2, Opus 5.5, Sonnet 5.5), OpenAI/Codex (including GPT-6.3 Astra, 6.2 Sol, 6.1 Terra, 6 Luna; `codex-auto-review` at `$0.00`), DeepSeek (`chat`, `v3`, `reasoner`, `r1`), and xAI Grok (`4`, `4-fast`, `4.1-fast`, `code-fast`, `3`, `3-mini`), stripping `<provider>/` prefixes and overridable via JSON (`~` appears only when you mark `"estimated": true` in `customPricingJson`);
- **Effort-level grouping** in "By model" (collapses `high` / `medium` / `low` / `xhigh` / `tiered-*` variants into one card with a toggle button to expand);
- **Daily budget target (`dailyBudgetUsd`)** with progress bar and threshold highlights in the summary card and bottom status bar pill;
- **One-click CSV & Markdown export** for the selected period using Orca's native save dialog (`files.saveAs`, no extra capabilities). CSV includes a boolean **`cost_partial`** column (`true` when `cost_usd` covers only models with known pricing alongside unpriced tokens) and Markdown adds a matching partial-cost warning;
- **Inline subscription toggles & startup resilience** — toggle Antigravity, Codex, standalone Claude Code, OpenCode, and Gemini CLI directly from the panel header (`⚙`), hide disabled or unused providers completely from filters and quota cards, preserve recent `'ok'` quotas during Orca cold-boot warmup with follow-up polling, compress recent quota-week buckets to compact hourly windows, and automatically retry `orca account list --json` after Orca updates/restarts (with path/email-free RU/EN error messages and background self-healing on panel open);
- **Smart 100% weekly quota equivalent** (excluding quota-exempt `codex-auto-review`, combining multi-account pools like `CDX×2`) with durable `quotaResets:v2` mid-window reset tracking (surviving wake-from-sleep blips and transient `0%` glitch rebounds), a `weekly <= session` cold-start causality & cost check, and subtle muted captions for post-reset and `<10%` preliminary estimates;
- **Automatic EN / RU localization** following Orca's UI language (or overridden in plugin settings);
- **Zero external network calls** and **zero runtime npm dependencies** (OpenCode SQLite reads use Node's built-in `node:sqlite` in strict read-only mode). All personal identifiers (`email`, `accountId`, `providerAccountId`, `subject`, `displayName`) returned by Orca CLI are stripped immediately and never stored or displayed.

| Dark theme (English) | Light theme (Russian) |
|---|---|
| ![Dark theme sidebar preview](assets/screenshot-dark.png) | ![Light theme sidebar preview](assets/screenshot-light.png) |

## Supported Log Sources

The scanner uses an incremental cache in `orca.storage` keyed by `path + mtimeMs + size`, skipping corrupt JSONL lines safely and only re-reading new or changed files.

| Provider | Default locations |
|---|---|
| **Antigravity (Orca)** | Windows: `%APPDATA%\orca\agy-sessions\*\brain\*\.system_generated\logs\transcript.jsonl`<br/>macOS: `~/Library/Application Support/orca/agy-sessions/...`<br/>Linux: `${XDG_CONFIG_HOME:-~/.config}/orca/agy-sessions/...` |
| **Antigravity IDE / CLI (standalone)** | `~/.gemini/antigravity/brain`, `~/.gemini/antigravity-cli/brain` (deduplicated against Orca by conversation ID) |
| **Codex** | `~/.codex/sessions/**/*.jsonl` (`$CODEX_HOME/sessions`, plus Orca managed `codex-runtime-home` & `codex-accounts/*/home/sessions`) |
| **Claude Code** | `~/.claude/projects/**/*.jsonl`, `${XDG_CONFIG_HOME:-~/.config}/claude/projects/**/*.jsonl` (`$CLAUDE_CONFIG_DIR/projects`, plus Orca managed `claude-accounts/**`) |
| **OpenCode** | `~/.local/share/opencode/opencode.db` (+ `opencode-*.db` backups via read-only `node:sqlite`, `$XDG_DATA_HOME/opencode`, `$OPENCODE_DB`, `$OPENCODE_DATA`, Windows `%LOCALAPPDATA%\opencode` / `%APPDATA%\opencode`, Orca managed accounts, and legacy `storage/message/*.json`) |
| **Gemini CLI** | `~/.gemini/tmp/*/chats/session-*.{json,jsonl}` (and `$GEMINI_DATA_DIR`, skipping `checkpoint-*.json` and `logs.json`) |
| **WSL (Windows)** | Scans Codex, Claude Code, Antigravity, OpenCode, and Gemini CLI inside **currently running** WSL distros only (never starts stopped VMs) |
| **Custom folders** | Configurable via `extraLogFolders` setting (one path per line, supports `~/`) |

### Counting Accuracy Notes
- **Antigravity:** `input_tokens` excludes cache reads; `output_tokens` already includes thinking tokens. `CHECKPOINT` lines without a `model` field inherit the conversation's model.
- **Codex:** subtracts `cached_input_tokens` from `input_tokens`, deduplicates repeated `token_count` cumulative snapshots, skips inherited parent baselines in forked rollouts, avoids double-counting `reasoning_output_tokens`, and treats `codex-auto-review` as `$0.00` and quota-exempt.
- **Claude Code:** skips zero-token `<synthetic>` entries and deduplicates streaming chunks globally across files by `message.id` (falling back to `requestId`).
- **OpenCode:** opens SQLite databases in strict read-only mode (`PRAGMA query_only = ON`) with WAL-aware cache invalidation, skips forked pre-creation copies, deduplicates sessions by priority (`opencode.db` → backup DBs → legacy JSON), and keeps `tokens.input` as uncached fresh input separate from `cache.read` / `cache.write`.
- **Gemini CLI:** handles both single-document `{ messages: [...] }` JSON and append-only JSONL (`id` rewrites, `$patch.removeIds`, `$rewindTo`), subtracts `cached` from `input`, adds `tool` to fresh input, and reconciles `thoughts` with `output`.

## Settings

| Setting | Default | Description |
|---|---|---|
| `language` | `"auto"` | `"auto"` (follows Orca locale), `"en"`, or `"ru"` |
| `showStatusBar` | `true` | Toggle the compact live quota pill in Orca's bottom status bar |
| `showAntigravity` | `true` | Include Antigravity usage and quota buckets |
| `showCodex` | `true` | Include Codex usage and quota limits |
| `showClaude` | `true` | Include Claude Code usage and quota limits |
| `showOpenCode` | `true` | Include OpenCode SQLite/JSON usage and OpenCode Go quota limits when present |
| `showGeminiCli` | `true` | Include standalone Gemini CLI usage and quota limits when present |
| `includeStandaloneAntigravity` | `true` | Also scan standalone `~/.gemini/antigravity/brain` logs |
| `scanWsl` | `true` | On Windows, include currently running WSL distributions |
| `quotaRefreshMinutes` | `10` | Auto-refresh interval in minutes (`0` = manual refresh only) |
| `dailyBudgetUsd` | `0` | Optional daily API cost target in USD (`0` = disabled) |
| `customPricingJson` | `""` | JSON overrides (`$ per 1M tokens`), takes precedence over built-in rates |
| `extraLogFolders` | `""` | Extra folders (one per line) to scan for JSONL transcripts |

### Example `customPricingJson`
```json
{
  "gpt-6.3-astra*": {
    "input": 8,
    "cacheRead": 0.4,
    "cacheWrite": 8,
    "output": 40,
    "estimated": false
  },
  "my-custom-model": {
    "input": 2.5,
    "cacheRead": 0.25,
    "cacheWrite": 2.5,
    "output": 10,
    "estimated": true
  }
}
```

## Capabilities & Privacy

This plugin requests only the minimum capabilities needed:
- `storage:own` — stores the incremental file-parsing cache and last quota snapshot inside the plugin's own storage;
- `settings:own` — reads user preferences declared in `contributes.settings`.

It runs as a `trusted-worker` solely to read local agent JSONL log files on disk and run the local `orca account list --json` command. It never accesses the network and never reads or stores account emails, IDs, or tokens.

## Installation

### From Orca Plugin Store
Open **Settings → Plugins → Browse** in Orca and search for **Usage & Quota Monitor** (`srv520.usage-monitor`), or install via CLI:

```bash
orca plugin install srv520.usage-monitor --json
# Review the requested permissions and re-run with the printed --approve <fingerprint>
```

### Direct from GitHub
```bash
orca plugin install SRV520/orca-usage-monitor@v0.1.4 --json
```

## Development

```bash
npm install
npm run types      # Refresh .orca/types/
npm run typecheck  # tsc -p .
npm test           # orca plugin test . --json
npm run validate   # orca plugin validate . --json
npm run check      # orca plugin check . --json (uses src/panel.check.ts)
npm run inspect    # orca plugin inspect . --json
```

---

## Русский

**Usage & Quota Monitor** — полностью локальный плагин для **Orca** (`trusted-worker` + нативная правая боковая панель `"ui": "components"` + отключаемый индикатор в нижнем статус-баре).

### Возможности
- Живые квоты (5ч, неделя и месяц + время сброса) с поддержкой **мульти-аккаунтов** (`#1` актив., `#2`, `#3`… без сохранения email, `accountId`, `subject` и `displayName`) для **Antigravity · Gemini**, **Antigravity · Claude/GPT**, **Codex**, **Claude Code**, **OpenCode Go** и **Gemini CLI** через локальный `orca account list --json`.
- Расход токенов по дням и моделям (новый ввод, чтение/запись кеша, `% кеша`, вывод и справочно thinking/reasoning) для **Antigravity** (включая standalone Antigravity IDE/CLI), **Codex**, **Claude Code**, **OpenCode** (SQLite `opencode.db` через встроенный `node:sqlite` в read-only режиме + старый `storage/message/*.json` с дедупликацией сессий) и **Gemini CLI** (`~/.gemini/tmp/*/chats/session-*.{json,jsonl}`) на **Windows, WSL (только запущенные дистрибутивы), macOS и Linux**. Неиспользуемые OpenCode и Gemini CLI скрываются в UI автоматически.
- Инкрементальный шардированный кэш в `orca.storage` по `path + mtimeMs + size` (с учётом `-wal` для SQLite) — повторное сканирование читает только новые или изменённые файлы.
- Пересчёт в API-стоимость по официальным публичным тарифам Google Gemini (включая Helium и Argon), Anthropic Claude (включая Fable 5.2, Opus 5.5, Sonnet 5.5), OpenAI/Codex (включая GPT-6.3 Astra, 6.2 Sol, 6.1 Terra, 6 Luna; `codex-auto-review` — `$0.00` и не учитывается в эквиваленте 100% квоты Codex), DeepSeek (`chat`, `v3`, `reasoner`, `r1`) и xAI Grok (`4`, `4-fast`, `4.1-fast`, `code-fast`, `3`, `3-mini`), с отсечением префикса `<provider>/` и переопределением через `customPricingJson` (`~` показывается только если пользователь сам указал `"estimated": true`).
- Умный расчёт **«Эквивалента 100% недельной квоты»** (объединение пулов мульти-аккаунтов `CDX×2`, постоянный трекер внеплановых сбросов `quotaResets:v2`, устойчивый к сбоям пробуждения и разовым глюкам `0%`, проверка причинности `weekly <= session` + стоимости, тихие серые подписи `расчёт после сброса · предварительно (<10% квоты)`).
- Группировка уровней effort (`high` / `medium` / `low` / `xhigh` / `tiered-*`) в одну карточку модели с кнопкой разворота «По уровням».
- Ориентир дневного бюджета (`dailyBudgetUsd`) с прогресс-баром и подсветкой в сводке и статус-баре.
- Экспорт сводки, моделей и таблицы по дням за выбранный период в **CSV** (UTF-8 BOM, со столбцом **`cost_partial`** для строк со смешанными оцененными и неоцененными моделями) и **Markdown** (с предупреждением о неполной оценке) через штатный диалог сохранения Orca (`files.saveAs`, без новых разрешений).
- Переключатели отслеживаемых подписок прямо в шапке панели (`⚙`) с полным скрытием отключённых провайдеров, защитой от сбоев и «прогрева» квот при перезапуске/обновлении Orca (быстрый старт панели на кэше, сохранение последних валидных корзин с доопросом, компактные часовые окна, авто-повторы, самолечение) и чистыми RU/EN ошибками без системных путей и email.
- Автоматический выбор языка **RU / EN** по языку интерфейса Orca (или вручную в настройке `language`).
- **Никаких внешних сетевых запросов** и runtime npm-зависимостей.

### Установка
В Orca откройте **Настройки → Плагины → Обзор** и найдите **Usage & Quota Monitor** (`srv520.usage-monitor`), либо установите через CLI:

```bash
orca plugin install srv520.usage-monitor --json
# или напрямую из GitHub:
orca plugin install SRV520/orca-usage-monitor@v0.1.4 --json
```

## License

[MIT](LICENSE)
