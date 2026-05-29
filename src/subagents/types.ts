export type SubagentType = 'implementation' | 'verification' | 'fork'

export type SubagentRunMode = 'sync' | 'background'

export type SubagentStatus = 'running' | 'completed' | 'failed' | 'interrupted'

export interface AgentToolInput {
  description: string
  prompt: string
  subagent_type?: SubagentType
  model?: string
  run_in_background?: boolean
  permission_mode?: 'readOnly' | 'acceptEdits'
}

export interface TaskNotification {
  taskId: string
  status: SubagentStatus
  summary: string
  result: string
}

export interface SubagentRecord {
  agentId: string
  sessionId: string
  subagentType: SubagentType
  status: SubagentStatus
  permissionMode: 'readOnly' | 'acceptEdits'
  model?: string
  runInBackground: boolean
  createdAt: number
  completedAt?: number
  taskNotification?: TaskNotification
}

export function generateAgentId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let id = 'agent-'
  for (let i = 0; i < 8; i++) {
    id += chars[Math.floor(Math.random() * chars.length)]
  }
  return id
}

export function formatTaskNotification(notification: TaskNotification): string {
  return [
    '<task-notification>',
    `  <task-id>${notification.taskId}</task-id>`,
    `  <status>${notification.status}</status>`,
    `  <summary>${notification.summary}</summary>`,
    `  <result>${notification.result}</result>`,
    '</task-notification>',
  ].join('\n')
}

const VALID_STATUSES: Set<string> = new Set([
  'running', 'completed', 'failed', 'interrupted',
])

export function parseTaskNotification(xml: string): TaskNotification | null {
  const taskIdMatch = xml.match(/<task-id>([^<]+)<\/task-id>/)
  const statusMatch = xml.match(/<status>([^<]+)<\/status>/)
  const summaryMatch = xml.match(/<summary>([^<]+)<\/summary>/)
  const resultMatch = xml.match(/<result>([\s\S]*?)<\/result>/)

  if (!taskIdMatch || !statusMatch || !summaryMatch || !resultMatch) return null

  const status = statusMatch[1].trim()
  if (!VALID_STATUSES.has(status)) return null

  return {
    taskId: taskIdMatch[1].trim(),
    status: status as SubagentStatus,
    summary: summaryMatch[1].trim(),
    result: resultMatch[1].trim(),
  }
}
