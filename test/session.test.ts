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
  reAppendSessionMetadata,
  scanResumeBoundary,
} from '../src/session.js'
import type { ChatMessage, SessionEntry, MessageEntry, CircuitBreakerState } from '../src/types.js'
import { MINI_CODE_PROJECTS_DIR } from '../src/config.js'
import path from 'node:path'
import { mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import type { AutoCompactPipelineResult } from '../src/compact/auto-compact-pipeline.js'

const TEST_CWD = '/test/project/dag-test'

function projectDirName(cwd: string): string {
  return cwd.replace(/[/\\:]+/g, '-').replace(/^-+/, '')
}

function sessionFilePath(cwd: string, sessionId: string): string {
  return path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd), `${sessionId}.jsonl`)
}

async function cleanup() {
  const dir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(TEST_CWD))
  await rm(dir, { recursive: true, force: true })
}

beforeEach(async () => {
  await cleanup()
  const dir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(TEST_CWD))
  await mkdir(dir, { recursive: true })
})

afterEach(async () => {
  await cleanup()
})

function uid(): string {
  return randomUUID().slice(0, 8)
}

function makeUserMsg(content: string): ChatMessage {
  return { role: 'user', content }
}

function makeAssistantMsg(content: string): ChatMessage {
  return { role: 'assistant', content }
}

function makeToolCallMsg(toolUseId: string, toolName: string, input: unknown): ChatMessage {
  return { role: 'assistant_tool_call', toolUseId, toolName, input }
}

function makeToolResultMsg(toolUseId: string, toolName: string, content: string): ChatMessage {
  return { role: 'tool_result', toolUseId, toolName, content, isError: false }
}

// ─────────────────────────────────────────────────────────────
// Test 1: Linear conversation round-trip
// ─────────────────────────────────────────────────────────────

describe('DAG session round-trip', () => {
  it('linear round-trip: 4 messages, correct content, tipUuid, resumeStats', async () => {
    const sessionId = uid()
    const turnId = generateTurnId()

    const uuid1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId,
      role: 'user',
      message: makeUserMsg('Hello'),
    })

    const uuid2 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: uuid1,
      turnId,
      role: 'assistant',
      message: makeAssistantMsg('Hi there!'),
    })

    const turnId2 = generateTurnId()
    const uuid3 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: uuid2,
      turnId: turnId2,
      role: 'user',
      message: makeUserMsg('How are you?'),
    })

    const uuid4 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: uuid3,
      turnId: turnId2,
      role: 'assistant',
      message: makeAssistantMsg('I am fine, thanks!'),
    })

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    assert.equal(result.messages.length, 4, 'should have 4 messages')

    assert.equal(result.messages[0]!.role, 'user')
    assert.equal(result.messages[0]!.content, 'Hello')
    assert.equal(result.messages[1]!.role, 'assistant')
    assert.equal(result.messages[1]!.content, 'Hi there!')
    assert.equal(result.messages[2]!.role, 'user')
    assert.equal(result.messages[2]!.content, 'How are you?')
    assert.equal(result.messages[3]!.role, 'assistant')
    assert.equal(result.messages[3]!.content, 'I am fine, thanks!')

    assert.ok(result.tipUuid, 'tipUuid should be set')
    assert.equal(result.tipUuid, uuid4, 'tipUuid should be last message uuid')

    assert.ok(result.resumeStats, 'resumeStats should be present')
    assert.equal(result.resumeStats!.totalNodes, 4)
    assert.equal(result.resumeStats!.trunkLength, 4)
    assert.equal(result.resumeStats!.stitchedSiblings, 0)
    assert.equal(result.resumeStats!.midTurnContinuation, false)
  })
})

// ─────────────────────────────────────────────────────────────
// Test 2: Parallel tool calls stitch correctly
// ─────────────────────────────────────────────────────────────

describe('DAG parallel tool stitching', () => {
  it('parallel tool calls are stitched back from sibling branches', async () => {
    const sessionId = uid()
    const turnId1 = generateTurnId()

    // Layout: assistant → tool_call_A (parent=assistant) → tool_call_B (parent=assistant)
    //          → tool_result_A (parent=A) → tool_result_B (parent=B) → next assistant (parent=result_B)
    // All tool-call entries share the same turnId so they are siblings.

    const asstUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: turnId1,
      role: 'assistant',
      message: makeAssistantMsg('Let me check two things.'),
    })

    const tcAUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: asstUuid,
      turnId: turnId1,
      role: 'tool_call',
      message: makeToolCallMsg('call_a', 'read_file', { path: '/a.ts' }),
    })

    const tcBUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: asstUuid,
      turnId: turnId1,
      role: 'tool_call',
      message: makeToolCallMsg('call_b', 'search_code', { pattern: 'foo' }),
    })

    const trAUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: tcAUuid,
      turnId: turnId1,
      role: 'tool_result',
      message: makeToolResultMsg('call_a', 'read_file', 'content of a.ts'),
    })

    const trBUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: tcBUuid,
      turnId: turnId1,
      role: 'tool_result',
      message: makeToolResultMsg('call_b', 'search_code', 'found foo at line 5'),
    })

    const turnId2 = generateTurnId()
    await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: trBUuid,
      turnId: turnId2,
      role: 'assistant',
      message: makeAssistantMsg('Both checks complete.'),
    })

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    assert.equal(result.messages.length, 6, 'should have 6 messages total')

    const toolCallMsgs = result.messages.filter(m => m.role === 'assistant_tool_call')
    const toolResultMsgs = result.messages.filter(m => m.role === 'tool_result')

    assert.equal(toolCallMsgs.length, 2, 'should have 2 tool_call messages')
    assert.equal(toolResultMsgs.length, 2, 'should have 2 tool_result messages')

    assert.ok(result.resumeStats, 'resumeStats should be present')
    assert.ok(result.resumeStats!.stitchedSiblings >= 1, 'stitchedSiblings should be at least 1')
  })
})

// ─────────────────────────────────────────────────────────────
// Test 3: Fork as tip branch (no message copying)
// ─────────────────────────────────────────────────────────────

describe('DAG fork as tip branch', () => {
  it('fork does NOT copy messages to new file', async () => {
    const sourceId = uid()
    const turnId = generateTurnId()

    const u1 = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: null,
      turnId,
      role: 'user',
      message: makeUserMsg('Source message'),
    })
    await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: u1,
      turnId,
      role: 'assistant',
      message: makeAssistantMsg('Source reply'),
    })

    const forkResult = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkResult, 'forkSession should return a new session ID')

    // Read the fork file — should have minimal content (fork meta + title only)
    const forkFilePath = sessionFilePath(TEST_CWD, forkResult!.sessionId)
    const { readFile } = await import('node:fs/promises')
    const forkContent = await readFile(forkFilePath, 'utf8')
    const forkLines = forkContent.trim().split('\n').filter(Boolean)

    // Fork file: fork meta entry + title meta entry = 2 lines (no message copies)
    assert.ok(forkLines.length <= 3,
      `fork file should have <= 3 lines (fork meta + title), got ${forkLines.length}`)

    // Verify no user/assistant messages were copied
    const forkEntries = forkLines.map((l: string) => JSON.parse(l))
    const messageEntries = forkEntries.filter((e: any) => e.entryKind === 'message')
    assert.equal(messageEntries.length, 0, 'fork file should have zero message entries')
  })

  it('fork resume reconstructs shared ancestor context from source session', async () => {
    const sourceId = uid()
    const turnId = generateTurnId()

    // Write 3 messages to source
    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'user', message: makeUserMsg('Ancestor message 1'),
    })
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'assistant', message: makeAssistantMsg('Ancestor reply 1'),
    })
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'user', message: makeUserMsg('Ancestor message 2'),
    })

    // Fork from this tip
    const forkResult = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkResult)

    // Load the fork — should see ancestor messages from source
    const forkLoaded = await loadSession(TEST_CWD, forkResult!.sessionId)
    assert.equal(forkLoaded.ok, true)
    if (!forkLoaded.ok) throw new Error('unreachable')

    const ancestorContents = forkLoaded.messages.map(m =>
      (m as { content?: string }).content
    )
    assert.ok(
      ancestorContents.includes('Ancestor message 1'),
      'fork should show ancestor messages from source'
    )
    assert.ok(
      ancestorContents.includes('Ancestor reply 1'),
      'fork should show ancestor reply from source'
    )
  })

  it('fork source and fork diverge independently without cross-contamination', async () => {
    const sourceId = uid()
    const turnId = generateTurnId()

    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'user', message: makeUserMsg('Common ancestor'),
    })

    const forkResult = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkResult)

    // Append to source
    await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId: generateTurnId(),
      role: 'assistant', message: makeAssistantMsg('Source-only reply'),
    })

    // Append to fork
    await appendMessageEntry(TEST_CWD, forkResult!.sessionId, {
      parentUuid: null, turnId: generateTurnId(),
      role: 'user', message: makeUserMsg('Fork-only message'),
    })

    // Source should NOT have fork-only message
    const sourceReloaded = await loadSession(TEST_CWD, sourceId)
    assert.equal(sourceReloaded.ok, true)
    if (!sourceReloaded.ok) throw new Error('unreachable')
    const srcContents = sourceReloaded.messages.map(m => (m as { content?: string }).content)
    assert.ok(!srcContents.includes('Fork-only message'))

    // Fork should NOT have source-only reply (source-only reply added AFTER fork)
    const forkReloaded = await loadSession(TEST_CWD, forkResult!.sessionId)
    assert.equal(forkReloaded.ok, true)
    if (!forkReloaded.ok) throw new Error('unreachable')
    const forkContents = forkReloaded.messages.map(m => (m as { content?: string }).content)
    // Source-only reply was added after fork, so fork shouldn't see it via ancestor tracing either
    assert.ok(!forkContents.includes('Source-only reply'), 'fork should NOT have source replies added after fork time')
  })
})

// ─────────────────────────────────────────────────────────────
// Test 4: Compaction records logicalParentUuid
// ─────────────────────────────────────────────────────────────

describe('DAG compaction', () => {
  it('appendCompactionEntries writes boundary, records logicalParentUuid, loads correctly', async () => {
    const sessionId = uid()

    // Write 5 messages
    let prevUuid: string | null = null
    for (let i = 0; i < 5; i++) {
      prevUuid = await appendMessageEntry(TEST_CWD, sessionId, {
        parentUuid: prevUuid,
        turnId: generateTurnId(),
        role: i % 2 === 0 ? 'user' : 'assistant',
        message:
          i % 2 === 0
            ? makeUserMsg(`Question ${Math.floor(i / 2) + 1}`)
            : makeAssistantMsg(`Answer ${Math.floor(i / 2) + 1}`),
      })
    }

    // Append a metadata entry to get a tip UUID
    const metaUuid = await appendMetadataEntry(TEST_CWD, sessionId, {
      parentUuid: prevUuid,
      metaType: 'title',
      payload: { title: 'Pre-compact session' },
    })

    // Mock AutoCompactPipelineResult
    const mockResult: AutoCompactPipelineResult = {
      messages: [
        {
          role: 'context_summary',
          content: 'Compressed summary of the conversation so far.',
          compressedCount: 3,
          timestamp: Date.now(),
        } as ChatMessage,
        {
          role: 'state_reinjection',
          content: '[State Reinjection]',
          currentPlan: 'Continue debugging',
        } as ChatMessage,
        makeUserMsg('Retained tail user message'),
      ],
      summary: {
        role: 'context_summary',
        content: 'Compressed summary of the conversation so far.',
        compressedCount: 3,
        timestamp: Date.now(),
      } as ChatMessage,
      stateReinjection: {
        role: 'state_reinjection',
        content: '[State Reinjection]',
        currentPlan: 'Continue debugging',
      } as ChatMessage,
      tokensBefore: 500,
      tokensAfter: 150,
      removedCount: 3,
      trigger: 'manual',
      dehydrationStats: {
        mediaPlaceholdersCreated: 0,
        toolResultsCleared: 1,
        toolResultsKept: 4,
        totalMessagesProcessed: 5,
      },
      ptlRecoveryAttempts: 0,
      circuitBreakerState: {
        consecutiveFailures: 0,
        maxFailures: 3,
        opened: false,
      },
      breakerJustOpened: false,
    }

    const preCompactTipUuid = metaUuid
    const newTurnId = generateTurnId()

    const { firstNewUuid, logicalParentUuid } = await appendCompactionEntries(
      TEST_CWD,
      sessionId,
      mockResult,
      preCompactTipUuid,
      newTurnId,
    )

    assert.ok(firstNewUuid, 'firstNewUuid should be set')
    assert.equal(
      logicalParentUuid,
      preCompactTipUuid,
      'logicalParentUuid should equal preCompactTipUuid',
    )

    // Load session and verify context_summary is the first message
    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    assert.equal(
      result.messages[0]!.role,
      'context_summary',
      'first message after compaction should be context_summary',
    )
    assert.equal(
      result.messages[0]!.content,
      'Compressed summary of the conversation so far.',
    )

    // Verify state_reinjection is present
    const reinjection = result.messages.find(m => m.role === 'state_reinjection')
    assert.ok(reinjection, 'state_reinjection message should be present')

    // Verify resume stats show the compaction boundary
    assert.ok(result.resumeStats!.totalNodes >= 3, 'should have nodes from compaction entries')
  })
})

// ─────────────────────────────────────────────────────────────
// Test 5: Metadata retrieval
// ─────────────────────────────────────────────────────────────

describe('DAG metadata', () => {
  it('retrieves latest title, tags from metadata entries', async () => {
    const sessionId = uid()

    // Write a user message
    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Start of conversation'),
    })

    // Append title metadata
    await appendMetadataEntry(TEST_CWD, sessionId, {
      parentUuid: u1,
      metaType: 'title',
      payload: { title: 'My Session' },
    })

    // Append tag metadata
    await appendMetadataEntry(TEST_CWD, sessionId, {
      parentUuid: u1,
      metaType: 'tag',
      payload: { tags: ['important', 'debug'] },
    })

    // Append another title metadata (rename)
    await appendMetadataEntry(TEST_CWD, sessionId, {
      parentUuid: u1,
      metaType: 'title',
      payload: { title: 'My Renamed Session' },
    })

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    assert.equal(
      result.latestMetadata.title,
      'My Renamed Session',
      'latest title should be the most recently appended',
    )
    assert.deepEqual(result.latestMetadata.tags, ['important', 'debug'])
  })
})

// ─────────────────────────────────────────────────────────────
// Test 6: listSessions returns correct metadata
// ─────────────────────────────────────────────────────────────

describe('DAG listSessions', () => {
  it('listSessions returns correct title, tags, messageCount, legacy: false', async () => {
    const sessionId = uid()

    // Write 2 messages
    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Hello, listSessions test!'),
    })
    await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: u1,
      turnId: generateTurnId(),
      role: 'assistant',
      message: makeAssistantMsg('Response for list test.'),
    })

    // Append title metadata
    await appendMetadataEntry(TEST_CWD, sessionId, {
      parentUuid: u1,
      metaType: 'title',
      payload: { title: 'My Listed Session' },
    })

    const sessions = await listSessions(TEST_CWD)

    const found = sessions.find(s => s.id === sessionId)
    assert.ok(found, 'session should appear in listSessions')
    // title from metadata should take precedence over first-user-message fallback
    assert.ok(
      found!.title === 'My Listed Session' || found!.title === 'Hello, listSessions test!',
      'title should be set from metadata or first user message',
    )
    assert.ok(Array.isArray(found!.tags))
    assert.ok(found!.messageCount > 0, 'messageCount should be positive')
    assert.equal(found!.legacy, false)
  })
})

// ─────────────────────────────────────────────────────────────
// Test 7: Legacy format rejection
// ─────────────────────────────────────────────────────────────

describe('DAG legacy rejection', () => {
  it('loadSession rejects old compact_boundary format with legacy_unavailable', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    // Write old-format JSON with type: 'compact_boundary'
    await writeFile(
      filePath,
      JSON.stringify({
        type: 'compact_boundary',
        uuid: 'old-uuid-1',
        sessionId,
        cwd: TEST_CWD,
        timestamp: new Date().toISOString(),
        parentUuid: null,
        compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 500 },
      }) + '\n',
      'utf8',
    )

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.reason, 'legacy_unavailable')
    }
  })

  it('loadSession rejects old summary type with legacy_unavailable', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    await writeFile(
      filePath,
      JSON.stringify({
        type: 'summary',
        uuid: 'old-uuid-2',
        sessionId,
        cwd: TEST_CWD,
        timestamp: new Date().toISOString(),
        parentUuid: null,
        text: 'old summary',
      }) + '\n',
      'utf8',
    )

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.reason, 'legacy_unavailable')
    }
  })
})

// ─────────────────────────────────────────────────────────────
// Test 8: Broken chain recovery
// ─────────────────────────────────────────────────────────────

describe('DAG broken chain', () => {
  it('recovers reachable messages when parentUuid chain has a gap', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const turnId1 = generateTurnId()
    const now = new Date().toISOString()

    // Write entries manually: messages 1-2 have valid chain, message 3 has broken parentUuid
    const entries: SessionEntry[] = [
      {
        entryKind: 'message',
        uuid: 'manual-uuid-1',
        sessionId,
        cwd: TEST_CWD,
        timestamp: now,
        parentUuid: null,
        logicalParentUuid: null,
        turnId: turnId1,
        role: 'user',
        message: makeUserMsg('First reachable message'),
      } as MessageEntry,
      {
        entryKind: 'message',
        uuid: 'manual-uuid-2',
        sessionId,
        cwd: TEST_CWD,
        timestamp: now,
        parentUuid: 'manual-uuid-1',
        logicalParentUuid: null,
        turnId: turnId1,
        role: 'assistant',
        message: makeAssistantMsg('Second reachable message'),
      } as MessageEntry,
      {
        entryKind: 'message',
        uuid: 'manual-uuid-3',
        sessionId,
        cwd: TEST_CWD,
        timestamp: now,
        parentUuid: 'non-existent-uuid', // GAP: points to uuid that doesn't exist
        logicalParentUuid: 'manual-uuid-2', // logical link set but parentUuid broken
        turnId: generateTurnId(),
        role: 'user',
        message: makeUserMsg('Message after gap — should still load'),
      } as MessageEntry,
      {
        entryKind: 'message',
        uuid: 'manual-uuid-4',
        sessionId,
        cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        parentUuid: 'manual-uuid-3',
        logicalParentUuid: null,
        turnId: generateTurnId(),
        role: 'assistant',
        message: makeAssistantMsg('Fourth message reachable from third'),
      } as MessageEntry,
    ]

    const lines = entries.map(e => serializeEntry(e)).join('\n') + '\n'
    await writeFile(filePath, lines, 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true, 'should load successfully despite broken chain')
    if (!result.ok) throw new Error('unreachable')

    // At minimum, messages after the gap should be recovered
    assert.ok(result.messages.length >= 2, `should have at least 2 messages, got ${result.messages.length}`)

    const contents = result.messages.map(m => m.content)
    assert.ok(
      contents.includes('Message after gap — should still load'),
      'should recover message after the gap',
    )
    assert.ok(
      contents.includes('Fourth message reachable from third'),
      'should recover message after gap continuation',
    )
  })
})

// ─────────────────────────────────────────────────────────────
// Additional DAG API tests
// ─────────────────────────────────────────────────────────────

describe('DAG additional APIs', () => {
  it('clearSession removes session file', async () => {
    const sessionId = uid()
    await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('To be cleared'),
    })

    const r1 = await loadSession(TEST_CWD, sessionId)
    assert.equal(r1.ok, true)

    await clearSession(TEST_CWD, sessionId)

    const r2 = await loadSession(TEST_CWD, sessionId)
    assert.equal(r2.ok, false)
  })

  it('clearSession does not throw for nonexistent session', async () => {
    await assert.doesNotReject(() => clearSession(TEST_CWD, 'nonexistent-session'))
  })

  it('renameSession returns true and updates title', async () => {
    const sessionId = uid()
    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Original message'),
    })

    const ok = await renameSession(TEST_CWD, sessionId, 'Renamed Title')
    assert.equal(ok, true)

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')
    assert.equal(result.latestMetadata.title, 'Renamed Title')
  })

  it('renameSession returns false for nonexistent session', async () => {
    const result = await renameSession(TEST_CWD, 'nonexistent-session', 'New Name')
    assert.equal(result, false)
  })

  it('forkSession returns null for nonexistent session', async () => {
    const result = await forkSession(TEST_CWD, 'nonexistent-session')
    assert.equal(result, null)
  })

  it('generateTurnId returns unique UUIDs', async () => {
    const ids = new Set<string>()
    for (let i = 0; i < 100; i++) {
      ids.add(generateTurnId())
    }
    assert.equal(ids.size, 100, '100 generated turn IDs should all be unique')
  })

  it('loadSession returns not_found for nonexistent session', async () => {
    const result = await loadSession(TEST_CWD, 'nonexistent-session')
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.reason, 'not_found')
  })

  it('loadTranscript rebuilds entries from DAG session', async () => {
    const sessionId = uid()
    const turnId = generateTurnId()

    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId,
      role: 'user',
      message: makeUserMsg('hello'),
    })

    const a1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: u1,
      turnId,
      role: 'assistant',
      message: makeAssistantMsg('hi there'),
    })

    await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: a1,
      turnId,
      role: 'tool_call',
      message: makeToolCallMsg('t1', 'read_file', { path: '/a.ts' }),
    })

    const transcript = await loadTranscript(TEST_CWD, sessionId)
    assert.notEqual(transcript, null)
    assert.ok(transcript!.length >= 2)

    const userEntry = transcript!.find(e => e.kind === 'user')
    assert.ok(userEntry)
    assert.equal((userEntry as { body: string }).body, 'hello')

    const toolEntry = transcript!.find(e => e.kind === 'tool')
    assert.ok(toolEntry, 'should have a tool transcript entry')
  })

  it('loadTranscript returns null for nonexistent session', async () => {
    const result = await loadTranscript(TEST_CWD, 'nonexistent-session')
    assert.equal(result, null)
  })

  it('loadSession handles empty file gracefully', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, '', 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.reason, 'empty')
  })

  it('appendBreakerEvent writes breaker metadata', async () => {
    const sessionId = uid()
    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Before breaker'),
    })

    await appendBreakerEvent(TEST_CWD, sessionId, 'compact_circuit_breaker_opened')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    assert.ok(result.circuitBreakerState, 'circuitBreakerState should be present')
    assert.equal(result.circuitBreakerState!.opened, true)
    assert.equal(result.circuitBreakerState!.consecutiveFailures, 3)

    // Reset breaker
    await appendBreakerEvent(TEST_CWD, sessionId, 'compact_circuit_breaker_reset')

    const result2 = await loadSession(TEST_CWD, sessionId)
    assert.equal(result2.ok, true)
    if (!result2.ok) throw new Error('unreachable')

    // After reset, the latest breaker state should be closed (consecutiveFailures=0, opened=false)
    assert.ok(
      result2.circuitBreakerState === undefined || result2.circuitBreakerState!.opened === false,
      'after reset, breaker should not be opened',
    )
  })
})

// ─────────────────────────────────────────────────────────────
// Test 9: DAG write graph structure
// ─────────────────────────────────────────────────────────────

describe('DAG write graph structure', () => {
  it('multiple tool_calls share assistant parent, tool_results point to respective tool_calls', async () => {
    const sessionId = uid()
    const turnId = generateTurnId()

    // Simulate the DAG write pattern: user -> assistant(anchor) -> tool_call_A, tool_call_B
    //   -> tool_result_A(parent=tool_call_A), tool_result_B(parent=tool_call_B)
    const userUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId,
      role: 'user',
      message: makeUserMsg('Do two things'),
    })

    const assistantUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: userUuid,
      turnId,
      role: 'assistant',
      message: makeAssistantMsg('Let me do both.'),
    })

    // Both tool_calls hang from assistant (parallel)
    const tcAUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: assistantUuid,
      turnId,
      role: 'tool_call',
      message: makeToolCallMsg('call_a', 'read_file', { path: '/a.ts' }),
    })

    const tcBUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: assistantUuid,
      turnId,
      role: 'tool_call',
      message: makeToolCallMsg('call_b', 'search_code', { pattern: 'foo' }),
    })

    // tool_result A points to tool_call A
    const trAUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: tcAUuid,
      turnId,
      role: 'tool_result',
      message: makeToolResultMsg('call_a', 'read_file', 'content of a'),
    })

    // tool_result B points to tool_call B
    await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: tcBUuid,
      turnId,
      role: 'tool_result',
      message: makeToolResultMsg('call_b', 'search_code', 'found at line 5'),
    })

    // Post-tool assistant hangs from anchor (not from tool_result_B)
    const turnId2 = generateTurnId()
    await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: assistantUuid,
      turnId: turnId2,
      role: 'assistant',
      message: makeAssistantMsg('Both done.'),
    })

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    // Verify graph structure by checking parentUuid in raw file
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    const { readFile } = await import('node:fs/promises')
    const content = await readFile(filePath, 'utf8')
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l))

    // Find entries by role
    const tcA = entries.find((e: any) => e.role === 'tool_call' && e.message.toolUseId === 'call_a')
    const tcB = entries.find((e: any) => e.role === 'tool_call' && e.message.toolUseId === 'call_b')
    const trA = entries.find((e: any) => e.role === 'tool_result' && e.message.toolUseId === 'call_a')
    const trB = entries.find((e: any) => e.role === 'tool_result' && e.message.toolUseId === 'call_b')

    assert.ok(tcA, 'tool_call A should exist')
    assert.ok(tcB, 'tool_call B should exist')
    assert.equal(tcA.parentUuid, assistantUuid, 'tool_call A parent should be assistant')
    assert.equal(tcB.parentUuid, assistantUuid, 'tool_call B parent should be assistant')
    assert.equal(trA.parentUuid, tcAUuid, 'tool_result A parent should be tool_call A')
    assert.equal(trB.parentUuid, tcBUuid, 'tool_result B parent should be tool_call B')

    // The post-tool assistant should hang from anchor
    const postToolAsst = entries.find((e: any) =>
      e.role === 'assistant' && e.message.content === 'Both done.'
    )
    assert.ok(postToolAsst, 'post-tool assistant should exist')
    assert.equal(postToolAsst.parentUuid, assistantUuid, 'post-tool assistant should hang from anchor')
  })
})

// ─────────────────────────────────────────────────────────────
// Test 10: Tail-first scan and healing
// ─────────────────────────────────────────────────────────────

describe('DAG tail-first resume boundary scan', () => {
  it('loadSession finds compact boundary from tail', async () => {
    const sessionId = uid()

    // Write 100 messages to make a large-enough file
    let tip: string | null = null
    for (let i = 0; i < 100; i++) {
      tip = await appendMessageEntry(TEST_CWD, sessionId, {
        parentUuid: tip,
        turnId: generateTurnId(),
        role: i % 2 === 0 ? 'user' : 'assistant',
        message: i % 2 === 0
          ? makeUserMsg(`Message ${i}`)
          : makeAssistantMsg(`Reply ${i}`),
      })
    }

    // Now append a compact boundary
    const mockResult: AutoCompactPipelineResult = {
      messages: [
        { role: 'context_summary', content: 'Compressed 100 messages', compressedCount: 100, timestamp: Date.now() } as ChatMessage,
        { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
        makeUserMsg('Tail user message'),
      ],
      summary: { role: 'context_summary', content: 'Compressed 100 messages', compressedCount: 100, timestamp: Date.now() } as ChatMessage,
      stateReinjection: { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
      tokensBefore: 5000, tokensAfter: 300,
      removedCount: 100, trigger: 'manual',
      dehydrationStats: { mediaPlaceholdersCreated: 0, toolResultsCleared: 0, toolResultsKept: 0, totalMessagesProcessed: 0 },
      ptlRecoveryAttempts: 0,
      circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      breakerJustOpened: false,
    }

    const { firstNewUuid } = await appendCompactionEntries(
      TEST_CWD, sessionId, mockResult, tip, generateTurnId(),
    )

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    // Should load from boundary onward
    assert.equal(result.messages[0]!.role, 'context_summary')
    assert.ok(result.messages.length < 100,
      `should load fewer than 100 messages, got ${result.messages.length}`)
  })
})

describe('DAG logicalParentUuid healing', () => {
  it('heals broken parentUuid via logicalParentUuid chain', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const now = new Date().toISOString()
    const turnId = generateTurnId()

    const entries: SessionEntry[] = [
      {
        entryKind: 'message', uuid: 'e1', sessionId, cwd: TEST_CWD,
        timestamp: now, parentUuid: null, logicalParentUuid: null,
        turnId, role: 'user',
        message: makeUserMsg('First message'),
      } as MessageEntry,
      {
        entryKind: 'message', uuid: 'e2', sessionId, cwd: TEST_CWD,
        timestamp: now, parentUuid: 'e1',
        turnId, role: 'assistant',
        message: makeAssistantMsg('Second message'),
      } as MessageEntry,
      {
        entryKind: 'message', uuid: 'e3', sessionId, cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        parentUuid: 'BROKEN-UUID',
        logicalParentUuid: 'e2',
        turnId: generateTurnId(), role: 'user',
        message: makeUserMsg('Third message after break'),
      } as MessageEntry,
      {
        entryKind: 'message', uuid: 'e4', sessionId, cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 2000).toISOString(),
        parentUuid: 'e3', logicalParentUuid: null,
        turnId: generateTurnId(), role: 'assistant',
        message: makeAssistantMsg('Fourth message'),
      } as MessageEntry,
    ]

    const { writeFile } = await import('node:fs/promises')
    const lines = entries.map(e => serializeEntry(e)).join('\n') + '\n'
    await writeFile(filePath, lines, 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true, 'should load successfully with healing')
    if (!result.ok) throw new Error('unreachable')

    const contents = result.messages.map(m => (m as { content?: string }).content)
    assert.ok(contents.includes('Third message after break'))
    assert.ok(contents.includes('Fourth message'))
  })

  it('recovers reachable messages when both parentUuid and logicalParentUuid are unavailable', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const now = new Date().toISOString()
    const entries: SessionEntry[] = [
      {
        entryKind: 'message', uuid: 'g1', sessionId, cwd: TEST_CWD,
        timestamp: now, parentUuid: null, logicalParentUuid: null,
        turnId: generateTurnId(), role: 'user',
        message: makeUserMsg('Good message'),
      } as MessageEntry,
      {
        entryKind: 'message', uuid: 'g2', sessionId, cwd: TEST_CWD,
        timestamp: now,
        parentUuid: 'ALSO-BROKEN',
        logicalParentUuid: null,
        turnId: generateTurnId(), role: 'assistant',
        message: makeAssistantMsg('Orphaned message'),
      } as MessageEntry,
    ]

    const { writeFile } = await import('node:fs/promises')
    const lines = entries.map(e => serializeEntry(e)).join('\n') + '\n'
    await writeFile(filePath, lines, 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')
    assert.ok(result.messages.length >= 1)
  })
})

// ─────────────────────────────────────────────────────────────
// Test 11: Metadata consistency
// ─────────────────────────────────────────────────────────────

describe('DAG metadata consistency', () => {
  it('summary metadata payload is readable in both listSessions and loadSession', async () => {
    const sessionId = uid()

    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: tip, turnId: generateTurnId(),
      role: 'user', message: makeUserMsg('Test message'),
    })

    await appendMetadataEntry(TEST_CWD, sessionId, {
      parentUuid: tip,
      metaType: 'summary',
      payload: {
        text: 'This is a test summary',
        trigger: 'manual',
        preTokens: 1000,
        postTokens: 200,
        removedCount: 15,
      },
    })

    const loaded = await loadSession(TEST_CWD, sessionId)
    assert.equal(loaded.ok, true)
    if (!loaded.ok) throw new Error('unreachable')
    assert.equal(loaded.latestMetadata.summary, 'This is a test summary')

    const sessions = await listSessions(TEST_CWD)
    const found = sessions.find(s => s.id === sessionId)
    assert.ok(found, 'session should appear in listSessions')
    assert.equal(found!.summary, 'This is a test summary')
  })

  it('session_state payload carries latestTip, breaker, fork info consistently', async () => {
    const sessionId = uid()

    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: tip, turnId: generateTurnId(),
      role: 'user', message: makeUserMsg('Hello'),
    })

    await appendMetadataEntry(TEST_CWD, sessionId, {
      parentUuid: tip,
      metaType: 'session_state',
      payload: {
        latestTip: tip,
        lastActiveTurn: 'test-turn-id',
        breaker: {
          consecutiveFailures: 0,
          maxFailures: 3,
          opened: false,
        },
        forkSourceSessionId: 'source-session-123',
        forkSourceTipUuid: 'source-tip-uuid',
      },
    })

    const loaded = await loadSession(TEST_CWD, sessionId)
    assert.equal(loaded.ok, true)
    if (!loaded.ok) throw new Error('unreachable')

    const sessionState = loaded.latestMetadata.sessionState as Record<string, unknown> | undefined
    assert.ok(sessionState, 'sessionState should be present')
    assert.equal(sessionState!.latestTip, tip)
    assert.equal(sessionState!.forkSourceSessionId, 'source-session-123')
  })
})

// ─────────────────────────────────────────────────────────────
// Test 12: DAG awaitUser assistant anchors correctly
// ─────────────────────────────────────────────────────────────

describe('DAG awaitUser persistence', () => {
  it('awaitUser assistant becomes anchor when first in turn', async () => {
    // This simulates what happens when runAgentTurn hits awaitUser.
    // The assistant question should be persisted with parentRef: 'lastUserMessage'
    // and isAnchor: true (so turnPlan execution links it to the user message).
    //
    // We verify this indirectly: write a user message, then manually write
    // an assistant entry that represents the awaitUser question, hanging from
    // the user message. Then verify loadSession sees it.
    const sessionId = uid()
    const turnId = generateTurnId()

    const userUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId,
      role: 'user',
      message: makeUserMsg('Ask something that needs user input'),
    })

    const questionUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: userUuid,
      turnId,
      role: 'assistant',
      message: makeAssistantMsg('What file should I read?'),
    })

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    const assistantMsgs = result.messages.filter(
      m => m.role === 'assistant',
    )
    assert.equal(assistantMsgs.length, 1)
    assert.equal(
      (assistantMsgs[0] as { content?: string }).content,
      'What file should I read?',
    )
  })
})

// ─────────────────────────────────────────────────────────────
// Test 13: DAG fork tip UUID tests
// ─────────────────────────────────────────────────────────────

describe('DAG fork tip UUID behavior', () => {
  it('fork session tip equals forkSourceTipUuid when fork has no local messages', async () => {
    const sourceId = uid()
    const turnId = generateTurnId()

    // Write messages to source
    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'user', message: makeUserMsg('Source content'),
    })

    const forkResult = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkResult, 'forkSession should return ForkResult')

    // Load the fork — should have tip == forkSourceTipUuid (since no local msgs)
    const forkLoaded = await loadSession(TEST_CWD, forkResult.sessionId)
    assert.equal(forkLoaded.ok, true)
    if (!forkLoaded.ok) throw new Error('unreachable')

    assert.equal(
      forkLoaded.tipUuid,
      forkResult.forkSourceTipUuid,
      'empty fork tip should equal fork source tip UUID',
    )
  })

  it('fork first new message parent equals fork source tip', async () => {
    const sourceId = uid()
    const turnId = generateTurnId()

    // Write messages to source
    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'user', message: makeUserMsg('Original'),
    })
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'assistant', message: makeAssistantMsg('Original reply'),
    })

    const forkResult = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkResult)

    // Write first message in fork — parent should be fork source tip
    const forkFirstUuid = await appendMessageEntry(TEST_CWD, forkResult.sessionId, {
      parentUuid: forkResult.forkSourceTipUuid,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('First fork message'),
    })

    // Verify via raw file read
    const forkFilePath = sessionFilePath(TEST_CWD, forkResult.sessionId)
    const content = await readFile(forkFilePath, 'utf8')
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l))

    const userEntry = entries.find((e: any) =>
      e.entryKind === 'message' && e.role === 'user' && e.message.content === 'First fork message'
    )
    assert.ok(userEntry, 'fork first user message should exist')
    assert.equal(
      userEntry.parentUuid,
      forkResult.forkSourceTipUuid,
      'fork first message parent should be fork source tip',
    )
  })
})

// ─────────────────────────────────────────────────────────────
// Test 14: DAG multi-hop healing + compact boundary protection
// ─────────────────────────────────────────────────────────────

describe('DAG multi-hop healing', () => {
  it('heals across multiple logicalParentUuid hops', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const now = new Date().toISOString()
    // Chain: e1 (valid) -> e2 (broken parent, logical->e1)
    //        e3 (broken parent, logical->e2) -> e4 (valid parent=e3)
    const entries: SessionEntry[] = [
      {
        entryKind: 'message', uuid: 'mh1', sessionId, cwd: TEST_CWD,
        timestamp: now, parentUuid: null, logicalParentUuid: null,
        turnId: generateTurnId(), role: 'user',
        message: makeUserMsg('Root message'),
      } as MessageEntry,
      {
        entryKind: 'message', uuid: 'mh2', sessionId, cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        parentUuid: 'MISSING-1', logicalParentUuid: 'mh1',
        turnId: generateTurnId(), role: 'assistant',
        message: makeAssistantMsg('After first break — heals to mh1'),
      } as MessageEntry,
      {
        entryKind: 'message', uuid: 'mh3', sessionId, cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 2000).toISOString(),
        parentUuid: 'MISSING-2', logicalParentUuid: 'mh2',
        turnId: generateTurnId(), role: 'user',
        message: makeUserMsg('After second break — heals through mh2 to mh1'),
      } as MessageEntry,
      {
        entryKind: 'message', uuid: 'mh4', sessionId, cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 3000).toISOString(),
        parentUuid: 'mh3', logicalParentUuid: null,
        turnId: generateTurnId(), role: 'assistant',
        message: makeAssistantMsg('Final message — reachable from mh3'),
      } as MessageEntry,
    ]

    const lines = entries.map(e => serializeEntry(e)).join('\n') + '\n'
    await writeFile(filePath, lines, 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true, 'should load successfully')
    if (!result.ok) throw new Error('unreachable')

    const contents = result.messages.map(m => (m as { content?: string }).content)
    assert.ok(contents.includes('After second break — heals through mh2 to mh1'),
      'should recover message after healing 2 hops')
    assert.ok(contents.includes('Final message — reachable from mh3'))
    assert.ok((result.resumeStats?.healedHops ?? 0) >= 2,
      'should have healed at least 2 hops')
  })

  it('does not heal past compact boundary', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const now = new Date().toISOString()
    const entries: SessionEntry[] = [
      {
        entryKind: 'message', uuid: 'cb1', sessionId, cwd: TEST_CWD,
        timestamp: now, parentUuid: null, logicalParentUuid: null,
        turnId: generateTurnId(), role: 'user',
        message: makeUserMsg('Pre-compaction message'),
      } as MessageEntry,
      {
        // Compact boundary
        entryKind: 'message', uuid: 'cb2', sessionId, cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        parentUuid: null, logicalParentUuid: 'cb1',
        turnId: generateTurnId(), role: 'user',
        message: {
          role: 'context_summary', content: 'Compacted', compressedCount: 1, timestamp: Date.now(),
        } as ChatMessage,
        isCompactBoundary: true,
      } as MessageEntry,
      {
        entryKind: 'message', uuid: 'cb3', sessionId, cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 2000).toISOString(),
        parentUuid: 'BROKEN', logicalParentUuid: 'cb2',
        turnId: generateTurnId(), role: 'assistant',
        message: makeAssistantMsg('Post-compaction message'),
      } as MessageEntry,
    ]

    const lines = entries.map(e => serializeEntry(e)).join('\n') + '\n'
    await writeFile(filePath, lines, 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    const contents = result.messages.map(m => (m as { content?: string }).content)
    // Should NOT include pre-compaction message because healing stops at boundary
    assert.ok(!contents.includes('Pre-compaction message'),
      'should not heal past compact boundary')
    assert.ok(result.resumeStats?.wasTruncated, 'should report truncation')
  })
})

// ─────────────────────────────────────────────────────────────
// Test 15: DAG truncated sentinel message
// ─────────────────────────────────────────────────────────────

describe('DAG truncated sentinel', () => {
  it('includes partial recovery sentinel when chain is truncated', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const entries: SessionEntry[] = [
      {
        entryKind: 'message', uuid: 'ts1', sessionId, cwd: TEST_CWD,
        timestamp: new Date().toISOString(),
        parentUuid: 'NONEXISTENT', logicalParentUuid: null,
        turnId: generateTurnId(), role: 'user',
        message: makeUserMsg('Orphan message — no healing possible'),
      } as MessageEntry,
    ]

    const lines = entries.map(e => serializeEntry(e)).join('\n') + '\n'
    await writeFile(filePath, lines, 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    const sentinel = result.messages.find(
      m => (m as { content?: string }).content?.includes('Session recovery was partial'),
    )
    assert.ok(sentinel, 'sentinel should be present when recovery is truncated')
    assert.equal(sentinel!.role, 'user')
  })
})

// ─────────────────────────────────────────────────────────────
// Test 16: DAG reAppendSessionMetadata parentUuid chain
// ─────────────────────────────────────────────────────────────

describe('DAG reAppendSessionMetadata', () => {
  it('chains metadata entries to last entry UUID instead of null', async () => {
    const sessionId = uid()

    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Initial'),
    })

    const a1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: u1,
      turnId: generateTurnId(),
      role: 'assistant',
      message: makeAssistantMsg('Reply'),
    })

    await reAppendSessionMetadata(TEST_CWD, sessionId, {
      latestTip: a1,
      lastActiveTurn: 'test-turn',
      breaker: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      forkSourceInfo: {
        sessionId: 'parent-session',
        tipUuid: 'parent-tip',
        rootLogicalParentUuid: 'parent-root',
      },
      envState: { cwd: TEST_CWD, model: 'test-model' },
    })

    // Read file and inspect the metadata entries
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    const content = await readFile(filePath, 'utf8')
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l))

    const metaEntries = entries.filter((e: any) => e.entryKind === 'meta')
    const sessionStateEntry = metaEntries.find(
      (e: any) => e.metaType === 'session_state' && e.payload.latestTip === a1,
    )
    assert.ok(sessionStateEntry, 'session_state entry should exist')

    // parentUuid should be a1 (the last message entry), not null
    assert.equal(
      sessionStateEntry.parentUuid,
      a1,
      'session_state parentUuid should chain to last message entry (a1)',
    )

    // Verify forkSourceInfo fields
    assert.equal(sessionStateEntry.payload.forkSourceSessionId, 'parent-session')
    assert.equal(sessionStateEntry.payload.rootLogicalParentUuid, 'parent-root')

    const envEntry = metaEntries.find((e: any) => e.metaType === 'env_state')
    assert.ok(envEntry, 'env_state entry should exist')
    assert.equal(
      envEntry.parentUuid,
      sessionStateEntry.uuid,
      'env_state parentUuid should chain to the just-written session_state entry',
    )
  })

  it('preserves fork source info across multiple metadata re-appends', async () => {
    const { reAppendSessionMetadata } = await import('../src/session.js')
    const sessionId = uid()

    // Write initial message
    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Fork session initial'),
    })

    // First re-append: set fork info
    await reAppendSessionMetadata(TEST_CWD, sessionId, {
      latestTip: u1,
      lastActiveTurn: 'turn-1',
      forkSourceInfo: {
        sessionId: 'original-session',
        tipUuid: 'original-tip-uuid',
        rootLogicalParentUuid: 'original-root-logical',
      },
      envState: { cwd: TEST_CWD, model: 'claude' },
    })

    // Write another message
    const a1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: u1,
      turnId: generateTurnId(),
      role: 'assistant',
      message: makeAssistantMsg('Reply'),
    })

    // Second re-append: should still carry fork info
    await reAppendSessionMetadata(TEST_CWD, sessionId, {
      latestTip: a1,
      lastActiveTurn: 'turn-2',
      forkSourceInfo: {
        sessionId: 'original-session',
        tipUuid: 'original-tip-uuid',
        rootLogicalParentUuid: 'original-root-logical',
      },
      envState: { cwd: TEST_CWD, model: 'claude' },
    })

    // Load and verify fork info survived both re-appends
    const loaded = await loadSession(TEST_CWD, sessionId)
    assert.equal(loaded.ok, true)
    if (!loaded.ok) throw new Error('unreachable')

    const ss = loaded.latestMetadata.sessionState
    assert.ok(ss, 'sessionState should exist')
    assert.equal(ss!.forkSourceSessionId, 'original-session')
    assert.equal(ss!.forkSourceTipUuid, 'original-tip-uuid')
    assert.equal(ss!.rootLogicalParentUuid, 'original-root-logical')
  })
})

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

// ─────────────────────────────────────────────────────────────
// Test 18: DAG two-phase resume scan (white-box)
// ─────────────────────────────────────────────────────────────

describe('DAG two-phase resume scan', () => {
  it('scanResumeBoundary returns foundBoundary=true usedFallback=false when boundary in tail window', async () => {
    const sessionId = uid()

    // Write 100 messages to push the boundary into the tail window
    let tip: string | null = null
    for (let i = 0; i < 100; i++) {
      tip = await appendMessageEntry(TEST_CWD, sessionId, {
        parentUuid: tip,
        turnId: generateTurnId(),
        role: i % 2 === 0 ? 'user' : 'assistant',
        message: i % 2 === 0
          ? makeUserMsg(`Msg ${i}`)
          : makeAssistantMsg(`Reply ${i}`),
      })
    }

    const mockResult: AutoCompactPipelineResult = {
      messages: [
        { role: 'context_summary', content: 'Summary', compressedCount: 100, timestamp: Date.now() } as ChatMessage,
        { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
        makeUserMsg('Tail msg'),
      ],
      summary: { role: 'context_summary', content: 'Summary', compressedCount: 100, timestamp: Date.now() } as ChatMessage,
      stateReinjection: { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
      tokensBefore: 10000, tokensAfter: 500,
      removedCount: 100, trigger: 'manual',
      dehydrationStats: { mediaPlaceholdersCreated: 0, toolResultsCleared: 0, toolResultsKept: 0, totalMessagesProcessed: 0 },
      ptlRecoveryAttempts: 0,
      circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      breakerJustOpened: false,
    }

    await appendCompactionEntries(TEST_CWD, sessionId, mockResult, tip, generateTurnId())

    const filePath = sessionFilePath(TEST_CWD, sessionId)
    const scan = await scanResumeBoundary(filePath)
    assert.equal(scan.foundBoundary, true, 'should find boundary in tail window')
    assert.equal(scan.usedFallback, false, 'should not use full-file fallback when boundary in tail')
    assert.ok(scan.startByteOffset > 0, 'startByteOffset should be non-zero for non-empty pre-boundary')
  })

  it('scanResumeBoundary returns usedFallback=true when boundary requires full-file scan', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const now = new Date().toISOString()
    const turnId = generateTurnId()

    // Construct a file manually where the boundary is near the start
    // and there is > 64KB of content after it.
    const boundaryEntry = {
      entryKind: 'message',
      uuid: 'bd-fullscan',
      sessionId,
      cwd: TEST_CWD,
      timestamp: new Date(Date.now() + 1000).toISOString(),
      parentUuid: null,
      logicalParentUuid: 'prev-uuid',
      turnId: generateTurnId(),
      role: 'user',
      message: { role: 'context_summary', content: 'Compact point', compressedCount: 1, timestamp: Date.now() },
      isCompactBoundary: true,
    } as MessageEntry

    // Post-boundary padding: write > 64KB of valid JSONL after the boundary.
    // Generate many lines at runtime to avoid esbuild parser issues with huge literals.
    const boundaryLine = serializeEntry(boundaryEntry)
    const lines = [boundaryLine]
    // 67KB = 67,000 bytes. Each line with 500-char padding + JSON overhead ≈ 800 bytes.
    // 84 lines × 800 bytes ≈ 67KB. Generate padding with incrementing indices.
    const PAD_LINES = 84
    for (let i = 0; i < PAD_LINES; i++) {
      const padEntry: MessageEntry = {
        entryKind: 'message',
        uuid: `pad-${i}`,
        sessionId,
        cwd: TEST_CWD,
        timestamp: now,
        parentUuid: i === 0 ? 'bd-fullscan' : `pad-${i - 1}`,
        logicalParentUuid: null,
        turnId,
        role: 'user',
        message: makeUserMsg(`padding-line-${i}-${'y'.repeat(500)}`),
      }
      lines.push(serializeEntry(padEntry))
    }

    await writeFile(filePath, lines.join('\n') + '\n', 'utf8')

    const scan = await scanResumeBoundary(filePath)
    // Boundary is outside the 64KB tail window, so scanResumeBoundary returns
    // foundBoundary=false and usedFallback=true. loadSession will handle full-file recovery.
    assert.equal(scan.foundBoundary, false,
      'should not find boundary when it is outside tail window')
    assert.equal(scan.usedFallback, true,
      'should signal fallback when boundary is outside tail window')

    // Verify loadSession still recovers correctly via full-file fallback
    const loaded = await loadSession(TEST_CWD, sessionId)
    assert.equal(loaded.ok, true)
    if (!loaded.ok) throw new Error('unreachable')
    assert.equal(loaded.resumeStats!.foundBoundary, false)
    assert.equal(loaded.resumeStats!.usedFallback, true)
    // Should still find the boundary message in the loaded messages
    const contents = loaded.messages.map(m => (m as { content?: string }).content)
    const hasCompactPoint = contents.some(c => c?.includes('Compact point'))
    assert.equal(hasCompactPoint, true, 'full-file fallback should recover boundary message')
  })

  it('scanResumeBoundary returns foundBoundary=false when no boundary exists', async () => {
    const sessionId = uid()

    let tip: string | null = null
    for (let i = 0; i < 10; i++) {
      tip = await appendMessageEntry(TEST_CWD, sessionId, {
        parentUuid: tip,
        turnId: generateTurnId(),
        role: 'user',
        message: makeUserMsg(`Msg ${i}`),
      })
    }

    const filePath = sessionFilePath(TEST_CWD, sessionId)
    const scan = await scanResumeBoundary(filePath)
    assert.equal(scan.foundBoundary, false, 'should not find boundary')
    assert.equal(scan.startByteOffset, 0, 'startByteOffset should be 0')
  })

  it('corrupted JSONL before boundary does not break recovery', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const turnId = generateTurnId()
    const now = new Date().toISOString()

    // Write corrupted line, then valid messages, then boundary
    const lines = [
      'this is not valid json at all {{{',
      serializeEntry({
        entryKind: 'message',
        uuid: 'valid-1',
        sessionId,
        cwd: TEST_CWD,
        timestamp: now,
        parentUuid: null,
        logicalParentUuid: null,
        turnId,
        role: 'user',
        message: makeUserMsg('Valid message before boundary'),
      } as MessageEntry),
      serializeEntry({
        entryKind: 'message',
        uuid: 'boundary-1',
        sessionId,
        cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        parentUuid: null,
        logicalParentUuid: 'valid-1',
        turnId: generateTurnId(),
        role: 'user',
        message: { role: 'context_summary', content: 'Compacted', compressedCount: 1, timestamp: Date.now() } as ChatMessage,
        isCompactBoundary: true,
      } as MessageEntry),
      serializeEntry({
        entryKind: 'message',
        uuid: 'post-1',
        sessionId,
        cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 2000).toISOString(),
        parentUuid: 'boundary-1',
        logicalParentUuid: null,
        turnId: generateTurnId(),
        role: 'assistant',
        message: makeAssistantMsg('Post-boundary message'),
      } as MessageEntry),
    ]

    await writeFile(filePath, lines.join('\n') + '\n', 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true, 'should load despite corrupted pre-boundary JSONL')
    if (!result.ok) throw new Error('unreachable')

    const contents = result.messages.map(m => (m as { content?: string }).content)
    assert.ok(contents.includes('Post-boundary message'),
      'should recover post-boundary message despite corrupted pre-boundary lines')
    // Corrupted line should not appear as a message
    const hasCorrupted = result.messages.some(m =>
      (m as { content?: string }).content?.includes('not valid json')
    )
    assert.equal(hasCorrupted, false, 'corrupted JSONL should not leak into messages')
  })

  it('tipUuid and resumeStats reflect post-boundary only, not full file', async () => {
    const sessionId = uid()

    // Write 30 messages before compaction
    let tip: string | null = null
    for (let i = 0; i < 30; i++) {
      tip = await appendMessageEntry(TEST_CWD, sessionId, {
        parentUuid: tip,
        turnId: generateTurnId(),
        role: i % 2 === 0 ? 'user' : 'assistant',
        message: i % 2 === 0
          ? makeUserMsg(`Pre-msg ${i}`)
          : makeAssistantMsg(`Pre-reply ${i}`),
      })
    }

    const mockResult: AutoCompactPipelineResult = {
      messages: [
        { role: 'context_summary', content: 'Compacted 30 msgs', compressedCount: 30, timestamp: Date.now() } as ChatMessage,
        { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
        makeUserMsg('Post-compact msg'),
      ],
      summary: { role: 'context_summary', content: 'Compacted 30 msgs', compressedCount: 30, timestamp: Date.now() } as ChatMessage,
      stateReinjection: { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
      tokensBefore: 5000, tokensAfter: 300,
      removedCount: 30, trigger: 'manual',
      dehydrationStats: { mediaPlaceholdersCreated: 0, toolResultsCleared: 0, toolResultsKept: 0, totalMessagesProcessed: 0 },
      ptlRecoveryAttempts: 0,
      circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      breakerJustOpened: false,
    }

    await appendCompactionEntries(TEST_CWD, sessionId, mockResult, tip, generateTurnId())

    // Read last entry UUID to chain the post-compact message correctly
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    const afterCompact = await readFile(filePath, 'utf8')
    const compactLines = afterCompact.trim().split('\n').filter(Boolean)
    const lastCompactEntry = JSON.parse(compactLines[compactLines.length - 1]!)
    const lastCompactUuid = lastCompactEntry.uuid

    // Add one more message after compact, chained to the compaction's last entry
    const lastUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: lastCompactUuid,
      turnId: generateTurnId(),
      role: 'assistant',
      message: makeAssistantMsg('Final post-compact reply'),
    })

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    // tipUuid should point to the post-boundary message
    assert.equal(result.tipUuid, lastUuid,
      'tipUuid must point to the post-boundary message')

    // totalNodes should reflect post-boundary entries only (not 30+ pre-boundary)
    assert.ok(result.resumeStats, 'resumeStats should exist')
    assert.ok(result.resumeStats!.totalNodes < 30,
      `totalNodes=${result.resumeStats!.totalNodes} should be less than 30 pre-boundary messages`)
  })
})

// ─────────────────────────────────────────────────────────────
// Test 19: DAG EOF metadata exact chain
// ─────────────────────────────────────────────────────────────

describe('DAG EOF metadata exact chain', () => {
  it('single reAppendSessionMetadata forms exact chain: oldTail -> session_state -> env_state', async () => {
    const sessionId = uid()

    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('First'),
    })

    const a1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: u1,
      turnId: generateTurnId(),
      role: 'assistant',
      message: makeAssistantMsg('Second'),
    })

    await reAppendSessionMetadata(TEST_CWD, sessionId, {
      latestTip: a1,
      lastActiveTurn: 'turn-1',
      envState: { cwd: TEST_CWD, model: 'test-model' },
    })

    // Read file and verify exact chain
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    const content = await readFile(filePath, 'utf8')
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l))

    const metaEntries = entries.filter((e: any) => e.entryKind === 'meta')
    const sessionStateEntry = metaEntries.find((e: any) => e.metaType === 'session_state')
    const envEntry = metaEntries.find((e: any) => e.metaType === 'env_state')

    assert.ok(sessionStateEntry, 'session_state must exist')
    assert.equal(sessionStateEntry.parentUuid, a1,
      'session_state.parentUuid must equal last message uuid (a1)')

    assert.ok(envEntry, 'env_state must exist')
    assert.equal(envEntry.parentUuid, sessionStateEntry.uuid,
      'env_state.parentUuid must equal session_state.uuid')
  })

  it('two consecutive reAppendSessionMetadata calls form continuous tail chain', async () => {
    const sessionId = uid()

    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Initial'),
    })

    // First re-append
    await reAppendSessionMetadata(TEST_CWD, sessionId, {
      latestTip: u1,
      lastActiveTurn: 'turn-1',
      envState: { cwd: TEST_CWD, model: 'claude' },
    })

    // Second re-append
    await reAppendSessionMetadata(TEST_CWD, sessionId, {
      latestTip: u1,
      lastActiveTurn: 'turn-2',
      envState: { cwd: TEST_CWD, model: 'claude' },
    })

    const filePath = sessionFilePath(TEST_CWD, sessionId)
    const content = await readFile(filePath, 'utf8')
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l))

    const metaEntries = entries.filter((e: any) => e.entryKind === 'meta')
    assert.ok(metaEntries.length >= 4, `expected >= 4 meta entries, got ${metaEntries.length}`)

    // Find the two session_state and two env_state entries (last 4 meta entries)
    const lastFour = metaEntries.slice(-4)
    const firstSS = lastFour.find((e: any) =>
      e.metaType === 'session_state' && e.payload.lastActiveTurn === 'turn-1'
    )
    const firstEnv = lastFour.find((e: any) =>
      e.metaType === 'env_state' && e.parentUuid === firstSS?.uuid
    )
    const secondSS = lastFour.find((e: any) =>
      e.metaType === 'session_state' && e.payload.lastActiveTurn === 'turn-2'
    )
    const secondEnv = lastFour.find((e: any) =>
      e.metaType === 'env_state' && e.parentUuid === secondSS?.uuid
    )

    assert.ok(firstSS, 'first session_state must exist')
    assert.ok(firstEnv, 'first env_state must exist')
    assert.ok(secondSS, 'second session_state must exist')
    assert.ok(secondEnv, 'second env_state must exist')

    // Second session_state.parentUuid must point to first env_state (not back to u1)
    assert.equal(secondSS!.parentUuid, firstEnv!.uuid,
      'second session_state must chain to first env_state, not back to the message')
    // Second env_state.parentUuid must point to second session_state
    assert.equal(secondEnv!.parentUuid, secondSS!.uuid,
      'second env_state must chain to second session_state')
  })

  it('reAppendSessionMetadata without envState only writes session_state with correct parent', async () => {
    const sessionId = uid()

    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Only message'),
    })

    await reAppendSessionMetadata(TEST_CWD, sessionId, {
      latestTip: u1,
      lastActiveTurn: 'turn-1',
      // no envState
    })

    const filePath = sessionFilePath(TEST_CWD, sessionId)
    const content = await readFile(filePath, 'utf8')
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l))

    const metaEntries = entries.filter((e: any) => e.entryKind === 'meta')
    // Should have exactly 1 meta entry (session_state), no env_state
    const sessionStateEntries = metaEntries.filter((e: any) => e.metaType === 'session_state')
    const envEntries = metaEntries.filter((e: any) => e.metaType === 'env_state')

    assert.equal(sessionStateEntries.length, 1, 'should have exactly one session_state')
    assert.equal(envEntries.length, 0, 'should have zero env_state entries')
    assert.equal(sessionStateEntries[0]!.parentUuid, u1,
      'session_state.parentUuid must chain to last message')
  })

  it('reAppendSessionMetadata does not create file for nonexistent session', async () => {
    const nonexistentId = 'nonexistent-session-id'
    const filePath = sessionFilePath(TEST_CWD, nonexistentId)

    await reAppendSessionMetadata(TEST_CWD, nonexistentId, {
      latestTip: 'some-uuid',
      lastActiveTurn: 'turn-1',
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    // File must not exist
    let fileExists = true
    try {
      await stat(filePath)
    } catch {
      fileExists = false
    }
    assert.equal(fileExists, false, 'must not create metadata-only file for nonexistent session')
  })
})

// ─────────────────────────────────────────────────────────────
// Test 20: DAG fork metadata propagation paths
// ─────────────────────────────────────────────────────────────

describe('DAG fork metadata propagation', () => {
  async function createForkSession(): Promise<{ forkId: string; sourceId: string; forkTip: string }> {
    const sourceId = uid()
    const turnId = generateTurnId()

    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'user', message: makeUserMsg('Source msg 1'),
    })
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'assistant', message: makeAssistantMsg('Source reply 1'),
    })

    const forkResult = await forkSession(TEST_CWD, sourceId)
    if (!forkResult) throw new Error('forkSession failed')
    return { forkId: forkResult.sessionId, sourceId, forkTip: forkResult.forkSourceTipUuid }
  }

  function assertForkFields(sessionState: Record<string, unknown> | undefined, expected: {
    forkSourceSessionId: string
    forkSourceTipUuid: string
    rootLogicalParentUuid?: string | null
  }) {
    assert.ok(sessionState, 'sessionState must exist')
    assert.equal(sessionState!.forkSourceSessionId, expected.forkSourceSessionId,
      'forkSourceSessionId must be preserved')
    assert.equal(sessionState!.forkSourceTipUuid, expected.forkSourceTipUuid,
      'forkSourceTipUuid must be preserved')
    if (expected.rootLogicalParentUuid !== undefined) {
      assert.equal(sessionState!.rootLogicalParentUuid, expected.rootLogicalParentUuid,
        'rootLogicalParentUuid must be preserved')
    }
  }

  it('resume path preserves all fork fields', async () => {
    const { forkId, sourceId, forkTip } = await createForkSession()

    // Simulate resume: loadSession + reAppendSessionMetadata
    const loaded = await loadSession(TEST_CWD, forkId)
    assert.equal(loaded.ok, true)
    if (!loaded.ok) throw new Error('unreachable')

    await reAppendSessionMetadata(TEST_CWD, forkId, {
      latestTip: loaded.tipUuid,
      lastActiveTurn: generateTurnId(),
      forkSourceInfo: {
        sessionId: sourceId,
        tipUuid: forkTip,
        rootLogicalParentUuid: forkTip,
      },
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    // Load again and verify
    const reloaded = await loadSession(TEST_CWD, forkId)
    assert.equal(reloaded.ok, true)
    if (!reloaded.ok) throw new Error('unreachable')

    assertForkFields(reloaded.latestMetadata.sessionState as Record<string, unknown> | undefined, {
      forkSourceSessionId: sourceId,
      forkSourceTipUuid: forkTip,
      rootLogicalParentUuid: forkTip,
    })
  })

  it('rename path preserves fork fields after title update', async () => {
    const { forkId, sourceId, forkTip } = await createForkSession()

    // Simulate rename + metadata re-append
    await renameSession(TEST_CWD, forkId, 'Forked Session Renamed')
    await reAppendSessionMetadata(TEST_CWD, forkId, {
      latestTip: forkTip,
      lastActiveTurn: generateTurnId(),
      forkSourceInfo: {
        sessionId: sourceId,
        tipUuid: forkTip,
        rootLogicalParentUuid: forkTip,
      },
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    const reloaded = await loadSession(TEST_CWD, forkId)
    assert.equal(reloaded.ok, true)
    if (!reloaded.ok) throw new Error('unreachable')

    assert.equal(reloaded.latestMetadata.title, 'Forked Session Renamed',
      'title should be updated')
    assertForkFields(reloaded.latestMetadata.sessionState as Record<string, unknown> | undefined, {
      forkSourceSessionId: sourceId,
      forkSourceTipUuid: forkTip,
      rootLogicalParentUuid: forkTip,
    })
  })

  it('compact path preserves fork fields after compaction', async () => {
    const { forkId, sourceId, forkTip } = await createForkSession()

    // Write a message to fork
    const msgUuid = await appendMessageEntry(TEST_CWD, forkId, {
      parentUuid: forkTip,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Fork message'),
    })

    // Simulate compact
    const mockResult: AutoCompactPipelineResult = {
      messages: [
        { role: 'context_summary', content: 'Compacted', compressedCount: 1, timestamp: Date.now() } as ChatMessage,
        { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
        makeUserMsg('Tail'),
      ],
      summary: { role: 'context_summary', content: 'Compacted', compressedCount: 1, timestamp: Date.now() } as ChatMessage,
      stateReinjection: { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
      tokensBefore: 500, tokensAfter: 100,
      removedCount: 1, trigger: 'manual',
      dehydrationStats: { mediaPlaceholdersCreated: 0, toolResultsCleared: 0, toolResultsKept: 0, totalMessagesProcessed: 0 },
      ptlRecoveryAttempts: 0,
      circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      breakerJustOpened: false,
    }

    const { firstNewUuid } = await appendCompactionEntries(
      TEST_CWD, forkId, mockResult, msgUuid, generateTurnId(),
    )

    await reAppendSessionMetadata(TEST_CWD, forkId, {
      latestTip: firstNewUuid,
      lastActiveTurn: generateTurnId(),
      forkSourceInfo: {
        sessionId: sourceId,
        tipUuid: forkTip,
        rootLogicalParentUuid: forkTip,
      },
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    const reloaded = await loadSession(TEST_CWD, forkId)
    assert.equal(reloaded.ok, true)
    if (!reloaded.ok) throw new Error('unreachable')

    const ss = reloaded.latestMetadata.sessionState as Record<string, unknown> | undefined
    assert.ok(ss, 'sessionState must exist after compact')
    assert.ok(ss!.latestTip, 'latestTip must be present after compact')
    assert.ok(ss!.lastActiveTurn, 'lastActiveTurn must be present after compact')
    assertForkFields(ss, {
      forkSourceSessionId: sourceId,
      forkSourceTipUuid: forkTip,
      rootLogicalParentUuid: forkTip,
    })
  })

  it('exit checkpoint path preserves fork fields', async () => {
    const { forkId, sourceId, forkTip } = await createForkSession()

    // Simulate exit checkpoint: only pass latestTip + lastActiveTurn + fork info
    await reAppendSessionMetadata(TEST_CWD, forkId, {
      latestTip: forkTip,
      lastActiveTurn: generateTurnId(),
      forkSourceInfo: {
        sessionId: sourceId,
        tipUuid: forkTip,
        rootLogicalParentUuid: forkTip,
      },
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    const reloaded = await loadSession(TEST_CWD, forkId)
    assert.equal(reloaded.ok, true)
    if (!reloaded.ok) throw new Error('unreachable')

    assertForkFields(reloaded.latestMetadata.sessionState as Record<string, unknown> | undefined, {
      forkSourceSessionId: sourceId,
      forkSourceTipUuid: forkTip,
      rootLogicalParentUuid: forkTip,
    })
  })

  it('non-fork session does not write fork fields in any checkpoint', async () => {
    const sessionId = uid()

    const u1 = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Regular session'),
    })

    // All checkpoint paths on non-fork session
    await reAppendSessionMetadata(TEST_CWD, sessionId, {
      latestTip: u1,
      lastActiveTurn: generateTurnId(),
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    await renameSession(TEST_CWD, sessionId, 'Regular Session')
    await reAppendSessionMetadata(TEST_CWD, sessionId, {
      latestTip: u1,
      lastActiveTurn: generateTurnId(),
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    const reloaded = await loadSession(TEST_CWD, sessionId)
    assert.equal(reloaded.ok, true)
    if (!reloaded.ok) throw new Error('unreachable')

    const ss = reloaded.latestMetadata.sessionState as Record<string, unknown> | undefined
    if (ss) {
      assert.equal(ss.forkSourceSessionId, undefined,
        'non-fork session must not have forkSourceSessionId')
      assert.equal(ss.forkSourceTipUuid, undefined,
        'non-fork session must not have forkSourceTipUuid')
      assert.equal(ss.rootLogicalParentUuid, undefined,
        'non-fork session must not have rootLogicalParentUuid')
    }
  })
})

// ─────────────────────────────────────────────────────────────
// Test 21: DAG degraded interface regression
// ─────────────────────────────────────────────────────────────

describe('DAG degraded interface regression', () => {
  it('pre-boundary metadata does not leak into active recovery', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const now = new Date().toISOString()
    const turnId = generateTurnId()

    // Pre-boundary metadata (title, tag, session_state)
    const preBoundaryMeta = [
      serializeEntry({
        entryKind: 'meta', uuid: 'meta-title',
        sessionId, cwd: TEST_CWD, timestamp: now,
        parentUuid: null, metaType: 'title',
        payload: { title: 'Pre-boundary Title' },
      } as MetadataEntry),
      serializeEntry({
        entryKind: 'meta', uuid: 'meta-session',
        sessionId, cwd: TEST_CWD, timestamp: now,
        parentUuid: 'meta-title', metaType: 'session_state',
        payload: { latestTip: 'old-tip' },
      } as MetadataEntry),
    ]

    // Boundary message
    const boundaryLine = serializeEntry({
      entryKind: 'message',
      uuid: 'bd-1',
      sessionId, cwd: TEST_CWD,
      timestamp: new Date(Date.now() + 1000).toISOString(),
      parentUuid: null,
      logicalParentUuid: 'meta-session',
      turnId: generateTurnId(),
      role: 'user',
      message: { role: 'context_summary', content: 'After compact', compressedCount: 1, timestamp: Date.now() } as ChatMessage,
      isCompactBoundary: true,
    } as MessageEntry)

    // Post-boundary message
    const postLine = serializeEntry({
      entryKind: 'message',
      uuid: 'post-1',
      sessionId, cwd: TEST_CWD,
      timestamp: new Date(Date.now() + 2000).toISOString(),
      parentUuid: 'bd-1',
      logicalParentUuid: null,
      turnId: generateTurnId(),
      role: 'assistant',
      message: makeAssistantMsg('Post-boundary reply'),
    } as MessageEntry)

    // Post-boundary metadata (title after boundary)
    const postMeta = serializeEntry({
      entryKind: 'meta', uuid: 'meta-post-title',
      sessionId, cwd: TEST_CWD,
      timestamp: new Date(Date.now() + 3000).toISOString(),
      parentUuid: 'post-1', metaType: 'title',
      payload: { title: 'Post-boundary Title' },
    } as MetadataEntry)

    await writeFile(filePath,
      [...preBoundaryMeta, boundaryLine, postLine, postMeta].join('\n') + '\n', 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    // Post-boundary title metadata should be visible (active recovery zone)
    assert.equal(result.latestMetadata.title, 'Post-boundary Title',
      'post-boundary title must be visible')
    // Pre-boundary title should NOT leak
    assert.notEqual(result.latestMetadata.title, 'Pre-boundary Title',
      'pre-boundary title must not leak into active recovery')
  })

  it('pre-boundary metadata does not affect active recovery interval', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const now = new Date().toISOString()

    // Pre-boundary: write a title meta that would be the "latest" if we parsed from start
    const preLines = [
      serializeEntry({
        entryKind: 'meta', uuid: 'old-title',
        sessionId, cwd: TEST_CWD, timestamp: now,
        parentUuid: null, metaType: 'title',
        payload: { title: 'OLD title from pre-boundary' },
      } as MetadataEntry),
      // Boundary
      serializeEntry({
        entryKind: 'message', uuid: 'bdx',
        sessionId, cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        parentUuid: null, logicalParentUuid: 'old-title',
        turnId: generateTurnId(), role: 'user',
        message: { role: 'context_summary', content: 'Fresh start', compressedCount: 5, timestamp: Date.now() } as ChatMessage,
        isCompactBoundary: true,
      } as MessageEntry),
    ]

    await writeFile(filePath, preLines.join('\n') + '\n', 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    // The OLD title from pre-boundary must NOT be the latest metadata
    if (result.latestMetadata.title) {
      assert.notEqual(result.latestMetadata.title, 'OLD title from pre-boundary',
        'pre-boundary title must not appear in active metadata')
    }
  })
})

// ─────────────────────────────────────────────────────────────
// Test 22: DAG /fork runtime metadata preservation
// ─────────────────────────────────────────────────────────────

describe('DAG /fork runtime metadata', () => {
  // Simulates the dagState initialization that the /fork handler performs
  function buildForkDagState(result: { sessionId: string; forkSourceSessionId: string; forkSourceTipUuid: string; rootLogicalParentUuid: string | null }) {
    return {
      latestMetadata: {
        sessionState: {
          forkSourceSessionId: result.forkSourceSessionId,
          forkSourceTipUuid: result.forkSourceTipUuid,
          rootLogicalParentUuid: result.rootLogicalParentUuid ?? undefined,
        },
      },
    }
  }

  function getForkSourceInfo(dagState: { latestMetadata: { sessionState?: Record<string, unknown> } }): {
    sessionId: string; tipUuid: string; rootLogicalParentUuid?: string | null
  } | undefined {
    const s = dagState.latestMetadata.sessionState
    if (s?.forkSourceSessionId) {
      return {
        sessionId: s.forkSourceSessionId as string,
        tipUuid: s.forkSourceTipUuid as string ?? '',
        rootLogicalParentUuid: s.rootLogicalParentUuid as string | undefined,
      }
    }
    return undefined
  }

  it('/fork followed by reAppendSessionMetadata preserves fork fields without resume', async () => {
    const sourceId = uid()
    const turnId = generateTurnId()

    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'user', message: makeUserMsg('Source message'),
    })
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'assistant', message: makeAssistantMsg('Source reply'),
    })

    const forkResult = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkResult, 'forkSession must succeed')

    // Simulate the /fork handler's dagState initialization (with the fix)
    const dagState = buildForkDagState(forkResult)

    // Call reAppendSessionMetadata with the fork info (simulating any checkpoint)
    await reAppendSessionMetadata(TEST_CWD, forkResult.sessionId, {
      latestTip: forkResult.forkSourceTipUuid,
      lastActiveTurn: generateTurnId(),
      forkSourceInfo: getForkSourceInfo(dagState as any),
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    // Read the file — last session_state must have fork fields
    const filePath = sessionFilePath(TEST_CWD, forkResult.sessionId)
    const content = await readFile(filePath, 'utf8')
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l))
    const lastSS = entries.filter((e: any) =>
      e.entryKind === 'meta' && e.metaType === 'session_state'
    ).at(-1)

    assert.ok(lastSS, 'last session_state must exist')
    assert.equal(lastSS.payload.forkSourceSessionId, sourceId,
      'forkSourceSessionId must be in last session_state payload')
    assert.equal(lastSS.payload.forkSourceTipUuid, forkResult.forkSourceTipUuid,
      'forkSourceTipUuid must be in last session_state payload')
    assert.equal(lastSS.payload.rootLogicalParentUuid, forkResult.rootLogicalParentUuid,
      'rootLogicalParentUuid must be in last session_state payload')
  })

  it('/fork then rename preserves fork fields in last session_state', async () => {
    const sourceId = uid()
    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId: generateTurnId(),
      role: 'user', message: makeUserMsg('Source'),
    })

    const forkResult = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkResult)

    const dagState = buildForkDagState(forkResult)

    // Rename
    await renameSession(TEST_CWD, forkResult.sessionId, 'Fork Renamed')

    // Re-append with fork info
    await reAppendSessionMetadata(TEST_CWD, forkResult.sessionId, {
      latestTip: forkResult.forkSourceTipUuid,
      lastActiveTurn: generateTurnId(),
      forkSourceInfo: getForkSourceInfo(dagState as any),
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    const filePath = sessionFilePath(TEST_CWD, forkResult.sessionId)
    const content = await readFile(filePath, 'utf8')
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l))
    const lastSS = entries.filter((e: any) =>
      e.entryKind === 'meta' && e.metaType === 'session_state'
    ).at(-1)

    assert.ok(lastSS)
    assert.equal(lastSS.payload.forkSourceSessionId, sourceId,
      'fork fields must survive rename')
    assert.equal(lastSS.payload.forkSourceTipUuid, forkResult.forkSourceTipUuid)
  })

  it('/fork then compact preserves fork fields in last session_state', async () => {
    const sourceId = uid()
    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId: generateTurnId(),
      role: 'user', message: makeUserMsg('Source for compact test'),
    })

    const forkResult = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkResult)

    const dagState = buildForkDagState(forkResult)

    // Write a message to fork
    const msgUuid = await appendMessageEntry(TEST_CWD, forkResult.sessionId, {
      parentUuid: forkResult.forkSourceTipUuid,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Fork message to compact'),
    })

    // Compact
    const mockResult: AutoCompactPipelineResult = {
      messages: [
        { role: 'context_summary', content: 'Compact fork', compressedCount: 1, timestamp: Date.now() } as ChatMessage,
        { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
        makeUserMsg('Tail after compact'),
      ],
      summary: { role: 'context_summary', content: 'Compact fork', compressedCount: 1, timestamp: Date.now() } as ChatMessage,
      stateReinjection: { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
      tokensBefore: 500, tokensAfter: 100,
      removedCount: 1, trigger: 'manual',
      dehydrationStats: { mediaPlaceholdersCreated: 0, toolResultsCleared: 0, toolResultsKept: 0, totalMessagesProcessed: 0 },
      ptlRecoveryAttempts: 0,
      circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      breakerJustOpened: false,
    }

    const { firstNewUuid } = await appendCompactionEntries(
      TEST_CWD, forkResult.sessionId, mockResult, msgUuid, generateTurnId(),
    )

    await reAppendSessionMetadata(TEST_CWD, forkResult.sessionId, {
      latestTip: firstNewUuid,
      lastActiveTurn: generateTurnId(),
      forkSourceInfo: getForkSourceInfo(dagState as any),
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    const filePath = sessionFilePath(TEST_CWD, forkResult.sessionId)
    const content = await readFile(filePath, 'utf8')
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l))
    const lastSS = entries.filter((e: any) =>
      e.entryKind === 'meta' && e.metaType === 'session_state'
    ).at(-1)

    assert.ok(lastSS)
    assert.equal(lastSS.payload.forkSourceSessionId, sourceId,
      'fork fields must survive compact')
    assert.ok(lastSS.payload.latestTip, 'latestTip must be present after compact')
  })
})

// ─────────────────────────────────────────────────────────────
// Test 23: DAG resumeStats diagnostics
// ─────────────────────────────────────────────────────────────

describe('DAG resumeStats diagnostics', () => {
  it('resumeStats.foundBoundary=true usedFallback=false when compact boundary in tail window', async () => {
    const sessionId = uid()

    // Write 100 messages then compact (boundary will be in tail window)
    let tip: string | null = null
    for (let i = 0; i < 100; i++) {
      tip = await appendMessageEntry(TEST_CWD, sessionId, {
        parentUuid: tip,
        turnId: generateTurnId(),
        role: i % 2 === 0 ? 'user' : 'assistant',
        message: i % 2 === 0
          ? makeUserMsg(`Msg ${i}`)
          : makeAssistantMsg(`Reply ${i}`),
      })
    }

    const mockResult: AutoCompactPipelineResult = {
      messages: [
        { role: 'context_summary', content: 'Summary', compressedCount: 100, timestamp: Date.now() } as ChatMessage,
        { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
        makeUserMsg('Tail'),
      ],
      summary: { role: 'context_summary', content: 'Summary', compressedCount: 100, timestamp: Date.now() } as ChatMessage,
      stateReinjection: { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
      tokensBefore: 10000, tokensAfter: 500,
      removedCount: 100, trigger: 'manual',
      dehydrationStats: { mediaPlaceholdersCreated: 0, toolResultsCleared: 0, toolResultsKept: 0, totalMessagesProcessed: 0 },
      ptlRecoveryAttempts: 0,
      circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      breakerJustOpened: false,
    }

    await appendCompactionEntries(TEST_CWD, sessionId, mockResult, tip, generateTurnId())

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    assert.equal(result.resumeStats!.foundBoundary, true,
      'foundBoundary must be true when compact boundary exists in tail')
    assert.equal(result.resumeStats!.usedFallback, false,
      'usedFallback must be false when boundary found in tail window')
  })

  it('resumeStats.foundBoundary=false usedFallback=true when no compact boundary exists', async () => {
    const sessionId = uid()

    let tip: string | null = null
    for (let i = 0; i < 10; i++) {
      tip = await appendMessageEntry(TEST_CWD, sessionId, {
        parentUuid: tip,
        turnId: generateTurnId(),
        role: 'user',
        message: makeUserMsg(`Msg ${i}`),
      })
    }

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    assert.equal(result.resumeStats!.foundBoundary, false,
      'foundBoundary must be false when no boundary')
    assert.equal(result.resumeStats!.usedFallback, true,
      'usedFallback must be true when no boundary (full-file recovery)')
    // All messages should be recovered
    assert.equal(result.messages.length, 10, 'all 10 messages should be recovered')
  })

  it('usedFallback=true even when small file fits entirely in tail window with no boundary', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    // Write only 3 small messages — entire file will fit in the 64KB tail window
    const now = new Date().toISOString()
    const entries = [
      serializeEntry({
        entryKind: 'message', uuid: 's1', sessionId, cwd: TEST_CWD,
        timestamp: now, parentUuid: null, logicalParentUuid: null,
        turnId: generateTurnId(), role: 'user',
        message: makeUserMsg('Small file msg 1'),
      } as MessageEntry),
      serializeEntry({
        entryKind: 'message', uuid: 's2', sessionId, cwd: TEST_CWD,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        parentUuid: 's1', logicalParentUuid: null,
        turnId: generateTurnId(), role: 'assistant',
        message: makeAssistantMsg('Small file msg 2'),
      } as MessageEntry),
    ]

    await writeFile(filePath, entries.join('\n') + '\n', 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')

    // Even though the file is small and fits in the tail window,
    // without a compact boundary we must signal usedFallback=true
    assert.equal(result.resumeStats!.foundBoundary, false)
    assert.equal(result.resumeStats!.usedFallback, true,
      'usedFallback must be true even for small boundary-less files')
    assert.equal(result.messages.length, 2, 'should recover both messages')
  })

  it('boundary-only file: resumeStats.foundBoundary=true usedFallback=false', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const boundaryEntry = serializeEntry({
      entryKind: 'message', uuid: 'bo1',
      sessionId, cwd: TEST_CWD,
      timestamp: new Date().toISOString(),
      parentUuid: null, logicalParentUuid: 'ancestor',
      turnId: generateTurnId(), role: 'user',
      message: { role: 'context_summary', content: 'Only boundary', compressedCount: 50, timestamp: Date.now() } as ChatMessage,
      isCompactBoundary: true,
    } as MessageEntry)

    await writeFile(filePath, boundaryEntry + '\n', 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.ok(result.ok || (result.ok === false && result.reason === 'empty'),
      'must not crash on boundary-only file')

    if (result.ok) {
      assert.equal(result.resumeStats!.foundBoundary, true,
        'foundBoundary must be true for boundary-only file')
      assert.equal(result.resumeStats!.usedFallback, false,
        'usedFallback must be false for boundary-only file')
    }
  })
})

// ─────────────────────────────────────────────────────────────
// Test 24: DAG listSessions fork consistency
// ─────────────────────────────────────────────────────────────

describe('DAG listSessions fork consistency', () => {
  it('listSessions returns fork fields matching loadSession latestMetadata', async () => {
    const sourceId = uid()
    const turnId = generateTurnId()

    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'user', message: makeUserMsg('Source for list test'),
    })

    const forkResult = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkResult)

    // Add a message to fork so it has local content
    await appendMessageEntry(TEST_CWD, forkResult.sessionId, {
      parentUuid: forkResult.forkSourceTipUuid,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Fork local message'),
    })

    // Verify listSessions returns fork fields
    const sessions = await listSessions(TEST_CWD)
    const listed = sessions.find(s => s.id === forkResult.sessionId)
    assert.ok(listed, 'fork session must appear in listSessions')
    assert.equal(listed!.forkSourceSessionId, sourceId,
      'listSessions must return forkSourceSessionId')
    assert.equal(listed!.forkSourceTipUuid, forkResult.forkSourceTipUuid,
      'listSessions must return forkSourceTipUuid')
    assert.equal(listed!.rootLogicalParentUuid, forkResult.rootLogicalParentUuid,
      'listSessions must return rootLogicalParentUuid')

    // Verify loadSession returns same fork fields
    const loaded = await loadSession(TEST_CWD, forkResult.sessionId)
    assert.equal(loaded.ok, true)
    if (!loaded.ok) throw new Error('unreachable')

    const ss = loaded.latestMetadata.sessionState as Record<string, unknown> | undefined
    assert.ok(ss, 'sessionState must exist in loadSession result')
    assert.equal(ss!.forkSourceSessionId, listed!.forkSourceSessionId,
      'loadSession and listSessions must agree on forkSourceSessionId')
    assert.equal(ss!.forkSourceTipUuid, listed!.forkSourceTipUuid,
      'loadSession and listSessions must agree on forkSourceTipUuid')
  })

  it('non-fork session has undefined fork fields in listSessions', async () => {
    const sessionId = uid()

    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: tip, turnId: generateTurnId(),
      role: 'user', message: makeUserMsg('Regular session'),
    })
    await appendMetadataEntry(TEST_CWD, sessionId, {
      parentUuid: tip, metaType: 'title',
      payload: { title: 'Regular Session' },
    })

    const sessions = await listSessions(TEST_CWD)
    const listed = sessions.find(s => s.id === sessionId)
    assert.ok(listed)
    assert.equal(listed!.forkSourceSessionId, undefined,
      'non-fork session must not have forkSourceSessionId')
    assert.equal(listed!.forkSourceTipUuid, undefined,
      'non-fork session must not have forkSourceTipUuid')
    assert.equal(listed!.rootLogicalParentUuid, undefined,
      'non-fork session must not have rootLogicalParentUuid')
  })

  it('listSessions fork fields survive rename and re-append', async () => {
    const sourceId = uid()

    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId: generateTurnId(),
      role: 'user', message: makeUserMsg('Source'),
    })

    const forkResult = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkResult)

    // Rename + re-append metadata
    await renameSession(TEST_CWD, forkResult.sessionId, 'Renamed Fork')
    await reAppendSessionMetadata(TEST_CWD, forkResult.sessionId, {
      latestTip: forkResult.forkSourceTipUuid,
      lastActiveTurn: generateTurnId(),
      forkSourceInfo: {
        sessionId: sourceId,
        tipUuid: forkResult.forkSourceTipUuid,
        rootLogicalParentUuid: forkResult.rootLogicalParentUuid,
      },
      envState: { cwd: TEST_CWD, model: 'test' },
    })

    // listSessions should still show fork fields
    const sessions = await listSessions(TEST_CWD)
    const listed = sessions.find(s => s.id === forkResult.sessionId)
    assert.ok(listed)
    assert.equal(listed!.forkSourceSessionId, sourceId,
      'fork fields must survive rename in listSessions')
  })
})
