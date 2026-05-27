import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  unlink,
} from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { MINI_CODE_PROJECTS_DIR } from './config.js'
import type {
  ChatMessage,
  CircuitBreakerState,
  MessageEntryRole,
  MessageEntry,
  MetaType,
  MetadataEntry,
  SessionEntry,
  DagSessionState,
  DagResumeResult,
} from './types.js'
import type { AutoCompactPipelineResult } from './compact/auto-compact-pipeline.js'

// ── DAG Session Persistence Utilities ──

export function generateTurnId(): string {
  return randomUUID()
}

export function generateEntryUuid(): string {
  return randomUUID()
}

export function createMessageEntry(params: {
  sessionId: string
  cwd: string
  parentUuid: string | null
  turnId: string
  role: MessageEntryRole
  message: ChatMessage
  logicalParentUuid?: string | null
  isCompactBoundary?: boolean
}): MessageEntry {
  return {
    entryKind: 'message',
    uuid: generateEntryUuid(),
    sessionId: params.sessionId,
    cwd: params.cwd,
    timestamp: new Date().toISOString(),
    parentUuid: params.parentUuid,
    logicalParentUuid: params.logicalParentUuid ?? null,
    turnId: params.turnId,
    role: params.role,
    message: params.message,
    isCompactBoundary: params.isCompactBoundary,
  }
}

export function createMetadataEntry(params: {
  sessionId: string
  cwd: string
  parentUuid: string | null
  metaType: MetaType
  payload: Record<string, unknown>
}): MetadataEntry {
  return {
    entryKind: 'meta',
    uuid: generateEntryUuid(),
    sessionId: params.sessionId,
    cwd: params.cwd,
    timestamp: new Date().toISOString(),
    parentUuid: params.parentUuid,
    metaType: params.metaType,
    payload: params.payload,
  }
}

export function serializeEntry(entry: SessionEntry): string {
  return JSON.stringify(entry)
}

export function parseEntry(line: string): SessionEntry | null {
  try {
    const parsed = JSON.parse(line) as SessionEntry
    if (!parsed.entryKind || !parsed.uuid || !parsed.sessionId) return null
    return parsed
  } catch {
    return null
  }
}

async function readLastEntryUuid(filePath: string): Promise<string | null> {
  try {
    const content = await readFile(filePath, 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)
    if (lines.length === 0) return null
    const entry = parseEntry(lines[lines.length - 1]!)
    return entry?.uuid ?? null
  } catch {
    return null
  }
}

export async function appendEntry(
  cwd: string,
  sessionId: string,
  entry: SessionEntry,
): Promise<void> {
  const dir = projectDir(cwd)
  const filePath = sessionFilePath(cwd, sessionId)
  await mkdir(dir, { recursive: true })
  await appendFile(filePath, serializeEntry(entry) + '\n', 'utf8')
}

export async function appendMessageEntry(
  cwd: string,
  sessionId: string,
  params: {
    parentUuid: string | null
    turnId: string
    role: MessageEntryRole
    message: ChatMessage
    logicalParentUuid?: string | null
    isCompactBoundary?: boolean
  },
): Promise<string> {
  const entry = createMessageEntry({
    sessionId,
    cwd,
    ...params,
  })
  await appendEntry(cwd, sessionId, entry)
  return entry.uuid
}

export async function appendMetadataEntry(
  cwd: string,
  sessionId: string,
  params: {
    parentUuid: string | null
    metaType: MetaType
    payload: Record<string, unknown>
  },
): Promise<string> {
  const entry = createMetadataEntry({
    sessionId,
    cwd,
    parentUuid: params.parentUuid,
    metaType: params.metaType,
    payload: params.payload,
  })
  await appendEntry(cwd, sessionId, entry)
  return entry.uuid
}

const MAX_TITLE_LENGTH = 60

// Legacy event types that signal an old-format session
const LEGACY_EVENT_TYPES = new Set([
  'compact_boundary',
  'snip',
  'collapse',
])

type EventType = 'system' | 'user' | 'assistant' | 'thinking' | 'progress' | 'tool_call' | 'tool_result' | 'context_compacted' | 'context_summary_message' | 'state_reinjected' | 'tool_result_cleared' | 'dehydrated_placeholder' | 'compact_circuit_breaker_opened' | 'compact_circuit_breaker_reset' | 'rename'

type SessionEvent = {
  type: EventType
  message?: ChatMessage
  uuid: string
  timestamp: string
  sessionId: string
  cwd: string
  parentUuid: string | null
  logicalParentUuid?: string | null
  subtype?: string
  compactMetadata?: { trigger: string; preTokens: number; postTokens: number }
  title?: string
}

function projectDirName(cwd: string): string {
  return cwd.replace(/[/\\:]+/g, '-').replace(/^-+/, '')
}

function projectDir(cwd: string): string {
  return path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
}

function sessionFilePath(cwd: string, sessionId: string): string {
  return path.join(projectDir(cwd), `${sessionId}.jsonl`)
}

function roleToType(role: string): EventType {
  switch (role) {
    case 'system': return 'system'
    case 'user': return 'user'
    case 'assistant': return 'assistant'
    case 'assistant_thinking': return 'thinking'
    case 'assistant_progress': return 'progress'
    case 'assistant_tool_call': return 'tool_call'
    case 'tool_result': return 'tool_result'
    case 'context_summary': return 'context_summary_message'
    case 'state_reinjection': return 'state_reinjected'
    case 'dehydrated_placeholder': return 'dehydrated_placeholder'
    case 'media_placeholder': return 'dehydrated_placeholder'
    default: return 'user'
  }
}

function ensureMessageId(message: ChatMessage): string {
  if (message.id) return message.id
  message.id = randomUUID()
  return message.id
}

function wrapEvent(message: ChatMessage, sessionId: string, cwd: string, parentUuid: string | null): string {
  const uuid = ensureMessageId(message)
  const event: SessionEvent = {
    type: roleToType(message.role),
    message,
    uuid,
    timestamp: new Date().toISOString(),
    sessionId,
    cwd,
    parentUuid,
  }
  return JSON.stringify(event)
}

function parseEvent(line: string): SessionEvent | null {
  try {
    return JSON.parse(line) as SessionEvent
  } catch {
    return null
  }
}

function unwrapMessage(event: SessionEvent): ChatMessage | null {
  if (event.message) {
    return {
      ...event.message,
      id: event.uuid,
    } as ChatMessage
  }
  return null
}

function extractTitleFromEvents(lines: string[]): string | undefined {
  let renameTitle: string | undefined
  for (const line of lines) {
    const event = parseEvent(line)
    if (event?.type === 'rename' && typeof event.title === 'string') {
      renameTitle = event.title
    }
  }
  if (renameTitle) return renameTitle

  for (const line of lines) {
    const event = parseEvent(line)
    if (!event || event.type !== 'user') continue
    const content = (event.message as { content?: unknown } | null)?.content
    if (typeof content !== 'string' || !content.trim()) continue
    const text = content.trim()
    return text.length > MAX_TITLE_LENGTH ? text.slice(0, MAX_TITLE_LENGTH) + '...' : text
  }
  return undefined
}

function hasLegacyEvents(lines: string[]): boolean {
  for (const line of lines) {
    const event = parseEvent(line)
    if (event && LEGACY_EVENT_TYPES.has(event.type)) return true
    // Old-style 'summary' event type with subtype
    if (event?.type === 'summary' as string) return true
  }
  return false
}

async function readLastEventUuid(filePath: string): Promise<string | null> {
  try {
    const content = await readFile(filePath, 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)
    if (lines.length === 0) return null
    const event = parseEvent(lines[lines.length - 1]!)
    return event?.uuid ?? null
  } catch {
    return null
  }
}

async function readExistingEventUuids(filePath: string): Promise<Set<string>> {
  try {
    const content = await readFile(filePath, 'utf8')
    const ids = new Set<string>()
    for (const line of content.trim().split('\n').filter(Boolean)) {
      const event = parseEvent(line)
      if (event?.uuid) {
        ids.add(event.uuid)
      }
    }
    return ids
  } catch {
    return new Set()
  }
}

/**
 * @deprecated Use appendMessageEntry() for DAG-based persistence.
 */
export async function saveSession(
  cwd: string,
  sessionId: string,
  messages: ChatMessage[],
  alreadySavedCount: number = 0,
): Promise<void> {
  const dir = projectDir(cwd)
  const filePath = sessionFilePath(cwd, sessionId)
  await mkdir(dir, { recursive: true })

  const existingIds = await readExistingEventUuids(filePath)
  const nonSystemMessages = messages.slice(1)
  const toSave = nonSystemMessages.filter((message, index) => {
    if (message.id && existingIds.has(message.id)) {
      return false
    }
    if (message.id && !existingIds.has(message.id)) {
      return true
    }
    return index >= alreadySavedCount
  })
  if (toSave.length === 0) return

  let parentUuid = await readLastEventUuid(filePath)
  const lines: string[] = []
  for (const m of toSave) {
    const line = wrapEvent(m, sessionId, cwd, parentUuid)
    const parsed = JSON.parse(line) as SessionEvent
    parentUuid = parsed.uuid
    lines.push(line)
  }
  await appendFile(filePath, lines.join('\n') + '\n', 'utf8')
}

/**
 * Write a breaker boundary event independently of compaction success/failure.
 * Used by both auto-compact failure (opened) and manual compact success (reset).
 */
export async function appendBreakerEvent(
  cwd: string,
  sessionId: string,
  eventType: 'compact_circuit_breaker_opened' | 'compact_circuit_breaker_reset',
): Promise<void> {
  const dir = projectDir(cwd)
  const filePath = sessionFilePath(cwd, sessionId)
  await mkdir(dir, { recursive: true })

  const lastUuid = await readLastEventUuid(filePath)
  const event: SessionEvent = {
    type: eventType,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId,
    cwd,
    parentUuid: lastUuid,
  }
  await appendFile(filePath, JSON.stringify(event) + '\n', 'utf8')
}

/**
 * Write compaction events using the new event model.
 * Writes context_compacted, state_reinjected, context_summary_message, and tail events to the session log.
 */
export async function appendCompactionEvents(
  cwd: string,
  sessionId: string,
  result: AutoCompactPipelineResult,
): Promise<void> {
  const dir = projectDir(cwd)
  const filePath = sessionFilePath(cwd, sessionId)
  await mkdir(dir, { recursive: true })

  const lastUuid = await readLastEventUuid(filePath)
  const now = new Date().toISOString()
  let parentUuid = lastUuid

  // 1. context_compacted event
  const compactedEvent: SessionEvent = {
    type: 'context_compacted',
    uuid: randomUUID(),
    timestamp: now,
    sessionId,
    cwd,
    parentUuid,
    compactMetadata: {
      trigger: result.trigger,
      preTokens: result.tokensBefore,
      postTokens: result.tokensAfter,
    },
  }
  parentUuid = compactedEvent.uuid

  const allLines: string[] = [JSON.stringify(compactedEvent)]

  // 2. state_reinjected event
  const reinjectedEvent: SessionEvent = {
    type: 'state_reinjected',
    uuid: randomUUID(),
    timestamp: now,
    sessionId,
    cwd,
    parentUuid,
    message: result.stateReinjection,
  }
  parentUuid = reinjectedEvent.uuid
  allLines.push(JSON.stringify(reinjectedEvent))

  // 3. context_summary message event (real message, not fake user)
  const summaryLine = wrapEvent(result.summary, sessionId, cwd, parentUuid)
  const summaryParsed = JSON.parse(summaryLine) as SessionEvent
  parentUuid = summaryParsed.uuid
  allLines.push(summaryLine)

  // 4. Retained L4 tail messages
  // result.messages = [summary, reinjection, ...retainedL4Tail]
  const retainedTail = result.messages.slice(2)
  for (const msg of retainedTail) {
    const line = wrapEvent(msg, sessionId, cwd, parentUuid)
    const parsed = JSON.parse(line) as SessionEvent
    parentUuid = parsed.uuid
    allLines.push(line)
  }

  // 5. Dehydration stats as tool_result_cleared events
  for (let i = 0; i < result.dehydrationStats.toolResultsCleared; i++) {
    const event: SessionEvent = {
      type: 'tool_result_cleared',
      uuid: randomUUID(),
      timestamp: now,
      sessionId,
      cwd,
      parentUuid,
    }
    parentUuid = event.uuid
    allLines.push(JSON.stringify(event))
  }
  for (let i = 0; i < result.dehydrationStats.mediaPlaceholdersCreated; i++) {
    const event: SessionEvent = {
      type: 'dehydrated_placeholder',
      uuid: randomUUID(),
      timestamp: now,
      sessionId,
      cwd,
      parentUuid,
    }
    parentUuid = event.uuid
    allLines.push(JSON.stringify(event))
  }

  await appendFile(filePath, allLines.join('\n') + '\n', 'utf8')
}

// ── LoadSessionResult ──

export type LoadSessionResult =
  | { ok: true; messages: ChatMessage[]; circuitBreakerState?: CircuitBreakerState }
  | { ok: false; reason: 'not_found' | 'legacy_unavailable' | 'empty' }

export function recoverCircuitBreakerState(events: SessionEvent[]): CircuitBreakerState | undefined {
  // Scan for the last breaker boundary event to determine current state
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!
    if (event.type === 'compact_circuit_breaker_reset') {
      return undefined  // breaker was manually reset, not opened
    }
    if (event.type === 'compact_circuit_breaker_opened') {
      return {
        consecutiveFailures: 3,
        maxFailures: 3,
        opened: true,
        openedAt: new Date(event.timestamp).getTime(),
      }
    }
  }
  return undefined
}

export async function loadSession(
  cwd: string,
  sessionId: string,
): Promise<LoadSessionResult> {
  try {
    const content = await readFile(sessionFilePath(cwd, sessionId), 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)
    if (lines.length === 0) return { ok: false, reason: 'empty' }

    // Check for legacy events first
    if (hasLegacyEvents(lines)) {
      return { ok: false, reason: 'legacy_unavailable' }
    }

    // Reconstruct messages from new event chain
    const allEvents: SessionEvent[] = []
    for (const line of lines) {
      const event = parseEvent(line)
      if (event) allEvents.push(event)
    }

    // Find the last compaction-boundary context_compacted event (has compactMetadata, no message)
    // These are compaction markers; context_compacted events with a message are serialized context_summary messages.
    let lastCompactedIndex = -1
    for (let i = allEvents.length - 1; i >= 0; i--) {
      const ev = allEvents[i]!
      if (ev.type === 'context_compacted' && ev.compactMetadata && !ev.message) {
        lastCompactedIndex = i
        break
      }
    }

    const startIndex = lastCompactedIndex >= 0 ? lastCompactedIndex : 0
    const messages: ChatMessage[] = []

    for (let i = startIndex; i < allEvents.length; i++) {
      const event = allEvents[i]!
      // Skip metadata-only events (compaction markers, tool_result_cleared, dehydrated_placeholder)
      if (event.type === 'tool_result_cleared' || event.type === 'dehydrated_placeholder') {
        continue
      }
      // Skip compaction-boundary context_compacted events (no message, with compactMetadata)
      if (event.type === 'context_compacted' && event.compactMetadata && !event.message) {
        continue
      }
      // state_reinjected: unwrap the message
      if (event.type === 'state_reinjected' && event.message) {
        messages.push({ ...event.message, id: event.uuid } as ChatMessage)
        continue
      }
      const msg = unwrapMessage(event)
      if (msg) messages.push(msg)
    }

    if (messages.length === 0) return { ok: false, reason: 'empty' }

    const circuitBreakerState = recoverCircuitBreakerState(allEvents)

    return { ok: true, messages, circuitBreakerState }
  } catch {
    return { ok: false, reason: 'not_found' }
  }
}

export async function clearSession(
  cwd: string,
  sessionId: string,
): Promise<void> {
  try {
    await unlink(sessionFilePath(cwd, sessionId))
  } catch {
    // ignore
  }

  try {
    const dir = projectDir(cwd)
    const files = await readdir(dir)
    if (files.length === 0) {
      await rm(dir, { recursive: true, force: true })
    }
  } catch {
    // ignore
  }
}

export type SessionMeta = {
  id: string
  title: string | undefined
  messageCount: number
  updatedAt: number
  legacy: boolean
}

export async function listSessions(cwd: string): Promise<SessionMeta[]> {
  const dir = projectDir(cwd)
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }

  const matched = entries.filter(name => name.endsWith('.jsonl'))
  const results: SessionMeta[] = []

  for (const name of matched) {
    const id = name.slice(0, -'.jsonl'.length)
    const filePath = path.join(dir, name)
    try {
      const stats = await stat(filePath)
      const content = await readFile(filePath, 'utf8')
      const lines = content.trim().split('\n').filter(Boolean)
      const title = extractTitleFromEvents(lines)
      const legacy = hasLegacyEvents(lines)

      results.push({
        id,
        title,
        messageCount: lines.length,
        updatedAt: stats.mtime.getTime(),
        legacy,
      })
    } catch {
      // skip unreadable files
    }
  }

  results.sort((a, b) => b.updatedAt - a.updatedAt)
  return results
}

export async function renameSession(
  cwd: string,
  sessionId: string,
  newTitle: string,
): Promise<boolean> {
  try {
    await readFile(sessionFilePath(cwd, sessionId))
  } catch {
    return false
  }

  const event = JSON.stringify({
    type: 'rename',
    title: newTitle,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId,
    cwd,
  })
  await mkdir(projectDir(cwd), { recursive: true })
  await appendFile(sessionFilePath(cwd, sessionId), event + '\n', 'utf8')
  return true
}

export async function forkSession(
  cwd: string,
  sessionId: string,
): Promise<string | null> {
  const loaded = await loadSession(cwd, sessionId)
  if (!loaded.ok || loaded.messages.length === 0) return null

  const newId = randomUUID().slice(0, 8)
  await saveSession(cwd, newId, [{ role: 'system', content: '' }, ...loaded.messages])

  const allSessions = await listSessions(cwd)
  const source = allSessions.find(s => s.id === sessionId)
  const baseTitle = source?.title ?? 'session'
  const forkPrefix = baseTitle + '_fork'
  const existingForkNums = allSessions
    .filter(s => s.title?.startsWith(forkPrefix))
    .map(s => {
      const num = s.title!.slice(forkPrefix.length)
      return parseInt(num, 10)
    })
    .filter(n => !isNaN(n))
  const nextNum = existingForkNums.length > 0 ? Math.max(...existingForkNums) + 1 : 1
  await renameSession(cwd, newId, `${baseTitle}_fork${nextNum}`)

  return newId
}

export async function cleanupExpiredSessions(
  cwd: string,
  maxAgeMs: number,
): Promise<number> {
  const dir = projectDir(cwd)
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return 0
  }

  const now = Date.now()
  let removed = 0
  for (const name of entries.filter(e => e.endsWith('.jsonl'))) {
    const filePath = path.join(dir, name)
    try {
      const stats = await stat(filePath)
      if (now - stats.mtime.getTime() > maxAgeMs) {
        await unlink(filePath)
        removed += 1
      }
    } catch {
      // skip
    }
  }

  try {
    const remaining = await readdir(dir)
    if (remaining.length === 0) {
      await rm(dir, { recursive: true, force: true })
    }
  } catch {
    // ignore
  }

  return removed
}

export type ProjectMeta = {
  dir: string
  sessionCount: number
  latestUpdatedAt: number
}

export async function listAllProjects(): Promise<ProjectMeta[]> {
  let entries: string[]
  try {
    entries = await readdir(MINI_CODE_PROJECTS_DIR)
  } catch {
    return []
  }

  const results: ProjectMeta[] = []
  for (const name of entries) {
    const dirPath = path.join(MINI_CODE_PROJECTS_DIR, name)
    try {
      const stats = await stat(dirPath)
      if (!stats.isDirectory()) continue
      const files = await readdir(dirPath)
      const jsonlFiles = files.filter(f => f.endsWith('.jsonl'))
      if (jsonlFiles.length === 0) continue

      let latestUpdatedAt = 0
      for (const f of jsonlFiles) {
        const fstats = await stat(path.join(dirPath, f))
        if (fstats.mtime.getTime() > latestUpdatedAt) {
          latestUpdatedAt = fstats.mtime.getTime()
        }
      }

      results.push({
        dir: name,
        sessionCount: jsonlFiles.length,
        latestUpdatedAt,
      })
    } catch {
      // skip
    }
  }

  results.sort((a, b) => b.latestUpdatedAt - a.latestUpdatedAt)
  return results
}

export type PersistedTranscriptEntry =
  | { kind: 'user' | 'assistant' | 'progress'; body: string }
  | { kind: 'tool'; body: string; toolName: string; status: 'running' | 'success' | 'error' }
  | { kind: 'legacy'; body: string }

export async function loadTranscript(
  cwd: string,
  sessionId: string,
): Promise<PersistedTranscriptEntry[] | null> {
  try {
    const content = await readFile(sessionFilePath(cwd, sessionId), 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)
    const entries: PersistedTranscriptEntry[] = []

    for (const line of lines) {
      const event = parseEvent(line)
      if (!event) continue

      const msg = (event.message ?? {}) as Record<string, unknown>

      switch (event.type) {
        case 'user':
          entries.push({ kind: 'user', body: typeof msg.content === 'string' ? msg.content : '' })
          break
        case 'assistant':
          entries.push({ kind: 'assistant', body: typeof msg.content === 'string' ? msg.content : '' })
          break
        case 'progress':
          entries.push({ kind: 'progress', body: typeof msg.content === 'string' ? msg.content : '' })
          break
        case 'tool_call':
          entries.push({
            kind: 'tool',
            toolName: typeof msg.toolName === 'string' ? msg.toolName : 'unknown',
            status: 'success',
            body: JSON.stringify(msg.input ?? ''),
          })
          break
        case 'context_summary_message':
          entries.push({
            kind: 'assistant',
            body: `[Context summary: ${typeof msg.compressedCount === 'number' ? msg.compressedCount : '?'} messages compressed]\n${typeof msg.content === 'string' ? msg.content.slice(0, 500) : ''}`,
          })
          break
        case 'context_compacted':
          entries.push({
            kind: 'assistant',
            body: `[Context compacted: ${event.compactMetadata?.preTokens ?? '?'} → ${event.compactMetadata?.postTokens ?? '?'} tokens]`,
          })
          break
        case 'state_reinjected':
          entries.push({
            kind: 'assistant',
            body: `[State restored after compaction]`,
          })
          break
        case 'tool_result_cleared':
          entries.push({
            kind: 'progress',
            body: `[Tool result cleared for context space]`,
          })
          break
        case 'dehydrated_placeholder':
          entries.push({
            kind: 'progress',
            body: `[Content dehydrated for context space]`,
          })
          break
        case 'compact_circuit_breaker_opened':
          entries.push({
            kind: 'assistant',
            body: `[Context compaction circuit breaker opened — auto compaction disabled. Use /compact to retry manually.]`,
          })
          break
        case 'compact_circuit_breaker_reset':
          entries.push({
            kind: 'assistant',
            body: `[Context compaction circuit breaker reset — auto compaction re-enabled.]`,
          })
          break
        // Legacy event types — render as incompatible marker
        default: {
          const eventType = event.type as string
          if (LEGACY_EVENT_TYPES.has(eventType) || eventType === 'summary') {
            entries.push({
              kind: 'legacy',
              body: `[Legacy session: created with an older version of MiniCode, cannot be fully reconstructed.]`,
            })
          }
          break
        }
      }
    }

    return entries.length > 0 ? entries : null
  } catch {
    return null
  }
}

export { hasLegacyEvents }
