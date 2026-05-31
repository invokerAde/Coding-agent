// src/tasks/scheduler.ts
import { createSubagentRuntime, type CreateSubagentRuntimeArgs, type SubagentRunResult } from '../subagents/runtime.js'
import { generateAgentId } from '../subagents/types.js'
import { backgroundRegistry } from '../subagents/background-registry.js'
import type { TaskNode } from './types.js'
import { MAX_CONCURRENT } from './types.js'
import { listTasks, updateTask, appendTaskEvent, resolveDependents, blockDependents } from './store.js'
import { createWorktree } from './worktree-manager.js'
import type { ModelAdapter } from '../types.js'
import type { ToolRegistry } from '../tool.js'
import type { PermissionManager } from '../permissions.js'

export interface SchedulerContext {
  sessionId: string
  cwd: string
  modelAdapter: ModelAdapter
  tools: ToolRegistry
  permissions?: PermissionManager
  model?: string
  onTaskCompleted?: (taskId: string, result: SubagentRunResult) => void
}

function countInProgress(tasks: TaskNode[]): number {
  return tasks.filter(t => t.status === 'in_progress').length
}

async function handleTaskFailure(
  task: TaskNode,
  ctx: SchedulerContext,
  error: string,
): Promise<void> {
  const newAttempts = task.attempts + 1
  if (newAttempts < task.maxAttempts) {
    await updateTask(ctx.sessionId, task.id, {
      status: 'pending',
      attempts: newAttempts,
      error,
    })
    await appendTaskEvent(ctx.sessionId, {
      timestamp: new Date().toISOString(),
      type: 'task_retry_scheduled',
      taskId: task.id,
      payload: { attempt: newAttempts, maxAttempts: task.maxAttempts },
    })
  } else {
    await updateTask(ctx.sessionId, task.id, {
      status: 'failed',
      attempts: newAttempts,
      error,
    })
    await appendTaskEvent(ctx.sessionId, {
      timestamp: new Date().toISOString(),
      type: 'task_failed',
      taskId: task.id,
      payload: { error, attempts: newAttempts },
    })
    await blockDependents(ctx.sessionId, task.id)
  }
}

async function dispatchIsolatedTask(
  task: TaskNode,
  ctx: SchedulerContext,
): Promise<void> {
  const agentId = generateAgentId()
  const taskAbortController = new AbortController()

  // Mark in_progress with agentId and register in background registry
  await updateTask(ctx.sessionId, task.id, {
    status: 'in_progress',
    agentId,
  })
  await appendTaskEvent(ctx.sessionId, {
    timestamp: new Date().toISOString(),
    type: 'task_started',
    taskId: task.id,
    payload: { agentId },
  })

  backgroundRegistry.register({
    agentId,
    sessionId: ctx.sessionId,
    description: task.subject,
    subagentType: task.subagentType,
    permissionMode: task.permissionMode,
    status: 'running',
    startedAt: Date.now(),
    abortController: taskAbortController,
  })

  let worktreePath: string
  let branch: string
  try {
    const result = await createWorktree(
      ctx.sessionId,
      task.id,
      ctx.cwd,
      task.baseRef,
    )
    worktreePath = result.worktreePath
    branch = result.branch
    await updateTask(ctx.sessionId, task.id, { worktree: worktreePath, branchName: branch })
    await appendTaskEvent(ctx.sessionId, {
      timestamp: new Date().toISOString(),
      type: 'worktree_created',
      taskId: task.id,
      payload: { worktree: worktreePath, branch },
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await updateTask(ctx.sessionId, task.id, {
      status: 'failed',
      error: `Worktree creation failed: ${msg}`,
    })
    await appendTaskEvent(ctx.sessionId, {
      timestamp: new Date().toISOString(),
      type: 'task_failed',
      taskId: task.id,
      payload: { error: msg },
    })
    await blockDependents(ctx.sessionId, task.id)
    return
  }

  const runtimeArgs: CreateSubagentRuntimeArgs = {
    subagentType: task.subagentType,
    permissionMode: task.permissionMode,
    model: ctx.model,
    prompt: task.description,
    description: task.subject,
    runInBackground: true,
    parentSessionId: ctx.sessionId,
    cwd: ctx.cwd,
    cwdOverride: worktreePath,
    modelAdapter: ctx.modelAdapter,
    tools: ctx.tools,
    permissions: ctx.permissions,
    agentId,
    taskAbortController,
  }

  try {
    const result = await createSubagentRuntime(runtimeArgs)

    const finalStatus = result.taskNotification.status

    if (finalStatus === 'completed') {
      await updateTask(ctx.sessionId, task.id, {
        status: 'completed',
        agentId: result.agentId,
        resultSummary: result.taskNotification.summary,
        result: result.taskNotification.result,
      })
      await appendTaskEvent(ctx.sessionId, {
        timestamp: new Date().toISOString(),
        type: 'task_completed',
        taskId: task.id,
        payload: { agentId: result.agentId, summary: result.taskNotification.summary },
      })
      await appendTaskEvent(ctx.sessionId, {
        timestamp: new Date().toISOString(),
        type: 'worktree_retained',
        taskId: task.id,
        payload: { worktree: worktreePath, branch },
      })
      await resolveDependents(ctx.sessionId, task.id)
    } else if (finalStatus === 'failed') {
      await handleTaskFailure(task, ctx, result.taskNotification.result)
    } else {
      await handleTaskFailure(task, ctx, result.taskNotification.result)
    }

    ctx.onTaskCompleted?.(task.id, result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await handleTaskFailure(task, ctx, msg)
  }
}

async function dispatchSharedTask(
  task: TaskNode,
  ctx: SchedulerContext,
): Promise<void> {
  const agentId = generateAgentId()
  const taskAbortController = new AbortController()

  // Mark in_progress with agentId and register in background registry
  await updateTask(ctx.sessionId, task.id, {
    status: 'in_progress',
    agentId,
  })
  await appendTaskEvent(ctx.sessionId, {
    timestamp: new Date().toISOString(),
    type: 'task_started',
    taskId: task.id,
    payload: { agentId },
  })

  backgroundRegistry.register({
    agentId,
    sessionId: ctx.sessionId,
    description: task.subject,
    subagentType: task.subagentType,
    permissionMode: task.permissionMode,
    status: 'running',
    startedAt: Date.now(),
    abortController: taskAbortController,
  })

  const runtimeArgs: CreateSubagentRuntimeArgs = {
    subagentType: task.subagentType,
    permissionMode: task.permissionMode,
    model: ctx.model,
    prompt: task.description,
    description: task.subject,
    runInBackground: true,
    parentSessionId: ctx.sessionId,
    cwd: ctx.cwd,
    modelAdapter: ctx.modelAdapter,
    tools: ctx.tools,
    permissions: ctx.permissions,
    agentId,
    taskAbortController,
  }

  try {
    const result = await createSubagentRuntime(runtimeArgs)
    const finalStatus = result.taskNotification.status

    if (finalStatus === 'completed') {
      await updateTask(ctx.sessionId, task.id, {
        status: 'completed',
        agentId: result.agentId,
        resultSummary: result.taskNotification.summary,
        result: result.taskNotification.result,
      })
      await appendTaskEvent(ctx.sessionId, {
        timestamp: new Date().toISOString(),
        type: 'task_completed',
        taskId: task.id,
        payload: { agentId: result.agentId },
      })
      await resolveDependents(ctx.sessionId, task.id)
    } else {
      await handleTaskFailure(task, ctx, result.taskNotification.result)
    }

    ctx.onTaskCompleted?.(task.id, result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await handleTaskFailure(task, ctx, msg)
  }
}

export async function scanAndDispatch(ctx: SchedulerContext): Promise<{
  dispatched: number
  skippedBlocked: number
  atCapacity: boolean
}> {
  const tasks = await listTasks(ctx.sessionId)
  const inProgress = countInProgress(tasks)

  if (inProgress >= MAX_CONCURRENT) {
    return { dispatched: 0, skippedBlocked: 0, atCapacity: true }
  }

  const availableSlots = MAX_CONCURRENT - inProgress

  const readyTasks = tasks.filter(t => {
    if (t.status !== 'ready' && t.status !== 'pending') return false
    if (t.status === 'pending') {
      const allBlockersCompleted = t.blockedBy.every(depId => {
        const dep = tasks.find(d => d.id === depId)
        return dep?.status === 'completed'
      })
      return allBlockersCompleted
    }
    return true
  })

  readyTasks.sort((a, b) => {
    if (a.environmentStrategy !== b.environmentStrategy) {
      return a.environmentStrategy === 'ISOLATED' ? -1 : 1
    }
    return a.createdAt.localeCompare(b.createdAt)
  })

  let dispatched = 0

  for (const task of readyTasks) {
    if (dispatched >= availableSlots) break

    if (task.status === 'pending') {
      await updateTask(ctx.sessionId, task.id, { status: 'ready' })
    }

    if (task.environmentStrategy === 'ISOLATED') {
      void dispatchIsolatedTask(task, ctx)
    } else {
      void dispatchSharedTask(task, ctx)
    }
    dispatched++
  }

  return {
    dispatched,
    skippedBlocked: tasks.filter(t =>
      t.status === 'pending' && t.blockedBy.length > 0 &&
      !t.blockedBy.every(depId => tasks.find(d => d.id === depId)?.status === 'completed')
    ).length,
    atCapacity: false,
  }
}
