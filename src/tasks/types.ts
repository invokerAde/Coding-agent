// src/tasks/types.ts

export type TaskStatus =
  | 'pending'
  | 'ready'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'blocked'
  // ── Merge lifecycle (ISOLATED tasks only) ──
  | 'awaiting_merge'
  | 'merge_in_progress'
  | 'merge_conflicted'
  | 'merged'

/** Statuses that are considered terminal success for dependency resolution. */
export const TERMINAL_SUCCESS: Set<TaskStatus> = new Set(['completed', 'merged'])

export type EnvironmentStrategy = 'SHARED' | 'ISOLATED'

export type SubagentType = 'implementation' | 'verification' | 'fork'

export interface TaskNode {
  id: string
  subject: string
  description: string
  status: TaskStatus
  blockedBy: string[]
  dependents: string[]
  owner?: string
  subagentType: SubagentType
  permissionMode: 'readOnly' | 'acceptEdits'
  environmentStrategy: EnvironmentStrategy
  baseRef: string
  worktree?: string
  branchName?: string
  agentId?: string
  attempts: number
  maxAttempts: number
  createdAt: string
  updatedAt: string
  resultSummary?: string
  result?: string
  error?: string
  /** Merge error details (merge_conflicted / merge_failed). */
  mergeError?: string
  /** ISO timestamp of successful merge. */
  mergedAt?: string
}

export type TaskEventType =
  | 'task_created'
  | 'task_started'
  | 'task_completed'
  | 'task_failed'
  | 'task_interrupted'
  | 'task_blocked'
  | 'task_unblocked'
  | 'worktree_created'
  | 'worktree_retained'
  | 'worktree_removed'
  | 'task_retry_scheduled'
  | 'merge_requested'
  | 'merge_started'
  | 'merge_succeeded'
  | 'merge_conflicted'
  | 'merge_failed'

export interface TaskEvent {
  timestamp: string
  type: TaskEventType
  taskId: string
  payload?: Record<string, unknown>
}

export interface TaskCreateInput {
  id: string
  subject: string
  description: string
  blockedBy?: string[]
  subagentType?: SubagentType
  permissionMode?: 'readOnly' | 'acceptEdits'
  environmentStrategy?: EnvironmentStrategy
  baseRef?: string
  maxAttempts?: number
}

export interface TaskUpdateInput {
  id: string
  subject?: string
  description?: string
  blockedBy?: string[]
  environmentStrategy?: EnvironmentStrategy
  permissionMode?: 'readOnly' | 'acceptEdits'
  baseRef?: string
  maxAttempts?: number
  /** Allow manual status changes for recovery (e.g. blocked → ready). */
  status?: TaskStatus
}

export const MAX_CONCURRENT = 3

export const TASKS_DIR_NAME = 'tasks'
export const WORKTREES_DIR_NAME = 'worktrees'
