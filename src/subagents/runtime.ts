import { randomUUID } from 'node:crypto'
import type { ModelAdapter, ChatMessage, TurnEntryPlan } from '../types.js'
import type { ToolRegistry } from '../tool.js'
import type { PermissionManager } from '../permissions.js'
import { CircuitBreakerStore } from '../compact/auto-compact-pipeline.js'
import { createContentReplacementState } from '../utils/tool-result-storage.js'
import { runAgentTurn } from '../agent-loop.js'
import { loadSession } from '../session.js'
import type { SubagentType, TaskNotification, SubagentRecord } from './types.js'
import { generateAgentId } from './types.js'
import { getBoilerplateForType } from './boilerplate.js'
import { appendAgentMessages, writeAgentStatus, writeAgentRecord, appendDagEntry } from './store.js'
import { backgroundRegistry } from './background-registry.js'

const MAX_SUBAGENT_STEPS = 30
const TRUNCATE_RESULT_AT = 4000

export interface CreateSubagentRuntimeArgs {
  subagentType: SubagentType
  permissionMode: 'readOnly' | 'acceptEdits'
  model: string | undefined
  prompt: string
  description: string
  runInBackground: boolean
  parentSessionId: string
  cwd: string
  /** Override working directory for isolated execution (worktrees). */
  cwdOverride?: string
  modelAdapter: ModelAdapter
  tools: ToolRegistry
  permissions?: PermissionManager
  /** Pre-generated agentId. Auto-generated if not provided. */
  agentId?: string
  /** Linked to parent's abort — aborts subagent when parent is aborted. */
  parentAbortSignal?: AbortSignal
  /** Task-level abort controller injected by scheduler — survives parent turn abort. */
  taskAbortController?: AbortController
}

export interface SubagentRunResult {
  agentId: string
  record: SubagentRecord
  taskNotification: TaskNotification
}

function extractScope(text: string): string {
  const match = text.match(/^Scope:\s*(.+?)(?:\n|$)/im)
  if (match) return match[1].trim()
  const firstLine = text.split('\n').find(l => l.trim().length > 0)
  return firstLine?.trim() ?? '(no output)'
}

export async function createSubagentRuntime(
  args: CreateSubagentRuntimeArgs,
): Promise<SubagentRunResult> {
  const agentId = args.agentId ?? generateAgentId()
  const createdAt = Date.now()

  // Use task-level controller if provided, otherwise create internal one
  const controller = args.taskAbortController ?? new AbortController()
  if (args.parentAbortSignal) {
    if (args.parentAbortSignal.aborted) {
      controller.abort()
    } else {
      args.parentAbortSignal.addEventListener('abort', () => controller.abort(), { once: true })
    }
  }

  // DAG side-chain state: track tool_call → tool_result linkage
  let dagTip: string | null = null
  const toolUseIdToUuid = new Map<string, string>()

  const record: SubagentRecord = {
    agentId,
    sessionId: args.parentSessionId,
    subagentType: args.subagentType,
    status: 'running',
    permissionMode: args.permissionMode,
    model: args.model,
    runInBackground: args.runInBackground,
    createdAt,
  }

  // Register in background registry (preserve abortController if scheduler pre-registered)
  backgroundRegistry.register({
    agentId,
    sessionId: args.parentSessionId,
    description: args.description,
    subagentType: args.subagentType,
    permissionMode: args.permissionMode,
    status: 'running',
    startedAt: createdAt,
    abortController: controller,
  })

  let notification: TaskNotification

  try {
    // 1. Persist initial record to side-chain
    await writeAgentRecord(args.cwd, args.parentSessionId, record)

    // 2. Build isolated session messages
    let sessionMessages: ChatMessage[] = []

    // Fork mode: load parent session snapshot (read-only, no new session file)
    if (args.subagentType === 'fork') {
      const loaded = await loadSession(args.cwd, args.parentSessionId)
      if (loaded.ok) {
        sessionMessages = loaded.messages
      }
    }

    // 3. Append boilerplate + task prompt as a user message
    const boilerplate = getBoilerplateForType(args.subagentType)
    sessionMessages = [
      ...sessionMessages,
      {
        role: 'user' as const,
        content: [
          '<system-reminder>',
          boilerplate,
          '</system-reminder>',
          '',
          `Task: ${args.description}`,
          '',
          args.prompt,
        ].join('\n'),
        isMeta: true,
      },
    ]

    // 4. Create filtered tool view for this subagent
    const agentRole = args.subagentType
    const subagentTools = new Proxy(args.tools, {
      get(target, prop, receiver) {
        if (prop === 'compileVisibleTools') {
          return (ctx: Record<string, unknown>) => {
            return target.compileVisibleTools({
              ...ctx,
              agentRole,
              agentPermissionMode: args.permissionMode,
            } as Parameters<ToolRegistry['compileVisibleTools']>[0])
          }
        }
        if (prop === 'execute') {
          return target.execute.bind(target)
        }
        const value = Reflect.get(target, prop, receiver)
        if (typeof value === 'function') {
          return value.bind(target)
        }
        return value
      },
    }) as ToolRegistry

    const executionCwd = args.cwdOverride ?? args.cwd

    // Auto-trust execution cwd for subagents with acceptEdits so file writes don't require approval
    if (args.permissionMode === 'acceptEdits') {
      args.permissions?.addTrustedEditDirectory(executionCwd)
      // Pre-approve bash/sh/node — subagents in ISOLATED worktrees need them for dev work
      for (const cmd of ['bash', 'sh', 'node']) {
        args.permissions?.allowCommand(cmd)
      }
    }

    // 5. Build compiler deps
    const compilerDeps = {
      cwd: executionCwd,
      permissionSummary: args.permissions?.getSummary() ?? [],
      skills: [],
      mcpServers: [],
      ephemeralKnowledge: [],
    }

    // 6. No-op UI callbacks
    const noop = () => {}

    // 7. Execute runAgentTurn with abort signal
    const result = await runAgentTurn({
      model: args.modelAdapter,
      tools: subagentTools,
      sessionMessages,
      compilerDeps,
      cwd: executionCwd,
      sessionId: args.parentSessionId,
      permissions: args.permissions,
      maxSteps: MAX_SUBAGENT_STEPS,
      modelName: args.model,
      circuitBreaker: new CircuitBreakerStore(),
      contentReplacementState: createContentReplacementState(),
      abortSignal: controller.signal,
      onToolStart: noop,
      onToolResult: noop,
      onAssistantMessage: noop,
      onProgressMessage: noop,
      onContextStats: noop,
      onCompiledRuntime: noop,
      async onTurnPlanEntry(entry, { turnId }) {
        if (entry.kind === 'tool_call') {
          const tcMsg = entry.message as { toolUseId?: string; toolName?: string; input?: unknown }
          if (tcMsg.toolUseId && tcMsg.toolName) {
            const uuid = randomUUID()
            toolUseIdToUuid.set(tcMsg.toolUseId, uuid)
            await appendDagEntry(args.cwd, args.parentSessionId, agentId, {
              uuid,
              parentUuid: dagTip,
              turnId,
              role: 'tool_call',
              toolUseId: tcMsg.toolUseId,
              toolName: tcMsg.toolName,
              input: tcMsg.input,
              timestamp: new Date().toISOString(),
            })
            dagTip = uuid
          }
        } else if (entry.kind === 'tool_result') {
          const trMsg = entry.message as { toolUseId?: string; toolName?: string; content?: string; isError?: boolean }
          if (trMsg.toolUseId) {
            const parentUuid = toolUseIdToUuid.get(trMsg.toolUseId) ?? dagTip
            const uuid = randomUUID()
            await appendDagEntry(args.cwd, args.parentSessionId, agentId, {
              uuid,
              parentUuid,
              turnId,
              role: 'tool_result',
              toolUseId: trMsg.toolUseId,
              toolName: trMsg.toolName ?? 'unknown',
              content: trMsg.content,
              isError: trMsg.isError,
              timestamp: new Date().toISOString(),
            })
            dagTip = uuid
          }
        }
      },
    })

    // 8. Extract result from final assistant message
    const initialCount = sessionMessages.length
    const newMessages = result.sessionMessages.slice(initialCount)

    const finalAssistant = [...result.sessionMessages]
      .reverse()
      .find(m => m.role === 'assistant')

    const fullOutput = finalAssistant?.content ?? 'Subagent completed with no output.'
    const summary = extractScope(fullOutput)
    const truncatedResult = fullOutput.length > TRUNCATE_RESULT_AT
      ? fullOutput.slice(0, TRUNCATE_RESULT_AT) + '\n\n[... result truncated ...]'
      : fullOutput

    // Check if interrupted by abort signal
    if (controller.signal.aborted) {
      notification = {
        taskId: agentId,
        status: 'interrupted',
        summary: 'Subagent was interrupted via abort signal.',
        result: fullOutput.length > TRUNCATE_RESULT_AT ? truncatedResult : fullOutput,
      }
    } else {
      notification = {
        taskId: agentId,
        status: 'completed',
        summary: summary.length > 200 ? summary.slice(0, 197) + '...' : summary,
        result: truncatedResult,
      }
    }

    // Persist side-chain messages (best-effort; failure does not fail the subagent)
    if (newMessages.length > 0) {
      try {
        await appendAgentMessages(args.cwd, args.parentSessionId, agentId, newMessages)
      } catch {
        // Ignore persistence errors — execution was successful
      }
    }
  } catch (err) {
    if (controller.signal.aborted) {
      notification = {
        taskId: agentId,
        status: 'interrupted',
        summary: 'Subagent was interrupted via abort signal.',
        result: err instanceof Error ? err.message : String(err),
      }
    } else {
      const errorMessage = err instanceof Error ? err.message : String(err)
      notification = {
        taskId: agentId,
        status: 'failed',
        summary: `Subagent failed: ${errorMessage.slice(0, 160)}`,
        result: errorMessage.slice(0, TRUNCATE_RESULT_AT),
      }
    }
  }

  // 9. Update background registry
  backgroundRegistry.update(agentId, notification.status, notification)

  // 10. Write final status (best-effort; failure does not discard the result)
  try {
    await writeAgentStatus(args.cwd, args.parentSessionId, agentId, notification.status, notification)
  } catch {
    // Ignore persistence errors — result is still returned to caller
  }

  record.status = notification.status
  record.completedAt = Date.now()
  record.taskNotification = notification

  return { agentId, record, taskNotification: notification }
}
