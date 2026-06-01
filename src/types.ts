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

// ── DAG Session Persistence Types ──

export type MessageEntryRole =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'progress'
  | 'tool_call'
  | 'tool_result'
  | 'system'

export type MessageEntry = {
  entryKind: 'message'
  uuid: string
  sessionId: string
  cwd: string
  timestamp: string
  parentUuid: string | null
  logicalParentUuid?: string | null
  turnId: string
  role: MessageEntryRole
  message: ChatMessage
  isCompactBoundary?: boolean
}

export type MetaType =
  | 'title'
  | 'tag'
  | 'env_state'
  | 'summary'
  | 'session_state'

export type MetadataEntry = {
  entryKind: 'meta'
  uuid: string
  sessionId: string
  cwd: string
  timestamp: string
  parentUuid: string | null
  metaType: MetaType
  payload: Record<string, unknown>
}

export type SessionEntry = MessageEntry | MetadataEntry

export type DagSessionState = {
  activeTipUuid: string | null
  activeTurnId: string
  currentSessionId: string
  compactLogicalParentUuid: string | null
  latestMetadata: {
    title?: string
    tags?: string[]
    envState?: Record<string, unknown>
    summary?: string
    sessionState?: {
      latestTip?: string
      lastActiveTurn?: string
      breaker?: CircuitBreakerState
      forkSourceSessionId?: string
      forkSourceTipUuid?: string
      rootLogicalParentUuid?: string
    }
  }
}

export type DagResumeResult = {
  messages: ChatMessage[]
  tipUuid: string
  latestMetadata: DagSessionState['latestMetadata']
  circuitBreakerState?: CircuitBreakerState
  resumeStats?: {
    totalNodes: number
    trunkLength: number
    stitchedSiblings: number
    midTurnContinuation: boolean
    wasTruncated?: boolean
    healedHops?: number
    foundBoundary: boolean
    usedFallback: boolean
  }
}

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
  next(messages: ChatMessage[], signal?: AbortSignal): Promise<AgentStep>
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
  turnId: string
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

export type SessionMeta = {
  id: string
  title: string | undefined
  tags: string[]
  summary: string | undefined
  messageCount: number
  updatedAt: number
  legacy: boolean
  forkSourceSessionId?: string
  forkSourceTipUuid?: string
  rootLogicalParentUuid?: string
}

// ── Turn Persistence Plan Types ──

/** 工具结果引用：通过 toolUseId 找到对应 tool_call 的落盘 uuid */
export type ToolResultParentRef = { toolUseId: string }

/** turn plan 中每条消息的父节点引用语义 */
export type TurnParentRef =
  | 'activeTip'       // 挂到当前 activeTipUuid（用户消息）
  | 'lastUserMessage' // 挂到本轮用户消息（assistant 锚点）
  | 'anchor'          // 挂到本轮 assistant 锚点（tool_call、progress、thinking）
  | ToolResultParentRef  // 挂到对应 tool_call 的 uuid

export type TurnEntryPlan = {
  kind: 'user' | 'assistant' | 'thinking' | 'progress' | 'tool_call' | 'tool_result'
  message: ChatMessage
  parentRef: TurnParentRef
  isAnchor?: boolean  // true 表示本条 assistant 是本轮锚点
}

export type SummaryMetaPayload = {
  text: string
  trigger: 'auto' | 'manual'
  preTokens: number
  postTokens: number
  removedCount: number
}

export type EnvStatePayload = {
  cwd: string
  model?: string
  permissionMode?: string
}

export type SessionStatePayload = {
  latestTip?: string
  lastActiveTurn?: string
  breaker?: CircuitBreakerState
  forkSourceSessionId?: string
  forkSourceTipUuid?: string
  rootLogicalParentUuid?: string
}

/** Fork session 文件头部的 root metadata */
export type ForkRootMeta = {
  forkSourceSessionId: string
  forkSourceTipUuid: string
  rootLogicalParentUuid: string | null
  forkTimestamp: string
}

/** Structured return from forkSession() */
export type ForkResult = {
  sessionId: string
  forkSourceSessionId: string
  forkSourceTipUuid: string
  rootLogicalParentUuid: string | null
}

