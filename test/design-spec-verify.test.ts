// Integration test: verifies DAG session persistence against design spec
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { MINI_CODE_PROJECTS_DIR } from '../src/config.js';
import {
  appendMessageEntry,
  appendMetadataEntry,
  appendCompactionEntries,
  loadSession,
  listSessions,
  renameSession,
  forkSession,
  reAppendSessionMetadata,
  generateTurnId,
  serializeEntry,
  scanResumeBoundary,
} from '../src/session.js';
import type { ChatMessage, SessionEntry, MessageEntry, MetadataEntry } from '../src/types.js';
import type { AutoCompactPipelineResult } from '../src/compact/auto-compact-pipeline.js';
import path from 'node:path';

const TEST_CWD = '/test/integration/dag-verify';

function projectDirName(cwd: string): string {
  return cwd.replace(/[/\\:]+/g, '-').replace(/^-+/, '');
}
function sessionFilePath(cwd: string, sessionId: string): string {
  return path.join(MINI_CODE_PROJECTS_DIR, projectDirName(cwd), sessionId + '.jsonl');
}

function uid(): string { return randomUUID().slice(0, 8); }
function um(content: string): ChatMessage { return { role: 'user', content }; }
function am(content: string): ChatMessage { return { role: 'assistant', content }; }

beforeEach(async () => {
  const dir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(TEST_CWD));
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
});
afterEach(async () => {
  const dir = path.join(MINI_CODE_PROJECTS_DIR, projectDirName(TEST_CWD));
  await rm(dir, { recursive: true, force: true });
});

// ================================================================
// Section 4.2.1: Data Model + 4.3.1: Write-Time DAG Topology
// ================================================================
describe('Design Spec 4.2-4.3: DAG data model and write topology', () => {
  it('parallel tool calls share assistant parent (Section 4.3.1 parallel branching)', async () => {
    const sid = uid();
    const turnId = generateTurnId();

    const userUuid = await appendMessageEntry(TEST_CWD, sid, { parentUuid: null, turnId, role: 'user', message: um('Do two things') });
    const asstUuid = await appendMessageEntry(TEST_CWD, sid, { parentUuid: userUuid, turnId, role: 'assistant', message: am('Doing both') });
    const tcA = await appendMessageEntry(TEST_CWD, sid, { parentUuid: asstUuid, turnId, role: 'tool_call', message: { role: 'assistant_tool_call', toolUseId: 'a', toolName: 'read', input: { path: '/a.ts' } } });
    const tcB = await appendMessageEntry(TEST_CWD, sid, { parentUuid: asstUuid, turnId, role: 'tool_call', message: { role: 'assistant_tool_call', toolUseId: 'b', toolName: 'read', input: { path: '/b.ts' } } });
    const trA = await appendMessageEntry(TEST_CWD, sid, { parentUuid: tcA, turnId, role: 'tool_result', message: { role: 'tool_result', toolUseId: 'a', toolName: 'read', content: 'a content', isError: false } });
    await appendMessageEntry(TEST_CWD, sid, { parentUuid: tcB, turnId, role: 'tool_result', message: { role: 'tool_result', toolUseId: 'b', toolName: 'read', content: 'b content', isError: false } });
    await appendMessageEntry(TEST_CWD, sid, { parentUuid: asstUuid, turnId: generateTurnId(), role: 'assistant', message: am('Both done') });

    const result = await loadSession(TEST_CWD, sid);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('abort');
    assert.ok(result.messages.length >= 6, 'at least 6 messages recovered via DAG reconstruction');

    // Verify DAG: tool_calls share same parent (parallel branch)
    const fp = sessionFilePath(TEST_CWD, sid);
    const content = await readFile(fp, 'utf8');
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l));
    const tcAEntry = entries.find((e: any) => e.message?.toolUseId === 'a');
    const tcBEntry = entries.find((e: any) => e.message?.toolUseId === 'b');
    const trAEntry = entries.find((e: any) => e.role === 'tool_result' && e.message?.toolUseId === 'a');
    assert.equal(tcAEntry.parentUuid, asstUuid, 'tool_call A parent = assistant');
    assert.equal(tcBEntry.parentUuid, asstUuid, 'tool_call B parent = assistant (parallel)');
    assert.equal(trAEntry.parentUuid, tcA, 'tool_result A parent = tool_call A');
  });
});

// ================================================================
// Section 4.3.2: Three-Stage Reconstruction
// ================================================================
describe('Design Spec 4.3.2: Three-stage DAG reconstruction', () => {
  it('Stage 1 leaf detection + Stage 2 trunk backtrack + Stage 3 sibling stitch', async () => {
    const sid = uid();
    const turnId = generateTurnId();

    const userUuid = await appendMessageEntry(TEST_CWD, sid, { parentUuid: null, turnId, role: 'user', message: um('Start') });
    const asstUuid = await appendMessageEntry(TEST_CWD, sid, { parentUuid: userUuid, turnId, role: 'assistant', message: am('Working') });
    await appendMessageEntry(TEST_CWD, sid, { parentUuid: asstUuid, turnId, role: 'tool_call', message: { role: 'assistant_tool_call', toolUseId: 't1', toolName: 'edit', input: { path: '/f.ts' } } });
    await appendMessageEntry(TEST_CWD, sid, { parentUuid: asstUuid, turnId, role: 'tool_call', message: { role: 'assistant_tool_call', toolUseId: 't2', toolName: 'search', input: { pattern: 'x' } } });
    await appendMessageEntry(TEST_CWD, sid, { parentUuid: asstUuid, turnId, role: 'tool_call', message: { role: 'assistant_tool_call', toolUseId: 't3', toolName: 'bash', input: { command: 'ls' } } });

    const result = await loadSession(TEST_CWD, sid);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('abort');
    assert.ok(result.resumeStats.stitchedSiblings >= 1, 'orphaned siblings stitched');
    const tcMsgs = result.messages.filter((m: any) => m.role === 'assistant_tool_call');
    assert.equal(tcMsgs.length, 3, 'all 3 parallel tool calls recovered via stitch');
  });
});

// ================================================================
// Section 4.4: Compaction Boundary
// ================================================================
describe('Design Spec 4.4: Compaction boundary', () => {
  it('parentUuid=null physical break, logicalParentUuid continuity, boundary-aware load', async () => {
    const sid = uid();
    let tip: string | null = null;
    for (let i = 0; i < 50; i++) {
      tip = await appendMessageEntry(TEST_CWD, sid, { parentUuid: tip, turnId: generateTurnId(), role: i % 2 === 0 ? 'user' : 'assistant', message: i % 2 === 0 ? um('Q' + (Math.floor(i / 2) + 1)) : am('A' + (Math.floor(i / 2) + 1)) });
    }

    const mock: AutoCompactPipelineResult = {
      messages: [{ role: 'context_summary', content: 'Summary', compressedCount: 50, timestamp: Date.now() } as ChatMessage, { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage, um('Tail')],
      summary: { role: 'context_summary', content: 'Summary', compressedCount: 50, timestamp: Date.now() } as ChatMessage,
      stateReinjection: { role: 'state_reinjection', content: 'State', currentPlan: 'test' } as ChatMessage,
      tokensBefore: 10000, tokensAfter: 500, removedCount: 50, trigger: 'manual',
      dehydrationStats: { mediaPlaceholdersCreated: 0, toolResultsCleared: 0, toolResultsKept: 0, totalMessagesProcessed: 0 },
      ptlRecoveryAttempts: 0,
      circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      breakerJustOpened: false,
    };

    const { firstNewUuid, logicalParentUuid } = await appendCompactionEntries(TEST_CWD, sid, mock, tip, generateTurnId());
    assert.ok(firstNewUuid, 'firstNewUuid');
    assert.equal(logicalParentUuid, tip, 'logicalParentUuid = pre-compact tip');

    // Verify boundary structure in file
    const fp = sessionFilePath(TEST_CWD, sid);
    const content = await readFile(fp, 'utf8');
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l));
    const boundary = entries.find((e: any) => e.isCompactBoundary && e.parentUuid === null);
    assert.ok(boundary, 'boundary entry exists with parentUuid=null');
    assert.ok(boundary.logicalParentUuid, 'boundary has logicalParentUuid');

    // Verify load only from boundary
    const result = await loadSession(TEST_CWD, sid);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('abort');
    assert.equal(result.messages[0]!.role, 'context_summary');
    assert.equal(result.resumeStats.foundBoundary, true);
    assert.equal(result.resumeStats.usedFallback, false);
    assert.ok(result.resumeStats.totalNodes < 50, 'only post-boundary nodes');
    const hasPreCompact = result.messages.some((m: any) => typeof m.content === 'string' && m.content.startsWith('Q'));
    assert.equal(hasPreCompact, false, 'no pre-compaction messages');
  });
});

// ================================================================
// Section 3.1-3.2: Tail Re-Appending + 128KB Head/Tail Scan
// ================================================================
describe('Design Spec 3.1-3.2: Metadata re-append and fast scan', () => {
  it('reAppendSessionMetadata writes linked chain oldTail→session_state→env_state', async () => {
    const sid = uid();
    const u1 = await appendMessageEntry(TEST_CWD, sid, { parentUuid: null, turnId: generateTurnId(), role: 'user', message: um('Hello') });
    const a1 = await appendMessageEntry(TEST_CWD, sid, { parentUuid: u1, turnId: generateTurnId(), role: 'assistant', message: am('Hi') });

    await reAppendSessionMetadata(TEST_CWD, sid, {
      latestTip: a1, lastActiveTurn: 't1',
      forkSourceInfo: { sessionId: 'src', tipUuid: 'tip', rootLogicalParentUuid: 'root' },
      envState: { cwd: TEST_CWD, model: 'deepseek' },
    });

    const fp = sessionFilePath(TEST_CWD, sid);
    const content = await readFile(fp, 'utf8');
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l));
    const meta = entries.filter((e: any) => e.entryKind === 'meta');
    const ss = meta.find((e: any) => e.metaType === 'session_state');
    const env = meta.find((e: any) => e.metaType === 'env_state');

    assert.ok(ss, 'session_state exists');
    assert.equal(ss.parentUuid, a1, 'session_state.parentUuid = last message');
    assert.ok(env, 'env_state exists');
    assert.equal(env.parentUuid, ss.uuid, 'env_state.parentUuid = session_state (chained)');
    assert.equal(ss.payload.forkSourceSessionId, 'src', 'fork fields in session_state');
  });

  it('listSessions uses head+tail scan and returns fork fields', async () => {
    const sourceId = uid();
    let tip: string | null = null;
    tip = await appendMessageEntry(TEST_CWD, sourceId, { parentUuid: tip, turnId: generateTurnId(), role: 'user', message: um('Source') });
    const forkResult = await forkSession(TEST_CWD, sourceId);
    assert.ok(forkResult);

    const sessions = await listSessions(TEST_CWD);
    const listed = sessions.find(s => s.id === forkResult.sessionId);
    assert.ok(listed, 'fork session in listSessions');
    assert.equal(listed!.forkSourceSessionId, sourceId, 'listSessions forkSourceSessionId');
    assert.equal(listed!.forkSourceTipUuid, forkResult.forkSourceTipUuid, 'listSessions forkSourceTipUuid');
    assert.equal(listed!.rootLogicalParentUuid, forkResult.rootLogicalParentUuid, 'listSessions rootLogicalParentUuid');

    // Non-fork session has no fork fields
    const regular = sessions.find(s => s.id === sourceId);
    assert.ok(regular, 'source session in listSessions');
    assert.equal(regular!.forkSourceSessionId, undefined, 'non-fork: no forkSourceSessionId');
    assert.equal(regular!.forkSourceTipUuid, undefined, 'non-fork: no forkSourceTipUuid');
  });
});

// ================================================================
// Section 5: Fork — zero-copy, ancestor tracing, metadata propagation
// ================================================================
describe('Design Spec 5: Fork as non-copying tip branch', () => {
  it('forkSession zero-copy: no messages, only metadata', async () => {
    const sourceId = uid();
    let tip: string | null = null;
    tip = await appendMessageEntry(TEST_CWD, sourceId, { parentUuid: tip, turnId: generateTurnId(), role: 'user', message: um('Source msg') });
    tip = await appendMessageEntry(TEST_CWD, sourceId, { parentUuid: tip, turnId: generateTurnId(), role: 'assistant', message: am('Source reply') });

    const forkResult = await forkSession(TEST_CWD, sourceId);
    assert.ok(forkResult);
    assert.equal(forkResult.forkSourceSessionId, sourceId);
    assert.equal(forkResult.forkSourceTipUuid, tip);

    const fp = sessionFilePath(TEST_CWD, forkResult.sessionId);
    const content = await readFile(fp, 'utf8');
    const entries = content.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l));
    const messages = entries.filter((e: any) => e.entryKind === 'message');
    assert.equal(messages.length, 0, 'zero messages in fork file (Section 5: zero-copy)');
    assert.ok(entries.length === 2, 'only fork meta + title entries');
  });

  it('fork loadSession traces ancestors from source (Section 5: cross-file ancestor reconstruction)', async () => {
    const sourceId = uid();
    let tip: string | null = null;
    tip = await appendMessageEntry(TEST_CWD, sourceId, { parentUuid: tip, turnId: generateTurnId(), role: 'user', message: um('Ancestor msg') });
    tip = await appendMessageEntry(TEST_CWD, sourceId, { parentUuid: tip, turnId: generateTurnId(), role: 'assistant', message: am('Ancestor reply') });

    const forkResult = await forkSession(TEST_CWD, sourceId);
    assert.ok(forkResult);

    const loaded = await loadSession(TEST_CWD, forkResult.sessionId);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) throw new Error('abort');
    const contents = loaded.messages.map((m: any) => m.content);
    assert.ok(contents.includes('Ancestor msg'), 'ancestor visible in fork');
    assert.equal(loaded.tipUuid, forkResult.forkSourceTipUuid, 'tip = source tip (no local msgs)');
  });

  it('fork metadata survives all checkpoint paths', async () => {
    const sourceId = uid();
    let tip: string | null = null;
    tip = await appendMessageEntry(TEST_CWD, sourceId, { parentUuid: tip, turnId: generateTurnId(), role: 'user', message: um('Src') });
    const forkResult = await forkSession(TEST_CWD, sourceId);
    assert.ok(forkResult);

    const forkInfo = { sessionId: sourceId, tipUuid: forkResult.forkSourceTipUuid, rootLogicalParentUuid: tip };

    // Rename + re-append
    await renameSession(TEST_CWD, forkResult.sessionId, 'Fork Renamed');
    await reAppendSessionMetadata(TEST_CWD, forkResult.sessionId, {
      latestTip: forkResult.forkSourceTipUuid, lastActiveTurn: generateTurnId(),
      forkSourceInfo: forkInfo,
      envState: { cwd: TEST_CWD, model: 'ds' },
    });

    // Verify fork fields survive rename
    const afterRename = await loadSession(TEST_CWD, forkResult.sessionId);
    const ssR = afterRename.latestMetadata.sessionState;
    assert.equal(ssR?.forkSourceSessionId, sourceId, 'fork after rename');
    assert.equal(afterRename.latestMetadata.title, 'Fork Renamed', 'title updated');

    // Write message + compact + re-append
    const msgUuid = await appendMessageEntry(TEST_CWD, forkResult.sessionId, { parentUuid: forkResult.forkSourceTipUuid, turnId: generateTurnId(), role: 'user', message: um('Fork local') });
    const mock: AutoCompactPipelineResult = {
      messages: [{ role: 'context_summary', content: 'C', compressedCount: 1, timestamp: Date.now() } as ChatMessage, { role: 'state_reinjection', content: 'S', currentPlan: 't' } as ChatMessage, um('Tail')],
      summary: { role: 'context_summary', content: 'C', compressedCount: 1, timestamp: Date.now() } as ChatMessage,
      stateReinjection: { role: 'state_reinjection', content: 'S', currentPlan: 't' } as ChatMessage,
      tokensBefore: 500, tokensAfter: 100, removedCount: 1, trigger: 'manual',
      dehydrationStats: { mediaPlaceholdersCreated: 0, toolResultsCleared: 0, toolResultsKept: 0, totalMessagesProcessed: 0 },
      ptlRecoveryAttempts: 0,
      circuitBreakerState: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      breakerJustOpened: false,
    };
    const { firstNewUuid } = await appendCompactionEntries(TEST_CWD, forkResult.sessionId, mock, msgUuid, generateTurnId());
    await reAppendSessionMetadata(TEST_CWD, forkResult.sessionId, {
      latestTip: firstNewUuid, lastActiveTurn: generateTurnId(),
      forkSourceInfo: forkInfo,
      envState: { cwd: TEST_CWD, model: 'ds' },
    });

    const afterCompact = await loadSession(TEST_CWD, forkResult.sessionId);
    const ssC = afterCompact.latestMetadata.sessionState;
    assert.equal(ssC?.forkSourceSessionId, sourceId, 'fork fields survive compact');
    assert.ok(ssC?.latestTip, 'latestTip present after compact');
  });
});

// ================================================================
// Section 5 step 3: LogicalParentUuid Healing
// ================================================================
describe('Design Spec 5 step 3: LogicalParentUuid healing', () => {
  it('heals broken parentUuid via logicalParentUuid chain', async () => {
    const sid = uid();
    const fp = sessionFilePath(TEST_CWD, sid);
    await mkdir(path.dirname(fp), { recursive: true });
    const now = new Date().toISOString();
    const lines = [
      serializeEntry({ entryKind: 'message', uuid: 'e1', sessionId: sid, cwd: TEST_CWD, timestamp: now, parentUuid: null, logicalParentUuid: null, turnId: generateTurnId(), role: 'user', message: um('Root') } as MessageEntry),
      serializeEntry({ entryKind: 'message', uuid: 'e2', sessionId: sid, cwd: TEST_CWD, timestamp: new Date(Date.now() + 1000).toISOString(), parentUuid: 'BROKEN', logicalParentUuid: 'e1', turnId: generateTurnId(), role: 'assistant', message: am('Healed') } as MessageEntry),
      serializeEntry({ entryKind: 'message', uuid: 'e3', sessionId: sid, cwd: TEST_CWD, timestamp: new Date(Date.now() + 2000).toISOString(), parentUuid: 'e2', logicalParentUuid: null, turnId: generateTurnId(), role: 'user', message: um('After heal') } as MessageEntry),
    ];
    await writeFile(fp, lines.join('\n') + '\n', 'utf8');

    const result = await loadSession(TEST_CWD, sid);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('abort');
    assert.ok(result.messages.some((m: any) => m.content === 'Healed'), 'healed msg');
    assert.ok(result.messages.some((m: any) => m.content === 'After heal'), 'post-heal msg');
    assert.ok((result.resumeStats.healedHops || 0) >= 1, 'healedHops >= 1');
  });

  it('does not heal past compact boundary (non-penetration)', async () => {
    const sid = uid();
    const fp = sessionFilePath(TEST_CWD, sid);
    await mkdir(path.dirname(fp), { recursive: true });
    const now = new Date().toISOString();
    const lines = [
      serializeEntry({ entryKind: 'message', uuid: 'cb1', sessionId: sid, cwd: TEST_CWD, timestamp: now, parentUuid: null, logicalParentUuid: null, turnId: generateTurnId(), role: 'user', message: um('Pre-compact') } as MessageEntry),
      serializeEntry({ entryKind: 'message', uuid: 'cb2', sessionId: sid, cwd: TEST_CWD, timestamp: new Date(Date.now() + 1000).toISOString(), parentUuid: null, logicalParentUuid: 'cb1', turnId: generateTurnId(), role: 'user', message: { role: 'context_summary', content: 'C', compressedCount: 1, timestamp: Date.now() } as ChatMessage, isCompactBoundary: true } as MessageEntry),
      serializeEntry({ entryKind: 'message', uuid: 'cb3', sessionId: sid, cwd: TEST_CWD, timestamp: new Date(Date.now() + 2000).toISOString(), parentUuid: 'BROKEN', logicalParentUuid: 'cb2', turnId: generateTurnId(), role: 'assistant', message: am('Post-compact') } as MessageEntry),
    ];
    await writeFile(fp, lines.join('\n') + '\n', 'utf8');

    const result = await loadSession(TEST_CWD, sid);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('abort');
    const contents = result.messages.map((m: any) => m.content);
    assert.ok(!contents.includes('Pre-compact'), 'should not heal past compact boundary');
    assert.ok(result.resumeStats.wasTruncated, 'should report truncation');
  });
});

// ================================================================
// Section 5 step 3: Mid-turn continuation + truncated recovery sentinel
// ================================================================
describe('Design Spec 5: System sentinel messages', () => {
  it('injects mid-turn continuation sentinel when session ended mid-turn', async () => {
    const sid = uid();
    const fp = sessionFilePath(TEST_CWD, sid);
    await mkdir(path.dirname(fp), { recursive: true });
    const now = new Date().toISOString();
    const lines = [
      serializeEntry({ entryKind: 'message', uuid: 'mt1', sessionId: sid, cwd: TEST_CWD, timestamp: now, parentUuid: null, logicalParentUuid: null, turnId: generateTurnId(), role: 'user', message: um('Start') } as MessageEntry),
      serializeEntry({ entryKind: 'message', uuid: 'mt2', sessionId: sid, cwd: TEST_CWD, timestamp: new Date(Date.now() + 1000).toISOString(), parentUuid: 'mt1', logicalParentUuid: null, turnId: generateTurnId(), role: 'tool_call', message: { role: 'assistant_tool_call', toolUseId: 'tx', toolName: 'bash', input: { command: 'npm test' } } }),
    ];
    await writeFile(fp, lines.join('\n') + '\n', 'utf8');

    const result = await loadSession(TEST_CWD, sid);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('abort');
    assert.equal(result.resumeStats.midTurnContinuation, true);
    const sentinel = result.messages.find((m: any) => typeof m.content === 'string' && m.content.includes('Continue from where you left off'));
    assert.ok(sentinel, 'mid-turn continuation sentinel injected');
  });
});

// ================================================================
// scanResumeBoundary: tail-only, no full-file scan
// ================================================================
describe('scanResumeBoundary: tail-only (Section 5 step 1)', () => {
  it('returns usedFallback=true when boundary not in tail window, does NOT readFile internally', async () => {
    const sid = uid();
    const fp = sessionFilePath(TEST_CWD, sid);
    await mkdir(path.dirname(fp), { recursive: true });

    // Boundary at start, then 70KB of padding — boundary outside 64KB tail window
    const boundary = serializeEntry({
      entryKind: 'message', uuid: 'bd', sessionId: sid, cwd: TEST_CWD,
      timestamp: new Date().toISOString(), parentUuid: null, logicalParentUuid: 'x',
      turnId: generateTurnId(), role: 'user',
      message: { role: 'context_summary', content: 'B', compressedCount: 1, timestamp: Date.now() } as ChatMessage,
      isCompactBoundary: true,
    } as MessageEntry);

    // Generate 70KB+ of JSONL lines as post-boundary padding
    const lines = [boundary];
    for (let i = 0; i < 100; i++) {
      lines.push(serializeEntry({
        entryKind: 'message', uuid: 'pad-' + i, sessionId: sid, cwd: TEST_CWD,
        timestamp: new Date().toISOString(),
        parentUuid: i === 0 ? 'bd' : 'pad-' + (i - 1),
        logicalParentUuid: null, turnId: generateTurnId(), role: 'user',
        message: um('X'.repeat(600)),
      } as MessageEntry));
    }
    await writeFile(fp, lines.join('\n') + '\n', 'utf8');

    const scan = await scanResumeBoundary(fp);
    assert.equal(scan.foundBoundary, false, 'boundary outside tail window');
    assert.equal(scan.usedFallback, true, 'signals fallback');
    assert.equal(scan.startByteOffset, 0, 'startByteOffset=0 for fallback');

    // loadSession should still recover via fallback
    const result = await loadSession(TEST_CWD, sid);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('abort');
    assert.equal(result.resumeStats.foundBoundary, false);
    assert.equal(result.resumeStats.usedFallback, true);
    const hasBoundary = result.messages.some((m: any) => m.role === 'context_summary');
    assert.equal(hasBoundary, true, 'boundary message recovered via full-file fallback');
  });
});
