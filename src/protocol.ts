// Shared contract between the sidebar panel (src/panel.tsx) and the Node worker (src/worker.ts).
// Zero node:* imports: included by both surfaces.

export type ProviderId = 'antigravity' | 'codex' | 'claude' | 'opencode' | 'gemini'
export type ProviderFilter = 'all' | ProviderId
export type QuotaGroupId = 'agy-gemini' | 'agy-3p' | 'codex' | 'claude' | 'opencode' | 'gemini'
export type PeriodKey = 'today' | '7d' | 'quota_week' | '30d' | 'all'
export type LanguagePreference = 'auto' | 'en' | 'ru'

export const ALL_PROVIDERS: readonly ProviderId[] = [
  'antigravity',
  'codex',
  'claude',
  'opencode',
  'gemini'
]

const KNOWN_QUOTA_GROUPS = new Set<string>([
  'agy-gemini',
  'agy-3p',
  'codex',
  'claude',
  'opencode',
  'gemini'
])

export interface TokenTotals {
  /** Fresh input tokens (excluding cache reads). */
  input: number
  /** Cache read tokens. */
  cacheRead: number
  /** Cache creation/write tokens. */
  cacheWrite: number
  /** Output tokens (includes thinking/reasoning for AGY and Codex when last_usage_includes_reasoning !== false). */
  output: number
  /** Informational thinking/reasoning subset (never double-added to totalTokens). */
  reasoning: number
  /** Count of unique steps/messages. */
  steps: number
}

export interface DailyModelBucket {
  /** Local date YYYY-MM-DD. */
  date: string
  provider: ProviderId
  quotaGroup: QuotaGroupId
  model: string
  tokens: TokenTotals
}

export interface RecentModelBucket {
  /** Hour-floored UTC epoch minute (Math.floor(timestampMs / 3_600_000) * 60) for compact quota-week windows. */
  epochMin: number
  /** Local date YYYY-MM-DD. */
  date: string
  provider: ProviderId
  quotaGroup: QuotaGroupId
  model: string
  tokens: TokenTotals
}

export interface QuotaWindow {
  usedPercent: number
  windowMinutes: number
  resetsAt: number | null
  resetDescription: string | null
  /** Optional timestamp (Unix ms) of an unscheduled mid-window reset detected inside this cycle. */
  midWindowResetAt?: number | null
}

export type QuotaStatus = 'ok' | 'disconnected' | 'unavailable' | 'error'

export type QuotaErrorKind =
  | 'cached_timeout'
  | 'cached_cli_failed'
  | 'cached_parse_error'
  | 'unavailable_timeout'
  | 'unavailable_cli_missing'
  | 'unavailable_cli_failed'
  | 'unavailable_parse_error'

export interface QuotaBucket {
  id: string
  quotaGroup?: QuotaGroupId
  provider: ProviderId
  label: string
  shortLabel: string
  accountIndex?: number
  isActiveAccount?: boolean
  status: QuotaStatus
  session: QuotaWindow | null
  weekly: QuotaWindow | null
  monthly?: QuotaWindow | null
  updatedAt: number
  error: string | null
}

export function bucketQuotaGroup(
  bucket: Pick<QuotaBucket, 'id' | 'quotaGroup' | 'provider'>
): QuotaGroupId {
  if (bucket.quotaGroup && KNOWN_QUOTA_GROUPS.has(bucket.quotaGroup)) {
    return bucket.quotaGroup
  }
  const base = bucket.id.split(':')[0]
  if (KNOWN_QUOTA_GROUPS.has(base)) {
    return base as QuotaGroupId
  }
  switch (bucket.provider) {
    case 'antigravity':
      return 'agy-gemini'
    case 'codex':
      return 'codex'
    case 'claude':
      return 'claude'
    case 'opencode':
      return 'opencode'
    case 'gemini':
      return 'gemini'
  }
}

export interface PluginSettingsView {
  language: LanguagePreference
  showStatusBar: boolean
  showAntigravity: boolean
  showCodex: boolean
  showClaude: boolean
  showOpenCode: boolean
  showGeminiCli: boolean
  includeStandaloneAntigravity: boolean
  scanWsl: boolean
  quotaRefreshMinutes: number
  dailyBudgetUsd: number
  customPricingJson: string
  extraLogFolders: string
}

export interface SourceScanStats {
  filesScanned: number
  filesFromCache: number
  filesUpdated: number
  skippedLines: number
}

export interface UsageSnapshot {
  updatedAt: number
  quotasUpdatedAt: number
  quotasError: string | null
  quotasErrorKind?: QuotaErrorKind | null
  quotas: QuotaBucket[]
  dailyBuckets: DailyModelBucket[]
  recentBuckets: RecentModelBucket[]
  settings: PluginSettingsView
  customPricingError: string | null
  scanStats: Record<ProviderId, SourceScanStats>
  warnings: string[]
}

export interface ModelPricing {
  /** USD per 1M fresh input tokens. */
  input: number
  /** USD per 1M cache read tokens. */
  cacheRead: number
  /** USD per 1M cache write tokens. */
  cacheWrite: number
  /** USD per 1M output tokens. */
  output: number
  /** true when the rate is an approximate estimate (shown with `~`). */
  estimated: boolean
}

export interface RefreshInput {
  forceQuotas?: boolean
  locale?: string
}

export const DEFAULT_SETTINGS: PluginSettingsView = {
  language: 'auto',
  showStatusBar: true,
  showAntigravity: true,
  showCodex: true,
  showClaude: true,
  showOpenCode: true,
  showGeminiCli: true,
  includeStandaloneAntigravity: true,
  scanWsl: true,
  quotaRefreshMinutes: 10,
  dailyBudgetUsd: 0,
  customPricingJson: '',
  extraLogFolders: ''
}

export function createEmptyScanStats(): Record<ProviderId, SourceScanStats> {
  return {
    antigravity: { filesScanned: 0, filesFromCache: 0, filesUpdated: 0, skippedLines: 0 },
    codex: { filesScanned: 0, filesFromCache: 0, filesUpdated: 0, skippedLines: 0 },
    claude: { filesScanned: 0, filesFromCache: 0, filesUpdated: 0, skippedLines: 0 },
    opencode: { filesScanned: 0, filesFromCache: 0, filesUpdated: 0, skippedLines: 0 },
    gemini: { filesScanned: 0, filesFromCache: 0, filesUpdated: 0, skippedLines: 0 }
  }
}

export function emptyTokenTotals(): TokenTotals {
  return {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    steps: 0
  }
}

export function addTokenTotals(target: TokenTotals, delta: TokenTotals): void {
  target.input += delta.input
  target.cacheRead += delta.cacheRead
  target.cacheWrite += delta.cacheWrite
  target.output += delta.output
  target.reasoning += delta.reasoning
  target.steps += delta.steps
}

export function sumAllTokens(t: TokenTotals): number {
  return t.input + t.cacheRead + t.cacheWrite + t.output
}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the latest aggregated snapshot (scans local logs on first request). */
    'usage.getSnapshot': { output: UsageSnapshot }
    /** Forces re-scanning changed logs and optionally refreshes live quotas. */
    'usage.refresh': { input: RefreshInput; output: UsageSnapshot }
  }
  interface PluginPanelEvents {
    /** Posted to open panels after snapshot or settings updates. */
    'usage.changed': { updatedAt: number }
  }
}
