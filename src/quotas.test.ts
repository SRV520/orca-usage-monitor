import { assert, describe, test } from 'orca/testing'
import { buildUsageView } from './aggregator.ts'
import { DEFAULT_SETTINGS, type UsageSnapshot } from './protocol.ts'
import { parseAccountListJson } from './quotas.ts'

describe('parseAccountListJson', () => {
  test('extracts antigravity, codex and disconnected claude quotas without leaking emails or ids', () => {
    const raw = JSON.stringify({
      ok: true,
      result: {
        codex: {
          systemDefault: {
            email: 'secret@example.com',
            providerAccountId: 'acc_secret_123'
          }
        },
        antigravity: {
          currentAccount: {
            email: 'other@example.com',
            subject: 'subj_999'
          }
        },
        rateLimits: {
          antigravity: {
            status: 'ok',
            updatedAt: 1000,
            buckets: [
              { id: 'gemini-5h', usedPercent: 12, windowMinutes: 300, resetsAt: 5000 },
              { id: 'gemini-weekly', usedPercent: 31, windowMinutes: 10080, resetsAt: 9000 },
              { id: '3p-5h', usedPercent: 0, windowMinutes: 300, resetsAt: null },
              { id: '3p-weekly', usedPercent: 0, windowMinutes: 10080, resetsAt: null }
            ]
          },
          codex: {
            status: 'ok',
            updatedAt: 2000,
            session: { usedPercent: 0, windowMinutes: 300, resetsAt: 6000, resetDescription: 'сб 04:09' },
            weekly: { usedPercent: 100, windowMinutes: 10080, resetsAt: 8000, resetDescription: 'пн 09:01' }
          },
          claude: {
            status: 'error',
            updatedAt: 3000,
            error: 'Sign in again to use this account.',
            session: null,
            weekly: null,
            usageMetadata: { failureKind: 'missing-credentials' }
          }
        }
      }
    })

    const quotas = parseAccountListJson(raw, 10_000)
    const serialized = JSON.stringify(quotas)
    assert.equal(serialized.includes('secret@example.com'), false)
    assert.equal(serialized.includes('other@example.com'), false)
    assert.equal(serialized.includes('acc_secret_123'), false)
    assert.equal(serialized.includes('subj_999'), false)

    const gem = quotas.find((q) => q.id === 'agy-gemini')!
    assert.equal(gem.status, 'ok')
    assert.equal(gem.session?.usedPercent, 12)
    assert.equal(gem.weekly?.usedPercent, 31)

    const agy3p = quotas.find((q) => q.id === 'agy-3p')!
    assert.equal(agy3p.status, 'ok')
    assert.equal(agy3p.weekly?.usedPercent, 0)

    const codex = quotas.find((q) => q.id === 'codex')!
    assert.equal(codex.status, 'ok')
    assert.equal(codex.weekly?.usedPercent, 100)

    const claude = quotas.find((q) => q.id === 'claude')!
    assert.equal(claude.status, 'disconnected')
    assert.equal(claude.error, null)
  })
})

describe('buildUsageView', () => {
  test('computes cache percent, quota equivalent and filters unpriced models accurately', () => {
    const now = Date.UTC(2026, 11, 18, 14, 0, 0)
    const dayMs = 24 * 60 * 60 * 1000
    const snapshot: UsageSnapshot = {
      updatedAt: now,
      quotasUpdatedAt: now,
      quotasError: null,
      customPricingError: null,
      warnings: [],
      settings: { ...DEFAULT_SETTINGS },
      scanStats: {
        antigravity: { filesScanned: 1, filesFromCache: 0, filesUpdated: 1, skippedLines: 0 },
        codex: { filesScanned: 1, filesFromCache: 0, filesUpdated: 1, skippedLines: 0 },
        claude: { filesScanned: 0, filesFromCache: 0, filesUpdated: 0, skippedLines: 0 }
      },
      quotas: [
        {
          id: 'agy-gemini',
          provider: 'antigravity',
          label: 'Antigravity · Gemini',
          shortLabel: 'AGY Gemini',
          status: 'ok',
          session: { usedPercent: 10, windowMinutes: 300, resetsAt: now + 3600_000, resetDescription: null },
          weekly: { usedPercent: 25, windowMinutes: 10080, resetsAt: now + 4 * dayMs, resetDescription: null },
          updatedAt: now,
          error: null
        }
      ],
      dailyBuckets: [
        {
          date: '2026-12-18',
          provider: 'antigravity',
          quotaGroup: 'agy-gemini',
          model: 'gemini-4-neon-high',
          tokens: { input: 1_000_000, cacheRead: 9_000_000, cacheWrite: 0, output: 100_000, reasoning: 0, steps: 10 }
        },
        {
          date: '2026-12-18',
          provider: 'codex',
          quotaGroup: 'codex',
          model: 'unknown-future-model',
          tokens: { input: 100_000, cacheRead: 0, cacheWrite: 0, output: 10_000, reasoning: 0, steps: 2 }
        }
      ],
      recentBuckets: [
        {
          epochMin: Math.floor((now - 3600_000) / 60_000),
          date: '2026-12-18',
          provider: 'antigravity',
          quotaGroup: 'agy-gemini',
          model: 'gemini-4-neon-high',
          tokens: { input: 1_000_000, cacheRead: 9_000_000, cacheWrite: 0, output: 100_000, reasoning: 0, steps: 10 }
        }
      ]
    }

    const view = buildUsageView(snapshot, '7d', 'all', now)
    assert.equal(view.summary.totalTokens, 10_210_000)
    assert.equal(Math.round(view.summary.cachePercent), 89)
    assert.equal(view.summary.hasUnpriced, true)
    assert.deepEqual(view.summary.unpricedModels, ['unknown-future-model'])
    // Gemini 4 Neon: 1M*3 + 9M*0.15 + 0.1M*15 = 3 + 1.35 + 1.5 = 5.85
    assert.equal(view.summary.costUsd?.toFixed(2), '5.85')
    assert.equal(view.summary.estimated, false)

    // Эквивалент 100% недельной квоты при 25% = x4
    assert.equal(view.quotaEquivalents.length, 1)
    assert.equal(view.quotaEquivalents[0].equiv100Tokens, 10_100_000 * 4)
    assert.equal(view.quotaEquivalents[0].equiv100CostUsd?.toFixed(2), '23.40')

    // Фильтр только Antigravity убирает unknown модель
    const agyOnly = buildUsageView(snapshot, '7d', 'antigravity', now)
    assert.equal(agyOnly.models.length, 1)
    assert.equal(agyOnly.summary.hasUnpriced, false)
  })
})
