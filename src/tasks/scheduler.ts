// src/tasks/scheduler.ts
import { createSubagentRuntime, type CreateSubagentRuntimeArgs, type SubagentRunResult } from '../subagents/runtime.js'
import { generateAgentId } from '../subagents/types.js'
import { backgroundRegistry } from '../subagents/background-registry.js'
import type { TaskNode } from './types.js'
import { MAX_CONCURRENT, TERMINAL_SUCCESS } from './types.js'
import { listTasks, readTask, updateTask, appendTaskEvent, resolveDependents, blockDependents } from './store.js'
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

/** Dispatch an already-claimed ISOLATED task. Does NOT set in_progress — caller did that. */
async function dispatchIsolatedTask(
  task: TaskNode,
  ctx: SchedulerContext,
  agentId: string,
  taskAbortController: AbortController,
): Promise<void> {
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
    // Auto-trust worktree for edits so subagents don't need approval in non-TTY mode
    ctx.permissions?.addTrustedEditDirectory(worktreePath)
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
        status: 'awaiting_merge',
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
      // ISOLATED tasks do NOT resolve dependents here — they wait for merge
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

/** Dispatch an already-claimed SHARED task. Does NOT set in_progress — caller did that. */
async function dispatchSharedTask(
  task: TaskNode,
  ctx: SchedulerContext,
  agentId: string,
  taskAbortController: AbortController,
): Promise<void> {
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

export async function scanAndDispatch(
  ctx: SchedulerContext,
  opts?: { sync?: boolean },
): Promise<{
  dispatched: number
  skippedBlocked: number
  atCapacity: boolean
}> {
  const sync = opts?.sync ?? false
  const tasks = await listTasks(ctx.sessionId)
  const inProgress = countInProgress(tasks)

  if (inProgress >= MAX_CONCURRENT) {
    return { dispatched: 0, skippedBlocked: 0, atCapacity: true }
  }

  // Pool task ID → status for dependency checking
  const taskMap = new Map(tasks.map(t => [t.id, t]))

  const candidates = tasks.filter(t => {
    if (t.status !== 'ready' && t.status !== 'pending') return false
    if (t.status === 'pending') {
      const allBlockersCompleted = t.blockedBy.every(depId => {
        const dep = taskMap.get(depId)
        return dep ? TERMINAL_SUCCESS.has(dep.status) : false
      })
      return allBlockersCompleted
    }
    return true
  })

  candidates.sort((a, b) => {
    if (a.environmentStrategy !== b.environmentStrategy) {
      return a.environmentStrategy === 'ISOLATED' ? -1 : 1
    }
    return a.createdAt.localeCompare(b.createdAt)
  })

  let dispatched = 0

  for (const candidate of candidates) {
    if (inProgress + dispatched >= MAX_CONCURRENT) break

    // ── Atomic claim: re-read, validate, write in_progress ──
    const fresh = await readTask(ctx.sessionId, candidate.id)
    if (!fresh) continue
    if (fresh.status !== 'ready' && fresh.status !== 'pending') continue

    // Re-validate deps for pending tasks
    if (fresh.status === 'pending') {
      const latestTasks = await listTasks(ctx.sessionId)
      const latestMap = new Map(latestTasks.map(t => [t.id, t]))
      const allCompleted = fresh.blockedBy.every(depId => {
        const dep = latestMap.get(depId)
        return dep?.status === 'completed'
      })
      if (!allCompleted) continue
    }

    const agentId = generateAgentId()
    const taskAbortController = new AbortController()

    // Persist claim before dispatch
    await updateTask(ctx.sessionId, fresh.id, {
      status: 'in_progress',
      agentId,
    })
    await appendTaskEvent(ctx.sessionId, {
      timestamp: new Date().toISOString(),
      type: 'task_started',
      taskId: fresh.id,
      payload: { agentId },
    })

    // Register in background registry for abort/lookup
    backgroundRegistry.register({
      agentId,
      sessionId: ctx.sessionId,
      description: fresh.subject,
      subagentType: fresh.subagentType,
      permissionMode: fresh.permissionMode,
      status: 'running',
      startedAt: Date.now(),
      abortController: taskAbortController,
    })

    // Fire-and-forget dispatch (task already claimed)
    if (fresh.environmentStrategy === 'ISOLATED') {
      void dispatchIsolatedTask(fresh, ctx, agentId, taskAbortController)
    } else {
      void dispatchSharedTask(fresh, ctx, agentId, taskAbortController)
    }
    dispatched++
  }

  // Wait for dispatched tasks to finish in sync mode (e.g. task_create_batch).
  // Re-dispatches newly unblocked tasks so chained dependencies complete in one call.
  if (sync) {
    const MAX_SYNC_WAIT = 300 // 10 minutes (300 x 2s polls)
    let waited = 0
    while (waited < MAX_SYNC_WAIT) {
      await new Promise(r => setTimeout(r, 2000))
      waited++
      const current = await listTasks(ctx.sessionId)
      const taskMap = new Map(current.map(t => [t.id, t]))
      const running = current.filter(t => t.status === 'in_progress')
      const ready = current.filter(t => t.status === 'ready')
      // Pending tasks whose blockers COULD become satisfied (in_progress deps may complete)
      const dispatchable = current.filter(t => {
        if (t.status !== 'pending') return false
        return t.blockedBy.every(depId => {
          const dep = taskMap.get(depId)
          if (!dep) return false
          return dep.status === 'in_progress' || TERMINAL_SUCCESS.has(dep.status)
        })
      })
      // Pending tasks stuck waiting for human action (awaiting_merge / merge_conflicted)
      const stuck = current.filter(t => {
        if (t.status !== 'pending') return false
        return t.blockedBy.some(depId => {
          const dep = taskMap.get(depId)
          return dep?.status === 'awaiting_merge' || dep?.status === 'merge_conflicted'
        })
      })

      // Stop if nothing running and nothing actionable
      if (running.length === 0 && ready.length === 0 && dispatchable.length === 0) break

      // Re-dispatch newly unblocked or dispatchable tasks
      if ((ready.length > 0 || dispatchable.length > 0) && running.length < MAX_CONCURRENT) {
        await scanAndDispatch(ctx)
        dispatched += ready.length
      }

      // All non-failed tasks are terminal
      const alive = current.filter(t => t.status !== 'failed' && t.status !== 'blocked')
      if (alive.every(t => t.status !== 'in_progress' && t.status !== 'ready' && t.status !== 'pending')) break
    }
  }

  // Re-read tasks for skipped-blocked count (deps may have changed)
  const finalTasks = await listTasks(ctx.sessionId)
  const finalMap = new Map(finalTasks.map(t => [t.id, t]))

  return {
    dispatched,
    skippedBlocked: finalTasks.filter(t => {
      if (t.status !== 'pending') return false
      if (t.blockedBy.length === 0) return false
      return !t.blockedBy.every(depId => finalMap.get(depId)?.status === 'completed')
    }).length,
    atCapacity: false,
  }
}
