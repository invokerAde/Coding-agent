import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm, readFile, writeFile, utimes } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {
  saveSession,
  loadSession,
  clearSession,
  listSessions,
  renameSession,
  appendCompactionEvents,
  loadTranscript,
  forkSession,
  cleanupExpiredSessions,
  listAllProjects,
  recoverCircuitBreakerState,
  type LoadSessionResult,
  type SessionMeta,
} from '../src/session.js'
import { MINI_CODE_PROJECTS_DIR } from '../src/config.js'
import type { ChatMessage } from '../src/types.js'
import type { AutoCompactPipelineResult } from '../src/compact/auto-compact-pipeline.js'

const testDir = path.join(os.tmpdir(), 'minicode-session-test')

function makeMessages(count: number): ChatMessage[] {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'You are a helpful assistant.' },
  ]
  for (let i = 0; i < count; i++) {
    messages.push({ role: 'user', content: `User message ${i}` })
    messages.push({ role: 'assistant', content: `Assistant response ${i}` })
  }
  return messages
}

function projectDirName(cwd: string): string {
  return cwd.replace(/[/\\:]+/g, '-').replace(/^-+/, '')
}

function makePipelineResult(overrides: Partial<AutoCompactPipelineResult> = {}): AutoCompactPipelineResult {
  return {
    messages: [
      { role: 'context_summary', content: 'Test summary', compressedCount: 5, timestamp: Date.now() },
      { role: 'state_reinjection', content: '[State Reinjection]', currentPlan: 'test plan' },
      { role: 'user', content: 'tail user' },
      { role: 'assistant', content: 'tail assistant' },
    ],
    summary: { role: 'context_summary', content: 'Test summary', compressedCount: 5, timestamp: Date.now() },
    stateReinjection: { role: 'state_reinjection', content: '[State Reinjection]', currentPlan: 'test plan' },
    tokensBefore: 100000,
    tokensAfter: 5000,
    removedCount: 5,
    trigger: 'auto',
    dehydrationStats: { mediaPlaceholdersCreated: 1, toolResultsCleared: 3, toolResultsKept: 2, totalMessagesProcessed: 10 },
    ptlRecoveryAttempts: 0,
    circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
    ...overrides,
  }
}

async function cleanupAll() {
  try { await rm(MINI_CODE_PROJECTS_DIR, { recursive: true, force: true }) } catch {}
}

function assertOk<T extends LoadSessionResult>(result: T): asserts result is Extract<T, { ok: true }> {
  assert.equal(result.ok, true, `Expected ok, got: ${JSON.stringify(result)}`)
}

describe('session persistence', () => {
  beforeEach(async () => {
    await mkdir(testDir, { recursive: true })
  })

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true })
    await cleanupAll()
  })

  // ── Basic save/load ──

  it('round-trips messages and excludes system prompt', async () => {
    const cwd = path.join(testDir, 'project-a')
    const messages = makeMessages(3)

    await saveSession(cwd, 'abc12345', messages)
    const result = await loadSession(cwd, 'abc12345')

    assert.equal(result.ok, true)
    assertOk(result)
    assert.equal(result.messages.length, 6)
    assert.equal(result.messages[0]!.role, 'user')
    assert.equal(result.messages[0]!.content, 'User message 0')
    assert.equal(result.messages[5]!.role, 'assistant')
    assert.equal(result.messages[5]!.content, 'Assistant response 2')
  })

  it('returns not_found for nonexistent session', async () => {
    const cwd = path.join(testDir, 'no-such-project')
    const result = await loadSession(cwd, 'nonexist')
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.reason, 'not_found')
  })

  it('clears an existing session', async () => {
    const cwd = path.join(testDir, 'project-b')
    await saveSession(cwd, 'sess0001', makeMessages(1))
    const r1 = await loadSession(cwd, 'sess0001')
    assert.equal(r1.ok, true)

    await clearSession(cwd, 'sess0001')
    const r2 = await loadSession(cwd, 'sess0001')
    assert.equal(r2.ok, false)
  })

  it('clearSession does not throw for nonexistent session', async () => {
    const cwd = path.join(testDir, 'no-such-project')
    await assert.doesNotReject(() => clearSession(cwd, 'nonexist'))
  })

  it('saveSession skips save when only system prompt exists', async () => {
    const cwd = path.join(testDir, 'empty-project')
    await saveSession(cwd, 'skip0001', [{ role: 'system', content: 'system' }])
    const result = await loadSession(cwd, 'skip0001')
    assert.equal(result.ok, false)
  })

  it('preserves all ChatMessage role types', async () => {
    const cwd = path.join(testDir, 'all-types')
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'assistant_thinking', blocks: [{ type: 'thinking', thinking: 'hidden reasoning', signature: 'sig' }] },
      { role: 'assistant_tool_call', toolUseId: 'c1', toolName: 'read_file', input: { path: '/a.ts' } },
      { role: 'tool_result', toolUseId: 'c1', toolName: 'read_file', content: 'file contents', isError: false },
      { role: 'context_summary', content: 'summary text', compressedCount: 5, timestamp: 12345 },
    ]

    await saveSession(cwd, 'types001', messages)
    const result = await loadSession(cwd, 'types001')
    assertOk(result)
    assert.equal(result.messages.length, 6)
    assert.equal(result.messages[0]!.role, 'user')
    assert.equal(result.messages[1]!.role, 'assistant')
    assert.equal(result.messages[2]!.role, 'assistant_thinking')
    assert.equal(result.messages[3]!.role, 'assistant_tool_call')
    assert.equal(result.messages[4]!.role, 'tool_result')
    assert.equal(result.messages[5]!.role, 'context_summary')
  })

  it('stores events in envelope jsonl format', async () => {
    const cwd = path.join(testDir, 'envelope-check')
    await saveSession(cwd, 'env0001', makeMessages(1))

    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    const filePath = path.join(pdir, 'env0001.jsonl')
    const content = await readFile(filePath, 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)

    assert.equal(lines.length, 2)
    const first = JSON.parse(lines[0]!)
    assert.equal(first.type, 'user')
    assert.equal(first.message.role, 'user')
    assert.ok(first.uuid)
    assert.ok(first.timestamp)
    assert.equal(first.sessionId, 'env0001')
    assert.ok(first.cwd)
  })

  it('uses path-based directory name', async () => {
    const cwd = path.join(testDir, 'my-cool-project')
    await saveSession(cwd, 'path001', makeMessages(1))

    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    const filePath = path.join(pdir, 'path001.jsonl')
    const content = await readFile(filePath, 'utf8')
    assert.ok(content.length > 0)
  })

  it('appends only new messages with alreadySavedCount', async () => {
    const cwd = path.join(testDir, 'append-test')
    const msgs1 = makeMessages(1)
    await saveSession(cwd, 'append001', msgs1, 0)

    const msgs2: ChatMessage[] = [
      ...msgs1,
      { role: 'user', content: 'extra user' },
      { role: 'assistant', content: 'extra assistant' },
    ]
    await saveSession(cwd, 'append001', msgs2, 2)

    const result = await loadSession(cwd, 'append001')
    assertOk(result)
    assert.equal(result.messages.length, 4)
    assert.equal(result.messages[2]!.content, 'extra user')
    assert.equal(result.messages[3]!.content, 'extra assistant')

    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    const content = await readFile(path.join(pdir, 'append001.jsonl'), 'utf8')
    assert.equal(content.trim().split('\n').filter(Boolean).length, 4)
  })

  // ── listSessions ──

  it('listSessions returns multiple sessions for same cwd', async () => {
    const cwd = path.join(testDir, 'multi-project')
    await saveSession(cwd, 'sess0001', makeMessages(2))
    await new Promise(r => setTimeout(r, 5))
    await saveSession(cwd, 'sess0002', makeMessages(3))

    const sessions = await listSessions(cwd)

    assert.equal(sessions.length, 2)
    assert.equal(sessions[0]!.id, 'sess0002')
    assert.equal(sessions[0]!.messageCount, 6)
    assert.equal(sessions[0]!.legacy, false)
    assert.equal(sessions[1]!.id, 'sess0001')
    assert.equal(sessions[1]!.messageCount, 4)
  })

  it('listSessions isolates sessions by cwd', async () => {
    const cwdA = path.join(testDir, 'project-a')
    const cwdB = path.join(testDir, 'project-b')
    await saveSession(cwdA, 'onlyA0001', makeMessages(1))
    await saveSession(cwdB, 'onlyB0001', makeMessages(1))

    const sessionsA = await listSessions(cwdA)
    const sessionsB = await listSessions(cwdB)

    assert.equal(sessionsA.length, 1)
    assert.equal(sessionsA[0]!.id, 'onlyA0001')
    assert.equal(sessionsB.length, 1)
    assert.equal(sessionsB[0]!.id, 'onlyB0001')
  })

  it('listSessions returns empty array when no sessions exist', async () => {
    const cwd = path.join(testDir, 'no-sessions')
    const sessions = await listSessions(cwd)
    assert.equal(sessions.length, 0)
  })

  it('saveSession extracts first user message as title', async () => {
    const cwd = path.join(testDir, 'title-test')
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Fix the login bug in auth.ts' },
      { role: 'assistant', content: 'OK' },
    ]
    await saveSession(cwd, 'title001', messages)
    const sessions = await listSessions(cwd)
    assert.equal(sessions[0]!.title, 'Fix the login bug in auth.ts')
  })

  it('saveSession truncates long title to 60 chars', async () => {
    const cwd = path.join(testDir, 'long-title')
    const longMsg = 'A'.repeat(120)
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: longMsg },
    ]
    await saveSession(cwd, 'longtit01', messages)
    const sessions = await listSessions(cwd)
    assert.equal(sessions[0]!.title!.length, 63) // 60 + '...'
  })

  it('renameSession updates title', async () => {
    const cwd = path.join(testDir, 'rename-test')
    await saveSession(cwd, 'rename001', makeMessages(1))
    const ok = await renameSession(cwd, 'rename001', 'My Custom Name')
    assert.equal(ok, true)
    const sessions = await listSessions(cwd)
    assert.equal(sessions[0]!.title, 'My Custom Name')
  })

  it('renameSession returns false for nonexistent session', async () => {
    const cwd = path.join(testDir, 'no-rename')
    const result = await renameSession(cwd, 'nonexist', 'Name')
    assert.equal(result, false)
  })

  // ── appendCompactionEvents (new event model) ──

  it('appendCompactionEvents writes context_compacted + state_reinjected + summary + tail', async () => {
    const cwd = path.join(testDir, 'compact-test')
    await saveSession(cwd, 'cmp001', makeMessages(2), 0)

    const pipelineResult = makePipelineResult()
    await appendCompactionEvents(cwd, 'cmp001', pipelineResult)

    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    const content = await readFile(path.join(pdir, 'cmp001.jsonl'), 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)

    // 4 original + context_compacted + state_reinjected + summary + 2 tail + 4 dehydration = 12
    assert.ok(lines.length >= 8, `Expected at least 8 events, got ${lines.length}`)

    const events = lines.map(l => JSON.parse(l!))

    // Find the context_compacted event
    const compactedEvent = events.find((e: any) => e.type === 'context_compacted')
    assert.ok(compactedEvent, 'Should have context_compacted event')
    assert.equal(compactedEvent.compactMetadata.trigger, 'auto')
    assert.equal(compactedEvent.compactMetadata.preTokens, 100000)
    assert.equal(compactedEvent.compactMetadata.postTokens, 5000)

    // Find the state_reinjected event
    const reinjectedEvent = events.find((e: any) => e.type === 'state_reinjected')
    assert.ok(reinjectedEvent, 'Should have state_reinjected event')

    // Should NOT have compact_boundary (legacy event)
    const legacyBoundary = events.find((e: any) => e.type === 'compact_boundary')
    assert.equal(legacyBoundary, undefined, 'Should NOT have legacy compact_boundary')
  })

  it('loadSession reconstructs from compacted session', async () => {
    const cwd = path.join(testDir, 'compact-load')

    await saveSession(cwd, 'cmp002', makeMessages(2), 0)

    const pipelineResult = makePipelineResult({
      messages: [
        { role: 'context_summary', content: 'Summary of 4 messages', compressedCount: 4, timestamp: Date.now() },
        { role: 'state_reinjection', content: '[State Reinjection]', currentPlan: 'test' },
        { role: 'user', content: 'after compact user' },
        { role: 'assistant', content: 'after compact assistant' },
      ],
      summary: { role: 'context_summary', content: 'Summary of 4 messages', compressedCount: 4, timestamp: Date.now() },
    })
    await appendCompactionEvents(cwd, 'cmp002', pipelineResult)

    const result = await loadSession(cwd, 'cmp002')
    assertOk(result)
    // Should include: state_reinjection + summary + tail user + tail assistant = 4
    assert.ok(result.messages.length >= 2, `Expected at least 2 messages, got ${result.messages.length}`)
    // Last messages should be the tail
    const lastMsg = result.messages[result.messages.length - 1]
    assert.ok(lastMsg!.role === 'assistant' || lastMsg!.role === 'user')
  })

  // ── Legacy session detection ──

  it('loadSession returns legacy_unavailable for old compact_boundary sessions', async () => {
    const cwd = path.join(testDir, 'legacy-test')

    // Write a legacy-format session manually
    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    await mkdir(pdir, { recursive: true })
    const filePath = path.join(pdir, 'legacy001.jsonl')
    await writeFile(filePath, [
      JSON.stringify({ type: 'user', uuid: 'a', message: { role: 'user', content: 'hello' }, timestamp: new Date().toISOString(), sessionId: 'legacy001', cwd, parentUuid: null }),
      JSON.stringify({ type: 'compact_boundary', uuid: 'b', timestamp: new Date().toISOString(), sessionId: 'legacy001', cwd, parentUuid: null, compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 500 } }),
      JSON.stringify({ type: 'user', uuid: 'c', message: { role: 'user', content: 'fake summary' }, timestamp: new Date().toISOString(), sessionId: 'legacy001', cwd, parentUuid: 'b' }),
    ].join('\n') + '\n', 'utf8')

    const result = await loadSession(cwd, 'legacy001')
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.reason, 'legacy_unavailable')
  })

  it('listSessions marks legacy sessions', async () => {
    const cwd = path.join(testDir, 'legacy-list')

    // New session
    await saveSession(cwd, 'new001', makeMessages(1))

    // Legacy session with compact_boundary
    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    await mkdir(pdir, { recursive: true })
    await writeFile(path.join(pdir, 'old001.jsonl'), [
      JSON.stringify({ type: 'user', uuid: 'a', message: { role: 'user', content: 'hello' }, timestamp: new Date().toISOString(), sessionId: 'old001', cwd, parentUuid: null }),
      JSON.stringify({ type: 'compact_boundary', uuid: 'b', timestamp: new Date().toISOString(), sessionId: 'old001', cwd, parentUuid: null, compactMetadata: { trigger: 'auto', preTokens: 100, postTokens: 50 } }),
    ].join('\n') + '\n', 'utf8')

    const sessions = await listSessions(cwd)
    assert.equal(sessions.length, 2)

    const newSession = sessions.find(s => s.id === 'new001')
    assert.equal(newSession!.legacy, false)

    const oldSession = sessions.find(s => s.id === 'old001')
    assert.equal(oldSession!.legacy, true)
  })

  // ── loadTranscript ──

  it('loadTranscript rebuilds from session envelopes', async () => {
    const cwd = path.join(testDir, 'tx-rebuild')
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
      { role: 'assistant_tool_call', toolUseId: 't1', toolName: 'read_file', input: { path: '/a.ts' } },
      { role: 'tool_result', toolUseId: 't1', toolName: 'read_file', content: 'file', isError: false },
    ]
    await saveSession(cwd, 'tx001', messages)

    const transcript = await loadTranscript(cwd, 'tx001')
    assert.notEqual(transcript, null)
    assert.equal(transcript!.length, 3) // user + assistant + tool_call
    assert.equal(transcript![0]!.kind, 'user')
    assert.equal(transcript![1]!.kind, 'assistant')
    assert.equal(transcript![2]!.kind, 'tool')
  })

  it('loadTranscript returns null for nonexistent session', async () => {
    const cwd = path.join(testDir, 'no-tx')
    const loaded = await loadTranscript(cwd, 'nonexist')
    assert.equal(loaded, null)
  })

  it('loadTranscript renders legacy events as legacy kind', async () => {
    const cwd = path.join(testDir, 'tx-legacy')
    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    await mkdir(pdir, { recursive: true })
    await writeFile(path.join(pdir, 'legtx01.jsonl'), [
      JSON.stringify({ type: 'user', uuid: 'a', message: { role: 'user', content: 'hello' }, timestamp: new Date().toISOString(), sessionId: 'legtx01', cwd, parentUuid: null }),
      JSON.stringify({ type: 'compact_boundary', uuid: 'b', timestamp: new Date().toISOString(), sessionId: 'legtx01', cwd, parentUuid: null }),
    ].join('\n') + '\n', 'utf8')

    const transcript = await loadTranscript(cwd, 'legtx01')
    assert.notEqual(transcript, null)
    // Should have user entry and a legacy entry
    const legacyEntry = transcript!.find(e => e.kind === 'legacy')
    assert.ok(legacyEntry, 'Should have legacy transcript entry')
  })

  // ── parentUuid chain ──

  it('saveSession writes parentUuid chain linking consecutive events', async () => {
    const cwd = path.join(testDir, 'parent-chain')
    await saveSession(cwd, 'chain001', makeMessages(2), 0)

    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    const content = await readFile(path.join(pdir, 'chain001.jsonl'), 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)

    assert.equal(lines.length, 4)
    const events = lines.map(l => JSON.parse(l!))

    assert.equal(events[0].parentUuid, null)
    assert.ok(events[0].uuid)

    for (let i = 1; i < events.length; i++) {
      assert.equal(events[i].parentUuid, events[i - 1].uuid,
        `Event ${i} parentUuid should point to event ${i - 1} uuid`)
    }
  })

  it('diff-append continues parentUuid chain from last event in file', async () => {
    const cwd = path.join(testDir, 'parent-append')
    const msgs1 = makeMessages(1)
    await saveSession(cwd, 'append001', msgs1, 0)

    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    let content = await readFile(path.join(pdir, 'append001.jsonl'), 'utf8')
    let lines = content.trim().split('\n').filter(Boolean)
    const lastUuidOfFirstBatch = JSON.parse(lines[lines.length - 1]!).uuid

    const msgs2: ChatMessage[] = [
      ...msgs1,
      { role: 'user', content: 'extra user' },
      { role: 'assistant', content: 'extra assistant' },
    ]
    await saveSession(cwd, 'append001', msgs2, 2)

    content = await readFile(path.join(pdir, 'append001.jsonl'), 'utf8')
    lines = content.trim().split('\n').filter(Boolean)
    assert.equal(lines.length, 4)

    const events = lines.map(l => JSON.parse(l!))
    assert.equal(events[2].parentUuid, lastUuidOfFirstBatch)
    assert.equal(events[3].parentUuid, events[2].uuid)
  })

  it('appendCompactionEvents chains context_compacted events correctly', async () => {
    const cwd = path.join(testDir, 'parent-compact')
    await saveSession(cwd, 'cmpch001', makeMessages(1), 0)

    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    let content = await readFile(path.join(pdir, 'cmpch001.jsonl'), 'utf8')
    let lines = content.trim().split('\n').filter(Boolean)
    const lastEventUuid = JSON.parse(lines[lines.length - 1]!).uuid

    await appendCompactionEvents(cwd, 'cmpch001', makePipelineResult())

    content = await readFile(path.join(pdir, 'cmpch001.jsonl'), 'utf8')
    lines = content.trim().split('\n').filter(Boolean)

    const events = lines.map(l => JSON.parse(l!))
    const compactedEvent = events.find((e: any) => e.type === 'context_compacted')
    assert.ok(compactedEvent)
    // context_compacted should chain from the last event before compaction
    assert.equal(compactedEvent.parentUuid, lastEventUuid)
  })

  // ── forkSession ──

  it('forkSession creates new session with copy of messages', async () => {
    const cwd = path.join(testDir, 'fork-basic')
    const msgs = makeMessages(2)
    await saveSession(cwd, 'orig001', msgs)

    const forkId = await forkSession(cwd, 'orig001')

    assert.notEqual(forkId, 'orig001')
    assert.ok(forkId!.length > 0)

    const forked = await loadSession(cwd, forkId!)
    const original = await loadSession(cwd, 'orig001')
    assertOk(forked)
    assertOk(original)
    assert.equal(forked.messages.length, original.messages.length)
  })

  it('forkSession creates independent session', async () => {
    const cwd = path.join(testDir, 'fork-indep')
    await saveSession(cwd, 'orig002', makeMessages(1))

    const forkId = await forkSession(cwd, 'orig002')

    const forkMsgs: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'fork only message' },
    ]
    await saveSession(cwd, forkId!, forkMsgs, 0)

    const original = await loadSession(cwd, 'orig002')
    assertOk(original)
    assert.equal(original.messages.length, 2)

    const forked = await loadSession(cwd, forkId!)
    assertOk(forked)
    assert.equal(forked.messages.length, 3)
    assert.equal(forked.messages[2]!.content, 'fork only message')
  })

  it('forkSession returns null for nonexistent session', async () => {
    const cwd = path.join(testDir, 'fork-noexist')
    const result = await forkSession(cwd, 'nonexist')
    assert.equal(result, null)
  })

  // ── cleanupExpiredSessions ──

  it('cleanupExpiredSessions removes old sessions, keeps recent ones', async () => {
    const cwd = path.join(testDir, 'expiry-test')
    await saveSession(cwd, 'recent001', makeMessages(1))
    await saveSession(cwd, 'recent002', makeMessages(1))

    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    const oldPath = path.join(pdir, 'old001.jsonl')
    await saveSession(cwd, 'old001', makeMessages(1))
    const oldTime = Date.now() - 31 * 24 * 60 * 60 * 1000
    await utimes(oldPath, new Date(oldTime), new Date(oldTime))

    const removed = await cleanupExpiredSessions(cwd, 30 * 24 * 60 * 60 * 1000)

    assert.equal(removed, 1)
    const rOld = await loadSession(cwd, 'old001')
    const rRecent = await loadSession(cwd, 'recent001')
    assert.equal(rOld.ok, false)
    assert.equal(rRecent.ok, true)
  })

  // ── listAllProjects ──

  it('listAllProjects returns all projects with sessions', async () => {
    const cwdA = path.join(testDir, 'proj-a')
    const cwdB = path.join(testDir, 'proj-b')
    await saveSession(cwdA, 'sessA001', makeMessages(1))
    await saveSession(cwdB, 'sessB001', makeMessages(1))

    const projects = await listAllProjects()
    assert.ok(projects.length >= 2)
    const dirs = projects.map(p => p.dir)
    assert.ok(dirs.some(d => d.includes('proj-a')))
    assert.ok(dirs.some(d => d.includes('proj-b')))
    const projA = projects.find(p => p.dir.includes('proj-a'))
    assert.equal(projA!.sessionCount, 1)
  })

  it('context_summary messages use context_summary_message event type', async () => {
    const cwd = path.join(testDir, 'cs-type')
    const sid = 'test-cs-type'
    const summaryMsg: ChatMessage = {
      role: 'context_summary' as const,
      content: 'test summary content',
      compressedCount: 5,
      timestamp: Date.now(),
    }
    await saveSession(cwd, sid, [{ role: 'system' as const, content: '' }, summaryMsg])
    const pdir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd))
    const filePath = path.join(pdir, sid + '.jsonl')
    const content = await readFile(filePath, 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)
    const lastEvent = JSON.parse(lines[lines.length - 1]!)
    assert.strictEqual(lastEvent.type, 'context_summary_message')
  })

  it('appendCompactBoundary is not exported', async () => {
    const sessionMod = await import('../src/session.js')
    assert.strictEqual(typeof (sessionMod as any).appendCompactBoundary, 'undefined')
  })
})

describe('breaker recovery', () => {
  it('breaker_reset event clears opened state', () => {
    const events = [
      { type: 'user', uuid: '1', timestamp: '2026-01-01T00:00:00Z', sessionId: 's1', cwd: '/t', parentUuid: null },
      { type: 'compact_circuit_breaker_opened', uuid: '2', timestamp: '2026-01-01T00:01:00Z', sessionId: 's1', cwd: '/t', parentUuid: '1' },
      { type: 'compact_circuit_breaker_reset', uuid: '3', timestamp: '2026-01-01T00:02:00Z', sessionId: 's1', cwd: '/t', parentUuid: '2' },
    ]
    const state = recoverCircuitBreakerState(events as any)
    assert.strictEqual(state, undefined, 'breaker_reset after opened should return undefined (breaker closed)')
  })

  it('breaker opened without reset returns opened state', () => {
    const events = [
      { type: 'user', uuid: '1', timestamp: '2026-01-01T00:00:00Z', sessionId: 's1', cwd: '/t', parentUuid: null },
      { type: 'compact_circuit_breaker_opened', uuid: '2', timestamp: '2026-01-01T00:01:00Z', sessionId: 's1', cwd: '/t', parentUuid: '1' },
    ]
    const state = recoverCircuitBreakerState(events as any)
    assert.ok(state?.opened, 'should be opened when last event is opened')
  })

  it('opened → reset → opened again returns opened', () => {
    const events = [
      { type: 'compact_circuit_breaker_opened', uuid: '1', timestamp: '2026-01-01T00:00:00Z', sessionId: 's1', cwd: '/t', parentUuid: null },
      { type: 'compact_circuit_breaker_reset', uuid: '2', timestamp: '2026-01-01T00:01:00Z', sessionId: 's1', cwd: '/t', parentUuid: '1' },
      { type: 'compact_circuit_breaker_opened', uuid: '3', timestamp: '2026-01-01T00:02:00Z', sessionId: 's1', cwd: '/t', parentUuid: '2' },
    ]
    const state = recoverCircuitBreakerState(events as any)
    assert.ok(state?.opened, 'should be opened when last boundary is opened (after intervening reset)')
  })
})
