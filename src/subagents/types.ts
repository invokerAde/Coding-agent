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

/** DAG-level side-chain entry for crash recovery with proper parentUuid linkage. */
export interface DagSideChainEntry {
  uuid: string
  parentUuid: string | null
  turnId: string
  role: 'tool_call' | 'tool_result'
  toolUseId: string
  toolName: string
  input?: unknown
  content?: string
  isError?: boolean
  timestamp: string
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

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function unescapeXml(s: string): string {
  return s
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
}

export function formatTaskNotification(notification: TaskNotification): string {
  return [
    '<task-notification>',
    `  <task-id>${escapeXml(notification.taskId)}</task-id>`,
    `  <status>${escapeXml(notification.status)}</status>`,
    `  <summary>${escapeXml(notification.summary)}</summary>`,
    `  <result>${escapeXml(notification.result)}</result>`,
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
    taskId: unescapeXml(taskIdMatch[1].trim()),
    status: unescapeXml(status) as SubagentStatus,
    summary: unescapeXml(summaryMatch[1].trim()),
    result: unescapeXml(resultMatch[1].trim()),
  }
}
