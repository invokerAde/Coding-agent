// src/tools/task-tools.ts
import type { ToolContext, ToolResult } from '../tool.js'
import type { TaskCreateInput, TaskNode } from '../tasks/types.js'
import {
  validateTaskBatch,
  listTasks,
  writeTask,
  appendTaskEvent,
} from '../tasks/store.js'
import { scanAndDispatch, type SchedulerContext } from '../tasks/scheduler.js'

function createTaskCreateBatchTool(
  getSessionId: () => string,
  getSchedulerCtx: () => SchedulerContext,
) {
  return {
    name: 'task_create_batch',
    description: 'Batch-create tasks in the persistent DAG. Tasks with no blockers are immediately marked ready.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Stable task ID (e.g. task-001)' },
              subject: { type: 'string', description: 'Short description' },
              description: { type: 'string', description: 'Full prompt/instructions for the subagent' },
              blockedBy: {
                type: 'array',
                items: { type: 'string' },
                description: 'Task IDs this task depends on',
              },
              subagentType: {
                type: 'string',
                enum: ['implementation', 'verification', 'fork'],
                description: 'Default: implementation for ISOLATED, verification for SHARED',
              },
              permissionMode: {
                type: 'string',
                enum: ['readOnly', 'acceptEdits'],
                description: 'Default: acceptEdits for ISOLATED, readOnly for SHARED',
              },
              environmentStrategy: {
                type: 'string',
                enum: ['SHARED', 'ISOLATED'],
                description: 'Default: ISOLATED',
              },
              baseRef: { type: 'string', description: 'Git ref to base worktree on. Default: HEAD' },
              maxAttempts: { type: 'number', description: 'Max retry attempts. Default: 1' },
            },
            required: ['id', 'subject', 'description'],
          },
        },
      },
      required: ['tasks'],
    },
    run: async (input: { tasks: TaskCreateInput[] }, _ctx: ToolContext): Promise<ToolResult> => {
      const sessionId = getSessionId()
      const existingTasks = await listTasks(sessionId)
      const existingMap = new Map(existingTasks.map(t => [t.id, t]))

      const validation = validateTaskBatch(input.tasks, existingMap)
      if (!validation.ok) {
        return {
          ok: false,
          output: 'Validation failed:\n' + validation.errors.map(e => `  - ${e}`).join('\n'),
        }
      }

      const created: TaskNode[] = []
      const now = new Date().toISOString()

      for (const input of input.tasks) {
        const hasBlockers = (input.blockedBy ?? []).length > 0
        const envStrategy = input.environmentStrategy ?? 'ISOLATED'

        const task: TaskNode = {
          id: input.id,
          subject: input.subject,
          description: input.description,
          status: hasBlockers ? 'pending' : 'ready',
          blockedBy: input.blockedBy ?? [],
          dependents: [],
          subagentType: input.subagentType ?? (envStrategy === 'SHARED' ? 'verification' : 'implementation'),
          permissionMode: input.permissionMode ?? (envStrategy === 'SHARED' ? 'readOnly' : 'acceptEdits'),
          environmentStrategy: envStrategy,
          baseRef: input.baseRef ?? 'HEAD',
          attempts: 0,
          maxAttempts: input.maxAttempts ?? 1,
          createdAt: now,
          updatedAt: now,
        }

        await writeTask(sessionId, task)
        await appendTaskEvent(sessionId, {
          timestamp: now,
          type: 'task_created',
          taskId: task.id,
          payload: { subject: task.subject, status: task.status },
        })
        created.push(task)
      }

      const dispatchResult = await scanAndDispatch(getSchedulerCtx())

      const lines = [
        `Created ${created.length} task(s):`,
        ...created.map(t =>
          `  ${t.id}: [${t.status}] ${t.subject} (${t.environmentStrategy})`
        ),
        '',
        dispatchResult.dispatched > 0
          ? `Dispatched ${dispatchResult.dispatched} task(s).`
          : dispatchResult.atCapacity
            ? 'All dispatch slots full. Tasks queued.'
            : 'Tasks created. Use task_dispatch_ready to dispatch.',
      ]

      return { ok: true, output: lines.join('\n') }
    },
  }
}
