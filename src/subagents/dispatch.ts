import type { ToolContext, ToolResult } from '../tool.js'
import type { ModelAdapter } from '../types.js'
import type { ToolRegistry } from '../tool.js'
import type { PermissionManager } from '../permissions.js'
import { createSubagentRuntime } from './runtime.js'
import { formatTaskNotification } from './types.js'
import type { SubagentType, TaskNotification } from './types.js'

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
}

interface AgentTaskRawInput {
  description: string
  prompt: string
  subagent_type?: string
  model?: string
  run_in_background?: boolean
  permission_mode?: string
}

function generateTaskId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let id = 'task-'
  for (let i = 0; i < 6; i++) {
    id += chars[Math.floor(Math.random() * chars.length)]
  }
  return id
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
      (subagentType === 'implementation' ? 'acceptEdits' : 'readOnly')
    const runInBackground = input.run_in_background ?? false

    if (runInBackground) {
      // Fire-and-forget: start execution, notify on completion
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
          // Background failure is logged to side-chain by runtime
        })

      return {
        ok: true,
        output: [
          'Subagent dispatched in background.',
          `Task ID: ${generateTaskId()}`,
          'Check /status for progress.',
        ].join('\n'),
      }
    }

    // Sync execution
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
    })

    return {
      ok: result.taskNotification.status === 'completed',
      output: formatTaskNotification(result.taskNotification),
    }
  }
}
