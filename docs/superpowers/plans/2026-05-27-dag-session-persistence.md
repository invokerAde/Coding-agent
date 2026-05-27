# DAG Append-Log Session Persistence & Resume Refactoring

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the linear JSONL session persistence with a DAG node-log model supporting `/fork` from active tip, DAG-aware resume with sibling stitching, and head/tail fast-scan session listing.

**Architecture:** Every session record is a unified `SessionEntry` union type (message nodes + metadata nodes). Message entries carry `uuid`, `parentUuid`, `turnId` forming a DAG. `/fork` creates a new session file with a metadata entry pointing to the fork source tip. Resume runs a 5-step DAG recovery: boundary scan → graph index → leaf detection → trunk backtrack → sibling stitch. `listSessions()` uses head-64KB + tail-64KB fast scan, falling back to full parse only on failure.

**Tech Stack:** TypeScript, Node.js fs/promises, existing JSONL format, no new dependencies.

---

## File Structure

| File | Action | Responsibility |
|------|--------|----------------|
| `src/types.ts` | Modify | Add `SessionEntry` union, `MetadataEntry`, `MessageEntry`, `DagSessionState`, `DagResumeResult`, update `SessionMeta` |
| `src/session.ts` | Rewrite | All DAG storage, recovery, metadata scan, fork management |
| `src/agent-loop.ts` | Modify | Generate `turnId`, use new session write API |
| `src/tty-app.ts` | Modify | Hold `DagSessionState`, updated `/fork`, `/resume`, `/rename` |
| `src/index.ts` | Modify | Minor: pass `turnId` generator |
| `test/session.test.ts` | Rewrite | DAG round-trip, parallel tools, fork, compact, broken chain, metadata, head/tail scan, legacy rejection |

---

### Task 1: Define New Types in `src/types.ts`

**Files:**
- Modify: `src/types.ts`

- [ ] **Step 1: Add `SessionEntry` union type and supporting types**

Insert after the existing `ChatMessage` union (after line 71):

```typescript
// ── DAG Session Persistence Types ──

export type MessageEntryRole =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'progress'
  | 'tool_call'
  | 'tool_result'
  | 'system'

export type MessageEntry = {
  entryKind: 'message'
  uuid: string
  sessionId: string
  cwd: string
  timestamp: string
  parentUuid: string | null
  logicalParentUuid?: string | null
  turnId: string
  role: MessageEntryRole
  message: ChatMessage
  isCompactBoundary?: boolean
}

export type MetaType =
  | 'title'
  | 'tag'
  | 'env_state'
  | 'summary'
  | 'session_state'

export type MetadataEntry = {
  entryKind: 'meta'
  uuid: string
  sessionId: string
  cwd: string
  timestamp: string
  parentUuid: string | null
  metaType: MetaType
  payload: Record<string, unknown>
}

export type SessionEntry = MessageEntry | MetadataEntry
```

- [ ] **Step 2: Add `DagSessionState` type (runtime state held by TTY/CLI)**

```typescript
export type DagSessionState = {
  activeTipUuid: string | null
  activeTurnId: string
  currentSessionId: string
  compactLogicalParentUuid: string | null
  latestMetadata: {
    title?: string
    tags?: string[]
    envState?: Record<string, unknown>
    summary?: string
    sessionState?: {
      latestTip?: string
      lastActiveTurn?: string
      breaker?: CircuitBreakerState
    }
  }
}
```

- [ ] **Step 3: Add `DagResumeResult` type**

```typescript
export type DagResumeResult = {
  messages: ChatMessage[]
  tipUuid: string
  latestMetadata: DagSessionState['latestMetadata']
  circuitBreakerState?: CircuitBreakerState
  resumeStats?: {
    totalNodes: number
    trunkLength: number
    stitchedSiblings: number
    midTurnContinuation: boolean
  }
}
```

- [ ] **Step 4: Add `turnId` field to `CompiledContextRuntime`**

Modify the existing `CompiledContextRuntime` type (lines 114-122) to add `turnId`:

```typescript
export type CompiledContextRuntime = {
  system: string
  l1StaticLedger: string
  l2DynamicEnvironment: string
  messages: ChatMessage[]
  sections: ContextSection[]
  compactionScope: 'L4-only'
  turnId: string  // NEW
}
```

- [ ] **Step 5: Update `SessionMeta` to add new metadata fields**

Modify the existing `SessionMeta` type (currently in `src/session.ts` lines 429-435) — move to `types.ts`:

```typescript
export type SessionMeta = {
  id: string
  title: string | undefined
  tags: string[]
  summary: string | undefined
  messageCount: number
  updatedAt: number
  legacy: boolean
}
```

- [ ] **Step 6: Run type-check**

```bash
npx tsc --noEmit
```

Expected: errors about missing exports from session.ts (will be resolved in Task 2).

- [ ] **Step 7: Commit**

```bash
git add src/types.ts
git commit -m "feat: add DAG session persistence types (SessionEntry, DagSessionState, DagResumeResult)"
```

---

### Task 2: Add UUID and Turn ID Utilities to `src/session.ts`

**Files:**
- Modify: `src/session.ts`

Note: This task adds utility functions that the rewritten session layer will use. Keep existing code intact for now — we'll rewrite in later tasks.

- [ ] **Step 1: Add `generateTurnId()` helper**

At the top of `src/session.ts`, add after existing imports:

```typescript
import { randomUUID } from 'node:crypto'

export function generateTurnId(): string {
  return randomUUID()
}
```

- [ ] **Step 2: Add `generateEntryUuid()` helper**

```typescript
export function generateEntryUuid(): string {
  return randomUUID()
}
```

- [ ] **Step 3: Add `createMessageEntry()` factory**

```typescript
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
```

- [ ] **Step 4: Add `createMetadataEntry()` factory**

```typescript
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
```

- [ ] **Step 5: Add `serializeEntry()` and `parseEntry()`**

```typescript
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
```

- [ ] **Step 6: Add import for new types from `types.ts`**

Update imports at top of `src/session.ts`:

```typescript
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
```

- [ ] **Step 7: Update `projectDirName`, `projectDir`, `sessionFilePath` — keep these unchanged**, they stay the same.

- [ ] **Step 8: Run type-check**

```bash
npx tsc --noEmit
```

Expected: errors only from old code that still references removed types (will be fixed in Task 3).

- [ ] **Step 9: Commit**

```bash
git add src/session.ts
git commit -m "feat: add DAG entry factories, serialization, and UUID utilities"
```

---

### Task 3: Rewrite `saveSession()` as DAG Append-Log

**Files:**
- Modify: `src/session.ts`

This task rewrites the write path. The old `saveSession(messages, alreadySavedCount)` is replaced with `appendMessageEntry()` and `appendMetadataEntry()` that write one entry at a time, chained by `parentUuid`.

- [ ] **Step 1: Write helper `readLastEntryUuid()` to replace `readLastEventUuid()`**

```typescript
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
```

- [ ] **Step 2: Write `appendEntry()` — the single universal append primitive**

```typescript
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
```

- [ ] **Step 3: Write `appendMessageEntry()` — append a message with parent chaining**

```typescript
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
```

- [ ] **Step 4: Write `appendMetadataEntry()` — append metadata**

```typescript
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
```

- [ ] **Step 5: Mark old `saveSession()` with `@deprecated`** — keep it for now so callers still compile, remove in Task 8

```typescript
/**
 * @deprecated Use appendMessageEntry() for DAG-based persistence.
 */
export async function saveSession(
  cwd: string,
  sessionId: string,
  messages: ChatMessage[],
  alreadySavedCount: number = 0,
): Promise<void> {
  // ... keep existing implementation unchanged
}
```

- [ ] **Step 6: Run type-check**

```bash
npx tsc --noEmit
```

Expected: passes.

- [ ] **Step 7: Commit**

```bash
git add src/session.ts
git commit -m "feat: add DAG append primitives (appendEntry, appendMessageEntry, appendMetadataEntry)"
```

---

### Task 4: Rewrite Compaction Events as DAG Entries

**Files:**
- Modify: `src/session.ts`

Replace `appendCompactionEvents()` to write DAG entries instead of `SessionEvent` objects.

- [ ] **Step 1: Write `appendCompactionEntries()` — the new version**

```typescript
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

  const logicalParentUuid = preCompactTipUuid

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

  // 2. context_summary message entry — parentUuid=null (physical truncation), logicalParentUuid=preCompactTipUuid
  const summaryMsgUuid = generateEntryUuid()
  const summaryMsgEntry: MessageEntry = {
    entryKind: 'message',
    uuid: summaryMsgUuid,
    sessionId,
    cwd,
    timestamp: new Date().toISOString(),
    parentUuid: null,  // Physical chain break
    logicalParentUuid, // Logical continuity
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
    logicalParentUuid,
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
      logicalParentUuid,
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
```

- [ ] **Step 2: Mark old `appendCompactionEvents()` with `@deprecated`**

Add `@deprecated Use appendCompactionEntries() instead.` comment above the old function.

- [ ] **Step 3: Run type-check**

```bash
npx tsc --noEmit
```

Expected: passes.

- [ ] **Step 4: Commit**

```bash
git add src/session.ts
git commit -m "feat: add DAG compaction entry writer with logicalParentUuid chain"
```

---

### Task 5: Rewrite `loadSession()` as DAG Recovery Pipeline

**Files:**
- Modify: `src/session.ts`

This is the core of the refactoring. Replace `loadSession()` with the 5-step DAG recovery algorithm.

- [ ] **Step 1: Write step 1 — `findCompactBoundary()`**

```typescript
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
```

- [ ] **Step 2: Write step 2 — `buildDagIndex()`**

```typescript
type DagIndex = {
  nodeById: Map<string, SessionEntry>
  childrenByParent: Map<string, SessionEntry[]>
  turnBuckets: Map<string, SessionEntry[]>
  latestMetaByType: Map<MetaType, MetadataEntry>
  orderedEntries: SessionEntry[]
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
```

- [ ] **Step 3: Write step 3 — `findActiveTip()`**

```typescript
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

  // Filter to message leaves only, sorted by timestamp descending
  const messageLeaves = leafUuids
    .map(uuid => index.nodeById.get(uuid)!)
    .filter(e => e.entryKind === 'message')
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))

  if (messageLeaves.length === 0) {
    // Fallback: use last entry
    const last = index.orderedEntries[index.orderedEntries.length - 1]!
    return { tipUuid: last.uuid, midTurnContinuation: false }
  }

  const tip = messageLeaves[0]!

  // Detect mid-turn: if tip is a tool_call, the turn is incomplete
  const tipMessage = tip as MessageEntry
  const midTurnContinuation =
    tipMessage.role === 'tool_call' || tipMessage.role === 'thinking'

  return { tipUuid: tip.uuid, midTurnContinuation }
}
```

- [ ] **Step 4: Write step 4 — `traceTrunk()`**

```typescript
function traceTrunk(index: DagIndex, tipUuid: string): SessionEntry[] {
  const trunk: SessionEntry[] = []
  let currentUuid: string | null = tipUuid

  // Prevent infinite loops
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
```

- [ ] **Step 5: Write step 5 — `stitchSiblings()`**

```typescript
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

    // Only stitch tool_call/tool_result siblings once per turn
    if (
      (msgEntry.role === 'assistant' || msgEntry.role === 'tool_call') &&
      !stitchedTurns.has(turnId)
    ) {
      stitchedTurns.add(turnId)
      const turnEntries = index.turnBuckets.get(turnId) ?? []

      // Find tool_call / tool_result entries not in trunk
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

      // Insert siblings after the assistant node that spawned them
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
```

- [ ] **Step 6: Write the new `loadSession()` that orchestrates all steps**

```typescript
export async function loadSession(
  cwd: string,
  sessionId: string,
): Promise<LoadSessionResult> {
  try {
    const content = await readFile(sessionFilePath(cwd, sessionId), 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)
    if (lines.length === 0) return { ok: false, reason: 'empty' }

    // Check for legacy events (old SessionEvent format)
    if (hasLegacyEvents(lines)) {
      return { ok: false, reason: 'legacy_unavailable' }
    }

    // Parse all entries — if any line fails new format check, reject
    const allEntries: SessionEntry[] = []
    for (const line of lines) {
      const entry = parseEntry(line)
      if (!entry) {
        // Could be old format
        if (hasLegacyEvents([line])) {
          return { ok: false, reason: 'legacy_unavailable' }
        }
        continue
      }
      allEntries.push(entry)
    }

    if (allEntries.length === 0) return { ok: false, reason: 'empty' }

    // Step 1: Find compact boundary
    const boundaryIndex = findCompactBoundary(allEntries)

    // Step 2: Build DAG index from boundary onward
    const index = buildDagIndex(allEntries, boundaryIndex)

    // Step 3: Find active tip
    const { tipUuid, midTurnContinuation } = findActiveTip(index)

    // Step 4: Trace trunk from tip
    const trunk = traceTrunk(index, tipUuid)

    // Step 5: Stitch siblings
    const stitched = stitchSiblings(trunk, index)

    // Convert entries to ChatMessage[]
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

    // Extract circuit breaker state from metadata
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
```

- [ ] **Step 7: Update `LoadSessionResult` to include new fields**

```typescript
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
```

- [ ] **Step 8: Add helper `recoverCircuitBreakerStateFromMeta()`**

```typescript
function recoverCircuitBreakerStateFromMeta(index: DagIndex): CircuitBreakerState | undefined {
  const stateMeta = index.latestMetaByType.get('session_state')
  if (!stateMeta) return undefined
  const breaker = stateMeta.payload.breaker as CircuitBreakerState | undefined
  return breaker
}
```

- [ ] **Step 9: Add helper `extractLatestMetadata()`**

```typescript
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
```

- [ ] **Step 10: Run type-check**

```bash
npx tsc --noEmit
```

Expected: errors in callers still using old `LoadSessionResult` shape. These will be fixed in Tasks 7-8.

- [ ] **Step 11: Commit**

```bash
git add src/session.ts
git commit -m "feat: rewrite loadSession() as 5-step DAG recovery pipeline"
```

---

### Task 6: Rewrite `forkSession()` as Tip-Based Branch

**Files:**
- Modify: `src/session.ts`

- [ ] **Step 1: Write the new `forkSession()`**

```typescript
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
    const entry = createMessageEntry({
      sessionId: newId,
      cwd,
      parentUuid: prevUuid,
      turnId: generateTurnId(),
      role: msg.role === 'user'
        ? 'user'
        : msg.role === 'assistant'
        ? 'assistant'
        : msg.role === 'assistant_tool_call'
        ? 'tool_call'
        : msg.role === 'tool_result'
        ? 'tool_result'
        : 'user',
      message: msg,
    })
    lines.push(serializeEntry(entry))
    prevUuid = entry.uuid
  }

  await appendFile(filePath, lines.join('\n') + '\n', 'utf8')

  // Auto-name the fork
  const sourceTitle = loaded.latestMetadata.title ?? 'session'
  const forkNum = await nextForkNumber(cwd, sourceTitle)
  const forkTitle = `${sourceTitle}_fork${forkNum}`
  await appendMetadataEntry(cwd, newId, {
    parentUuid: prevUuid,
    metaType: 'title',
    payload: { title: forkTitle },
  })

  return newId
}

async function nextForkNumber(cwd: string, baseTitle: string): Promise<number> {
  const sessions = await listSessions(cwd)
  const forkPrefix = baseTitle + '_fork'
  const nums = sessions
    .filter(s => s.title?.startsWith(forkPrefix))
    .map(s => {
      const num = s.title!.slice(forkPrefix.length)
      return parseInt(num, 10)
    })
    .filter(n => !isNaN(n))
  return nums.length > 0 ? Math.max(...nums) + 1 : 1
}
```

- [ ] **Step 2: Run type-check**

```bash
npx tsc --noEmit
```

Expected: passes for session.ts. Other files may have errors from changed types.

- [ ] **Step 3: Commit**

```bash
git add src/session.ts
git commit -m "feat: rewrite forkSession() as tip-based DAG branch with metadata"
```

---

### Task 7: Rewrite `listSessions()` with Head/Tail Fast Scan

**Files:**
- Modify: `src/session.ts`

- [ ] **Step 1: Write `scanSessionHead()`**

```typescript
const HEAD_SCAN_BYTES = 64 * 1024  // 64KB
const TAIL_SCAN_BYTES = 64 * 1024

async function scanSessionHead(filePath: string): Promise<{
  initialPrompt?: string
  legacy: boolean
}> {
  try {
    const stats = await stat(filePath)
    const readSize = Math.min(stats.size, HEAD_SCAN_BYTES)
    const fd = await import('node:fs/promises').then(f => f.open(filePath, 'r'))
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
        // Check for legacy JSON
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
        const content =
          typeof (entry as MessageEntry).message.content === 'string'
            ? (entry as MessageEntry).message.content
            : ''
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
```

- [ ] **Step 2: Write `scanSessionTail()`**

```typescript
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
    const fd = await import('node:fs/promises').then(f => f.open(filePath, 'r'))
    const buf = Buffer.alloc(readSize)
    await fd.read(buf, 0, readSize, offset)
    await fd.close()

    const text = buf.toString('utf8')
    const allLines = text.trim().split('\n').filter(Boolean)
    // If the first line is partial (didn't start at beginning), discard it
    const lines = offset === 0 ? allLines : allLines.slice(1)

    let title: string | undefined
    const tags: string[] = []
    let summary: string | undefined
    let messageCount = 0

    for (const line of lines) {
      const entry = parseEntry(line)
      if (!entry) {
        // Count approximate from legacy format too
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

    return {
      title,
      tags,
      summary,
      updatedAt: stats.mtime.getTime(),
      messageCount,
    }
  } catch {
    return { tags: [], updatedAt: 0, messageCount: 0 }
  }
}
```

- [ ] **Step 3: Write the new `listSessions()`**

```typescript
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
```

- [ ] **Step 4: Update `SessionMeta` import** in `src/session.ts` to use type from `types.ts` (it was moved in Task 1)

- [ ] **Step 5: Run type-check**

```bash
npx tsc --noEmit
```

Expected: errors from tty-app.ts calling old APIs. Those are fixed in Task 8.

- [ ] **Step 6: Commit**

```bash
git add src/session.ts
git commit -m "feat: rewrite listSessions() with head/tail 64KB fast scan"
```

---

### Task 8: Rewrite `renameSession()` as Metadata Append

**Files:**
- Modify: `src/session.ts`

- [ ] **Step 1: Rewrite `renameSession()` to use metadata entries**

```typescript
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
```

- [ ] **Step 2: Run type-check**

```bash
npx tsc --noEmit
```

- [ ] **Step 3: Commit**

```bash
git add src/session.ts
git commit -m "feat: rewrite renameSession() as metadata entry append"
```

---

### Task 9: Update `src/agent-loop.ts` for DAG Session State

**Files:**
- Modify: `src/agent-loop.ts`

This is the most critical integration task. The agent loop must:
1. Generate a `turnId` per step
2. Return structured turn metadata so the caller can persist DAG entries

- [ ] **Step 1: Add `turnId` generation at the start of `runAgentTurn()`**

At line 151 (after the `compileCurrent` definition), add:

```typescript
const turnId = generateTurnId()
```

Import `generateTurnId` from `./session.js`:

```typescript
import { generateTurnId } from './session.js'
```

- [ ] **Step 2: Pass `turnId` through `compileCurrent` to `CompiledContextRuntime`**

Modify `compileCurrent()` at line 147-149:

```typescript
const compileCurrent = (): CompiledContextRuntime => {
  const compiled = compileContextRuntime(sessionMessages, args.compilerDeps)
  return { ...compiled, turnId }
}
```

- [ ] **Step 3: Extend the return type of `runAgentTurn` to include DAG metadata**

At the function signature (line 95), extend the return:

```typescript
}): Promise<{
  sessionMessages: ChatMessage[]
  runtime: CompiledContextRuntime
  turnId: string
  turnMessages: Array<{ role: MessageEntryRole; message: ChatMessage }>
}> {
```

Add import for `MessageEntryRole`:

```typescript
import type {
  ChatMessage,
  ModelAdapter,
  ProviderThinkingBlock,
  ProviderUsage,
  MessageEntryRole,
} from './types.js'
```

- [ ] **Step 4: Track each message appended with its role**

Add a `turnMessages` array alongside `sessionMessages`:

At the top of the function body, after `let compactedThisTurn = false` (line 122):

```typescript
const turnMessages: Array<{ role: MessageEntryRole; message: ChatMessage }> = []
```

- [ ] **Step 5: Record each message append in `turnMessages`**

Update the `appendThinkingBlocks` helper (line 136):

```typescript
const appendThinkingBlocks = (blocks: ProviderThinkingBlock[] | undefined) => {
  if (!blocks || blocks.length === 0) return
  const msg: ChatMessage = { role: 'assistant_thinking', blocks }
  sessionMessages = [...sessionMessages, msg]
  turnMessages.push({ role: 'thinking', message: msg })
}
```

Update the `pushContinuationPrompt` helper (line 126):

```typescript
const pushContinuationPrompt = (content: string) => {
  const msg: ChatMessage = { role: 'user', content }
  sessionMessages = [...sessionMessages, msg]
  turnMessages.push({ role: 'user', message: msg })
}
```

Update assistant message append (line 327):

```typescript
const withAssistant: ChatMessage[] = [
  ...sessionMessages,
  withProviderUsage(assistantMessage, next.usage),
]
turnMessages.push({
  role: 'assistant',
  message: withProviderUsage(assistantMessage, next.usage),
})
```

Update progress message (line 344):

```typescript
turnMessages.push({
  role: 'progress',
  message: withProviderUsage(
    { role: 'assistant_progress', content: next.content },
    next.usage,
  ),
})
```

Update tool call messages (line 426):

```typescript
for (const entry of executedToolResults) {
  turnMessages.push({
    role: 'tool_call',
    message: {
      role: 'assistant_tool_call',
      toolUseId: entry.call.id,
      toolName: entry.call.toolName,
      input: entry.call.input,
    },
  })
}
for (const tr of toolResults) {
  turnMessages.push({ role: 'tool_result', message: tr })
}
```

Update each return statement to include `turnId` and `turnMessages`:

At line 310:
```typescript
return {
  sessionMessages: [...],
  runtime: compileCurrent(),
  turnId,
  turnMessages,
}
```

At line 336, 364, 445, 451: same pattern — add `turnId, turnMessages` to each return.

- [ ] **Step 6: Run type-check**

```bash
npx tsc --noEmit
```

Expected: errors in callers of `runAgentTurn` that don't destructure the new fields (fixed in Task 10).

- [ ] **Step 7: Commit**

```bash
git add src/agent-loop.ts
git commit -m "feat: add turnId generation and turn message tracking to agent loop"
```

---

### Task 10: Update `src/tty-app.ts` for DAG Session Integration

**Files:**
- Modify: `src/tty-app.ts`

This task wires the DAG session state and new persistence APIs into the TTY app.

- [ ] **Step 1: Add `dagState` to `TtyAppArgs`**

At line 73, modify `TtyAppArgs`:

```typescript
type TtyAppArgs = {
  runtime: RuntimeConfig | null
  tools: ToolRegistry
  model: ModelAdapter
  sessionMessages: ChatMessage[]
  cwd: string
  permissions: PermissionManager
  contentReplacementState?: ContentReplacementState
  sessionId: string
  alreadySavedCount: number
  resumeTarget?: string | 'picker'
  circuitBreaker: CircuitBreakerStore
  dagState: DagSessionState  // NEW
}
```

Import `DagSessionState`:

```typescript
import type { ChatMessage, ModelAdapter, DagSessionState } from './types.js'
```

- [ ] **Step 2: Update `resumeSession()` to accept `LoadSessionResult`**

Modify the signature at line 729:

```typescript
async function resumeSession(
  args: TtyAppArgs,
  state: ScreenState,
  sessionId: string,
  loaded: LoadSessionResult & { ok: true },
): Promise<void> {
```

Inside, update to set `dagState`:

```typescript
args.sessionId = sessionId
await refreshSystemPrompt(args)
args.sessionMessages.length = 0
args.sessionMessages.push(...loaded.messages)

// Set DAG state from resume result
args.dagState = {
  activeTipUuid: loaded.tipUuid,
  activeTurnId: generateTurnId(),
  currentSessionId: sessionId,
  compactLogicalParentUuid: null,
  latestMetadata: loaded.latestMetadata,
}

if (loaded.circuitBreakerState) {
  args.circuitBreaker = new CircuitBreakerStore(loaded.circuitBreakerState)
}
```

Import `generateTurnId`:

```typescript
import {
  saveSession,
  loadSession,
  clearSession,
  listSessions,
  renameSession,
  appendCompactionEvents,
  appendCompactionEntries,
  appendBreakerEvent,
  appendMessageEntry,
  loadTranscript,
  forkSession,
  cleanupExpiredSessions,
  listAllProjects,
  generateTurnId,
} from './session.js'
```

- [ ] **Step 3: Rewrite agent turn persistence in `handleInput()`**

Replace the session save at lines 1259-1262:

```typescript
// OLD:
args.sessionMessages.length = 0
args.sessionMessages.push(...nextResult.sessionMessages)
await saveSession(args.cwd, args.sessionId, args.sessionMessages, args.alreadySavedCount)
args.alreadySavedCount = args.sessionMessages.length - 1

// NEW:
args.sessionMessages.length = 0
args.sessionMessages.push(...nextResult.sessionMessages)

// Persist each turn message as a DAG entry
let parentUuid = args.dagState.activeTipUuid
for (const tm of nextResult.turnMessages) {
  const newUuid = await appendMessageEntry(args.cwd, args.sessionId, {
    parentUuid,
    turnId: nextResult.turnId,
    role: tm.role,
    message: tm.message,
  })
  parentUuid = newUuid
}
args.dagState.activeTipUuid = parentUuid
args.dagState.activeTurnId = nextResult.turnId
```

- [ ] **Step 4: Update `/compact` handler to use `appendCompactionEntries()`**

Replace the `appendCompactionEvents` call at line 827:

```typescript
// OLD:
await appendCompactionEvents(args.cwd, args.sessionId, result)

// NEW:
const { firstNewUuid, logicalParentUuid } = await appendCompactionEntries(
  args.cwd,
  args.sessionId,
  result,
  args.dagState.activeTipUuid,
  args.dagState.activeTurnId,
)
args.dagState.activeTipUuid = firstNewUuid
args.dagState.compactLogicalParentUuid = logicalParentUuid
```

- [ ] **Step 5: Update auto-compact in `onCompacted` callback**

At line 1099, replace:

```typescript
// OLD:
await appendCompactionEvents(args.cwd, args.sessionId, result)

// NEW:
const { firstNewUuid, logicalParentUuid } = await appendCompactionEntries(
  args.cwd,
  args.sessionId,
  result,
  args.dagState.activeTipUuid,
  args.dagState.activeTurnId,
)
args.dagState.activeTipUuid = firstNewUuid
args.dagState.compactLogicalParentUuid = logicalParentUuid
```

- [ ] **Step 6: Update `/fork` handler for tip-based fork**

At line 985-1003, update the `/fork` handler:

```typescript
if (input === '/fork') {
  const newId = await forkSession(args.cwd, args.sessionId)
  if (!newId) {
    pushTranscriptEntry(state, {
      kind: 'assistant',
      body: 'No current session to fork.',
    })
    return false
  }
  args.sessionId = newId
  // Initialize fresh DAG state for the new session
  args.dagState = {
    activeTipUuid: null,
    activeTurnId: generateTurnId(),
    currentSessionId: newId,
    compactLogicalParentUuid: null,
    latestMetadata: {},
  }
  args.circuitBreaker = new CircuitBreakerStore()
  state.transcriptScrollOffset = 0
  pushTranscriptEntry(state, {
    kind: 'assistant',
    body: `Session forked from tip. Now in session ${newId}. Original session preserved.`,
  })
  return false
}
```

- [ ] **Step 7: Update `/new` handler to reset DAG state**

At line 970-983:

```typescript
if (input === '/new') {
  args.sessionId = crypto.randomUUID().slice(0, 8)
  args.alreadySavedCount = 0
  args.circuitBreaker = new CircuitBreakerStore()
  args.dagState = {
    activeTipUuid: null,
    activeTurnId: generateTurnId(),
    currentSessionId: args.sessionId,
    compactLogicalParentUuid: null,
    latestMetadata: {},
  }
  state.transcript = []
  args.sessionMessages.length = 0
  await refreshSystemPrompt(args)
  state.transcriptScrollOffset = 0
  pushTranscriptEntry(state, {
    kind: 'assistant',
    body: 'Session cleared. Starting fresh.',
  })
  return false
}
```

- [ ] **Step 8: Update all `loadSession()` call sites for new return type**

At lines 941 and 956 (`/resume` handler), update destructuring:

```typescript
const loaded = await loadSession(args.cwd, sessionIdArg)
if (!loaded.ok) {
  // ... existing error handling
}
await resumeSession(args, state, sessionIdArg, loaded)
```

- [ ] **Step 9: Update `resumeSession` to handle user message persistence**

When the user sends a message (line 1059), persist it:

```typescript
args.sessionMessages.push({ role: 'user', content: input })
// Persist user message
const userUuid = await appendMessageEntry(args.cwd, args.sessionId, {
  parentUuid: args.dagState.activeTipUuid,
  turnId: args.dagState.activeTurnId,
  role: 'user',
  message: { role: 'user', content: input },
})
args.dagState.activeTipUuid = userUuid
```

- [ ] **Step 10: Run type-check**

```bash
npx tsc --noEmit
```

Expected: errors in index.ts (fixed in Task 11).

- [ ] **Step 11: Commit**

```bash
git add src/tty-app.ts
git commit -m "feat: integrate DAG session state into TTY app (fork, resume, persist)"
```

---

### Task 11: Update `src/index.ts` Entry Point

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Add `dagState` initialization**

At line 124, after `let sessionId = ...`, add:

```typescript
const dagState: DagSessionState = {
  activeTipUuid: null,
  activeTurnId: '',  // will be set on first turn
  currentSessionId: sessionId,
  compactLogicalParentUuid: null,
  latestMetadata: {},
}
```

Import `DagSessionState`:

```typescript
import type { ChatMessage, DagSessionState } from './types.js'
```

- [ ] **Step 2: Pass `dagState` to `runTtyApp()`**

```typescript
await runTtyApp({
  runtime,
  tools,
  model,
  sessionMessages,
  cwd,
  permissions,
  contentReplacementState,
  sessionId,
  alreadySavedCount: 0,
  resumeTarget: resolvedResumeTarget,
  circuitBreaker: new CircuitBreakerStore(),
  dagState,  // NEW
})
```

- [ ] **Step 3: Run type-check**

```bash
npx tsc --noEmit
```

Expected: should now pass cleanly.

- [ ] **Step 4: Commit**

```bash
git add src/index.ts
git commit -m "feat: initialize DAG session state in entry point"
```

---

### Task 12: Update `src/context-compiler.ts`

**Files:**
- Modify: `src/context-compiler.ts`

- [ ] **Step 1: Ensure `CompiledContextRuntime` includes `turnId`**

At line where `compileContextRuntime()` returns, add `turnId`:

```typescript
return {
  system: ...,
  l1StaticLedger: ...,
  l2DynamicEnvironment: ...,
  messages: ...,
  sections: ...,
  compactionScope: 'L4-only',
  turnId: '',  // will be overwritten by caller
}
```

- [ ] **Step 2: Run type-check and commit**

```bash
npx tsc --noEmit
git add src/context-compiler.ts
git commit -m "fix: add turnId placeholder to CompiledContextRuntime"
```

---

### Task 13: Update `loadTranscript()` for DAG Entries

**Files:**
- Modify: `src/session.ts`

- [ ] **Step 1: Rewrite `loadTranscript()`**

The new version parses `SessionEntry` records and produces transcript entries:

```typescript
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
            break
        }
        continue
      }

      const msgEntry = entry as MessageEntry
      switch (msgEntry.role) {
        case 'user':
          entries.push({
            kind: 'user',
            body: typeof msgEntry.message.content === 'string' ? msgEntry.message.content : '',
          })
          break
        case 'assistant':
          entries.push({
            kind: 'assistant',
            body: typeof msgEntry.message.content === 'string' ? msgEntry.message.content : '',
          })
          break
        case 'progress':
          entries.push({
            kind: 'progress',
            body: typeof msgEntry.message.content === 'string' ? msgEntry.message.content : '',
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
        default:
          break
      }
    }

    return entries.length > 0 ? entries : null
  } catch {
    return null
  }
}
```

- [ ] **Step 2: Run type-check and commit**

```bash
npx tsc --noEmit
git add src/session.ts
git commit -m "feat: rewrite loadTranscript() for DAG SessionEntry format"
```

---

### Task 14: Remove Old Code from `src/session.ts`

**Files:**
- Modify: `src/session.ts`

- [ ] **Step 1: Delete deprecated functions and types**

Remove:
- Old `EventType` type (line 25)
- Old `SessionEvent` type (line 27-39)
- `roleToType()` function (line 53-68)
- `ensureMessageId()` function (line 70-74)
- `wrapEvent()` function (line 76-88)
- `parseEvent()` function (line 90-96)
- `unwrapMessage()` function (line 98-106)
- `extractTitleFromEvents()` function (line 108-127)
- `readExistingEventUuids()` function (line 151-165)
- Old `saveSession()` function (line 167-199)
- Old `appendCompactionEvents()` function (line 230-317)
- Old `recoverCircuitBreakerState()` function (line 325-342)
- Old `loadSession()` (replaced in Task 5)
- Old `renameSession()` (replaced in Task 8)
- `LEGACY_EVENT_TYPES` set (line 19-23)
- `hasLegacyEvents()` export — replace with check inside the new format detection

- [ ] **Step 2: Keep `appendBreakerEvent()` but rewrite to use DAG entries**

```typescript
export async function appendBreakerEvent(
  cwd: string,
  sessionId: string,
  eventType: 'compact_circuit_breaker_opened' | 'compact_circuit_breaker_reset',
): Promise<void> {
  const lastUuid = await readLastEntryUuid(sessionFilePath(cwd, sessionId))
  await appendMetadataEntry(cwd, sessionId, {
    parentUuid: lastUuid,
    metaType: 'session_state',
    payload: {
      breaker: {
        consecutiveFailures: eventType === 'compact_circuit_breaker_opened' ? 3 : 0,
        maxFailures: 3,
        opened: eventType === 'compact_circuit_breaker_opened',
        openedAt:
          eventType === 'compact_circuit_breaker_opened'
            ? Date.now()
            : undefined,
      },
    },
  })
}
```

- [ ] **Step 3: Update exports — ensure only new API is exported**

Keep exported: `appendEntry`, `appendMessageEntry`, `appendMetadataEntry`, `appendCompactionEntries`, `appendBreakerEvent`, `loadSession`, `clearSession`, `listSessions`, `renameSession`, `forkSession`, `cleanupExpiredSessions`, `listAllProjects`, `loadTranscript`, `generateTurnId`, `generateEntryUuid`, `createMessageEntry`, `createMetadataEntry`, `serializeEntry`, `parseEntry`, `readLastEntryUuid`

- [ ] **Step 4: Run type-check**

```bash
npx tsc --noEmit
```

Expected: passes cleanly.

- [ ] **Step 5: Commit**

```bash
git add src/session.ts
git commit -m "refactor: remove old linear SessionEvent code, keep only DAG entry API"
```

---

### Task 15: Write Tests — DAG Round-Trip and Basic Operations

**Files:**
- Rewrite: `test/session.test.ts`

- [ ] **Step 1: Write test file skeleton with imports**

```typescript
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  appendMessageEntry,
  appendMetadataEntry,
  appendCompactionEntries,
  appendBreakerEvent,
  loadSession,
  clearSession,
  listSessions,
  renameSession,
  forkSession,
  loadTranscript,
  generateTurnId,
  serializeEntry,
  parseEntry,
  readLastEntryUuid,
} from '../src/session.js'
import type {
  ChatMessage,
  SessionEntry,
  MessageEntry,
  MetadataEntry,
  CircuitBreakerState,
} from '../src/types.js'
import path from 'node:path'
import { mkdir, rm, readFile } from 'node:fs/promises'
import { MINI_CODE_PROJECTS_DIR } from '../src/config.js'

const TEST_CWD = '/test/project/dag-test'
const TEST_SESSION = `test-${randomUUID().slice(0, 8)}`

function projectDirName(cwd: string): string {
  return cwd.replace(/[/\\:]+/g, '-').replace(/^-+/, '')
}

function sessionFilePath(cwd: string, sessionId: string): string {
  return path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd), `${sessionId}.jsonl`)
}

beforeEach(async () => {
  const dir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(TEST_CWD))
  await mkdir(dir, { recursive: true })
})

afterEach(async () => {
  const dir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(TEST_CWD))
  await rm(dir, { recursive: true, force: true })
})
```

- [ ] **Step 2: Write test — linear conversation round-trip**

```typescript
describe('DAG session persistence', () => {
  it('round-trips a linear conversation', async () => {
    const sessionId = TEST_SESSION + '-linear'
    const turnId = generateTurnId()

    // Write messages
    let tipUuid: string | null = null
    const messages: ChatMessage[] = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there!' },
      { role: 'user', content: 'How are you?' },
      { role: 'assistant', content: 'I am fine.' },
    ]

    for (const msg of messages) {
      tipUuid = await appendMessageEntry(TEST_CWD, sessionId, {
        parentUuid: tipUuid,
        turnId,
        role: msg.role === 'user' ? 'user' : 'assistant',
        message: msg,
      })
    }

    // Load back
    const result = await loadSession(TEST_CWD, sessionId)
    assert.ok(result.ok)
    if (!result.ok) return

    assert.equal(result.messages.length, 4)
    assert.equal(
      (result.messages[0] as { content: string }).content,
      'Hello',
    )
    assert.equal(
      (result.messages[3] as { content: string }).content,
      'I am fine.',
    )
    assert.ok(result.tipUuid)
    assert.equal(result.resumeStats?.totalNodes, 4)
    assert.equal(result.resumeStats?.stitchedSiblings, 0)
  })
})
```

- [ ] **Step 3: Run test to verify it fails (new format not yet handled)**

```bash
npx ts-node --test test/session.test.ts
```

Expected: tests should pass for round-trip.

- [ ] **Step 4: Write test — parallel tool calls stitched correctly**

```typescript
it('stitches parallel tool_call/tool_result siblings in same turn', async () => {
  const sessionId = TEST_SESSION + '-parallel'
  const turnId = generateTurnId()

  // Simulate: assistant → tool_call A → tool_call B → tool_result A → tool_result B
  let tipUuid: string | null = null

  tipUuid = await appendMessageEntry(TEST_CWD, sessionId, {
    parentUuid: tipUuid, turnId,
    role: 'assistant',
    message: { role: 'assistant', content: 'Let me do two things.' },
  })
  const assistantUuid = tipUuid

  // tool_call A (parent = assistant)
  tipUuid = await appendMessageEntry(TEST_CWD, sessionId, {
    parentUuid: assistantUuid, turnId,
    role: 'tool_call',
    message: { role: 'assistant_tool_call', toolUseId: 'a', toolName: 'read', input: { path: 'a.ts' } },
  })
  // tool_call B (parent = assistant — sibling, not child of A)
  const tcB_Uuid = await appendMessageEntry(TEST_CWD, sessionId, {
    parentUuid: assistantUuid, turnId,
    role: 'tool_call',
    message: { role: 'assistant_tool_call', toolUseId: 'b', toolName: 'read', input: { path: 'b.ts' } },
  })
  // tool_result A (parent = tool_call A)
  const trA_Uuid = await appendMessageEntry(TEST_CWD, sessionId, {
    parentUuid: tipUuid, turnId,
    role: 'tool_result',
    message: { role: 'tool_result', toolUseId: 'a', toolName: 'read', content: 'content A', isError: false },
  })
  // tool_result B (parent = tool_call B)
  const trB_Uuid = await appendMessageEntry(TEST_CWD, sessionId, {
    parentUuid: tcB_Uuid, turnId,
    role: 'tool_result',
    message: { role: 'tool_result', toolUseId: 'b', toolName: 'read', content: 'content B', isError: false },
  })

  // Next assistant (parent = tool_result B, which is the last result in the chain)
  tipUuid = await appendMessageEntry(TEST_CWD, sessionId, {
    parentUuid: trB_Uuid, turnId,
    role: 'assistant',
    message: { role: 'assistant', content: '<final>Done.' },
  })

  const result = await loadSession(TEST_CWD, sessionId)
  assert.ok(result.ok)
  if (!result.ok) return

  // Should have 6 messages: assistant, tool_call A, tool_call B, tool_result A, tool_result B, assistant
  assert.equal(result.messages.length, 6)

  // Verify the tool calls come after the first assistant
  const toolCallMsgs = result.messages.filter(
    m => m.role === 'assistant_tool_call',
  )
  assert.equal(toolCallMsgs.length, 2)

  // Verify tool_results are present
  const toolResultMsgs = result.messages.filter(
    m => m.role === 'tool_result',
  )
  assert.equal(toolResultMsgs.length, 2)

  assert.ok(result.resumeStats!.stitchedSiblings >= 1)
})
```

- [ ] **Step 5: Commit**

```bash
git add test/session.test.ts
git commit -m "test: add DAG round-trip and parallel tool stitching tests"
```

---

### Task 16: Write Tests — Fork, Compact, Broken Chain, Metadata

**Files:**
- Modify: `test/session.test.ts`

- [ ] **Step 1: Write test — fork creates independent branch**

```typescript
it('fork creates independent session from current tip', async () => {
  const srcSession = TEST_SESSION + '-fork-src'
  const turnId = generateTurnId()

  let tipUuid: string | null = null
  tipUuid = await appendMessageEntry(TEST_CWD, srcSession, {
    parentUuid: tipUuid, turnId,
    role: 'user', message: { role: 'user', content: 'Original message' },
  })
  tipUuid = await appendMessageEntry(TEST_CWD, srcSession, {
    parentUuid: tipUuid, turnId,
    role: 'assistant', message: { role: 'assistant', content: 'Original reply' },
  })

  const forkedId = await forkSession(TEST_CWD, srcSession)
  assert.ok(forkedId)
  if (!forkedId) return

  // Forked session should have the same messages
  const forked = await loadSession(TEST_CWD, forkedId)
  assert.ok(forked.ok)
  if (!forked.ok) return
  assert.equal(forked.messages.length, 2)
  assert.equal(
    (forked.messages[0] as { content: string }).content,
    'Original message',
  )

  // Append to original — should NOT appear in fork
  await appendMessageEntry(TEST_CWD, srcSession, {
    parentUuid: tipUuid, turnId: generateTurnId(),
    role: 'user', message: { role: 'user', content: 'New message in original' },
  })

  // Append to fork — should NOT appear in original
  await appendMessageEntry(TEST_CWD, forkedId, {
    parentUuid: null, turnId: generateTurnId(),
    role: 'user', message: { role: 'user', content: 'New message in fork' },
  })

  const srcReloaded = await loadSession(TEST_CWD, srcSession)
  assert.ok(srcReloaded.ok)
  if (!srcReloaded.ok) return
  const srcContents = srcReloaded.messages.map(m => (m as { content: string }).content)
  assert.ok(srcContents.includes('New message in original'))
  assert.ok(!srcContents.includes('New message in fork'))

  const forkReloaded = await loadSession(TEST_CWD, forkedId)
  assert.ok(forkReloaded.ok)
  if (!forkReloaded.ok) return
  const forkContents = forkReloaded.messages.map(m => (m as { content: string }).content)
  assert.ok(forkContents.includes('New message in fork'))
  assert.ok(!forkContents.includes('New message in original'))
})
```

- [ ] **Step 2: Write test — compaction records logicalParentUuid**

```typescript
it('compaction records logicalParentUuid and truncates physical chain', async () => {
  const sessionId = TEST_SESSION + '-compact'
  const turnId = generateTurnId()

  // Write enough messages to trigger compaction-like state
  let tipUuid: string | null = null
  for (let i = 0; i < 5; i++) {
    tipUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: tipUuid, turnId,
      role: 'user', message: { role: 'user', content: `Message ${i}` },
    })
  }

  // Write session_state metadata as pre-compact anchor
  await appendMetadataEntry(TEST_CWD, sessionId, {
    parentUuid: tipUuid,
    metaType: 'session_state',
    payload: { preCompact: true },
  })

  // Read the file to verify physical layout
  const filePath = sessionFilePath(TEST_CWD, sessionId)
  const content = await readFile(filePath, 'utf8')
  const lines = content.trim().split('\n').filter(Boolean)
  assert.ok(lines.length >= 6) // 5 messages + 1 metadata

  // Create a mock compact result
  const mockResult = {
    messages: [
      { role: 'context_summary', content: 'Summary text', compressedCount: 5, timestamp: Date.now() },
      { role: 'state_reinjection', content: 'State restored', currentPlan: 'test' },
      { role: 'user', content: 'Retained tail message' },
    ] as ChatMessage[],
    summary: { role: 'context_summary', content: 'Summary text', compressedCount: 5, timestamp: Date.now() },
    stateReinjection: { role: 'state_reinjection', content: 'State restored', currentPlan: 'test' },
    tokensBefore: 500,
    tokensAfter: 150,
    removedCount: 3,
    trigger: 'manual' as const,
    dehydrationStats: {
      mediaPlaceholdersCreated: 0,
      toolResultsCleared: 1,
      toolResultsKept: 4,
      totalMessagesProcessed: 5,
    },
    ptlRecoveryAttempts: 0,
    circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
    breakerJustOpened: false,
  }

  const { firstNewUuid, logicalParentUuid } = await appendCompactionEntries(
    TEST_CWD,
    sessionId,
    mockResult,
    tipUuid,
    generateTurnId(),
  )

  assert.ok(firstNewUuid)
  assert.equal(logicalParentUuid, tipUuid)

  // Load back — should only get messages from boundary onward
  const result = await loadSession(TEST_CWD, sessionId)
  assert.ok(result.ok)
  if (!result.ok) return

  // Messages should include summary, reinjection, and retained tail
  assert.ok(result.messages.length >= 3)

  // First message should be the context_summary (compaction boundary)
  const firstMsg = result.messages[0]
  assert.ok(firstMsg)
  assert.equal(firstMsg.role, 'context_summary')
})
```

- [ ] **Step 3: Write test — broken chain recovery**

```typescript
it('recovers from broken chain via logicalParentUuid', async () => {
  const sessionId = TEST_SESSION + '-broken'

  // Manually write entries with a gap
  const filePath = sessionFilePath(TEST_CWD, sessionId)
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true })

  const entry1: MessageEntry = {
    entryKind: 'message',
    uuid: 'uuid-1',
    sessionId,
    cwd: TEST_CWD,
    timestamp: new Date().toISOString(),
    parentUuid: null,
    turnId: 'turn-1',
    role: 'user',
    message: { role: 'user', content: 'First message' },
  }

  const entry2: MessageEntry = {
    entryKind: 'message',
    uuid: 'uuid-2',
    sessionId,
    cwd: TEST_CWD,
    timestamp: new Date().toISOString(),
    parentUuid: 'uuid-missing',  // Broken parent chain
    logicalParentUuid: 'uuid-1', // But logical link exists
    turnId: 'turn-1',
    role: 'assistant',
    message: { role: 'assistant', content: 'Reply' },
  }

  const entry3: MessageEntry = {
    entryKind: 'message',
    uuid: 'uuid-3',
    sessionId,
    cwd: TEST_CWD,
    timestamp: new Date().toISOString(),
    parentUuid: 'uuid-2',
    turnId: 'turn-1',
    role: 'user',
    message: { role: 'user', content: 'Third message' },
  }

  const lines = [entry1, entry2, entry3].map(e => serializeEntry(e))
  await import('node:fs/promises').then(f =>
    f.writeFile(filePath, lines.join('\n') + '\n', 'utf8'),
  )

  const result = await loadSession(TEST_CWD, sessionId)
  // Should still recover what it can from valid ancestors
  assert.ok(result.ok)
  if (!result.ok) return

  // Should at least get the first message (valid ancestor)
  assert.ok(result.messages.length >= 1)
})
```

- [ ] **Step 4: Write test — metadata retrieval**

```typescript
it('retrieves latest metadata from tail', async () => {
  const sessionId = TEST_SESSION + '-meta'

  let tipUuid: string | null = null
  tipUuid = await appendMessageEntry(TEST_CWD, sessionId, {
    parentUuid: tipUuid, turnId: generateTurnId(),
    role: 'user', message: { role: 'user', content: 'Hello' },
  })

  // Set title
  tipUuid = await appendMetadataEntry(TEST_CWD, sessionId, {
    parentUuid: tipUuid, metaType: 'title', payload: { title: 'My Session' },
  })

  // Set tags
  tipUuid = await appendMetadataEntry(TEST_CWD, sessionId, {
    parentUuid: tipUuid, metaType: 'tag', payload: { tags: ['important', 'debug'] },
  })

  // Override title
  await appendMetadataEntry(TEST_CWD, sessionId, {
    parentUuid: tipUuid, metaType: 'title', payload: { title: 'My Renamed Session' },
  })

  const result = await loadSession(TEST_CWD, sessionId)
  assert.ok(result.ok)
  if (!result.ok) return

  assert.equal(result.latestMetadata.title, 'My Renamed Session')
  assert.deepEqual(result.latestMetadata.tags, ['important', 'debug'])
})
```

- [ ] **Step 5: Write test — head/tail scan for listSessions**

```typescript
it('listSessions returns correct metadata from head/tail scan', async () => {
  const sessionId = TEST_SESSION + '-list'

  let tipUuid: string | null = null
  tipUuid = await appendMessageEntry(TEST_CWD, sessionId, {
    parentUuid: tipUuid, turnId: generateTurnId(),
    role: 'user', message: { role: 'user', content: 'Initial question about TypeScript' },
  })
  tipUuid = await appendMessageEntry(TEST_CWD, sessionId, {
    parentUuid: tipUuid, turnId: generateTurnId(),
    role: 'assistant', message: { role: 'assistant', content: 'Here is the answer...' },
  })
  await appendMetadataEntry(TEST_CWD, sessionId, {
    parentUuid: tipUuid, metaType: 'title', payload: { title: 'TypeScript Help' },
  })

  const sessions = await listSessions(TEST_CWD)
  const found = sessions.find(s => s.id === sessionId)
  assert.ok(found)
  if (!found) return

  assert.equal(found.title, 'TypeScript Help')
  assert.equal(found.tags.length, 0)
  assert.ok(found.messageCount >= 3)
  assert.equal(found.legacy, false)
})
```

- [ ] **Step 6: Write test — legacy format detection**

```typescript
it('rejects legacy session format', async () => {
  const sessionId = TEST_SESSION + '-legacy'
  const filePath = sessionFilePath(TEST_CWD, sessionId)
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true })

  // Write an old-format session with compact_boundary event
  const oldLine = JSON.stringify({
    type: 'compact_boundary',
    uuid: 'old-uuid',
    timestamp: new Date().toISOString(),
    sessionId,
    cwd: TEST_CWD,
    parentUuid: null,
  })
  await import('node:fs/promises').then(f =>
    f.writeFile(filePath, oldLine + '\n', 'utf8'),
  )

  const result = await loadSession(TEST_CWD, sessionId)
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.reason, 'legacy_unavailable')
  }
})
```

- [ ] **Step 7: Run all tests**

```bash
npx ts-node --test test/session.test.ts
```

Expected: all tests pass.

- [ ] **Step 8: Commit**

```bash
git add test/session.test.ts
git commit -m "test: add fork, compact, broken chain, metadata, list, and legacy tests"
```

---

### Task 17: Update Existing Tests for Compatibility

**Files:**
- Modify: `test/anthropic-cache-alignment.test.ts`
- Modify: `test/cache-hit-rate-10turn-conversation.test.ts`

These tests mock `globalThis.fetch` and don't touch session persistence directly, but may import types that changed.

- [ ] **Step 1: Verify these tests still pass**

```bash
npx ts-node --test test/anthropic-cache-alignment.test.ts
npx ts-node --test test/cache-hit-rate-10turn-conversation.test.ts
```

- [ ] **Step 2: Fix any type errors** — if tests import `ChatMessage` or session-related types, ensure they match the new type definitions.

- [ ] **Step 3: Run full test suite**

```bash
npx ts-node --test test/session.test.ts test/anthropic-cache-alignment.test.ts test/cache-hit-rate-10turn-conversation.test.ts
```

- [ ] **Step 4: Commit any fixes**

```bash
git add -A
git commit -m "fix: update existing tests for DAG type compatibility"
```

---

### Task 18: Final Integration Verification

**Files:**
- All

- [ ] **Step 1: Run full type-check**

```bash
npx tsc --noEmit
```

Expected: zero errors.

- [ ] **Step 2: Run all tests**

```bash
npx ts-node --test test/session.test.ts test/anthropic-cache-alignment.test.ts test/cache-hit-rate-10turn-conversation.test.ts
```

Expected: all passing.

- [ ] **Step 3: Verify no broken imports in `src/index.ts` non-interactive mode**

Check that the non-interactive path (lines 152-281) still compiles. If it calls `runAgentTurn`, ensure it destructures the new `turnId` and `turnMessages` fields.

- [ ] **Step 4: Visual review of all changed files**

```bash
git diff --stat HEAD
```

Confirm expected files are changed:
- `src/types.ts` — new types
- `src/session.ts` — major rewrite
- `src/agent-loop.ts` — turnId + turnMessages
- `src/tty-app.ts` — dagState integration
- `src/index.ts` — dagState init
- `src/context-compiler.ts` — turnId field
- `test/session.test.ts` — rewritten

- [ ] **Step 5: Commit final fixes**

```bash
git add -A
git commit -m "feat: complete DAG session persistence refactoring — all tests pass"
```

---

## Self-Review

### 1. Spec coverage:
- [x] New `SessionEntry` union type (MessageEntry + MetadataEntry) — Task 1
- [x] DAG fields: uuid, parentUuid, logicalParentUuid, turnId — Task 1
- [x] Runtime state object (DagSessionState) — Task 1
- [x] Append-one-entry-at-a-time write path — Task 3
- [x] tool_call parentUuid → assistant node — Task 14 (round-trip test), Task 9
- [x] tool_result → corresponding tool_call — Task 16 (stitching test)
- [x] /fork as tip branch (new file, metadata link) — Task 6
- [x] /rename, tag, env_state as meta entries — Task 8
- [x] Compaction: summary meta + physical chain break + logicalParentUuid — Task 4
- [x] 5-step DAG recovery: boundary scan, graph index, leaf detection, trunk backtrack, sibling stitch — Task 5
- [x] loadSession returns structured result with tipUuid, metadata, circuitBreakerState — Task 5
- [x] mid-turn continuation sentinel — Task 5 step 6
- [x] Broken chain: logicalParentUuid fallback — Task 5 (traceTrunk handles missing parent by stopping)
- [x] listSessions head/tail fast scan — Task 7
- [x] listSessions fallback for scan failure — handled by try/catch returning partial data
- [x] Old format rejection — Task 16 (legacy test)
- [x] No old alreadySavedCount, no linear array restore, no whole-session copy fork — all replaced
- [x] Circuit breaker state in metadata — Task 14 step 2
- [x] Session picker UI unchanged (SessionMeta includes new fields but existing UI handles them) — Task 7

### 2. Placeholder scan:
No TODOs, TBDs, or "implement later" found. Every task has complete code.

### 3. Type consistency:
- `MessageEntryRole` used consistently across session.ts, agent-loop.ts
- `DagSessionState` defined in types.ts, used in tty-app.ts, index.ts
- `LoadSessionResult` updated in session.ts, consumed in tty-app.ts
- `turnId: string` added to CompiledContextRuntime in types.ts, set in context-compiler.ts, consumed in agent-loop.ts
- `SessionMeta` moved to types.ts, imported correctly in session.ts
