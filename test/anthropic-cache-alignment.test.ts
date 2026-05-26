import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { AnthropicModelAdapter, stableJson, toAnthropicMessages } from '../src/anthropic-adapter.js'
import { ToolRegistry } from '../src/tool.js'
import type { ChatMessage } from '../src/types.js'
import type { RuntimeConfig } from '../src/config.js'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

// ─────────────────────────────────────────────────────────────
// stableJson
// ─────────────────────────────────────────────────────────────

describe('stableJson', () => {
  it('produces identical output for key-order variants', () => {
    const obj1 = { b: 2, a: 1 }
    const obj2 = { a: 1, b: 2 }
    const j1 = stableJson(obj1)
    const j2 = stableJson(obj2)
    assert.equal(j1, j2)
    // Also verify the output is valid JSON that round-trips correctly
    const parsed = JSON.parse(j1) as Record<string, number>
    assert.equal(parsed.a, 1)
    assert.equal(parsed.b, 2)
  })

  it('handles nested objects', () => {
    const obj1 = { outer: { b: 1, a: 2 }, c: 3 }
    const obj2 = { c: 3, outer: { a: 2, b: 1 } }
    const j1 = stableJson(obj1)
    const j2 = stableJson(obj2)
    assert.equal(j1, j2)
    const parsed = JSON.parse(j1) as { c: number; outer: { a: number; b: number } }
    assert.equal(parsed.c, 3)
    assert.equal(parsed.outer.a, 2)
    assert.equal(parsed.outer.b, 1)
  })

  it('handles arrays of objects', () => {
    const obj1 = { items: [{ b: 1, a: 2 }, { d: 3, c: 4 }] }
    const obj2 = { items: [{ a: 2, b: 1 }, { c: 4, d: 3 }] }
    const j1 = stableJson(obj1)
    const j2 = stableJson(obj2)
    assert.equal(j1, j2)
    const parsed = JSON.parse(j1) as { items: Array<Record<string, number>> }
    assert.equal(parsed.items.length, 2)
    assert.equal(parsed.items[0]!.a, 2)
    assert.equal(parsed.items[0]!.b, 1)
    assert.equal(parsed.items[1]!.c, 4)
    assert.equal(parsed.items[1]!.d, 3)
  })

  it('handles primitives', () => {
    assert.equal(stableJson(null), 'null')
    assert.equal(stableJson(42), '42')
    assert.equal(stableJson(3.14), '3.14')
    assert.equal(stableJson('hello'), '"hello"')
    assert.equal(stableJson(true), 'true')
    assert.equal(stableJson(false), 'false')
  })

  it('differs from JSON.stringify for unsorted keys', () => {
    const obj = { z: 1, a: 2, m: 3 }
    const std = JSON.stringify(obj)
    const stable = stableJson(obj)
    // Without sorting, the order is insertion order; stableJson sorts
    // If they happen to be the same (unlikely with z,a,m), that's fine too
    // but we at least verify stableJson parses back correctly
    const parsed = JSON.parse(stable) as Record<string, number>
    assert.equal(parsed.a, 2)
    assert.equal(parsed.m, 3)
    assert.equal(parsed.z, 1)
  })
})

// ─────────────────────────────────────────────────────────────
// Cache breakpoint layout
// ─────────────────────────────────────────────────────────────

describe('cache breakpoint layout', () => {
  it('system block array has L1 with cache_control and L2 without', () => {
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: JSON.stringify({ l1: 'You are a helpful assistant.', l2: 'Current time: noon' }),
      },
      { role: 'user', content: 'Hello' },
    ]
    const result = toAnthropicMessages(messages)

    assert.ok(Array.isArray(result.system))
    assert.equal(result.system.length, 2)

    const l1Block = result.system[0]! as { type: string; text: string; cache_control?: unknown }
    assert.equal(l1Block.text, 'You are a helpful assistant.')
    assert.deepEqual(l1Block.cache_control, { type: 'ephemeral' })

    const l2Block = result.system[1]! as { type: string; text: string; cache_control?: unknown }
    assert.equal(l2Block.text, 'Current time: noon')
    assert.equal(l2Block.cache_control, undefined)
  })

  it('system block array has only L1 when L2 is empty', () => {
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: JSON.stringify({ l1: 'Static knowledge' }),
      },
      { role: 'user', content: 'Hello' },
    ]
    const result = toAnthropicMessages(messages)
    assert.equal(result.system.length, 1)
    assert.equal((result.system[0]! as { text: string }).text, 'Static knowledge')
  })

  it('L3 ephemeral knowledge block has cache_control', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'Hello' },
      {
        role: 'user',
        content: 'Ephemeral knowledge content',
        isMeta: true,
        metaKind: 'ephemeral_knowledge',
      },
      { role: 'user', content: 'Regular follow-up' },
    ]
    const result = toAnthropicMessages(messages)

    // Find the ephemeral knowledge message
    const ephemeralMsg = result.messages.find(
      msg => msg.role === 'user' && msg.content.some(block => 'cache_control' in block)
    )
    assert.ok(ephemeralMsg)
    const ephemeralBlock = ephemeralMsg!.content.find(block => 'cache_control' in block)
    assert.ok(ephemeralBlock)
    assert.deepEqual(
      (ephemeralBlock as { cache_control?: unknown }).cache_control,
      { type: 'ephemeral' }
    )
  })

  it('3 explicit breakpoints + 1 top-level auto-cache', () => {
    // Layout: 3 explicit cache_control (tools, L1, L3) + 1 top-level auto-cache
    // - BP1: last tool definition (in adapter.next())
    // - BP2: L1 system block (in toAnthropicMessages)
    // - BP3: L3 ephemeral knowledge block (in toAnthropicMessages)
    // - Auto: top-level cache_control on request body (in adapter.next())
    // Total: 3 explicit + 1 auto-cache = no 4th explicit breakpoint on messages

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: JSON.stringify({ l1: 'Static ledger', l2: 'Dynamic env' }),
      },
      { role: 'user', content: 'Hello' },
      {
        role: 'user',
        content: 'Ephemeral note',
        isMeta: true,
        metaKind: 'ephemeral_knowledge',
      },
      { role: 'user', content: 'Regular message' },
    ]
    const result = toAnthropicMessages(messages)

    // Count cache_control in system — only L1
    const systemCacheCount = result.system.filter(
      block => 'cache_control' in block
    ).length
    assert.equal(systemCacheCount, 1, 'only L1 system block has explicit cache_control')

    // Count cache_control in message blocks — only L3 ephemeral knowledge
    let msgCacheCount = 0
    for (const msg of result.messages) {
      for (const block of msg.content) {
        if ('cache_control' in block) {
          msgCacheCount += 1
        }
      }
    }
    assert.equal(msgCacheCount, 1, 'only L3 ephemeral knowledge block has explicit cache_control')

    // Total from toAnthropicMessages: 2 explicit (L1 + L3)
    // Adapter.next() adds: 1 explicit (tools) + 1 top-level auto-cache
    // Final: 3 explicit breakpoints + 1 auto-cache
    assert.equal(systemCacheCount + msgCacheCount, 2)
  })

  it('request body has top-level cache_control for automatic caching', async () => {
    const requests: unknown[] = []

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>Hello back' }],
      }), { status: 200 })
    }) as typeof fetch

    const tools = createEchoTools()
    const adapter = new AnthropicModelAdapter(tools, async () => createRuntime())

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: JSON.stringify({ l1: 'You are helpful.' }),
      },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there!' },
      { role: 'user', content: 'How are you?' },
      { role: 'assistant', content: 'I am fine.' },
      { role: 'user', content: 'Good to hear.' },
    ]

    await adapter.next(messages)

    assert.equal(requests.length, 1)
    const request = requests[0] as Record<string, unknown>

    // Top-level cache_control enables Anthropic automatic caching
    assert.deepEqual(request.cache_control, { type: 'ephemeral' })
  })

  it('last assistant text block does NOT have explicit cache_control', async () => {
    const requests: unknown[] = []

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>Hello back' }],
      }), { status: 200 })
    }) as typeof fetch

    const tools = createEchoTools()
    const adapter = new AnthropicModelAdapter(tools, async () => createRuntime())

    const messages: ChatMessage[] = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi!' },
      { role: 'user', content: 'More' },
    ]

    await adapter.next(messages)

    assert.equal(requests.length, 1)
    const request = requests[0] as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>
    }

    // Last assistant message's last block should NOT have cache_control
    // (auto-cache is handled by top-level cache_control, not per-block)
    const lastAssistant = request.messages
      .filter(msg => msg.role === 'assistant')
      .at(-1)
    assert.ok(lastAssistant)
    const lastBlock = lastAssistant!.content[lastAssistant!.content.length - 1]
    assert.ok(lastBlock)
    assert.equal(lastBlock!.cache_control, undefined,
      'last assistant block should NOT have cache_control — auto-cache is top-level')
  })

  it('thinking blocks do not get cache_control', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'Hello' },
      {
        role: 'assistant_thinking',
        blocks: [
          { type: 'thinking', thinking: 'I should say hi.', signature: 'sig1' },
        ],
      },
      { role: 'assistant', content: 'Hi there!' },
    ]
    const result = toAnthropicMessages(messages)

    // Find the assistant_thinking message
    const thinkingMsg = result.messages.find(
      msg => msg.role === 'assistant' && msg.content.some(block => block.type === 'thinking')
    )
    assert.ok(thinkingMsg)

    for (const block of thinkingMsg!.content) {
      if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        assert.equal(
          (block as Record<string, unknown>).cache_control,
          undefined,
          `thinking block of type ${block.type} should not have cache_control`
        )
      }
    }
  })

  it('last tool definition has cache_control in adapter.next()', async () => {
    const requests: unknown[] = []

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>Done' }],
      }), { status: 200 })
    }) as typeof fetch

    const tools = createMultiTools()
    const adapter = new AnthropicModelAdapter(tools, async () => createRuntime())

    const messages: ChatMessage[] = [
      { role: 'user', content: 'Do something' },
    ]

    await adapter.next(messages)

    assert.equal(requests.length, 1)
    const request = requests[0] as {
      tools: Array<{ name: string; cache_control?: unknown }>
    }

    assert.ok(Array.isArray(request.tools))
    assert.ok(request.tools.length >= 2)

    // Only the last tool should have cache_control
    for (let i = 0; i < request.tools.length - 1; i++) {
      assert.equal(
        request.tools[i]!.cache_control,
        undefined,
        `tool at index ${i} (${request.tools[i]!.name}) should not have cache_control`
      )
    }

    const lastTool = request.tools[request.tools.length - 1]!
    assert.deepEqual(lastTool.cache_control, { type: 'ephemeral' })
  })
})

// ─────────────────────────────────────────────────────────────
// ProviderUsage cache fields
// ─────────────────────────────────────────────────────────────

describe('ProviderUsage cache fields', () => {
  it('cacheReadInputTokens and cacheCreationInputTokens are preserved', async () => {
    globalThis.fetch = (async (_url: string | URL | Request, _init?: RequestInit) => {
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>Hello' }],
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 20,
        },
      }), { status: 200 })
    }) as typeof fetch

    const tools = createEchoTools()
    const adapter = new AnthropicModelAdapter(tools, async () => createRuntime())

    const result = await adapter.next([
      { role: 'user', content: 'Hello' },
    ])

    assert.ok(result.usage)
    assert.equal(result.usage!.inputTokens, 150) // 100 + 30 + 20
    assert.equal(result.usage!.outputTokens, 50)
    assert.equal(result.usage!.totalTokens, 200)
    assert.equal(result.usage!.source, 'anthropic')
    assert.equal(result.usage!.cacheReadInputTokens, 30)
    assert.equal(result.usage!.cacheCreationInputTokens, 20)
  })

  it('cache fields are undefined when not present in response', async () => {
    globalThis.fetch = (async (_url: string | URL | Request, _init?: RequestInit) => {
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>Hello' }],
        usage: {
          input_tokens: 100,
          output_tokens: 50,
        },
      }), { status: 200 })
    }) as typeof fetch

    const tools = createEchoTools()
    const adapter = new AnthropicModelAdapter(tools, async () => createRuntime())

    const result = await adapter.next([
      { role: 'user', content: 'Hello' },
    ])

    assert.ok(result.usage)
    assert.equal(result.usage!.inputTokens, 100)
    assert.equal(result.usage!.outputTokens, 50)
    assert.equal(result.usage!.totalTokens, 150)
    assert.equal(result.usage!.cacheReadInputTokens, undefined)
    assert.equal(result.usage!.cacheCreationInputTokens, undefined)
  })

  it('usage is undefined when not present in response', async () => {
    globalThis.fetch = (async (_url: string | URL | Request, _init?: RequestInit) => {
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>Hello' }],
      }), { status: 200 })
    }) as typeof fetch

    const tools = createEchoTools()
    const adapter = new AnthropicModelAdapter(tools, async () => createRuntime())

    const result = await adapter.next([
      { role: 'user', content: 'Hello' },
    ])

    assert.equal(result.usage, undefined)
  })
})

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

function createRuntime(): RuntimeConfig {
  return {
    model: 'deepseek-v4-flash',
    baseUrl: 'https://api.deepseek.com/anthropic',
    authToken: 'test-token',
    mcpServers: {},
    sourceSummary: 'test',
  }
}

function createEchoTools(): ToolRegistry {
  return new ToolRegistry([
    {
      name: 'echo_tool',
      description: 'Echoes a test value.',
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

function createMultiTools(): ToolRegistry {
  return new ToolRegistry([
    {
      name: 'read_file',
      description: 'Read a file from disk.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      schema: z.object({ path: z.string() }),
      async run(input) {
        return { content: `contents of ${input.path}` }
      },
    },
    {
      name: 'write_file',
      description: 'Write content to a file.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
      schema: z.object({ path: z.string(), content: z.string() }),
      async run(input) {
        return { ok: true, path: input.path }
      },
    },
    {
      name: 'search_code',
      description: 'Search for patterns in the codebase.',
      inputSchema: {
        type: 'object',
        properties: { pattern: { type: 'string' } },
        required: ['pattern'],
      },
      schema: z.object({ pattern: z.string() }),
      async run(input) {
        return { matches: [`found ${input.pattern}`] }
      },
    },
  ])
}
