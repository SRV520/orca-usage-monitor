import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { DEFAULT_SETTINGS } from './protocol.ts'
import {
  classifyExtraFolder,
  collectAntigravityFiles,
  decodeWslListOutput,
  scanLocalUsage
} from './scanner.ts'
import * as main from './worker'

test('scanner caches unchanged files across runs and deduplicates Claude across files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-monitor-test-'))
  try {
    const agyLogDir = path.join(tmpDir, 'agy', 's1', 'brain', 'b1', '.system_generated', 'logs')
    const codexDir = path.join(tmpDir, 'codex', '2026', '12', '18')
    const claudeDir = path.join(tmpDir, 'claude', 'proj1')
    fs.mkdirSync(agyLogDir, { recursive: true })
    fs.mkdirSync(codexDir, { recursive: true })
    fs.mkdirSync(claudeDir, { recursive: true })

    fs.writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      JSON.stringify({
        created_at: '2026-12-18T10:00:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 5000,
        output_tokens: 200
      }) + '\n'
    )

    fs.writeFileSync(
      path.join(codexDir, 'rollout.jsonl'),
      [
        JSON.stringify({ timestamp: '2026-12-18T10:00:00Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
        JSON.stringify({
          timestamp: '2026-12-18T10:00:01Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 100, total_tokens: 5100 },
              last_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 100, total_tokens: 5100 },
              last_usage_includes_reasoning: true
            }
          }
        })
      ].join('\n') + '\n'
    )

    const sharedClaudeMsg = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-18T10:00:00Z',
      requestId: 'req_shared',
      message: {
        id: 'msg_shared',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 5, cache_creation_input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 250 }
      }
    })
    fs.writeFileSync(path.join(claudeDir, 'a.jsonl'), sharedClaudeMsg + '\n')
    fs.writeFileSync(path.join(claudeDir, 'b.jsonl'), sharedClaudeMsg + '\n')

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

    const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0)
    const roots = {
      antigravity: [path.join(tmpDir, 'agy')],
      antigravityBrain: [],
      codex: [path.join(tmpDir, 'codex')],
      claude: [path.join(tmpDir, 'claude')]
    }

    const first = await scanLocalUsage({ storage: storage as never, settings: { ...DEFAULT_SETTINGS }, nowMs, roots })
    assert.equal(first.scanStats.antigravity.filesUpdated, 1)
    assert.equal(first.scanStats.codex.filesUpdated, 1)
    assert.equal(first.scanStats.claude.filesUpdated, 2)

    // Cross-file duplicate msg_shared must be counted only once
    const claudeBucket = first.dailyBuckets.find((b) => b.provider === 'claude')!
    assert.equal(claudeBucket.tokens.steps, 1)
    assert.equal(claudeBucket.tokens.output, 250)

    // Second pass hits cache for every unchanged file
    const second = await scanLocalUsage({ storage: storage as never, settings: { ...DEFAULT_SETTINGS }, nowMs, roots })
    assert.equal(second.scanStats.antigravity.filesFromCache, 1)
    assert.equal(second.scanStats.antigravity.filesUpdated, 0)
    assert.equal(second.scanStats.codex.filesFromCache, 1)
    assert.equal(second.scanStats.claude.filesFromCache, 2)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('collectAntigravityFiles deduplicates standalone IDE brain logs against Orca agy-sessions by conversation ID', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-monitor-agy-dedup-'))
  try {
    const orcaDir = path.join(tmpDir, 'orca-agy', 's1', 'brain', 'conv-1', '.system_generated', 'logs')
    const standaloneDir1 = path.join(tmpDir, 'standalone', 'conv-1', '.system_generated', 'logs')
    const standaloneDir2 = path.join(tmpDir, 'standalone', 'conv-2', '.system_generated', 'logs')
    fs.mkdirSync(orcaDir, { recursive: true })
    fs.mkdirSync(standaloneDir1, { recursive: true })
    fs.mkdirSync(standaloneDir2, { recursive: true })

    // Larger copy in standaloneDir1 should win over smaller copy in orcaDir
    fs.writeFileSync(path.join(orcaDir, 'transcript.jsonl'), '{}\n')
    fs.writeFileSync(path.join(standaloneDir1, 'transcript.jsonl'), '{"bigger":true}\n')
    fs.writeFileSync(path.join(standaloneDir2, 'transcript.jsonl'), '{}\n')

    const files = collectAntigravityFiles(
      [path.join(tmpDir, 'orca-agy')],
      [path.join(tmpDir, 'standalone')]
    )
    assert.equal(files.length, 2)
    assert.ok(files.some((f) => f.includes('conv-1') && f.includes('standalone')))
    assert.ok(files.some((f) => f.includes('conv-2')))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('decodeWslListOutput handles UTF-16LE output and classifyExtraFolder detects provider roots', () => {
  const utf16 = Buffer.from('Ubuntu\r\nDebian\r\n', 'utf16le')
  assert.deepEqual(decodeWslListOutput(utf16), ['Ubuntu', 'Debian'])

  const utf8 = Buffer.from('Arch\n', 'utf8')
  assert.deepEqual(decodeWslListOutput(utf8), ['Arch'])

  assert.equal(classifyExtraFolder('/tmp/backup/.codex/sessions')?.target, 'codex')
  assert.equal(classifyExtraFolder('/tmp/backup/.claude/projects')?.target, 'claude')
  assert.equal(classifyExtraFolder('/tmp/backup/agy-sessions')?.target, 'antigravity')
  assert.equal(classifyExtraFolder('/tmp/backup/brain')?.target, 'antigravityBrain')
})

test('worker updates and hides status bar item according to showStatusBar setting', async () => {
  const host = mockHost({
    settings: {
      language: 'en',
      showStatusBar: false,
      showAntigravity: false,
      showCodex: false,
      showClaude: false,
      includeStandaloneAntigravity: false,
      scanWsl: false,
      quotaRefreshMinutes: 0,
      dailyBudgetUsd: 0,
      customPricingJson: '',
      extraLogFolders: ''
    },
    results: {
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('usage.getSnapshot')
  assert.equal(snap.settings.showAntigravity, false)
  assert.equal(snap.dailyBuckets.length, 0)

  const statusCalls = worker.host.callsOf('statusBar.update')
  assert.equal(statusCalls.length, 1)
  assert.deepEqual(statusCalls[0], { id: 'quota-pill', visible: false })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker formats daily budget in status bar pill and escalates tone to danger when exceeded', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-monitor-budget-'))
  try {
    const codexDir = path.join(tmpDir, '.codex', 'sessions', '2026', '12', '21')
    fs.mkdirSync(codexDir, { recursive: true })
    const nowIso = new Date().toISOString()
    // 2M input tokens of gpt-6.3-astra ($8/1M) = $16.00 > $10 budget
    fs.writeFileSync(
      path.join(codexDir, 'rollout.jsonl'),
      [
        JSON.stringify({ timestamp: nowIso, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
        JSON.stringify({
          timestamp: nowIso,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 2_000_000, cached_input_tokens: 0, output_tokens: 0, total_tokens: 2_000_000 },
              last_token_usage: { input_tokens: 2_000_000, cached_input_tokens: 0, output_tokens: 0, total_tokens: 2_000_000 },
              last_usage_includes_reasoning: true
            }
          }
        })
      ].join('\n') + '\n'
    )

    const host = mockHost({
      settings: {
        language: 'en',
        showStatusBar: true,
        showAntigravity: false,
        showCodex: true,
        showClaude: false,
        includeStandaloneAntigravity: false,
        scanWsl: false,
        quotaRefreshMinutes: 0,
        dailyBudgetUsd: 10,
        customPricingJson: '',
        extraLogFolders: path.join(tmpDir, '.codex', 'sessions')
      },
      results: {
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(main, { host })
    await worker.request('usage.getSnapshot')

    const statusCalls = worker.host.callsOf('statusBar.update') as Array<{
      id: string
      text?: string
      tone?: string
      tooltip?: string
      visible?: boolean
    }>
    assert.equal(statusCalls.length, 1)
    assert.equal(statusCalls[0].visible, true)
    assert.ok(statusCalls[0].text?.includes('/$10'), `expected /$10 in "${statusCalls[0].text}"`)
    assert.equal(statusCalls[0].tone, 'danger')
    assert.ok(statusCalls[0].tooltip?.includes('Daily budget:'))
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('worker queues refresh on settings change without losing updated flags', async () => {
  const host = mockHost({
    settings: {
      language: 'ru',
      showStatusBar: false,
      showAntigravity: true,
      showCodex: false,
      showClaude: true,
      includeStandaloneAntigravity: false,
      scanWsl: false,
      quotaRefreshMinutes: 0,
      dailyBudgetUsd: 0,
      customPricingJson: '',
      extraLogFolders: ''
    },
    results: {
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })
  const first = await worker.request('usage.getSnapshot')
  assert.equal(first.settings.showClaude, true)

  await host.respond('settings.get', {
    settings: {
      ...(host.data().settings as Record<string, unknown>),
      showClaude: false
    }
  })
  const second = await worker.request('usage.refresh', { forceQuotas: false, locale: 'ru-RU' })
  assert.equal(second.settings.showClaude, false)
  assert.equal(second.settings.showAntigravity, true)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('scanner folds recentBuckets into compact hourly windows', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-monitor-hourly-'))
  try {
    const agyLogDir = path.join(tmpDir, 'agy', 's1', 'brain', 'b1', '.system_generated', 'logs')
    fs.mkdirSync(agyLogDir, { recursive: true })
    fs.writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          created_at: '2026-12-25T10:05:00Z',
          model: 'gemini-4-neon-high',
          input_tokens: 1000,
          cache_read_tokens: 2000,
          output_tokens: 100
        }),
        JSON.stringify({
          created_at: '2026-12-25T10:20:00Z',
          model: 'gemini-4-neon-high',
          input_tokens: 3000,
          cache_read_tokens: 4000,
          output_tokens: 200
        })
      ].join('\n') + '\n'
    )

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

    const res = await scanLocalUsage({
      storage: storage as never,
      settings: { ...DEFAULT_SETTINGS },
      nowMs: Date.UTC(2026, 11, 25, 12, 0, 0),
      roots: {
        antigravity: [path.join(tmpDir, 'agy')],
        antigravityBrain: [],
        codex: [],
        claude: []
      }
    })
    assert.equal(res.recentBuckets.length, 1)
    assert.equal(res.recentBuckets[0].epochMin % 60, 0)
    assert.equal(res.recentBuckets[0].tokens.input, 4000)
    assert.equal(res.recentBuckets[0].tokens.cacheRead, 6000)
    assert.equal(res.recentBuckets[0].tokens.output, 300)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
