// Таблица официальных публичных API-тарифов ($ за 1M токенов) и пользовательских переопределений.
// Без node:* импортов: используется и воркером, и панелью.
import { MESSAGES, type UiLocale } from './i18n.ts'
import type { ModelPricing, TokenTotals } from './protocol.ts'

export interface PricingRule {
  pattern: string
  pricing: ModelPricing
}

export interface ParsedCustomPricing {
  rules: PricingRule[]
  error: string | null
}

export interface CostResult {
  /** USD или null, если тариф для модели не задан. */
  costUsd: number | null
  /** true только если пользователь явно указал estimated: true в customPricingJson. */
  estimated: boolean
  /** true, если модель не найдена ни в пользовательских, ни во встроенных правилах. */
  unknown: boolean
}

const BUILTIN_RULES: readonly PricingRule[] = [
  // Google Gemini (official published API rates, Global region)
  {
    pattern: 'gemini-4-carbon*',
    pricing: { input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0, estimated: false }
  },
  {
    pattern: 'gemini-4-argon*',
    pricing: { input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0, estimated: false }
  },
  {
    pattern: 'gemini-argon*',
    pricing: { input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0, estimated: false }
  },
  {
    pattern: 'gemini-pro-orchestrator-carbon*',
    pricing: { input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0, estimated: false }
  },
  {
    pattern: 'gemini-pro-orchestrator',
    pricing: { input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0, estimated: false }
  },
  {
    pattern: 'gemini-pro-orchestrator-neon*',
    pricing: { input: 3.0, cacheRead: 0.15, cacheWrite: 3.0, output: 15.0, estimated: false }
  },
  {
    pattern: 'gemini-4-neon*',
    pricing: { input: 3.0, cacheRead: 0.15, cacheWrite: 3.0, output: 15.0, estimated: false }
  },
  {
    pattern: 'gemini-helium*',
    pricing: { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5, estimated: false }
  },
  {
    pattern: 'gemini-4-helium*',
    pricing: { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5, estimated: false }
  },
  {
    pattern: 'gemini-4-hydrogen*',
    pricing: { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5, estimated: false }
  },
  {
    pattern: 'gemini-hydrogen*',
    pricing: { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5, estimated: false }
  },
  {
    pattern: 'gemini-flash-worker-agy*',
    pricing: { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5, estimated: false }
  },
  {
    pattern: 'gemini-3.8-flash-lite*',
    pricing: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.1, output: 0.4, estimated: false }
  },
  {
    pattern: 'gemini-3.5-flash-lite*',
    pricing: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.1, output: 0.4, estimated: false }
  },
  {
    pattern: 'gemini-3.1-flash-lite*',
    pricing: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.1, output: 0.4, estimated: false }
  },
  {
    pattern: 'gemini-3.8-flash*',
    pricing: { input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75, estimated: false }
  },
  {
    pattern: 'gemini-3.7-flash*',
    pricing: { input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75, estimated: false }
  },
  {
    pattern: 'gemini-3.6-flash*',
    pricing: { input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75, estimated: false }
  },
  {
    pattern: 'gemini-3.1-pro*',
    pricing: { input: 2.0, cacheRead: 0.2, cacheWrite: 2.0, output: 12.0, estimated: false }
  },
  {
    pattern: 'gemini-3-flash*',
    pricing: { input: 0.5, cacheRead: 0.05, cacheWrite: 0.5, output: 3.0, estimated: false }
  },
  {
    pattern: 'gemini-3*',
    pricing: { input: 2.0, cacheRead: 0.2, cacheWrite: 2.0, output: 12.0, estimated: false }
  },
  {
    pattern: 'gemini-2.5-pro*',
    pricing: { input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0, estimated: false }
  },
  {
    pattern: 'gemini-2.5-flash-lite*',
    pricing: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.1, output: 0.4, estimated: false }
  },
  {
    pattern: 'gemini-2.5-flash*',
    pricing: { input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5, estimated: false }
  },
  {
    pattern: 'gemini-2.0-flash*',
    pricing: { input: 0.1, cacheRead: 0.025, cacheWrite: 0.1, output: 0.4, estimated: false }
  },

  // Anthropic Claude (official published API rates)
  {
    pattern: 'claude-fable-5*',
    pricing: { input: 8.0, cacheRead: 0.2, cacheWrite: 10.0, output: 40.0, estimated: false }
  },
  {
    pattern: 'claude-opus-5-5*',
    pricing: { input: 4.0, cacheRead: 0.2, cacheWrite: 5.0, output: 20.0, estimated: false }
  },
  {
    pattern: 'claude-opus-5*',
    pricing: { input: 5.0, cacheRead: 0.25, cacheWrite: 6.25, output: 25.0, estimated: false }
  },
  {
    pattern: 'claude-opus-4-9*',
    pricing: { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0, estimated: false }
  },
  {
    pattern: 'claude-opus-4-8*',
    pricing: { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0, estimated: false }
  },
  {
    pattern: 'claude-opus-4-7*',
    pricing: { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0, estimated: false }
  },
  {
    pattern: 'claude-opus-4-6*',
    pricing: { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0, estimated: false }
  },
  {
    pattern: 'claude-opus-4-5*',
    pricing: { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0, estimated: false }
  },
  {
    pattern: 'claude-opus-4*',
    pricing: { input: 15.0, cacheRead: 1.5, cacheWrite: 18.75, output: 75.0, estimated: false }
  },
  {
    pattern: 'claude-3-opus*',
    pricing: { input: 15.0, cacheRead: 1.5, cacheWrite: 18.75, output: 75.0, estimated: false }
  },
  {
    pattern: 'claude-sonnet-5*',
    pricing: { input: 2.0, cacheRead: 0.1, cacheWrite: 2.5, output: 10.0, estimated: false }
  },
  {
    pattern: 'claude-sonnet-4*',
    pricing: { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0, estimated: false }
  },
  {
    pattern: 'claude-3-7-sonnet*',
    pricing: { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0, estimated: false }
  },
  {
    pattern: 'claude-3-5-sonnet*',
    pricing: { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0, estimated: false }
  },
  {
    pattern: 'claude-haiku-5-5*',
    pricing: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5, estimated: false }
  },
  {
    pattern: 'claude-haiku-5*',
    pricing: { input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0, estimated: false }
  },
  {
    pattern: 'claude-haiku-4*',
    pricing: { input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0, estimated: false }
  },
  {
    pattern: 'claude-3-5-haiku*',
    pricing: { input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0, estimated: false }
  },

  // OpenAI / Codex (official published standard API rates; codex-auto-review is free & quota-exempt)
  {
    pattern: 'gpt-6.3-astra*',
    pricing: { input: 8.0, cacheRead: 0.4, cacheWrite: 8.0, output: 40.0, estimated: false }
  },
  {
    pattern: 'gpt-6.2-sol*',
    pricing: { input: 2.0, cacheRead: 0.1, cacheWrite: 2.0, output: 10.0, estimated: false }
  },
  {
    pattern: 'gpt-6.1-terra*',
    pricing: { input: 1.0, cacheRead: 0.05, cacheWrite: 1.0, output: 5.0, estimated: false }
  },
  {
    pattern: 'gpt-6-luna*',
    pricing: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.1, output: 0.5, estimated: false }
  },
  {
    pattern: 'codex-auto-review*',
    pricing: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, estimated: false }
  },
  {
    pattern: 'codex-mini*',
    pricing: { input: 1.5, cacheRead: 0.375, cacheWrite: 1.5, output: 6.0, estimated: false }
  },
  {
    pattern: 'gpt-5.4*',
    pricing: { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15.0, estimated: false }
  },
  {
    pattern: 'gpt-5-mini*',
    pricing: { input: 0.25, cacheRead: 0.025, cacheWrite: 0.25, output: 2.0, estimated: false }
  },
  {
    pattern: 'gpt-5*',
    pricing: { input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0, estimated: false }
  },
  {
    pattern: 'o4-mini*',
    pricing: { input: 1.1, cacheRead: 0.275, cacheWrite: 1.1, output: 4.4, estimated: false }
  },
  {
    pattern: 'o3-mini*',
    pricing: { input: 1.1, cacheRead: 0.275, cacheWrite: 1.1, output: 4.4, estimated: false }
  },
  {
    pattern: 'o3*',
    pricing: { input: 2.0, cacheRead: 0.5, cacheWrite: 2.0, output: 8.0, estimated: false }
  },
  {
    pattern: 'o1-mini*',
    pricing: { input: 1.1, cacheRead: 0.55, cacheWrite: 1.1, output: 4.4, estimated: false }
  },
  {
    pattern: 'o1*',
    pricing: { input: 15.0, cacheRead: 7.5, cacheWrite: 15.0, output: 60.0, estimated: false }
  },
  {
    pattern: 'gpt-4.1-mini*',
    pricing: { input: 0.4, cacheRead: 0.1, cacheWrite: 0.4, output: 1.6, estimated: false }
  },
  {
    pattern: 'gpt-4.1-nano*',
    pricing: { input: 0.1, cacheRead: 0.025, cacheWrite: 0.1, output: 0.4, estimated: false }
  },
  {
    pattern: 'gpt-4.1*',
    pricing: { input: 2.0, cacheRead: 0.5, cacheWrite: 2.0, output: 8.0, estimated: false }
  },
  {
    pattern: 'gpt-4o-mini*',
    pricing: { input: 0.15, cacheRead: 0.075, cacheWrite: 0.15, output: 0.6, estimated: false }
  },
  {
    pattern: 'gpt-4o*',
    pricing: { input: 2.5, cacheRead: 1.25, cacheWrite: 2.5, output: 10.0, estimated: false }
  },

  // DeepSeek (official published standard API rates)
  {
    pattern: 'deepseek-reasoner*',
    pricing: { input: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19, estimated: false }
  },
  {
    pattern: 'deepseek-r1*',
    pricing: { input: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19, estimated: false }
  },
  {
    pattern: 'deepseek-v3*',
    pricing: { input: 0.27, cacheRead: 0.07, cacheWrite: 0.27, output: 1.1, estimated: false }
  },
  {
    pattern: 'deepseek-chat*',
    pricing: { input: 0.27, cacheRead: 0.07, cacheWrite: 0.27, output: 1.1, estimated: false }
  },

  // xAI Grok (official published standard API rates)
  {
    pattern: 'grok-4.1-fast*',
    pricing: { input: 0.2, cacheRead: 0.05, cacheWrite: 0.2, output: 0.5, estimated: false }
  },
  {
    pattern: 'grok-4-fast*',
    pricing: { input: 0.2, cacheRead: 0.05, cacheWrite: 0.2, output: 0.5, estimated: false }
  },
  {
    pattern: 'grok-code-fast*',
    pricing: { input: 0.2, cacheRead: 0.02, cacheWrite: 0.2, output: 1.5, estimated: false }
  },
  {
    pattern: 'grok-3-mini*',
    pricing: { input: 0.3, cacheRead: 0.075, cacheWrite: 0.3, output: 0.5, estimated: false }
  },
  {
    pattern: 'grok-3*',
    pricing: { input: 3.0, cacheRead: 0.75, cacheWrite: 3.0, output: 15.0, estimated: false }
  },
  {
    pattern: 'grok-4*',
    pricing: { input: 3.0, cacheRead: 0.75, cacheWrite: 3.0, output: 15.0, estimated: false }
  }
]

export function stripProviderPrefix(model: string): string {
  const trimmed = model.trim()
  const idx = trimmed.lastIndexOf('/')
  if (idx >= 0 && idx < trimmed.length - 1) {
    return trimmed.slice(idx + 1).trim()
  }
  return trimmed
}

const BASE_MODEL_ALIASES: Record<string, string> = {
  'gemini-4-helium': 'gemini-helium',
  'gemini-hydrogen': 'gemini-4-hydrogen',
  'gemini-argon': 'gemini-4-argon',
  'gemini-pro-orchestrator-carbon': 'gemini-pro-orchestrator'
}

const EFFORT_SUFFIX_RE = /^(.+?)-((?:tiered-)?(?:xhigh|high|medium|low|minimal))$/i

function canonicalizeBaseModel(name: string): string {
  const lower = name.trim().toLowerCase()
  return BASE_MODEL_ALIASES[lower] ?? lower
}

export function isQuotaExemptModel(model: string): boolean {
  return model.trim().toLowerCase().startsWith('codex-auto-review')
}

export function splitModelEffort(model: string): { baseModel: string; effort: string | null } {
  const raw = stripProviderPrefix(model)
  if (!raw) return { baseModel: 'unknown', effort: null }
  const match = raw.match(EFFORT_SUFFIX_RE)
  if (match && match[1].trim()) {
    return {
      baseModel: canonicalizeBaseModel(match[1]),
      effort: match[2].toLowerCase()
    }
  }
  return {
    baseModel: canonicalizeBaseModel(raw),
    effort: null
  }
}

function isValidRate(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
}

function normalizePattern(raw: string): string {
  return raw.trim().toLowerCase()
}

function matchRule(rules: readonly PricingRule[], modelLower: string): ModelPricing | null {
  // Сначала точные совпадения
  for (const rule of rules) {
    if (!rule.pattern.endsWith('*') && rule.pattern === modelLower) {
      return rule.pricing
    }
  }
  // Затем префиксные правила — выигрывает самый длинный префикс
  let bestPrefixLen = -1
  let bestPricing: ModelPricing | null = null
  for (const rule of rules) {
    if (!rule.pattern.endsWith('*')) continue
    const prefix = rule.pattern.slice(0, -1)
    if (modelLower.startsWith(prefix) && prefix.length > bestPrefixLen) {
      bestPrefixLen = prefix.length
      bestPricing = rule.pricing
    }
  }
  return bestPricing
}

export function parseCustomPricing(jsonText: string, locale: UiLocale = 'en'): ParsedCustomPricing {
  const m = MESSAGES[locale]
  const trimmed = jsonText.trim()
  if (!trimmed) {
    return { rules: [], error: null }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    return {
      rules: [],
      error: `${m.jsonErrorPrefix} ${err instanceof Error ? err.message : String(err)}`
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      rules: [],
      error: m.jsonMustBeObject
    }
  }

  const rules: PricingRule[] = []
  for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    const pattern = normalizePattern(rawKey)
    if (!pattern) {
      return { rules: [], error: m.jsonEmptyKey }
    }
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) {
      return { rules: [], error: m.jsonEntryMustBeObject(rawKey) }
    }
    const obj = rawVal as Record<string, unknown>
    if (!isValidRate(obj.input) || !isValidRate(obj.output)) {
      return {
        rules: [],
        error: m.jsonInputOutputRequired(rawKey)
      }
    }
    const cacheRead = obj.cacheRead === undefined ? 0 : obj.cacheRead
    const cacheWrite = obj.cacheWrite === undefined ? obj.input : obj.cacheWrite
    if (!isValidRate(cacheRead) || !isValidRate(cacheWrite)) {
      return {
        rules: [],
        error: m.jsonCacheRatesInvalid(rawKey)
      }
    }
    const estimated = typeof obj.estimated === 'boolean' ? obj.estimated : false
    rules.push({
      pattern,
      pricing: {
        input: obj.input,
        cacheRead,
        cacheWrite,
        output: obj.output,
        estimated
      }
    })
  }
  return { rules, error: null }
}

export function resolveModelPricing(
  model: string,
  customRules: readonly PricingRule[] = []
): ModelPricing | null {
  const modelLower = model.trim().toLowerCase()
  if (!modelLower || modelLower === 'unknown' || modelLower === '<synthetic>') {
    return null
  }
  const strippedLower = stripProviderPrefix(modelLower)
  if (customRules.length > 0) {
    const customMatch =
      matchRule(customRules, modelLower) ??
      (strippedLower !== modelLower ? matchRule(customRules, strippedLower) : null)
    if (customMatch) return customMatch
  }
  return (
    matchRule(BUILTIN_RULES, modelLower) ??
    (strippedLower !== modelLower ? matchRule(BUILTIN_RULES, strippedLower) : null)
  )
}

export function calculateCost(tokens: TokenTotals, pricing: ModelPricing | null): CostResult {
  if (!pricing) {
    return { costUsd: null, estimated: false, unknown: true }
  }
  const usd =
    (tokens.input * pricing.input +
      tokens.cacheRead * pricing.cacheRead +
      tokens.cacheWrite * pricing.cacheWrite +
      tokens.output * pricing.output) /
    1_000_000
  return {
    costUsd: usd,
    estimated: pricing.estimated,
    unknown: false
  }
}

export function formatModelDisplayName(model: string, locale: UiLocale = 'en'): string {
  const raw = stripProviderPrefix(model)
  if (!raw || raw === 'unknown') return MESSAGES[locale].unknownModel
  const lower = raw.toLowerCase()

  const exactMap: Record<string, string> = {
    'gemini-4-neon': 'Gemini 4 Neon',
    'gemini-4-carbon': 'Gemini 4 Carbon',
    'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
    'gemini-hydrogen': 'Gemini 4 Hydrogen',
    'gemini-helium': 'Gemini Helium',
    'gemini-4-helium': 'Gemini Helium',
    'gemini-4-argon': 'Gemini 4 Argon',
    'gemini-argon': 'Gemini 4 Argon',
    'gemini-pro-orchestrator-neon': 'Orchestrator Neon',
    'gemini-pro-orchestrator': 'Orchestrator Carbon',
    'gemini-pro-orchestrator-carbon': 'Orchestrator Carbon',
    'gemini-flash-worker-agy': 'Gemini Flash Worker',
    'codex-auto-review': 'Codex Auto Review'
  }
  if (exactMap[lower]) return exactMap[lower]

  const split = splitModelEffort(raw)
  if (split.effort && exactMap[split.baseModel]) {
    return `${exactMap[split.baseModel]} (${split.effort})`
  }

  if (lower.startsWith('claude-')) {
    const cleaned = raw.replace(/-202\d{5}$/, '')
    const parts = cleaned.split('-').filter(Boolean)
    const merged: string[] = []
    for (const part of parts) {
      const isNum = /^\d+$/.test(part)
      if (isNum && merged.length > 0 && /^\d+(?:\.\d+)*$/.test(merged[merged.length - 1])) {
        merged[merged.length - 1] = `${merged[merged.length - 1]}.${part}`
      } else {
        merged.push(part[0].toUpperCase() + part.slice(1))
      }
    }
    return merged.join(' ')
  }
  if (lower.startsWith('gpt-')) {
    const rest = raw.slice(4)
    return (
      'GPT-' +
      rest
        .split('-')
        .map((part) => (part.length > 0 ? part[0].toUpperCase() + part.slice(1) : part))
        .join(' ')
    )
  }
  return raw
}
