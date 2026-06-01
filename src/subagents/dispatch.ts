import type { ToolContext, ToolResult } from '../tool.js'
import type { ModelAdapter } from '../types.js'
import type { ToolRegistry } from '../tool.js'
import type { PermissionManager } from '../permissions.js'
import { createSubagentRuntime } from './runtime.js'
import { formatTaskNotification, generateAgentId } from './types.js'
import type { SubagentType } from './types.js'
import { backgroundRegistry } from './background-registry.js'

export interface AgentTaskDispatchArgs {
  cwd: string
  modelAdapter: ModelAdapter
  tools: ToolRegistry
  permissions?: PermissionManager
  sessionId: string
  onBackgroundComplete?: (notification: {
    agentId: string
    status: 'completed' | 'failed' | 'interrupted'
    summary: string
    result: string
  }) => void
  /** Returns the current turn's parent AbortSignal for abort cascade. */
  getParentAbortSignal?: () => AbortSignal | undefined
}

interface AgentTaskRawInput {
  description: string
  prompt: string
  subagent_type?: string
  model?: string
  run_in_background?: boolean
  permission_mode?: string
}


export function createAgentTaskDispatch(args: AgentTaskDispatchArgs) {
  return async (
    input: AgentTaskRawInput,
    _context: ToolContext,
  ): Promise<ToolResult> => {
    const subagentType: SubagentType =
      (input.subagent_type as SubagentType) ?? 'fork'
    const permissionMode: 'readOnly' | 'acceptEdits' =
      (input.permission_mode as 'readOnly' | 'acceptEdits') ??
      (subagentType === 'verification' ? 'readOnly' : 'acceptEdits')
    const runInBackground = input.run_in_background ?? false

    if (runInBackground) {
      const agentId = generateAgentId()

      // Fire-and-forget: start execution, notify on completion.
      // Background subagents use a standalone task-level AbortController so they
      // survive parent turn abort — only the scheduler or an explicit abortTask
      // call via the background registry can cancel them.
      const taskController = new AbortController()
      createSubagentRuntime({
        subagentType,
        permissionMode,
        model: input.model,
        prompt: input.prompt,
        description: input.description,
        runInBackground: true,
        parentSessionId: args.sessionId,
        cwd: args.cwd,
        modelAdapter: args.modelAdapter,
        tools: args.tools,
        permissions: args.permissions,
        agentId,
        taskAbortController: taskController,
      })
        .then((result) => {
          if (result.taskNotification.status === 'running') return
          args.onBackgroundComplete?.({
            agentId: result.agentId,
            status: result.taskNotification.status,
            summary: result.taskNotification.summary,
            result: result.taskNotification.result,
          })
        })
        .catch(() => {
          backgroundRegistry.update(agentId, 'failed')
        })

      return {
        ok: true,
        output: [
          'Subagent dispatched in background.',
          `Task ID: ${agentId}`,
          'Check /status for progress.',
        ].join('\n'),
      }
    }

    // Sync execution
    const parentAbortSignal = args.getParentAbortSignal?.()
    const result = await createSubagentRuntime({
      subagentType,
      permissionMode,
      model: input.model,
      prompt: input.prompt,
      description: input.description,
      runInBackground: false,
      parentSessionId: args.sessionId,
      cwd: args.cwd,
      modelAdapter: args.modelAdapter,
      tools: args.tools,
      permissions: args.permissions,
      parentAbortSignal,
    })

    return {
      ok: result.taskNotification.status === 'completed',
      output: formatTaskNotification(result.taskNotification),
    }
  }
}
