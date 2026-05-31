import type { SubagentType, SubagentStatus, TaskNotification } from './types.js'

export interface BackgroundSubagentTask {
  agentId: string
  sessionId: string
  description: string
  subagentType: SubagentType
  permissionMode: 'readOnly' | 'acceptEdits'
  status: SubagentStatus
  startedAt: number
  completedAt?: number
  notification?: TaskNotification
  /** Task-level abort controller — survives parent turn abort for scheduler-managed tasks. */
  abortController?: AbortController
}

export class BackgroundRegistry {
  private tasks = new Map<string, BackgroundSubagentTask>()

  register(task: BackgroundSubagentTask): void {
    // Preserve abortController from an existing entry if the new one doesn't provide it.
    // This prevents the subagent runtime from overwriting the scheduler's abortController.
    if (!task.abortController) {
      const existing = this.tasks.get(task.agentId)
      if (existing?.abortController) {
        task.abortController = existing.abortController
      }
    }
    this.tasks.set(task.agentId, task)
  }

  update(
    agentId: string,
    status: SubagentStatus,
    notification?: TaskNotification,
  ): void {
    const task = this.tasks.get(agentId)
    if (!task) return
    task.status = status
    if (status !== 'running') {
      task.completedAt = Date.now()
    }
    if (notification) {
      task.notification = notification
    }
  }

  get(agentId: string): BackgroundSubagentTask | undefined {
    return this.tasks.get(agentId)
  }

  listBySession(sessionId: string): BackgroundSubagentTask[] {
    const result: BackgroundSubagentTask[] = []
    for (const task of this.tasks.values()) {
      if (task.sessionId === sessionId) {
        result.push(task)
      }
    }
    return result
  }

  summaryBySession(sessionId: string): {
    running: number
    completed: number
    failed: number
    interrupted: number
    recent: Array<{ agentId: string; description: string; status: SubagentStatus }>
  } {
    const tasks = this.listBySession(sessionId)
    const running = tasks.filter(t => t.status === 'running').length
    const completed = tasks.filter(t => t.status === 'completed').length
    const failed = tasks.filter(t => t.status === 'failed').length
    const interrupted = tasks.filter(t => t.status === 'interrupted').length

    const recent = tasks
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 10)
      .map(t => ({
        agentId: t.agentId,
        description: t.description,
        status: t.status,
      }))

    return { running, completed, failed, interrupted, recent }
  }

  abortTask(agentId: string): void {
    const task = this.tasks.get(agentId)
    if (task?.abortController) {
      task.abortController.abort()
    }
  }

  remove(agentId: string): void {
    this.tasks.delete(agentId)
  }
}

/** Singleton shared across the process lifetime. */
export const backgroundRegistry = new BackgroundRegistry()
