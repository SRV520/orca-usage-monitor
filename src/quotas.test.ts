import { assert, describe, test } from 'orca/testing'
import { buildUsageView } from './aggregator.ts'
import { buildCsvExport, buildMarkdownExport } from './export.ts'
import { DEFAULT_SETTINGS, type UsageSnapshot } from './protocol.ts'
import { fetchLiveQuotas, parseAccountListJson, sanitizeCliErrorMessage } from './quotas.ts'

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

  test('sanitizeCliErrorMessage removes Command failed headers and OS paths', () => {
    assert.equal(
      sanitizeCliErrorMessage(
        'Command failed: C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe account list --json '
      ),
      ''
    )
    assert.equal(
      sanitizeCliErrorMessage(
        'Command failed: /Users/demo/Applications/Orca.app/Contents/Resources/bin/orca account list --json\nError: IPC closed'
      ),
      'Error: IPC closed'
    )
  })

  test('fetchLiveQuotas retries transient failures and formats path-free cached errors', async () => {
    const store = new Map<string, string>()
    const storage = {
      async get(key: string) {
        return store.has(key) ? store.get(key)! : null
      },
      async set(key: string, value: unknown) {
        store.set(key, String(value))
      },
      async delete(key: string) {
        store.delete(key)
      },
      async keys() {
        return Array.from(store.keys())
      },
      onDidChange() {
        return { dispose() {} }
      }
    }

    const okJson = JSON.stringify({
      ok: true,
      result: {
        rateLimits: {
          codex: {
            status: 'ok',
            updatedAt: 1000,
            session: { usedPercent: 12, windowMinutes: 300, resetsAt: 5000 },
            weekly: { usedPercent: 40, windowMinutes: 10080, resetsAt: 9000 }
          }
        }
      }
    })

    let calls = 0
    const recovered = await fetchLiveQuotas(storage as never, 10_000, {
      locale: 'ru',
      retryDelaysMs: [1, 1],
      runner: async () => {
        calls++
        if (calls < 3) {
          throw new Error(
            'Command failed: C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe account list --json '
          )
        }
        return okJson
      }
    })
    assert.equal(calls, 3)
    assert.equal(recovered.error, null)
    assert.equal(recovered.errorKind, null)
    assert.equal(recovered.quotas.find((q) => q.id === 'codex')?.weekly?.usedPercent, 40)

    const timeoutRes = await fetchLiveQuotas(storage as never, 20_000, {
      locale: 'ru',
      retryDelaysMs: [1],
      runner: async () => {
        const err = new Error(
          'Command failed: C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe account list --json '
        ) as NodeJS.ErrnoException
        err.code = 'ETIMEDOUT'
        throw err
      }
    })
    assert.equal(timeoutRes.errorKind, 'cached_timeout')
    assert.ok(timeoutRes.error && timeoutRes.error.includes('Показаны сохранённые квоты'))
    assert.equal(timeoutRes.error?.includes('C:\\Users'), false)
    assert.equal(timeoutRes.error?.includes('Command failed'), false)

    const cliFailedRes = await fetchLiveQuotas(storage as never, 25_000, {
      locale: 'en',
      retryDelaysMs: [],
      runner: async () => {
        throw new Error(
          'Command failed: C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe account list --json '
        )
      }
    })
    assert.equal(cliFailedRes.errorKind, 'cached_cli_failed')
    assert.ok(cliFailedRes.error && cliFailedRes.error.includes('Orca CLI was busy or restarting'))
    assert.equal(cliFailedRes.error?.includes('C:\\Users'), false)
  })

  test('preserves recent ok Antigravity quotas during cold-boot warmup and flags warmingProviders', async () => {
    const now = Date.UTC(2026, 11, 25, 13, 0, 0)
    const store = new Map<string, string>()
    store.set(
      'quotas:v1',
      JSON.stringify({
        updatedAt: now - 5 * 60_000,
        quotas: [
          {
            id: 'agy-gemini',
            provider: 'antigravity',
            label: 'Antigravity · Gemini',
            shortLabel: 'AGY Gemini',
            status: 'ok',
            session: { usedPercent: 0, windowMinutes: 300, resetsAt: now + 3600_000, resetDescription: null },
            weekly: { usedPercent: 1, windowMinutes: 10080, resetsAt: now + 86400_000, resetDescription: null },
            updatedAt: now - 5 * 60_000,
            error: null
          },
          {
            id: 'agy-3p',
            provider: 'antigravity',
            label: 'Antigravity · Claude/GPT',
            shortLabel: 'AGY Claude/GPT',
            status: 'ok',
            session: { usedPercent: 0, windowMinutes: 300, resetsAt: null, resetDescription: null },
            weekly: { usedPercent: 3, windowMinutes: 10080, resetsAt: now + 86400_000, resetDescription: null },
            updatedAt: now - 5 * 60_000,
            error: null
          }
        ]
      })
    )
    const storage = {
      async get(key: string) {
        return store.has(key) ? store.get(key)! : null
      },
      async set(key: string, value: unknown) {
        store.set(key, String(value))
      },
      async delete(key: string) {
        store.delete(key)
      },
      async keys() {
        return Array.from(store.keys())
      },
      onDidChange() {
        return { dispose() {} }
      }
    }

    const warmupJson = JSON.stringify({
      ok: true,
      result: {
        rateLimits: {
          antigravity: {
            status: 'unavailable',
            updatedAt: 0,
            buckets: [],
            error: null
          },
          codex: {
            status: 'ok',
            updatedAt: now,
            session: { usedPercent: 2, windowMinutes: 300, resetsAt: now + 3600_000 },
            weekly: { usedPercent: 65, windowMinutes: 10080, resetsAt: now + 86400_000 }
          }
        }
      }
    })

    const res = await fetchLiveQuotas(storage as never, now, {
      locale: 'ru',
      retryDelaysMs: [],
      runner: async () => warmupJson
    })
    assert.equal(res.error, null)
    assert.deepEqual(res.warmingProviders, ['antigravity'])
    assert.equal(res.quotas.find((q) => q.id === 'agy-gemini')?.status, 'ok')
    assert.equal(res.quotas.find((q) => q.id === 'agy-gemini')?.weekly?.usedPercent, 1)
    assert.equal(res.quotas.find((q) => q.id === 'agy-3p')?.weekly?.usedPercent, 3)
    assert.equal(res.quotas.find((q) => q.id === 'codex')?.weekly?.usedPercent, 65)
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

  test('excludes codex-auto-review from quota equivalent, groups efforts, computes daily budget and exports CSV/MD', () => {
    const now = Date.UTC(2026, 11, 18, 14, 0, 0)
    const dayMs = 24 * 60 * 60 * 1000
    const snapshot: UsageSnapshot = {
      updatedAt: now,
      quotasUpdatedAt: now,
      quotasError: null,
      customPricingError: null,
      warnings: [],
      settings: { ...DEFAULT_SETTINGS, dailyBudgetUsd: 10 },
      scanStats: {
        antigravity: { filesScanned: 2, filesFromCache: 0, filesUpdated: 2, skippedLines: 0 },
        codex: { filesScanned: 1, filesFromCache: 0, filesUpdated: 1, skippedLines: 0 },
        claude: { filesScanned: 0, filesFromCache: 0, filesUpdated: 0, skippedLines: 0 }
      },
      quotas: [
        {
          id: 'codex',
          provider: 'codex',
          label: 'Codex',
          shortLabel: 'Codex',
          status: 'ok',
          session: { usedPercent: 10, windowMinutes: 300, resetsAt: now + 3600_000, resetDescription: null },
          weekly: { usedPercent: 50, windowMinutes: 10080, resetsAt: now + 3 * dayMs, resetDescription: null },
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
          tokens: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, steps: 5 }
        },
        {
          date: '2026-12-18',
          provider: 'antigravity',
          quotaGroup: 'agy-gemini',
          model: 'gemini-4-neon-medium',
          tokens: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, steps: 4 }
        },
        {
          date: '2026-12-18',
          provider: 'codex',
          quotaGroup: 'codex',
          model: 'gpt-6.2-sol',
          tokens: { input: 2_000_000, cacheRead: 0, cacheWrite: 0, output: 200_000, reasoning: 0, steps: 10 }
        },
        {
          date: '2026-12-18',
          provider: 'codex',
          quotaGroup: 'codex',
          model: 'codex-auto-review',
          tokens: { input: 5_000_000, cacheRead: 0, cacheWrite: 0, output: 500_000, reasoning: 0, steps: 30 }
        },
        {
          date: '2026-12-17',
          provider: 'antigravity',
          quotaGroup: 'agy-gemini',
          model: 'gemini-helium-medium',
          tokens: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 100_000, reasoning: 0, steps: 3 }
        }
      ],
      recentBuckets: [
        {
          epochMin: Math.floor((now - 3600_000) / 60_000),
          date: '2026-12-18',
          provider: 'codex',
          quotaGroup: 'codex',
          model: 'gpt-6.2-sol',
          tokens: { input: 2_000_000, cacheRead: 0, cacheWrite: 0, output: 200_000, reasoning: 0, steps: 10 }
        },
        {
          epochMin: Math.floor((now - 3600_000) / 60_000),
          date: '2026-12-18',
          provider: 'codex',
          quotaGroup: 'codex',
          model: 'codex-auto-review',
          tokens: { input: 5_000_000, cacheRead: 0, cacheWrite: 0, output: 500_000, reasoning: 0, steps: 30 }
        }
      ]
    }

    const grouped = buildUsageView(snapshot, '7d', 'all', now, 'en', { groupModels: true })
    assert.equal(grouped.hasGroupingCandidates, true)

    const neon = grouped.models.find((m) => m.model === 'gemini-4-neon')!
    assert.ok(neon)
    assert.equal(neon.displayName, 'Gemini 4 Neon')
    assert.deepEqual(neon.efforts, ['high', 'medium'])
    assert.equal(neon.tokens.input, 2_000_000)
    assert.equal(neon.costUsd?.toFixed(2), '6.00')

    const review = grouped.models.find((m) => m.model === 'codex-auto-review')!
    assert.ok(review)
    assert.equal(review.costUsd, 0)

    // Codex quota equivalent must ignore codex-auto-review tokens (2.2M * 2 = 4.4M, not 7.7M * 2)
    assert.equal(grouped.quotaEquivalents.length, 1)
    assert.equal(grouped.quotaEquivalents[0].weekTokens, 2_200_000)
    assert.equal(grouped.quotaEquivalents[0].equiv100Tokens, 4_400_000)
    // gpt-6.2-sol: 2M*$2 + 0.2M*$10 = $6.00 -> 100% = $12.00
    assert.equal(grouped.quotaEquivalents[0].equiv100CostUsd?.toFixed(2), '12.00')

    // Daily budget: today = $6.00 (neon) + $6.00 (sol) + $0.00 (auto-review) = $12.00 vs $10 => 120%, danger
    assert.ok(grouped.budget)
    assert.equal(grouped.budget.todayCostUsd.toFixed(2), '12.00')
    assert.equal(Math.round(grouped.budget.todayPercent), 120)
    assert.equal(grouped.budget.tone, 'danger')
    assert.equal(grouped.budget.periodActiveDays, 2)
    assert.equal(grouped.budget.daysOverBudget, 1)

    const csv = buildCsvExport(grouped, snapshot, 'en')
    assert.equal(csv.filename, 'usage-7d-2026-12-18.csv')
    assert.ok(csv.content.startsWith('\uFEFFsection,date,'))
    assert.ok(csv.content.includes('daily,2026-12-18'))
    assert.ok(csv.content.includes('model,,antigravity,agy-gemini,gemini-4-neon,high medium'))
    assert.ok(csv.content.includes('summary,,all'))

    const md = buildMarkdownExport(grouped, snapshot, 'ru')
    assert.equal(md.filename, 'usage-7d-2026-12-18.md')
    assert.ok(md.content.includes('Дневной бюджет (сегодня)'))
    assert.ok(md.content.includes('Gemini 4 Neon (high · medium)'))
    assert.ok(md.content.includes('Gemini Helium (medium)'))
  })
})
