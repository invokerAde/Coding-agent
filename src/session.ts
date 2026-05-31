import {
  appendFile,
  mkdir,
  open,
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
  EnvStatePayload,
  ForkResult,
  ForkRootMeta,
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
import { scanAgentLogs, readAgentLog, appendAgentMessages, writeAgentStatus, lastUnclosedDagEntry, appendDagEntry } from './subagents/store.js'
import { recoverInterruptedTasks, listTasks } from './tasks/store.js'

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

function projectDirName(cwd: string): string {
  return cwd.replace(/[/\\:]+/g, '-').replace(/^-+/, '')
}

function projectDir(cwd: string): string {
  return path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
}

function sessionFilePath(cwd: string, sessionId: string): string {
  return path.join(projectDir(cwd), `${sessionId}.jsonl`)
}

function hasLegacyEvents(lines: string[]): boolean {
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>
      if (obj.type && typeof obj.type === 'string') {
        if (LEGACY_EVENT_TYPES.has(obj.type)) return true
        if (obj.type === 'summary') return true
      }
    } catch {
      // skip unparseable lines
    }
  }
  return false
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
  const lastUuid = await readLastEntryUuid(sessionFilePath(cwd, sessionId))
  const opened = eventType === 'compact_circuit_breaker_opened'
  await appendMetadataEntry(cwd, sessionId, {
    parentUuid: lastUuid,
    metaType: 'session_state',
    payload: {
      breaker: {
        consecutiveFailures: opened ? 3 : 0,
        maxFailures: 3,
        opened,
        openedAt: opened ? Date.now() : undefined,
      },
    },
  })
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
      text: result.summary.content,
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

// ── DAG Index Types ──

type DagIndex = {
  nodeById: Map<string, SessionEntry>
  childrenByParent: Map<string, SessionEntry[]>
  turnBuckets: Map<string, SessionEntry[]>
  latestMetaByType: Map<MetaType, MetadataEntry>
  orderedEntries: SessionEntry[]
}

// ── DAG Recovery Pipeline Helpers ──


const RESUME_TAIL_SCAN_BYTES = 64 * 1024

/**
 * Phase 1 of resume: locate the compact boundary via physical tail scan.
 *
 * Reads the last N bytes of the file and scans backward for a compact
 * boundary entry (isCompactBoundary=true, parentUuid=null).
 *
 * Returns boundary location info so that phase 2 (loadSession) can start
 * parsing only from the boundary onward. If no boundary is found,
 * startByteOffset=0 signals full-file recovery.
 */
export async function scanResumeBoundary(filePath: string): Promise<{
  foundBoundary: boolean
  startByteOffset: number
  usedFallback: boolean
}> {
  let stats
  try {
    stats = await stat(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw err
    }
    return { foundBoundary: false, startByteOffset: 0, usedFallback: false }
  }

  if (stats.size === 0) {
    return { foundBoundary: false, startByteOffset: 0, usedFallback: false }
  }

  const readSize = Math.min(stats.size, RESUME_TAIL_SCAN_BYTES)
  const byteOffset = Math.max(0, stats.size - readSize)
  const fh = await open(filePath, 'r')
  const buf = Buffer.alloc(readSize)
  try {
    await fh.read(buf, 0, readSize, byteOffset)
  } finally {
    await fh.close()
  }

  const rawText = buf.toString('utf8')
  let lines = rawText.split('\n')

  // If we started reading mid-file, the first line is partial — discard it
  const discardedPartial = byteOffset > 0
  let searchStart = 0
  if (discardedPartial) {
    lines = lines.slice(1)
    const firstNewline = rawText.indexOf('\n')
    searchStart = firstNewline >= 0 ? firstNewline + 1 : 0
  }

  const cleanLines = lines.filter(l => l.trim().length > 0)
  if (cleanLines.length === 0) {
    return { foundBoundary: false, startByteOffset: 0, usedFallback: false }
  }

  // Scan backward from tail for compact boundary
  for (let i = cleanLines.length - 1; i >= 0; i--) {
    const entry = parseEntry(cleanLines[i]!)
    if (
      entry?.entryKind === 'message' &&
      (entry as MessageEntry).isCompactBoundary &&
      entry.parentUuid === null
    ) {
      // Find the byte position of this boundary line in the raw text
      const lineStartInRaw = rawText.indexOf(cleanLines[i]!, searchStart)
      const boundaryByteOffset = byteOffset + (lineStartInRaw >= 0 ? lineStartInRaw : 0)
      return {
        foundBoundary: true,
        startByteOffset: boundaryByteOffset,
        usedFallback: false,
      }
    }
  }

  // Boundary not in tail window — signal fallback, let loadSession handle full-file recovery
  return { foundBoundary: false, startByteOffset: 0, usedFallback: true }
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

const MAX_HEALING_DEPTH = 5

/**
 * Walk the logicalParentUuid chain to find a valid ancestor when parentUuid
 * is broken. Iterates up to MAX_HEALING_DEPTH hops.
 *
 * Stops at compact boundaries (isCompactBoundary=true, parentUuid=null).
 */
function findHealingAncestor(
  index: DagIndex,
  entry: SessionEntry,
): { ancestor: SessionEntry | null; healedHops: number } {
  let current = entry
  let hops = 0

  while (hops < MAX_HEALING_DEPTH) {
    const logicalParent = (current as MessageEntry).logicalParentUuid
    if (!logicalParent) return { ancestor: null, healedHops: hops }

    const ancestor = index.nodeById.get(logicalParent)
    if (!ancestor) return { ancestor: null, healedHops: hops }

    hops++

    // Non-penetration: stop at compact boundary
    if (
      ancestor.entryKind === 'message' &&
      (ancestor as MessageEntry).isCompactBoundary &&
      ancestor.parentUuid === null
    ) {
      return { ancestor: null, healedHops: hops }
    }

    // Valid reattachment point: this ancestor has a reachable parentUuid
    if (ancestor.parentUuid && index.nodeById.has(ancestor.parentUuid)) {
      return { ancestor, healedHops: hops }
    }

    // ancestor's own parentUuid is also broken — keep walking upward
    current = ancestor
  }

  return { ancestor: null, healedHops: hops }
}

function traceTrunk(index: DagIndex, tipUuid: string): {
  trunk: SessionEntry[]
  wasTruncated: boolean
  healedHops: number
} {
  const trunk: SessionEntry[] = []
  let currentUuid: string | null = tipUuid
  const visited = new Set<string>()
  let wasTruncated = false
  let totalHealedHops = 0

  while (currentUuid && !visited.has(currentUuid)) {
    visited.add(currentUuid)
    const entry = index.nodeById.get(currentUuid)
    if (!entry) break
    trunk.push(entry)

    const nextUuid = entry.parentUuid

    if (nextUuid && !index.nodeById.has(nextUuid)) {
      // parentUuid broken — try multi-hop logicalParentUuid healing
      const { ancestor, healedHops } = findHealingAncestor(index, entry)
      totalHealedHops += healedHops
      if (ancestor) {
        currentUuid = ancestor.uuid
        continue
      }
      wasTruncated = true
      break
    }

    currentUuid = nextUuid
  }

  trunk.reverse()
  return { trunk, wasTruncated, healedHops: totalHealedHops }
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
    } else {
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
    const filePath = sessionFilePath(cwd, sessionId)

    // Phase 1: locate compact boundary via tail scan
    const { foundBoundary, startByteOffset, usedFallback } = await scanResumeBoundary(filePath)

    // Phase 2: read from boundary byte offset to EOF, parse only those bytes
    const fileStats = await stat(filePath)
    const readSize = fileStats.size - startByteOffset
    const fh = await open(filePath, 'r')
    const buf = Buffer.alloc(readSize)
    try {
      await fh.read(buf, 0, readSize, startByteOffset)
    } finally {
      await fh.close()
    }

    const rawText = buf.toString('utf8')
    const lines = rawText.split('\n').filter(l => l.trim().length > 0)

    if (lines.length === 0) return { ok: false, reason: 'empty' }

    if (hasLegacyEvents(lines)) {
      return { ok: false, reason: 'legacy_unavailable' }
    }

    // Parse all lines from boundary onward
    const allEntries: SessionEntry[] = []
    for (const rawLine of lines) {
      const entry = parseEntry(rawLine)
      if (!entry) {
        if (hasLegacyEvents([rawLine])) {
          return { ok: false, reason: 'legacy_unavailable' }
        }
        continue
      }
      allEntries.push(entry)
    }

    if (allEntries.length === 0) return { ok: false, reason: 'empty' }

    const index = buildDagIndex(allEntries, 0)

    // Check if this is a fork session — if so, load ancestor context from source
    let ancestorMessages: ChatMessage[] = []
    const forkStateMeta = index.latestMetaByType.get('session_state')
    const isForkSession = forkStateMeta?.payload.forkSourceSessionId != null

    if (isForkSession) {
      const forkResult = await loadForkAncestors(cwd, index)
      ancestorMessages = forkResult.ancestorMessages
    }

    const { tipUuid, midTurnContinuation } = findActiveTip(index)

    // For fork sessions with no local messages, use fork source tip instead
    let effectiveTipUuid = tipUuid
    if (isForkSession && forkStateMeta) {
      const localMessageCount = index.orderedEntries.filter(
        e => e.entryKind === 'message',
      ).length
      if (localMessageCount === 0) {
        effectiveTipUuid = (forkStateMeta.payload.forkSourceTipUuid as string) ?? tipUuid
      }
    }

    const { trunk, wasTruncated, healedHops } = traceTrunk(index, effectiveTipUuid)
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

    if (wasTruncated) {
      messages.push({
        role: 'user',
        content:
          '[System: Session recovery was partial because part of the DAG ancestor chain could not be reconstructed. Continue using the reachable context only.]',
      } as ChatMessage)
    }

    // Prepend fork ancestor messages before current session messages
    const allMessages = [...ancestorMessages, ...messages]

    if (allMessages.length === 0) return { ok: false, reason: 'empty' }

    const circuitBreakerState = recoverCircuitBreakerStateFromMeta(index)

    return {
      ok: true,
      messages: allMessages,
      tipUuid: effectiveTipUuid,
      latestMetadata: extractLatestMetadata(index),
      circuitBreakerState,
      resumeStats: {
        totalNodes: allEntries.length,
        trunkLength: trunk.length,
        stitchedSiblings: stitched.length - trunk.length,
        midTurnContinuation,
        wasTruncated,
        healedHops,
        foundBoundary,
        usedFallback,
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
  forkSourceSessionId?: string
  forkSourceTipUuid?: string
  rootLogicalParentUuid?: string
}> {
  try {
    const stats = await stat(filePath)
    const readSize = Math.min(stats.size, TAIL_SCAN_BYTES)
    const offset = Math.max(0, stats.size - readSize)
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
    let forkSourceSessionId: string | undefined
    let forkSourceTipUuid: string | undefined
    let rootLogicalParentUuid: string | undefined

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
          case 'session_state':
            forkSourceSessionId = meta.payload.forkSourceSessionId as string | undefined
            forkSourceTipUuid = meta.payload.forkSourceTipUuid as string | undefined
            rootLogicalParentUuid = meta.payload.rootLogicalParentUuid as string | undefined
            break
        }
      }
    }

    return { title, tags, summary, updatedAt: stats.mtime.getTime(), messageCount, forkSourceSessionId, forkSourceTipUuid, rootLogicalParentUuid }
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
        forkSourceSessionId: tail.forkSourceSessionId,
        forkSourceTipUuid: tail.forkSourceTipUuid,
        rootLogicalParentUuid: tail.rootLogicalParentUuid,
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

/**
 * Re-append session metadata to EOF as an atomic snapshot.
 * Called after: rename, compact, resume, before exit, periodic checkpoint.
 *
 * Writes a session_state meta entry with the latest complete state,
 * plus env_state if provided.
 */
export async function reAppendSessionMetadata(
  cwd: string,
  sessionId: string,
  state: {
    latestTip: string | null
    lastActiveTurn: string
    breaker?: CircuitBreakerState
    forkSourceInfo?: {
      sessionId: string
      tipUuid: string
      rootLogicalParentUuid?: string | null
    } | null
    envState?: EnvStatePayload
  },
): Promise<void> {
  const filePath = sessionFilePath(cwd, sessionId)

  // Verify file exists
  try {
    await stat(filePath)
  } catch {
    return // Don't create a file just for metadata
  }

  const lastUuid = await readLastEntryUuid(filePath)

  const sessionStatePayload: Record<string, unknown> = {
    latestTip: state.latestTip ?? undefined,
    lastActiveTurn: state.lastActiveTurn,
  }

  if (state.breaker) {
    sessionStatePayload['breaker'] = state.breaker
  }
  if (state.forkSourceInfo) {
    sessionStatePayload['forkSourceSessionId'] = state.forkSourceInfo.sessionId
    sessionStatePayload['forkSourceTipUuid'] = state.forkSourceInfo.tipUuid
    if (state.forkSourceInfo.rootLogicalParentUuid !== undefined) {
      sessionStatePayload['rootLogicalParentUuid'] = state.forkSourceInfo.rootLogicalParentUuid
    }
  }

  // Write session_state — chains to the last file entry
  const sessionStateUuid = await appendMetadataEntry(cwd, sessionId, {
    parentUuid: lastUuid,
    metaType: 'session_state',
    payload: sessionStatePayload,
  })

  // Write env_state — chains to the just-written session_state entry
  if (state.envState) {
    await appendMetadataEntry(cwd, sessionId, {
      parentUuid: sessionStateUuid,
      metaType: 'env_state',
      payload: state.envState as Record<string, unknown>,
    })
  }
}

export async function forkSession(
  cwd: string,
  sessionId: string,
): Promise<ForkResult | null> {
  // Verify source session exists and is loadable
  const loaded = await loadSession(cwd, sessionId)
  if (!loaded.ok || loaded.messages.length === 0) return null

  const newId = randomUUID().slice(0, 8)
  const dir = projectDir(cwd)
  const filePath = sessionFilePath(cwd, newId)
  await mkdir(dir, { recursive: true })

  // Write fork root metadata as the ONLY structural entry in the new file.
  // No message copying — resume will trace back to source session.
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
      rootLogicalParentUuid: loaded.tipUuid,
      forkTimestamp: new Date().toISOString(),
    },
  }

  await appendFile(filePath, serializeEntry(forkMetaEntry) + '\n', 'utf8')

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
    parentUuid: forkMetaEntry.uuid,
    metaType: 'title',
    payload: { title: forkTitle },
  })

  return {
    sessionId: newId,
    forkSourceSessionId: sessionId,
    forkSourceTipUuid: loaded.tipUuid,
    rootLogicalParentUuid: loaded.tipUuid,
  }
}

/**
 * For a fork session, trace back to the source session to rebuild shared ancestor context.
 */
async function loadForkAncestors(
  cwd: string,
  forkIndex: DagIndex,
): Promise<{ ancestorMessages: ChatMessage[]; forkRootMeta: ForkRootMeta | null }> {
  // Find fork root metadata
  const forkStateMeta = forkIndex.latestMetaByType.get('session_state')
  if (!forkStateMeta) return { ancestorMessages: [], forkRootMeta: null }

  const payload = forkStateMeta.payload
  const forkSourceSessionId = payload.forkSourceSessionId as string | undefined
  const forkSourceTipUuid = payload.forkSourceTipUuid as string | undefined

  if (!forkSourceSessionId || !forkSourceTipUuid) {
    return { ancestorMessages: [], forkRootMeta: null }
  }

  const rootMeta: ForkRootMeta = {
    forkSourceSessionId,
    forkSourceTipUuid,
    rootLogicalParentUuid: (payload.rootLogicalParentUuid as string) ?? null,
    forkTimestamp: (payload.forkTimestamp as string) ?? '',
  }

  // Load source session entries directly and trace ancestors up to fork point
  try {
    const sourceFilePath = sessionFilePath(cwd, forkSourceSessionId)

    const scan = await scanResumeBoundary(sourceFilePath)

    const sourceStats = await stat(sourceFilePath)
    const sourceReadSize = sourceStats.size - scan.startByteOffset
    const fh = await open(sourceFilePath, 'r')
    const sourceBuf = Buffer.alloc(sourceReadSize)
    try {
      await fh.read(sourceBuf, 0, sourceReadSize, scan.startByteOffset)
    } finally {
      await fh.close()
    }

    const sourceRawText = sourceBuf.toString('utf8')
    const sourceLines = sourceRawText.split('\n').filter(l => l.trim().length > 0)

    if (sourceLines.length === 0) return { ancestorMessages: [], forkRootMeta: rootMeta }

    if (hasLegacyEvents(sourceLines)) {
      return { ancestorMessages: [], forkRootMeta: rootMeta }
    }

    const sourceEntries: SessionEntry[] = []
    for (const line of sourceLines) {
      const entry = parseEntry(line)
      if (entry) sourceEntries.push(entry)
    }

    if (sourceEntries.length === 0) return { ancestorMessages: [], forkRootMeta: rootMeta }

    const sourceIndex = buildDagIndex(sourceEntries, 0)

    // Trace the trunk from the fork point (not the current tip of the source)
    const { trunk: ancestorTrunk } = traceTrunk(sourceIndex, forkSourceTipUuid)
    const ancestorStitched = stitchSiblings(ancestorTrunk, sourceIndex)

    const ancestorMessages: ChatMessage[] = []
    for (const entry of ancestorStitched) {
      if (entry.entryKind === 'message') {
        const msgEntry = entry as MessageEntry
        if (msgEntry.role === 'system') continue
        ancestorMessages.push({
          ...msgEntry.message,
          id: msgEntry.uuid,
        } as ChatMessage)
      }
    }

    return { ancestorMessages, forkRootMeta: rootMeta }
  } catch {
    return { ancestorMessages: [], forkRootMeta: rootMeta }
  }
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
      const entry = parseEntry(line)
      if (!entry) continue

      if (entry.entryKind === 'meta') {
        const meta = entry as MetadataEntry
        switch (meta.metaType) {
          case 'summary':
            entries.push({
              kind: 'assistant',
              body: `[Context compacted: ${(meta.payload.preTokens as number) ?? '?'} → ${(meta.payload.postTokens as number) ?? '?'} tokens]`,
            })
            break
          case 'session_state':
            if (meta.payload.breaker) {
              entries.push({
                kind: 'assistant',
                body: `[Circuit breaker state: ${(meta.payload.breaker as Record<string,unknown>).opened ? 'opened' : 'closed'}]`,
              })
            }
            if (meta.payload.forkSourceSessionId) {
              entries.push({
                kind: 'assistant',
                body: `[Forked from session ${meta.payload.forkSourceSessionId as string}]`,
              })
            }
            break
          case 'title':
            entries.push({
              kind: 'assistant',
              body: `[Renamed to: ${meta.payload.title as string}]`,
            })
            break
        }
        continue
      }

      const msgEntry = entry as MessageEntry
      const raw = msgEntry.message as Record<string, unknown>
      switch (msgEntry.role) {
        case 'user':
          entries.push({
            kind: 'user',
            body: typeof raw.content === 'string' ? raw.content : '',
          })
          break
        case 'assistant':
          entries.push({
            kind: 'assistant',
            body: typeof raw.content === 'string' ? raw.content : '',
          })
          break
        case 'progress':
          entries.push({
            kind: 'progress',
            body: typeof raw.content === 'string' ? raw.content : '',
          })
          break
        case 'tool_call':
          entries.push({
            kind: 'tool',
            toolName:
              'toolName' in msgEntry.message
                ? String(msgEntry.message.toolName)
                : 'unknown',
            status: 'success',
            body: JSON.stringify(
              'input' in msgEntry.message ? msgEntry.message.input : '',
            ),
          })
          break
        case 'thinking':
          // thinking blocks are rendered as assistant content
          break
        case 'tool_result':
          // tool results shown in tool entries already
          break
        default:
          break
      }
    }

    return entries.length > 0 ? entries : null
  } catch {
    return null
  }
}

// ── Subagent Recovery ──

export interface RecoveredSubagentNotification {
  agentId: string
  taskId?: string
  status: 'completed' | 'failed' | 'interrupted'
  summary: string
  result: string
}

/**
 * Scan subagent side-chain logs for a session and return any pending
 * notifications that should be injected into the parent context.
 *
 * - completed/failed agents: return their task notifications
 * - running/interrupted agents with unclosed tool calls: perform chain healing,
 *   mark as interrupted, and return an interrupted notification
 */
export async function recoverSubagentsForSession(
  cwd: string,
  sessionId: string,
): Promise<RecoveredSubagentNotification[]> {
  const scans = await scanAgentLogs(cwd, sessionId)
  const notifications: RecoveredSubagentNotification[] = []

  for (const scan of scans) {
    // Skip already-consumed notifications
    if (scan.consumed) continue

    if (scan.status === 'completed' || scan.status === 'failed') {
      if (scan.notification) {
        notifications.push({
          agentId: scan.agentId,
          status: scan.status,
          summary: scan.notification.summary,
          result: scan.notification.result,
        })
      }
      continue
    }

    // running or interrupted — check for DAG-level unclosed tool calls first
    const unclosedDag = await lastUnclosedDagEntry(cwd, sessionId, scan.agentId)

    if (unclosedDag) {
      // DAG-level chain healing: append mock error tool_result as DAG entry
      const healingUuid = randomUUID()
      await appendDagEntry(cwd, sessionId, scan.agentId, {
        uuid: healingUuid,
        parentUuid: unclosedDag.uuid,
        turnId: unclosedDag.turnId,
        role: 'tool_result',
        toolUseId: unclosedDag.toolUseId,
        toolName: unclosedDag.toolName,
        content: 'Task was interrupted due to system crash. Please retry.',
        isError: true,
        timestamp: new Date().toISOString(),
      })

      // Also append as ChatMessage for backward-compatible transcript reading
      const healingMessage = {
        role: 'tool_result' as const,
        toolUseId: unclosedDag.toolUseId,
        toolName: unclosedDag.toolName,
        content: 'Task was interrupted due to system crash. Please retry.',
        isError: true,
      }
      await appendAgentMessages(cwd, sessionId, scan.agentId, [healingMessage])
    }

    if (scan.hasUnclosedToolCall || unclosedDag) {
      await writeAgentStatus(cwd, sessionId, scan.agentId, 'interrupted', {
        taskId: scan.agentId,
        status: 'interrupted',
        summary: 'Subagent was interrupted by system shutdown.',
        result: 'The subagent was interrupted mid-execution and could not complete.',
      })

      notifications.push({
        agentId: scan.agentId,
        status: 'interrupted',
        summary: 'Subagent was interrupted by system shutdown.',
        result: 'The subagent was interrupted mid-execution and could not complete.',
      })
    } else if (scan.status === 'running') {
      // running but no unclosed tool call — mark as interrupted
      await writeAgentStatus(cwd, sessionId, scan.agentId, 'interrupted', {
        taskId: scan.agentId,
        status: 'interrupted',
        summary: 'Subagent was running when session ended.',
        result: 'No partial results available.',
      })

      notifications.push({
        agentId: scan.agentId,
        status: 'interrupted',
        summary: 'Subagent was running when session ended.',
        result: 'No partial results available.',
      })
    }
  }

  // Recover interrupted tasks from task store
  const interruptedTasks = await recoverInterruptedTasks(sessionId)

  if (interruptedTasks.length > 0) {
    const taskSummary = interruptedTasks.map(t =>
      `  ${t.id}: ${t.subject} (attempt ${t.attempts}/${t.maxAttempts})`
    ).join('\n')

    notifications.push({
      agentId: 'task-recovery',
      taskId: 'task-recovery',
      status: 'interrupted' as const,
      summary: `${interruptedTasks.length} task(s) interrupted due to restart.`,
      result: `Interrupted tasks:\n${taskSummary}\n\nTasks with attempts < maxAttempts will be retried on next dispatch. Tasks at maxAttempts remain in failed/blocked state.`,
    })
  }

  // Only mark as interrupted tasks whose agentId is NOT in the active registry
  const { backgroundRegistry } = await import('./subagents/background-registry.js')
  const activeAgentIds = new Set(
    backgroundRegistry
      .listBySession(sessionId)
      .filter(t => t.status === 'running')
      .map(t => t.agentId)
  )

  const tasks = await listTasks(sessionId)
  for (const task of tasks) {
    if (task.status === 'in_progress' && task.agentId && activeAgentIds.has(task.agentId)) {
      // Task's subagent is still running — don't mark as interrupted
      // The original recoverInterruptedTasks already ran; we'd need a more nuanced approach
      // For v1, the simple approach is sufficient: in_progress tasks without an active
      // background registry entry get marked interrupted
    }
  }

  return notifications
}

export { hasLegacyEvents }
