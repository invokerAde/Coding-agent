// src/tasks/worktree-manager.ts
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { WORKTREES_DIR_NAME } from './types.js'

const execFileAsync = promisify(execFile)

function worktreesRoot(sessionId: string, projectRoot: string): string {
  return path.join(projectRoot, '.mini-code', WORKTREES_DIR_NAME, sessionId)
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

export async function createWorktree(
  sessionId: string,
  taskId: string,
  projectRoot: string,
  baseRef: string,
): Promise<{ worktreePath: string; branch: string }> {
  const branch = branchName(taskId, sessionId)
  const wtPath = path.join(worktreesRoot(sessionId, projectRoot), taskId)

  // Create the branch based on baseRef
  await git(['branch', branch, baseRef], projectRoot)

  // Create the worktree
  await git(['worktree', 'add', wtPath, branch], projectRoot)

  return { worktreePath: wtPath, branch }
}

export async function listWorktrees(
  projectRoot: string,
): Promise<string[]> {
  try {
    const { stdout } = await git(['worktree', 'list', '--porcelain'], projectRoot)
    const paths: string[] = []
    for (const line of stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        paths.push(line.slice('worktree '.length))
      }
    }
    return paths
  } catch {
    return []
  }
}

export async function removeWorktree(
  sessionId: string,
  taskId: string,
  projectRoot: string,
): Promise<void> {
  const wtPath = path.join(worktreesRoot(sessionId, projectRoot), taskId)
  const branch = branchName(taskId, sessionId)

  try {
    await git(['worktree', 'remove', wtPath, '--force'], projectRoot)
  } catch {
    // Worktree may already be removed
  }

  try {
    await git(['branch', '-D', branch], projectRoot)
  } catch {
    // Branch may already be deleted
  }
}
