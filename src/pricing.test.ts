import { assert, describe, test } from 'orca/testing'
import { formatUsd } from './format.ts'
import {
  calculateCost,
  formatModelDisplayName,
  isQuotaExemptModel,
  parseCustomPricing,
  resolveModelPricing,
  splitModelEffort
} from './pricing.ts'

describe('pricing', () => {
  test('resolves Gemini Helium, Argon, Neon and Hydrogen with official non-estimated rates', () => {
    const helium = resolveModelPricing('gemini-helium-medium')
    assert.ok(helium)
    assert.deepEqual(helium, {
      input: 1.5,
      cacheRead: 0.075,
      cacheWrite: 1.5,
      output: 7.5,
      estimated: false
    })

    const argon = resolveModelPricing('gemini-4-argon-high')
    assert.ok(argon)
    assert.deepEqual(argon, {
      input: 4.0,
      cacheRead: 0.2,
      cacheWrite: 4.0,
      output: 20.0,
      estimated: false
    })

    const neon = resolveModelPricing('gemini-4-neon-high')
    assert.ok(neon)
    assert.equal(neon.estimated, false)

    const cost = calculateCost(
      {
        input: 1_615_418,
        cacheRead: 29_520_932,
        cacheWrite: 0,
        output: 249_247,
        reasoning: 0,
        steps: 180
      },
      neon
    )
    assert.equal(cost.estimated, false)
    assert.equal(cost.unknown, false)
    assert.equal(formatUsd(cost.costUsd, cost.estimated), '$13.01')

    const workerRate = resolveModelPricing('gemini-flash-worker-agy')
    assert.ok(workerRate)
    assert.equal(workerRate.estimated, false)
  })

  test('resolves official Claude and OpenAI/Codex rates with zero estimated (~) flags', () => {
    assert.deepEqual(resolveModelPricing('claude-fable-5-2'), {
      input: 8.0,
      cacheRead: 0.2,
      cacheWrite: 10.0,
      output: 40.0,
      estimated: false
    })
    assert.deepEqual(resolveModelPricing('claude-opus-5-5'), {
      input: 4.0,
      cacheRead: 0.2,
      cacheWrite: 5.0,
      output: 20.0,
      estimated: false
    })
    assert.deepEqual(resolveModelPricing('claude-sonnet-5-5'), {
      input: 2.0,
      cacheRead: 0.1,
      cacheWrite: 2.5,
      output: 10.0,
      estimated: false
    })
    assert.deepEqual(resolveModelPricing('claude-haiku-5-5'), {
      input: 0.1,
      cacheRead: 0.01,
      cacheWrite: 0.125,
      output: 0.5,
      estimated: false
    })

    assert.deepEqual(resolveModelPricing('gpt-6.3-astra'), {
      input: 8.0,
      cacheRead: 0.4,
      cacheWrite: 8.0,
      output: 40.0,
      estimated: false
    })
    assert.deepEqual(resolveModelPricing('gpt-6.2-sol'), {
      input: 2.0,
      cacheRead: 0.1,
      cacheWrite: 2.0,
      output: 10.0,
      estimated: false
    })
    assert.deepEqual(resolveModelPricing('gpt-6.1-terra'), {
      input: 1.0,
      cacheRead: 0.05,
      cacheWrite: 1.0,
      output: 5.0,
      estimated: false
    })
    assert.deepEqual(resolveModelPricing('gpt-6-luna'), {
      input: 0.1,
      cacheRead: 0.01,
      cacheWrite: 0.1,
      output: 0.5,
      estimated: false
    })

    const autoReview = resolveModelPricing('codex-auto-review')
    assert.deepEqual(autoReview, {
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      estimated: false
    })
    assert.equal(isQuotaExemptModel('codex-auto-review'), true)
    assert.equal(isQuotaExemptModel('gpt-6.3-astra'), false)

    // Verify no built-in match carries estimated: true
    for (const model of [
      'gemini-4-carbon-medium',
      'gemini-4-neon-high',
      'gemini-helium-medium',
      'gemini-4-hydrogen-tiered-high',
      'gemini-4-argon-high',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-neon',
      'gemini-3.8-flash',
      'gemini-3.1-pro',
      'gemini-3-flash',
      'claude-fable-5-2',
      'claude-opus-5-5',
      'claude-opus-4-8',
      'claude-sonnet-5',
      'claude-sonnet-5-5',
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-6.1-terra',
      'gpt-6-luna',
      'codex-auto-review',
      'gpt-5.4',
      'gpt-5-mini',
      'o3',
      'o4-mini'
    ]) {
      const rate = resolveModelPricing(model)
      assert.ok(rate, `missing rate for ${model}`)
      assert.equal(rate.estimated, false, `unexpected estimated flag on ${model}`)
    }
  })

  test('distinguishes orchestrator neon from carbon and opus 4.8 from opus 4', () => {
    const orchNeon = resolveModelPricing('gemini-pro-orchestrator-neon')
    const orchCarbon = resolveModelPricing('gemini-pro-orchestrator')
    assert.ok(orchNeon && orchCarbon)
    assert.equal(orchNeon.input, 3.0)
    assert.equal(orchNeon.estimated, false)
    assert.equal(orchCarbon.input, 4.0)
    assert.equal(orchCarbon.estimated, false)

    const opus48 = resolveModelPricing('claude-opus-4-8')
    const opus40 = resolveModelPricing('claude-opus-4-20250514')
    assert.ok(opus48 && opus40)
    assert.equal(opus48.input, 5.0)
    assert.equal(opus40.input, 15.0)
  })

  test('returns unknown for unrecognized model without inventing price', () => {
    const rate = resolveModelPricing('some-mystery-llm-9000')
    assert.equal(rate, null)
    const cost = calculateCost(
      { input: 1000, cacheRead: 0, cacheWrite: 0, output: 500, reasoning: 0, steps: 1 },
      rate
    )
    assert.equal(cost.costUsd, null)
    assert.equal(cost.unknown, true)
    assert.equal(formatUsd(cost.costUsd, cost.estimated), 'тариф не задан')
  })

  test('applies customPricingJson overrides (including optional estimated ~) and reports invalid JSON', () => {
    const parsed = parseCustomPricing(
      JSON.stringify({
        'gpt-6.3-astra*': { input: 10, cacheRead: 1, cacheWrite: 10, output: 40, estimated: true }
      })
    )
    assert.equal(parsed.error, null)
    const overridden = resolveModelPricing('gpt-6.3-astra', parsed.rules)
    assert.ok(overridden)
    assert.equal(overridden.input, 10)
    assert.equal(overridden.estimated, true)
    assert.equal(
      formatUsd(
        calculateCost(
          { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, steps: 1 },
          overridden
        ).costUsd,
        overridden.estimated
      ),
      '~$10.00'
    )

    const invalid = parseCustomPricing('{not valid', 'en')
    assert.equal(invalid.rules.length, 0)
    assert.ok(invalid.error && invalid.error.includes('JSON'))
  })

  test('splits effort suffixes and formats readable display names', () => {
    assert.deepEqual(splitModelEffort('gemini-helium-medium'), {
      baseModel: 'gemini-helium',
      effort: 'medium'
    })
    assert.deepEqual(splitModelEffort('gemini-4-helium-high'), {
      baseModel: 'gemini-helium',
      effort: 'high'
    })
    assert.deepEqual(splitModelEffort('gemini-4-hydrogen-tiered-high'), {
      baseModel: 'gemini-4-hydrogen',
      effort: 'tiered-high'
    })
    assert.deepEqual(splitModelEffort('claude-opus-5-5'), {
      baseModel: 'claude-opus-5-5',
      effort: null
    })

    assert.equal(formatModelDisplayName('gemini-helium-medium'), 'Gemini Helium (medium)')
    assert.equal(formatModelDisplayName('gemini-4-argon-high'), 'Gemini 4 Argon (high)')
    assert.equal(formatModelDisplayName('gemini-pro-orchestrator-neon'), 'Orchestrator Neon')
    assert.equal(formatModelDisplayName('gemini-flash-worker-agy'), 'Gemini Flash Worker')
    assert.equal(formatModelDisplayName('gpt-6.3-astra'), 'GPT-6.3 Astra')
    assert.equal(formatModelDisplayName('claude-opus-5-5'), 'Claude Opus 5.5')
    assert.equal(formatModelDisplayName('claude-fable-5-2'), 'Claude Fable 5.2')
    assert.equal(formatModelDisplayName('claude-opus-4-20250514'), 'Claude Opus 4')
  })

  test('strips provider prefix and resolves official DeepSeek and Grok rates', () => {
    for (const model of [
      'anthropic/claude-sonnet-5-5',
      'openai/gpt-6.2-sol',
      'google/gemini-2.5-pro',
      'deepseek/deepseek-chat',
      'deepseek/deepseek-reasoner',
      'xai/grok-4',
      'xai/grok-4.1-fast'
    ]) {
      const rate = resolveModelPricing(model)
      assert.ok(rate, `missing rate for ${model}`)
      assert.equal(rate.estimated, false, `unexpected estimated flag on ${model}`)
    }
    assert.equal(formatModelDisplayName('anthropic/claude-sonnet-5-5'), 'Claude Sonnet 5.5')
    assert.equal(formatModelDisplayName('openai/gpt-6.2-sol'), 'GPT-6.2 Sol')
  })
})
