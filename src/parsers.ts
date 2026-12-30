// Pure line-by-line transcript parsers for Antigravity, Codex, Claude Code, OpenCode, and Gemini CLI.
// Zero node:* imports: unit-tested in Node and reused by the worker.
import type { ProviderId, QuotaGroupId, TokenTotals } from './protocol.ts'

export interface ParsedUsageRecord {
  /** UTC timestamp в миллисекундах. */
  timestampMs: number
  provider: ProviderId
  quotaGroup: QuotaGroupId
  model: string
  tokens: TokenTotals
  /** Cross-file deduplication key (populated for Claude Code). */
  dedupKey?: string
}

export interface ParseResult {
  records: ParsedUsageRecord[]
  skippedLines: number
}

function toNonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 10_000_000_000 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw)
    if (Number.isFinite(ms)) return ms
  }
  return null
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function classifyAntigravityQuotaGroup(model: string): QuotaGroupId {
  const m = model.trim().toLowerCase()
  if (
    m.startsWith('claude-') ||
    m.startsWith('gpt-') ||
    m.startsWith('o1-') ||
    m.startsWith('o3-') ||
    m.startsWith('o4-') ||
    m === 'o1' ||
    m === 'o3' ||
    m === 'o4'
  ) {
    return 'agy-3p'
  }
  return 'agy-gemini'
}

/**
 * Antigravity: `transcript.jsonl`.
 * `input_tokens` is fresh input excluding cache reads; `output_tokens` already includes thinking.
 * `CHECKPOINT` lines without a `model` field inherit the last seen model in the file
 * (or the first non-empty model in the file if a checkpoint appears earlier).
 */
export function parseAntigravityJsonl(content: string): ParseResult {
  const records: ParsedUsageRecord[] = []
  let skippedLines = 0
  let lastModel = ''
  let firstModel = ''
  const pendingModelIndices: number[] = []

  const lines = content.split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue

    let obj: unknown
    try {
      obj = JSON.parse(trimmed)
    } catch {
      skippedLines++
      continue
    }
    if (!isObject(obj)) {
      skippedLines++
      continue
    }

    const rawModel = typeof obj.model === 'string' ? obj.model.trim() : ''
    if (rawModel) {
      if (!firstModel) firstModel = rawModel
      lastModel = rawModel
    }

    const hasTokenFields =
      typeof obj.input_tokens === 'number' ||
      typeof obj.cache_read_tokens === 'number' ||
      typeof obj.output_tokens === 'number' ||
      typeof obj.cache_write_tokens === 'number' ||
      typeof obj.cache_creation_input_tokens === 'number'
    if (!hasTokenFields) continue

    const ts = parseTimestampMs(obj.created_at ?? obj.timestamp)
    if (ts === null) {
      skippedLines++
      continue
    }

    const input = toNonNegInt(obj.input_tokens)
    const cacheRead = toNonNegInt(obj.cache_read_tokens)
    const cacheWrite = toNonNegInt(obj.cache_write_tokens ?? obj.cache_creation_input_tokens)
    const output = toNonNegInt(obj.output_tokens)
    const reasoning = toNonNegInt(obj.thinking_tokens)

    if (input + cacheRead + cacheWrite + output === 0) continue

    const model = rawModel || lastModel || 'unknown'
    const idx = records.length
    if (!rawModel && !lastModel) {
      pendingModelIndices.push(idx)
    }

    records.push({
      timestampMs: ts,
      provider: 'antigravity',
      quotaGroup: classifyAntigravityQuotaGroup(model),
      model,
      tokens: {
        input,
        cacheRead,
        cacheWrite,
        output,
        reasoning,
        steps: 1
      }
    })
  }

  if (firstModel && pendingModelIndices.length > 0) {
    const group = classifyAntigravityQuotaGroup(firstModel)
    for (const idx of pendingModelIndices) {
      records[idx].model = firstModel
      records[idx].quotaGroup = group
    }
  }

  return { records, skippedLines }
}

interface CodexUsageCounters {
  input: number
  cachedInput: number
  cacheWrite: number
  output: number
  reasoning: number
  total: number
}

function readCodexCounters(obj: unknown): CodexUsageCounters | null {
  if (!isObject(obj)) return null
  const input = toNonNegInt(obj.input_tokens)
  const cachedInput = toNonNegInt(obj.cached_input_tokens)
  const cacheWrite = toNonNegInt(obj.cache_write_input_tokens)
  const output = toNonNegInt(obj.output_tokens)
  const reasoning = toNonNegInt(obj.reasoning_output_tokens)
  const explicitTotal = toNonNegInt(obj.total_tokens)
  const total = explicitTotal > 0 ? explicitTotal : input + cacheWrite + output
  return { input, cachedInput, cacheWrite, output, reasoning, total }
}

/**
 * Codex: `~/.codex/sessions/**\/*.jsonl`.
 * Rules:
 * 1. Model comes from `turn_context` / `session_meta` (`payload.model`).
 * 2. Duplicate `token_count` snapshots with identical `total_token_usage` are skipped.
 * 3. In forked/resumed rollouts, the first `token_count` where `total_token_usage.total_tokens > last_token_usage.total_tokens`
 *    sets the baseline `prevTotal` without double-counting parent session tokens.
 * 4. `input_tokens` includes `cached_input_tokens` -> `newInput = max(0, dInput - dCached)`.
 * 5. `output_tokens` already includes `reasoning_output_tokens` unless `last_usage_includes_reasoning: false`.
 */
export function parseCodexJsonl(content: string): ParseResult {
  const records: ParsedUsageRecord[] = []
  let skippedLines = 0
  let currentModel = 'unknown'
  let prevTotal: CodexUsageCounters | null = null

  const lines = content.split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (
      !trimmed.includes('turn_context') &&
      !trimmed.includes('session_meta') &&
      !trimmed.includes('token_count')
    ) {
      continue
    }

    let obj: unknown
    try {
      obj = JSON.parse(trimmed)
    } catch {
      skippedLines++
      continue
    }
    if (!isObject(obj)) {
      skippedLines++
      continue
    }

    const type = obj.type
    const payload = isObject(obj.payload) ? obj.payload : null
    if (!payload) continue

    if (type === 'session_meta' || type === 'turn_context') {
      const m = typeof payload.model === 'string' ? payload.model.trim() : ''
      if (m) currentModel = m
      continue
    }

    if (type !== 'event_msg' || payload.type !== 'token_count') continue

    const info = isObject(payload.info) ? payload.info : null
    if (!info) continue

    const tot = readCodexCounters(info.total_token_usage)
    const last = readCodexCounters(info.last_token_usage)
    if (!tot) continue

    if (
      prevTotal &&
      tot.total === prevTotal.total &&
      tot.input === prevTotal.input &&
      tot.cachedInput === prevTotal.cachedInput &&
      tot.cacheWrite === prevTotal.cacheWrite &&
      tot.output === prevTotal.output
    ) {
      // Repeated snapshot of cumulative counter
      continue
    }

    let dInput: number
    let dCached: number
    let dCacheWrite: number
    let dOutput: number
    let dReasoning: number

    if (!prevTotal) {
      if (last && tot.total > last.total) {
        // Forked/resumed rollout: initialize parent baseline without charging it twice
        prevTotal = tot
        continue
      }
      dInput = tot.input
      dCached = tot.cachedInput
      dCacheWrite = tot.cacheWrite
      dOutput = tot.output
      dReasoning = tot.reasoning
    } else if (tot.total < prevTotal.total || tot.input < prevTotal.input) {
      // Counter reset inside the same file
      const base = last ?? tot
      dInput = base.input
      dCached = base.cachedInput
      dCacheWrite = base.cacheWrite
      dOutput = base.output
      dReasoning = base.reasoning
    } else {
      dInput = tot.input - prevTotal.input
      dCached = tot.cachedInput - prevTotal.cachedInput
      dCacheWrite = tot.cacheWrite - prevTotal.cacheWrite
      dOutput = tot.output - prevTotal.output
      dReasoning = tot.reasoning - prevTotal.reasoning
    }

    prevTotal = tot

    const newInput = Math.max(0, dInput - Math.max(0, dCached))
    const cacheRead = Math.max(0, dCached)
    const cacheWrite = Math.max(0, dCacheWrite)
    const reasoning = Math.max(0, dReasoning)
    const includesReasoning = info.last_usage_includes_reasoning !== false
    const output = Math.max(0, dOutput) + (includesReasoning ? 0 : reasoning)

    if (newInput + cacheRead + cacheWrite + output === 0) continue

    const ts = parseTimestampMs(obj.timestamp ?? payload.timestamp)
    if (ts === null) {
      skippedLines++
      continue
    }

    records.push({
      timestampMs: ts,
      provider: 'codex',
      quotaGroup: 'codex',
      model: currentModel,
      tokens: {
        input: newInput,
        cacheRead,
        cacheWrite,
        output,
        reasoning,
        steps: 1
      }
    })
  }

  return { records, skippedLines }
}

/**
 * Chooses the best Claude Code record when deduplicating streaming chunks:
 * higher output_tokens wins, then larger total token sum, then later timestamp.
 */
export function isBetterClaudeRecord(
  candidate: ParsedUsageRecord,
  existing: ParsedUsageRecord
): boolean {
  if (candidate.tokens.output !== existing.tokens.output) {
    return candidate.tokens.output > existing.tokens.output
  }
  const candSum =
    candidate.tokens.input +
    candidate.tokens.cacheRead +
    candidate.tokens.cacheWrite +
    candidate.tokens.output
  const existSum =
    existing.tokens.input +
    existing.tokens.cacheRead +
    existing.tokens.cacheWrite +
    existing.tokens.output
  if (candSum !== existSum) {
    return candSum > existSum
  }
  return candidate.timestampMs >= existing.timestampMs
}

/**
 * Claude Code: `~/.claude/projects/**\/*.jsonl`.
 * Deduplicates by `message.id` (fallback `requestId`, then `fileId:lineIndex`).
 * Skips zero-token records (such as `<synthetic>`).
 */
export function parseClaudeJsonl(content: string, fileId: string): ParseResult {
  const deduped = new Map<string, ParsedUsageRecord>()
  let skippedLines = 0
  let lineIndex = 0

  const lines = content.split(/\r?\n/)
  for (const line of lines) {
    lineIndex++
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes('usage')) continue

    let obj: unknown
    try {
      obj = JSON.parse(trimmed)
    } catch {
      skippedLines++
      continue
    }
    if (!isObject(obj)) {
      skippedLines++
      continue
    }

    const message = isObject(obj.message) ? obj.message : null
    const usage = message && isObject(message.usage) ? message.usage : null
    if (!message || !usage) continue

    const input = toNonNegInt(usage.input_tokens)
    const cacheWrite = toNonNegInt(usage.cache_creation_input_tokens)
    const cacheRead = toNonNegInt(usage.cache_read_input_tokens)
    const output = toNonNegInt(usage.output_tokens)
    const details = isObject(usage.output_tokens_details) ? usage.output_tokens_details : null
    const reasoning = details ? toNonNegInt(details.thinking_tokens) : 0

    if (input + cacheWrite + cacheRead + output === 0) continue

    const ts = parseTimestampMs(obj.timestamp)
    if (ts === null) {
      skippedLines++
      continue
    }

    const model = typeof message.model === 'string' && message.model.trim()
      ? message.model.trim()
      : 'unknown'
    const msgId = typeof message.id === 'string' ? message.id.trim() : ''
    const reqId = typeof obj.requestId === 'string' ? obj.requestId.trim() : ''
    const dedupKey = msgId || reqId || `${fileId}:${lineIndex}`

    const candidate: ParsedUsageRecord = {
      timestampMs: ts,
      provider: 'claude',
      quotaGroup: 'claude',
      model,
      dedupKey,
      tokens: {
        input,
        cacheRead,
        cacheWrite,
        output,
        reasoning,
        steps: 1
      }
    }

    const prev = deduped.get(dedupKey)
    if (!prev || isBetterClaudeRecord(candidate, prev)) {
      deduped.set(dedupKey, candidate)
    }
  }

  return {
    records: Array.from(deduped.values()),
    skippedLines
  }
}

function extractOpenCodeModel(raw: Record<string, unknown>, sessionModel?: unknown): string {
  const directId =
    (typeof raw.modelID === 'string' && raw.modelID.trim()) ||
    (typeof raw.modelId === 'string' && raw.modelId.trim()) ||
    ''
  if (directId) return directId

  if (typeof raw.model === 'string' && raw.model.trim()) {
    return raw.model.trim()
  }
  if (isObject(raw.model)) {
    const nested =
      (typeof raw.model.modelID === 'string' && raw.model.modelID.trim()) ||
      (typeof raw.model.id === 'string' && raw.model.id.trim()) ||
      ''
    if (nested) return nested
  }
  if (typeof sessionModel === 'string' && sessionModel.trim()) {
    return sessionModel.trim()
  }
  if (isObject(sessionModel)) {
    const nested =
      (typeof sessionModel.modelID === 'string' && sessionModel.modelID.trim()) ||
      (typeof sessionModel.id === 'string' && sessionModel.id.trim()) ||
      ''
    if (nested) return nested
  }
  return 'unknown'
}

/**
 * Parses a single OpenCode assistant/compaction message object (from SQLite `data` JSON or legacy JSON).
 * Note: OpenCode reports `tokens.input` separately as uncached fresh input, with `cache.read` and `cache.write` distinct.
 */
export function parseOpenCodeMessageObject(
  raw: unknown,
  options?: {
    sessionModel?: unknown
    fallbackTimestampMs?: number | null
    fallbackId?: string
  }
): ParsedUsageRecord | null {
  if (!isObject(raw)) return null
  const role = typeof raw.role === 'string' ? raw.role.trim().toLowerCase() : ''
  if (role && role !== 'assistant' && role !== 'compaction') {
    return null
  }
  const tokens = isObject(raw.tokens) ? raw.tokens : null
  if (!tokens) return null

  const cache = isObject(tokens.cache) ? tokens.cache : null
  const input = toNonNegInt(tokens.input)
  const cacheRead = toNonNegInt(cache?.read ?? tokens.cache_read ?? tokens.cacheRead)
  const cacheWrite = toNonNegInt(cache?.write ?? tokens.cache_write ?? tokens.cacheWrite)
  const rawOutput = toNonNegInt(tokens.output)
  const reasoning = toNonNegInt(tokens.reasoning)
  const explicitTotal = toNonNegInt(tokens.total)

  const baseSum = input + cacheRead + cacheWrite + rawOutput
  const sumWithReasoning = baseSum + reasoning
  const output =
    reasoning > 0 &&
    (explicitTotal === 0 ||
      Math.abs(explicitTotal - sumWithReasoning) <= Math.abs(explicitTotal - baseSum))
      ? rawOutput + reasoning
      : rawOutput

  if (input + cacheRead + cacheWrite + output === 0) {
    return null
  }

  const timeObj = isObject(raw.time) ? raw.time : null
  const ts =
    parseTimestampMs(timeObj?.completed) ??
    parseTimestampMs(timeObj?.created) ??
    parseTimestampMs(raw.timestamp) ??
    (typeof options?.fallbackTimestampMs === 'number' && Number.isFinite(options.fallbackTimestampMs)
      ? options.fallbackTimestampMs
      : null)
  if (ts === null) return null

  const id =
    (typeof raw.id === 'string' && raw.id.trim()) ||
    options?.fallbackId ||
    undefined

  return {
    timestampMs: ts,
    provider: 'opencode',
    quotaGroup: 'opencode',
    model: extractOpenCodeModel(raw, options?.sessionModel),
    ...(id ? { dedupKey: id } : {}),
    tokens: {
      input,
      cacheRead,
      cacheWrite,
      output,
      reasoning,
      steps: 1
    }
  }
}

/**
 * Parses OpenCode legacy JSON message file (`storage/message/<sessionId>/msg_*.json`) or JSONL.
 */
export function parseOpenCodeJsonFile(content: string, fileId: string): ParseResult {
  const trimmed = content.trim()
  if (!trimmed) return { records: [], skippedLines: 0 }

  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as unknown
      if (isObject(obj)) {
        const rec = parseOpenCodeMessageObject(obj, { fallbackId: fileId })
        return { records: rec ? [rec] : [], skippedLines: 0 }
      }
    } catch {
      // Fall through to JSONL parsing
    }
  }

  const records: ParsedUsageRecord[] = []
  let skippedLines = 0
  let lineIndex = 0
  for (const line of content.split(/\r?\n/)) {
    lineIndex++
    const t = line.trim()
    if (!t) continue
    let obj: unknown
    try {
      obj = JSON.parse(t)
    } catch {
      skippedLines++
      continue
    }
    const rec = parseOpenCodeMessageObject(obj, { fallbackId: `${fileId}:${lineIndex}` })
    if (rec) records.push(rec)
  }
  return { records, skippedLines }
}

function parseGeminiCliMessageRecord(
  obj: Record<string, unknown>,
  fallbackId: string,
  fallbackTsMs: number | null
): { id: string; record: ParsedUsageRecord | null } | null {
  const type = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : ''
  if (type === 'user' || type === 'info' || type === 'error' || type === 'warning') {
    return null
  }
  const tokens = isObject(obj.tokens) ? obj.tokens : null
  if (!tokens) return null

  const rawInput = toNonNegInt(tokens.input)
  const cacheRead = toNonNegInt(tokens.cached)
  const toolInput = toNonNegInt(tokens.tool)
  const rawOutput = toNonNegInt(tokens.output)
  const reasoning = toNonNegInt(tokens.thoughts)
  const explicitTotal = toNonNegInt(tokens.total)

  const freshInput = Math.max(0, rawInput - cacheRead) + toolInput
  const sumWithoutThoughts = rawInput + toolInput + rawOutput
  const sumWithThoughts = sumWithoutThoughts + reasoning
  const output =
    reasoning > 0 &&
    (explicitTotal === 0 ||
      Math.abs(explicitTotal - sumWithThoughts) <= Math.abs(explicitTotal - sumWithoutThoughts))
      ? rawOutput + reasoning
      : rawOutput

  const id = (typeof obj.id === 'string' && obj.id.trim()) || fallbackId
  if (freshInput + cacheRead + output === 0) {
    return { id, record: null }
  }

  const ts =
    parseTimestampMs(obj.timestamp) ??
    parseTimestampMs(obj.lastUpdated) ??
    parseTimestampMs(obj.startTime) ??
    fallbackTsMs
  if (ts === null) {
    return null
  }

  const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : 'unknown'
  return {
    id,
    record: {
      timestampMs: ts,
      provider: 'gemini',
      quotaGroup: 'gemini',
      model,
      dedupKey: id,
      tokens: {
        input: freshInput,
        cacheRead,
        cacheWrite: 0,
        output,
        reasoning,
        steps: 1
      }
    }
  }
}

/**
 * Parses Gemini CLI session files (`~/.gemini/tmp/<projectHash>/chats/session-*.{json,jsonl}`).
 * Handles both single-document `{ messages: [...] }` JSON and append-only JSONL with
 * duplicate `id` rewrites, `$patch.removeIds`, and `$rewindTo`.
 * Note: `@google/genai` TokensSummary reports `input` including `cached`, and `output` excluding `thoughts`.
 */
export function parseGeminiCliTranscript(content: string, fileId: string): ParseResult {
  const trimmed = content.trim()
  if (!trimmed) return { records: [], skippedLines: 0 }

  const order: string[] = []
  const byId = new Map<string, ParsedUsageRecord>()
  const upsert = (id: string, record: ParsedUsageRecord | null) => {
    if (!order.includes(id)) order.push(id)
    if (record) {
      byId.set(id, record)
    } else {
      byId.delete(id)
    }
  }

  const applyRewind = (targetId: string) => {
    const idx = order.indexOf(targetId)
    if (idx === -1) return
    const removed = order.splice(idx)
    for (const rid of removed) byId.delete(rid)
  }

  // Single JSON document `{ sessionId, messages: [...] }`
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (isObject(parsed) && Array.isArray(parsed.messages)) {
        const docTs = parseTimestampMs(parsed.lastUpdated ?? parsed.startTime)
        for (let i = 0; i < parsed.messages.length; i++) {
          const msg = parsed.messages[i]
          if (!isObject(msg)) continue
          const res = parseGeminiCliMessageRecord(msg, `${fileId}:${i + 1}`, docTs)
          if (res) upsert(res.id, res.record)
        }
        return {
          records: order.map((id) => byId.get(id)).filter((r): r is ParsedUsageRecord => Boolean(r)),
          skippedLines: 0
        }
      }
    } catch {
      // Fall through to JSONL parsing
    }
  }

  let skippedLines = 0
  let lineIndex = 0
  let fallbackTsMs: number | null = null

  for (const line of content.split(/\r?\n/)) {
    lineIndex++
    const t = line.trim()
    if (!t) continue
    let obj: unknown
    try {
      obj = JSON.parse(t)
    } catch {
      skippedLines++
      continue
    }
    if (!isObject(obj)) {
      skippedLines++
      continue
    }

    if (typeof obj.$rewindTo === 'string' && obj.$rewindTo.trim()) {
      applyRewind(obj.$rewindTo.trim())
      continue
    }
    if (isObject(obj.$patch)) {
      if (Array.isArray(obj.$patch.removeIds)) {
        for (const rawId of obj.$patch.removeIds) {
          if (typeof rawId === 'string') {
            byId.delete(rawId)
            const idx = order.indexOf(rawId)
            if (idx !== -1) order.splice(idx, 1)
          }
        }
      }
      continue
    }
    if (isObject(obj.$set)) {
      const ts = parseTimestampMs(obj.$set.lastUpdated ?? obj.$set.startTime)
      if (ts !== null) fallbackTsMs = ts
      continue
    }

    const headerTs = parseTimestampMs(obj.lastUpdated ?? obj.startTime)
    if (headerTs !== null && fallbackTsMs === null) {
      fallbackTsMs = headerTs
    }

    const res = parseGeminiCliMessageRecord(obj, `${fileId}:${lineIndex}`, fallbackTsMs)
    if (res) upsert(res.id, res.record)
  }

  return {
    records: order.map((id) => byId.get(id)).filter((r): r is ParsedUsageRecord => Boolean(r)),
    skippedLines
  }
}
