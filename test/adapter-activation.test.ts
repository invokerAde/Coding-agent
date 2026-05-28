import { describe, it, before, after } from 'node:test'
import assert from 'node:assert'
import { z } from 'zod'
import { ToolRegistry } from '../src/tool.js'
import { AnthropicModelAdapter } from '../src/anthropic-adapter.js'
import type { ChatMessage } from '../src/types.js'

function makeDeferredCap(name: string) {
  return {
    id: name,
    name,
    source: 'mcp' as const,
    kind: 'mcp' as const,
    searchHints: [name, 'test'],
    deferPolicy: 'deferred' as const,
    isEnabled: true,
    priority: 50,
    inputSchema: { type: 'object', properties: { x: { type: 'string' } } },
    description: `Full description for ${name}`,
    shadowSchema: { type: 'object', properties: {}, additionalProperties: false },
    shadowDescription: `[DEFERRED CAPABILITY] ${name}`,
    schema: z.object({ x: z.string().optional() }),
    run: async (input: unknown) => {
      const i = input as { x?: string }
      return { ok: true, output: `ran ${name}: ${i.x ?? 'no input'}` }
    },
  }
}

describe('Adapter activation closure', () => {
  let originalFetch: typeof fetch

  before(() => {
    originalFetch = globalThis.fetch
  })

  after(() => {
    globalThis.fetch = originalFetch
  })

  it('sends only shadow schema before activation', async () => {
    const requests: Array<{ tools: Array<{ name: string; input_schema: Record<string, unknown> }> }> = []

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>Done' }],
      }), { status: 200 })
    }) as typeof fetch

    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([makeDeferredCap('mcp__test__tool')])

    const adapter = new AnthropicModelAdapter(registry, async () => ({
      baseUrl: 'http://localhost',
      model: 'test',
      mcpServers: {},
    }))

    const messages: ChatMessage[] = [{ role: 'user', content: 'test' }]
    await adapter.next(messages)

    assert.equal(requests.length, 1)
    const tools = requests[0]!.tools

    const shadow = tools.find(t => t.name === 'mcp__test__tool')
    assert.ok(shadow, 'shadow schema should exist before activation')
    assert.ok(shadow!.description.includes('[DEFERRED CAPABILITY]'))
    assert.deepEqual(shadow!.input_schema.properties, {})

    const entries = tools.filter(t => t.name === 'mcp__test__tool')
    assert.equal(entries.length, 1, 'should have exactly one entry (shadow only)')
  })

  it('sends full schema without shadow after activation (no duplicate names)', async () => {
    const requests: Array<{ tools: Array<{ name: string; description: string; input_schema: Record<string, unknown>; cache_control?: unknown }> }> = []

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>Done' }],
      }), { status: 200 })
    }) as typeof fetch

    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([makeDeferredCap('mcp__test__echo')])
    registry.activateCapability('mcp__test__echo')

    const adapter = new AnthropicModelAdapter(registry, async () => ({
      baseUrl: 'http://localhost',
      model: 'test',
      mcpServers: {},
    }))

    const messages: ChatMessage[] = [{ role: 'user', content: 'test' }]
    await adapter.next(messages)

    assert.equal(requests.length, 1)
    const tools = requests[0]!.tools

    // After activation, the full schema replaces the shadow (no duplicates)
    const shadow = tools.find(t => t.name === 'mcp__test__echo' && t.description.includes('[DEFERRED CAPABILITY]'))
    assert.equal(shadow, undefined, 'shadow should be removed after activation to avoid duplicate names')

    const full = tools.find(t => t.name === 'mcp__test__echo')
    assert.ok(full, 'full schema should exist after activation')
    assert.ok(full!.description.includes('Full description'))
    assert.ok(
      (full!.input_schema as Record<string, unknown>).properties &&
      Object.keys((full!.input_schema as Record<string, unknown>).properties as object).length > 0,
    )

    // All tool names should be unique
    const names = tools.map(t => t.name)
    assert.equal(new Set(names).size, names.length, 'no duplicate tool names')
  })
})
