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

export interface MergeResult {
  ok: boolean
  conflicted: boolean
  summary: string
}

/** Merge a task branch into baseRef in the main project workspace. */
export async function mergeBranchIntoBase(
  sessionId: string,
  taskId: string,
  projectRoot: string,
  baseRef: string,
): Promise<MergeResult> {
  const branch = branchName(taskId, sessionId)

  // Validate branch exists
  try {
    await git(['rev-parse', '--verify', branch], projectRoot)
  } catch {
    return { ok: false, conflicted: false, summary: `Branch ${branch} does not exist.` }
  }

  // Checkout baseRef first
  try {
    await git(['checkout', baseRef], projectRoot)
  } catch {
    return { ok: false, conflicted: false, summary: `Cannot checkout ${baseRef}.` }
  }

  // Attempt merge
  try {
    const { stdout, stderr } = await git(
      ['merge', '--no-ff', branch, '-m', `Merge task ${taskId} branch ${branch}`],
      projectRoot,
    )
    return {
      ok: true,
      conflicted: false,
      summary: [stdout, stderr].filter(Boolean).join('\n').trim() || 'Merge succeeded.',
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)

    // Check if it's a merge conflict
    const conflictSummary = await getMergeConflictSummary(projectRoot)
    if (conflictSummary.length > 0) {
      return {
        ok: false,
        conflicted: true,
        summary: `Merge conflict in:\n${conflictSummary.join('\n')}`,
      }
    }

    return { ok: false, conflicted: false, summary: `Merge failed: ${msg}` }
  }
}

/** List files with merge conflicts via git diff --name-only --diff-filter=U. */
export async function getMergeConflictSummary(projectRoot: string): Promise<string[]> {
  try {
    const { stdout } = await git(
      ['diff', '--name-only', '--diff-filter=U'],
      projectRoot,
    )
    return stdout.trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/** Abort an in-progress merge, restoring the working tree state. */
export async function abortMerge(projectRoot: string): Promise<void> {
  try {
    await git(['merge', '--abort'], projectRoot)
  } catch {
    // No merge in progress
  }
}
