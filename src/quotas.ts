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
  QuotaBucket,
  QuotaErrorKind,
  QuotaGroupId,
  QuotaStatus,
  QuotaWindow
} from './protocol.ts'

const QUOTAS_STORAGE_KEY = 'quotas:v1'
const DEFAULT_CLI_TIMEOUT_MS = 30_000
const DEFAULT_RETRY_DELAYS_MS = [3_000, 8_000] as const
const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024

export interface QuotasResult {
  quotas: QuotaBucket[]
  updatedAt: number
  error: string | null
  errorKind?: QuotaErrorKind | null
  detail?: string | null
  warmingProviders?: readonly QuotaBucket['provider'][]
}

const WARMUP_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * During Orca cold-boot warmup, `orca account list --json` can return `ok: true`
 * while one provider still has `{ status: 'unavailable', updatedAt: 0, error: null }`.
 * Preserve recent `'ok'` cached buckets for those providers and report them for follow-up polling.
 */
export function mergeWarmupQuotas(
  fresh: readonly QuotaBucket[],
  cached: readonly QuotaBucket[] | null,
  nowMs: number
): { quotas: QuotaBucket[]; warmingProviders: QuotaBucket['provider'][] } {
  const cachedById = new Map<QuotaGroupId, QuotaBucket>()
  for (const c of cached ?? []) {
    cachedById.set(c.id, c)
  }
  const warmingSet = new Set<QuotaBucket['provider']>()
  const quotas = fresh.map((b) => {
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
  return { quotas, warmingProviders: Array.from(warmingSet) }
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

/**
 * Parses `orca account list --json` output without keeping any email, accountId or subject fields.
 */
export function parseAccountListJson(rawJson: string, nowMs: number): QuotaBucket[] {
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

  // 1. Antigravity (2 buckets: Gemini and Claude/GPT)
  const agy = isObject(rateLimits.antigravity) ? rateLimits.antigravity : null
  const agyUpdatedAt = agy ? toFiniteNumber(agy.updatedAt) ?? nowMs : nowMs
  const agyRawStatus = agy && typeof agy.status === 'string' ? agy.status : 'unavailable'
  const agyError = agy && typeof agy.error === 'string' && agy.error.trim() ? agy.error.trim() : null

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

  // 2. Codex
  const codex = isObject(rateLimits.codex) ? rateLimits.codex : null
  const codexUpdatedAt = codex ? toFiniteNumber(codex.updatedAt) ?? nowMs : nowMs
  const codexSession = parseWindow(codex?.session, 300)
  const codexWeekly = parseWindow(codex?.weekly, 10080)
  const codexRawStatus = codex && typeof codex.status === 'string' ? codex.status : 'unavailable'
  const codexError =
    codex && typeof codex.error === 'string' && codex.error.trim() ? codex.error.trim() : null
  const codexStatus: QuotaStatus =
    codexRawStatus === 'ok' && (codexSession || codexWeekly)
      ? 'ok'
      : codexRawStatus === 'error'
        ? 'error'
        : 'unavailable'

  // 3. Claude Code (missing auth is surfaced cleanly as `disconnected`)
  const claude = isObject(rateLimits.claude) ? rateLimits.claude : null
  const claudeUpdatedAt = claude ? toFiniteNumber(claude.updatedAt) ?? nowMs : nowMs
  const claudeSession = parseWindow(claude?.session, 300)
  const claudeWeekly = parseWindow(claude?.weekly, 10080)
  const claudeRawStatus = claude && typeof claude.status === 'string' ? claude.status : 'unavailable'
  const claudeMeta =
    claude && isObject(claude.usageMetadata) ? claude.usageMetadata : null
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
    claudeError =
      claude && typeof claude.error === 'string' && claude.error.trim()
        ? claude.error.trim()
        : 'Failed to read Claude Code quota.'
  } else {
    claudeStatus = 'disconnected'
  }

  return [
    {
      id: 'agy-gemini',
      provider: 'antigravity',
      label: formatQuotaGroupTitle('agy-gemini'),
      shortLabel: 'AGY Gemini',
      status: agyGeminiStatus,
      session: gemini5h,
      weekly: geminiWeekly,
      updatedAt: agyUpdatedAt,
      error: agyGeminiStatus === 'ok' ? null : agyError
    },
    {
      id: 'agy-3p',
      provider: 'antigravity',
      label: formatQuotaGroupTitle('agy-3p'),
      shortLabel: 'AGY Claude/GPT',
      status: agy3pStatus,
      session: thirdParty5h,
      weekly: thirdPartyWeekly,
      updatedAt: agyUpdatedAt,
      error: agy3pStatus === 'ok' ? null : agyError
    },
    {
      id: 'codex',
      provider: 'codex',
      label: formatQuotaGroupTitle('codex'),
      shortLabel: 'Codex',
      status: codexStatus,
      session: codexSession,
      weekly: codexWeekly,
      updatedAt: codexUpdatedAt,
      error: codexStatus === 'ok' ? null : codexError
    },
    {
      id: 'claude',
      provider: 'claude',
      label: formatQuotaGroupTitle('claude'),
      shortLabel: 'Claude Code',
      status: claudeStatus,
      session: claudeSession,
      weekly: claudeWeekly,
      updatedAt: claudeUpdatedAt,
      error: claudeError
    }
  ]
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
        const parsedQuotas = parseAccountListJson(stdout, nowMs)
        const prevCached = await readCachedQuotas(storage)
        const merged = mergeWarmupQuotas(parsedQuotas, prevCached?.quotas ?? null, nowMs)
        await storage.set(QUOTAS_STORAGE_KEY, JSON.stringify({ updatedAt: nowMs, quotas: merged.quotas }))
        return {
          quotas: merged.quotas,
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
