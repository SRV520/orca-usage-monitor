import { assert, describe, test } from 'orca/testing'
import {
  isBetterClaudeRecord,
  parseAntigravityJsonl,
  parseClaudeJsonl,
  parseCodexJsonl,
  parseGeminiCliTranscript,
  parseOpenCodeJsonFile
} from './parsers.ts'

describe('parseAntigravityJsonl', () => {
  test('parses tokens, inherits model for CHECKPOINT, classifies 3p vs gemini, skips bad lines', () => {
    const content = [
      'not-json-at-all',
      JSON.stringify({
        type: 'CHECKPOINT',
        created_at: '2026-12-18T10:00:00Z',
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 200
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-18T10:01:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 2000,
        cache_read_tokens: 10000,
        output_tokens: 300
      }),
      JSON.stringify({
        type: 'CHECKPOINT',
        created_at: '2026-12-18T10:02:00Z',
        input_tokens: 500,
        cache_read_tokens: 2000,
        output_tokens: 100
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-18T10:03:00Z',
        model: 'claude-sonnet-5-5',
        input_tokens: 400,
        cache_read_tokens: 600,
        output_tokens: 150
      })
    ].join('\n')

    const res = parseAntigravityJsonl(content)
    assert.equal(res.skippedLines, 1)
    assert.equal(res.records.length, 4)

    // Ранний CHECKPOINT до первой модели наследует firstModel файла
    assert.equal(res.records[0].model, 'gemini-4-neon-high')
    assert.equal(res.records[0].quotaGroup, 'agy-gemini')
    assert.equal(res.records[0].tokens.input, 1000)
    assert.equal(res.records[0].tokens.cacheRead, 500)
    assert.equal(res.records[0].tokens.output, 200)

    // Второй CHECKPOINT наследует последнюю увиденную модель
    assert.equal(res.records[2].model, 'gemini-4-neon-high')
    assert.equal(res.records[2].quotaGroup, 'agy-gemini')

    // Партнёрская модель попадает в корзину agy-3p
    assert.equal(res.records[3].model, 'claude-sonnet-5-5')
    assert.equal(res.records[3].quotaGroup, 'agy-3p')
  })
})

describe('parseCodexJsonl', () => {
  test('subtracts cached_input_tokens, skips duplicate totals, handles reasoning flag', () => {
    const content = [
      JSON.stringify({
        timestamp: '2026-12-18T08:00:00Z',
        type: 'session_meta',
        payload: { model: 'gpt-6.2-sol' }
      }),
      JSON.stringify({
        timestamp: '2026-12-18T08:00:01Z',
        type: 'turn_context',
        payload: { model: 'gpt-6.3-astra' }
      }),
      // Первый реальный шаг: total === last
      JSON.stringify({
        timestamp: '2026-12-18T08:00:02Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 4000,
              cache_write_input_tokens: 0,
              output_tokens: 500,
              reasoning_output_tokens: 200,
              total_tokens: 10500
            },
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 4000,
              cache_write_input_tokens: 0,
              output_tokens: 500,
              reasoning_output_tokens: 200,
              total_tokens: 10500
            },
            last_usage_includes_reasoning: true
          }
        }
      }),
      // Точный дубль — должен быть пропущен
      JSON.stringify({
        timestamp: '2026-12-18T08:00:03Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 4000,
              cache_write_input_tokens: 0,
              output_tokens: 500,
              reasoning_output_tokens: 200,
              total_tokens: 10500
            },
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 4000,
              cache_write_input_tokens: 0,
              output_tokens: 500,
              reasoning_output_tokens: 200,
              total_tokens: 10500
            },
            last_usage_includes_reasoning: true
          }
        }
      }),
      // Второй шаг: дельта input = 15000, cached = 10000 => newInput = 5000
      JSON.stringify({
        timestamp: '2026-12-18T08:00:04Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 25000,
              cached_input_tokens: 14000,
              cache_write_input_tokens: 0,
              output_tokens: 800,
              reasoning_output_tokens: 300,
              total_tokens: 25800
            },
            last_token_usage: {
              input_tokens: 15000,
              cached_input_tokens: 10000,
              cache_write_input_tokens: 0,
              output_tokens: 300,
              reasoning_output_tokens: 100,
              total_tokens: 15300
            },
            last_usage_includes_reasoning: true
          }
        }
      }),
      // Некорректная строка token_count игнорируется и считается в skippedLines
      '{"type":"event_msg","payload":{"type":"token_count", bad json'
    ].join('\n')

    const res = parseCodexJsonl(content)
    assert.equal(res.skippedLines, 1)
    assert.equal(res.records.length, 2)

    assert.equal(res.records[0].model, 'gpt-6.3-astra')
    assert.equal(res.records[0].tokens.input, 6000)
    assert.equal(res.records[0].tokens.cacheRead, 4000)
    assert.equal(res.records[0].tokens.output, 500)
    assert.equal(res.records[0].tokens.reasoning, 200)

    assert.equal(res.records[1].tokens.input, 5000)
    assert.equal(res.records[1].tokens.cacheRead, 10000)
    assert.equal(res.records[1].tokens.output, 300)
    assert.equal(res.records[1].tokens.reasoning, 100)
  })

  test('skips inherited parent baseline in forked rollout when total > last on first event', () => {
    const content = [
      JSON.stringify({
        timestamp: '2026-12-14T11:33:13Z',
        type: 'turn_context',
        payload: { model: 'codex-auto-review' }
      }),
      // Унаследованный снимок: total=82659 > last=31391
      JSON.stringify({
        timestamp: '2026-12-14T11:33:13.380Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 82181,
              cached_input_tokens: 62546,
              cache_write_input_tokens: 0,
              output_tokens: 478,
              reasoning_output_tokens: 283,
              total_tokens: 82659
            },
            last_token_usage: {
              input_tokens: 31277,
              cached_input_tokens: 25711,
              cache_write_input_tokens: 0,
              output_tokens: 114,
              reasoning_output_tokens: 49,
              total_tokens: 31391
            },
            last_usage_includes_reasoning: true
          }
        }
      }),
      // Единственный собственный шаг форка
      JSON.stringify({
        timestamp: '2026-12-14T11:33:19.934Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 123513,
              cached_input_tokens: 93820,
              cache_write_input_tokens: 0,
              output_tokens: 593,
              reasoning_output_tokens: 333,
              total_tokens: 124106
            },
            last_token_usage: {
              input_tokens: 41332,
              cached_input_tokens: 31274,
              cache_write_input_tokens: 0,
              output_tokens: 115,
              reasoning_output_tokens: 50,
              total_tokens: 41447
            },
            last_usage_includes_reasoning: true
          }
        }
      })
    ].join('\n')

    const res = parseCodexJsonl(content)
    assert.equal(res.records.length, 1)
    assert.equal(res.records[0].tokens.input, 41332 - 31274)
    assert.equal(res.records[0].tokens.cacheRead, 31274)
    assert.equal(res.records[0].tokens.output, 115)
    assert.equal(res.records[0].tokens.reasoning, 50)
  })
})

describe('parseClaudeJsonl', () => {
  test('deduplicates streaming chunks by message.id and drops zero <synthetic> entries', () => {
    const content = [
      // Ранний чанк
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-18T07:35:27.000Z',
        requestId: 'req_1',
        message: {
          id: 'msg_1',
          model: 'claude-opus-5-5',
          usage: {
            input_tokens: 2,
            cache_creation_input_tokens: 5000,
            cache_read_input_tokens: 40000,
            output_tokens: 100
          }
        }
      }),
      // Финальный чанк того же message.id с большим output_tokens
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-18T07:35:29.000Z',
        requestId: 'req_1',
        message: {
          id: 'msg_1',
          model: 'claude-opus-5-5',
          usage: {
            input_tokens: 2,
            cache_creation_input_tokens: 5000,
            cache_read_input_tokens: 40000,
            output_tokens: 375,
            output_tokens_details: { thinking_tokens: 120 }
          }
        }
      }),
      // <synthetic> с нулевыми токенами
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-18T07:35:30.000Z',
        message: {
          id: 'msg_syn',
          model: '<synthetic>',
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0
          }
        }
      }),
      // Второе сообщение
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-18T07:35:35.000Z',
        requestId: 'req_2',
        message: {
          id: 'msg_2',
          model: 'claude-sonnet-5-5',
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 2000,
            cache_read_input_tokens: 10000,
            output_tokens: 250
          }
        }
      })
    ].join('\n')

    const res = parseClaudeJsonl(content, 'session-a.jsonl')
    assert.equal(res.records.length, 2)
    const msg1 = res.records.find((r) => r.dedupKey === 'msg_1')!
    assert.equal(msg1.tokens.output, 375)
    assert.equal(msg1.tokens.reasoning, 120)
    assert.equal(msg1.tokens.cacheWrite, 5000)

    // Проверяем выбор победителя при межуфайловой дедупликации
    const weaker = { ...msg1, tokens: { ...msg1.tokens, output: 100 } }
    assert.equal(isBetterClaudeRecord(msg1, weaker), true)
    assert.equal(isBetterClaudeRecord(weaker, msg1), false)
  })
})

describe('parseOpenCodeJsonFile', () => {
  test('parses assistant and compaction tokens while ignoring user messages', () => {
    const userJson = JSON.stringify({
      id: 'msg_u1',
      role: 'user',
      time: { created: 1798450000000 },
      tokens: { input: 999, output: 0 }
    })
    assert.equal(parseOpenCodeJsonFile(userJson, 'u1.json').records.length, 0)

    const assistantJson = JSON.stringify({
      id: 'msg_a1',
      role: 'assistant',
      providerID: 'anthropic',
      modelID: 'claude-sonnet-5-5',
      time: { created: 1798450000000, completed: 1798450005000 },
      tokens: {
        input: 1200,
        output: 300,
        reasoning: 150,
        cache: { read: 5000, write: 800 },
        total: 7450
      }
    })
    const res = parseOpenCodeJsonFile(assistantJson, 'a1.json')
    assert.equal(res.skippedLines, 0)
    assert.equal(res.records.length, 1)
    assert.equal(res.records[0].provider, 'opencode')
    assert.equal(res.records[0].model, 'claude-sonnet-5-5')
    assert.equal(res.records[0].tokens.input, 1200)
    assert.equal(res.records[0].tokens.cacheRead, 5000)
    assert.equal(res.records[0].tokens.cacheWrite, 800)
    assert.equal(res.records[0].tokens.output, 450)
    assert.equal(res.records[0].tokens.reasoning, 150)
  })
})

describe('parseGeminiCliTranscript', () => {
  test('parses single JSON document and subtracts cached from input while adding thoughts to output', () => {
    const doc = JSON.stringify({
      sessionId: 'sess-1',
      startTime: '2026-12-28T10:00:00Z',
      messages: [
        { id: 'u1', type: 'user', timestamp: '2026-12-28T10:00:00Z', content: 'hi' },
        {
          id: 'g1',
          type: 'gemini',
          timestamp: '2026-12-28T10:00:05Z',
          model: 'gemini-2.5-pro',
          tokens: { input: 10000, cached: 7000, tool: 500, output: 300, thoughts: 200, total: 11000 }
        }
      ]
    })
    const res = parseGeminiCliTranscript(doc, 'session-1.json')
    assert.equal(res.skippedLines, 0)
    assert.equal(res.records.length, 1)
    assert.equal(res.records[0].provider, 'gemini')
    assert.equal(res.records[0].tokens.input, 3500)
    assert.equal(res.records[0].tokens.cacheRead, 7000)
    assert.equal(res.records[0].tokens.output, 500)
    assert.equal(res.records[0].tokens.reasoning, 200)
  })

  test('deduplicates repeated id rewrites and respects $patch removeIds and $rewindTo in JSONL', () => {
    const lines = [
      JSON.stringify({ sessionId: 's1', startTime: '2026-12-28T10:00:00Z' }),
      JSON.stringify({
        id: 'g1',
        type: 'gemini',
        timestamp: '2026-12-28T10:00:01Z',
        model: 'gemini-2.5-pro',
        tokens: { input: 1000, cached: 200, output: 100, thoughts: 50, total: 1150 }
      }),
      JSON.stringify({
        id: 'g1',
        type: 'gemini',
        timestamp: '2026-12-28T10:00:02Z',
        model: 'gemini-2.5-pro',
        tokens: { input: 1500, cached: 500, output: 200, thoughts: 100, total: 1800 }
      }),
      JSON.stringify({
        id: 'g2',
        type: 'gemini',
        timestamp: '2026-12-28T10:00:03Z',
        model: 'gemini-2.5-pro',
        tokens: { input: 400, cached: 0, output: 50, total: 450 }
      }),
      JSON.stringify({
        id: 'g3',
        type: 'gemini',
        timestamp: '2026-12-28T10:00:04Z',
        model: 'gemini-2.5-pro',
        tokens: { input: 900, cached: 0, output: 90, total: 990 }
      }),
      JSON.stringify({ $patch: { removeIds: ['g2'] } }),
      JSON.stringify({ $rewindTo: 'g3' })
    ].join('\n')

    const res = parseGeminiCliTranscript(lines, 'session-2.jsonl')
    assert.equal(res.records.length, 1)
    assert.equal(res.records[0].dedupKey, 'g1')
    assert.equal(res.records[0].tokens.input, 1000)
    assert.equal(res.records[0].tokens.cacheRead, 500)
    assert.equal(res.records[0].tokens.output, 300)
  })
})
