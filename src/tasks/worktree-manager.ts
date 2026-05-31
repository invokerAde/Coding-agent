// src/tasks/worktree-manager.ts
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { MINI_CODE_DIR } from '../config.js'
import { WORKTREES_DIR_NAME } from './types.js'

const execFileAsync = promisify(execFile)

function worktreesRoot(sessionId: string): string {
  return path.join(MINI_CODE_DIR, WORKTREES_DIR_NAME, sessionId)
}

function branchName(taskId: string, sessionId: string): string {
  // Sanitize: replace non-alphanumeric chars with dash for git branch safety
  const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 30)
  const safeTask = taskId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 20)
  return `minicode/task-${safeSession}-${safeTask}`
}

async function git(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, { cwd })
}

export interface WorktreeInfo {
  taskId: string
  sessionId: string
  path: string
  branch: string
  baseRef: string
}
