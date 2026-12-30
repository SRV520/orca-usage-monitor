// Mock check scenarios for `orca plugin check` and `orca plugin shot --scenario <name>`.
// Contains only synthetic demo data.
import { defineCheck } from 'orca/testing'
import { createEmptyScanStats, DEFAULT_SETTINGS, type UsageSnapshot } from './protocol.ts'

const NOW = Date.UTC(2026, 11, 18, 14, 22, 0)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const BASE_QUOTAS: UsageSnapshot['quotas'] = [
  {
    id: 'agy-gemini',
    provider: 'antigravity',
    label: 'Antigravity · Gemini',
    shortLabel: 'AGY Gemini',
    status: 'ok',
    session: { usedPercent: 18, windowMinutes: 300, resetsAt: NOW + 3 * HOUR, resetDescription: null },
    weekly: { usedPercent: 31, windowMinutes: 10080, resetsAt: NOW + 5 * DAY, resetDescription: null },
    updatedAt: NOW,
    error: null
  },
  {
    id: 'agy-3p',
    provider: 'antigravity',
    label: 'Antigravity · Claude/GPT',
    shortLabel: 'AGY Claude/GPT',
    status: 'ok',
    session: { usedPercent: 5, windowMinutes: 300, resetsAt: NOW + 4 * HOUR, resetDescription: null },
    weekly: { usedPercent: 12, windowMinutes: 10080, resetsAt: NOW + 5 * DAY, resetDescription: null },
    updatedAt: NOW,
    error: null
  },
  {
    id: 'codex',
    provider: 'codex',
    label: 'Codex',
    shortLabel: 'Codex',
    status: 'ok',
    session: { usedPercent: 14, windowMinutes: 300, resetsAt: NOW + 2 * HOUR, resetDescription: null },
    weekly: { usedPercent: 74, windowMinutes: 10080, resetsAt: NOW + 2 * DAY, resetDescription: null },
    updatedAt: NOW,
    error: null
  },
  {
    id: 'claude',
    provider: 'claude',
    label: 'Claude Code',
    shortLabel: 'Claude Code',
    status: 'disconnected',
    session: null,
    weekly: null,
    updatedAt: NOW,
    error: null
  }
]

const LOADED_EN: UsageSnapshot = {
  updatedAt: NOW,
  quotasUpdatedAt: NOW,
  quotasError: null,
  settings: { ...DEFAULT_SETTINGS, language: 'en' },
  customPricingError: null,
  warnings: [],
  scanStats: {
    ...createEmptyScanStats(),
    antigravity: { filesScanned: 12, filesFromCache: 11, filesUpdated: 1, skippedLines: 0 },
    codex: { filesScanned: 24, filesFromCache: 23, filesUpdated: 1, skippedLines: 0 },
    claude: { filesScanned: 18, filesFromCache: 18, filesUpdated: 0, skippedLines: 0 }
  },
  quotas: BASE_QUOTAS,
  dailyBuckets: [
    {
      date: '2026-12-18',
      provider: 'antigravity',
      quotaGroup: 'agy-gemini',
      model: 'gemini-4-neon-high',
      tokens: { input: 1_240_000, cacheRead: 18_400_000, cacheWrite: 0, output: 192_000, reasoning: 0, steps: 120 }
    },
    {
      date: '2026-12-18',
      provider: 'antigravity',
      quotaGroup: 'agy-gemini',
      model: 'gemini-4-neon-medium',
      tokens: { input: 220_000, cacheRead: 3_100_000, cacheWrite: 0, output: 28_000, reasoning: 0, steps: 18 }
    },
    {
      date: '2026-12-18',
      provider: 'antigravity',
      quotaGroup: 'agy-gemini',
      model: 'gemini-helium-medium',
      tokens: { input: 180_000, cacheRead: 1_900_000, cacheWrite: 0, output: 24_000, reasoning: 0, steps: 15 }
    },
    {
      date: '2026-12-18',
      provider: 'antigravity',
      quotaGroup: 'agy-gemini',
      model: 'gemini-flash-worker-agy',
      tokens: { input: 480_000, cacheRead: 6_200_000, cacheWrite: 0, output: 94_000, reasoning: 0, steps: 42 }
    },
    {
      date: '2026-12-17',
      provider: 'codex',
      quotaGroup: 'codex',
      model: 'gpt-6.3-astra',
      tokens: { input: 620_000, cacheRead: 14_800_000, cacheWrite: 0, output: 54_000, reasoning: 9_200, steps: 86 }
    },
    {
      date: '2026-12-16',
      provider: 'claude',
      quotaGroup: 'claude',
      model: 'claude-opus-5-5',
      tokens: { input: 1_500, cacheRead: 9_100_000, cacheWrite: 240_000, output: 41_000, reasoning: 14_000, steps: 38 }
    }
  ],
  recentBuckets: [
    {
      epochMin: Math.floor((NOW - 2 * HOUR) / MINUTE),
      date: '2026-12-18',
      provider: 'antigravity',
      quotaGroup: 'agy-gemini',
      model: 'gemini-4-neon-high',
      tokens: { input: 1_240_000, cacheRead: 18_400_000, cacheWrite: 0, output: 192_000, reasoning: 0, steps: 120 }
    },
    {
      epochMin: Math.floor((NOW - 24 * HOUR) / MINUTE),
      date: '2026-12-17',
      provider: 'codex',
      quotaGroup: 'codex',
      model: 'gpt-6.3-astra',
      tokens: { input: 620_000, cacheRead: 14_800_000, cacheWrite: 0, output: 54_000, reasoning: 9_200, steps: 86 }
    }
  ]
}

const LOADED_RU: UsageSnapshot = {
  ...LOADED_EN,
  settings: { ...DEFAULT_SETTINGS, language: 'ru', dailyBudgetUsd: 25 },
  quotas: LOADED_EN.quotas.map((q) =>
    q.id === 'agy-gemini' && q.weekly
      ? {
          ...q,
          weekly: {
            ...q.weekly,
            usedPercent: 3,
            midWindowResetAt: NOW - 3 * HOUR
          }
        }
      : q
  ),
  recentBuckets: [
    ...LOADED_EN.recentBuckets,
    {
      epochMin: Math.floor((NOW - 24 * HOUR) / MINUTE),
      date: '2026-12-17',
      provider: 'antigravity',
      quotaGroup: 'agy-gemini',
      model: 'gemini-4-neon-high',
      tokens: { input: 2_000_000, cacheRead: 12_000_000, cacheWrite: 0, output: 100_000, reasoning: 0, steps: 40 }
    }
  ]
}

const EMPTY_SNAPSHOT: UsageSnapshot = {
  updatedAt: NOW,
  quotasUpdatedAt: NOW,
  quotasError: null,
  settings: { ...DEFAULT_SETTINGS, language: 'en' },
  customPricingError: null,
  warnings: [],
  scanStats: createEmptyScanStats(),
  quotas: [
    {
      id: 'agy-gemini',
      provider: 'antigravity',
      label: 'Antigravity · Gemini',
      shortLabel: 'AGY Gemini',
      status: 'unavailable',
      session: null,
      weekly: null,
      updatedAt: NOW,
      error: null
    },
    {
      id: 'claude',
      provider: 'claude',
      label: 'Claude Code',
      shortLabel: 'Claude Code',
      status: 'disconnected',
      session: null,
      weekly: null,
      updatedAt: NOW,
      error: null
    }
  ],
  dailyBuckets: [],
  recentBuckets: []
}

const UNPRICED_AND_ERRORS_SNAPSHOT: UsageSnapshot = {
  ...LOADED_EN,
  quotasError: null,
  quotasErrorKind: 'cached_timeout',
  customPricingError: 'JSON error in customPricingJson: Unexpected token }',
  dailyBuckets: [
    {
      date: '2026-12-18',
      provider: 'codex',
      quotaGroup: 'codex',
      model: 'mystery-experimental-model',
      tokens: { input: 100_000, cacheRead: 400_000, cacheWrite: 0, output: 10_000, reasoning: 0, steps: 8 }
    }
  ],
  recentBuckets: []
}

export default defineCheck({
  loadedEn: {
    requests: {
      'usage.getSnapshot': () => LOADED_EN,
      'usage.refresh': () => LOADED_EN
    }
  },
  loadedRu: {
    requests: {
      'usage.getSnapshot': () => LOADED_RU,
      'usage.refresh': () => LOADED_RU
    }
  },
  empty: {
    requests: {
      'usage.getSnapshot': () => EMPTY_SNAPSHOT,
      'usage.refresh': () => EMPTY_SNAPSHOT
    }
  },
  unpricedAndErrors: {
    requests: {
      'usage.getSnapshot': () => UNPRICED_AND_ERRORS_SNAPSHOT,
      'usage.refresh': () => UNPRICED_AND_ERRORS_SNAPSHOT
    }
  }
})
