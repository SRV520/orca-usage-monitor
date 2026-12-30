// Pure CSV and Markdown report generators for the selected period.
// Zero node:* imports: called synchronously from panel button handlers via `files.saveAs`.
import type { UsageViewModel } from './aggregator.ts'
import {
  formatBudgetTarget,
  formatLocalDate,
  formatPercent,
  formatTokens,
  formatUsd
} from './format.ts'
import { MESSAGES, type UiLocale } from './i18n.ts'
import type { UsageSnapshot } from './protocol.ts'

export interface ExportFilePayload {
  filename: string
  content: string
}

function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return ''
  const str = String(value)
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function formatCsvCost(costUsd: number | null): string {
  if (costUsd === null || !Number.isFinite(costUsd)) return ''
  return costUsd.toFixed(6)
}

function formatCsvCostPartial(costUsd: number | null, hasUnpriced: boolean): string {
  return costUsd !== null && hasUnpriced ? 'true' : 'false'
}

function reportDateIso(snapshot: UsageSnapshot): string {
  return formatLocalDate(snapshot.updatedAt > 0 ? snapshot.updatedAt : Date.now())
}

export function buildCsvExport(
  view: UsageViewModel,
  snapshot: UsageSnapshot,
  _locale: UiLocale
): ExportFilePayload {
  const dateIso = reportDateIso(snapshot)
  const lines: string[] = [
    [
      'section',
      'date',
      'provider',
      'quota_group',
      'model',
      'efforts',
      'steps',
      'input_tokens',
      'cache_read_tokens',
      'cache_write_tokens',
      'output_tokens',
      'reasoning_tokens',
      'total_tokens',
      'cache_percent',
      'cost_usd',
      'cost_partial'
    ].join(',')
  ]

  for (const d of view.daily) {
    lines.push(
      [
        'daily',
        d.date,
        '',
        '',
        '',
        '',
        d.steps,
        '',
        '',
        '',
        '',
        '',
        d.totalTokens,
        '',
        formatCsvCost(d.costUsd),
        formatCsvCostPartial(d.costUsd, d.hasUnpriced)
      ]
        .map(csvCell)
        .join(',')
    )
  }

  for (const m of view.models) {
    lines.push(
      [
        'model',
        '',
        m.provider,
        m.quotaGroup,
        m.model,
        m.efforts.join(' '),
        m.tokens.steps,
        m.tokens.input,
        m.tokens.cacheRead,
        m.tokens.cacheWrite,
        m.tokens.output,
        m.tokens.reasoning,
        m.totalTokens,
        m.cachePercent.toFixed(2),
        formatCsvCost(m.costUsd),
        formatCsvCostPartial(m.costUsd, m.hasUnpriced)
      ]
        .map(csvCell)
        .join(',')
    )
  }

  const s = view.summary
  lines.push(
    [
      'summary',
      '',
      view.provider,
      '',
      'total',
      '',
      s.tokens.steps,
      s.tokens.input,
      s.tokens.cacheRead,
      s.tokens.cacheWrite,
      s.tokens.output,
      s.tokens.reasoning,
      s.totalTokens,
      s.cachePercent.toFixed(2),
      formatCsvCost(s.costUsd),
      formatCsvCostPartial(s.costUsd, s.hasUnpriced)
    ]
      .map(csvCell)
      .join(',')
  )

  return {
    filename: `usage-${view.period}-${dateIso}.csv`,
    content: `\uFEFF${lines.join('\r\n')}\r\n`
  }
}

export function buildMarkdownExport(
  view: UsageViewModel,
  snapshot: UsageSnapshot,
  locale: UiLocale
): ExportFilePayload {
  const t = MESSAGES[locale]
  const dateIso = reportDateIso(snapshot)
  const s = view.summary

  const lines: string[] = [
    `# ${t.panelTitle} (${t.periods[view.period]} · ${t.providers[view.provider]})`,
    '',
    `- **${locale === 'ru' ? 'Дата среза' : 'Report date'}:** ${dateIso}`,
    `- **${t.totalTokens}:** ${formatTokens(s.totalTokens)} (${s.tokens.steps} ${t.stepsShort})`,
    `- **${t.apiCost}:** ${formatUsd(s.costUsd, s.estimated, locale)}${s.costUsd !== null && s.hasUnpriced ? '*' : ''}`,
    `- **${t.newInput}:** ${formatTokens(s.tokens.input)}${s.tokens.cacheWrite > 0 ? ` (${t.cacheWritePrefix}: ${formatTokens(s.tokens.cacheWrite)})` : ''}`,
    `- **${t.cacheRead}:** ${formatTokens(s.tokens.cacheRead)} (${formatPercent(s.cachePercent, 1)})`,
    `- **${t.outputLabel}:** ${formatTokens(s.tokens.output)}${s.tokens.reasoning > 0 ? t.thinkingPart(formatTokens(s.tokens.reasoning)) : ''}`
  ]

  if (view.budget) {
    lines.push(
      `- **${t.dailyBudgetTodayLabel}:** ${formatUsd(view.budget.todayCostUsd, false, locale)} / ${formatBudgetTarget(view.budget.targetUsd)} (${formatPercent(view.budget.todayPercent)})`
    )
    if (view.budget.periodAvgDailyUsd !== null && view.period !== 'today') {
      lines.push(
        `- **${t.dailyBudgetAvgLabel(formatUsd(view.budget.periodAvgDailyUsd, false, locale))}**${view.budget.daysOverBudget > 0 ? ` (${t.dailyBudgetDaysOver(view.budget.daysOverBudget, view.budget.periodActiveDays)})` : ''}`
      )
    }
  }

  if (s.hasUnpriced) {
    lines.push(
      '',
      `> **${t.unpricedCalloutTitle}:** ${t.unpricedCalloutBody(
        s.unpricedModelCount,
        s.unpricedModels.slice(0, 4).join(', '),
        s.unpricedModels.length > 4
      )}`
    )
  }

  if (view.visibleQuotas.length > 0) {
    lines.push('', `## ${t.limitsHeading}`, '')
    for (const q of view.visibleQuotas) {
      if (q.status === 'ok') {
        const parts: string[] = []
        if (q.session) parts.push(`${t.window5h}: ${formatPercent(q.session.usedPercent)}`)
        if (q.weekly) parts.push(`${t.windowWeek}: ${formatPercent(q.weekly.usedPercent)}`)
        lines.push(`- **${q.label}:** ${parts.join(' · ') || 'ok'}`)
      } else {
        const statusText =
          q.status === 'disconnected'
            ? t.notConnected
            : q.status === 'error'
              ? t.errorLabel
              : t.noData
        lines.push(`- **${q.label}:** ${statusText}`)
      }
    }
  }

  lines.push('', `## ${t.byModelHeading}`, '')
  if (view.models.length === 0) {
    lines.push(`_${t.noUsageTitle}_`)
  } else {
    lines.push(
      `| ${locale === 'ru' ? 'Модель' : 'Model'} | ${locale === 'ru' ? 'Провайдер' : 'Provider'} | ${t.colTokens} | ${t.modelInShort} | ${t.modelCacheShort} | ${t.modelOutShort} | ${t.stepsShort} | ${t.colCost} |`,
      '|---|---|---:|---:|---:|---:|---:|---:|'
    )
    for (const m of view.models) {
      const name = m.efforts.length > 0 ? `${m.displayName} (${m.efforts.join(' · ')})` : m.displayName
      lines.push(
        `| ${name} | ${m.quotaGroup} | ${formatTokens(m.totalTokens)} | ${formatTokens(m.tokens.input)} | ${formatTokens(m.tokens.cacheRead)} | ${formatTokens(m.tokens.output)} | ${m.tokens.steps} | ${formatUsd(m.costUsd, m.estimated, locale)}${m.costUsd !== null && m.hasUnpriced ? '*' : ''} |`
      )
    }
  }

  lines.push('', `## ${t.byDayHeading}`, '')
  if (view.daily.length === 0) {
    lines.push(`_${t.emptyTable}_`)
  } else {
    lines.push(
      `| ${t.colDate} | ${t.colTokens} | ${t.stepsShort} | ${t.colCost} |`,
      '|---|---:|---:|---:|'
    )
    for (const d of view.daily) {
      const costText =
        d.costUsd === null
          ? t.unpricedTableShort
          : `${formatUsd(d.costUsd, d.estimated, locale)}${d.hasUnpriced ? '*' : ''}`
      lines.push(`| ${d.date} | ${formatTokens(d.totalTokens)} | ${d.steps} | ${costText} |`)
    }
  }

  return {
    filename: `usage-${view.period}-${dateIso}.md`,
    content: `${lines.join('\n')}\n`
  }
}
