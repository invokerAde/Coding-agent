import type {
  ChatMessage,
  ModelAdapter,
  AutoCompactDecision,
  AutoCompactPipelineResult,
  CircuitBreakerState,
  DehydrationStats,
  StateReinjectionPayload,
} from '../types.js'

export type { AutoCompactPipelineResult }
import {
  estimateMessagesTokens,
  markProviderUsageStale,
  tokenCountWithEstimation,
  CLEAR_MARKER,
} from '../utils/token-estimator.js'
import { computeContextBudgetResult, type ContextBudgetInput } from '../utils/context-budget.js'
import {
  CONTEXT_BUDGET,
  DEHYDRATION,
  PTL_RECOVERY,
  CIRCUIT_BREAKER,
  RETENTION,
} from './constants.js'
// ── Message Grouping (moved from compact.ts) ──

function groupMessagesByApiRound(messages: ChatMessage[]): ChatMessage[][] {
  const groups: ChatMessage[][] = []

  for (let i = 0; i < messages.length;) {
    const group: ChatMessage[] = []
    let cursor = i

    if (messages[cursor]?.role === 'assistant_thinking') {
      group.push(messages[cursor]!)
      cursor += 1
    }

    while (messages[cursor]?.role === 'assistant_tool_call') {
      group.push(messages[cursor]!)
      cursor += 1
    }

    while (messages[cursor]?.role === 'tool_result') {
      group.push(messages[cursor]!)
      cursor += 1
    }

    if (group.some(msg => msg.role === 'assistant_tool_call' || msg.role === 'tool_result')) {
      groups.push(group)
      i = cursor
      continue
    }

    groups.push([messages[i]!])
    i += 1
  }

  return groups
}

// ── Circuit Breaker ──

export class CircuitBreakerStore {
  private state: CircuitBreakerState
  private _justOpened: boolean = false

  constructor(initial?: Partial<CircuitBreakerState>) {
    this.state = {
      consecutiveFailures: initial?.consecutiveFailures ?? 0,
      maxFailures: initial?.maxFailures ?? CIRCUIT_BREAKER.MAX_FAILURES,
      opened: initial?.opened ?? false,
      openedAt: initial?.openedAt,
    }
  }

  /** True if the breaker transitioned from closed -> open on the most recent recordFailure() */
  get breakerJustOpened(): boolean {
    return this._justOpened
  }

  /** Consume the edge signal -- call after writing the event */
  acknowledgeEdge(): void {
    this._justOpened = false
  }

  reset(): void {
    this.state = {
      consecutiveFailures: 0,
      maxFailures: CIRCUIT_BREAKER.MAX_FAILURES,
      opened: false,
    }
    this._justOpened = false
  }

  getState(): Readonly<CircuitBreakerState> {
    return { ...this.state }
  }

  get isOpen(): boolean {
    return this.state.opened
  }

  recordSuccess(): void {
    this.state.consecutiveFailures = 0
    this._justOpened = false
  }

  recordFailure(): void {
    const wasOpen = this.state.opened
    this.state.consecutiveFailures += 1
    if (this.state.consecutiveFailures >= this.state.maxFailures) {
      this.state.opened = true
      this.state.openedAt = Date.now()
    }
    if (!wasOpen && this.state.opened) {
      this._justOpened = true
    }
  }
}

/** @deprecated Use CircuitBreakerStore instance instead */
export function resetCircuitBreaker(): void {
  // No-op: callers should use CircuitBreakerStore.reset()
}

/** @deprecated Use CircuitBreakerStore.getState() instead */
export function getCircuitBreakerState(): Readonly<CircuitBreakerState> {
  return { consecutiveFailures: 0, maxFailures: 3, opened: false }
}

// ── Decision ──

export function shouldAutoCompact(
  input: ContextBudgetInput,
  model: string,
): AutoCompactDecision {
  const budget = computeContextBudgetResult(input, model)

  return {
    shouldCompact: budget.shouldAutoCompact,
    reason: budget.shouldAutoCompact
      ? `currentTokens=${budget.currentTokens} > autoCompactTrigger=${budget.budget.autoCompactTrigger}`
      : `currentTokens=${budget.currentTokens} <= autoCompactTrigger=${budget.budget.autoCompactTrigger}`,
    pressureLevel: budget.pressureLevel,
    currentTokens: budget.currentTokens,
    effectiveWindow: budget.budget.effectiveWindow,
  }
}

// ── L4 Extraction ──

export function extractL4Messages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter(
    m => m.role !== 'system' && !(m.role === 'user' && m.isMeta),
  )
}

// ── Compressible Range ──

function findCompressBoundary(messages: ChatMessage[]): number {
  if (messages.length <= RETENTION.MIN_KEEP_MESSAGES + 2) {
    return 0
  }

  let tokenSum = 0
  let boundary = messages.length

  for (let i = messages.length - 1; i >= 0; i--) {
    const msgTokens = estimateMessagesTokens([messages[i]!])
    if (tokenSum + msgTokens > RETENTION.MAX_KEEP_TOKENS) break
    tokenSum += msgTokens
    boundary = i
  }

  const minBoundary = Math.max(0, messages.length - RETENTION.MIN_KEEP_MESSAGES)
  boundary = Math.min(boundary, minBoundary)

  if (boundary <= 0 && messages.length > RETENTION.MIN_KEEP_MESSAGES + 1) {
    boundary = Math.max(0, messages.length - RETENTION.MIN_KEEP_MESSAGES)
  }

  return alignToMessageGroup(messages, boundary)
}

function alignToMessageGroup(messages: ChatMessage[], boundary: number): number {
  let start = 0
  for (const group of groupMessagesByApiRound(messages)) {
    const end = start + group.length
    if (boundary > start && boundary < end) return start
    start = end
  }
  return boundary
}

// ── Dehydration ──

function isHighDensityContent(content: string, toolName?: string): boolean {
  // Data URL detection
  if (/^data:(image|application|video|audio)\//.test(content)) return true

  // Base64 with Content-Type header
  if (/Content-Type:\s*\w+\/[\w+-]+[\s\S]*[A-Za-z0-9+/=]{200,}/.test(content)) return true

  // File extension heuristics
  if (toolName) {
    const extMatch = toolName.match(/\.(png|jpe?g|gif|webp|svg|mp4|pdf|zip|tar|gz|bin|wasm)$/i)
    if (extMatch && content.length > 1000) return true
  }

  // Very long content with < 5% whitespace (binary-as-text heuristic)
  if (content.length > 10000) {
    const whitespaceRatio = (content.match(/[\s]/g)?.length ?? 0) / content.length
    if (whitespaceRatio < 0.05) return true
  }

  return false
}

function countFullRounds(messages: ChatMessage[]): number {
  let rounds = 0
  let i = messages.length - 1
  while (i >= 0) {
    const msg = messages[i]
    if (msg?.role === 'user' && !msg.isMeta) {
      rounds += 1
      if (rounds >= DEHYDRATION.KEEP_RECENT_FULL_ROUNDS) break
    }
    i -= 1
  }
  return i
}

function dehydrateMessages(messages: ChatMessage[]): {
  messages: ChatMessage[]
  stats: DehydrationStats
} {
  const stats: DehydrationStats = {
    mediaPlaceholdersCreated: 0,
    toolResultsCleared: 0,
    toolResultsKept: 0,
    totalMessagesProcessed: messages.length,
  }

  if (messages.length === 0) return { messages, stats }

  const keepFromIndex = countFullRounds(messages)
  if (keepFromIndex <= 0) return { messages, stats }

  const result: ChatMessage[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!

    if (i < keepFromIndex && msg.role === 'tool_result') {
      if (msg.content === CLEAR_MARKER) {
        result.push(msg)
        continue
      }

      if (isHighDensityContent(msg.content, msg.toolName)) {
        stats.mediaPlaceholdersCreated += 1
        result.push({
          role: 'media_placeholder',
          content: '[Media content: preserved in session transcript only]',
          originalType: 'tool_result',
          placeholderFor: msg.toolName,
        } as ChatMessage)
        continue
      }

      if (msg.content.length > 0) {
        stats.toolResultsCleared += 1
        result.push({
          ...msg,
          content: CLEAR_MARKER,
          cleared: true,
        })
      } else {
        result.push(msg)
      }
    } else if (msg.role === 'tool_result') {
      stats.toolResultsKept += 1
      result.push(msg)
    } else {
      result.push(msg)
    }
  }

  return { messages: result, stats }
}

// ── Summary ──

function messagesToCompactText(messages: ChatMessage[]): string {
  const parts: string[] = []
  for (const msg of messages) {
    // Strip temp injections: L3 meta messages and known injection prefixes
    if (msg.role === 'user' && (msg as { isMeta?: boolean }).isMeta) continue
    if (msg.role === 'state_reinjection') continue  // re-created after compaction, not raw input
    if (msg.role === 'context_summary') {
      parts.push(`[Previous Summary]: ${msg.content}`)
      continue
    }

    switch (msg.role) {
      case 'user':
        parts.push(`[User]: ${msg.content}`)
        break
      case 'assistant':
      case 'assistant_progress':
        parts.push(`[Assistant]: ${msg.content}`)
        break
      case 'assistant_thinking':
        parts.push('[Assistant Thinking]: preserved')
        break
      case 'assistant_tool_call':
        parts.push(`[Tool Call: ${msg.toolName} ${msg.toolUseId}]: ${JSON.stringify(msg.input)}`)
        break
      case 'tool_result': {
        const label = (msg as { cleared?: boolean }).cleared ? ' [cleared]' : ''
        const preview = msg.content.length > 300 ? msg.content.slice(0, 300) + '...' : msg.content
        parts.push(`[Tool Result: ${msg.toolName} ${msg.toolUseId}${msg.isError ? ' ERROR' : ''}${label}]: ${preview}`)
        break
      }
      case 'media_placeholder':
      case 'dehydrated_placeholder':
        parts.push(`[Placeholder: ${msg.placeholderFor}]`)
        break
      default:
        break
    }
  }
  return parts.join('\n\n')
}

function buildCompactSummaryPrompt(l4Text: string): string {
  return `You are compressing conversation history for an AI coding session.
Produce the final summary in <summary> tags.

Target output:
- User's goal and intent
- Completed work and key decisions
- Critical files, commands, errors, and their resolutions
- Unfinished plans and next steps
- Must-preserve environment state (active tools, agent nodes, working directory context)

Rules:
- Only summarize the provided L4 conversation history
- Do not invent facts or outcomes
- Keep file paths, function names, error messages verbatim
- Be concise but prefer specificity over vague compression

Conversation to summarize:

${l4Text}`
}

function parseSummaryFromResponse(response: string): string | null {
  const summaryMatch = response.match(/<summary>([\s\S]*?)<\/summary>/)
  if (summaryMatch?.[1]) return summaryMatch[1].trim()

  const trimmed = response.trim()
  if (trimmed.length > 0) return trimmed
  return null
}

// ── State Reinjection ──

function buildStateReinjectionPayload(messages: ChatMessage[]): StateReinjectionPayload {
  const recentMessages = messages.slice(-20)

  // ── activeFiles: up to 5 unique file paths from recent tool calls ──
  const activeFiles: string[] = []
  for (const msg of recentMessages) {
    if (msg.role === 'assistant_tool_call') {
      const input = msg.input as Record<string, unknown> | undefined
      if (input?.path && typeof input.path === 'string') {
        const toolName = msg.toolName
        if (
          toolName === 'edit_file' ||
          toolName === 'write_file' ||
          toolName === 'patch_file' ||
          toolName === 'read_file'
        ) {
          if (!activeFiles.includes(input.path)) {
            activeFiles.push(input.path)
          }
        }
      }
    }
  }

  // ── nextStep: last user message ──
  let nextStep: string | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role === 'user' && !(msg as { isMeta?: boolean }).isMeta) {
      nextStep = msg.content.length > 200 ? msg.content.slice(0, 200) + '...' : msg.content
      break
    }
  }

  // ── currentPlan: priority order ──
  // 1. Previous state_reinjection.currentPlan
  // 2. Recent assistant/progress blocks starting with Plan:/Next:/TODO:
  let currentPlan: string | undefined
  for (let i = recentMessages.length - 1; i >= 0; i--) {
    const msg = recentMessages[i]
    if (msg?.role === 'state_reinjection' && (msg as { currentPlan?: string }).currentPlan) {
      currentPlan = (msg as { currentPlan?: string }).currentPlan
      break
    }
  }
  if (!currentPlan) {
    const planLines: string[] = []
    for (const msg of recentMessages) {
      if (msg.role === 'assistant' || msg.role === 'assistant_progress') {
        const content: string = 'content' in msg ? (msg as { content: string }).content : ''
        const matches = content.match(/^(?:[-*]\s+)?(Plan|Next|TODO):\s*(.+)$/gim)
        if (matches) {
          for (const m of matches) {
            const cleaned = m.replace(/^[-*]\s+/, '').trim()
            if (!planLines.includes(cleaned)) planLines.push(cleaned)
          }
        }
      }
    }
    if (planLines.length > 0) currentPlan = planLines.join('\n')
  }

  // ── agentState: concatenated recent assistant_progress ──
  let agentState: string | undefined
  // Also check previous state_reinjection for cached agentState
  if (!agentState) {
    for (let i = recentMessages.length - 1; i >= 0; i--) {
      const msg = recentMessages[i]
      if (msg?.role === 'state_reinjection' && (msg as { agentState?: string }).agentState) {
        agentState = (msg as { agentState?: string }).agentState
        break
      }
    }
  }
  const progressSnippets: string[] = []
  for (const msg of recentMessages) {
    if (msg.role === 'assistant_progress') {
      const content = msg.content.slice(0, 200)
      if (content.trim()) progressSnippets.push(content.trim())
    }
  }
  if (progressSnippets.length > 0) {
    agentState = progressSnippets.join('\n')
    if (agentState.length > 500) agentState = agentState.slice(0, 500) + '...'
  }

  // ── activeFileSnippets: recent tool_result content from file ops ──
  let activeFileSnippets: string | undefined
  const snippetParts: string[] = []
  const seenFiles = new Set<string>()
  const fileEditToolNames = new Set(['read_file', 'edit_file', 'patch_file', 'write_file'])
  for (let i = recentMessages.length - 1; i >= 0; i--) {
    const msg = recentMessages[i]
    if (msg?.role === 'tool_result' && fileEditToolNames.has(msg.toolName)) {
      // Extract the real file path from the corresponding tool call
      let filePath: string | null = null
      // Look backwards from this tool_result to find its matching assistant_tool_call
      for (let j = i - 1; j >= 0; j--) {
        const prev = recentMessages[j]
        if (prev?.role === 'assistant_tool_call' && prev.toolUseId === msg.toolUseId) {
          const input = prev.input as Record<string, unknown> | undefined
          if (input?.file_path && typeof input.file_path === 'string') {
            filePath = input.file_path
          } else if (input?.path && typeof input.path === 'string') {
            filePath = input.path
          }
          break
        }
      }
      if (filePath && !seenFiles.has(filePath)) {
        seenFiles.add(filePath)
        const preview = msg.content.slice(0, 300)
        snippetParts.push(`### ${filePath}\n${preview}`)
        if (snippetParts.length >= 3) break
      }
    }
  }
  if (snippetParts.length > 0) {
    activeFileSnippets = snippetParts.join('\n\n')
  }

  // ── toolState: baseline from previous reinjection, then overlay recent activity ──
  let toolState: string | undefined
  for (let i = recentMessages.length - 1; i >= 0; i--) {
    const msg = recentMessages[i]
    if (msg?.role === 'state_reinjection' && (msg as { toolState?: string }).toolState) {
      toolState = (msg as { toolState?: string }).toolState
      break
    }
  }
  const seenToolNames = new Set<string>()
  const newToolEntries: string[] = []
  for (let i = recentMessages.length - 1; i >= 0; i--) {
    const msg = recentMessages[i]
    if (msg?.role === 'assistant_tool_call' && !seenToolNames.has(msg.toolName)) {
      seenToolNames.add(msg.toolName)
      newToolEntries.unshift(msg.toolName)
    }
    if (msg?.role === 'tool_result' && msg.isError) {
      const errPreview = msg.content.slice(0, 100)
      newToolEntries.push(`[ERROR ${msg.toolName}]: ${errPreview}`)
    }
  }
  // ── in-flight: tool calls without matching tool_result ──
  const pairedIds = new Set<string>()
  const inFlightEntries: string[] = []
  for (let i = recentMessages.length - 1; i >= 0; i--) {
    const msg = recentMessages[i]
    if (msg?.role === 'tool_result') {
      pairedIds.add(msg.toolUseId)
    }
  }
  for (let i = recentMessages.length - 1; i >= 0; i--) {
    const msg = recentMessages[i]
    if (msg?.role === 'assistant_tool_call' && !pairedIds.has(msg.toolUseId) && !seenToolNames.has(msg.toolUseId)) {
      seenToolNames.add(msg.toolUseId)
      inFlightEntries.push(`[IN-FLIGHT ${msg.toolName}]`)
    }
  }

  // Build final toolState: baselines | new activity | errors | in-flight
  const allNewEntries = [...newToolEntries, ...inFlightEntries]
  if (allNewEntries.length > 0) {
    const unique = [...new Set(allNewEntries)]
    const newSummary = unique.join('; ')
    if (toolState) {
      toolState = toolState + ' | ' + newSummary
    } else {
      toolState = newSummary
    }
    if (toolState.length > 500) toolState = toolState.slice(0, 500) + '...'
  }

  return {
    currentPlan,
    activeFiles: activeFiles.slice(0, 3),
    activeFileSnippets,
    toolState,
    agentState,
    nextStep,
  }
}

function buildStateReinjectionMessage(
  payload: StateReinjectionPayload,
): Extract<ChatMessage, { role: 'state_reinjection' }> {
  const parts: string[] = [
    '[State Reinjection — restored after context compaction]',
  ]

  // Non-degradable template: all non-empty fields rendered in fixed order
  if (payload.currentPlan) {
    parts.push(`\nCurrent plan: ${payload.currentPlan}`)
  }
  if (payload.nextStep) {
    parts.push(`\nNext step: ${payload.nextStep}`)
  }
  if (payload.agentState) {
    parts.push(`\nAgent state: ${payload.agentState}`)
  }
  if (payload.activeFiles && payload.activeFiles.length > 0) {
    parts.push(`\nActive files: ${payload.activeFiles.join(', ')}`)
  }
  if (payload.activeFileSnippets) {
    parts.push(`\nFile snippets:\n${payload.activeFileSnippets}`)
  }
  if (payload.toolState) {
    parts.push(`\nTool state: ${payload.toolState}`)
  }

  // Minimum fallback: ensure content is meaningful even when all fields empty
  if (parts.length === 1 && !payload.nextStep) {
    parts.push('\nNext step: Continue with the pending task.')
  }

  return {
    role: 'state_reinjection',
    content: parts.join('\n'),
    currentPlan: payload.currentPlan,
    activeFiles: payload.activeFiles,
    toolState: payload.toolState,
    agentState: payload.agentState,
  }
}

// ── PTL Recovery with Onion Peeling ──

function onionPeelL4(
  messages: ChatMessage[],
  ratio: number,
): ChatMessage[] {
  if (messages.length === 0) return messages

  const groups = groupMessagesByApiRound(messages)
  if (groups.length <= 1) return messages

  const removeCount = Math.max(1, Math.ceil(groups.length * ratio))
  const removeGroups = groups.slice(0, removeCount)
  const keepGroups = groups.slice(removeCount)

  const keepStart = removeGroups.reduce((sum, g) => sum + g.length, 0)
  return messages.slice(keepStart)
}

async function trySummarize(
  adapter: ModelAdapter,
  l4ToCompress: ChatMessage[],
  ptlAttempts: number,
): Promise<{ summary: string; ptlAttempts: number }> {
  let messagesToSummarize = l4ToCompress
  let attempts = 0

  while (attempts <= PTL_RECOVERY.MAX_RETRIES) {
    const text = messagesToCompactText(messagesToSummarize)
    const prompt = buildCompactSummaryPrompt(text)

    const requestMessages: ChatMessage[] = [
      { role: 'system', content: 'You are a precise assistant that summarizes coding session history.' },
      { role: 'user', content: prompt },
    ]

    try {
      const response = await adapter.next(requestMessages)
      if (response.type === 'assistant' && response.content.trim()) {
        const summary = parseSummaryFromResponse(response.content)
        if (summary) {
          return { summary, ptlAttempts: ptlAttempts + attempts }
        }
      }
      // Empty or unparseable response counts as failure
      attempts += 1
      if (attempts > PTL_RECOVERY.MAX_RETRIES) break
      messagesToSummarize = onionPeelL4(messagesToSummarize, PTL_RECOVERY.ONION_PEELING_RATIO)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const isPtlError =
        message.includes('Prompt too long') ||
        message.includes('prompt_too_long') ||
        message.includes('context_length_exceeded') ||
        message.includes('400') // Bad request often means PTL

      if (isPtlError) {
        attempts += 1
        if (attempts > PTL_RECOVERY.MAX_RETRIES) break
        messagesToSummarize = onionPeelL4(messagesToSummarize, PTL_RECOVERY.ONION_PEELING_RATIO)
      } else {
        throw error
      }
    }
  }

  throw new Error(
    'Context exhausted: unable to compress after maximum PTL retries. ' +
    'Consider using /clear to start a fresh session.',
  )
}

// ── Main Pipeline ──

export async function runAutoCompactPipeline(
  sessionMessages: ChatMessage[],
  model: string,
  adapter: ModelAdapter,
  trigger: 'auto' | 'manual' = 'auto',
  circuitBreaker?: CircuitBreakerStore,
): Promise<AutoCompactPipelineResult | null> {
  if (sessionMessages.length <= 2) return null

  // Only compress L4 (filter out L3 meta messages if any)
  const l4Messages = extractL4Messages(sessionMessages)

  if (l4Messages.length <= RETENTION.MIN_KEEP_MESSAGES) return null

  const tokensBefore = tokenCountWithEstimation(sessionMessages).totalTokens

  // Find compressible range
  const boundary = findCompressBoundary(l4Messages)
  if (boundary <= 0) return null

  const messagesToCompress = l4Messages.slice(0, boundary)
  const messagesToKeep = l4Messages.slice(boundary)

  if (messagesToCompress.length === 0) return null

  // Dehydrate
  const { messages: dehydrated, stats: dehydrationStats } =
    dehydrateMessages(messagesToCompress)

  // Build summary
  let summary: string
  let ptlAttempts: number
  try {
    const result = await trySummarize(adapter, dehydrated, 0)
    summary = result.summary
    ptlAttempts = result.ptlAttempts
    circuitBreaker?.recordSuccess()
  } catch (error) {
    circuitBreaker?.recordFailure()
    throw error
  }

  // State reinjection (from recent L4 context)
  const reinjectionPayload = buildStateReinjectionPayload(messagesToKeep)
  const reinjectionMessage = buildStateReinjectionMessage(reinjectionPayload)

  // Build summary message
  const summaryMessage: Extract<ChatMessage, { role: 'context_summary' }> = {
    role: 'context_summary',
    content: summary,
    compressedCount: messagesToCompress.length,
    timestamp: Date.now(),
  }

  // Mark kept messages' provider usage as stale
  const staleMessages = messagesToKeep.map(msg =>
    markProviderUsageStale(
      msg,
      'conversation was compacted after this provider usage was recorded',
    ),
  )

  // Rebuild session messages: summary + reinjection + recent L4 tail
  const newSessionMessages: ChatMessage[] = [
    summaryMessage,
    reinjectionMessage,
    ...staleMessages,
  ]

  const tokensAfter = tokenCountWithEstimation(newSessionMessages).totalTokens

  return {
    messages: newSessionMessages,
    summary: summaryMessage,
    stateReinjection: reinjectionMessage,
    tokensBefore,
    tokensAfter,
    removedCount: messagesToCompress.length,
    trigger,
    dehydrationStats,
    ptlRecoveryAttempts: ptlAttempts,
    circuitBreakerState: circuitBreaker?.getState() ?? { consecutiveFailures: 0, maxFailures: CIRCUIT_BREAKER.MAX_FAILURES, opened: false },
    breakerJustOpened: circuitBreaker?.breakerJustOpened ?? false,
  }
}
