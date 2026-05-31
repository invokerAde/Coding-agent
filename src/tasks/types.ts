// src/tasks/types.ts

export type TaskStatus =
  | 'pending'
  | 'ready'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'blocked'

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
}

export type TaskEventType =
  | 'task_created'
  | 'task_started'
  | 'task_completed'
  | 'task_failed'
  | 'task_interrupted'
  | 'task_unblocked'
  | 'worktree_created'
  | 'worktree_retained'
  | 'task_retry_scheduled'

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
  baseRef?: string
  maxAttempts?: number
}

export const MAX_CONCURRENT = 3

export const TASKS_DIR_NAME = 'tasks'
export const WORKTREES_DIR_NAME = 'worktrees'
