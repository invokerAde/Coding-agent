import type { ChatMessage, CompiledContextRuntime, ContextSection } from './types.js'
import type { McpServerSummary } from './mcp.js'
import type { SkillSummary } from './skills.js'
import type { EphemeralKnowledgeBlock } from './memory.js'
import { buildStaticLedger, buildDynamicEnvironment } from './prompt.js'
import { estimateMessageTokens } from './utils/token-estimator.js'

export type CompilerDeps = {
  cwd: string
  permissionSummary: string[]
  skills: SkillSummary[]
  mcpServers: McpServerSummary[]
  model?: string
  ephemeralKnowledge: EphemeralKnowledgeBlock[]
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
  })

  const system = l1 + '\n\n' + l2
  const l3Messages = buildLayer3Messages(deps.ephemeralKnowledge)

  const sections: ContextSection[] = [
    estimateSectionTokens('Static Ledger', 1, l1),
    estimateSectionTokens('Dynamic Environment', 2, l2),
  ]

  for (const msg of l3Messages) {
    if (msg.role === 'user') {
      sections.push({
        name: 'Ephemeral Knowledge',
        layer: 3,
        tokensEstimate: estimateMessageTokens(msg),
        contentSummary: msg.content.length > 120 ? msg.content.slice(0, 120) + '...' : msg.content,
      })
    }
  }

  let l4Tokens = 0
  for (const msg of sessionMessages) {
    l4Tokens += estimateMessageTokens(msg)
  }
  sections.push({
    name: 'Conversational Array',
    layer: 4,
    tokensEstimate: l4Tokens,
    contentSummary: `${sessionMessages.length} messages`,
  })

  const messages: ChatMessage[] = [...l3Messages, ...sessionMessages]

  return { system, messages, sections }
}
