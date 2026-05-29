import { mkdir, appendFile, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { MINI_CODE_DIR } from '../config.js'
import { isEnoentError } from '../utils/errors.js'
import type { ChatMessage } from '../types.js'
import type { SubagentStatus, TaskNotification, SubagentRecord, DagSideChainEntry } from './types.js'
import { generateAgentId } from './types.js'

const SUBAGENTS_DIR_NAME = 'subagents'

function subagentsDir(cwd: string): string {
  const projectName = cwd.replace(/[/\\:]+/g, '-').replace(/^-+/, '')
  return path.join(MINI_CODE_DIR, SUBAGENTS_DIR_NAME, projectName)
}

function agentLogPath(cwd: string, sessionId: string, agentId: string): string {
  return path.join(subagentsDir(cwd), sessionId, `${agentId}.jsonl`)
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

interface AgentLogEntry {
  timestamp: string
  type: 'message' | 'meta'
  message?: ChatMessage
  metaType?: 'record' | 'status' | 'notification_consumed'
  payload?: Record<string, unknown>
}

/** Append a line to the agent's side-chain JSONL log. */
export async function appendAgentLogEntry(
  cwd: string,
  sessionId: string,
  agentId: string,
  entry: AgentLogEntry,
): Promise<void> {
  const filePath = agentLogPath(cwd, sessionId, agentId)
  await ensureDir(path.dirname(filePath))
  const line = JSON.stringify(entry) + '\n'
  await appendFile(filePath, line, 'utf8')
}

/** Write the agent record as a record meta entry. */
export async function writeAgentRecord(
  cwd: string,
  sessionId: string,
  record: SubagentRecord,
): Promise<void> {
  await appendAgentLogEntry(cwd, sessionId, record.agentId, {
    timestamp: new Date().toISOString(),
    type: 'meta',
    metaType: 'record',
    payload: record as unknown as Record<string, unknown>,
  })
}

/** Write the agent record as a status meta entry. */
export async function writeAgentStatus(
  cwd: string,
  sessionId: string,
  agentId: string,
  status: SubagentStatus,
  taskNotification?: TaskNotification,
): Promise<void> {
  await appendAgentLogEntry(cwd, sessionId, agentId, {
    timestamp: new Date().toISOString(),
    type: 'meta',
    metaType: 'status',
    payload: { status, notification: taskNotification ?? null },
  })
}

/** Mark a notification as consumed so it won't be re-injected on resume. */
export async function markAgentNotificationConsumed(
  cwd: string,
  sessionId: string,
  agentId: string,
): Promise<void> {
  await appendAgentLogEntry(cwd, sessionId, agentId, {
    timestamp: new Date().toISOString(),
    type: 'meta',
    metaType: 'notification_consumed',
    payload: {},
  })
}

/** Append a chain of session messages to the agent log. */
export async function appendAgentMessages(
  cwd: string,
  sessionId: string,
  agentId: string,
  messages: ChatMessage[],
): Promise<void> {
  for (const msg of messages) {
    await appendAgentLogEntry(cwd, sessionId, agentId, {
      timestamp: new Date().toISOString(),
      type: 'message',
      message: msg,
    })
  }
}

interface ReadAgentLogResult {
  record: SubagentRecord | null
  messages: ChatMessage[]
  lastNotification: TaskNotification | null
  lastMessageEntry: AgentLogEntry | null
  consumed: boolean
}

/** Read an agent's side-chain log back into structured data. */
export async function readAgentLog(
  cwd: string,
  sessionId: string,
  agentId: string,
): Promise<ReadAgentLogResult> {
  const filePath = agentLogPath(cwd, sessionId, agentId)

  let rawText: string
  try {
    rawText = await readFile(filePath, 'utf8')
  } catch (error) {
    if (isEnoentError(error)) {
      return { record: null, messages: [], lastNotification: null, lastMessageEntry: null, consumed: false }
    }
    throw error
  }

  const lines = rawText.split('\n').filter(l => l.trim().length > 0)
  const messages: ChatMessage[] = []
  let lastNotification: TaskNotification | null = null
  let lastMessageEntry: AgentLogEntry | null = null
  let record: SubagentRecord | null = null
  let consumed = false

  for (const line of lines) {
    let entry: AgentLogEntry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }

    if (entry.type === 'message' && entry.message) {
      messages.push(entry.message)
      lastMessageEntry = entry
    } else if (entry.type === 'meta') {
      if (entry.metaType === 'record' && entry.payload) {
        record = entry.payload as unknown as SubagentRecord
      }
      if (entry.metaType === 'status' && entry.payload) {
        if (record) {
          record.status = (entry.payload.status as SubagentStatus) ?? record.status
          record.completedAt = new Date(entry.timestamp).getTime()
        }
        if (entry.payload.notification) {
          lastNotification = entry.payload.notification as TaskNotification
          if (record && lastNotification) {
            record.taskNotification = lastNotification
          }
        }
      }
      if (entry.metaType === 'notification_consumed') {
        consumed = true
      }
    }
  }

  return { record, messages, lastNotification, lastMessageEntry, consumed }
}

interface ScanResult {
  agentId: string
  status: SubagentStatus
  notification: TaskNotification | null
  hasUnclosedToolCall: boolean
  consumed: boolean
}

/** Scan all agent logs for a session and return status summaries. */
export async function scanAgentLogs(
  cwd: string,
  sessionId: string,
): Promise<ScanResult[]> {
  const dir = path.join(subagentsDir(cwd), sessionId)
  let entries: { name: string }[]
  try {
    entries = (await readdir(dir, { withFileTypes: true }))
      .filter(d => d.isFile() && d.name.startsWith('agent-') && d.name.endsWith('.jsonl'))
      .map(d => ({ name: d.name }))
  } catch (error) {
    if (isEnoentError(error)) return []
    throw error
  }

  const results: ScanResult[] = []
  for (const entry of entries) {
    const agentId = entry.name.replace('.jsonl', '')
    const log = await readAgentLog(cwd, sessionId, agentId)

    let hasUnclosedToolCall = false
    if (log.lastMessageEntry?.message?.role === 'assistant_tool_call') {
      hasUnclosedToolCall = true
    }

    results.push({
      agentId,
      status: log.record?.status ?? 'running',
      notification: log.lastNotification,
      hasUnclosedToolCall,
      consumed: log.consumed,
    })
  }

  return results
}

/** Check if side-chain has an unclosed tool call (for crash healing). */
export async function hasUnclosedToolCall(
  cwd: string,
  sessionId: string,
  agentId: string,
): Promise<boolean> {
  const log = await readAgentLog(cwd, sessionId, agentId)
  return log.lastMessageEntry?.message?.role === 'assistant_tool_call'
}

// ── DAG-Level Side-Chain Entries ──

/** Append a DAG entry to the agent's side-chain log. */
export async function appendDagEntry(
  cwd: string,
  sessionId: string,
  agentId: string,
  entry: DagSideChainEntry,
): Promise<void> {
  await appendAgentLogEntry(cwd, sessionId, agentId, {
    timestamp: entry.timestamp,
    type: 'meta',
    metaType: 'status',
    payload: { dagEntry: entry as unknown as Record<string, unknown> },
  })
}

/** Read DAG entries from the side-chain log. */
export async function readDagEntries(
  cwd: string,
  sessionId: string,
  agentId: string,
): Promise<{ entries: DagSideChainEntry[]; lastEntry: DagSideChainEntry | null }> {
  const log = await readAgentLog(cwd, sessionId, agentId)
  const entries: DagSideChainEntry[] = []
  let lastEntry: DagSideChainEntry | null = null

  const filePath = agentLogPath(cwd, sessionId, agentId)
  let rawText: string
  try {
    rawText = await readFile(filePath, 'utf8')
  } catch {
    return { entries: [], lastEntry: null }
  }

  const lines = rawText.split('\n').filter(l => l.trim().length > 0)
  for (const line of lines) {
    let entry: AgentLogEntry & { payload?: { dagEntry?: Record<string, unknown> } }
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry.type === 'meta' && entry.payload?.dagEntry) {
      const dagEntry = entry.payload.dagEntry as unknown as DagSideChainEntry
      entries.push(dagEntry)
      lastEntry = dagEntry
    }
  }

  return { entries, lastEntry }
}

/** Check if the last DAG entry is an unclosed tool_call. */
export async function lastUnclosedDagEntry(
  cwd: string,
  sessionId: string,
  agentId: string,
): Promise<DagSideChainEntry | null> {
  const { lastEntry } = await readDagEntries(cwd, sessionId, agentId)
  if (lastEntry && lastEntry.role === 'tool_call') {
    return lastEntry
  }
  return null
}
