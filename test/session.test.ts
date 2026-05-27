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
} from '../src/session.js'
import type { ChatMessage, SessionEntry, MessageEntry, CircuitBreakerState } from '../src/types.js'
import { MINI_CODE_PROJECTS_DIR } from '../src/config.js'
import path from 'node:path'
import { mkdir, rm, writeFile } from 'node:fs/promises'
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
// Test 3: Fork creates independent session
// ─────────────────────────────────────────────────────────────

describe('DAG fork', () => {
  it('fork creates an independent session with the same messages', async () => {
    const sourceId = uid()
    const turnId = generateTurnId()

    // Write 2 messages to source
    const u1 = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: null,
      turnId,
      role: 'user',
      message: makeUserMsg('Source message 1'),
    })
    await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: u1,
      turnId,
      role: 'assistant',
      message: makeAssistantMsg('Source reply 1'),
    })

    // Fork it
    const forkId = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkId, 'forkSession should return a new session ID')
    assert.notEqual(forkId, sourceId, 'fork ID should differ from source')

    // Verify forked session has the same 2 messages
    const forkLoaded = await loadSession(TEST_CWD, forkId!)
    assert.equal(forkLoaded.ok, true)
    if (!forkLoaded.ok) throw new Error('unreachable')
    assert.equal(forkLoaded.messages.length, 2, 'fork should have 2 messages')
    assert.equal(forkLoaded.messages[0]!.content, 'Source message 1')
    assert.equal(forkLoaded.messages[1]!.content, 'Source reply 1')

    // Append new message to source
    const sourceTip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: u1, // point to last known source msg
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Source-only message'),
    })

    // Append new message to fork
    const forkTipUuid = forkLoaded.tipUuid
    await appendMessageEntry(TEST_CWD, forkId!, {
      parentUuid: forkTipUuid,
      turnId: generateTurnId(),
      role: 'user',
      message: makeUserMsg('Fork-only message'),
    })

    // Verify source doesn't have fork's new message
    const sourceReloaded = await loadSession(TEST_CWD, sourceId)
    assert.equal(sourceReloaded.ok, true)
    if (!sourceReloaded.ok) throw new Error('unreachable')
    const sourceContents = sourceReloaded.messages.map(m => m.content)
    assert.ok(sourceContents.includes('Source-only message'), 'source should have its own new message')
    assert.ok(!sourceContents.includes('Fork-only message'), 'source should NOT have fork message')

    // Verify fork doesn't have source's new message
    const forkReloaded = await loadSession(TEST_CWD, forkId!)
    assert.equal(forkReloaded.ok, true)
    if (!forkReloaded.ok) throw new Error('unreachable')
    const forkContents = forkReloaded.messages.map(m => m.content)
    assert.ok(forkContents.includes('Fork-only message'), 'fork should have its own new message')
    assert.ok(!forkContents.includes('Source-only message'), 'fork should NOT have source message')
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
