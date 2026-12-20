import { assert, describe, test } from 'orca/testing'
import { formatUsd } from './format.ts'
import {
  calculateCost,
  formatModelDisplayName,
  parseCustomPricing,
  resolveModelPricing
} from './pricing.ts'

describe('pricing', () => {
  test('computes exact Gemini 4 Neon cost without estimated flag', () => {
    const rate = resolveModelPricing('gemini-4-neon-high')
    assert.ok(rate)
    assert.equal(rate.estimated, false)

    const cost = calculateCost(
      {
        input: 1_615_418,
        cacheRead: 29_520_932,
        cacheWrite: 0,
        output: 249_247,
        reasoning: 0,
        steps: 180
      },
      rate
    )
    assert.equal(cost.estimated, false)
    assert.equal(cost.unknown, false)
    assert.equal(formatUsd(cost.costUsd, cost.estimated), '$13.01')
  })

  test('marks gemini-flash-worker-agy, claude-opus-5-5 and gpt-6.3-astra as estimated (~)', () => {
    const workerRate = resolveModelPricing('gemini-flash-worker-agy')
    assert.ok(workerRate)
    assert.equal(workerRate.estimated, true)

    const workerCost = calculateCost(
      {
        input: 698_589,
        cacheRead: 10_563_729,
        cacheWrite: 0,
        output: 139_035,
        reasoning: 0,
        steps: 46
      },
      workerRate
    )
    assert.equal(formatUsd(workerCost.costUsd, workerCost.estimated), '~$2.88')

    const opus55 = resolveModelPricing('claude-opus-5-5')
    assert.ok(opus55)
    assert.equal(opus55.estimated, true)

    const astra = resolveModelPricing('gpt-6.3-astra')
    assert.ok(astra)
    assert.equal(astra.estimated, true)
  })

  test('distinguishes orchestrator neon from carbon and opus 4.8 from opus 4', () => {
    const orchNeon = resolveModelPricing('gemini-pro-orchestrator-neon')
    const orchCarbon = resolveModelPricing('gemini-pro-orchestrator')
    assert.ok(orchNeon && orchCarbon)
    assert.equal(orchNeon.input, 3.0)
    assert.equal(orchNeon.estimated, false)
    assert.equal(orchCarbon.input, 4.0)
    assert.equal(orchCarbon.estimated, true)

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

  test('applies customPricingJson overrides and reports invalid JSON safely', () => {
    const parsed = parseCustomPricing(
      JSON.stringify({
        'gpt-6.3-astra*': { input: 10, cacheRead: 1, cacheWrite: 10, output: 40, estimated: false }
      })
    )
    assert.equal(parsed.error, null)
    const overridden = resolveModelPricing('gpt-6.3-astra', parsed.rules)
    assert.ok(overridden)
    assert.equal(overridden.input, 10)
    assert.equal(overridden.estimated, false)

    const invalid = parseCustomPricing('{not valid', 'en')
    assert.equal(invalid.rules.length, 0)
    assert.ok(invalid.error && invalid.error.includes('JSON'))
  })

  test('formats readable display names', () => {
    assert.equal(formatModelDisplayName('gemini-pro-orchestrator-neon'), 'Orchestrator Neon')
    assert.equal(formatModelDisplayName('gemini-flash-worker-agy'), 'Gemini Flash Worker')
    assert.equal(formatModelDisplayName('gpt-6.3-astra'), 'GPT-6.3 Astra')
    assert.equal(formatModelDisplayName('claude-opus-5-5'), 'Claude Opus 5 5')
  })
})
