import type { ToolRegistry } from './tool.js'
import type {
  ChatMessage,
  ModelAdapter,
  ProviderThinkingBlock,
  ProviderUsage,
  TurnEntryPlan,
} from './types.js'
import type { PermissionManager } from './permissions.js'
import { compileContextRuntime, toContextBudgetInput, type CompilerDeps } from './context-compiler.js'
import type { CompiledContextRuntime } from './types.js'
import {
  runAutoCompactPipeline,
  shouldAutoCompact,
  CircuitBreakerStore,
} from './compact/auto-compact-pipeline.js'
import type { AutoCompactPipelineResult } from './compact/auto-compact-pipeline.js'
import { appendBreakerEvent, generateTurnId } from './session.js'
import { computeContextStatsFromRuntime } from './utils/token-estimator.js'
import {
  applyToolResultBudget,
  createContentReplacementState,
  replaceLargeToolResult,
  type ContentReplacementState,
  type PendingToolResult,
} from './utils/tool-result-storage.js'

function isEmptyAssistantResponse(content: string): boolean {
  return content.trim().length === 0
}

function withProviderUsage<T extends ChatMessage>(
  message: T,
  usage: ProviderUsage | undefined,
): T {
  if (!usage) return message
  if (
    message.role === 'assistant' ||
    message.role === 'assistant_progress' ||
    message.role === 'assistant_tool_call'
  ) {
    return { ...message, providerUsage: usage } as T
  }
  return message
}

function shouldTreatAssistantAsProgress(args: {
  kind?: 'final' | 'progress'
  content: string
  sawToolResultThisTurn: boolean
}): boolean {
  if (args.kind === 'progress') return true
  if (args.kind === 'final') return false
  if (!args.sawToolResultThisTurn) return false
  return false
}

function formatDiagnostics(args: {
  stopReason?: string
  blockTypes?: string[]
  ignoredBlockTypes?: string[]
}): string {
  const parts: string[] = []

  if (args.stopReason) {
    parts.push(`stop_reason=${args.stopReason}`)
  }

  if ((args.blockTypes?.length ?? 0) > 0) {
    parts.push(`blocks=${args.blockTypes!.join(',')}`)
  }

  if ((args.ignoredBlockTypes?.length ?? 0) > 0) {
    parts.push(`ignored=${args.ignoredBlockTypes!.join(',')}`)
  }

  return parts.length > 0 ? ` 诊断信息: ${parts.join('; ')}。` : ''
}

function isRecoverableThinkingStop(args: {
  isEmpty: boolean
  stopReason?: string
  blockTypes?: string[]
  ignoredBlockTypes?: string[]
}): boolean {
  if (!args.isEmpty) return false
  if (args.stopReason !== 'pause_turn' && args.stopReason !== 'max_tokens') return false
  return (
    (args.blockTypes ?? []).includes('thinking') ||
    (args.ignoredBlockTypes ?? []).includes('thinking')
  )
}

export type { AutoCompactPipelineResult }

export async function runAgentTurn(args: {
  model: ModelAdapter
  tools: ToolRegistry
  sessionMessages: ChatMessage[]
  compilerDeps: CompilerDeps
  cwd: string
  sessionId?: string
  permissions?: PermissionManager
  maxSteps?: number
  modelName?: string
  circuitBreaker?: CircuitBreakerStore
  onToolStart?: (toolName: string, input: unknown) => void
  onToolResult?: (toolName: string, output: string, isError: boolean) => void
  onAssistantMessage?: (content: string) => void
  onProgressMessage?: (content: string) => void
  onCompacted?: (result: AutoCompactPipelineResult) => void | Promise<void>
  onContextStats?: (stats: import('./utils/token-estimator.js').ContextStats) => void
  onCompiledRuntime?: (runtime: import('./types.js').CompiledContextRuntime) => void | Promise<void>
  contentReplacementState?: ContentReplacementState
  abortSignal?: AbortSignal
  onTurnPlanEntry?: (entry: TurnEntryPlan, context: { turnId: string }) => void | Promise<void>
}): Promise<{
    sessionMessages: ChatMessage[]
    runtime: CompiledContextRuntime
    turnId: string
    turnPlan: TurnEntryPlan[]
  }> {
  const maxSteps = args.maxSteps
  const modelName = args.modelName ?? ''
  let sessionMessages = args.sessionMessages
  let emptyResponseRetryCount = 0
  let recoverableThinkingRetryCount = 0
  let toolErrorCount = 0
  let sawToolResultThisTurn = false
  let compactedThisTurn = false
  const turnPlan: TurnEntryPlan[] = []
  let anchorSet = false
  const contentReplacementState =
    args.contentReplacementState ?? createContentReplacementState()
  const turnId = generateTurnId()

  if (args.onTurnPlanEntry) {
    const onEntry = args.onTurnPlanEntry
    const _push = turnPlan.push.bind(turnPlan)
    turnPlan.push = function (...items: TurnEntryPlan[]): number {
      const result = _push(...items)
      for (const item of items) {
        void onEntry(item, { turnId })
      }
      return result
    }
  }

  const pushContinuationPrompt = (content: string) => {
    const msg: ChatMessage = { role: 'user', content }
    sessionMessages = [...sessionMessages, msg]
    turnPlan.push({ kind: 'user', message: msg, parentRef: 'anchor' })
  }

  const appendThinkingBlocks = (blocks: ProviderThinkingBlock[] | undefined) => {
    if (!blocks || blocks.length === 0) return
    const msg: ChatMessage = { role: 'assistant_thinking', blocks }
    sessionMessages = [...sessionMessages, msg]
    turnPlan.push({ kind: 'thinking', message: msg, parentRef: 'anchor' })
  }

  const buildCapabilityState = () => ({
    residentToolCount: args.tools.compileVisibleTools({
      activatedCapabilities: new Set(),
    }).residentTools.length,
    deferredCapabilityCount: args.tools.getCapabilities().filter(
      c => c.deferPolicy === 'deferred',
    ).length,
    activatedCapabilityIds: args.tools.getCapabilities()
      .filter(c => args.tools.isActivated(c.id))
      .map(c => c.id),
    activatedSkillPrompts: args.tools.getActivatedSkillPrompts(),
    deferredByKind: args.tools.getCapabilities()
      .filter(c => c.deferPolicy === 'deferred')
      .reduce((acc, c) => {
        acc[c.kind] = (acc[c.kind] ?? 0) + 1
        return acc
      }, {} as Record<string, number>),
  })

  const compileCurrent = (): CompiledContextRuntime => {
    const compiled = compileContextRuntime(sessionMessages, {
      ...args.compilerDeps,
      capabilityState: buildCapabilityState(),
    })
    return { ...compiled, turnId }
  }

  for (let step = 0; maxSteps == null || step < maxSteps; step++) {
    if (args.abortSignal?.aborted) {
      const interruptedMsg: ChatMessage = {
        role: 'assistant',
        content: 'Turn interrupted due to abort signal.',
      }
      return {
        sessionMessages: [...sessionMessages, interruptedMsg],
        runtime: compileCurrent(),
        turnId,
        turnPlan,
      }
    }

    let runtime = compileCurrent()
    await args.onCompiledRuntime?.(runtime)
    if (process.env.MINI_CODE_DUMP_PROMPTS && step === 0) {
      import('./utils/prompt-dump.js').then(({ dumpCompiledRuntime }) =>
        dumpCompiledRuntime(args.modelName ?? 'unknown', runtime).catch(() => {}),
      )
    }
    // Inject compiled system info as a structured system message.
    // The Anthropic adapter parses this to build system blocks with cache breakpoints.
    let modelMessages: ChatMessage[] = [
      {
        role: 'system',
        content: JSON.stringify({
          l1: runtime.l1StaticLedger,
          l2: runtime.l2DynamicEnvironment,
        }),
      } as ChatMessage,
      ...runtime.messages,
    ]
    let latestStats: import('./utils/token-estimator.js').ContextStats | null = null

    if (modelName) {
      latestStats = computeContextStatsFromRuntime(runtime, modelName, sessionMessages)

      // Auto-compact trigger is based on total L1+L2+L3+L4 budget pressure,
      // but the pipeline only compresses L4 (sessionMessages).
      if (!compactedThisTurn) {
        const budgetInput = toContextBudgetInput(runtime, sessionMessages)
        const decision = shouldAutoCompact(budgetInput, modelName)
        if (decision.shouldCompact) {
          const cb = args.circuitBreaker ?? new CircuitBreakerStore()
          if (!cb.isOpen) {
            try {
              const pipelineResult = await runAutoCompactPipeline(
                sessionMessages,
                modelName,
                args.model,
                'auto',
                cb,
              )
              if (pipelineResult) {
                sessionMessages = pipelineResult.messages
                compactedThisTurn = true
                await args.onCompacted?.(pipelineResult)
                runtime = compileCurrent()
                modelMessages = [
                  {
                    role: 'system',
                    content: JSON.stringify({
                      l1: runtime.l1StaticLedger,
                      l2: runtime.l2DynamicEnvironment,
                    }),
                  } as ChatMessage,
                  ...runtime.messages,
                ]
                latestStats = computeContextStatsFromRuntime(runtime, modelName, sessionMessages)
                args.onContextStats?.(latestStats)
              }
            } catch {
              if (cb.isOpen) {
                if (cb.breakerJustOpened && args.sessionId) {
                  appendBreakerEvent(args.cwd, args.sessionId, 'compact_circuit_breaker_opened')
                    .then(() => cb.acknowledgeEdge())
                    .catch(() => {})
                }
                args.onProgressMessage?.(
                  'Context compaction circuit breaker opened after repeated failures. ' +
                  'Use /compact to retry manually, or /clear to start fresh.',
                )
              }
            }
          }
        }
      }

      // Manual compaction can still work even when circuit breaker is open
      // (triggered via /compact command which calls runAutoCompactPipeline directly)
    }

    if (args.abortSignal?.aborted) {
      const interruptedMsg: ChatMessage = {
        role: 'assistant',
        content: 'Turn interrupted due to abort signal.',
      }
      return {
        sessionMessages: [...sessionMessages, interruptedMsg],
        runtime: compileCurrent(),
        turnId,
        turnPlan,
      }
    }

    const next = await args.model.next(modelMessages, args.abortSignal)

    if (next.type === 'assistant') {
      const isEmpty = isEmptyAssistantResponse(next.content)
      if (
        !isEmpty &&
        shouldTreatAssistantAsProgress({
          kind: next.kind,
          content: next.content,
          sawToolResultThisTurn,
        })
      ) {
        args.onProgressMessage?.(next.content)
        appendThinkingBlocks(next.thinkingBlocks)
        sessionMessages = [
          ...sessionMessages,
          { role: 'assistant_progress', content: next.content },
        ]
        pushContinuationPrompt(
          sawToolResultThisTurn && next.kind !== 'progress'
            ? 'Continue from your progress update. You have already used tools in this turn, so treat plain status text as progress, not a final answer. Respond with the next concrete tool call, code change, or an explicit <final> answer only if the task is truly complete.'
            : 'Continue immediately from your <progress> update with concrete tool calls, code changes, or an explicit <final> answer only if the task is complete.',
        )
        continue
      }

      if (
        isRecoverableThinkingStop({
          isEmpty,
          stopReason: next.diagnostics?.stopReason,
          blockTypes: next.diagnostics?.blockTypes,
          ignoredBlockTypes: next.diagnostics?.ignoredBlockTypes,
        }) &&
        recoverableThinkingRetryCount < 3
      ) {
        recoverableThinkingRetryCount += 1
        const stopReason = next.diagnostics?.stopReason
        const progressContent =
          stopReason === 'max_tokens'
            ? '模型在 thinking 阶段触发 max_tokens，正在继续请求后续步骤...'
            : '模型返回 pause_turn，正在继续请求后续步骤...'
        args.onProgressMessage?.(progressContent)
        sessionMessages = [
          ...sessionMessages,
          { role: 'assistant_progress', content: progressContent },
        ]
        pushContinuationPrompt(
          stopReason === 'max_tokens'
            ? 'Your previous response hit max_tokens during thinking before producing the next actionable step. Resume immediately and continue with the next concrete tool call, code change, or an explicit <final> answer only if the task is complete. Do not repeat the earlier plan.'
            : 'Resume from the previous pause_turn and continue the task immediately. Produce the next concrete tool call, code change, or an explicit <final> answer only if the task is complete.',
        )
        continue
      }

      if (isEmpty && emptyResponseRetryCount < 2) {
        emptyResponseRetryCount += 1
        pushContinuationPrompt(
          sawToolResultThisTurn
            ? 'Your last response was empty after recent tool results. Continue immediately by trying the next concrete step, adapting to any tool errors, or giving an explicit <final> answer only if the task is complete.'
            : 'Your last response was empty. Continue immediately with concrete tool calls, code changes, or an explicit <final> answer only if the task is complete.',
        )
        continue
      }

      if (isEmpty) {
        const diagnosticsSuffix = formatDiagnostics({
          stopReason: next.diagnostics?.stopReason,
          blockTypes: next.diagnostics?.blockTypes,
          ignoredBlockTypes: next.diagnostics?.ignoredBlockTypes,
        })
        const fallbackContent =
          sawToolResultThisTurn
            ? toolErrorCount > 0
              ? `工具执行后模型返回空响应，已停止当前回合。最近有 ${toolErrorCount} 个工具报错；请重试、调整命令，或让模型改用其他方案。${diagnosticsSuffix}`
              : `工具执行后模型返回空响应，已停止当前回合。请重试，或要求模型继续完成剩余步骤。${diagnosticsSuffix}`
            : `模型返回空响应，已停止当前回合。请重试，或要求模型继续。${diagnosticsSuffix}`

        args.onAssistantMessage?.(fallbackContent)
        appendThinkingBlocks(next.thinkingBlocks)
        if (!anchorSet) {
          anchorSet = true
          turnPlan.push({
            kind: 'assistant',
            message: { role: 'assistant', content: fallbackContent },
            parentRef: 'lastUserMessage',
            isAnchor: true,
          })
        }
        return {
          sessionMessages: [
            ...sessionMessages,
            {
              role: 'assistant',
              content: fallbackContent,
            },
          ],
          runtime: compileCurrent(),
          turnId,
          turnPlan,
        }
      }

      const assistantMessage: ChatMessage = {
        role: 'assistant',
        content: next.content,
      }
      appendThinkingBlocks(next.thinkingBlocks)
      const withAssistant: ChatMessage[] = [
        ...sessionMessages,
        withProviderUsage(assistantMessage, next.usage),
      ]
      const isAnchor = !anchorSet
      if (isAnchor) anchorSet = true
      turnPlan.push({
        kind: 'assistant',
        message: withProviderUsage(assistantMessage, next.usage) as ChatMessage,
        parentRef: isAnchor ? 'lastUserMessage' : 'anchor',
        isAnchor,
      })

      if (!isEmpty) {
        args.onAssistantMessage?.(next.content)
      }

      return { sessionMessages: withAssistant, runtime: compileCurrent(), turnId, turnPlan }
    }

    appendThinkingBlocks(next.thinkingBlocks)

    if (next.content) {
      if (next.contentKind === 'progress') {
        args.onProgressMessage?.(next.content)
        sessionMessages = [
          ...sessionMessages,
          withProviderUsage({ role: 'assistant_progress', content: next.content }, next.usage),
        ]
        turnPlan.push({
          kind: 'progress',
          message: withProviderUsage({ role: 'assistant_progress', content: next.content }, next.usage) as ChatMessage,
          parentRef: 'anchor',
        })
        pushContinuationPrompt(
          'Continue immediately from your <progress> update with concrete tool calls, code changes, or an explicit <final> answer only if the task is complete.',
        )
      } else {
        args.onAssistantMessage?.(next.content)
        sessionMessages = [
          ...sessionMessages,
          withProviderUsage(
            { role: 'assistant', content: next.content },
            (next.calls?.length ?? 0) > 0 ? undefined : next.usage,
          ),
        ]
      }
    }

    if ((next.calls?.length ?? 0) === 0 && next.content && next.contentKind !== 'progress') {
      return { sessionMessages, runtime: compileCurrent(), turnId, turnPlan }
    }

    if (args.abortSignal?.aborted) {
      const interruptedMsg: ChatMessage = {
        role: 'assistant',
        content: 'Turn interrupted due to abort signal before tool execution.',
      }
      return {
        sessionMessages: [...sessionMessages, interruptedMsg],
        runtime: compileCurrent(),
        turnId,
        turnPlan,
      }
    }

    const executedToolResults: Array<{
      call: (typeof next.calls)[number]
      result: Awaited<ReturnType<ToolRegistry['execute']>>
      toolResult: PendingToolResult
    }> = []

    for (const call of next.calls) {
      args.onToolStart?.(call.toolName, call.input)
      const result = await args.tools.execute(
        call.toolName,
        call.input,
        { cwd: args.cwd, permissions: args.permissions },
      )
      sawToolResultThisTurn = true
      if (!result.ok) {
        toolErrorCount += 1
      }
      args.onToolResult?.(call.toolName, result.output, !result.ok)

      const toolResult = await replaceLargeToolResult({
        role: 'tool_result',
        toolUseId: call.id,
        toolName: call.toolName,
        content: result.output,
        isError: !result.ok,
      }, contentReplacementState)

      executedToolResults.push({
        call,
        result,
        toolResult,
      })
    }

    const budgetedResults = await applyToolResultBudget(
      executedToolResults.map(entry => entry.toolResult),
      contentReplacementState,
    )
    const toolResultById = new Map(
      budgetedResults.results.map(result => [result.toolUseId, result]),
    )

    const toolCallMessages = executedToolResults.map((entry, i) => {
      const toolCallMessage: ChatMessage = {
        role: 'assistant_tool_call',
        toolUseId: entry.call.id,
        toolName: entry.call.toolName,
        input: entry.call.input,
      }

      return withProviderUsage(
        toolCallMessage,
        i === executedToolResults.length - 1 ? next.usage : undefined,
      )
    })
    const toolResults = executedToolResults.map(entry =>
      toolResultById.get(entry.call.id) ?? entry.toolResult,
    )

    sessionMessages = [
      ...sessionMessages,
      ...toolCallMessages,
      ...toolResults,
    ]

    for (const entry of executedToolResults) {
      turnPlan.push({
        kind: 'tool_call',
        message: {
          role: 'assistant_tool_call',
          toolUseId: entry.call.id,
          toolName: entry.call.toolName,
          input: entry.call.input,
        },
        parentRef: 'anchor',
      })
    }
    for (const tr of toolResults) {
      const trMsg = tr as ChatMessage
      turnPlan.push({
        kind: 'tool_result',
        message: trMsg,
        parentRef: { toolUseId: (trMsg as { toolUseId: string }).toolUseId },
      })
    }

    const awaitUserEntry = executedToolResults.find(entry => entry.result.awaitUser)
    if (awaitUserEntry) {
      const question = awaitUserEntry.result.output.trim()
      const isAnchor = !anchorSet
      if (isAnchor) anchorSet = true
      const assistantMsg: ChatMessage = { role: 'assistant', content: question }
      turnPlan.push({
        kind: 'assistant',
        message: assistantMsg,
        parentRef: isAnchor ? 'lastUserMessage' : 'anchor',
        isAnchor,
      })
      if (question.length > 0) {
        args.onAssistantMessage?.(question)
        sessionMessages = [...sessionMessages, assistantMsg]
      }
      return { sessionMessages, runtime: compileCurrent(), turnId, turnPlan }
    }
  }

  const maxStepContent = `达到最大工具步数限制，已停止当前回合。`
  args.onAssistantMessage?.(maxStepContent)
  const isAnchor = !anchorSet
  if (isAnchor) anchorSet = true
  turnPlan.push({
    kind: 'assistant',
    message: { role: 'assistant', content: maxStepContent },
    parentRef: isAnchor ? 'lastUserMessage' : 'anchor',
    isAnchor,
  })
  return {
    sessionMessages: [
      ...sessionMessages,
      {
        role: 'assistant',
        content: maxStepContent,
      },
    ],
    runtime: compileCurrent(),
    turnId,
    turnPlan,
  }
}
