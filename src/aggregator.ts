// Чистый агрегатор снимка UsageSnapshot в модель представления для панели.
// Без node:* импортов: выполняется синхронно в `derived` внутри панели и в unit-тестах.
import { formatLocalDate, shiftLocalDays, startOfLocalWeekMs } from './format.ts'
import type { UiLocale } from './i18n.ts'
import {
  calculateCost,
  formatModelDisplayName,
  isQuotaExemptModel,
  parseCustomPricing,
  resolveModelPricing,
  splitModelEffort
} from './pricing.ts'
import {
  addTokenTotals,
  bucketQuotaGroup,
  emptyTokenTotals,
  sumAllTokens,
  type DailyModelBucket,
  type PeriodKey,
  type PluginSettingsView,
  type ProviderFilter,
  type ProviderId,
  type QuotaBucket,
  type QuotaGroupId,
  type RecentModelBucket,
  type TokenTotals,
  type UsageSnapshot
} from './protocol.ts'

export const LOW_SAMPLE_QUOTA_PERCENT = 10

export interface ModelRowView {
  key: string
  provider: ProviderId
  quotaGroup: QuotaGroupId
  model: string
  displayName: string
  efforts: string[]
  tokens: TokenTotals
  totalTokens: number
  cachePercent: number
  costUsd: number | null
  estimated: boolean
  unknownPricing: boolean
  hasUnpriced: boolean
}

export interface DailyRowView {
  date: string
  totalTokens: number
  steps: number
  costUsd: number | null
  estimated: boolean
  hasUnpriced: boolean
}

export interface QuotaEquivalentView {
  quotaGroup: QuotaGroupId
  label: string
  usedPercent: number
  accountCount: number
  lowSample: boolean
  resetAdjusted: boolean
  weekTokens: number
  weekCostUsd: number | null
  weekEstimated: boolean
  equiv100Tokens: number
  equiv100CostUsd: number | null
}

export interface DailyBudgetView {
  targetUsd: number
  todayCostUsd: number
  todayPercent: number
  tone: 'success' | 'warning' | 'danger'
  periodActiveDays: number
  periodAvgDailyUsd: number | null
  daysOverBudget: number
}

export interface SummaryView {
  tokens: TokenTotals
  totalTokens: number
  cachePercent: number
  /** Суммарная стоимость оцененных моделей, либо null если все модели без тарифа (при totalTokens > 0). */
  costUsd: number | null
  /** true, если хотя бы одна учтённая модель имеет оценочный тариф (`~`). */
  estimated: boolean
  /** true, если в периоде есть модели без заданного тарифа. */
  hasUnpriced: boolean
  unpricedModelCount: number
  unpricedModels: string[]
}

export interface UsageViewModel {
  period: PeriodKey
  provider: ProviderFilter
  visibleQuotas: QuotaBucket[]
  summary: SummaryView
  models: ModelRowView[]
  daily: DailyRowView[]
  quotaEquivalents: QuotaEquivalentView[]
  hasGroupingCandidates: boolean
  budget: DailyBudgetView | null
  customPricingError: string | null
  hasAnyEnabledProvider: boolean
}

export interface BuildUsageViewOptions {
  groupModels?: boolean
}

const EFFORT_ORDER: readonly string[] = [
  'xhigh',
  'high',
  'tiered-high',
  'medium',
  'tiered-medium',
  'low',
  'tiered-low',
  'minimal'
]

function sortEfforts(efforts: Iterable<string>): string[] {
  return Array.from(efforts).sort((a, b) => {
    const ia = EFFORT_ORDER.indexOf(a)
    const ib = EFFORT_ORDER.indexOf(b)
    if (ia !== -1 && ib !== -1) return ia - ib
    if (ia !== -1) return -1
    if (ib !== -1) return 1
    return a.localeCompare(b)
  })
}

export function isProviderEnabled(provider: ProviderId, settings: PluginSettingsView): boolean {
  switch (provider) {
    case 'antigravity':
      return settings.showAntigravity
    case 'codex':
      return settings.showCodex
    case 'claude':
      return settings.showClaude
    case 'opencode':
      return settings.showOpenCode
    case 'gemini':
      return settings.showGeminiCli
  }
}

export function isProviderRelevantForUi(provider: ProviderId, snapshot: UsageSnapshot): boolean {
  if (!isProviderEnabled(provider, snapshot.settings)) return false
  if (provider === 'antigravity' || provider === 'codex' || provider === 'claude') {
    return true
  }
  const hasActiveOrErrorQuota = snapshot.quotas.some(
    (q) => q.provider === provider && (q.status === 'ok' || q.status === 'error')
  )
  if (hasActiveOrErrorQuota) return true
  const scannedFiles = snapshot.scanStats?.[provider]?.filesScanned ?? 0
  if (scannedFiles > 0) return true
  if (snapshot.dailyBuckets.some((b) => b.provider === provider)) return true
  if (snapshot.recentBuckets.some((b) => b.provider === provider)) return true
  return false
}

function matchesFilter(
  provider: ProviderId,
  filter: ProviderFilter,
  settings: PluginSettingsView
): boolean {
  if (!isProviderEnabled(provider, settings)) return false
  return filter === 'all' || filter === provider
}

function resolveScheduledBucketStartMin(bucket: QuotaBucket | undefined, nowMs: number): number {
  const weekly = bucket?.weekly
  if (weekly && weekly.resetsAt !== null && Number.isFinite(weekly.resetsAt)) {
    const windowMs = (weekly.windowMinutes > 0 ? weekly.windowMinutes : 10080) * 60_000
    const startMs = weekly.resetsAt - windowMs
    if (startMs <= nowMs) {
      return Math.floor(startMs / 3_600_000) * 60
    }
  }
  return Math.floor(startOfLocalWeekMs(nowMs) / 3_600_000) * 60
}

function resolveQuotaWeekStartMin(
  quotaGroup: QuotaGroupId,
  quotasByGroup: Map<QuotaGroupId, QuotaBucket[]>,
  nowMs: number
): number {
  const buckets = quotasByGroup.get(quotaGroup) ?? []
  const okWithWeekly = buckets.filter((b) => b.status === 'ok' && b.weekly)
  if (okWithWeekly.length === 0) {
    return Math.floor(startOfLocalWeekMs(nowMs) / 3_600_000) * 60
  }
  const active = okWithWeekly.find((b) => b.isActiveAccount) ?? okWithWeekly[0]
  return resolveScheduledBucketStartMin(active, nowMs)
}

/**
 * Layer 3 cold-start protection: when no pre-reset snapshot was cached, compare the raw
 * weekly 100% equivalent against the current 5-hour session window's 100% equivalent.
 * A 168-hour week contains only 33.6 five-hour windows; if weekly/session ratio > 25x,
 * prior tokens inside the scheduled week must have been wiped by an unscheduled reset.
 */
export function detectColdStartSessionResetAnchor(
  bucket: QuotaBucket,
  recentBuckets: readonly RecentModelBucket[],
  nowMs: number,
  customRules: ReturnType<typeof parseCustomPricing>['rules'] = []
): number | null {
  if (
    bucket.status !== 'ok' ||
    !bucket.weekly ||
    bucket.weekly.usedPercent <= 0 ||
    bucket.weekly.midWindowResetAt ||
    !bucket.session ||
    bucket.session.usedPercent < 2 ||
    bucket.session.resetsAt === null ||
    recentBuckets.length === 0
  ) {
    return null
  }

  // Iron-law window causality: right after a weekly reset inside the current 5h session,
  // weekly usage percentage cannot exceed the 5h session percentage.
  if (bucket.weekly.usedPercent > bucket.session.usedPercent) {
    return null
  }

  const group = bucketQuotaGroup(bucket)
  const weekWindowMs = (bucket.weekly.windowMinutes > 0 ? bucket.weekly.windowMinutes : 10080) * 60_000
  const weekStartMs =
    bucket.weekly.resetsAt !== null ? bucket.weekly.resetsAt - weekWindowMs : startOfLocalWeekMs(nowMs)
  const weekStartMin = Math.floor(weekStartMs / 3_600_000) * 60

  const sessWindowMs = (bucket.session.windowMinutes > 0 ? bucket.session.windowMinutes : 300) * 60_000
  const sessStartMs = bucket.session.resetsAt - sessWindowMs
  const sessStartMin = Math.floor(sessStartMs / 3_600_000) * 60

  if (sessStartMin <= weekStartMin || sessStartMs > nowMs) {
    return null
  }

  const nowMin = Math.floor(nowMs / 60_000)
  let fullWeekTokens = 0
  let sessionTokens = 0
  let fullWeekCost = 0
  let sessionCost = 0

  for (const b of recentBuckets) {
    if (b.quotaGroup !== group) continue
    if (isQuotaExemptModel(b.model)) continue
    if (b.epochMin < weekStartMin || b.epochMin > nowMin + 5) continue
    const tok = sumAllTokens(b.tokens)
    const pricing = resolveModelPricing(b.model, customRules)
    const c = calculateCost(b.tokens, pricing).costUsd ?? 0
    fullWeekTokens += tok
    fullWeekCost += c
    if (b.epochMin >= sessStartMin) {
      sessionTokens += tok
      sessionCost += c
    }
  }

  const preSessionTokens = fullWeekTokens - sessionTokens
  if (sessionTokens <= 0 || preSessionTokens <= 0) {
    return null
  }

  const rawEquivWeek = fullWeekTokens / (bucket.weekly.usedPercent / 100)
  const equivSession5h = sessionTokens / (bucket.session.usedPercent / 100)
  if (rawEquivWeek <= 25 * equivSession5h) {
    return null
  }

  if (sessionCost > 0 && fullWeekCost > 0) {
    const rawEquivWeekCost = fullWeekCost / (bucket.weekly.usedPercent / 100)
    const equivSession5hCost = sessionCost / (bucket.session.usedPercent / 100)
    if (rawEquivWeekCost <= 25 * equivSession5hCost) {
      return null
    }
  }

  return sessStartMin * 60_000
}

function cachePercentOf(tokens: TokenTotals): number {
  const promptTotal = tokens.input + tokens.cacheRead + tokens.cacheWrite
  if (promptTotal <= 0) return 0
  return (tokens.cacheRead / promptTotal) * 100
}

function computeQuotaEquivalents(
  quotas: readonly QuotaBucket[],
  recentBuckets: readonly RecentModelBucket[],
  dailyBuckets: readonly DailyModelBucket[],
  customRules: ReturnType<typeof parseCustomPricing>['rules'],
  filter: ProviderFilter,
  snapshot: UsageSnapshot,
  nowMs: number
): QuotaEquivalentView[] {
  const { settings } = snapshot
  const result: QuotaEquivalentView[] = []
  const nowMin = Math.floor(nowMs / 60_000)
  const hasRecent = recentBuckets.length > 0

  const usedBucketsByGroup = new Map<QuotaGroupId, QuotaBucket[]>()
  const okCountByGroup = new Map<QuotaGroupId, number>()
  const groupOrder: QuotaGroupId[] = []

  for (const q of quotas) {
    if (!matchesFilter(q.provider, filter, settings) || !isProviderRelevantForUi(q.provider, snapshot)) {
      continue
    }
    if (q.status !== 'ok') continue
    const group = bucketQuotaGroup(q)
    okCountByGroup.set(group, (okCountByGroup.get(group) ?? 0) + 1)
    if (!q.weekly || q.weekly.usedPercent <= 0) continue
    let list = usedBucketsByGroup.get(group)
    if (!list) {
      list = []
      usedBucketsByGroup.set(group, list)
      groupOrder.push(group)
    }
    list.push(q)
  }

  for (const group of groupOrder) {
    const groupBuckets = usedBucketsByGroup.get(group)!
    const totalUsedPercent = Math.min(
      groupBuckets.length * 100,
      groupBuckets.reduce((acc, b) => acc + (b.weekly?.usedPercent ?? 0), 0)
    )
    if (totalUsedPercent <= 0) continue

    const accountCount = Math.max(groupBuckets.length, okCountByGroup.get(group) ?? 0)

    const scheduledStarts: number[] = []
    const effectiveStarts: number[] = []
    let hadResetAnchor = false

    for (const b of groupBuckets) {
      const baseStartMin = resolveScheduledBucketStartMin(b, nowMs)
      scheduledStarts.push(baseStartMin)
      const resetMs =
        b.weekly?.midWindowResetAt ??
        detectColdStartSessionResetAnchor(b, recentBuckets, nowMs, customRules)
      if (resetMs !== null && Number.isFinite(resetMs) && resetMs <= nowMs + 5 * 60_000) {
        const resetMin = Math.floor(resetMs / 3_600_000) * 60
        if (resetMin > baseStartMin) {
          effectiveStarts.push(resetMin)
          hadResetAnchor = true
          continue
        }
      }
      effectiveStarts.push(baseStartMin)
    }

    const baseMin = Math.min(...scheduledStarts)
    const startMin = Math.min(...effectiveStarts)
    const baseDate = formatLocalDate(baseMin * 60_000)
    const startDate = formatLocalDate(startMin * 60_000)

    let weekTokens = 0
    let excludedPreResetTokens = 0
    let pricedCost = 0
    let hasPriced = false
    let estimated = false

    if (hasRecent) {
      for (const b of recentBuckets) {
        if (b.quotaGroup !== group) continue
        if (isQuotaExemptModel(b.model)) continue
        if (b.epochMin > nowMin + 5) continue
        if (b.epochMin < startMin) {
          if (hadResetAnchor && b.epochMin >= baseMin) {
            excludedPreResetTokens += sumAllTokens(b.tokens)
          }
          continue
        }
        weekTokens += sumAllTokens(b.tokens)
        const pricing = resolveModelPricing(b.model, customRules)
        const cost = calculateCost(b.tokens, pricing)
        if (cost.costUsd !== null) {
          pricedCost += cost.costUsd
          hasPriced = true
          if (cost.estimated) estimated = true
        }
      }
    } else {
      for (const b of dailyBuckets) {
        if (b.quotaGroup !== group) continue
        if (isQuotaExemptModel(b.model)) continue
        if (b.date < startDate) {
          if (hadResetAnchor && b.date >= baseDate) {
            excludedPreResetTokens += sumAllTokens(b.tokens)
          }
          continue
        }
        weekTokens += sumAllTokens(b.tokens)
        const pricing = resolveModelPricing(b.model, customRules)
        const cost = calculateCost(b.tokens, pricing)
        if (cost.costUsd !== null) {
          pricedCost += cost.costUsd
          hasPriced = true
          if (cost.estimated) estimated = true
        }
      }
    }

    if (weekTokens <= 0) continue
    const ratio = totalUsedPercent / 100
    const weekCostUsd = hasPriced ? pricedCost : null
    const primaryLabel = groupBuckets[0].label
    result.push({
      quotaGroup: group,
      label: primaryLabel,
      usedPercent: totalUsedPercent,
      accountCount,
      lowSample: totalUsedPercent < LOW_SAMPLE_QUOTA_PERCENT,
      resetAdjusted: hadResetAnchor && excludedPreResetTokens > 0,
      weekTokens,
      weekCostUsd,
      weekEstimated: estimated,
      equiv100Tokens: Math.round(weekTokens / ratio),
      equiv100CostUsd: weekCostUsd !== null && weekCostUsd > 0 ? weekCostUsd / ratio : null
    })
  }

  return result
}

export function buildUsageView(
  snapshot: UsageSnapshot,
  period: PeriodKey,
  providerFilter: ProviderFilter,
  nowMs: number,
  locale: UiLocale = 'en',
  options?: BuildUsageViewOptions
): UsageViewModel {
  const groupModels = options?.groupModels ?? false
  const { settings } = snapshot
  const customParsed = parseCustomPricing(settings.customPricingJson, locale)
  const customRules = customParsed.rules
  const customPricingError = customParsed.error ?? snapshot.customPricingError

  const hasAnyEnabledProvider =
    settings.showAntigravity ||
    settings.showCodex ||
    settings.showClaude ||
    settings.showOpenCode ||
    settings.showGeminiCli

  const visibleQuotas = snapshot.quotas.filter(
    (q) => matchesFilter(q.provider, providerFilter, settings) && isProviderRelevantForUi(q.provider, snapshot)
  )

  const quotasByGroup = new Map<QuotaGroupId, QuotaBucket[]>()
  for (const q of snapshot.quotas) {
    const group = bucketQuotaGroup(q)
    let list = quotasByGroup.get(group)
    if (!list) {
      list = []
      quotasByGroup.set(group, list)
    }
    list.push(q)
  }

  const todayIso = formatLocalDate(nowMs)
  const nowMin = Math.floor(nowMs / 60_000)

  // Выбираем источник срезов для выбранного периода
  const selectedRows: Array<{
    date: string
    provider: ProviderId
    quotaGroup: QuotaGroupId
    model: string
    tokens: TokenTotals
  }> = []

  if (period === 'quota_week' && snapshot.recentBuckets.length > 0) {
    const startMinCache = new Map<QuotaGroupId, number>()
    for (const b of snapshot.recentBuckets) {
      if (!matchesFilter(b.provider, providerFilter, settings)) continue
      let startMin = startMinCache.get(b.quotaGroup)
      if (startMin === undefined) {
        startMin = resolveQuotaWeekStartMin(b.quotaGroup, quotasByGroup, nowMs)
        startMinCache.set(b.quotaGroup, startMin)
      }
      if (b.epochMin >= startMin && b.epochMin <= nowMin + 5) {
        selectedRows.push(b)
      }
    }
  } else {
    let minDate: string | null = null
    if (period === 'today') {
      minDate = todayIso
    } else if (period === '7d') {
      minDate = shiftLocalDays(todayIso, -6)
    } else if (period === '30d') {
      minDate = shiftLocalDays(todayIso, -29)
    } else if (period === 'quota_week') {
      minDate = formatLocalDate(startOfLocalWeekMs(nowMs))
    }

    for (const b of snapshot.dailyBuckets) {
      if (!matchesFilter(b.provider, providerFilter, settings)) continue
      if (minDate !== null && b.date < minDate) continue
      selectedRows.push(b)
    }
  }

  // Агрегация: сводка, по моделям, по дням
  const summaryTokens = emptyTokenTotals()
  let summaryPricedCost = 0
  let summaryHasPriced = false
  let summaryEstimated = false
  const unpricedSet = new Set<string>()
  let hasGroupingCandidates = false
  const baseToRawModels = new Map<string, Set<string>>()

  const modelMap = new Map<
    string,
    {
      provider: ProviderId
      quotaGroup: QuotaGroupId
      model: string
      efforts: Set<string>
      tokens: TokenTotals
      pricedCost: number
      hasPriced: boolean
      estimated: boolean
      hasUnpriced: boolean
    }
  >()
  const dayMap = new Map<
    string,
    {
      totalTokens: number
      steps: number
      pricedCost: number
      hasPriced: boolean
      estimated: boolean
      hasUnpriced: boolean
    }
  >()

  for (const row of selectedRows) {
    const rowTokSum = sumAllTokens(row.tokens)
    addTokenTotals(summaryTokens, row.tokens)

    const pricing = resolveModelPricing(row.model, customRules)
    const cost = calculateCost(row.tokens, pricing)

    if (cost.costUsd !== null) {
      summaryPricedCost += cost.costUsd
      summaryHasPriced = true
      if (cost.estimated) summaryEstimated = true
    } else if (rowTokSum > 0) {
      unpricedSet.add(row.model)
    }

    const split = splitModelEffort(row.model)
    const baseGroupKey = `${row.provider}:${row.quotaGroup}:${split.baseModel}`
    if (rowTokSum > 0) {
      if (split.effort !== null) {
        hasGroupingCandidates = true
      }
      let rawSet = baseToRawModels.get(baseGroupKey)
      if (!rawSet) {
        rawSet = new Set<string>()
        baseToRawModels.set(baseGroupKey, rawSet)
      }
      rawSet.add(row.model.trim().toLowerCase())
      if (rawSet.size > 1) {
        hasGroupingCandidates = true
      }
    }

    const targetModelName = groupModels ? split.baseModel : row.model
    const modelKey = groupModels ? baseGroupKey : `${row.provider}:${row.quotaGroup}:${row.model}`
    let mEntry = modelMap.get(modelKey)
    if (!mEntry) {
      mEntry = {
        provider: row.provider,
        quotaGroup: row.quotaGroup,
        model: targetModelName,
        efforts: new Set<string>(),
        tokens: emptyTokenTotals(),
        pricedCost: 0,
        hasPriced: false,
        estimated: false,
        hasUnpriced: false
      }
      modelMap.set(modelKey, mEntry)
    }
    addTokenTotals(mEntry.tokens, row.tokens)
    if (groupModels && split.effort && rowTokSum > 0) {
      mEntry.efforts.add(split.effort)
    }
    if (cost.costUsd !== null) {
      mEntry.pricedCost += cost.costUsd
      mEntry.hasPriced = true
      if (cost.estimated) mEntry.estimated = true
    } else if (rowTokSum > 0) {
      mEntry.hasUnpriced = true
    }

    let dEntry = dayMap.get(row.date)
    if (!dEntry) {
      dEntry = {
        totalTokens: 0,
        steps: 0,
        pricedCost: 0,
        hasPriced: false,
        estimated: false,
        hasUnpriced: false
      }
      dayMap.set(row.date, dEntry)
    }
    dEntry.totalTokens += rowTokSum
    dEntry.steps += row.tokens.steps
    if (cost.costUsd !== null) {
      dEntry.pricedCost += cost.costUsd
      dEntry.hasPriced = true
      if (cost.estimated) dEntry.estimated = true
    } else if (rowTokSum > 0) {
      dEntry.hasUnpriced = true
    }
  }

  const models: ModelRowView[] = []
  for (const [key, m] of modelMap.entries()) {
    const totalTokens = sumAllTokens(m.tokens)
    if (totalTokens <= 0) continue
    models.push({
      key,
      provider: m.provider,
      quotaGroup: m.quotaGroup,
      model: m.model,
      displayName: formatModelDisplayName(m.model, locale),
      efforts: groupModels ? sortEfforts(m.efforts) : [],
      tokens: m.tokens,
      totalTokens,
      cachePercent: cachePercentOf(m.tokens),
      costUsd: m.hasPriced ? m.pricedCost : null,
      estimated: m.estimated,
      unknownPricing: !m.hasPriced,
      hasUnpriced: m.hasUnpriced
    })
  }
  models.sort((a, b) => {
    const ca = a.costUsd ?? -1
    const cb = b.costUsd ?? -1
    if (cb !== ca) return cb - ca
    return b.totalTokens - a.totalTokens
  })

  const daily: DailyRowView[] = []
  for (const [date, d] of dayMap.entries()) {
    if (d.totalTokens <= 0) continue
    daily.push({
      date,
      totalTokens: d.totalTokens,
      steps: d.steps,
      costUsd: d.hasPriced ? d.pricedCost : null,
      estimated: d.estimated,
      hasUnpriced: d.hasUnpriced
    })
  }
  daily.sort((a, b) => b.date.localeCompare(a.date))

  const totalTokens = sumAllTokens(summaryTokens)
  const unpricedModels = Array.from(unpricedSet).sort()

  const quotaEquivalents = computeQuotaEquivalents(
    snapshot.quotas,
    snapshot.recentBuckets,
    snapshot.dailyBuckets,
    customRules,
    providerFilter,
    snapshot,
    nowMs
  )

  let budget: DailyBudgetView | null = null
  if (settings.dailyBudgetUsd > 0) {
    let todayCostUsd = 0
    for (const b of snapshot.dailyBuckets) {
      if (b.date !== todayIso) continue
      if (!matchesFilter(b.provider, providerFilter, settings)) continue
      const pricing = resolveModelPricing(b.model, customRules)
      const cost = calculateCost(b.tokens, pricing)
      if (cost.costUsd !== null) {
        todayCostUsd += cost.costUsd
      }
    }
    const todayPercent = (todayCostUsd / settings.dailyBudgetUsd) * 100
    const tone: DailyBudgetView['tone'] =
      todayPercent >= 100 ? 'danger' : todayPercent >= 80 ? 'warning' : 'success'
    budget = {
      targetUsd: settings.dailyBudgetUsd,
      todayCostUsd,
      todayPercent,
      tone,
      periodActiveDays: daily.length,
      periodAvgDailyUsd: daily.length > 0 && summaryHasPriced ? summaryPricedCost / daily.length : null,
      daysOverBudget: daily.filter((d) => (d.costUsd ?? 0) > settings.dailyBudgetUsd).length
    }
  }

  return {
    period,
    provider: providerFilter,
    visibleQuotas,
    summary: {
      tokens: summaryTokens,
      totalTokens,
      cachePercent: cachePercentOf(summaryTokens),
      costUsd: summaryHasPriced ? summaryPricedCost : totalTokens === 0 ? 0 : null,
      estimated: summaryEstimated,
      hasUnpriced: unpricedModels.length > 0,
      unpricedModelCount: unpricedModels.length,
      unpricedModels
    },
    models,
    daily,
    quotaEquivalents,
    hasGroupingCandidates,
    budget,
    customPricingError,
    hasAnyEnabledProvider
  }
}
