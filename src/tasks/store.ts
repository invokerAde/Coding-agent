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
