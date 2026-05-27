import type { ChatMessage, CompiledContextRuntime, ContextPressureLevel, ContextSection } from './types.js'
import type { McpServerSummary } from './mcp.js'
import type { SkillSummary } from './skills.js'
import type { EphemeralKnowledgeBlock } from './memory.js'
import type { ContextBudgetInput } from './utils/context-budget.js'
import { buildStaticLedger, buildDynamicEnvironment } from './prompt.js'
import { estimateMessageTokens, estimateStringTokens } from './utils/token-estimator.js'

export type CompilerDeps = {
  cwd: string
  permissionSummary: string[]
  skills: SkillSummary[]
  mcpServers: McpServerSummary[]
  model?: string
  ephemeralKnowledge: EphemeralKnowledgeBlock[]
  capabilityState?: {
    residentToolCount: number
    deferredCapabilityCount: number
    activatedCapabilityIds: string[]
    activatedSkillPrompts: string[]
    deferredByKind?: Record<string, number>
  }
  pressureLevel?: ContextPressureLevel
}

function buildLayer3Messages(blocks: EphemeralKnowledgeBlock[]): ChatMessage[] {
  if (blocks.length === 0) return []

  const combinedContent = blocks.map(block => {
    return `<system-reminder>\n## ${block.source}\n\n${block.content}\n</system-reminder>`
  }).join('\n\n')

  const wrapperContent = [
    '<system-reminder>',
    'The following are user/project-injected instruction files (memory/rules).',
    'Reference them when relevant to the task, but do not recite them verbatim.',
    'They are not part of the conversation history.',
    '</system-reminder>',
    '',
    combinedContent,
  ].join('\n')

  return [{
    role: 'user' as const,
    content: wrapperContent,
    isMeta: true,
    metaKind: 'ephemeral_knowledge' as const,
  }]
}

function estimateSectionTokens(name: string, layer: 1 | 2 | 3 | 4, content: string): ContextSection {
  const tokensEstimate = Math.ceil(content.length / 3.5)
  const preview = content.length > 120 ? content.slice(0, 120) + '...' : content
  return { name, layer, tokensEstimate, contentSummary: preview }
}

/**
 * Convert a CompiledContextRuntime into a ContextBudgetInput for use with
 * computeContextBudgetResult. This is the single conversion point between
 * the compiler's output and the budget system.
 */
export function toContextBudgetInput(
  runtime: CompiledContextRuntime,
  sessionMessages: ChatMessage[],
): ContextBudgetInput {
  const l3Messages = runtime.messages.filter(m => m.role === 'user' && m.isMeta)
  return {
    l1SystemString: runtime.l1StaticLedger,
    l2DynamicString: runtime.l2DynamicEnvironment,
    l3Messages,
    l4SessionMessages: sessionMessages,
  }
}

export function compileContextRuntime(
  sessionMessages: ChatMessage[],
  deps: CompilerDeps,
): CompiledContextRuntime {
  const l1 = buildStaticLedger()
  const l2 = buildDynamicEnvironment({
    cwd: deps.cwd,
    permissionSummary: deps.permissionSummary,
    skills: deps.skills,
    mcpServers: deps.mcpServers,
    model: deps.model,
    capabilityState: deps.capabilityState,
    pressureLevel: deps.pressureLevel,
  })

  const system = l1 + '\n\n' + l2
  const l3Messages = buildLayer3Messages(deps.ephemeralKnowledge)

  // L3 is NEVER included in compression summary input — compression target is L4 only.

  // Post-compaction assembly order:
  //   [latest context_summary?, latest state_reinjection?, ...L3, ...remaining L4]
  // Only the most recent context_summary and state_reinjection go before L3;
  // older ones stay as ordinary L4 messages in the tail.
  let latestSummaryIndex = -1
  let latestReinjectionIndex = -1
  for (let i = sessionMessages.length - 1; i >= 0; i--) {
    const m = sessionMessages[i]!
    if (m.role === 'context_summary' && latestSummaryIndex === -1) latestSummaryIndex = i
    if (m.role === 'state_reinjection' && latestReinjectionIndex === -1) latestReinjectionIndex = i
    if (latestSummaryIndex !== -1 && latestReinjectionIndex !== -1) break
  }

  const preL3Messages: ChatMessage[] = []
  const preL3Indices = new Set<number>()
  if (latestSummaryIndex !== -1) { preL3Messages.push(sessionMessages[latestSummaryIndex]!); preL3Indices.add(latestSummaryIndex) }
  // Put reinjection AFTER summary (summary describes what happened, reinjection restores state)
  if (latestReinjectionIndex !== -1 && latestReinjectionIndex !== latestSummaryIndex) {
    preL3Messages.push(sessionMessages[latestReinjectionIndex]!)
    preL3Indices.add(latestReinjectionIndex)
  }

  const remainingL4 = sessionMessages.filter((_, i) => !preL3Indices.has(i))

  const messages: ChatMessage[] = [
    ...preL3Messages,
    ...l3Messages,
    ...remainingL4,
  ]

  // Section breakdown
  const l1Estimate = estimateStringTokens(l1)
  const l2Estimate = estimateStringTokens(l2)
  let l3Estimate = 0
  for (const msg of l3Messages) {
    l3Estimate += estimateMessageTokens(msg)
  }
  let l4Estimate = 0
  for (const msg of sessionMessages) {
    l4Estimate += estimateMessageTokens(msg)
  }

  const sections: ContextSection[] = [
    { name: 'L1 Static Ledger', layer: 1, tokensEstimate: l1Estimate, contentSummary: 'System prompt (static ledger)' },
    { name: 'L2 Dynamic Environment', layer: 2, tokensEstimate: l2Estimate, contentSummary: 'Dynamic environment (cwd, permissions, skills, MCP)' },
    { name: 'L3 Ephemeral Knowledge', layer: 3, tokensEstimate: l3Estimate, contentSummary: `${l3Messages.length} ephemeral knowledge blocks` },
    { name: 'L4 Conversational Array', layer: 4, tokensEstimate: l4Estimate, contentSummary: `${sessionMessages.length} session messages` },
  ]

  return { system, l1StaticLedger: l1, l2DynamicEnvironment: l2, messages, sections, compactionScope: 'L4-only', turnId: '' }
}
