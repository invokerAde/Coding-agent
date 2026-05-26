import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { runAgentTurn } from '../src/agent-loop.js'
import { AnthropicModelAdapter } from '../src/anthropic-adapter.js'
import { ToolRegistry } from '../src/tool.js'
import type { RuntimeConfig } from '../src/config.js'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('Anthropic cache-friendly request alignment', () => {
  it('adds cache controls without changing the layered context model', async () => {
    const requests: unknown[] = []

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>ok' }],
      }), { status: 200 })
    }) as typeof fetch

    const tools = new ToolRegistry([
      {
        name: 'echo_tool',
        description: 'Echoes a value.',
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

    const runtime: RuntimeConfig = {
      model: 'claude-sonnet-4-6',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'test-key',
      mcpServers: {},
      sourceSummary: 'test',
    }

    const adapter = new AnthropicModelAdapter(tools, async () => runtime)

    await runAgentTurn({
      model: adapter,
      tools,
      sessionMessages: [
        { role: 'user', content: 'Summarize the workspace.' },
      ],
      compilerDeps: {
        cwd: process.cwd(),
        permissionSummary: ['workspace-write'],
        skills: [],
        mcpServers: [],
        ephemeralKnowledge: [
          {
            content: 'Rule: keep edits minimal.',
            source: 'MINI.md',
            filePath: '/test/MINI.md',
            charCount: 24,
          },
        ],
      },
      cwd: process.cwd(),
    })

    assert.equal(requests.length, 1)
    const request = requests[0] as {
      cache_control?: { type: string }
      system?: Array<{ type: string; text: string; cache_control?: { type: string } }>
      tools?: Array<{ name: string; cache_control?: { type: string } }>
      messages?: Array<{ role: string; content: Array<{ type: string; text?: string; cache_control?: { type: string } }> }>
    }

    assert.deepEqual(request.cache_control, { type: 'ephemeral' })
    assert.ok(Array.isArray(request.system))
    assert.equal(request.system?.at(-1)?.cache_control?.type, 'ephemeral')
    assert.equal(request.tools?.at(-1)?.cache_control?.type, 'ephemeral')

    const metaMessage = request.messages?.find(message =>
      message.role === 'user' &&
      message.content.some(block => block.text?.includes('user/project-injected instruction files')),
    )
    assert.ok(metaMessage)
    assert.equal(
      metaMessage?.content.some(block => block.cache_control?.type === 'ephemeral'),
      true,
    )
  })
})
