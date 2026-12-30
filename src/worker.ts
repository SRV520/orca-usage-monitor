// Node worker for usage-monitor.
// Loaded by Orca without a build step; persistent cache lives in orca.storage.
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildUsageView,
  detectColdStartSessionResetAnchor,
  isProviderEnabled
} from './aggregator.ts'
import { formatBudgetTarget, formatPercent, formatUsd, quotaBucketBadgeLabel } from './format.ts'
import { formatQuotaErrorText, MESSAGES, resolveLocale } from './i18n.ts'
import { parseCustomPricing } from './pricing.ts'
import {
  createEmptyScanStats,
  DEFAULT_SETTINGS,
  type PluginSettingsView,
  type ProviderId,
  type QuotaBucket,
  type UsageSnapshot
} from './protocol.ts'
import {
  createDefaultQuotas,
  fetchLiveQuotas,
  persistQuotasSnapshot,
  readCachedQuotas,
  recordColdStartResetAnchor,
  sanitizeCliErrorMessage
} from './quotas.ts'
import { scanLocalUsage } from './scanner.ts'

const STATUS_BAR_ITEM_ID = 'quota-pill'
const BOOT_REFRESH_DELAY_MS = 6_000
const COLD_QUOTA_FETCH_DELAY_MS = 50
const SELF_HEAL_COOLDOWN_MS = 10_000
const WARMUP_RETRY_DELAYS_MS = [5_000, 10_000, 20_000] as const

let refreshTimer: ReturnType<typeof setInterval> | null = null
let bootTimer: ReturnType<typeof setTimeout> | null = null
let coldQuotaTimer: ReturnType<typeof setTimeout> | null = null
let warmupTimer: ReturnType<typeof setTimeout> | null = null
let warmupAttempt = 0
let activeOrca: OrcaWorkerApi | null = null
let lastSnapshot: UsageSnapshot | null = null
let inFlight: Promise<UsageSnapshot> | null = null
let queuedRefresh: { forceQuotas: boolean; isManual: boolean } | null = null
let lastHealAttemptAt = 0
let settingsSub: { dispose(): void } | null = null
let currentIntervalMinutes = -1
let lastClientLocale: string | undefined

function getHostFallbackLocale(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    return undefined
  }
}

function getEffectiveLocale(setting: PluginSettingsView['language']): ReturnType<typeof resolveLocale> {
  return resolveLocale(setting, lastClientLocale ?? getHostFallbackLocale())
}

function normalizeLanguage(raw: unknown): PluginSettingsView['language'] {
  if (raw === 'en' || raw === 'ru' || raw === 'auto') return raw
  return DEFAULT_SETTINGS.language
}

function normalizeSettings(raw: Record<string, unknown>): PluginSettingsView {
  const refreshRaw = raw.quotaRefreshMinutes
  const quotaRefreshMinutes =
    typeof refreshRaw === 'number' && Number.isFinite(refreshRaw)
      ? Math.max(0, Math.min(1440, Math.round(refreshRaw)))
      : DEFAULT_SETTINGS.quotaRefreshMinutes

  const budgetRaw = raw.dailyBudgetUsd
  const dailyBudgetUsd =
    typeof budgetRaw === 'number' && Number.isFinite(budgetRaw)
      ? Math.max(0, Math.min(100_000, budgetRaw))
      : DEFAULT_SETTINGS.dailyBudgetUsd

  return {
    language: normalizeLanguage(raw.language),
    showStatusBar:
      typeof raw.showStatusBar === 'boolean'
        ? raw.showStatusBar
        : DEFAULT_SETTINGS.showStatusBar,
    showAntigravity:
      typeof raw.showAntigravity === 'boolean'
        ? raw.showAntigravity
        : DEFAULT_SETTINGS.showAntigravity,
    showCodex:
      typeof raw.showCodex === 'boolean' ? raw.showCodex : DEFAULT_SETTINGS.showCodex,
    showClaude:
      typeof raw.showClaude === 'boolean' ? raw.showClaude : DEFAULT_SETTINGS.showClaude,
    showOpenCode:
      typeof raw.showOpenCode === 'boolean' ? raw.showOpenCode : DEFAULT_SETTINGS.showOpenCode,
    showGeminiCli:
      typeof raw.showGeminiCli === 'boolean' ? raw.showGeminiCli : DEFAULT_SETTINGS.showGeminiCli,
    includeStandaloneAntigravity:
      typeof raw.includeStandaloneAntigravity === 'boolean'
        ? raw.includeStandaloneAntigravity
        : DEFAULT_SETTINGS.includeStandaloneAntigravity,
    scanWsl: typeof raw.scanWsl === 'boolean' ? raw.scanWsl : DEFAULT_SETTINGS.scanWsl,
    quotaRefreshMinutes,
    dailyBudgetUsd,
    customPricingJson:
      typeof raw.customPricingJson === 'string'
        ? raw.customPricingJson
        : DEFAULT_SETTINGS.customPricingJson,
    extraLogFolders:
      typeof raw.extraLogFolders === 'string'
        ? raw.extraLogFolders
        : DEFAULT_SETTINGS.extraLogFolders
  }
}

async function readSettings(orca: OrcaWorkerApi): Promise<PluginSettingsView> {
  try {
    const raw = await orca.settings.get()
    return normalizeSettings(raw)
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

function formatStatusBarPayload(snapshot: UsageSnapshot): {
  id: string
  text?: string
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip?: string
  visible: boolean
} {
  if (!snapshot.settings.showStatusBar) {
    return { id: STATUS_BAR_ITEM_ID, visible: false }
  }

  const locale = getEffectiveLocale(snapshot.settings.language)
  const t = MESSAGES[locale]
  const todayView = buildUsageView(snapshot, 'today', 'all', snapshot.updatedAt, locale)

  const parts: string[] = []
  const tooltipLines: string[] = [t.statusBarTooltipTitle]
  let maxUsed = 0

  for (const q of todayView.visibleQuotas) {
    if (q.status !== 'ok') continue
    const weekPct = q.weekly?.usedPercent
    const sessPct = q.session?.usedPercent
    const monthPct = q.monthly?.usedPercent
    const displayPct = weekPct ?? sessPct ?? monthPct
    if (displayPct === undefined) continue
    if (displayPct > maxUsed) maxUsed = displayPct
    parts.push(`${quotaBucketBadgeLabel(q)} ${formatPercent(displayPct)}`)
    const details: string[] = []
    if (sessPct !== undefined) details.push(`${t.window5h}: ${formatPercent(sessPct)}`)
    if (weekPct !== undefined) details.push(`${t.windowWeek}: ${formatPercent(weekPct)}`)
    if (monthPct !== undefined) details.push(`${t.windowMonth}: ${formatPercent(monthPct)}`)
    tooltipLines.push(`${q.label}: ${details.join(' · ')}`)
  }

  const budgetTarget = snapshot.settings.dailyBudgetUsd
  const hasBudget = budgetTarget > 0
  let budgetPct = 0

  if (todayView.summary.totalTokens > 0 && todayView.summary.costUsd !== null) {
    const costText = formatUsd(todayView.summary.costUsd, todayView.summary.estimated, locale)
    if (hasBudget) {
      budgetPct = (todayView.summary.costUsd / budgetTarget) * 100
      const targetStr = formatBudgetTarget(budgetTarget)
      parts.push(`${costText}/${targetStr}`)
      tooltipLines.push(
        `${t.statusBarTooltipBudget}: ${costText} / ${targetStr} (${formatPercent(budgetPct)})`
      )
    } else {
      parts.push(costText)
      tooltipLines.push(`${t.statusBarTooltipToday}: ${costText}`)
    }
  } else if (hasBudget) {
    const targetStr = formatBudgetTarget(budgetTarget)
    tooltipLines.push(`${t.statusBarTooltipBudget}: $0.00 / ${targetStr} (0%)`)
  }

  tooltipLines.push(t.statusBarTooltipToggle)

  const tone: 'neutral' | 'warning' | 'danger' =
    maxUsed >= 90 || (hasBudget && budgetPct >= 100)
      ? 'danger'
      : maxUsed >= 75 || (hasBudget && budgetPct >= 80)
        ? 'warning'
        : 'neutral'

  return {
    id: STATUS_BAR_ITEM_ID,
    text: parts.length > 0 ? parts.join(' · ') : t.statusBarDefault,
    tone,
    tooltip: tooltipLines.join('\n'),
    visible: true
  }
}

async function updateStatusBar(orca: OrcaWorkerApi, snapshot: UsageSnapshot): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  try {
    await orca.host.call('statusBar.update', formatStatusBarPayload(snapshot))
  } catch (err) {
    // Non-fatal in headless checks or older hosts
    orca.log(`statusBar.update skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function configureAutoRefresh(orca: OrcaWorkerApi, minutes: number): void {
  if (minutes === currentIntervalMinutes) return
  currentIntervalMinutes = minutes
  if (refreshTimer) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
  if (minutes <= 0) return

  refreshTimer = setInterval(() => {
    void refreshSnapshot(orca, true, false).then((snap) => {
      if (activeOrca) {
        activeOrca.panels.post('usage.changed', { updatedAt: snap.updatedAt })
      }
    })
  }, minutes * 60_000)

  if (typeof refreshTimer.unref === 'function') {
    refreshTimer.unref()
  }
}

function scheduleWarmupRetryIfNeeded(
  orca: OrcaWorkerApi,
  warmingProviders: readonly ProviderId[] | undefined,
  settings: PluginSettingsView
): void {
  if (warmupTimer) {
    clearTimeout(warmupTimer)
    warmupTimer = null
  }
  const needsRetry = Boolean(warmingProviders?.some((p) => isProviderEnabled(p, settings)))
  if (!needsRetry) {
    warmupAttempt = 0
    return
  }
  if (warmupAttempt >= WARMUP_RETRY_DELAYS_MS.length) return
  const delayMs = WARMUP_RETRY_DELAYS_MS[warmupAttempt++]
  warmupTimer = setTimeout(() => {
    warmupTimer = null
    if (!activeOrca) return
    void refreshSnapshot(activeOrca, true, false).then((snap) => {
      if (activeOrca) {
        activeOrca.panels.post('usage.changed', { updatedAt: snap.updatedAt })
      }
    })
  }, delayMs)
  if (typeof warmupTimer.unref === 'function') {
    warmupTimer.unref()
  }
}

async function buildFastInitialSnapshot(orca: OrcaWorkerApi): Promise<UsageSnapshot> {
  const nowMs = Date.now()
  const settings = await readSettings(orca)
  configureAutoRefresh(orca, settings.quotaRefreshMinutes)
  const locale = getEffectiveLocale(settings.language)
  const { error: customPricingError } = parseCustomPricing(settings.customPricingJson, locale)

  const [scanRes, cached] = await Promise.all([
    scanLocalUsage({ storage: orca.storage, settings, nowMs }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      orca.log(`Log scan failed: ${msg}`)
      return {
        dailyBuckets: [],
        recentBuckets: [],
        scanStats: createEmptyScanStats(),
        warnings: [`Log scan failed: ${msg}`]
      }
    }),
    readCachedQuotas(orca.storage)
  ])

  const snapshot: UsageSnapshot = {
    updatedAt: nowMs,
    quotasUpdatedAt: cached?.updatedAt ?? 0,
    quotasError: null,
    quotasErrorKind: null,
    quotas: cached?.quotas ?? createDefaultQuotas(nowMs),
    dailyBuckets: scanRes.dailyBuckets,
    recentBuckets: scanRes.recentBuckets,
    settings,
    customPricingError,
    scanStats: scanRes.scanStats,
    warnings: scanRes.warnings
  }
  if (!lastSnapshot) {
    lastSnapshot = snapshot
  }
  await updateStatusBar(orca, snapshot)
  return snapshot
}

async function refreshSnapshot(
  orca: OrcaWorkerApi,
  forceQuotas: boolean,
  isManual = false
): Promise<UsageSnapshot> {
  if (coldQuotaTimer) {
    clearTimeout(coldQuotaTimer)
    coldQuotaTimer = null
  }
  if (inFlight) {
    queuedRefresh = {
      forceQuotas: (queuedRefresh?.forceQuotas ?? false) || forceQuotas,
      isManual: (queuedRefresh?.isManual ?? false) || isManual
    }
    return inFlight.then(() => {
      if (!queuedRefresh || !activeOrca) {
        return lastSnapshot!
      }
      const next = queuedRefresh
      queuedRefresh = null
      return refreshSnapshot(activeOrca, next.forceQuotas, next.isManual)
    })
  }

  inFlight = (async () => {
    const nowMs = Date.now()
    const settings = await readSettings(orca)
    configureAutoRefresh(orca, settings.quotaRefreshMinutes)

    const locale = getEffectiveLocale(settings.language)
    const { rules: customRules, error: customPricingError } = parseCustomPricing(
      settings.customPricingJson,
      locale
    )
    const shouldFetchQuotas = forceQuotas || !lastSnapshot

    const [scanRes, quotasRes] = await Promise.all([
      scanLocalUsage({ storage: orca.storage, settings, nowMs }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        orca.log(`Log scan failed: ${msg}`)
        return {
          dailyBuckets: [],
          recentBuckets: [],
          scanStats: createEmptyScanStats(),
          warnings: [`Log scan failed: ${msg}`]
        }
      }),
      shouldFetchQuotas
        ? fetchLiveQuotas(orca.storage, nowMs, {
            locale,
            retryDelaysMs: isManual ? [2_000] : [3_000, 8_000]
          }).catch((err) => {
            const detail = sanitizeCliErrorMessage(err instanceof Error ? err.message : String(err))
            orca.log(`Quota fetch failed: ${detail || 'cli error'}`)
            return {
              quotas: createDefaultQuotas(nowMs),
              updatedAt: 0,
              errorKind: 'unavailable_cli_failed' as const,
              detail: detail || null,
              error: formatQuotaErrorText('unavailable_cli_failed', detail || null, locale),
              warmingProviders: undefined
            }
          })
        : Promise.resolve({
            quotas: lastSnapshot!.quotas,
            updatedAt: lastSnapshot!.quotasUpdatedAt,
            errorKind: lastSnapshot!.quotasErrorKind ?? null,
            error: lastSnapshot!.quotasError,
            warmingProviders: undefined
          })
    ])

    if (shouldFetchQuotas) {
      scheduleWarmupRetryIfNeeded(orca, quotasRes.warmingProviders, settings)
    }

    // Layer 3 cold-start protection: persist any detected session-vs-weekly reset anchor
    // so it survives after the current 5-hour session window slides forward.
    const detectedAnchors: Array<{ bucket: QuotaBucket; anchorMs: number }> = []
    const stabilizedQuotas: QuotaBucket[] = quotasRes.quotas.map((q) => {
      if (q.status === 'ok' && q.weekly && !q.weekly.midWindowResetAt) {
        const anchorMs = detectColdStartSessionResetAnchor(
          q,
          scanRes.recentBuckets,
          nowMs,
          customRules
        )
        if (anchorMs !== null) {
          const updated: QuotaBucket = {
            ...q,
            weekly: {
              ...q.weekly,
              midWindowResetAt: anchorMs
            }
          }
          detectedAnchors.push({ bucket: updated, anchorMs })
          return updated
        }
      }
      return q
    })
    if (detectedAnchors.length > 0 && quotasRes.updatedAt > 0) {
      void (async () => {
        for (const item of detectedAnchors) {
          await recordColdStartResetAnchor(
            orca.storage,
            item.bucket.id,
            item.bucket,
            item.anchorMs,
            nowMs
          )
        }
        await persistQuotasSnapshot(orca.storage, stabilizedQuotas, quotasRes.updatedAt)
      })().catch(() => {})
    }

    const snapshot: UsageSnapshot = {
      updatedAt: nowMs,
      quotasUpdatedAt: quotasRes.updatedAt,
      quotasError: quotasRes.error,
      quotasErrorKind: quotasRes.errorKind ?? null,
      quotas: stabilizedQuotas,
      dailyBuckets: scanRes.dailyBuckets,
      recentBuckets: scanRes.recentBuckets,
      settings,
      customPricingError,
      scanStats: scanRes.scanStats,
      warnings: scanRes.warnings
    }
    lastSnapshot = snapshot
    await updateStatusBar(orca, snapshot)
    return snapshot
  })().finally(() => {
    inFlight = null
  })

  return inFlight
}

export default function activate(orca: OrcaWorkerApi): void {
  activeOrca = orca
  lastSnapshot = null
  queuedRefresh = null
  lastHealAttemptAt = 0
  warmupAttempt = 0
  currentIntervalMinutes = -1
  lastClientLocale = undefined

  orca.panels.handle('usage.getSnapshot', async () => {
    if (lastSnapshot) {
      const hasQuotaIssue = lastSnapshot.quotasError !== null || Boolean(lastSnapshot.quotasErrorKind)
      if (hasQuotaIssue && !inFlight && Date.now() - lastHealAttemptAt >= SELF_HEAL_COOLDOWN_MS) {
        lastHealAttemptAt = Date.now()
        void refreshSnapshot(orca, true, false).then((fresh) => {
          if (activeOrca) {
            activeOrca.panels.post('usage.changed', { updatedAt: fresh.updatedAt })
          }
        })
      }
      return lastSnapshot
    }
    if (inFlight) {
      return inFlight
    }
    const fast = await buildFastInitialSnapshot(orca)
    if (activeOrca && !coldQuotaTimer) {
      coldQuotaTimer = setTimeout(() => {
        coldQuotaTimer = null
        if (!activeOrca) return
        void refreshSnapshot(activeOrca, true, false).then((fresh) => {
          if (activeOrca) {
            activeOrca.panels.post('usage.changed', { updatedAt: fresh.updatedAt })
          }
        })
      }, COLD_QUOTA_FETCH_DELAY_MS)
      if (typeof coldQuotaTimer.unref === 'function') {
        coldQuotaTimer.unref()
      }
    }
    return fast
  })

  orca.panels.handle('usage.refresh', async (input) => {
    if (typeof input?.locale === 'string' && input.locale.trim()) {
      lastClientLocale = input.locale.trim()
    }
    const forceQuotas = input?.forceQuotas !== false
    const snapshot = await refreshSnapshot(orca, forceQuotas, forceQuotas)
    orca.panels.post('usage.changed', { updatedAt: snapshot.updatedAt })
    return snapshot
  })

  settingsSub = orca.settings.onDidChange(() => {
    void refreshSnapshot(orca, false, false).then((snap) => {
      if (activeOrca) {
        activeOrca.panels.post('usage.changed', { updatedAt: snap.updatedAt })
      }
    })
  })

  // Deferred initial status-bar update so Orca finishes restarting before spawning CLI.
  bootTimer = setTimeout(() => {
    bootTimer = null
    if (!activeOrca || lastSnapshot) return
    void refreshSnapshot(activeOrca, true, false)
  }, BOOT_REFRESH_DELAY_MS)
  if (typeof bootTimer.unref === 'function') {
    bootTimer.unref()
  }
}

export function deactivate(): void {
  if (bootTimer) {
    clearTimeout(bootTimer)
    bootTimer = null
  }
  if (coldQuotaTimer) {
    clearTimeout(coldQuotaTimer)
    coldQuotaTimer = null
  }
  if (warmupTimer) {
    clearTimeout(warmupTimer)
    warmupTimer = null
  }
  if (refreshTimer) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
  settingsSub?.dispose()
  settingsSub = null
  activeOrca = null
  lastSnapshot = null
  inFlight = null
  queuedRefresh = null
  lastHealAttemptAt = 0
  warmupAttempt = 0
  currentIntervalMinutes = -1
  lastClientLocale = undefined
}
