// src/tasks/store.ts
import { mkdir, readFile, writeFile, appendFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { isEnoentError } from '../utils/errors.js'
import type { TaskNode, TaskEvent, TaskCreateInput } from './types.js'
import { TASKS_DIR_NAME, TERMINAL_SUCCESS } from './types.js'

let _baseDir: string | null = null
let _workspaceRoot: string = process.cwd()

/** Set the workspace root directory. Tasks are stored under <workspace>/.mini-code/tasks/. */
export function setStoreWorkspace(workspaceRoot: string): void {
  _workspaceRoot = path.resolve(workspaceRoot)
}

export function setStoreBaseDir(dir: string): void {
  _baseDir = dir
}

export function resetStoreBaseDir(): void {
  _baseDir = null
}

function getBaseDir(): string {
  return _baseDir ?? path.join(_workspaceRoot, '.mini-code')
}

function tasksDir(sessionId: string): string {
  return path.join(getBaseDir(), TASKS_DIR_NAME, sessionId)
}

function taskFilePath(sessionId: string, taskId: string): string {
  return path.join(tasksDir(sessionId), `${taskId}.json`)
}

function eventsFilePath(sessionId: string): string {
  return path.join(tasksDir(sessionId), 'events.jsonl')
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

export async function appendTaskEvent(
  sessionId: string,
  event: TaskEvent,
): Promise<void> {
  const filePath = eventsFilePath(sessionId)
  await ensureDir(path.dirname(filePath))
  const line = JSON.stringify(event) + '\n'
  await appendFile(filePath, line, 'utf8')
}

export async function readTaskEvents(sessionId: string): Promise<TaskEvent[]> {
  const filePath = eventsFilePath(sessionId)
  try {
    const content = await readFile(filePath, 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)
    return lines.map(line => JSON.parse(line) as TaskEvent)
  } catch (err) {
    if (isEnoentError(err)) return []
    throw err
  }
}

export async function writeTask(
  sessionId: string,
  task: TaskNode,
): Promise<void> {
  const filePath = taskFilePath(sessionId, task.id)
  await ensureDir(path.dirname(filePath))
  await writeFile(filePath, JSON.stringify(task, null, 2), 'utf8')
}

export async function readTask(
  sessionId: string,
  taskId: string,
): Promise<TaskNode | null> {
  const filePath = taskFilePath(sessionId, taskId)
  try {
    const content = await readFile(filePath, 'utf8')
    return JSON.parse(content) as TaskNode
  } catch (err) {
    if (isEnoentError(err)) return null
    throw err
  }
}

export async function listTasks(sessionId: string): Promise<TaskNode[]> {
  try {
    const dir = tasksDir(sessionId)
    const entries = await readdir(dir)
    const taskFiles = entries.filter(e => e.endsWith('.json'))
    const tasks: TaskNode[] = []
    for (const file of taskFiles) {
      const task = await readTask(sessionId, file.replace('.json', ''))
      if (task) tasks.push(task)
    }
    return tasks
  } catch (err) {
    if (isEnoentError(err)) return []
    throw err
  }
}

export async function updateTask(
  sessionId: string,
  taskId: string,
  updates: Partial<TaskNode>,
): Promise<TaskNode | null> {
  const task = await readTask(sessionId, taskId)
  if (!task) return null
  const updated: TaskNode = {
    ...task,
    ...updates,
    updatedAt: new Date().toISOString(),
  }
  await writeTask(sessionId, updated)
  return updated
}

export function detectCycle(tasks: Map<string, TaskNode>): string[] | null {
  const inDegree = new Map<string, number>()
  const adjacency = new Map<string, string[]>()

  for (const [id, task] of tasks) {
    if (!inDegree.has(id)) inDegree.set(id, 0)
    if (!adjacency.has(id)) adjacency.set(id, [])
    for (const dep of task.blockedBy) {
      if (!adjacency.has(dep)) adjacency.set(dep, [])
      adjacency.get(dep)!.push(id)
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1)
    }
  }

  const queue: string[] = []
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id)
  }

  const sorted: string[] = []
  while (queue.length > 0) {
    const node = queue.shift()!
    sorted.push(node)
    for (const neighbor of adjacency.get(node) ?? []) {
      const newDeg = (inDegree.get(neighbor) ?? 1) - 1
      inDegree.set(neighbor, newDeg)
      if (newDeg === 0) queue.push(neighbor)
    }
  }

  if (sorted.length !== tasks.size) {
    const remaining = new Set(tasks.keys())
    for (const s of sorted) remaining.delete(s)
    return [...remaining]
  }
  return null
}

export interface DagValidationResult {
  ok: boolean
  errors: string[]
}

export function validateTaskBatch(
  inputs: TaskCreateInput[],
  existingTasks: Map<string, TaskNode>,
): DagValidationResult {
  const errors: string[] = []
  const allIds = new Set<string>()

  // Collect all IDs (existing + new)
  for (const id of existingTasks.keys()) allIds.add(id)
  for (const input of inputs) {
    if (allIds.has(input.id)) {
      errors.push(`Task "${input.id}" already exists`)
    }
    allIds.add(input.id)
  }

  // Validate dependencies exist
  for (const input of inputs) {
    for (const dep of input.blockedBy ?? []) {
      if (!allIds.has(dep)) {
        errors.push(`Task "${input.id}" depends on unknown task "${dep}"`)
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors }

  // Build temporary DAG with existing + new tasks
  const tempTasks = new Map<string, TaskNode>()
  for (const [id, task] of existingTasks) {
    tempTasks.set(id, task)
  }
  for (const input of inputs) {
    tempTasks.set(input.id, {
      id: input.id,
      subject: input.subject,
      description: input.description,
      status: 'pending',
      blockedBy: input.blockedBy ?? [],
      dependents: [],
      subagentType: input.subagentType ?? 'implementation',
      permissionMode: input.permissionMode ?? 'acceptEdits',
      environmentStrategy: input.environmentStrategy ?? 'ISOLATED',
      baseRef: input.baseRef ?? 'HEAD',
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as TaskNode)
  }

  const cycle = detectCycle(tempTasks)
  if (cycle) {
    errors.push(`Cycle detected involving tasks: ${cycle.join(', ')}`)
  }

  return { ok: errors.length === 0, errors }
}

export async function resolveDependents(
  sessionId: string,
  completedTaskId: string,
): Promise<string[]> {
  const tasks = await listTasks(sessionId)
  const taskMap = new Map(tasks.map(t => [t.id, t]))
  const unblocked: string[] = []

  for (const task of tasks) {
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'interrupted') continue

    const remaining = task.blockedBy.filter(dep => {
      const depTask = taskMap.get(dep)
      return depTask ? !TERMINAL_SUCCESS.has(depTask.status) : true
    })

    if (task.status === 'pending' && remaining.length === 0 && task.blockedBy.length > 0) {
      await updateTask(sessionId, task.id, {
        status: 'ready',
        blockedBy: remaining,
      })
      await appendTaskEvent(sessionId, {
        timestamp: new Date().toISOString(),
        type: 'task_unblocked',
        taskId: task.id,
        payload: { unblockedBy: completedTaskId },
      })
      unblocked.push(task.id)
    } else if (remaining.length !== task.blockedBy.length) {
      // Clean up completed deps for ready/in_progress/blocked tasks
      await updateTask(sessionId, task.id, { blockedBy: remaining })
    }
  }

  return unblocked
}

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'completed', 'failed', 'interrupted', 'blocked',
  'awaiting_merge', 'merged', 'merge_conflicted',
])

export async function blockDependents(
  sessionId: string,
  failedTaskId: string,
): Promise<void> {
  const tasks = await listTasks(sessionId)
  for (const task of tasks) {
    if (!task.blockedBy.includes(failedTaskId)) continue
    // Never overwrite terminal statuses or in_progress (already running)
    if (TERMINAL_STATUSES.has(task.status)) continue
    if (task.status === 'in_progress') continue
    if (task.status === 'blocked') continue
    // Block pending and ready dependents
    await updateTask(sessionId, task.id, { status: 'blocked' })
    await appendTaskEvent(sessionId, {
      timestamp: new Date().toISOString(),
      type: 'task_blocked',
      taskId: task.id,
      payload: { reason: `Dependency "${failedTaskId}" failed` },
    })
  }
}

export async function recoverInterruptedTasks(
  sessionId: string,
  opts?: { activeAgentIds?: Set<string> },
): Promise<TaskNode[]> {
  // Auto-query background registry if caller doesn't provide active agent IDs
  let activeIds = opts?.activeAgentIds
  if (!activeIds) {
    const { backgroundRegistry } = await import('../subagents/background-registry.js')
    activeIds = new Set(
      backgroundRegistry
        .listBySession(sessionId)
        .filter(t => t.status === 'running')
        .map(t => t.agentId)
    )
  }

  const tasks = await listTasks(sessionId)
  const interrupted: TaskNode[] = []

  for (const task of tasks) {
    if (task.status !== 'in_progress' && task.status !== 'merge_in_progress') continue
    // Skip tasks whose subagent is still running (has active background registry entry)
    if (task.status === 'in_progress' && task.agentId && activeIds.has(task.agentId)) continue
    task.status = 'interrupted'
    task.updatedAt = new Date().toISOString()
    await writeTask(sessionId, task)
    await appendTaskEvent(sessionId, {
      timestamp: new Date().toISOString(),
      type: 'task_interrupted',
      taskId: task.id,
      payload: { reason: 'Process restart — in_progress task recovered as interrupted' },
    })
    interrupted.push(task)
  }

  return interrupted
}

/** Rebuild all tasks' `dependents` fields from `blockedBy` (derived index). */
export async function rebuildDependents(sessionId: string): Promise<void> {
  const tasks = await listTasks(sessionId)

  // Clear all dependents
  for (const task of tasks) {
    task.dependents = []
  }

  // Populate: for each task, add it to each blocker's dependents
  for (const task of tasks) {
    for (const blockerId of task.blockedBy) {
      const blocker = tasks.find(t => t.id === blockerId)
      if (blocker) {
        blocker.dependents.push(task.id)
      }
    }
  }

  // Persist all
  for (const task of tasks) {
    await writeTask(sessionId, task)
  }
}
