// Reads live quotas via local `orca account list --json` and caches the last good result in orca.storage.
// Personal identifiers (email, accountId, providerAccountId, subject) are intentionally stripped.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { StorageApi } from 'orca'
import { formatQuotaGroupTitle } from './format.ts'
import { formatQuotaErrorText, type UiLocale } from './i18n.ts'
import type {
  ProviderId,
  QuotaBucket,
  QuotaErrorKind,
  QuotaGroupId,
  QuotaStatus,
  QuotaWindow
} from './protocol.ts'

const QUOTAS_STORAGE_KEY = 'quotas:v1'
export const QUOTA_RESETS_STORAGE_KEY = 'quotaResets:v2'
const DEFAULT_CLI_TIMEOUT_MS = 30_000
const DEFAULT_RETRY_DELAYS_MS = [3_000, 8_000] as const
const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024

export interface PersistedWeeklyResetTracker {
  peakUsedPercent: number
  lastUsedPercent: number
  lastOkAt: number
  resetsAt: number | null
  midWindowResetAt: number | null
  preDropAnchorAt?: number | null
  preDropPeakPercent?: number | null
}

export interface QuotasResult {
  quotas: QuotaBucket[]
  updatedAt: number
  error: string | null
  errorKind?: QuotaErrorKind | null
  detail?: string | null
  warmingProviders?: readonly QuotaBucket['provider'][]
}

const WARMUP_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000

export async function persistQuotasSnapshot(
  storage: StorageApi,
  quotas: readonly QuotaBucket[],
  updatedAt: number
): Promise<void> {
  await storage.set(QUOTAS_STORAGE_KEY, JSON.stringify({ updatedAt, quotas }))
}

/**
 * During Orca cold-boot warmup, `orca account list --json` can return `ok: true`
 * while one provider still has `{ status: 'unavailable', updatedAt: 0, error: null }`.
 * Preserve recent `'ok'` cached buckets for those providers and report them for follow-up polling.
 */
export function mergeWarmupQuotas(
  fresh: readonly QuotaBucket[],
  cached: readonly QuotaBucket[] | null,
  nowMs: number,
  warmingOptionalProviders: readonly ProviderId[] = []
): { quotas: QuotaBucket[]; warmingProviders: ProviderId[] } {
  const cachedById = new Map<string, QuotaBucket>()
  for (const c of cached ?? []) {
    cachedById.set(c.id, c)
  }
  const warmingSet = new Set<ProviderId>()
  const quotas: QuotaBucket[] = fresh.map((b) => {
    if (b.updatedAt === 0 && b.error === null && b.status !== 'ok') {
      warmingSet.add(b.provider)
      const prev = cachedById.get(b.id)
      if (
        prev &&
        prev.status === 'ok' &&
        (prev.updatedAt <= 0 || nowMs - prev.updatedAt <= WARMUP_CACHE_MAX_AGE_MS)
      ) {
        return prev
      }
    }
    return b
  })

  for (const optProvider of warmingOptionalProviders) {
    if (quotas.some((q) => q.provider === optProvider)) continue
    const recentCached = (cached ?? []).filter(
      (c) =>
        c.provider === optProvider &&
        c.status === 'ok' &&
        (c.updatedAt <= 0 || nowMs - c.updatedAt <= WARMUP_CACHE_MAX_AGE_MS)
    )
    if (recentCached.length > 0) {
      quotas.push(...recentCached)
      warmingSet.add(optProvider)
    }
  }

  return { quotas, warmingProviders: Array.from(warmingSet) }
}

export async function readResetTrackers(
  storage: StorageApi
): Promise<Record<string, PersistedWeeklyResetTracker>> {
  try {
    const raw = await storage.get(QUOTA_RESETS_STORAGE_KEY)
    if (typeof raw !== 'string' || !raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!isObject(parsed)) return {}
    const out: Record<string, PersistedWeeklyResetTracker> = {}
    for (const [id, entry] of Object.entries(parsed)) {
      if (!isObject(entry)) continue
      const peak = toFiniteNumber(entry.peakUsedPercent)
      const last = toFiniteNumber(entry.lastUsedPercent)
      if (peak === null || last === null) continue
      out[id] = {
        peakUsedPercent: Math.max(0, Math.min(100, peak)),
        lastUsedPercent: Math.max(0, Math.min(100, last)),
        lastOkAt: toFiniteNumber(entry.lastOkAt) ?? 0,
        resetsAt: toFiniteNumber(entry.resetsAt),
        midWindowResetAt: toFiniteNumber(entry.midWindowResetAt),
        preDropAnchorAt: toFiniteNumber(entry.preDropAnchorAt),
        preDropPeakPercent: toFiniteNumber(entry.preDropPeakPercent)
      }
    }
    return out
  } catch {
    return {}
  }
}

export async function writeResetTrackers(
  storage: StorageApi,
  trackers: Record<string, PersistedWeeklyResetTracker>
): Promise<void> {
  await storage.set(QUOTA_RESETS_STORAGE_KEY, JSON.stringify(trackers))
}

export async function recordColdStartResetAnchor(
  storage: StorageApi,
  bucketId: string,
  bucket: QuotaBucket,
  anchorMs: number,
  nowMs: number
): Promise<void> {
  const trackers = await readResetTrackers(storage)
  const prev = trackers[bucketId]
  const used = bucket.weekly?.usedPercent ?? prev?.lastUsedPercent ?? 0
  const resetsAt = bucket.weekly?.resetsAt ?? prev?.resetsAt ?? null
  trackers[bucketId] = {
    peakUsedPercent: Math.max(prev?.peakUsedPercent ?? 0, used),
    lastUsedPercent: used,
    lastOkAt: bucket.updatedAt > 0 ? bucket.updatedAt : nowMs,
    resetsAt,
    midWindowResetAt: anchorMs,
    preDropAnchorAt: null,
    preDropPeakPercent: null
  }
  await writeResetTrackers(storage, trackers)
}

/**
 * Maintains durable per-bucket weekly reset state independently of transient `quotas:v1`
 * errors or wake-from-sleep gaps. Handles scheduled rollovers, sharp mid-window drops,
 * transient 0% glitch rebounds, and zero-usage anchoring without losing prior valid anchors.
 */
export function updateWeeklyResetTrackers(
  fresh: readonly QuotaBucket[],
  prevTrackers: Record<string, PersistedWeeklyResetTracker>,
  nowMs: number
): { quotas: QuotaBucket[]; trackers: Record<string, PersistedWeeklyResetTracker> } {
  const trackers: Record<string, PersistedWeeklyResetTracker> = { ...prevTrackers }

  const quotas = fresh.map((b) => {
    // Never delete or clear durable reset trackers during transient CLI/network errors.
    if (b.status !== 'ok' || !b.weekly) return b

    const curr = b.weekly
    const prev = trackers[b.id]
    const windowMs = (curr.windowMinutes > 0 ? curr.windowMinutes : 10080) * 60_000
    const scheduledStartMs = curr.resetsAt !== null ? curr.resetsAt - windowMs : null

    // Scheduled rollover into a new weekly cycle clears any mid-window reset anchor.
    const scheduledRollover =
      prev !== undefined &&
      ((prev.resetsAt !== null &&
        curr.resetsAt !== null &&
        curr.resetsAt - prev.resetsAt > 6 * 3_600_000) ||
        (prev.resetsAt !== null &&
          nowMs >= prev.resetsAt &&
          (curr.resetsAt === null || curr.resetsAt > prev.resetsAt)))

    if (scheduledRollover) {
      trackers[b.id] = {
        peakUsedPercent: curr.usedPercent,
        lastUsedPercent: curr.usedPercent,
        lastOkAt: nowMs,
        resetsAt: curr.resetsAt,
        midWindowResetAt: null,
        preDropAnchorAt: null,
        preDropPeakPercent: null
      }
      return {
        ...b,
        weekly: {
          ...curr,
          midWindowResetAt: null
        }
      }
    }

    // Transient-glitch rebound: jumping straight back to >= preDropPeakPercent while
    // weekly > session + 5 restores the anchor from before the bogus 0% reading.
    const isReboundJump =
      prev !== undefined &&
      typeof prev.preDropPeakPercent === 'number' &&
      curr.usedPercent >= prev.preDropPeakPercent &&
      (!b.session || curr.usedPercent > b.session.usedPercent + 5) &&
      (prev.lastUsedPercent <= 5 ||
        (curr.usedPercent - prev.lastUsedPercent >= 15 && nowMs - prev.lastOkAt <= 2 * 3_600_000))

    if (isReboundJump) {
      const restoredAnchor =
        prev.preDropAnchorAt &&
        (scheduledStartMs === null || prev.preDropAnchorAt > scheduledStartMs)
          ? prev.preDropAnchorAt
          : null
      trackers[b.id] = {
        peakUsedPercent: Math.max(prev.preDropPeakPercent!, curr.usedPercent),
        lastUsedPercent: curr.usedPercent,
        lastOkAt: nowMs,
        resetsAt: curr.resetsAt,
        midWindowResetAt: restoredAnchor,
        preDropAnchorAt: null,
        preDropPeakPercent: null
      }
      return {
        ...b,
        weekly: {
          ...curr,
          midWindowResetAt: restoredAnchor
        }
      }
    }

    // Sharp mid-window drop inside the same scheduled weekly cycle.
    const refPct = prev ? Math.max(prev.lastUsedPercent, prev.peakUsedPercent) : 0
    const sharpDrop =
      prev !== undefined &&
      ((refPct >= 10 && refPct - curr.usedPercent >= 10) ||
        (refPct >= 5 && curr.usedPercent <= 2 && refPct - curr.usedPercent >= 5))

    if (sharpDrop) {
      let sessStartMs: number | null = null
      if (b.session && b.session.resetsAt !== null && curr.usedPercent <= b.session.usedPercent) {
        const sessWindowMs = (b.session.windowMinutes > 0 ? b.session.windowMinutes : 300) * 60_000
        sessStartMs = Math.floor((b.session.resetsAt - sessWindowMs) / 3_600_000) * 3_600_000
      }
      const rawResetAt =
        curr.usedPercent === 0
          ? nowMs
          : prev.lastOkAt > 0 && prev.lastOkAt < nowMs && nowMs - prev.lastOkAt <= 2 * 3_600_000
            ? prev.lastOkAt
            : (sessStartMs ?? Math.floor(nowMs / 3_600_000) * 3_600_000)
      const midWindowResetAt =
        scheduledStartMs !== null ? Math.max(scheduledStartMs, rawResetAt) : rawResetAt

      trackers[b.id] = {
        peakUsedPercent: curr.usedPercent,
        lastUsedPercent: curr.usedPercent,
        lastOkAt: nowMs,
        resetsAt: curr.resetsAt,
        midWindowResetAt,
        preDropAnchorAt: prev.midWindowResetAt,
        preDropPeakPercent: refPct
      }
      return {
        ...b,
        weekly: {
          ...curr,
          midWindowResetAt
        }
      }
    }

    // Zero-usage anchor ONLY when no positive peak has been observed in this cycle yet.
    if (
      curr.usedPercent === 0 &&
      (!prev || prev.peakUsedPercent === 0) &&
      scheduledStartMs !== null &&
      nowMs - scheduledStartMs > 2 * 3_600_000
    ) {
      const zeroAnchor = Math.max(scheduledStartMs, Math.floor(nowMs / 3_600_000) * 3_600_000)
      trackers[b.id] = {
        peakUsedPercent: 0,
        lastUsedPercent: 0,
        lastOkAt: nowMs,
        resetsAt: curr.resetsAt,
        midWindowResetAt: zeroAnchor,
        preDropAnchorAt: null,
        preDropPeakPercent: null
      }
      return {
        ...b,
        weekly: {
          ...curr,
          midWindowResetAt: zeroAnchor
        }
      }
    }

    // Normal monotonic progress: never import a bogus legacy anchor where weekly > session.
    const existingAnchor =
      prev?.midWindowResetAt &&
      (scheduledStartMs === null || prev.midWindowResetAt > scheduledStartMs)
        ? prev.midWindowResetAt
        : !prev &&
            curr.midWindowResetAt &&
            (scheduledStartMs === null || curr.midWindowResetAt > scheduledStartMs) &&
            (!b.session || curr.usedPercent <= b.session.usedPercent)
          ? curr.midWindowResetAt
          : null

    const confirmedPostResetGrowth =
      prev !== undefined &&
      typeof prev.preDropPeakPercent === 'number' &&
      curr.usedPercent > prev.lastUsedPercent &&
      curr.usedPercent >= 10 &&
      curr.usedPercent < prev.preDropPeakPercent

    trackers[b.id] = {
      peakUsedPercent: Math.max(prev?.peakUsedPercent ?? 0, curr.usedPercent),
      lastUsedPercent: curr.usedPercent,
      lastOkAt: nowMs,
      resetsAt: curr.resetsAt,
      midWindowResetAt: existingAnchor,
      preDropAnchorAt: confirmedPostResetGrowth ? null : (prev?.preDropAnchorAt ?? null),
      preDropPeakPercent: confirmedPostResetGrowth ? null : (prev?.preDropPeakPercent ?? null)
    }

    return {
      ...b,
      weekly: {
        ...curr,
        midWindowResetAt: existingAnchor
      }
    }
  })

  return { quotas, trackers }
}

/**
 * Convenience wrapper keeping direct bucket-to-bucket comparisons pure for tests.
 */
export function applyMidWindowResetTracking(
  fresh: readonly QuotaBucket[],
  prev: readonly QuotaBucket[] | null,
  nowMs: number
): QuotaBucket[] {
  const prevTrackers: Record<string, PersistedWeeklyResetTracker> = {}
  for (const p of prev ?? []) {
    if (p.status !== 'ok' || !p.weekly) continue
    prevTrackers[p.id] = {
      peakUsedPercent: p.weekly.usedPercent,
      lastUsedPercent: p.weekly.usedPercent,
      lastOkAt: p.updatedAt,
      resetsAt: p.weekly.resetsAt,
      midWindowResetAt: p.weekly.midWindowResetAt ?? null,
      preDropAnchorAt: null,
      preDropPeakPercent: null
    }
  }
  return updateWeeklyResetTrackers(fresh, prevTrackers, nowMs).quotas
}

export interface FetchQuotasOptions {
  timeoutMs?: number
  retryDelaysMs?: readonly number[]
  locale?: UiLocale
  runner?: (bin: string, timeoutMs: number) => Promise<string>
}

export function sanitizeCliErrorMessage(raw: string): string {
  if (!raw) return ''
  let s = raw
    .replace(/^Command failed:\s*[\s\S]*?(?:account\s+list(?:\s+--json)?)(?=\s|$|:)/i, '')
    .replace(/^Command failed:\s*/i, '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '')
    .replace(/[A-Za-z]:\\[^\s)'"]+/g, '')
    .replace(/\\\\[^\s)'"]+/g, '')
    .replace(/(?:\/Users|\/home|\/opt|\/usr|\/Applications|\/var|\/tmp)\/[^\s)'"]+/g, '')
    .replace(/\baccount\s+list(?:\s+--json)?\b/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/^[:;,.\-—\s]+|[:;,.\-—\s]+$/g, '')
    .trim()
  if (s.length > 160) {
    s = `${s.slice(0, 157)}...`
  }
  return s
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function toFiniteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function parseWindow(raw: unknown, fallbackMinutes: number): QuotaWindow | null {
  if (!isObject(raw)) return null
  const used = toFiniteNumber(raw.usedPercent)
  if (used === null) return null
  const windowMinutes = toFiniteNumber(raw.windowMinutes) ?? fallbackMinutes
  const resetsAt = toFiniteNumber(raw.resetsAt)
  const resetDescription =
    typeof raw.resetDescription === 'string' && raw.resetDescription.trim()
      ? raw.resetDescription.trim()
      : null
  return {
    usedPercent: Math.max(0, Math.min(100, used)),
    windowMinutes: windowMinutes > 0 ? windowMinutes : fallbackMinutes,
    resetsAt,
    resetDescription
  }
}

function sanitizeProviderError(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = sanitizeCliErrorMessage(raw)
  return cleaned || null
}

function makeEmptyBucket(
  id: QuotaGroupId,
  provider: QuotaBucket['provider'],
  shortLabel: string,
  status: QuotaStatus,
  updatedAt: number,
  error: string | null = null
): QuotaBucket {
  return {
    id,
    quotaGroup: id,
    provider,
    label: formatQuotaGroupTitle(id),
    shortLabel,
    status,
    session: null,
    weekly: null,
    updatedAt,
    error
  }
}

export function createDefaultQuotas(nowMs = 0): QuotaBucket[] {
  return [
    makeEmptyBucket('agy-gemini', 'antigravity', 'AGY Gemini', 'unavailable', nowMs),
    makeEmptyBucket('agy-3p', 'antigravity', 'AGY Claude/GPT', 'unavailable', nowMs),
    makeEmptyBucket('codex', 'codex', 'Codex', 'unavailable', nowMs),
    makeEmptyBucket('claude', 'claude', 'Claude Code', 'disconnected', nowMs)
  ]
}

function extractReadingAccountId(rl: Record<string, unknown> | null): string | null {
  if (!rl || !isObject(rl.usageMetadata)) return null
  const reading = isObject(rl.usageMetadata.readingAccount)
    ? rl.usageMetadata.readingAccount
    : null
  if (reading && typeof reading.accountId === 'string' && reading.accountId.trim()) {
    return reading.accountId.trim()
  }
  const attempted = isObject(rl.usageMetadata.attemptedAccount)
    ? rl.usageMetadata.attemptedAccount
    : null
  if (attempted && typeof attempted.accountId === 'string' && attempted.accountId.trim()) {
    return attempted.accountId.trim()
  }
  return null
}

function parseAntigravityRateLimits(
  agy: Record<string, unknown> | null,
  nowMs: number,
  accountIndex?: number,
  isActiveAccount?: boolean
): QuotaBucket[] {
  const agyUpdatedAt = agy ? toFiniteNumber(agy.updatedAt) ?? nowMs : nowMs
  const agyRawStatus = agy && typeof agy.status === 'string' ? agy.status : 'unavailable'
  const agyError = agy ? sanitizeProviderError(agy.error) : null

  const agyBuckets = agy && Array.isArray(agy.buckets) ? agy.buckets : []
  const byBucketId = new Map<string, Record<string, unknown>>()
  for (const item of agyBuckets) {
    if (isObject(item) && typeof item.id === 'string') {
      byBucketId.set(item.id, item)
    }
  }

  const gemini5h = parseWindow(byBucketId.get('gemini-5h'), 300) ?? parseWindow(agy?.session, 300)
  const geminiWeekly =
    parseWindow(byBucketId.get('gemini-weekly'), 10080) ?? parseWindow(agy?.weekly, 10080)
  const agyGeminiStatus: QuotaStatus =
    agyRawStatus === 'ok' && (gemini5h || geminiWeekly)
      ? 'ok'
      : agyRawStatus === 'error'
        ? 'error'
        : 'unavailable'

  const thirdParty5h = parseWindow(byBucketId.get('3p-5h'), 300)
  const thirdPartyWeekly = parseWindow(byBucketId.get('3p-weekly'), 10080)
  const agy3pStatus: QuotaStatus =
    agyRawStatus === 'ok' && (thirdParty5h || thirdPartyWeekly)
      ? 'ok'
      : agyRawStatus === 'error'
        ? 'error'
        : 'unavailable'

  const suffix = accountIndex && accountIndex >= 2 ? `:${accountIndex}` : ''
  const idxFields =
    accountIndex !== undefined
      ? { accountIndex, isActiveAccount: Boolean(isActiveAccount) }
      : {}

  return [
    {
      id: `agy-gemini${suffix}`,
      quotaGroup: 'agy-gemini',
      provider: 'antigravity',
      label: formatQuotaGroupTitle('agy-gemini', accountIndex),
      shortLabel: accountIndex ? `AGY #${accountIndex} Gemini` : 'AGY Gemini',
      ...idxFields,
      status: agyGeminiStatus,
      session: gemini5h,
      weekly: geminiWeekly,
      updatedAt: agyUpdatedAt,
      error: agyGeminiStatus === 'ok' ? null : agyError
    },
    {
      id: `agy-3p${suffix}`,
      quotaGroup: 'agy-3p',
      provider: 'antigravity',
      label: formatQuotaGroupTitle('agy-3p', accountIndex),
      shortLabel: accountIndex ? `AGY #${accountIndex} Claude/GPT` : 'AGY Claude/GPT',
      ...idxFields,
      status: agy3pStatus,
      session: thirdParty5h,
      weekly: thirdPartyWeekly,
      updatedAt: agyUpdatedAt,
      error: agy3pStatus === 'ok' ? null : agyError
    }
  ]
}

function parseCodexRateLimits(
  codex: Record<string, unknown> | null,
  fallbackUpdatedAt: number,
  accountIndex?: number,
  isActiveAccount?: boolean
): QuotaBucket {
  const codexUpdatedAt = codex ? toFiniteNumber(codex.updatedAt) ?? fallbackUpdatedAt : fallbackUpdatedAt
  const codexSession = parseWindow(codex?.session, 300)
  const codexWeekly = parseWindow(codex?.weekly, 10080)
  const codexRawStatus = codex && typeof codex.status === 'string' ? codex.status : 'unavailable'
  const codexError = codex ? sanitizeProviderError(codex.error) : null
  const codexStatus: QuotaStatus =
    codexRawStatus === 'ok' && (codexSession || codexWeekly)
      ? 'ok'
      : codexRawStatus === 'error'
        ? 'error'
        : 'unavailable'

  const suffix = accountIndex && accountIndex >= 2 ? `:${accountIndex}` : ''
  const idxFields =
    accountIndex !== undefined
      ? { accountIndex, isActiveAccount: Boolean(isActiveAccount) }
      : {}

  return {
    id: `codex${suffix}`,
    quotaGroup: 'codex',
    provider: 'codex',
    label: formatQuotaGroupTitle('codex', accountIndex),
    shortLabel: accountIndex ? `Codex #${accountIndex}` : 'Codex',
    ...idxFields,
    status: codexStatus,
    session: codexSession,
    weekly: codexWeekly,
    updatedAt: codexUpdatedAt,
    error: codexStatus === 'ok' ? null : codexError
  }
}

function parseClaudeRateLimits(
  claude: Record<string, unknown> | null,
  fallbackUpdatedAt: number,
  accountIndex?: number,
  isActiveAccount?: boolean
): QuotaBucket {
  const claudeUpdatedAt = claude
    ? toFiniteNumber(claude.updatedAt) ?? fallbackUpdatedAt
    : fallbackUpdatedAt
  const claudeSession = parseWindow(claude?.session, 300)
  const claudeWeekly = parseWindow(claude?.weekly, 10080)
  const claudeRawStatus =
    claude && typeof claude.status === 'string' ? claude.status : 'unavailable'
  const claudeMeta = claude && isObject(claude.usageMetadata) ? claude.usageMetadata : null
  const claudeFailureKind =
    claudeMeta && typeof claudeMeta.failureKind === 'string' ? claudeMeta.failureKind : ''

  let claudeStatus: QuotaStatus
  let claudeError: string | null = null
  if (claudeRawStatus === 'ok' && (claudeSession || claudeWeekly)) {
    claudeStatus = 'ok'
  } else if (
    claudeFailureKind === 'missing-credentials' ||
    claudeRawStatus === 'unavailable' ||
    (claude && typeof claude.error === 'string' && /sign in/i.test(claude.error))
  ) {
    claudeStatus = 'disconnected'
    claudeError = null
  } else if (claudeRawStatus === 'error') {
    claudeStatus = 'error'
    claudeError = sanitizeProviderError(claude?.error) ?? 'Failed to read Claude Code quota.'
  } else {
    claudeStatus = 'disconnected'
  }

  const suffix = accountIndex && accountIndex >= 2 ? `:${accountIndex}` : ''
  const idxFields =
    accountIndex !== undefined
      ? { accountIndex, isActiveAccount: Boolean(isActiveAccount) }
      : {}

  return {
    id: `claude${suffix}`,
    quotaGroup: 'claude',
    provider: 'claude',
    label: formatQuotaGroupTitle('claude', accountIndex),
    shortLabel: accountIndex ? `Claude #${accountIndex}` : 'Claude Code',
    ...idxFields,
    status: claudeStatus,
    session: claudeSession,
    weekly: claudeWeekly,
    updatedAt: claudeUpdatedAt,
    error: claudeError
  }
}

function parseAccountListWithWarmup(
  rawJson: string,
  nowMs: number
): { quotas: QuotaBucket[]; warmingOptionalProviders: ProviderId[] } {
  let root: unknown
  try {
    root = JSON.parse(rawJson)
  } catch (err) {
    throw new Error(
      `Failed to parse orca account list --json: ${err instanceof Error ? err.message : String(err)}`
    )
  }

  if (!isObject(root) || root.ok === false) {
    const errMsg =
      isObject(root) && isObject(root.error) && typeof root.error.message === 'string'
        ? root.error.message
        : 'orca account list returned an error.'
    throw new Error(errMsg)
  }

  const result = isObject(root.result) ? root.result : null
  const rateLimits = result && isObject(result.rateLimits) ? result.rateLimits : null
  if (!rateLimits) {
    throw new Error('Missing result.rateLimits in orca account list --json response.')
  }

  const quotas: QuotaBucket[] = []
  const warmingOptionalProviders: ProviderId[] = []

  // 1. Antigravity (single or multi-account via rateLimits.antigravityAccounts)
  const agy = isObject(rateLimits.antigravity) ? rateLimits.antigravity : null
  const agyAccounts = Array.isArray(rateLimits.antigravityAccounts)
    ? rateLimits.antigravityAccounts.filter(isObject)
    : []

  if (agyAccounts.length >= 2) {
    const ordered = [...agyAccounts].sort((a, b) => {
      const rank = (e: Record<string, unknown>) => (e.active === true ? 0 : e.selected === true ? 1 : 2)
      return rank(a) - rank(b)
    })
    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i]
      const accIdx = i + 1
      const isActive = Boolean(entry.active)
      const entryRl = isObject(entry.rateLimits) ? entry.rateLimits : null
      let chosenRl = entryRl
      if (i === 0 && isActive && agy) {
        if (!entryRl) {
          chosenRl = agy
        } else {
          const topTs = toFiniteNumber(agy.updatedAt) ?? 0
          const entryTs = toFiniteNumber(entryRl.updatedAt) ?? 0
          if (topTs >= entryTs) chosenRl = agy
        }
      }
      if (!chosenRl) {
        quotas.push({
          id: `agy-gemini:${accIdx}`,
          quotaGroup: 'agy-gemini',
          provider: 'antigravity',
          label: `Antigravity #${accIdx}`,
          shortLabel: `AGY #${accIdx}`,
          accountIndex: accIdx,
          isActiveAccount: isActive,
          status: 'unavailable',
          session: null,
          weekly: null,
          updatedAt: nowMs,
          error: null
        })
      } else {
        quotas.push(...parseAntigravityRateLimits(chosenRl, nowMs, accIdx, isActive))
      }
    }
  } else {
    quotas.push(...parseAntigravityRateLimits(agy, nowMs))
  }

  // 2. Codex (single or multi-account via rateLimits.inactiveCodexAccounts)
  const codex = isObject(rateLimits.codex) ? rateLimits.codex : null
  const activeCodexId = extractReadingAccountId(codex)
  const rawInactiveCodex = Array.isArray(rateLimits.inactiveCodexAccounts)
    ? rateLimits.inactiveCodexAccounts.filter(isObject)
    : []
  const inactiveCodex = rawInactiveCodex.filter((item) => {
    const id = typeof item.accountId === 'string' ? item.accountId.trim() : ''
    return !(activeCodexId && id && id === activeCodexId)
  })
  if (inactiveCodex.length >= 1) {
    quotas.push(parseCodexRateLimits(codex, nowMs, 1, true))
    for (let i = 0; i < inactiveCodex.length; i++) {
      const item = inactiveCodex[i]
      const rl = isObject(item.rateLimits) ? item.rateLimits : null
      const fallbackTs = toFiniteNumber(item.updatedAt) ?? (item.isFetching === true ? 0 : nowMs)
      quotas.push(parseCodexRateLimits(rl, fallbackTs, i + 2, false))
    }
  } else {
    quotas.push(parseCodexRateLimits(codex, nowMs))
  }

  // 3. Claude Code (single or multi-account via rateLimits.inactiveClaudeAccounts)
  const claude = isObject(rateLimits.claude) ? rateLimits.claude : null
  const activeClaudeId = extractReadingAccountId(claude)
  const rawInactiveClaude = Array.isArray(rateLimits.inactiveClaudeAccounts)
    ? rateLimits.inactiveClaudeAccounts.filter(isObject)
    : []
  const inactiveClaude = rawInactiveClaude.filter((item) => {
    const id = typeof item.accountId === 'string' ? item.accountId.trim() : ''
    return !(activeClaudeId && id && id === activeClaudeId)
  })
  if (inactiveClaude.length >= 1) {
    quotas.push(parseClaudeRateLimits(claude, nowMs, 1, true))
    for (let i = 0; i < inactiveClaude.length; i++) {
      const item = inactiveClaude[i]
      const rl = isObject(item.rateLimits) ? item.rateLimits : null
      const fallbackTs = toFiniteNumber(item.updatedAt) ?? (item.isFetching === true ? 0 : nowMs)
      quotas.push(parseClaudeRateLimits(rl, fallbackTs, i + 2, false))
    }
  } else {
    quotas.push(parseClaudeRateLimits(claude, nowMs))
  }

  // 4. OpenCode Go (optional: emit only when connected or reporting a real non-auth error)
  const opencode = isObject(rateLimits.opencodeGo) ? rateLimits.opencodeGo : null
  if (opencode) {
    const ocUpdatedAt = toFiniteNumber(opencode.updatedAt) ?? nowMs
    const ocRawStatus = typeof opencode.status === 'string' ? opencode.status : 'unavailable'
    const ocMeta = isObject(opencode.usageMetadata) ? opencode.usageMetadata : null
    const ocFailureKind =
      ocMeta && typeof ocMeta.failureKind === 'string' ? ocMeta.failureKind : ''
    const ocRawError = typeof opencode.error === 'string' ? opencode.error.trim() : null
    const ocSession = parseWindow(opencode.session, 300)
    const ocWeekly = parseWindow(opencode.weekly, 10080)
    const ocMonthly = parseWindow(opencode.monthly, 43200)

    if (ocRawStatus === 'ok' && (ocSession || ocWeekly || ocMonthly)) {
      quotas.push({
        id: 'opencode',
        quotaGroup: 'opencode',
        provider: 'opencode',
        label: formatQuotaGroupTitle('opencode'),
        shortLabel: 'OpenCode',
        status: 'ok',
        session: ocSession,
        weekly: ocWeekly,
        monthly: ocMonthly,
        updatedAt: ocUpdatedAt,
        error: null
      })
    } else if (
      ocRawStatus === 'error' &&
      ocFailureKind !== 'missing-credentials' &&
      ocFailureKind !== 'no-subscription' &&
      !(ocRawError && /sign in|not configured|api key/i.test(ocRawError))
    ) {
      quotas.push({
        id: 'opencode',
        quotaGroup: 'opencode',
        provider: 'opencode',
        label: formatQuotaGroupTitle('opencode'),
        shortLabel: 'OpenCode',
        status: 'error',
        session: ocSession,
        weekly: ocWeekly,
        monthly: ocMonthly,
        updatedAt: ocUpdatedAt,
        error: sanitizeProviderError(ocRawError)
      })
    } else if (ocRawStatus !== 'ok' && ocUpdatedAt === 0 && ocRawError === null) {
      warmingOptionalProviders.push('opencode')
    }
  }

  // 5. Gemini CLI (optional: emit only when connected or reporting a real non-auth error)
  const gemini = isObject(rateLimits.gemini) ? rateLimits.gemini : null
  if (gemini) {
    const gmUpdatedAt = toFiniteNumber(gemini.updatedAt) ?? nowMs
    const gmRawStatus = typeof gemini.status === 'string' ? gemini.status : 'unavailable'
    const gmMeta = isObject(gemini.usageMetadata) ? gemini.usageMetadata : null
    const gmFailureKind =
      gmMeta && typeof gmMeta.failureKind === 'string' ? gmMeta.failureKind : ''
    const gmRawError = typeof gemini.error === 'string' ? gemini.error.trim() : null

    const gmBuckets = Array.isArray(gemini.buckets) ? gemini.buckets.filter(isObject) : []
    const gmSession =
      parseWindow(gemini.session, 300) ??
      parseWindow(
        gmBuckets.find((b) => typeof b.id === 'string' && /5h|session/i.test(b.id)),
        300
      )
    const gmWeekly =
      parseWindow(gemini.weekly, 10080) ??
      parseWindow(
        gmBuckets.find((b) => typeof b.id === 'string' && /week/i.test(b.id)),
        10080
      )

    if (gmRawStatus === 'ok' && (gmSession || gmWeekly)) {
      quotas.push({
        id: 'gemini',
        quotaGroup: 'gemini',
        provider: 'gemini',
        label: formatQuotaGroupTitle('gemini'),
        shortLabel: 'Gemini CLI',
        status: 'ok',
        session: gmSession,
        weekly: gmWeekly,
        updatedAt: gmUpdatedAt,
        error: null
      })
    } else if (
      gmRawStatus === 'error' &&
      gmFailureKind !== 'missing-credentials' &&
      gmFailureKind !== 'no-subscription' &&
      !(gmRawError && /sign in/i.test(gmRawError))
    ) {
      quotas.push({
        id: 'gemini',
        quotaGroup: 'gemini',
        provider: 'gemini',
        label: formatQuotaGroupTitle('gemini'),
        shortLabel: 'Gemini CLI',
        status: 'error',
        session: gmSession,
        weekly: gmWeekly,
        updatedAt: gmUpdatedAt,
        error: sanitizeProviderError(gmRawError)
      })
    } else if (gmRawStatus !== 'ok' && gmUpdatedAt === 0 && gmRawError === null) {
      warmingOptionalProviders.push('gemini')
    }
  }

  return { quotas, warmingOptionalProviders }
}

/**
 * Parses `orca account list --json` output without keeping any email, accountId, displayName or subject fields.
 */
export function parseAccountListJson(rawJson: string, nowMs: number): QuotaBucket[] {
  return parseAccountListWithWarmup(rawJson, nowMs).quotas
}

function findMacAppBundleBin(execPath: string): string | null {
  let dir = path.dirname(execPath)
  for (let i = 0; i < 8; i++) {
    if (dir.endsWith('.app')) {
      const candidate = path.join(dir, 'Contents', 'Resources', 'bin', 'orca')
      if (fs.existsSync(candidate)) return candidate
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export function resolveOrcaCliCandidates(): string[] {
  const candidates: string[] = []
  const envCli = process.env.ORCA_CLI_COMMAND?.trim()
  if (envCli) candidates.push(envCli)

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const exeName = process.platform === 'win32' ? 'orca.exe' : 'orca'
  if (resourcesPath) {
    const resBin = path.join(resourcesPath, 'bin', exeName)
    if (fs.existsSync(resBin)) candidates.push(resBin)
    if (process.platform === 'linux') {
      const resIde = path.join(resourcesPath, 'bin', 'orca-ide')
      if (fs.existsSync(resIde)) candidates.push(resIde)
    }
  }

  if (process.execPath) {
    const execDir = path.dirname(process.execPath)
    const siblingBin = path.join(execDir, 'resources', 'bin', exeName)
    if (fs.existsSync(siblingBin)) candidates.push(siblingBin)
    if (process.platform === 'darwin') {
      const appBin = findMacAppBundleBin(process.execPath)
      if (appBin) candidates.push(appBin)
    }
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    if (localAppData) {
      const winBin = path.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
      if (fs.existsSync(winBin)) candidates.push(winBin)
    }
    candidates.push('orca')
  } else if (process.platform === 'darwin') {
    const macPaths = [
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      path.join(os.homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca'
    ]
    for (const p of macPaths) {
      if (fs.existsSync(p)) candidates.push(p)
    }
    candidates.push('orca')
  } else {
    // On Linux never invoke bare `orca` because it may launch the GNOME Orca screen reader.
    const linuxPaths = [
      '/opt/Orca/resources/bin/orca',
      '/opt/orca/resources/bin/orca',
      '/usr/bin/orca-ide',
      '/usr/local/bin/orca-ide',
      path.join(os.homedir(), '.local', 'bin', 'orca-ide')
    ]
    for (const p of linuxPaths) {
      if (fs.existsSync(p)) candidates.push(p)
    }
    candidates.push('orca-ide')
  }

  return Array.from(new Set(candidates))
}

function runAccountListCli(binary: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      ['account', 'list', '--json'],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: DEFAULT_MAX_BUFFER
      },
      (error, stdout, stderr) => {
        if (error) {
          const errObj = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
          const rawCode = errObj.code
          const isTimeout =
            errObj.killed === true ||
            errObj.signal === 'SIGTERM' ||
            rawCode === 'ETIMEDOUT' ||
            /timed?\s*out/i.test(errObj.message)
          const detail = sanitizeCliErrorMessage(stderr?.trim() || errObj.message)
          const wrapped = new Error(detail) as NodeJS.ErrnoException
          if (rawCode === 'ENOENT') {
            wrapped.code = 'ENOENT'
          } else if (isTimeout) {
            wrapped.code = 'ETIMEDOUT'
          } else if (rawCode) {
            wrapped.code = rawCode
          }
          reject(wrapped)
          return
        }
        resolve(stdout)
      }
    )
  })
}

export async function readCachedQuotas(storage: StorageApi): Promise<QuotasResult | null> {
  try {
    const raw = await storage.get(QUOTAS_STORAGE_KEY)
    if (typeof raw !== 'string' || !raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (!isObject(parsed) || !Array.isArray(parsed.quotas)) return null
    const updatedAt = toFiniteNumber(parsed.updatedAt) ?? 0
    return {
      quotas: parsed.quotas as QuotaBucket[],
      updatedAt,
      error: null,
      errorKind: null
    }
  } catch {
    return null
  }
}

export async function fetchLiveQuotas(
  storage: StorageApi,
  nowMs: number,
  options?: FetchQuotasOptions
): Promise<QuotasResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
  const locale: UiLocale = options?.locale ?? 'en'
  const runner = options?.runner ?? runAccountListCli
  const retryDelays =
    options?.retryDelaysMs ?? (options?.runner ? [] : DEFAULT_RETRY_DELAYS_MS)
  const candidates = resolveOrcaCliCandidates()

  let lastCode: string | undefined
  let lastDetail = ''
  let sawNonEnoent = false

  for (const bin of candidates) {
    let tryNextCandidate = false

    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      let stdout: string
      try {
        stdout = await runner(bin, timeoutMs)
      } catch (err) {
        const errObj = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
        const rawMsg = err instanceof Error ? err.message : String(err)
        const isTimeout =
          errObj?.code === 'ETIMEDOUT' ||
          errObj?.killed === true ||
          errObj?.signal === 'SIGTERM' ||
          /timed?\s*out/i.test(rawMsg)
        lastCode = errObj?.code === 'ENOENT' ? 'ENOENT' : isTimeout ? 'ETIMEDOUT' : errObj?.code
        lastDetail = sanitizeCliErrorMessage(rawMsg)

        if (lastCode === 'ENOENT') {
          tryNextCandidate = true
          break
        }
        sawNonEnoent = true
        if (attempt < retryDelays.length) {
          await sleep(retryDelays[attempt])
          continue
        }
        break
      }

      try {
        const parsed = parseAccountListWithWarmup(stdout, nowMs)
        const [prevCached, prevTrackers] = await Promise.all([
          readCachedQuotas(storage),
          readResetTrackers(storage)
        ])
        for (const c of prevCached?.quotas ?? []) {
          if (c.id in prevTrackers || c.status !== 'ok' || !c.weekly) continue
          prevTrackers[c.id] = {
            peakUsedPercent: c.weekly.usedPercent,
            lastUsedPercent: c.weekly.usedPercent,
            lastOkAt: c.updatedAt,
            resetsAt: c.weekly.resetsAt,
            midWindowResetAt:
              !c.session || c.weekly.usedPercent <= c.session.usedPercent
                ? (c.weekly.midWindowResetAt ?? null)
                : null,
            preDropAnchorAt: null,
            preDropPeakPercent: null
          }
        }
        const merged = mergeWarmupQuotas(
          parsed.quotas,
          prevCached?.quotas ?? null,
          nowMs,
          parsed.warmingOptionalProviders
        )
        const tracked = updateWeeklyResetTrackers(merged.quotas, prevTrackers, nowMs)
        await Promise.all([
          writeResetTrackers(storage, tracked.trackers),
          persistQuotasSnapshot(storage, tracked.quotas, nowMs)
        ])
        return {
          quotas: tracked.quotas,
          updatedAt: nowMs,
          error: null,
          errorKind: null,
          detail: null,
          warmingProviders: merged.warmingProviders
        }
      } catch (err) {
        sawNonEnoent = true
        lastCode = 'PARSE'
        lastDetail = sanitizeCliErrorMessage(err instanceof Error ? err.message : String(err))
        if (attempt < retryDelays.length) {
          await sleep(retryDelays[attempt])
          continue
        }
        break
      }
    }

    if (!tryNextCandidate) {
      break
    }
  }

  const cached = await readCachedQuotas(storage)
  let errorKind: QuotaErrorKind
  if (cached) {
    if (lastCode === 'ETIMEDOUT') {
      errorKind = 'cached_timeout'
    } else if (lastCode === 'PARSE') {
      errorKind = 'cached_parse_error'
    } else {
      errorKind = 'cached_cli_failed'
    }
    return {
      quotas: cached.quotas,
      updatedAt: cached.updatedAt,
      errorKind,
      detail: lastDetail || null,
      error: formatQuotaErrorText(errorKind, lastDetail || null, locale)
    }
  }

  if (!sawNonEnoent && (lastCode === 'ENOENT' || candidates.length === 0)) {
    errorKind = 'unavailable_cli_missing'
  } else if (lastCode === 'ETIMEDOUT') {
    errorKind = 'unavailable_timeout'
  } else if (lastCode === 'PARSE') {
    errorKind = 'unavailable_parse_error'
  } else {
    errorKind = 'unavailable_cli_failed'
  }
  return {
    quotas: createDefaultQuotas(nowMs),
    updatedAt: 0,
    errorKind,
    detail: lastDetail || null,
    error: formatQuotaErrorText(errorKind, lastDetail || null, locale)
  }
}
