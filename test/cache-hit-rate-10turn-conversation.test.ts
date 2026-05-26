/**
 * 10-turn cumulative cache hit rate test.
 *
 * Simulates 10 consecutive conversation turns with mock Anthropic responses
 * carrying predefined cache telemetry. Verifies that:
 *   1. Each turn's providerUsage (including cache fields) is correctly attached.
 *   2. A test-side aggregator produces correct cumulative totals.
 *   3. Per-turn and cumulative hit rates match expected values.
 *   4. The top-level cache_control is present in the first request.
 */
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { AnthropicModelAdapter } from '../src/anthropic-adapter.js'
import { ToolRegistry } from '../src/tool.js'
import { z } from 'zod'
import type { ChatMessage, ProviderUsage } from '../src/types.js'
import type { RuntimeConfig } from '../src/config.js'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

// ── Test-side cumulative aggregator ──

type CacheAggregate = {
  totalInputTokens: number
  totalCacheReadTokens: number
  totalCacheWriteTokens: number
  totalUncachedInputTokens: number
  cumulativeCacheHitRate: number
}

function createCacheAggregator() {
  const usages: ProviderUsage[] = []

  return {
    /** Record one turn's providerUsage */
    record(usage: ProviderUsage | undefined): void {
      if (usage) usages.push(usage)
    },

    /** Compute cumulative aggregate from all recorded turns */
    compute(): CacheAggregate {
      const totalInputTokens = usages.reduce((s, u) => s + u.inputTokens, 0)
      const totalCacheReadTokens = usages.reduce(
        (s, u) => s + (u.cacheReadInputTokens ?? 0),
        0,
      )
      const totalCacheWriteTokens = usages.reduce(
        (s, u) => s + (u.cacheCreationInputTokens ?? 0),
        0,
      )
      const totalUncachedInputTokens = usages.reduce((s, u) => {
        const uncached = Math.max(
          0,
          u.inputTokens - (u.cacheReadInputTokens ?? 0) - (u.cacheCreationInputTokens ?? 0),
        )
        return s + uncached
      }, 0)
      const cumulativeCacheHitRate =
        totalInputTokens > 0 ? totalCacheReadTokens / totalInputTokens : 0

      return {
        totalInputTokens,
        totalCacheReadTokens,
        totalCacheWriteTokens,
        totalUncachedInputTokens,
        cumulativeCacheHitRate,
      }
    },

    /** Return recorded usages for per-turn analysis */
    getAll(): readonly ProviderUsage[] {
      return usages
    },
  }
}

// ── 10-turn usage fixture ──

const TURN_USAGES: Array<{
  input_tokens: number
  output_tokens: number
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
}> = [
  { input_tokens: 1200, output_tokens: 50, cache_creation_input_tokens: 800, cache_read_input_tokens: 0 },
  { input_tokens: 1400, output_tokens: 60, cache_creation_input_tokens: 250, cache_read_input_tokens: 850 },
  { input_tokens: 1500, output_tokens: 55, cache_creation_input_tokens: 180, cache_read_input_tokens: 1020 },
  { input_tokens: 1550, output_tokens: 65, cache_creation_input_tokens: 120, cache_read_input_tokens: 1130 },
  { input_tokens: 1600, output_tokens: 50, cache_creation_input_tokens: 100, cache_read_input_tokens: 1200 },
  { input_tokens: 1620, output_tokens: 58, cache_creation_input_tokens: 90, cache_read_input_tokens: 1230 },
  { input_tokens: 1650, output_tokens: 52, cache_creation_input_tokens: 80, cache_read_input_tokens: 1270 },
  { input_tokens: 1680, output_tokens: 55, cache_creation_input_tokens: 70, cache_read_input_tokens: 1310 },
  { input_tokens: 1700, output_tokens: 60, cache_creation_input_tokens: 60, cache_read_input_tokens: 1340 },
  { input_tokens: 1720, output_tokens: 55, cache_creation_input_tokens: 50, cache_read_input_tokens: 1370 },
]

// ── Helpers ──

function createRuntime(): RuntimeConfig {
  return {
    model: 'deepseek-v4-pro',
    baseUrl: 'https://api.deepseek.com/anthropic',
    authToken: 'test-token',
    mcpServers: {},
    sourceSummary: 'test',
  }
}

function createEchoTools(): ToolRegistry {
  return new ToolRegistry([
    {
      name: 'echo',
      description: 'Echo a value.',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
      schema: z.object({ value: z.string() }),
      async run(input) {
        return { ok: true, output: input.value }
      },
    },
  ])
}

function makeTurnInput(turn: number): ChatMessage[] {
  return [
    {
      role: 'system',
      content: JSON.stringify({
        l1: 'You are a helpful coding assistant.',
        l2: `cwd=/project turn=${turn}`,
      }),
    },
    { role: 'user', content: `Turn ${turn} question: continue the task.` },
  ]
}

// ── Tests ──

describe('10-turn cumulative cache hit rate', () => {
  it('accumulates 10 turns with correct cumulative totals', async () => {
    let callCount = 0

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const usage = TURN_USAGES[callCount]!
      callCount += 1

      // Verify top-level cache_control is present (at least on first call)
      if (callCount === 1) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        assert.deepEqual(body.cache_control, { type: 'ephemeral' },
          'first request should have top-level cache_control')
      }

      return new Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: `<final>Turn ${callCount} response complete.` }],
          usage: {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_creation_input_tokens: usage.cache_creation_input_tokens,
            cache_read_input_tokens: usage.cache_read_input_tokens,
          },
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const tools = createEchoTools()
    const adapter = new AnthropicModelAdapter(tools, async () => createRuntime())
    const aggregator = createCacheAggregator()

    for (let turn = 1; turn <= 10; turn++) {
      const msgs = makeTurnInput(turn)
      const step = await adapter.next(msgs)

      const usage = (step as { usage?: ProviderUsage }).usage
      assert.ok(usage, `Turn ${turn} should have providerUsage`)
      assert.equal(usage!.source, 'anthropic')

      // normalizeAnthropicUsage adds cache tokens into inputTokens:
      //   inputTokens = api.input_tokens + cache_creation + cache_read
      const fixture = TURN_USAGES[turn - 1]!
      const expectedInput =
        fixture.input_tokens + fixture.cache_creation_input_tokens + fixture.cache_read_input_tokens
      assert.equal(usage!.inputTokens, expectedInput,
        `Turn ${turn} inputTokens mismatch`)

      aggregator.record(usage)
    }

    assert.equal(callCount, 10, 'should have made exactly 10 fetch calls')

    const result = aggregator.compute()

    // ── Assert cumulative totals: self-consistent with normalizeAnthropicUsage ──
    assert.equal(result.totalCacheReadTokens, 10720)
    assert.equal(result.totalCacheWriteTokens, 1800)

    // totalInputTokens = sum over 10 turns of (api.input_tokens + cache_creation + cache_read)
    const expectedTotalInput = TURN_USAGES.reduce(
      (s, u) => s + u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens,
      0,
    )
    assert.equal(result.totalInputTokens, expectedTotalInput)

    // uncached = max(0, inputTokens - cacheRead - cacheCreation)
    const expectedUncached = TURN_USAGES.reduce((s, u) => s + u.input_tokens, 0)
    assert.equal(result.totalUncachedInputTokens, expectedUncached,
      'uncached should equal sum of raw api.input_tokens')

    // cumulativeHitRate = sum(cacheRead) / sum(normalized inputTokens)
    const expectedRate = result.totalCacheReadTokens / result.totalInputTokens
    assert.ok(
      Math.abs(result.cumulativeCacheHitRate - expectedRate) < 0.0001,
      `cumulative hit rate ${result.cumulativeCacheHitRate} should be ~${expectedRate}`,
    )
  })

  it('per-turn hit rate trends upward over 10 turns', () => {
    const aggregator = createCacheAggregator()

    // Feed all 10 turn usages directly into aggregator
    for (const u of TURN_USAGES) {
      aggregator.record({
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        totalTokens: u.input_tokens + u.output_tokens,
        source: 'anthropic',
        cacheReadInputTokens: u.cache_read_input_tokens,
        cacheCreationInputTokens: u.cache_creation_input_tokens,
      })
    }

    const usages = aggregator.getAll()

    // Turn 1: 0% hit rate (first request, no cache yet)
    const t1Rate = (usages[0]!.cacheReadInputTokens ?? 0) / usages[0]!.inputTokens
    assert.equal(t1Rate, 0, 'turn 1 should have 0% cache hit rate')

    // Turn 2–4: hit rate increasing but moderate
    for (let i = 1; i <= 3; i++) {
      const rate = (usages[i]!.cacheReadInputTokens ?? 0) / usages[i]!.inputTokens
      assert.ok(rate > 0, `turn ${i + 1} should have positive hit rate`)
      assert.ok(rate < 0.80, `turn ${i + 1} hit rate should be moderate (< 0.80), got ${rate}`)
    }

    // Turn 5–10: hit rate high and stable
    for (let i = 4; i <= 9; i++) {
      const rate = (usages[i]!.cacheReadInputTokens ?? 0) / usages[i]!.inputTokens
      assert.ok(rate >= 0.74, `turn ${i + 1} hit rate should be >= 0.74, got ${rate}`)
      assert.ok(rate < 0.82, `turn ${i + 1} hit rate should be < 0.82, got ${rate}`)
    }

    // Turn 10 should be higher than turn 2
    const t2Rate = (usages[1]!.cacheReadInputTokens ?? 0) / usages[1]!.inputTokens
    const t10Rate = (usages[9]!.cacheReadInputTokens ?? 0) / usages[9]!.inputTokens
    assert.ok(t10Rate > t2Rate, `turn 10 rate (${t10Rate}) should exceed turn 2 rate (${t2Rate})`)
  })

  it('cumulative hit rate climbs and stabilizes by turn 10', () => {
    const aggregator = createCacheAggregator()
    let runningRead = 0
    let runningInput = 0
    const cumulativeRates: number[] = []

    for (const u of TURN_USAGES) {
      runningRead += u.cache_read_input_tokens
      runningInput += u.input_tokens
      cumulativeRates.push(runningInput > 0 ? runningRead / runningInput : 0)
    }

    // After turn 1: cumulative rate should be 0
    assert.equal(cumulativeRates[0], 0)

    // After turn 2: cumulative rate should be positive
    assert.ok(cumulativeRates[1]! > 0, 'cumulative rate should become positive after turn 2')

    // Rates should generally increase (non-strict monotonic after initial turns)
    for (let i = 3; i < cumulativeRates.length; i++) {
      assert.ok(
        cumulativeRates[i]! >= cumulativeRates[i - 1]! - 0.001,
        `cumulative rate should not drop significantly at turn ${i + 1}`,
      )
    }

    // Final cumulative rate
    const finalRate = cumulativeRates[9]!
    const expectedFinal = 10720 / 15620
    assert.ok(
      Math.abs(finalRate - expectedFinal) < 0.0001,
      `final cumulative rate ${finalRate} should be ~${expectedFinal}`,
    )
  })

  it('each turn attaches usage with cache fields to the assistant message', async () => {
    let callCount = 0

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const usage = TURN_USAGES[callCount]!
      callCount += 1
      return new Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: `<final>Response ${callCount}` }],
          usage: {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_creation_input_tokens: usage.cache_creation_input_tokens,
            cache_read_input_tokens: usage.cache_read_input_tokens,
          },
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const tools = createEchoTools()
    const adapter = new AnthropicModelAdapter(tools, async () => createRuntime())

    for (let turn = 1; turn <= 10; turn++) {
      const msgs = makeTurnInput(turn)
      const step = await adapter.next(msgs)

      const usage = (step as { usage?: ProviderUsage }).usage
      assert.ok(usage, `Turn ${turn}: providerUsage should exist`)
      assert.equal(usage!.cacheReadInputTokens, TURN_USAGES[turn - 1]!.cache_read_input_tokens,
        `Turn ${turn}: cacheReadInputTokens mismatch`)
      assert.equal(usage!.cacheCreationInputTokens, TURN_USAGES[turn - 1]!.cache_creation_input_tokens,
        `Turn ${turn}: cacheCreationInputTokens mismatch`)
      // normalizeAnthropicUsage: inputTokens = api.input_tokens + cache_creation + cache_read
      const f = TURN_USAGES[turn - 1]!
      const expectedInput = f.input_tokens + f.cache_creation_input_tokens + f.cache_read_input_tokens
      assert.equal(usage!.inputTokens, expectedInput,
        `Turn ${turn}: inputTokens mismatch`)
    }

    assert.equal(callCount, 10)
  })
})
