// src/tools/task-tools.ts
import { z } from 'zod'
import type { ToolContext, ToolResult } from '../tool.js'
import type { TaskCreateInput, TaskNode } from '../tasks/types.js'
import {
  validateTaskBatch,
  listTasks,
  writeTask,
  appendTaskEvent,
  readTask,
  updateTask,
  resolveDependents,
} from '../tasks/store.js'
import { scanAndDispatch, type SchedulerContext } from '../tasks/scheduler.js'
import { mergeBranchIntoBase, removeWorktree, abortMerge } from '../tasks/worktree-manager.js'
import type { TaskStatus } from '../tasks/types.js'

function createTaskCreateBatchTool(
  getSessionId: () => string,
  getSchedulerCtx: () => SchedulerContext,
) {
  return {
    name: 'task_create_batch',
    description: 'Batch-create tasks in the persistent DAG. ISOLATED tasks run in git worktrees and enter awaiting_merge after execution — use task_merge to integrate them. SHARED tasks complete directly. SHARED + acceptEdits is FORBIDDEN.',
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
              description: {
                type: 'string',
                description: [
                  'Full instructions for the subagent. Use RELATIVE file paths (e.g. "src/app.js") — NOT absolute paths.',
                  'The subagent runs in an ISOLATED worktree; it CANNOT access the main workspace directory.',
                  'Commands run under bash: use cp/mv/rm/ls (NOT copy/del/dir/ren).',
                ].join(' '),
              },
              blockedBy: {
                type: 'array',
                items: { type: 'string' },
                description: 'Task IDs this task depends on',
              },
              subagentType: {
                type: 'string',
                enum: ['implementation', 'verification', 'fork'],
                description: 'implementation for code writing (requires ISOLATED), verification for code review (use SHARED+readOnly), fork for context inheritance',
              },
              permissionMode: {
                type: 'string',
                enum: ['readOnly', 'acceptEdits'],
                description: 'readOnly = can only read files (use with SHARED). acceptEdits = can write files (use with ISOLATED, default for implementation)',
              },
              environmentStrategy: {
                type: 'string',
                enum: ['SHARED', 'ISOLATED'],
                description: 'ISOLATED = separate git worktree for safe code writing (default). SHARED = runs in main workspace, readOnly ONLY, forbidden with acceptEdits.',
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
    schema: z.object({
      tasks: z.array(z.object({
        id: z.string().min(1),
        subject: z.string().min(1),
        description: z.string().min(1),
        blockedBy: z.array(z.string()).optional(),
        subagentType: z.enum(['implementation', 'verification', 'fork']).optional(),
        permissionMode: z.enum(['readOnly', 'acceptEdits']).optional(),
        environmentStrategy: z.enum(['SHARED', 'ISOLATED']).optional(),
        baseRef: z.string().optional(),
        maxAttempts: z.number().int().positive().optional(),
      })),
    }),
    run: async (input: { tasks: TaskCreateInput[] }, _ctx: ToolContext): Promise<ToolResult> => {
      if (!Array.isArray(input?.tasks)) {
        return {
          ok: false,
          output: 'tasks must be an array of task objects, each with at least: id, subject, description.',
        }
      }
      const sessionId = getSessionId()
      const existingTasks = await listTasks(sessionId)
      const existingMap = new Map(existingTasks.map(t => [t.id, t]))

      // Enforce v1 rule: SHARED + acceptEdits is forbidden
      for (const t of input.tasks) {
        const env = t.environmentStrategy ?? 'ISOLATED'
        const perm = t.permissionMode ?? (env === 'SHARED' ? 'readOnly' : 'acceptEdits')
        if (env === 'SHARED' && perm === 'acceptEdits') {
          return {
            ok: false,
            output: [
              `Task "${t.id}": SHARED + acceptEdits is FORBIDDEN.`,
              `To fix: either set environmentStrategy to "ISOLATED" (recommended for code writing),`,
              `or set permissionMode to "readOnly" (for verification tasks only).`,
              `Example: { environmentStrategy: "ISOLATED", permissionMode: "acceptEdits" } for implementation tasks.`,
            ].join('\n'),
          }
        }
      }

      const validation = validateTaskBatch(input.tasks, existingMap)
      if (!validation.ok) {
        return {
          ok: false,
          output: 'Validation failed:\n' + validation.errors.map(e => `  - ${e}`).join('\n'),
        }
      }

      const created: TaskNode[] = []
      const now = new Date().toISOString()

      for (const taskDef of input.tasks) {
        const hasBlockers = (taskDef.blockedBy ?? []).length > 0
        const envStrategy = taskDef.environmentStrategy ?? 'ISOLATED'

        const task: TaskNode = {
          id: taskDef.id,
          subject: taskDef.subject,
          description: taskDef.description,
          status: hasBlockers ? 'pending' : 'ready',
          blockedBy: taskDef.blockedBy ?? [],
          dependents: [],
          subagentType: taskDef.subagentType ?? (envStrategy === 'SHARED' ? 'verification' : 'implementation'),
          permissionMode: taskDef.permissionMode ?? (envStrategy === 'SHARED' ? 'readOnly' : 'acceptEdits'),
          environmentStrategy: envStrategy,
          baseRef: taskDef.baseRef ?? 'HEAD',
          attempts: 0,
          maxAttempts: taskDef.maxAttempts ?? 1,
          createdAt: now,
          updatedAt: now,
        }

        try {
          await writeTask(sessionId, task)
          await appendTaskEvent(sessionId, {
            timestamp: now,
            type: 'task_created',
            taskId: task.id,
            payload: { subject: task.subject, status: task.status },
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          return { ok: false, output: `Failed to persist task ${task.id}: ${msg}` }
        }
        created.push(task)
      }

      // Rebuild dependents index from blockedBy
      const { rebuildDependents } = await import('../tasks/store.js')
      await rebuildDependents(sessionId)

      const dispatchResult = await scanAndDispatch(getSchedulerCtx(), { sync: true })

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

function createTaskListTool(getSessionId: () => string) {
  return {
    name: 'task_list',
    description: 'List all tasks in the DAG with status, dependencies, worktree, owner, and recent events.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'string',
          description: 'Optional: show details for a specific task only',
        },
      },
    },
    schema: z.object({
      taskId: z.string().optional(),
    }),
    run: async (input: { taskId?: string }, _ctx: ToolContext): Promise<ToolResult> => {
      const sessionId = getSessionId()
      const store = await import('../tasks/store.js')

      if (input.taskId) {
        let task: TaskNode | null
        try {
          task = await store.readTask(sessionId, input.taskId)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          return { ok: false, output: `Failed to read task ${input.taskId}: ${msg}` }
        }
        if (!task) {
          return { ok: false, output: `Task "${input.taskId}" not found.` }
        }
        let events: Awaited<ReturnType<typeof store.readTaskEvents>>
        try {
          events = await store.readTaskEvents(sessionId)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          return { ok: false, output: `Failed to read task events: ${msg}` }
        }
        const filtered = events.filter(e => e.taskId === input.taskId)
        const lines = [
          `Task: ${task.id}`,
          `Subject: ${task.subject}`,
          `Status: ${task.status}`,
          `Strategy: ${task.environmentStrategy}`,
          `Subagent: ${task.subagentType}`,
          `Permission: ${task.permissionMode}`,
          `Blocked by: ${task.blockedBy.join(', ') || '(none)'}`,
          `Dependents: ${task.dependents.join(', ') || '(none)'}`,
          `Attempts: ${task.attempts}/${task.maxAttempts}`,
          task.worktree ? `Worktree: ${task.worktree}` : '',
          task.branchName ? `Branch: ${task.branchName}` : '',
          task.agentId ? `Agent: ${task.agentId}` : '',
          task.resultSummary ? `Result: ${task.resultSummary}` : '',
          task.error ? `Error: ${task.error}` : '',
          '',
          `Recent events (${filtered.length}):`,
          ...filtered.slice(-10).map(e =>
            `  ${e.timestamp}  ${e.type}  ${e.payload ? JSON.stringify(e.payload) : ''}`
          ),
        ]
        return { ok: true, output: lines.filter(Boolean).join('\n') }
      }

      const tasks = await store.listTasks(sessionId)
      const byStatus = {
        pending: tasks.filter(t => t.status === 'pending').length,
        ready: tasks.filter(t => t.status === 'ready').length,
        in_progress: tasks.filter(t => t.status === 'in_progress').length,
        completed: tasks.filter(t => t.status === 'completed').length,
        failed: tasks.filter(t => t.status === 'failed').length,
        interrupted: tasks.filter(t => t.status === 'interrupted').length,
        blocked: tasks.filter(t => t.status === 'blocked').length,
        awaiting_merge: tasks.filter(t => t.status === 'awaiting_merge').length,
        merged: tasks.filter(t => t.status === 'merged').length,
        merge_conflicted: tasks.filter(t => t.status === 'merge_conflicted').length,
      }

      const lines = [
        '## Task DAG Summary',
        '',
        `Pending: ${byStatus.pending}  Ready: ${byStatus.ready}  Running: ${byStatus.in_progress}`,
        `Completed: ${byStatus.completed}  Failed: ${byStatus.failed}  Interrupted: ${byStatus.interrupted}  Blocked: ${byStatus.blocked}`,
        `Awaiting Merge: ${byStatus.awaiting_merge}  Merged: ${byStatus.merged}  Conflicted: ${byStatus.merge_conflicted}`,
        '',
        '| ID | Status | Strategy | Subject | Deps | Branch/Worktree |',
        '|----|--------|----------|---------|------|-----------------|',
        ...tasks.map(t => {
          const loc = t.branchName ? (t.branchName + (t.worktree ? ' @ ' + t.worktree : '')) : '-'
          return `| ${t.id} | ${t.status} | ${t.environmentStrategy} | ${t.subject.slice(0, 40)} | ${t.blockedBy.join(', ') || '-'} | ${loc} |`
        }),
      ]

      return { ok: true, output: lines.join('\n') }
    },
  }
}

function createTaskUpdateTool(getSessionId: () => string) {
  return {
    name: 'task_update',
    description: 'Update task description, dependencies, strategy, or manually set status for recovery. Use task_merge for ISOLATED tasks — they need explicit merge after execution.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Task ID to update' },
        subject: { type: 'string', description: 'New subject' },
        description: {
          type: 'string',
          description: [
            'New instructions for the subagent. Use RELATIVE file paths (e.g. "src/app.js") — NOT absolute.',
            'The subagent runs in an ISOLATED worktree; it CANNOT access the main workspace directory.',
            'Commands run under bash: use cp/mv/rm/ls (NOT copy/del/dir/ren).',
          ].join(' '),
        },
        blockedBy: {
          type: 'array',
          items: { type: 'string' },
          description: 'New dependency list',
        },
        environmentStrategy: {
          type: 'string',
          enum: ['SHARED', 'ISOLATED'],
        },
        permissionMode: {
          type: 'string',
          enum: ['readOnly', 'acceptEdits'],
          description: 'Change task permission mode (required when switching to SHARED strategy)',
        },
        baseRef: { type: 'string', description: 'New base git ref' },
        maxAttempts: { type: 'number', description: 'New max attempts' },
        status: {
          type: 'string',
          enum: ['ready', 'pending', 'blocked', 'failed'],
          description: 'Manually set task status for recovery (e.g. blocked → ready to retry). Only certain transitions allowed.',
        },
      },
      required: ['id'],
    },
    schema: z.object({
      id: z.string().min(1),
      subject: z.string().optional(),
      description: z.string().optional(),
      blockedBy: z.array(z.string()).optional(),
      environmentStrategy: z.enum(['SHARED', 'ISOLATED']).optional(),
      permissionMode: z.enum(['readOnly', 'acceptEdits']).optional(),
      baseRef: z.string().optional(),
      maxAttempts: z.number().int().positive().optional(),
      status: z.enum(['ready', 'pending', 'blocked', 'failed']).optional(),
    }),
    run: async (input: {
      id: string
      subject?: string
      description?: string
      blockedBy?: string[]
      environmentStrategy?: 'SHARED' | 'ISOLATED'
      permissionMode?: 'readOnly' | 'acceptEdits'
      baseRef?: string
      maxAttempts?: number
      status?: 'ready' | 'pending' | 'blocked' | 'failed'
    }, _ctx: ToolContext): Promise<ToolResult> => {
      const sessionId = getSessionId()
      const store = await import('../tasks/store.js')

      let task: TaskNode | null
      try {
        task = await store.readTask(sessionId, input.id)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, output: `Failed to read task ${input.id}: ${msg}` }
      }
      if (!task) {
        return { ok: false, output: `Task "${input.id}" not found.` }
      }

      if (task.status === 'completed') {
        return { ok: false, output: `Cannot update completed task "${input.id}".` }
      }

      // Enforce v1 rule: SHARED + acceptEdits is forbidden
      const effectivePerm = input.permissionMode ?? task.permissionMode
      if (input.environmentStrategy === 'SHARED' && effectivePerm === 'acceptEdits') {
        return {
          ok: false,
          output: [
            `Task "${input.id}": SHARED + acceptEdits is FORBIDDEN.`,
            `To fix: set environmentStrategy to "ISOLATED", or also set permissionMode to "readOnly".`,
          ].join('\n'),
        }
      }

      if (input.blockedBy) {
        const allTasks = await store.listTasks(sessionId)
        const allIds = new Set(allTasks.map(t => t.id))
        for (const dep of input.blockedBy) {
          if (!allIds.has(dep)) {
            return { ok: false, output: `Unknown dependency "${dep}".` }
          }
        }
      }

      const updates: Record<string, unknown> = {}
      if (input.subject !== undefined) updates.subject = input.subject
      if (input.description !== undefined) updates.description = input.description
      if (input.blockedBy !== undefined) updates.blockedBy = input.blockedBy
      if (input.environmentStrategy !== undefined) updates.environmentStrategy = input.environmentStrategy
      if (input.permissionMode !== undefined) updates.permissionMode = input.permissionMode
      if (input.baseRef !== undefined) updates.baseRef = input.baseRef
      if (input.maxAttempts !== undefined) updates.maxAttempts = input.maxAttempts
      if (input.status !== undefined) updates.status = input.status

      let updated: TaskNode | null
      try {
        updated = await store.updateTask(sessionId, input.id, updates as any)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, output: `Failed to update task ${input.id}: ${msg}` }
      }

      // Rebuild dependents if blockedBy changed
      if (input.blockedBy !== undefined) {
        try {
          await store.rebuildDependents(sessionId)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          return { ok: false, output: `Failed to rebuild dependents: ${msg}` }
        }

        // Re-evaluate status: if task was blocked and all new deps are done, make it ready
        if (updated && (updated.status === 'blocked' || updated.status === 'pending')) {
          const allTasks = await store.listTasks(sessionId)
          const allDepsCompleted = updated.blockedBy.every(depId => {
            const dep = allTasks.find(t => t.id === depId)
            return dep?.status === 'completed'
          })
          if (allDepsCompleted && updated.blockedBy.length > 0) {
            await store.updateTask(sessionId, input.id, { status: 'ready' })
          } else if (allDepsCompleted && updated.blockedBy.length === 0) {
            await store.updateTask(sessionId, input.id, { status: 'ready' })
          }
        }
      }

      return {
        ok: true,
        output: `Task "${input.id}" updated.\nStatus: ${updated?.status}\nSubject: ${updated?.subject}`,
      }
    },
  }
}

function createTaskDispatchReadyTool(
  getSessionId: () => string,
  getSchedulerCtx: () => SchedulerContext,
) {
  return {
    name: 'task_dispatch_ready',
    description: 'Trigger the scheduler to scan for and dispatch ready tasks.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
    schema: z.object({}),
    run: async (_input: Record<string, never>, _ctx: ToolContext): Promise<ToolResult> => {
      const result = await scanAndDispatch(getSchedulerCtx())

      const lines = [
        result.dispatched > 0
          ? `Dispatched ${result.dispatched} task(s).`
          : 'No ready tasks to dispatch.',
        result.atCapacity ? '(Max concurrent subagents reached.)' : '',
        result.skippedBlocked > 0
          ? `${result.skippedBlocked} task(s) still blocked by dependencies.`
          : '',
      ]

      return { ok: true, output: lines.filter(Boolean).join('\n') }
    },
  }
}

function createTaskMergeTool(
  getSessionId: () => string,
  getSchedulerCtx: () => SchedulerContext,
) {
  return {
    name: 'task_merge',
    description: [
      'Merge a completed ISOLATED task branch into the main workspace.',
      'Only works on tasks in awaiting_merge or merge_conflicted status.',
      'On success: task status becomes merged, dependent tasks are unblocked.',
      'On conflict: task status becomes merge_conflicted with conflict file list.',
      'Use task_list to see merge status, branch, and worktree info.',
    ].join('\n'),
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Task ID to merge.' },
      },
      required: ['id'],
    },
    schema: z.object({
      id: z.string().min(1),
    }),
    run: async (input: { id: string }, _ctx: ToolContext): Promise<ToolResult> => {
      const sessionId = getSessionId()
      const task = await readTask(sessionId, input.id)
      if (!task) {
        return { ok: false, output: `Task "${input.id}" not found.` }
      }
      if (task.environmentStrategy !== 'ISOLATED') {
        return { ok: false, output: `Task "${input.id}" is SHARED — merge not needed.` }
      }
      if (task.status !== 'awaiting_merge' && task.status !== 'merge_conflicted') {
        return { ok: false, output: `Task "${input.id}" is ${task.status}, not awaiting_merge or merge_conflicted.` }
      }
      if (!task.branchName) {
        return { ok: false, output: `Task "${input.id}" has no branch to merge.` }
      }

      // Abort any previous in-progress merge first
      const ctx = getSchedulerCtx()
      await abortMerge(ctx.cwd)

      // Mark merge_in_progress
      await updateTask(sessionId, input.id, { status: 'merge_in_progress' })
      await appendTaskEvent(sessionId, {
        timestamp: new Date().toISOString(),
        type: 'merge_started',
        taskId: input.id,
        payload: { branch: task.branchName, baseRef: task.baseRef },
      })

      const result = await mergeBranchIntoBase(
        sessionId,
        input.id,
        ctx.cwd,
        task.baseRef,
      )

      if (result.ok) {
        await updateTask(sessionId, input.id, {
          status: 'merged',
          mergedAt: new Date().toISOString(),
        })
        await appendTaskEvent(sessionId, {
          timestamp: new Date().toISOString(),
          type: 'merge_succeeded',
          taskId: input.id,
          payload: { summary: result.summary },
        })
        await resolveDependents(sessionId, input.id)
        return { ok: true, output: `Task "${input.id}" merged successfully.\n${result.summary}` }
      }

      if (result.conflicted) {
        await updateTask(sessionId, input.id, {
          status: 'merge_conflicted',
          mergeError: result.summary,
        })
        await appendTaskEvent(sessionId, {
          timestamp: new Date().toISOString(),
          type: 'merge_conflicted',
          taskId: input.id,
          payload: { summary: result.summary },
        })
        return { ok: false, output: `Merge conflict in task "${input.id}".\n${result.summary}\n\nResolve conflicts manually, then re-run task_merge.` }
      }

      // Non-conflict failure — revert to awaiting_merge for retry
      await updateTask(sessionId, input.id, {
        status: 'awaiting_merge',
        mergeError: result.summary,
      })
      await appendTaskEvent(sessionId, {
        timestamp: new Date().toISOString(),
        type: 'merge_failed',
        taskId: input.id,
        payload: { summary: result.summary },
      })
      return { ok: false, output: `Merge failed for task "${input.id}".\n${result.summary}` }
    },
  }
}

function createTaskCleanupTool(getSessionId: () => string, getSchedulerCtx: () => SchedulerContext) {
  return {
    name: 'task_cleanup',
    description: [
      'Remove worktree and branch for a finished task.',
      'Works on: merged, completed, failed, blocked, merge_conflicted.',
      'Does NOT remove source files — only the git worktree and branch.',
    ].join('\n'),
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Task ID to clean up.' },
      },
      required: ['id'],
    },
    schema: z.object({
      id: z.string().min(1),
    }),
    run: async (input: { id: string }, _ctx: ToolContext): Promise<ToolResult> => {
      const sessionId = getSessionId()
      const task = await readTask(sessionId, input.id)
      if (!task) {
        return { ok: false, output: `Task "${input.id}" not found.` }
      }
      const allowed: TaskStatus[] = ['merged', 'completed', 'failed', 'blocked', 'merge_conflicted']
      if (!allowed.includes(task.status)) {
        return { ok: false, output: `Task "${input.id}" is ${task.status}. Only terminal tasks can be cleaned up.` }
      }

      const ctx = getSchedulerCtx()
      try {
        await removeWorktree(sessionId, input.id, ctx.cwd)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, output: `Cleanup failed: ${msg}` }
      }

      await appendTaskEvent(sessionId, {
        timestamp: new Date().toISOString(),
        type: 'worktree_removed',
        taskId: input.id,
        payload: {},
      })

      return { ok: true, output: `Task "${input.id}" worktree and branch removed.` }
    },
  }
}

export interface TaskToolsOptions {
  getSessionId: () => string
  getSchedulerCtx: () => SchedulerContext
}

export function createTaskTools(options: TaskToolsOptions) {
  return [
    createTaskCreateBatchTool(options.getSessionId, options.getSchedulerCtx),
    createTaskListTool(options.getSessionId),
    createTaskUpdateTool(options.getSessionId),
    createTaskDispatchReadyTool(options.getSessionId, options.getSchedulerCtx),
    createTaskMergeTool(options.getSessionId, options.getSchedulerCtx),
    createTaskCleanupTool(options.getSessionId, options.getSchedulerCtx),
  ]
}
