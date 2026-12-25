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
  }
}

function matchesFilter(
  provider: ProviderId,
  filter: ProviderFilter,
  settings: PluginSettingsView
): boolean {
  if (!isProviderEnabled(provider, settings)) return false
  return filter === 'all' || filter === provider
}

function resolveQuotaWeekStartMin(
  quotaGroup: QuotaGroupId,
  quotasById: Map<QuotaGroupId, QuotaBucket>,
  nowMs: number
): number {
  const bucket = quotasById.get(quotaGroup)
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
  settings: PluginSettingsView,
  nowMs: number
): QuotaEquivalentView[] {
  const result: QuotaEquivalentView[] = []
  const nowMin = Math.floor(nowMs / 60_000)
  const quotasById = new Map<QuotaGroupId, QuotaBucket>()
  for (const q of quotas) quotasById.set(q.id, q)

  const hasRecent = recentBuckets.length > 0

  for (const q of quotas) {
    if (!matchesFilter(q.provider, filter, settings)) continue
    if (q.status !== 'ok' || !q.weekly || q.weekly.usedPercent <= 0) continue

    const startMin = resolveQuotaWeekStartMin(q.id, quotasById, nowMs)
    const startDate = formatLocalDate(startMin * 60_000)

    let weekTokens = 0
    let pricedCost = 0
    let hasPriced = false
    let estimated = false

    if (hasRecent) {
      for (const b of recentBuckets) {
        if (b.quotaGroup !== q.id) continue
        if (isQuotaExemptModel(b.model)) continue
        if (b.epochMin < startMin || b.epochMin > nowMin + 5) continue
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
        if (b.quotaGroup !== q.id) continue
        if (isQuotaExemptModel(b.model)) continue
        if (b.date < startDate) continue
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
    const ratio = q.weekly.usedPercent / 100
    const weekCostUsd = hasPriced ? pricedCost : null
    result.push({
      quotaGroup: q.id,
      label: q.label,
      usedPercent: q.weekly.usedPercent,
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
    settings.showAntigravity || settings.showCodex || settings.showClaude

  const visibleQuotas = snapshot.quotas.filter((q) =>
    matchesFilter(q.provider, providerFilter, settings)
  )

  const quotasById = new Map<QuotaGroupId, QuotaBucket>()
  for (const q of snapshot.quotas) quotasById.set(q.id, q)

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
        startMin = resolveQuotaWeekStartMin(b.quotaGroup, quotasById, nowMs)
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
      unknownPricing: !m.hasPriced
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
    settings,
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
