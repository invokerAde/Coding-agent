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
  SessionMeta,
} from './types.js'
export type { SessionMeta }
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
 * @deprecated Use appendCompactionEntries() instead.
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

/**
 * Write compaction entries using the DAG append-log model.
 * Creates metadata summary, context_summary message (physical truncation),
 * state_reinjection message, retained L4 tail messages, and dehydration stat entries.
 */
export async function appendCompactionEntries(
  cwd: string,
  sessionId: string,
  result: AutoCompactPipelineResult,
  preCompactTipUuid: string | null,
  newTurnId: string,
): Promise<{ firstNewUuid: string; logicalParentUuid: string }> {
  const dir = projectDir(cwd)
  const filePath = sessionFilePath(cwd, sessionId)
  await mkdir(dir, { recursive: true })

  const logicalParentUuid = preCompactTipUuid ?? ''

  // 1. Metadata: summary entry
  const summaryMetaUuid = generateEntryUuid()
  const summaryMetaEntry: MetadataEntry = {
    entryKind: 'meta',
    uuid: summaryMetaUuid,
    sessionId,
    cwd,
    timestamp: new Date().toISOString(),
    parentUuid: preCompactTipUuid,
    metaType: 'summary',
    payload: {
      trigger: result.trigger,
      preTokens: result.tokensBefore,
      postTokens: result.tokensAfter,
      removedCount: result.removedCount,
    },
  }

  // 2. context_summary message entry — parentUuid=null (physical truncation)
  const summaryMsgUuid = generateEntryUuid()
  const summaryMsgEntry: MessageEntry = {
    entryKind: 'message',
    uuid: summaryMsgUuid,
    sessionId,
    cwd,
    timestamp: new Date().toISOString(),
    parentUuid: null,  // Physical chain break
    logicalParentUuid: preCompactTipUuid, // Logical continuity
    turnId: newTurnId,
    role: 'user' as MessageEntryRole,
    message: result.summary,
    isCompactBoundary: true,
  }

  // 3. state_reinjection message entry
  const reinjectionUuid = generateEntryUuid()
  const reinjectionEntry: MessageEntry = {
    entryKind: 'message',
    uuid: reinjectionUuid,
    sessionId,
    cwd,
    timestamp: new Date().toISOString(),
    parentUuid: summaryMsgUuid,
    logicalParentUuid: preCompactTipUuid,
    turnId: newTurnId,
    role: 'user' as MessageEntryRole,
    message: result.stateReinjection,
  }

  const allLines: string[] = [
    serializeEntry(summaryMetaEntry),
    serializeEntry(summaryMsgEntry),
    serializeEntry(reinjectionEntry),
  ]
  let prevUuid = reinjectionUuid

  // 4. Retained L4 tail messages
  const retainedTail = result.messages.slice(2)
  for (const msg of retainedTail) {
    const uuid = generateEntryUuid()
    const msgEntry: MessageEntry = {
      entryKind: 'message',
      uuid,
      sessionId,
      cwd,
      timestamp: new Date().toISOString(),
      parentUuid: prevUuid,
      logicalParentUuid: preCompactTipUuid,
      turnId: newTurnId,
      role: 'user' as MessageEntryRole,
      message: msg,
    }
    allLines.push(serializeEntry(msgEntry))
    prevUuid = uuid
  }

  // 5. Dehydration stats as metadata entries
  for (let i = 0; i < result.dehydrationStats.toolResultsCleared; i++) {
    const uuid = generateEntryUuid()
    const entry: MetadataEntry = {
      entryKind: 'meta',
      uuid,
      sessionId,
      cwd,
      timestamp: new Date().toISOString(),
      parentUuid: prevUuid,
      metaType: 'session_state',
      payload: { event: 'tool_result_cleared' },
    }
    allLines.push(serializeEntry(entry))
    prevUuid = uuid
  }
  for (let i = 0; i < result.dehydrationStats.mediaPlaceholdersCreated; i++) {
    const uuid = generateEntryUuid()
    const entry: MetadataEntry = {
      entryKind: 'meta',
      uuid,
      sessionId,
      cwd,
      timestamp: new Date().toISOString(),
      parentUuid: prevUuid,
      metaType: 'session_state',
      payload: { event: 'dehydrated_placeholder' },
    }
    allLines.push(serializeEntry(entry))
    prevUuid = uuid
  }

  await appendFile(filePath, allLines.join('\n') + '\n', 'utf8')
  return { firstNewUuid: summaryMsgUuid, logicalParentUuid }
}

// ── LoadSessionResult ──

export type LoadSessionResult =
  | {
      ok: true
      messages: ChatMessage[]
      tipUuid: string
      latestMetadata: DagSessionState['latestMetadata']
      circuitBreakerState?: CircuitBreakerState
      resumeStats?: DagResumeResult['resumeStats']
    }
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

// ── DAG Index Types ──

type DagIndex = {
  nodeById: Map<string, SessionEntry>
  childrenByParent: Map<string, SessionEntry[]>
  turnBuckets: Map<string, SessionEntry[]>
  latestMetaByType: Map<MetaType, MetadataEntry>
  orderedEntries: SessionEntry[]
}

// ── DAG Recovery Pipeline Helpers ──

function findCompactBoundary(entries: SessionEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (
      entry.entryKind === 'message' &&
      entry.isCompactBoundary &&
      entry.parentUuid === null
    ) {
      return i
    }
  }
  return 0
}

function buildDagIndex(entries: SessionEntry[], startIndex: number): DagIndex {
  const nodeById = new Map<string, SessionEntry>()
  const childrenByParent = new Map<string, SessionEntry[]>()
  const turnBuckets = new Map<string, SessionEntry[]>()
  const latestMetaByType = new Map<MetaType, MetadataEntry>()
  const orderedEntries: SessionEntry[] = []

  for (let i = startIndex; i < entries.length; i++) {
    const entry = entries[i]!
    orderedEntries.push(entry)
    nodeById.set(entry.uuid, entry)

    if (entry.entryKind === 'message' && entry.parentUuid) {
      const siblings = childrenByParent.get(entry.parentUuid) ?? []
      siblings.push(entry)
      childrenByParent.set(entry.parentUuid, siblings)
    }
    if (entry.entryKind === 'meta' && entry.parentUuid) {
      const siblings = childrenByParent.get(entry.parentUuid) ?? []
      siblings.push(entry)
      childrenByParent.set(entry.parentUuid, siblings)
    }

    if (entry.entryKind === 'message') {
      const bucket = turnBuckets.get(entry.turnId) ?? []
      bucket.push(entry)
      turnBuckets.set(entry.turnId, bucket)
    }

    if (entry.entryKind === 'meta') {
      latestMetaByType.set(entry.metaType, entry)
    }
  }

  return { nodeById, childrenByParent, turnBuckets, latestMetaByType, orderedEntries }
}

function findActiveTip(index: DagIndex): {
  tipUuid: string
  midTurnContinuation: boolean
} {
  const allUuids = new Set(index.nodeById.keys())
  const referencedUuids = new Set<string>()

  for (const entry of index.nodeById.values()) {
    if (entry.parentUuid) referencedUuids.add(entry.parentUuid)
  }

  const leafUuids = [...allUuids].filter(uuid => !referencedUuids.has(uuid))

  const messageLeaves = leafUuids
    .map(uuid => index.nodeById.get(uuid)!)
    .filter(e => e.entryKind === 'message')
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))

  if (messageLeaves.length === 0) {
    const last = index.orderedEntries[index.orderedEntries.length - 1]!
    return { tipUuid: last.uuid, midTurnContinuation: false }
  }

  const tip = messageLeaves[0]!
  const tipMessage = tip as MessageEntry
  const midTurnContinuation =
    tipMessage.role === 'tool_call' || tipMessage.role === 'thinking'

  return { tipUuid: tip.uuid, midTurnContinuation }
}

function traceTrunk(index: DagIndex, tipUuid: string): SessionEntry[] {
  const trunk: SessionEntry[] = []
  let currentUuid: string | null = tipUuid
  const visited = new Set<string>()

  while (currentUuid && !visited.has(currentUuid)) {
    visited.add(currentUuid)
    const entry = index.nodeById.get(currentUuid)
    if (!entry) break
    trunk.push(entry)
    currentUuid = entry.parentUuid
  }

  trunk.reverse()
  return trunk
}

function stitchSiblings(
  trunk: SessionEntry[],
  index: DagIndex,
): SessionEntry[] {
  const result: SessionEntry[] = []
  const stitchedTurns = new Set<string>()

  for (const entry of trunk) {
    if (entry.entryKind !== 'message') {
      result.push(entry)
      continue
    }

    const msgEntry = entry as MessageEntry
    const turnId = msgEntry.turnId

    if (
      (msgEntry.role === 'assistant' || msgEntry.role === 'tool_call') &&
      !stitchedTurns.has(turnId)
    ) {
      stitchedTurns.add(turnId)
      const turnEntries = index.turnBuckets.get(turnId) ?? []
      const trunkUuids = new Set(trunk.map(e => e.uuid))
      const siblings = turnEntries
        .filter(e => !trunkUuids.has(e.uuid))
        .filter(e => {
          const m = e as MessageEntry
          return (
            m.role === 'tool_call' ||
            m.role === 'tool_result' ||
            m.role === 'thinking'
          )
        })
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp))

      result.push(entry)
      for (const sibling of siblings) {
        result.push(sibling)
      }
    } else if (!stitchedTurns.has(turnId)) {
      result.push(entry)
    }
  }

  return result
}

function extractLatestMetadata(index: DagIndex): DagSessionState['latestMetadata'] {
  const titleMeta = index.latestMetaByType.get('title')
  const tagMeta = index.latestMetaByType.get('tag')
  const envMeta = index.latestMetaByType.get('env_state')
  const summaryMeta = index.latestMetaByType.get('summary')
  const sessionMeta = index.latestMetaByType.get('session_state')

  return {
    title: titleMeta?.payload.title as string | undefined,
    tags: tagMeta?.payload.tags as string[] | undefined,
    envState: envMeta?.payload as Record<string, unknown> | undefined,
    summary: summaryMeta?.payload.text as string | undefined,
    sessionState: sessionMeta?.payload as Record<string, unknown> | undefined,
  }
}

function recoverCircuitBreakerStateFromMeta(index: DagIndex): CircuitBreakerState | undefined {
  const stateMeta = index.latestMetaByType.get('session_state')
  if (!stateMeta) return undefined
  const breaker = stateMeta.payload.breaker as CircuitBreakerState | undefined
  return breaker
}

export async function loadSession(
  cwd: string,
  sessionId: string,
): Promise<LoadSessionResult> {
  try {
    const content = await readFile(sessionFilePath(cwd, sessionId), 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)
    if (lines.length === 0) return { ok: false, reason: 'empty' }

    if (hasLegacyEvents(lines)) {
      return { ok: false, reason: 'legacy_unavailable' }
    }

    const allEntries: SessionEntry[] = []
    for (const line of lines) {
      const entry = parseEntry(line)
      if (!entry) {
        if (hasLegacyEvents([line])) {
          return { ok: false, reason: 'legacy_unavailable' }
        }
        continue
      }
      allEntries.push(entry)
    }

    if (allEntries.length === 0) return { ok: false, reason: 'empty' }

    const boundaryIndex = findCompactBoundary(allEntries)
    const index = buildDagIndex(allEntries, boundaryIndex)
    const { tipUuid, midTurnContinuation } = findActiveTip(index)
    const trunk = traceTrunk(index, tipUuid)
    const stitched = stitchSiblings(trunk, index)

    const messages: ChatMessage[] = []
    for (const entry of stitched) {
      if (entry.entryKind === 'message') {
        const msgEntry = entry as MessageEntry
        if (msgEntry.role === 'system') continue
        messages.push({
          ...msgEntry.message,
          id: msgEntry.uuid,
        } as ChatMessage)
      }
    }

    if (midTurnContinuation) {
      messages.push({
        role: 'user',
        content:
          '[System: The previous session ended mid-turn. Continue from where you left off.]',
      } as ChatMessage)
    }

    if (messages.length === 0) return { ok: false, reason: 'empty' }

    const circuitBreakerState = recoverCircuitBreakerStateFromMeta(index)

    return {
      ok: true,
      messages,
      tipUuid,
      latestMetadata: extractLatestMetadata(index),
      circuitBreakerState,
      resumeStats: {
        totalNodes: allEntries.length,
        trunkLength: trunk.length,
        stitchedSiblings: stitched.length - trunk.length,
        midTurnContinuation,
      },
    }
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

const HEAD_SCAN_BYTES = 64 * 1024  // 64KB
const TAIL_SCAN_BYTES = 64 * 1024

async function scanSessionHead(filePath: string): Promise<{
  initialPrompt?: string
  legacy: boolean
}> {
  try {
    const stats = await stat(filePath)
    const readSize = Math.min(stats.size, HEAD_SCAN_BYTES)
    const { open } = await import('node:fs/promises')
    const fd = await open(filePath, 'r')
    const buf = Buffer.alloc(readSize)
    await fd.read(buf, 0, readSize, 0)
    await fd.close()

    const text = buf.toString('utf8')
    const lines = text.trim().split('\n').filter(Boolean)

    let legacy = false
    let initialPrompt: string | undefined

    for (const line of lines) {
      const entry = parseEntry(line)
      if (!entry) {
        try {
          const parsed = JSON.parse(line) as { type?: string }
          if (
            parsed.type &&
            ['compact_boundary', 'snip', 'collapse', 'summary'].includes(
              parsed.type,
            )
          ) {
            legacy = true
          }
        } catch { /* skip */ }
        continue
      }
      if (
        entry.entryKind === 'message' &&
        (entry as MessageEntry).role === 'user' &&
        !initialPrompt
      ) {
        const msg = (entry as MessageEntry).message as { content?: unknown }
        const content = typeof msg.content === 'string' ? msg.content : ''
        if (content.trim()) {
          initialPrompt = content.trim().slice(0, MAX_TITLE_LENGTH)
        }
      }
    }

    return { initialPrompt, legacy }
  } catch {
    return { legacy: false }
  }
}

async function scanSessionTail(
  filePath: string,
): Promise<{
  title?: string
  tags: string[]
  summary?: string
  updatedAt: number
  messageCount: number
}> {
  try {
    const stats = await stat(filePath)
    const readSize = Math.min(stats.size, TAIL_SCAN_BYTES)
    const offset = Math.max(0, stats.size - readSize)
    const { open } = await import('node:fs/promises')
    const fd = await open(filePath, 'r')
    const buf = Buffer.alloc(readSize)
    await fd.read(buf, 0, readSize, offset)
    await fd.close()

    const text = buf.toString('utf8')
    const allLines = text.trim().split('\n').filter(Boolean)
    const lines = offset === 0 ? allLines : allLines.slice(1)

    let title: string | undefined
    const tags: string[] = []
    let summary: string | undefined
    let messageCount = 0

    for (const line of lines) {
      const entry = parseEntry(line)
      if (!entry) {
        messageCount++
        continue
      }
      messageCount++
      if (entry.entryKind === 'meta') {
        const meta = entry as MetadataEntry
        switch (meta.metaType) {
          case 'title':
            title = meta.payload.title as string | undefined
            break
          case 'tag':
            tags.push(...((meta.payload.tags as string[]) ?? []))
            break
          case 'summary':
            summary = meta.payload.text as string | undefined
            break
        }
      }
    }

    return { title, tags, summary, updatedAt: stats.mtime.getTime(), messageCount }
  } catch {
    return { tags: [], updatedAt: 0, messageCount: 0 }
  }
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
      const [head, tail] = await Promise.all([
        scanSessionHead(filePath),
        scanSessionTail(filePath),
      ])

      results.push({
        id,
        title: tail.title ?? head.initialPrompt,
        tags: tail.tags,
        summary: tail.summary,
        messageCount: tail.messageCount,
        updatedAt: tail.updatedAt,
        legacy: head.legacy,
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
    await stat(sessionFilePath(cwd, sessionId))
  } catch {
    return false
  }

  const lastUuid = await readLastEntryUuid(sessionFilePath(cwd, sessionId))
  await appendMetadataEntry(cwd, sessionId, {
    parentUuid: lastUuid,
    metaType: 'title',
    payload: { title: newTitle },
  })
  return true
}

export async function forkSession(
  cwd: string,
  sessionId: string,
): Promise<string | null> {
  const loaded = await loadSession(cwd, sessionId)
  if (!loaded.ok || loaded.messages.length === 0) return null

  const newId = randomUUID().slice(0, 8)
  const dir = projectDir(cwd)
  const filePath = sessionFilePath(cwd, newId)
  await mkdir(dir, { recursive: true })

  // Fork metadata entry — records the fork source tip
  const forkMetaEntry: MetadataEntry = {
    entryKind: 'meta',
    uuid: generateEntryUuid(),
    sessionId: newId,
    cwd,
    timestamp: new Date().toISOString(),
    parentUuid: null,
    metaType: 'session_state',
    payload: {
      forkSourceSessionId: sessionId,
      forkSourceTipUuid: loaded.tipUuid,
      forkTimestamp: new Date().toISOString(),
    },
  }

  // Message entries — copy all loaded messages into new DAG file
  const lines: string[] = [serializeEntry(forkMetaEntry)]
  let prevUuid: string | null = forkMetaEntry.uuid

  for (const msg of loaded.messages) {
    const role: MessageEntryRole =
      msg.role === 'user' ? 'user' :
      msg.role === 'assistant' ? 'assistant' :
      msg.role === 'assistant_tool_call' ? 'tool_call' :
      msg.role === 'tool_result' ? 'tool_result' :
      msg.role === 'assistant_progress' ? 'progress' :
      msg.role === 'assistant_thinking' ? 'thinking' :
      'user'

    const entry = createMessageEntry({
      sessionId: newId,
      cwd,
      parentUuid: prevUuid,
      turnId: generateTurnId(),
      role,
      message: msg,
    })
    lines.push(serializeEntry(entry))
    prevUuid = entry.uuid
  }

  await appendFile(filePath, lines.join('\n') + '\n', 'utf8')

  // Auto-name the fork
  const sourceTitle = loaded.latestMetadata.title ?? 'session'
  const sessions = await listSessions(cwd)
  const forkPrefix = sourceTitle + '_fork'
  const nums = sessions
    .filter(s => s.title?.startsWith(forkPrefix))
    .map(s => {
      const num = s.title!.slice(forkPrefix.length)
      return parseInt(num, 10)
    })
    .filter(n => !isNaN(n))
  const nextNum = nums.length > 0 ? Math.max(...nums) + 1 : 1
  const forkTitle = `${sourceTitle}_fork${nextNum}`

  await appendMetadataEntry(cwd, newId, {
    parentUuid: prevUuid,
    metaType: 'title',
    payload: { title: forkTitle },
  })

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
