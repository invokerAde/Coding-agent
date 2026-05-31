// src/tasks/store.ts
import { mkdir, readFile, writeFile, appendFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { MINI_CODE_DIR } from '../config.js'
import { isEnoentError } from '../utils/errors.js'
import type { TaskNode, TaskEvent, TaskCreateInput } from './types.js'
import { TASKS_DIR_NAME } from './types.js'

function tasksDir(sessionId: string): string {
  return path.join(MINI_CODE_DIR, TASKS_DIR_NAME, sessionId)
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
