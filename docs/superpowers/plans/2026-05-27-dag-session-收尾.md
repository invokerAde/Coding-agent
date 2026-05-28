# DAG 会话持久化剩余缺口收尾 — 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the pseudo-two-phase resume with a true byte-offset tail-first scan, remove dead `findCompactBoundary`, and add boundary-scan diagnostic tests.

**Architecture:** `scanResumeBoundary` returns `startByteOffset` instead of `startLineIndex`. `loadSession` Phase 2 reads from that byte offset via `fs.open` + `fd.read` instead of full-file `readFile`. `loadForkAncestors` reuses `scanResumeBoundary` instead of an inline manual scan loop. Hoist `open` to the top-level import from `node:fs/promises`. EOF metadata chaining and fork metadata propagation are already correct — no changes needed there.

**Tech Stack:** TypeScript, Node.js fs/promises, node:test

---

## Current State vs. Spec Gap Analysis

| Spec Requirement | Status | Notes |
|---|---|---|
| `scanResumeBoundary` returns `startByteOffset` not `startLineIndex` | **GAP** | Currently returns `startLineIndex`; Phase 2 reads full file and skips lines |
| Phase 2 reads from byte offset, not full file | **GAP** | Currently `readFile` entire file, parse from `startLineIndex` |
| `loadForkAncestors` uses `scanResumeBoundary` | **GAP** | Currently has inline manual scan loop (lines 1200-1211) |
| Delete `findCompactBoundary` dead function | **GAP** | Defined at line 380, never called |
| Hoist `open` to top-level import | **GAP** | Currently uses `const { open } = await import(...)` in 4 places |
| EOF metadata chain (`session_state` → `env_state`) | **DONE** | `sessionStateUuid` chained correctly at line 1084-1093 |
| Fork metadata propagation through all call sites | **DONE** | All 5 sites pass `forkSourceInfo` |
| `resumeSession` preserves fork fields | **DONE** | Via `loaded.latestMetadata` |

---

### Task 1: Rewrite scanResumeBoundary to return startByteOffset + remove dead code

**Files:**
- Modify: `src/session.ts`

**Context:** `scanResumeBoundary` currently returns `{foundBoundary, startLineIndex, usedFallback}` and counts lines before the tail window to compute a global line index. We replace `startLineIndex` with `startByteOffset` — the file byte position where the boundary line begins. Also remove the dead `findCompactBoundary` function (line 380-392, never called).

- [ ] **Step 1: Replace scanResumeBoundary return type and internal logic**

Replace the function body (lines 406-499) with:

```typescript
async function scanResumeBoundary(filePath: string): Promise<{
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
  const fd = await open(filePath, 'r')
  const buf = Buffer.alloc(readSize)
  await fd.read(buf, 0, readSize, byteOffset)
  await fd.close()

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

  // Boundary not in tail window — fallback to full-file scan
  if (stats.size > readSize) {
    const content = await readFile(filePath, 'utf8')
    const fullLines = content.split('\n').filter(l => l.trim().length > 0)

    for (let i = fullLines.length - 1; i >= 0; i--) {
      const entry = parseEntry(fullLines[i]!)
      if (
        entry?.entryKind === 'message' &&
        (entry as MessageEntry).isCompactBoundary &&
        entry.parentUuid === null
      ) {
        // Calculate byte offset of this line in the full file
        const linesBefore = fullLines.slice(0, i)
        const textBefore = linesBefore.join('\n') + (linesBefore.length > 0 ? '\n' : '')
        const boundaryByteOffset = Buffer.byteLength(textBefore, 'utf8')
        return { foundBoundary: true, startByteOffset: boundaryByteOffset, usedFallback: true }
      }
    }
    return { foundBoundary: false, startByteOffset: 0, usedFallback: true }
  }

  // File fits in tail window, no boundary found
  return { foundBoundary: false, startByteOffset: 0, usedFallback: false }
}
```

- [ ] **Step 2: Delete the dead `findCompactBoundary` function (lines 380-392)**

Remove these 13 lines:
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

- [ ] **Step 3: Hoist `open` to top-level import**

Change line 1 from:
```typescript
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  unlink,
} from 'node:fs/promises'
```
To:
```typescript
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
```

Then remove the 3 dynamic `const { open } = await import('node:fs/promises')` calls:
- In `scanResumeBoundary` (line 427)
- In `scanSessionHead` (line 871)
- In `scanSessionTail` (line 931)

- [ ] **Step 4: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 5: Commit**

```bash
git add src/session.ts
git commit -m "refactor: scanResumeBoundary returns startByteOffset, remove dead findCompactBoundary, hoist open import"
```

---

### Task 2: Rewrite loadSession Phase 2 to read from byte offset

**Files:**
- Modify: `src/session.ts:722-838` (loadSession function)

**Context:** Phase 1 now returns `startByteOffset`. Phase 2 must read from that byte offset using `open` + `fd.read` instead of full-file `readFile`, then parse all lines from that point.

- [ ] **Step 1: Replace loadSession Phase 2 with byte-offset read**

In `loadSession()`, replace the Phase 2 block (currently lines 729-753):

FROM:
```typescript
    // Phase 1: locate compact boundary via tail scan
    const { foundBoundary, startLineIndex, usedFallback } = await scanResumeBoundary(filePath)

    // Phase 2: read full file, parse only from boundary onward
    const content = await readFile(filePath, 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)

    if (lines.length === 0) return { ok: false, reason: 'empty' }

    if (hasLegacyEvents(lines)) {
      return { ok: false, reason: 'legacy_unavailable' }
    }

    // Only parse entries from startLineIndex onward
    const allEntries: SessionEntry[] = []
    for (let i = startLineIndex; i < lines.length; i++) {
      const entry = parseEntry(lines[i]!)
      if (!entry) {
        if (hasLegacyEvents([lines[i]!])) {
          return { ok: false, reason: 'legacy_unavailable' }
        }
        continue
      }
      allEntries.push(entry)
    }
```

TO:
```typescript
    // Phase 1: locate compact boundary via tail scan
    const { foundBoundary, startByteOffset, usedFallback } = await scanResumeBoundary(filePath)

    // Phase 2: read from boundary byte offset to EOF, parse only those bytes
    const fileStats = await stat(filePath)
    const readSize = fileStats.size - startByteOffset
    const fd = await open(filePath, 'r')
    const buf = Buffer.alloc(readSize)
    await fd.read(buf, 0, readSize, startByteOffset)
    await fd.close()

    const rawText = buf.toString('utf8')
    let rawLines = rawText.split('\n')

    // If startByteOffset > 0, discard the first partial line
    if (startByteOffset > 0) {
      const firstNewline = rawText.indexOf('\n')
      if (firstNewline >= 0) {
        rawLines = rawLines.slice(1)
      }
    }

    const lines = rawLines.filter(l => l.trim().length > 0)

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
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 3: Run existing tests to catch regressions**

Run: `node test/run-tests.mjs`
Expected: All 198 tests pass, 0 failures

- [ ] **Step 4: Commit**

```bash
git add src/session.ts
git commit -m "feat: loadSession Phase 2 reads from byte offset instead of full file"
```

---

### Task 3: Update loadForkAncestors to use scanResumeBoundary

**Files:**
- Modify: `src/session.ts:1164-1243` (loadForkAncestors function)

**Context:** `loadForkAncestors` currently has an inline manual scan loop (lines 1200-1211) to find the compact boundary in the source session file. Replace it with `scanResumeBoundary` + byte-offset read, consistent with `loadSession`.

- [ ] **Step 1: Replace inline scan with scanResumeBoundary + byte-offset read**

In `loadForkAncestors`, replace lines 1188-1217:

FROM:
```typescript
  // Load source session entries directly and trace ancestors up to fork point
  try {
    const sourceFilePath = sessionFilePath(cwd, forkSourceSessionId)
    const sourceContent = await readFile(sourceFilePath, 'utf8')
    const sourceLines = sourceContent.trim().split('\n').filter(Boolean)

    if (sourceLines.length === 0) return { ancestorMessages: [], forkRootMeta: rootMeta }

    if (hasLegacyEvents(sourceLines)) {
      return { ancestorMessages: [], forkRootMeta: rootMeta }
    }

    // Scan for compact boundary in source (tail-first)
    let sourceBoundaryIndex = 0
    for (let i = sourceLines.length - 1; i >= 0; i--) {
      const entry = parseEntry(sourceLines[i]!)
      if (
        entry?.entryKind === 'message' &&
        (entry as MessageEntry).isCompactBoundary &&
        entry.parentUuid === null
      ) {
        sourceBoundaryIndex = i
        break
      }
    }

    const sourceEntries: SessionEntry[] = []
    for (const line of sourceLines) {
      const entry = parseEntry(line)
      if (entry) sourceEntries.push(entry)
    }

    if (sourceEntries.length === 0) return { ancestorMessages: [], forkRootMeta: rootMeta }

    const sourceIndex = buildDagIndex(sourceEntries, sourceBoundaryIndex)
```

TO:
```typescript
  // Load source session entries from boundary onward (same two-phase scan as loadSession)
  try {
    const sourceFilePath = sessionFilePath(cwd, forkSourceSessionId)

    const scan = await scanResumeBoundary(sourceFilePath)

    const sourceStats = await stat(sourceFilePath)
    const sourceReadSize = sourceStats.size - scan.startByteOffset
    const sourceFd = await open(sourceFilePath, 'r')
    const sourceBuf = Buffer.alloc(sourceReadSize)
    await sourceFd.read(sourceBuf, 0, sourceReadSize, scan.startByteOffset)
    await sourceFd.close()

    const sourceRawText = sourceBuf.toString('utf8')
    let sourceRawLines = sourceRawText.split('\n')
    if (scan.startByteOffset > 0) {
      const firstNewline = sourceRawText.indexOf('\n')
      if (firstNewline >= 0) {
        sourceRawLines = sourceRawLines.slice(1)
      }
    }
    const sourceLines = sourceRawLines.filter(l => l.trim().length > 0)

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
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 3: Run tests**

Run: `node test/run-tests.mjs`
Expected: All 198 tests pass, 0 failures

- [ ] **Step 4: Commit**

```bash
git add src/session.ts
git commit -m "refactor: loadForkAncestors uses scanResumeBoundary for consistent two-phase scan"
```

---

### Task 4: Add boundary-scan diagnostic tests

**Files:**
- Modify: `test/session.test.ts`

**Context:** Add tests verifying the byte-offset boundary scan: boundary in tail window, no boundary (full-file fallback), and boundary-only file edge case.

- [ ] **Step 1: Add tests at end of file (before final closing)**

Add this block after line 1533 (after the last `})` of the reAppendSessionMetadata describe block):

```typescript
// ─────────────────────────────────────────────────────────────
// Test 17: DAG boundary scan diagnostics
// ─────────────────────────────────────────────────────────────

describe('DAG boundary scan behavior', () => {
  it('loadSession parses only from compact boundary when boundary exists', async () => {
    const sessionId = uid()

    // Write 50 messages before compaction
    let tip: string | null = null
    for (let i = 0; i < 50; i++) {
      tip = await appendMessageEntry(TEST_CWD, sessionId, {
        parentUuid: tip,
        turnId: generateTurnId(),
        role: i % 2 === 0 ? 'user' : 'assistant',
        message: i % 2 === 0
          ? makeUserMsg(`Pre-compact message ${i}`)
          : makeAssistantMsg(`Pre-compact reply ${i}`),
      })
    }

    // Compact
    const mockResult: AutoCompactPipelineResult = {
      messages: [
        { role: 'context_summary', content: 'Summary of 50 messages', compressedCount: 50, timestamp: Date.now() } as ChatMessage,
        { role: 'state_reinjection', content: 'State after compaction', currentPlan: 'test' } as ChatMessage,
        makeUserMsg('Post-compact user message'),
      ],
      summary: { role: 'context_summary', content: 'Summary of 50 messages', compressedCount: 50, timestamp: Date.now() } as ChatMessage,
      stateReinjection: { role: 'state_reinjection', content: 'State after compaction', currentPlan: 'test' } as ChatMessage,
      tokensBefore: 10000, tokensAfter: 500,
      removedCount: 50, trigger: 'manual',
      dehydrationStats: { mediaPlaceholdersCreated: 0, toolResultsCleared: 0, toolResultsKept: 0, totalMessagesProcessed: 0 },
      ptlRecoveryAttempts: 0,
      circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      breakerJustOpened: false,
    }

    await appendCompactionEntries(TEST_CWD, sessionId, mockResult, tip, generateTurnId())

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    // Should start from context_summary (boundary), not pre-compaction messages
    assert.equal(result.messages[0]!.role, 'context_summary')
    // Should NOT see any pre-compaction messages
    const contents = result.messages.map(m => (m as { content?: string }).content)
    const preCompactFound = contents.some(c => c?.startsWith('Pre-compact message'))
    assert.equal(preCompactFound, false, 'should not load pre-compaction messages')
  })

  it('loadSession falls back to full-file recovery when no compact boundary exists', async () => {
    const sessionId = uid()

    // Write 10 messages without any compaction
    let tip: string | null = null
    for (let i = 0; i < 10; i++) {
      tip = await appendMessageEntry(TEST_CWD, sessionId, {
        parentUuid: tip,
        turnId: generateTurnId(),
        role: i % 2 === 0 ? 'user' : 'assistant',
        message: i % 2 === 0
          ? makeUserMsg(`Message ${i}`)
          : makeAssistantMsg(`Reply ${i}`),
      })
    }

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    // All 10 messages should be loaded (full-file recovery)
    assert.equal(result.messages.length, 10, 'should load all 10 messages from full file')
  })

  it('loadSession with boundary handles empty post-boundary content gracefully', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    // Write only a compact boundary entry (simulating a fully-compacted session)
    const boundaryEntry: SessionEntry = {
      entryKind: 'message',
      uuid: 'boundary-only',
      sessionId,
      cwd: TEST_CWD,
      timestamp: new Date().toISOString(),
      parentUuid: null,
      logicalParentUuid: 'some-ancestor',
      turnId: generateTurnId(),
      role: 'user',
      message: { role: 'context_summary', content: 'Everything compacted', compressedCount: 100, timestamp: Date.now() } as ChatMessage,
      isCompactBoundary: true,
    } as MessageEntry

    await writeFile(filePath, serializeEntry(boundaryEntry) + '\n', 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    // Should not crash; either loads the boundary entry or reports empty
    assert.ok(result.ok || (result.ok === false && result.reason === 'empty'),
      'should handle boundary-only file without crashing')
  })
})
```

- [ ] **Step 2: Run the new tests**

Run: `node test/run-tests.mjs`
Expected: 201 tests pass, 0 failures (3 new tests added)

- [ ] **Step 3: Commit**

```bash
git add test/session.test.ts
git commit -m "test: add boundary scan diagnostic tests (byte-offset, fallback, empty post-boundary)"
```

---

## Verification

```bash
npx tsc --noEmit           # Zero errors
node test/run-tests.mjs    # 201 tests pass, 0 failures
```

## Implementation Order

Task 1 → Task 2 → Task 3 → Task 4 (each depends on the previous)

Tasks 1-3 are tightly coupled (scanResumeBoundary return type change cascades to loadSession and loadForkAncestors), split into separate commits for reviewability.
