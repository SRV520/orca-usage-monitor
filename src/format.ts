// Shared formatting helpers for dates, token counts, USD costs and quota reset times.
// Zero node:* imports.
import { MESSAGES, type UiLocale } from './i18n.ts'
import { bucketQuotaGroup, type QuotaBucket, type QuotaGroupId } from './protocol.ts'

export function formatLocalDate(tsMs: number): string {
  const d = new Date(tsMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function formatShortDate(dateIso: string, currentYear?: number): string {
  const parts = dateIso.split('-')
  if (parts.length !== 3) return dateIso
  const [y, m, d] = parts
  if (currentYear !== undefined && Number(y) !== currentYear) {
    return `${d}.${m}.${y.slice(-2)}`
  }
  return `${d}.${m}`
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`
  return String(Math.round(n))
}

export function formatUsd(
  amount: number | null,
  estimated = false,
  locale: UiLocale = 'ru'
): string {
  if (amount === null || !Number.isFinite(amount)) {
    return MESSAGES[locale].unpricedLabel
  }
  const prefix = estimated ? '~$' : '$'
  if (amount === 0) return `${prefix}0.00`
  if (amount > 0 && amount < 0.01) {
    return `${prefix}${amount.toFixed(4)}`
  }
  return `${prefix}${amount.toFixed(2)}`
}

export function formatBudgetTarget(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0'
  return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`
}

export function formatPercent(value: number, decimals = 0): string {
  if (!Number.isFinite(value)) return '0%'
  const clamped = Math.max(0, Math.min(100, value))
  return decimals > 0 ? `${clamped.toFixed(decimals)}%` : `${Math.round(clamped)}%`
}

export function formatResetTime(
  resetsAt: number | null,
  fallbackDescription: string | null,
  nowMs: number,
  locale: UiLocale = 'ru'
): string {
  if (resetsAt !== null && Number.isFinite(resetsAt)) {
    const diffMs = resetsAt - nowMs
    if (diffMs <= 0) return MESSAGES[locale].resetSoon
    const totalMin = Math.floor(diffMs / 60_000)
    const days = Math.floor(totalMin / (60 * 24))
    const hours = Math.floor((totalMin % (60 * 24)) / 60)
    const mins = totalMin % 60
    if (locale === 'en') {
      if (days > 0) return `${days}d ${hours}h`
      if (hours > 0) return `${hours}h ${mins}m`
      return `${Math.max(1, mins)}m`
    }
    if (days > 0) return `${days}д ${hours}ч`
    if (hours > 0) return `${hours}ч ${mins}м`
    return `${Math.max(1, mins)}м`
  }
  if (fallbackDescription && fallbackDescription.trim()) {
    return fallbackDescription.trim()
  }
  return '—'
}

export function quotaBadgeLabel(group: QuotaGroupId, accountIndex?: number): string {
  let base: string
  switch (group) {
    case 'agy-gemini':
      base = 'AGY'
      break
    case 'agy-3p':
      base = 'AGY·3P'
      break
    case 'codex':
      base = 'CDX'
      break
    case 'claude':
      base = 'CLD'
      break
    case 'opencode':
      base = 'OC'
      break
    case 'gemini':
      base = 'GEM'
      break
  }
  return typeof accountIndex === 'number' && accountIndex >= 1 ? `${base} #${accountIndex}` : base
}

export function quotaBucketBadgeLabel(
  bucket: Pick<QuotaBucket, 'id' | 'quotaGroup' | 'provider' | 'accountIndex'>
): string {
  return quotaBadgeLabel(bucketQuotaGroup(bucket), bucket.accountIndex)
}

export function formatQuotaGroupTitle(group: QuotaGroupId, accountIndex?: number): string {
  const hasIdx = typeof accountIndex === 'number' && accountIndex >= 1
  switch (group) {
    case 'agy-gemini':
      return hasIdx ? `Antigravity #${accountIndex} · Gemini` : 'Antigravity · Gemini'
    case 'agy-3p':
      return hasIdx ? `Antigravity #${accountIndex} · Claude/GPT` : 'Antigravity · Claude/GPT'
    case 'codex':
      return hasIdx ? `Codex #${accountIndex}` : 'Codex'
    case 'claude':
      return hasIdx ? `Claude Code #${accountIndex}` : 'Claude Code'
    case 'opencode':
      return hasIdx ? `OpenCode Go #${accountIndex}` : 'OpenCode Go'
    case 'gemini':
      return hasIdx ? `Gemini CLI #${accountIndex}` : 'Gemini CLI'
  }
}

export function shiftLocalDays(dateIso: string, deltaDays: number): string {
  const parts = dateIso.split('-').map(Number)
  if (parts.length !== 3 || parts.some((x) => !Number.isFinite(x))) return dateIso
  const d = new Date(parts[0], parts[1] - 1, parts[2])
  d.setDate(d.getDate() + deltaDays)
  return formatLocalDate(d.getTime())
}

export function startOfLocalWeekMs(nowMs: number): number {
  const d = new Date(nowMs)
  const day = d.getDay() // 0 = Sun, 1 = Mon
  const diffToMonday = day === 0 ? -6 : 1 - day
  d.setDate(d.getDate() + diffToMonday)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
