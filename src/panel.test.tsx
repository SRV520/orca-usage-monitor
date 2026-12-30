import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { createEmptyScanStats, DEFAULT_SETTINGS, type UsageSnapshot } from './protocol.ts'

const NOW = Date.UTC(2026, 11, 18, 14, 22, 0)

function makeSnapshot(neonInput: number, language: UsageSnapshot['settings']['language'] = 'auto'): UsageSnapshot {
  return {
    updatedAt: NOW,
    quotasUpdatedAt: NOW,
    quotasError: null,
    customPricingError: null,
    warnings: [],
    settings: { ...DEFAULT_SETTINGS, language },
    scanStats: {
      ...createEmptyScanStats(),
      antigravity: { filesScanned: 2, filesFromCache: 1, filesUpdated: 1, skippedLines: 0 },
      codex: { filesScanned: 1, filesFromCache: 1, filesUpdated: 0, skippedLines: 0 }
    },
    quotas: [
      {
        id: 'agy-gemini',
        provider: 'antigravity',
        label: 'Antigravity · Gemini',
        shortLabel: 'AGY Gemini',
        status: 'ok',
        session: { usedPercent: 10, windowMinutes: 300, resetsAt: NOW + 3600_000, resetDescription: null },
        weekly: { usedPercent: 31, windowMinutes: 10080, resetsAt: NOW + 86400_000, resetDescription: null },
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
    dailyBuckets: [
      {
        date: '2026-12-18',
        provider: 'antigravity',
        quotaGroup: 'agy-gemini',
        model: 'gemini-4-neon-high',
        tokens: { input: neonInput, cacheRead: 10_000_000, cacheWrite: 0, output: 100_000, reasoning: 0, steps: 20 }
      },
      {
        date: '2026-12-18',
        provider: 'antigravity',
        quotaGroup: 'agy-gemini',
        model: 'gemini-4-neon-medium',
        tokens: { input: 500_000, cacheRead: 2_000_000, cacheWrite: 0, output: 50_000, reasoning: 0, steps: 8 }
      },
      {
        date: '2026-12-17',
        provider: 'codex',
        quotaGroup: 'codex',
        model: 'gpt-6.3-astra',
        tokens: { input: 500_000, cacheRead: 4_000_000, cacheWrite: 0, output: 20_000, reasoning: 5_000, steps: 15 }
      }
    ],
    recentBuckets: []
  }
}

test('renders all 5 sections in Russian when locale is ru-RU and handles filters/refresh', async () => {
  let refreshes = 0
  let currentSnap = makeSnapshot(1_000_000)

  const host = mockHost({
    requests: {
      'usage.getSnapshot': () => currentSnap,
      'usage.refresh': () => {
        refreshes++
        currentSnap = makeSnapshot(2_000_000)
        return currentSnap
      }
    }
  })

  const view = await mount(panel, { host, locale: 'ru-RU' })
  assert.ok(view.find({ text: 'Квоты и токены' }))
  assert.ok(view.find({ text: 'Лимиты (квоты)' }))
  assert.ok(view.find({ label: 'Сводка за период' }) || JSON.stringify(view.tree()).includes('Сводка за период'))
  assert.ok(view.find({ text: 'По моделям' }))
  assert.ok(view.find({ text: 'По дням' }))
  assert.ok(view.find({ text: 'не подключён' }))
  assert.ok(view.find({ text: 'AGY' }))
  assert.ok(view.find({ text: 'CDX' }))

  await view.press({ text: 'Codex' })
  assert.equal(view.find({ text: 'AGY' }), null)
  assert.ok(view.find({ text: 'CDX' }))

  await view.press({ text: 'Все' })
  await view.press({ text: 'Сегодня' })
  assert.ok(view.find({ text: 'AGY' }))

  await view.press({ text: 'Обновить' })
  assert.equal(refreshes, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('toggles effort grouping, displays daily budget, and exports CSV/MD via files.saveAs', async () => {
  const snap = makeSnapshot(1_000_000, 'ru')
  snap.settings = { ...snap.settings, dailyBudgetUsd: 10 }

  const host = mockHost({
    requests: {
      'usage.getSnapshot': () => snap,
      'usage.refresh': () => snap
    },
    results: {
      'files.saveAs': { status: 'saved' }
    }
  })

  const view = await mount(panel, { host, locale: 'ru-RU' })
  // Grouped by default: single card for Gemini 4 Neon with high · medium
  assert.ok(view.find({ text: 'Gemini 4 Neon' }))
  assert.ok(view.find({ text: 'high · medium' }))
  assert.ok(view.find({ text: 'Дневной бюджет (сегодня)' }))

  await view.press({ text: 'По уровням' })
  assert.ok(view.find({ text: 'Gemini 4 Neon (high)' }))
  assert.ok(view.find({ text: 'Gemini 4 Neon (medium)' }))
  await view.press({ text: 'Свернуть уровни' })
  assert.ok(view.find({ text: 'Gemini 4 Neon' }))

  await view.press({ text: 'CSV' })
  await view.press({ text: 'MD' })
  const saves = host.callsOf('files.saveAs') as Array<{ suggestedName?: string; mimeType?: string; data?: string }>
  assert.equal(saves.length, 2)
  assert.ok(saves[0].suggestedName?.endsWith('.csv'))
  assert.ok(saves[1].suggestedName?.endsWith('.md'))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('hides disabled provider filter buttons and toggles subscriptions inline', async () => {
  const baseSnap = makeSnapshot(1_000_000, 'ru')
  const host = mockHost({
    settings: {
      language: 'ru',
      showAntigravity: true,
      showCodex: true,
      showClaude: true
    },
    requests: {
      'usage.getSnapshot': () => ({
        ...baseSnap,
        settings: { ...baseSnap.settings, ...(host.data().settings as Partial<typeof baseSnap.settings>) }
      }),
      'usage.refresh': () => ({
        ...baseSnap,
        settings: { ...baseSnap.settings, ...(host.data().settings as Partial<typeof baseSnap.settings>) }
      })
    }
  })

  const view = await mount(panel, { host, locale: 'ru-RU' })
  assert.ok(view.find({ text: 'Claude' }))

  await view.press({ label: 'Отслеживаемые подписки' })
  await view.toggle({ label: 'Claude Code (отдельная подписка)' })

  assert.equal(host.data().settings.showClaude, false)
  assert.equal(view.find({ text: 'Claude' }), null)
  assert.equal(view.find({ text: 'не подключён' }), null)
  assert.ok(view.find({ text: 'Codex' }))

  // Turning off Codex as well leaves only Antigravity, so provider filter row hides completely
  await view.toggle({ label: 'Codex (OpenAI)' })
  assert.equal(host.data().settings.showCodex, false)
  assert.equal(view.find({ text: 'Codex' }), null)
  assert.equal(view.find({ text: 'Antigravity' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('ignores stale usage.changed events and reloads only when updatedAt advances', async () => {
  let getCalls = 0
  let current = makeSnapshot(1_000_000, 'ru')
  const host = mockHost({
    requests: {
      'usage.getSnapshot': () => {
        getCalls++
        return current
      },
      'usage.refresh': () => current
    }
  })

  const view = await mount(panel, { host, locale: 'ru-RU' })
  assert.equal(getCalls, 1)

  await view.post('usage.changed', { updatedAt: NOW })
  assert.equal(getCalls, 1)

  await view.post('usage.changed', { updatedAt: NOW - 1000 })
  assert.equal(getCalls, 1)

  current = { ...current, updatedAt: NOW + 60_000 }
  await view.post('usage.changed', { updatedAt: NOW + 60_000 })
  assert.equal(getCalls, 2)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders English automatically for non-Russian locale and honors explicit language setting', async () => {
  const hostEn = mockHost({
    requests: {
      'usage.getSnapshot': () => makeSnapshot(1_000_000, 'auto'),
      'usage.refresh': () => makeSnapshot(1_000_000, 'auto')
    }
  })
  const viewEn = await mount(panel, { host: hostEn, locale: 'en-US' })
  assert.ok(viewEn.find({ text: 'Usage & Quotas' }))
  assert.ok(viewEn.find({ text: 'Limits (quotas)' }))
  assert.ok(viewEn.find({ text: 'not connected' }))
  assert.ok(viewEn.find({ text: 'By model' }))
  assert.ok(viewEn.find({ text: 'By day' }))
  assert.deepEqual(viewEn.errors, [])
  assert.deepEqual(viewEn.warnings, [])
  assert.deepEqual(viewEn.refusals, [])
  await viewEn.unmount()

  // Explicit override to Russian even on en-US host
  const hostRuOverride = mockHost({
    requests: {
      'usage.getSnapshot': () => makeSnapshot(1_000_000, 'ru'),
      'usage.refresh': () => makeSnapshot(1_000_000, 'ru')
    }
  })
  const viewRu = await mount(panel, { host: hostRuOverride, locale: 'en-US' })
  assert.ok(viewRu.find({ text: 'Квоты и токены' }))
  assert.ok(viewRu.find({ text: 'не подключён' }))
  await viewRu.unmount()
})

test('hides unused OpenCode/Gemini CLI filters, reveals them when data exists, and renders multi-account + reset badges', async () => {
  const baseSnap = makeSnapshot(1_000_000, 'ru')
  const hostIdle = mockHost({
    requests: {
      'usage.getSnapshot': () => baseSnap,
      'usage.refresh': () => baseSnap
    }
  })
  const idleView = await mount(panel, { host: hostIdle, locale: 'ru-RU' })
  assert.equal(idleView.find({ text: 'OpenCode' }), null)
  assert.equal(idleView.find({ text: 'Gemini CLI' }), null)
  await idleView.unmount()

  const multiSnap: UsageSnapshot = {
    ...baseSnap,
    quotas: [
      {
        id: 'agy-gemini',
        quotaGroup: 'agy-gemini',
        provider: 'antigravity',
        label: 'Antigravity · Gemini',
        shortLabel: 'AGY Gemini',
        status: 'ok',
        session: { usedPercent: 7, windowMinutes: 300, resetsAt: NOW + 4 * 3600_000, resetDescription: null },
        weekly: {
          usedPercent: 2,
          windowMinutes: 10080,
          resetsAt: NOW + 5 * 86400_000,
          resetDescription: null,
          midWindowResetAt: NOW - 3600_000
        },
        updatedAt: NOW,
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
        session: { usedPercent: 5, windowMinutes: 300, resetsAt: NOW + 3600_000, resetDescription: null },
        weekly: { usedPercent: 20, windowMinutes: 10080, resetsAt: NOW + 4 * 86400_000, resetDescription: null },
        updatedAt: NOW,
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
        weekly: { usedPercent: 60, windowMinutes: 10080, resetsAt: NOW + 4 * 86400_000, resetDescription: null },
        updatedAt: NOW,
        error: null
      },
      {
        id: 'opencode',
        quotaGroup: 'opencode',
        provider: 'opencode',
        label: 'OpenCode Go',
        shortLabel: 'OpenCode',
        status: 'ok',
        session: { usedPercent: 4, windowMinutes: 300, resetsAt: NOW + 3600_000, resetDescription: null },
        weekly: { usedPercent: 12, windowMinutes: 10080, resetsAt: NOW + 4 * 86400_000, resetDescription: null },
        monthly: { usedPercent: 35, windowMinutes: 43200, resetsAt: NOW + 15 * 86400_000, resetDescription: null },
        updatedAt: NOW,
        error: null
      }
    ],
    dailyBuckets: [
      ...baseSnap.dailyBuckets,
      {
        date: '2026-12-18',
        provider: 'gemini',
        quotaGroup: 'gemini',
        model: 'gemini-2.5-pro',
        tokens: { input: 100_000, cacheRead: 200_000, cacheWrite: 0, output: 10_000, reasoning: 0, steps: 2 }
      }
    ],
    recentBuckets: [
      {
        epochMin: Math.floor((NOW - 24 * 3600_000) / 60_000),
        date: '2026-12-17',
        provider: 'antigravity',
        quotaGroup: 'agy-gemini',
        model: 'gemini-4-neon-high',
        tokens: { input: 5_000_000, cacheRead: 10_000_000, cacheWrite: 0, output: 50_000, reasoning: 0, steps: 30 }
      },
      {
        epochMin: Math.floor((NOW - 1800_000) / 60_000),
        date: '2026-12-18',
        provider: 'antigravity',
        quotaGroup: 'agy-gemini',
        model: 'gemini-4-neon-high',
        tokens: { input: 200_000, cacheRead: 1_000_000, cacheWrite: 0, output: 10_000, reasoning: 0, steps: 5 }
      }
    ]
  }

  const hostMulti = mockHost({
    settings: { ...DEFAULT_SETTINGS, language: 'ru' },
    requests: {
      'usage.getSnapshot': () => multiSnap,
      'usage.refresh': () => multiSnap
    }
  })
  const view = await mount(panel, { host: hostMulti, locale: 'ru-RU' })
  assert.ok(view.find({ text: 'OpenCode' }))
  assert.ok(view.find({ text: 'Gemini CLI' }))
  assert.ok(view.find({ text: 'Codex #1' }))
  assert.ok(view.find({ text: 'Codex #2' }))
  assert.ok(view.find({ text: 'актив.' }))
  assert.ok(view.find({ text: 'расчёт после сброса · предварительно (<10% квоты)' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
