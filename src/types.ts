export type ProviderUsage = {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  source: string
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
}

export type ProviderUsageMetadata = {
  providerUsage?: ProviderUsage
  usageStale?: boolean
  usageStaleReason?: string
}

export type ProviderThinkingBlock = {
  type: 'thinking' | 'redacted_thinking'
  [key: string]: unknown
}

export type MessageIdentity = {
  id?: string
}

export type ChatMessage =
  | ({ role: 'system'; content: string } & MessageIdentity)
  | ({ role: 'user'; content: string; isMeta?: boolean; metaKind?: 'ephemeral_knowledge' } & MessageIdentity)
  | ({ role: 'assistant_thinking'; blocks: ProviderThinkingBlock[] } & MessageIdentity)
  | ({ role: 'assistant'; content: string } & ProviderUsageMetadata & MessageIdentity)
  | ({ role: 'assistant_progress'; content: string } & ProviderUsageMetadata & MessageIdentity)
  | ({
      role: 'assistant_tool_call'
      toolUseId: string
      toolName: string
      input: unknown
    } & ProviderUsageMetadata & MessageIdentity)
  | ({
      role: 'tool_result'
      toolUseId: string
      toolName: string
      content: string
      isError: boolean
      cleared?: boolean
    } & MessageIdentity)
  | ({
      role: 'context_summary'
      content: string
      compressedCount: number
      timestamp: number
    } & MessageIdentity)
  | ({
      role: 'state_reinjection'
      content: string
      currentPlan?: string
      activeFiles?: string[]
      toolState?: string
      agentState?: string
    } & MessageIdentity)
  | ({
      role: 'dehydrated_placeholder'
      content: string
      originalType: string
      placeholderFor: string
    } & MessageIdentity)
  | ({
      role: 'media_placeholder'
      content: string
      originalType: string
      placeholderFor: string
    } & MessageIdentity)

export type ToolCall = {
  id: string
  toolName: string
  input: unknown
}

export type StepDiagnostics = {
  stopReason?: string
  blockTypes?: string[]
  ignoredBlockTypes?: string[]
}

export type AgentStep =
  | {
      type: 'assistant'
      content: string
      kind?: 'final' | 'progress'
      thinkingBlocks?: ProviderThinkingBlock[]
      diagnostics?: StepDiagnostics
      usage?: ProviderUsage
    }
  | {
      type: 'tool_calls'
      calls: ToolCall[]
      content?: string
      contentKind?: 'progress'
      thinkingBlocks?: ProviderThinkingBlock[]
      diagnostics?: StepDiagnostics
      usage?: ProviderUsage
    }

export interface ModelAdapter {
  next(messages: ChatMessage[]): Promise<AgentStep>
}

export type ContextSection = {
  name: string
  layer: 1 | 2 | 3 | 4
  tokensEstimate: number
  contentSummary: string
}

export type CompiledContextRuntime = {
  system: string
  l1StaticLedger: string
  l2DynamicEnvironment: string
  messages: ChatMessage[]
  sections: ContextSection[]
  compactionScope: 'L4-only'
}

// ── Unified Budget & Trigger Types ──

export type ContextBudget = {
  contextWindow: number
  reservedTokens: number
  effectiveWindow: number
  bufferTokens: number
  autoCompactTrigger: number
}

export type ContextPressureLevel = 'normal' | 'elevated' | 'critical' | 'exhausted'

export type ContextBudgetResult = {
  budget: ContextBudget
  currentTokens: number
  providerUsageTokens: number
  estimatedTokens: number
  source: 'provider_usage' | 'provider_usage_plus_estimate' | 'estimate_only'
  utilization: number
  pressureLevel: ContextPressureLevel
  shouldAutoCompact: boolean
  sections?: ContextSection[]
}

// ── Circuit Breaker ──

export type CircuitBreakerState = {
  consecutiveFailures: number
  maxFailures: number
  opened: boolean
  openedAt?: number
}

// ── PTL Recovery ──

export type PtlRecoveryState = {
  attempt: number
  maxRetries: number
  onionPeelingRatio: number
  peeledMessageCount: number
}

// ── Dehydration ──

export type DehydrationStats = {
  mediaPlaceholdersCreated: number
  toolResultsCleared: number
  toolResultsKept: number
  totalMessagesProcessed: number
}

// ── State Reinjection ──

export type StateReinjectionPayload = {
  currentPlan?: string
  nextStep?: string
  activeFiles?: string[]
  activeFileSnippets?: string
  toolState?: string
  agentState?: string
}

// ── Auto-Compact Pipeline ──

export type AutoCompactDecision = {
  shouldCompact: boolean
  reason: string
  pressureLevel: ContextPressureLevel
  currentTokens: number
  effectiveWindow: number
}

export type AutoCompactPipelineResult = {
  messages: ChatMessage[]
  summary: Extract<ChatMessage, { role: 'context_summary' }>
  stateReinjection: Extract<ChatMessage, { role: 'state_reinjection' }>
  tokensBefore: number
  tokensAfter: number
  removedCount: number
  trigger: 'auto' | 'manual'
  dehydrationStats: DehydrationStats
  ptlRecoveryAttempts: number
  circuitBreakerState: CircuitBreakerState
  breakerJustOpened: boolean
}

