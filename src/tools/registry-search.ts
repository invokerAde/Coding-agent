import { z } from 'zod'
import type { ToolDefinition, ToolContext, ToolRegistry } from '../tool.js'
import { searchCapabilities } from '../tool-search.js'

type RegistrySearchInput = {
  query: string
}

export function createRegistrySearchTool(getRegistry: () => ToolRegistry): ToolDefinition<RegistrySearchInput> {
  return {
    name: 'registry_search',
    description:
      'Search for available capabilities (skills, MCP tools, plugins) that are not currently visible. ' +
      'Use this BEFORE attempting to use any tool that was described as [DEFERRED CAPABILITY]. ' +
      'Upon finding a match, the capability will be activated and its full tool definition becomes available in the next turn. ' +
      'Query with descriptive terms: what you want to accomplish, not tool names you are guessing.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural-language description of what you want to do. Use +term for mandatory keywords. Example: "search code for patterns" or "+git +commit history"',
        },
      },
      required: ['query'],
    },
    schema: z.object({
      query: z.string().min(1).max(500),
    }),
    async run(input: RegistrySearchInput, context: ToolContext) {
      const registry = getRegistry()
      const capabilities = registry.getCapabilities()

      // Only search deferred capabilities that aren't yet activated
      const searchable = capabilities.filter(
        c => c.deferPolicy === 'deferred' && !registry.isActivated(c.id),
      )

      const results = searchCapabilities(searchable, input.query, { topK: 10 })

      if (results.length === 0) {
        return {
          ok: true,
          output: [
            'No matching deferred capabilities found.',
            `Query: "${input.query}"`,
            `Deferred capabilities available: ${searchable.length}`,
            '',
            'Try broader search terms or check /tools for a full listing.',
          ].join('\n'),
        }
      }

      // Auto-activate top result if score >= 80 (strong match)
      const activated: string[] = []
      if (results[0]!.score >= 80) {
        const activatedCap = registry.activateCapability(results[0]!.capability.id)
        if (activatedCap) {
          activated.push(results[0]!.capability.id)
        }
      }

      const lines: string[] = [
        `Found ${results.length} matching capabilities (query: "${input.query}"):`,
        '',
      ]

      for (let i = 0; i < results.length; i++) {
        const r = results[i]!
        const cap = r.capability
        const marker = activated.includes(cap.id) ? ' [ACTIVATED]' : ''
        lines.push(
          `${i + 1}. ${cap.name} (${cap.kind}:${cap.source}) score=${r.score}${marker}`,
        )
        lines.push(`   ${cap.description.slice(0, 120)}`)
        if (cap.searchHints.length > 0) {
          lines.push(`   hints: ${cap.searchHints.slice(0, 5).join(', ')}`)
        }
        if (cap.whenToUse) {
          lines.push(`   when to use: ${cap.whenToUse}`)
        }
        lines.push('')
      }

      if (activated.length === 0 && results[0]!.score >= 50) {
        lines.push(
          `Top result confidence is moderate (score=${results[0]!.score}). ` +
          `To activate "${results[0]!.capability.name}", call registry_search with a more specific query.`,
        )
      }

      return { ok: true, output: lines.join('\n') }
    },
  }
}
