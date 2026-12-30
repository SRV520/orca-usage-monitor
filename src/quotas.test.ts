import { assert, describe, test } from 'orca/testing'
import { buildUsageView, detectColdStartSessionResetAnchor } from './aggregator.ts'
import { buildCsvExport, buildMarkdownExport } from './export.ts'
import { createEmptyScanStats, DEFAULT_SETTINGS, type UsageSnapshot } from './protocol.ts'
import {
  applyMidWindowResetTracking,
  fetchLiveQuotas,
  parseAccountListJson,
  sanitizeCliErrorMessage,
  updateWeeklyResetTrackers
} from './quotas.ts'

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

  test('parses multi-account quotas and OpenCode/Gemini CLI without leaking emails, ids or displayNames', () => {
    const now = Date.UTC(2026, 11, 29, 8, 0, 0)
    const raw = JSON.stringify({
      ok: true,
      result: {
        rateLimits: {
          antigravity: {
            status: 'ok',
            updatedAt: now,
            buckets: [
              { id: 'gemini-5h', usedPercent: 5, windowMinutes: 300, resetsAt: now + 3600_000 },
              { id: 'gemini-weekly', usedPercent: 15, windowMinutes: 10080, resetsAt: now + 86400_000 }
            ]
          },
          antigravityAccounts: [
            {
              accountId: 'agy_acc_inactive',
              email: 'second@example.com',
              displayName: 'Second Personal Name',
              active: false,
              rateLimits: {
                status: 'ok',
                updatedAt: now - 1000,
                buckets: [
                  { id: 'gemini-weekly', usedPercent: 40, windowMinutes: 10080, resetsAt: now + 86400_000 }
                ]
              }
            },
            {
              accountId: 'agy_acc_active',
              email: 'first@example.com',
              displayName: 'Primary Personal Name',
              active: true,
              rateLimits: null
            },
            {
              accountId: 'agy_acc_unread',
              email: 'third@example.com',
              displayName: 'Unread Name',
              active: false,
              rateLimits: null
            }
          ],
          codex: {
            status: 'ok',
            updatedAt: now,
            session: { usedPercent: 10, windowMinutes: 300, resetsAt: now + 3600_000 },
            weekly: { usedPercent: 15, windowMinutes: 10080, resetsAt: now + 86400_000 },
            usageMetadata: { readingAccount: { accountId: 'cdx_active_id', runtime: 'host', wslDistro: null } }
          },
          inactiveCodexAccounts: [
            {
              accountId: 'cdx_active_id',
              updatedAt: now,
              isFetching: false,
              rateLimits: { status: 'ok', updatedAt: now, weekly: { usedPercent: 15, windowMinutes: 10080, resetsAt: now + 86400_000 } }
            },
            {
              accountId: 'cdx_other_id',
              updatedAt: now - 5000,
              isFetching: false,
              rateLimits: { status: 'ok', updatedAt: now - 5000, weekly: { usedPercent: 75, windowMinutes: 10080, resetsAt: now + 86400_000 } }
            }
          ],
          claude: {
            status: 'unavailable',
            updatedAt: now,
            usageMetadata: { failureKind: 'missing-credentials' }
          },
          inactiveClaudeAccounts: [
            {
              accountId: 'cld_other_id',
              updatedAt: now,
              isFetching: false,
              rateLimits: { status: 'ok', updatedAt: now, weekly: { usedPercent: 20, windowMinutes: 10080, resetsAt: now + 86400_000 } }
            }
          ],
          opencodeGo: {
            status: 'ok',
            updatedAt: now,
            session: { usedPercent: 5, windowMinutes: 300, resetsAt: now + 3600_000 },
            weekly: { usedPercent: 12, windowMinutes: 10080, resetsAt: now + 86400_000 },
            monthly: { usedPercent: 28, windowMinutes: 43200, resetsAt: now + 10 * 86400_000 }
          },
          gemini: {
            status: 'ok',
            updatedAt: now,
            session: { usedPercent: 3, windowMinutes: 300, resetsAt: now + 3600_000 },
            weekly: { usedPercent: 9, windowMinutes: 10080, resetsAt: now + 86400_000 }
          }
        }
      }
    })

    const quotas = parseAccountListJson(raw, now)
    const serialized = JSON.stringify(quotas)
    for (const secret of [
      'first@example.com',
      'second@example.com',
      'third@example.com',
      'Primary Personal Name',
      'Second Personal Name',
      'Unread Name',
      'agy_acc_',
      'cdx_active_id',
      'cdx_other_id',
      'cld_other_id'
    ]) {
      assert.equal(serialized.includes(secret), false, `leaked secret: ${secret}`)
    }

    assert.equal(quotas.find((q) => q.id === 'agy-gemini')?.label, 'Antigravity #1 · Gemini')
    assert.equal(quotas.find((q) => q.id === 'agy-gemini')?.isActiveAccount, true)
    assert.equal(quotas.find((q) => q.id === 'agy-gemini:2')?.label, 'Antigravity #2 · Gemini')
    assert.equal(quotas.find((q) => q.id === 'agy-gemini:2')?.weekly?.usedPercent, 40)
    assert.equal(quotas.find((q) => q.id === 'agy-gemini:3')?.label, 'Antigravity #3')
    assert.equal(quotas.find((q) => q.id === 'agy-gemini:3')?.status, 'unavailable')

    assert.equal(quotas.filter((q) => q.provider === 'codex').length, 2)
    assert.equal(quotas.find((q) => q.id === 'codex')?.label, 'Codex #1')
    assert.equal(quotas.find((q) => q.id === 'codex:2')?.label, 'Codex #2')
    assert.equal(quotas.find((q) => q.id === 'codex:2')?.weekly?.usedPercent, 75)

    assert.equal(quotas.find((q) => q.id === 'claude')?.label, 'Claude Code #1')
    assert.equal(quotas.find((q) => q.id === 'claude')?.status, 'disconnected')
    assert.equal(quotas.find((q) => q.id === 'claude:2')?.label, 'Claude Code #2')
    assert.equal(quotas.find((q) => q.id === 'claude:2')?.weekly?.usedPercent, 20)

    const oc = quotas.find((q) => q.id === 'opencode')!
    assert.equal(oc.label, 'OpenCode Go')
    assert.equal(oc.monthly?.usedPercent, 28)

    const gm = quotas.find((q) => q.id === 'gemini')!
    assert.equal(gm.label, 'Gemini CLI')
    assert.equal(gm.weekly?.usedPercent, 9)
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
        ...createEmptyScanStats(),
        antigravity: { filesScanned: 1, filesFromCache: 0, filesUpdated: 1, skippedLines: 0 },
        codex: { filesScanned: 1, filesFromCache: 0, filesUpdated: 1, skippedLines: 0 }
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
        ...createEmptyScanStats(),
        antigravity: { filesScanned: 2, filesFromCache: 0, filesUpdated: 2, skippedLines: 0 },
        codex: { filesScanned: 1, filesFromCache: 0, filesUpdated: 1, skippedLines: 0 }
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
    const csvLines = csv.content.slice(1).trim().split('\r\n')
    assert.ok(csvLines[0].endsWith(',cost_usd,cost_partial'))
    for (const line of csvLines.slice(1)) {
      assert.ok(line.endsWith(',false'), `expected cost_partial=false on row: ${line}`)
    }
    assert.ok(csv.content.includes('daily,2026-12-18'))
    assert.ok(csv.content.includes('model,,antigravity,agy-gemini,gemini-4-neon,high medium'))
    assert.ok(csv.content.includes('summary,,all'))

    const md = buildMarkdownExport(grouped, snapshot, 'ru')
    assert.equal(md.filename, 'usage-7d-2026-12-18.md')
    assert.ok(md.content.includes('Дневной бюджет (сегодня)'))
    assert.ok(md.content.includes('Gemini 4 Neon (high · medium)'))
    assert.ok(md.content.includes('Gemini Helium (medium)'))
  })

  test('marks cost_partial in CSV and warns in Markdown when priced and unpriced models mix', () => {
    const now = Date.UTC(2026, 11, 18, 14, 0, 0)
    const snapshot: UsageSnapshot = {
      updatedAt: now,
      quotasUpdatedAt: now,
      quotasError: null,
      customPricingError: null,
      warnings: [],
      settings: {
        ...DEFAULT_SETTINGS,
        customPricingJson: JSON.stringify({
          'priced-model': { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 },
          'mix-model-high': { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 }
        })
      },
      scanStats: {
        ...createEmptyScanStats(),
        antigravity: { filesScanned: 1, filesFromCache: 0, filesUpdated: 1, skippedLines: 0 },
        codex: { filesScanned: 1, filesFromCache: 0, filesUpdated: 1, skippedLines: 0 }
      },
      quotas: [],
      dailyBuckets: [
        {
          date: '2026-12-18',
          provider: 'codex',
          quotaGroup: 'codex',
          model: 'priced-model',
          tokens: { input: 100_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, steps: 2 }
        },
        {
          date: '2026-12-18',
          provider: 'codex',
          quotaGroup: 'codex',
          model: 'unpriced-model',
          tokens: { input: 200_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, steps: 3 }
        },
        {
          date: '2026-12-17',
          provider: 'codex',
          quotaGroup: 'codex',
          model: 'priced-model',
          tokens: { input: 50_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, steps: 1 }
        },
        {
          date: '2026-12-16',
          provider: 'codex',
          quotaGroup: 'codex',
          model: 'unpriced-model',
          tokens: { input: 80_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, steps: 1 }
        },
        {
          date: '2026-12-15',
          provider: 'antigravity',
          quotaGroup: 'agy-gemini',
          model: 'mix-model-high',
          tokens: { input: 10_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, steps: 1 }
        },
        {
          date: '2026-12-15',
          provider: 'antigravity',
          quotaGroup: 'agy-gemini',
          model: 'mix-model-low',
          tokens: { input: 20_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, steps: 1 }
        }
      ],
      recentBuckets: []
    }

    const view = buildUsageView(snapshot, '7d', 'all', now, 'ru', { groupModels: true })
    const csv = buildCsvExport(view, snapshot, 'ru')
    assert.ok(csv.content.startsWith('\uFEFF'))
    const lines = csv.content.slice(1).trim().split('\r\n')
    const headers = lines[0].split(',')
    assert.deepEqual(headers.slice(-2), ['cost_usd', 'cost_partial'])

    const rows = lines.slice(1).map((line) => {
      const cells = line.split(',')
      const row: Record<string, string> = {}
      headers.forEach((h, i) => {
        row[h] = cells[i] ?? ''
      })
      return row
    })

    const day18 = rows.find((r) => r.section === 'daily' && r.date === '2026-12-18')!
    assert.equal(day18.total_tokens, '300000')
    assert.equal(day18.cost_usd, '1.000000')
    assert.equal(day18.cost_partial, 'true')

    const day17 = rows.find((r) => r.section === 'daily' && r.date === '2026-12-17')!
    assert.equal(day17.cost_usd, '0.500000')
    assert.equal(day17.cost_partial, 'false')

    const day16 = rows.find((r) => r.section === 'daily' && r.date === '2026-12-16')!
    assert.equal(day16.cost_usd, '')
    assert.equal(day16.cost_partial, 'false')

    const pricedModel = rows.find((r) => r.section === 'model' && r.model === 'priced-model')!
    assert.equal(pricedModel.cost_usd, '1.500000')
    assert.equal(pricedModel.cost_partial, 'false')

    const unpricedModel = rows.find((r) => r.section === 'model' && r.model === 'unpriced-model')!
    assert.equal(unpricedModel.cost_usd, '')
    assert.equal(unpricedModel.cost_partial, 'false')

    const mixModel = rows.find((r) => r.section === 'model' && r.model === 'mix-model')!
    assert.equal(mixModel.total_tokens, '30000')
    assert.equal(mixModel.cost_usd, '0.100000')
    assert.equal(mixModel.cost_partial, 'true')

    const summary = rows.find((r) => r.section === 'summary')!
    assert.equal(summary.cost_usd, '1.600000')
    assert.equal(summary.cost_partial, 'true')

    const md = buildMarkdownExport(view, snapshot, 'ru')
    assert.ok(md.content.includes('Часть моделей без тарифа'))
    assert.ok(md.content.includes('$1.60*'))
    assert.ok(md.content.includes('$0.10*'))
  })

  test('protects weekly quota equivalent across mid-window resets, cold starts, and multi-account sums', () => {
    const dayMs = 24 * 60 * 60 * 1000
    const now = Date.UTC(2026, 11, 29, 4, 32, 0)
    const weekResetsAt = Date.UTC(2027, 0, 3, 10, 38, 0)
    const sessResetsAt = Date.UTC(2026, 11, 29, 9, 18, 0)

    // Layer 2: sharp drop inside same scheduled weekly cycle (48% -> 4%) sets midWindowResetAt
    const prevBucket = {
      id: 'agy-gemini',
      quotaGroup: 'agy-gemini' as const,
      provider: 'antigravity' as const,
      label: 'Antigravity · Gemini',
      shortLabel: 'AGY Gemini',
      status: 'ok' as const,
      session: { usedPercent: 5, windowMinutes: 300, resetsAt: sessResetsAt, resetDescription: null },
      weekly: { usedPercent: 48, windowMinutes: 10080, resetsAt: weekResetsAt, resetDescription: null },
      updatedAt: now - 60_000,
      error: null
    }
    const afterDrop = applyMidWindowResetTracking(
      [
        {
          ...prevBucket,
          weekly: { usedPercent: 4, windowMinutes: 10080, resetsAt: weekResetsAt, resetDescription: null },
          updatedAt: now
        }
      ],
      [prevBucket],
      now
    )
    assert.equal(afterDrop[0].weekly?.midWindowResetAt, now - 60_000)

    // Subsequent poll (4% -> 14%) keeps the same midWindowResetAt
    const later = applyMidWindowResetTracking(
      [
        {
          ...afterDrop[0],
          weekly: { usedPercent: 14, windowMinutes: 10080, resetsAt: weekResetsAt, resetDescription: null },
          updatedAt: now + 300_000
        }
      ],
      afterDrop,
      now + 300_000
    )
    assert.equal(later[0].weekly?.midWindowResetAt, now - 60_000)

    // Scheduled rollover (+7 days) clears midWindowResetAt
    const rolled = applyMidWindowResetTracking(
      [
        {
          ...later[0],
          weekly: { usedPercent: 2, windowMinutes: 10080, resetsAt: weekResetsAt + 7 * dayMs, resetDescription: null },
          updatedAt: weekResetsAt + 60_000
        }
      ],
      later,
      weekResetsAt + 60_000
    )
    assert.equal(rolled[0].weekly?.midWindowResetAt, null)

    // Layer 3 cold-start (Dec 29 scenario: no cached pre-reset snapshot, weekly 2%, 5h session 7%)
    const coldSnapshot: UsageSnapshot = {
      updatedAt: now,
      quotasUpdatedAt: now,
      quotasError: null,
      customPricingError: null,
      warnings: [],
      settings: {
        ...DEFAULT_SETTINGS,
        customPricingJson: JSON.stringify({
          'custom-agy': { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 }
        })
      },
      scanStats: createEmptyScanStats(),
      quotas: [
        {
          id: 'agy-gemini',
          quotaGroup: 'agy-gemini',
          provider: 'antigravity',
          label: 'Antigravity · Gemini',
          shortLabel: 'AGY Gemini',
          status: 'ok',
          session: { usedPercent: 7, windowMinutes: 300, resetsAt: sessResetsAt, resetDescription: null },
          weekly: { usedPercent: 2, windowMinutes: 10080, resetsAt: weekResetsAt, resetDescription: null },
          updatedAt: now,
          error: null
        },
        {
          id: 'codex',
          quotaGroup: 'codex',
          provider: 'codex',
          label: 'Codex #1',
          shortLabel: 'Codex #1',
          accountIndex: 1,
          isActiveAccount: true,
          status: 'ok',
          session: { usedPercent: 5, windowMinutes: 300, resetsAt: sessResetsAt, resetDescription: null },
          weekly: { usedPercent: 15, windowMinutes: 10080, resetsAt: weekResetsAt, resetDescription: null },
          updatedAt: now,
          error: null
        },
        {
          id: 'codex:2',
          quotaGroup: 'codex',
          provider: 'codex',
          label: 'Codex #2',
          shortLabel: 'Codex #2',
          accountIndex: 2,
          isActiveAccount: false,
          status: 'ok',
          session: null,
          weekly: { usedPercent: 75, windowMinutes: 10080, resetsAt: weekResetsAt, resetDescription: null },
          updatedAt: now,
          error: null
        }
      ],
      dailyBuckets: [],
      recentBuckets: [
        // Pre-reset Sun-Mon burn: 386M tokens / $126.00
        {
          epochMin: Math.floor(Date.UTC(2026, 11, 28, 10, 0, 0) / 60_000),
          date: '2026-12-28',
          provider: 'antigravity',
          quotaGroup: 'agy-gemini',
          model: 'custom-agy',
          tokens: { input: 12_600_000, cacheRead: 373_400_000, cacheWrite: 0, output: 0, reasoning: 0, steps: 200 }
        },
        // Post-reset Tue morning burn: 6.4M tokens / $4.00
        {
          epochMin: Math.floor(Date.UTC(2026, 11, 29, 4, 0, 0) / 60_000),
          date: '2026-12-29',
          provider: 'antigravity',
          quotaGroup: 'agy-gemini',
          model: 'custom-agy',
          tokens: { input: 400_000, cacheRead: 6_000_000, cacheWrite: 0, output: 0, reasoning: 0, steps: 50 }
        },
        // Multi-account Codex combined burn: 9M tokens across 15% + 75% = 90%
        {
          epochMin: Math.floor(Date.UTC(2026, 11, 28, 12, 0, 0) / 60_000),
          date: '2026-12-28',
          provider: 'codex',
          quotaGroup: 'codex',
          model: 'gpt-6.2-sol',
          tokens: { input: 1_000_000, cacheRead: 8_000_000, cacheWrite: 0, output: 0, reasoning: 0, steps: 40 }
        }
      ]
    }

    const detectedAnchor = detectColdStartSessionResetAnchor(
      coldSnapshot.quotas[0],
      coldSnapshot.recentBuckets,
      now
    )
    assert.equal(detectedAnchor, Date.UTC(2026, 11, 29, 4, 0, 0))

    const view = buildUsageView(coldSnapshot, 'quota_week', 'all', now, 'ru')
    const agyEq = view.quotaEquivalents.find((e) => e.quotaGroup === 'agy-gemini')!
    assert.ok(agyEq)
    assert.equal(agyEq.resetAdjusted, true)
    assert.equal(agyEq.lowSample, true)
    assert.equal(agyEq.equiv100Tokens, 320_000_000)
    assert.equal(agyEq.equiv100CostUsd?.toFixed(2), '200.00')

    const cdxEq = view.quotaEquivalents.find((e) => e.quotaGroup === 'codex')!
    assert.ok(cdxEq)
    assert.equal(cdxEq.accountCount, 2)
    assert.equal(cdxEq.usedPercent, 90)
    assert.equal(cdxEq.lowSample, false)
    assert.equal(cdxEq.resetAdjusted, false)
    assert.equal(cdxEq.equiv100Tokens, 10_000_000)
  })

  test('preserves midWindowResetAt across wake-from-sleep errors, rebounds from 0% glitch, and blocks weekly > session cold-start anchors', () => {
    const dayMs = 24 * 60 * 60 * 1000
    const weekResetsAt = Date.UTC(2027, 0, 3, 10, 38, 0)
    const tDrop = Date.UTC(2026, 11, 29, 4, 30, 0)
    const tEve = Date.UTC(2026, 11, 29, 19, 0, 0)
    const tWakeErr = Date.UTC(2026, 11, 30, 3, 2, 0)
    const tWakeOk = Date.UTC(2026, 11, 30, 3, 12, 0)
    const sessResetsAt = Date.UTC(2026, 11, 30, 8, 0, 0)

    const makeAgy = (
      status: 'ok' | 'error',
      weeklyPct: number,
      sessionPct: number,
      updatedAt: number
    ) => ({
      id: 'agy-gemini',
      quotaGroup: 'agy-gemini' as const,
      provider: 'antigravity' as const,
      label: 'Antigravity · Gemini',
      shortLabel: 'AGY Gemini',
      status,
      session:
        status === 'ok'
          ? { usedPercent: sessionPct, windowMinutes: 300, resetsAt: sessResetsAt, resetDescription: null }
          : null,
      weekly:
        status === 'ok'
          ? { usedPercent: weeklyPct, windowMinutes: 10080, resetsAt: weekResetsAt, resetDescription: null }
          : null,
      updatedAt,
      error: null
    })

    // Poll 0 -> Poll 1: real drop 48% -> 4% sets midWindowResetAt
    let state = updateWeeklyResetTrackers(
      [makeAgy('ok', 4, 5, tDrop)],
      {
        'agy-gemini': {
          peakUsedPercent: 48,
          lastUsedPercent: 48,
          lastOkAt: tDrop - 60_000,
          resetsAt: weekResetsAt,
          midWindowResetAt: null
        }
      },
      tDrop
    )
    const realAnchor = state.quotas[0].weekly?.midWindowResetAt
    assert.equal(realAnchor, tDrop - 60_000)

    // Poll 2: steady progress to 39% preserves realAnchor
    state = updateWeeklyResetTrackers([makeAgy('ok', 39, 15, tEve)], state.trackers, tEve)
    assert.equal(state.quotas[0].weekly?.midWindowResetAt, realAnchor)

    // Poll 3: wake-from-sleep error keeps tracker intact
    state = updateWeeklyResetTrackers([makeAgy('error', 0, 0, tWakeErr)], state.trackers, tWakeErr)
    assert.equal(state.trackers['agy-gemini'].midWindowResetAt, realAnchor)
    assert.equal(state.trackers['agy-gemini'].peakUsedPercent, 39)

    // Poll 4: recovery to weekly 40% / session 3% still keeps realAnchor
    state = updateWeeklyResetTrackers([makeAgy('ok', 40, 3, tWakeOk)], state.trackers, tWakeOk)
    assert.equal(state.quotas[0].weekly?.midWindowResetAt, realAnchor)

    // Transient 0% glitch followed by rebound to 40% (session 3%) restores realAnchor
    const afterGlitch = updateWeeklyResetTrackers(
      [makeAgy('ok', 0, 0, tWakeOk + 60_000)],
      state.trackers,
      tWakeOk + 60_000
    )
    const afterRebound = updateWeeklyResetTrackers(
      [makeAgy('ok', 40, 3, tWakeOk + 120_000)],
      afterGlitch.trackers,
      tWakeOk + 120_000
    )
    assert.equal(afterRebound.quotas[0].weekly?.midWindowResetAt, realAnchor)

    // Cold-start detector MUST return null when weekly (40%) > session (3%)
    const bogus = detectColdStartSessionResetAnchor(
      makeAgy('ok', 40, 3, tWakeOk),
      [
        {
          epochMin: Math.floor((tEve - dayMs * 0) / 60_000),
          date: '2026-12-29',
          provider: 'antigravity',
          quotaGroup: 'agy-gemini',
          model: 'gemini-helium-high',
          tokens: { input: 20_000_000, cacheRead: 900_000_000, cacheWrite: 0, output: 2_000_000, reasoning: 0, steps: 2000 }
        },
        {
          epochMin: Math.floor(Date.UTC(2026, 11, 30, 3, 0, 0) / 60_000),
          date: '2026-12-30',
          provider: 'antigravity',
          quotaGroup: 'agy-gemini',
          model: 'gemini-4-neon-high',
          tokens: { input: 1_000_000, cacheRead: 3_390_000, cacheWrite: 0, output: 50_000, reasoning: 0, steps: 40 }
        }
      ],
      tWakeOk
    )
    assert.equal(bogus, null)
  })
})
