import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { MINI_CODE_DIR } from '../src/config.js'
import {
  formatTaskNotification,
  parseTaskNotification,
  generateAgentId,
} from '../src/subagents/types.js'
import type { TaskNotification } from '../src/subagents/types.js'
import { getBoilerplateForType } from '../src/subagents/boilerplate.js'
import { ToolRegistry } from '../src/tool.js'
import type { OperationalCapability } from '../src/tool.js'
import { createAgentTaskTool } from '../src/tools/agent-tool.js'
import { z } from 'zod'
import {
  appendAgentLogEntry,
  readAgentLog,
  writeAgentRecord,
  hasUnclosedToolCall,
  markAgentNotificationConsumed,
  scanAgentLogs,
  appendDagEntry,
  readDagEntries,
  lastUnclosedDagEntry,
} from '../src/subagents/store.js'
import { createSubagentRuntime } from '../src/subagents/runtime.js'
import { createAgentTaskDispatch } from '../src/subagents/dispatch.js'
import { BackgroundRegistry } from '../src/subagents/background-registry.js'
import { recoverSubagentsForSession } from '../src/session.js'
import type { ModelAdapter } from '../src/types.js'

const TEST_DIR = path.join(MINI_CODE_DIR, '_subagent_test_')
const TEST_SESSION = 'test-session'
const TEST_AGENT = 'agent-test0001'

// Derive the subagent dir the store will actually use
function storeTestDir(): string {
  const projectName = TEST_DIR.replace(/[/\\:]+/g, '-').replace(/^-+/, '')
  return path.join(MINI_CODE_DIR, 'subagents', projectName)
}

let storeCleanupDir: string

beforeEach(async () => {
  await mkdir(TEST_DIR, { recursive: true })
  storeCleanupDir = storeTestDir()
})

afterEach(async () => {
  await rm(TEST_DIR, { recursive: true, force: true })
  try {
    await rm(storeCleanupDir, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
})

// ── Factory helpers ──

function makeAnnotatedCap(
  name: string,
  opts: { mutates?: boolean; roles?: string[] } = {},
): OperationalCapability {
  return {
    id: name,
    name,
    source: 'builtin',
    kind: 'native',
    searchHints: [name],
    deferPolicy: 'resident',
    isEnabled: true,
    priority: 100,
    inputSchema: { type: 'object', properties: {} },
    description: `Tool: ${name}`,
    mutates: opts.mutates ?? false,
    roles: opts.roles as Array<'orchestrator' | 'implementation' | 'verification' | 'fork'> | undefined,
  }
}

// ── 1. XML Notification Serialization ──

describe('XML Notification Serialization', () => {
  it('formatTaskNotification produces valid XML with all fields', () => {
    const notification: TaskNotification = {
      taskId: 'agent-abc12345',
      status: 'completed',
      summary: 'Refactored utils.ts',
      result: 'Moved helpers to a separate module.',
    }

    const xml = formatTaskNotification(notification)

    assert.ok(xml.includes('<task-notification>'))
    assert.ok(xml.includes('<task-id>agent-abc12345</task-id>'))
    assert.ok(xml.includes('<status>completed</status>'))
    assert.ok(xml.includes('<summary>Refactored utils.ts</summary>'))
    assert.ok(xml.includes('<result>Moved helpers to a separate module.</result>'))
    assert.ok(xml.includes('</task-notification>'))
  })

  it('parseTaskNotification correctly round-trips', () => {
    const original: TaskNotification = {
      taskId: 'agent-xyz00001',
      status: 'failed',
      summary: 'Build error',
      result: 'TypeError: undefined is not a function',
    }

    const xml = formatTaskNotification(original)
    const parsed = parseTaskNotification(xml)

    assert.ok(parsed)
    assert.equal(parsed!.taskId, original.taskId)
    assert.equal(parsed!.status, original.status)
    assert.equal(parsed!.summary, original.summary)
    assert.equal(parsed!.result, original.result)
  })

  it('parseTaskNotification returns null for invalid XML', () => {
    assert.equal(parseTaskNotification('not xml at all'), null)
    assert.equal(parseTaskNotification('<div>no task fields</div>'), null)
    assert.equal(parseTaskNotification('<task-id>x</task-id>'), null) // missing status/summary/result
  })

  it('generateAgentId produces unique prefixed IDs', () => {
    const ids = new Set<string>()
    for (let i = 0; i < 100; i++) {
      const id = generateAgentId()
      ids.add(id)
      assert.ok(id.startsWith('agent-'))
      assert.equal(id.length, 'agent-'.length + 8)
    }
    // All 100 should be unique (8 random chars has 36^8 space, collision extremely unlikely)
    assert.equal(ids.size, 100)
  })
})

// ── 2. Boilerplate Prompts ──

describe('Boilerplate Prompts', () => {
  const sharedRules = [
    'You are a subagent. You CANNOT create other subagents.',
    'Your response MUST begin with "Scope:"',
    'Report in 500 words or fewer.',
    'Do not repeat tool calls already made in the parent context',
  ]

  for (const rule of sharedRules) {
    const typeToLabel: Record<string, string> = {
      implementation: 'implementation',
      verification: 'verification',
      fork: 'fork',
    }

    for (const [stype, label] of Object.entries(typeToLabel)) {
      it(`${label} prompt includes "${rule.slice(0, 40)}..."`, () => {
        const prompt = getBoilerplateForType(stype as 'implementation' | 'verification' | 'fork')
        assert.ok(prompt.includes(rule))
      })
    }
  }

  it('implementation prompt includes editing guidance', () => {
    const prompt = getBoilerplateForType('implementation')
    assert.ok(prompt.includes('write and edit code'))
    assert.ok(prompt.includes('file editing tools'))
  })

  it('verification prompt prohibits writing', () => {
    const prompt = getBoilerplateForType('verification')
    assert.ok(prompt.includes('CANNOT write files'))
    assert.ok(prompt.includes('read_file'))
    assert.ok(prompt.includes('grep_files'))
  })

  it('fork prompt mentions inherited context', () => {
    const prompt = getBoilerplateForType('fork')
    assert.ok(prompt.includes('inherited the conversation history'))
    assert.ok(prompt.includes('snapshot'))
  })

  it('all types include shared contract rules', () => {
    for (const stype of ['implementation', 'verification', 'fork'] as const) {
      const prompt = getBoilerplateForType(stype)
      assert.ok(prompt.includes('CANNOT create other subagents'))
      assert.ok(prompt.includes('Scope:'))
      assert.ok(prompt.includes('500 words'))
    }
  })
})

// ── 3. Side-Chain Store ──

describe('Side-Chain Store', () => {
  it('appendAgentLogEntry + readAgentLog round-trip', async () => {
    await appendAgentLogEntry(TEST_DIR, TEST_SESSION, TEST_AGENT, {
      timestamp: '2025-01-01T00:00:00.000Z',
      type: 'message',
      message: { role: 'assistant', content: 'hello from subagent' },
    })

    const log = await readAgentLog(TEST_DIR, TEST_SESSION, TEST_AGENT)
    assert.equal(log.messages.length, 1)
    assert.equal(log.messages[0]!.role, 'assistant')
    assert.equal(log.messages[0]!.content, 'hello from subagent')
  })

  it('readAgentLog returns null record for non-existent agent', async () => {
    const log = await readAgentLog(TEST_DIR, TEST_SESSION, 'agent-nonexist')
    assert.equal(log.record, null)
    assert.equal(log.messages.length, 0)
    assert.equal(log.lastNotification, null)
    assert.equal(log.lastMessageEntry, null)
  })

  it('hasUnclosedToolCall detects unclosed tool_call', async () => {
    await appendAgentLogEntry(TEST_DIR, TEST_SESSION, TEST_AGENT, {
      timestamp: '2025-01-01T00:00:00.000Z',
      type: 'message',
      message: {
        role: 'assistant_tool_call',
        toolUseId: 'toolu_001',
        toolName: 'read_file',
        input: { file: 'test.txt' },
      },
    })

    const unclosed = await hasUnclosedToolCall(TEST_DIR, TEST_SESSION, TEST_AGENT)
    assert.equal(unclosed, true)
  })

  it('hasUnclosedToolCall returns false for closed sequences', async () => {
    // Append a tool_call followed by a tool_result (closed sequence)
    await appendAgentLogEntry(TEST_DIR, TEST_SESSION, TEST_AGENT, {
      timestamp: '2025-01-01T00:00:00.000Z',
      type: 'message',
      message: {
        role: 'assistant_tool_call',
        toolUseId: 'toolu_002',
        toolName: 'read_file',
        input: { file: 'test.txt' },
      },
    })
    await appendAgentLogEntry(TEST_DIR, TEST_SESSION, TEST_AGENT, {
      timestamp: '2025-01-01T00:00:01.000Z',
      type: 'message',
      message: {
        role: 'tool_result',
        toolUseId: 'toolu_002',
        toolName: 'read_file',
        content: 'file contents',
        isError: false,
      },
    })

    // Last message is tool_result, not tool_call — so unclosed should be false
    const unclosed = await hasUnclosedToolCall(TEST_DIR, TEST_SESSION, TEST_AGENT)
    assert.equal(unclosed, false)
  })

  it('writeAgentRecord + readAgentLog preserves record fields', async () => {
    await writeAgentRecord(TEST_DIR, TEST_SESSION, {
      agentId: TEST_AGENT,
      sessionId: TEST_SESSION,
      subagentType: 'implementation',
      status: 'running',
      permissionMode: 'acceptEdits',
      model: 'claude-sonnet-4-20250514',
      runInBackground: false,
      createdAt: 1700000000000,
    })

    const log = await readAgentLog(TEST_DIR, TEST_SESSION, TEST_AGENT)
    assert.ok(log.record)
    assert.equal(log.record!.agentId, TEST_AGENT)
    assert.equal(log.record!.sessionId, TEST_SESSION)
    assert.equal(log.record!.subagentType, 'implementation')
    assert.equal(log.record!.status, 'running')
    assert.equal(log.record!.permissionMode, 'acceptEdits')
    assert.equal(log.record!.model, 'claude-sonnet-4-20250514')
    assert.equal(log.record!.runInBackground, false)
    assert.equal(log.record!.createdAt, 1700000000000)
  })
})

// ── 4. Tool Filtering ──

describe('Tool Filtering', () => {
  it('agent_task hidden from all subagent roles', () => {
    const registry = new ToolRegistry([], {}, undefined)
    registry.registerResidentCapabilities([
      makeAnnotatedCap('agent_task', { mutates: true, roles: ['orchestrator'] }),
      makeAnnotatedCap('read_file', { roles: ['orchestrator', 'implementation', 'verification', 'fork'] }),
    ])

    for (const role of ['implementation', 'verification', 'fork'] as const) {
      const compiled = registry.compileVisibleTools({
        activatedCapabilities: new Set(),
        agentRole: role,
        agentPermissionMode: 'readOnly',
      })
      const names = compiled.residentTools.map(t => t.name)
      assert.ok(!names.includes('agent_task'), `agent_task should be hidden from ${role}`)
      assert.ok(names.includes('read_file'), `read_file should be visible to ${role}`)
    }
  })

  it('readOnly verification subagent cannot see mutating tools', () => {
    const registry = new ToolRegistry([], {}, undefined)
    registry.registerResidentCapabilities([
      makeAnnotatedCap('list_files', { roles: ['orchestrator', 'implementation', 'verification', 'fork'] }),
      makeAnnotatedCap('grep_files', { roles: ['orchestrator', 'implementation', 'verification', 'fork'] }),
      makeAnnotatedCap('read_file', { roles: ['orchestrator', 'implementation', 'verification', 'fork'] }),
      makeAnnotatedCap('write_file', { mutates: true, roles: ['orchestrator', 'implementation'] }),
      makeAnnotatedCap('edit_file', { mutates: true, roles: ['orchestrator', 'implementation'] }),
      makeAnnotatedCap('run_command', { mutates: true, roles: ['orchestrator', 'implementation'] }),
    ])

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
      agentRole: 'verification',
      agentPermissionMode: 'readOnly',
    })
    const names = compiled.residentTools.map(t => t.name)

    assert.ok(names.includes('list_files'))
    assert.ok(names.includes('grep_files'))
    assert.ok(names.includes('read_file'))
    assert.ok(!names.includes('write_file'))
    assert.ok(!names.includes('edit_file'))
    assert.ok(!names.includes('run_command'))
  })

  it('acceptEdits implementation subagent can see mutating tools', () => {
    const registry = new ToolRegistry([], {}, undefined)
    registry.registerResidentCapabilities([
      makeAnnotatedCap('read_file', { roles: ['orchestrator', 'implementation', 'verification', 'fork'] }),
      makeAnnotatedCap('write_file', { mutates: true, roles: ['orchestrator', 'implementation'] }),
      makeAnnotatedCap('run_command', { mutates: true, roles: ['orchestrator', 'implementation'] }),
    ])

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
      agentRole: 'implementation',
      agentPermissionMode: 'acceptEdits',
    })
    const names = compiled.residentTools.map(t => t.name)

    assert.ok(names.includes('read_file'))
    assert.ok(names.includes('write_file'))
    assert.ok(names.includes('run_command'))
  })

  it('tools without explicit roles are visible to all subagent roles', () => {
    const registry = new ToolRegistry([], {}, undefined)
    registry.registerResidentCapabilities([
      { ...makeAnnotatedCap('generic_tool'), roles: undefined },
    ])

    for (const role of ['implementation', 'verification', 'fork'] as const) {
      const compiled = registry.compileVisibleTools({
        activatedCapabilities: new Set(),
        agentRole: role,
        agentPermissionMode: 'readOnly',
      })
      const names = compiled.residentTools.map(t => t.name)
      assert.ok(names.includes('generic_tool'), `generic_tool should be visible to ${role}`)
    }
  })
})

// ── 5. agent_task Schema Validation ──

describe('agent_task Schema Validation', () => {
  function getSchema() {
    const tool = createAgentTaskTool({
      cwd: TEST_DIR,
      dispatch: async () => ({ ok: true, output: 'dispatched' }),
    })
    return tool.schema
  }

  it('accepts minimal valid input ({ description, prompt })', () => {
    const schema = getSchema()
    const result = schema.safeParse({ description: 'Fix bug', prompt: 'Fix the null pointer' })
    assert.equal(result.success, true)
    if (result.success) {
      assert.equal(result.data.description, 'Fix bug')
      assert.equal(result.data.prompt, 'Fix the null pointer')
      assert.equal(result.data.subagent_type, 'fork')
      assert.equal(result.data.run_in_background, false)
    }
  })

  it('applies defaults (subagent_type=fork, run_in_background=false)', () => {
    const schema = getSchema()
    const result = schema.safeParse({ description: 'test', prompt: 'do something' })
    assert.equal(result.success, true)
    if (result.success) {
      assert.equal(result.data.subagent_type, 'fork')
      assert.equal(result.data.run_in_background, false)
    }
  })

  it('rejects empty prompt', () => {
    const schema = getSchema()
    const result = schema.safeParse({ description: 'test', prompt: '' })
    assert.equal(result.success, false)
  })

  it('rejects empty description', () => {
    const schema = getSchema()
    const result = schema.safeParse({ description: '', prompt: 'do something' })
    assert.equal(result.success, false)
  })

  it('rejects invalid subagent_type', () => {
    const schema = getSchema()
    const result = schema.safeParse({
      description: 'test',
      prompt: 'do something',
      subagent_type: 'invalid_type',
    })
    assert.equal(result.success, false)
  })

  it('rejects invalid permission_mode', () => {
    const schema = getSchema()
    const result = schema.safeParse({
      description: 'test',
      prompt: 'do something',
      permission_mode: 'admin',
    })
    assert.equal(result.success, false)
  })

  it('accepts all valid subagent_types', () => {
    const schema = getSchema()
    for (const stype of ['implementation', 'verification', 'fork']) {
      const result = schema.safeParse({
        description: 'test',
        prompt: 'do something',
        subagent_type: stype,
      })
      assert.equal(result.success, true, `should accept subagent_type=${stype}`)
      if (result.success) {
        assert.equal(result.data.subagent_type, stype)
      }
    }
  })
})

// ── 6. Subagent Sync Execution (integration-style) ──

describe('Subagent Sync Execution', () => {
  it('runs a subagent with a mock model and returns a properly formatted TaskNotification', async () => {
    const registry = new ToolRegistry([])

    const mockModel: ModelAdapter = {
      async next(_messages) {
        return {
          type: 'assistant',
          content: 'Scope: test done\n\nAll checks passed.',
          kind: 'final' as const,
        }
      },
    }

    const result = await createSubagentRuntime({
      subagentType: 'implementation',
      permissionMode: 'acceptEdits',
      model: 'claude-sonnet-4-20250514',
      prompt: 'Run a simple test task.',
      description: 'test-task',
      runInBackground: false,
      parentSessionId: TEST_SESSION,
      cwd: TEST_DIR,
      modelAdapter: mockModel,
      tools: registry,
    })

    assert.ok(result.agentId.startsWith('agent-'))
    assert.equal(result.record.subagentType, 'implementation')
    assert.equal(result.record.status, 'completed')
    assert.ok(result.record.completedAt)
    assert.ok(result.record.taskNotification)

    const notification = result.taskNotification
    assert.equal(notification.status, 'completed')
    assert.ok(notification.summary.length > 0)
    assert.ok(notification.result.length > 0)
    assert.ok(notification.result.includes('All checks passed.'))

    // Verify the XML output is parseable
    const xml = formatTaskNotification(notification)
    const parsed = parseTaskNotification(xml)
    assert.ok(parsed)
    assert.equal(parsed!.taskId, notification.taskId)
    assert.equal(parsed!.status, 'completed')
  })
})

// ── 7. XML Escaping ──

describe('XML Escaping', () => {
  it('round-trips special characters in all fields', () => {
    const original = {
      taskId: 'agent-<>&"\'',
      status: 'completed' as const,
      summary: 'Summary with <tags> & "quotes"',
      result: 'Result with <xml> & \'apostrophe\'',
    }
    const xml = formatTaskNotification(original)
    const parsed = parseTaskNotification(xml)
    assert.ok(parsed !== null)
    assert.equal(parsed!.taskId, original.taskId)
    assert.equal(parsed!.status, original.status)
    assert.equal(parsed!.summary, original.summary)
    assert.equal(parsed!.result, original.result)
  })

  it('round-trips ampersands in result', () => {
    const original = {
      taskId: 'agent-test1',
      status: 'completed' as const,
      summary: 'A & B && C',
      result: 'Use a && b || c',
    }
    const xml = formatTaskNotification(original)
    const parsed = parseTaskNotification(xml)
    assert.ok(parsed !== null)
    assert.equal(parsed!.summary, 'A & B && C')
    assert.equal(parsed!.result, 'Use a && b || c')
  })

  it('handles angle brackets in content', () => {
    const original = {
      taskId: 'agent-test2',
      status: 'failed' as const,
      summary: 'Failed: <error> occurred',
      result: 'The value x < y caused the issue',
    }
    const xml = formatTaskNotification(original)
    const parsed = parseTaskNotification(xml)
    assert.ok(parsed !== null)
    assert.equal(parsed!.summary, 'Failed: <error> occurred')
    assert.equal(parsed!.result, 'The value x < y caused the issue')
  })
})

// ── 8. Background Registry ──

describe('Background Registry', () => {
  it('registers and retrieves a task', () => {
    const registry = new BackgroundRegistry()
    registry.register({
      agentId: 'agent-test',
      sessionId: 'session-1',
      description: 'test task',
      subagentType: 'fork',
      permissionMode: 'readOnly',
      status: 'running',
      startedAt: Date.now(),
    })

    const task = registry.get('agent-test')
    assert.ok(task !== undefined)
    assert.equal(task!.agentId, 'agent-test')
    assert.equal(task!.status, 'running')
  })

  it('updates task status', () => {
    const registry = new BackgroundRegistry()
    registry.register({
      agentId: 'agent-test2',
      sessionId: 'session-1',
      description: 'test task 2',
      subagentType: 'implementation',
      permissionMode: 'acceptEdits',
      status: 'running',
      startedAt: Date.now(),
    })

    registry.update('agent-test2', 'completed', {
      taskId: 'agent-test2',
      status: 'completed',
      summary: 'done',
      result: 'all good',
    })

    const task = registry.get('agent-test2')
    assert.equal(task!.status, 'completed')
    assert.ok(task!.completedAt !== undefined)
    assert.equal(task!.notification!.summary, 'done')
  })

  it('summaryBySession returns correct counts', () => {
    const registry = new BackgroundRegistry()

    registry.register({
      agentId: 'agent-a', sessionId: 's1', description: 'a',
      subagentType: 'fork', permissionMode: 'readOnly', status: 'running', startedAt: 1,
    })
    registry.register({
      agentId: 'agent-b', sessionId: 's1', description: 'b',
      subagentType: 'fork', permissionMode: 'readOnly', status: 'completed', startedAt: 2,
    })
    registry.register({
      agentId: 'agent-c', sessionId: 's1', description: 'c',
      subagentType: 'fork', permissionMode: 'readOnly', status: 'failed', startedAt: 3,
    })
    registry.register({
      agentId: 'agent-d', sessionId: 's2', description: 'd',
      subagentType: 'fork', permissionMode: 'readOnly', status: 'running', startedAt: 4,
    })

    const summary = registry.summaryBySession('s1')
    assert.equal(summary.running, 1)
    assert.equal(summary.completed, 1)
    assert.equal(summary.failed, 1)
    assert.equal(summary.interrupted, 0)
    assert.equal(summary.recent.length, 3)
  })
})

// ── 9. Notification Consumed Markers ──

describe('Notification Consumed Markers', () => {
  it('markAgentNotificationConsumed writes consumed entry', async () => {
    const agentId = 'agent-consumed1'
    await writeAgentRecord(TEST_DIR, TEST_SESSION, {
      agentId,
      sessionId: TEST_SESSION,
      subagentType: 'fork',
      status: 'completed',
      permissionMode: 'readOnly',
      runInBackground: false,
      createdAt: Date.now(),
    })

    await markAgentNotificationConsumed(TEST_DIR, TEST_SESSION, agentId)

    const scans = await scanAgentLogs(TEST_DIR, TEST_SESSION)
    const scan = scans.find(s => s.agentId === agentId)
    assert.ok(scan !== undefined)
    assert.equal(scan!.consumed, true)
  })

  it('unmarked notification has consumed=false', async () => {
    const agentId = 'agent-consumed2'
    await writeAgentRecord(TEST_DIR, TEST_SESSION, {
      agentId,
      sessionId: TEST_SESSION,
      subagentType: 'fork',
      status: 'completed',
      permissionMode: 'readOnly',
      runInBackground: false,
      createdAt: Date.now(),
    })

    const scans = await scanAgentLogs(TEST_DIR, TEST_SESSION)
    const scan = scans.find(s => s.agentId === agentId)
    assert.ok(scan !== undefined)
    assert.equal(scan!.consumed, false)
  })
})

// ── 10. DAG Side-Chain Entries ──

describe('DAG Side-Chain Entries', () => {
  it('appends and reads DAG entries', async () => {
    const agentId = 'agent-dag1'
    const entry = {
      uuid: 'uuid-1',
      parentUuid: null,
      turnId: 'turn-1',
      role: 'tool_call' as const,
      toolUseId: 'call-1',
      toolName: 'read_file',
      input: { path: '/test' },
      timestamp: new Date().toISOString(),
    }

    await appendDagEntry(TEST_DIR, TEST_SESSION, agentId, entry)

    const { entries, lastEntry } = await readDagEntries(TEST_DIR, TEST_SESSION, agentId)
    assert.equal(entries.length, 1)
    assert.ok(lastEntry !== null)
    assert.equal(lastEntry!.uuid, 'uuid-1')
    assert.equal(lastEntry!.toolUseId, 'call-1')
  })

  it('lastUnclosedDagEntry returns tool_call if last entry is unclosed', async () => {
    const agentId = 'agent-dag2'
    await appendDagEntry(TEST_DIR, TEST_SESSION, agentId, {
      uuid: 'uuid-1',
      parentUuid: null,
      turnId: 'turn-1',
      role: 'tool_call',
      toolUseId: 'call-1',
      toolName: 'write_file',
      timestamp: new Date().toISOString(),
    })

    const unclosed = await lastUnclosedDagEntry(TEST_DIR, TEST_SESSION, agentId)
    assert.ok(unclosed !== null)
    assert.equal(unclosed!.toolUseId, 'call-1')
  })

  it('lastUnclosedDagEntry returns null if last entry is tool_result', async () => {
    const agentId = 'agent-dag3'
    await appendDagEntry(TEST_DIR, TEST_SESSION, agentId, {
      uuid: 'uuid-1',
      parentUuid: null,
      turnId: 'turn-1',
      role: 'tool_call',
      toolUseId: 'call-1',
      toolName: 'read_file',
      timestamp: new Date().toISOString(),
    })
    await appendDagEntry(TEST_DIR, TEST_SESSION, agentId, {
      uuid: 'uuid-2',
      parentUuid: 'uuid-1',
      turnId: 'turn-1',
      role: 'tool_result',
      toolUseId: 'call-1',
      toolName: 'read_file',
      content: 'file contents',
      timestamp: new Date().toISOString(),
    })

    const unclosed = await lastUnclosedDagEntry(TEST_DIR, TEST_SESSION, agentId)
    assert.equal(unclosed, null)
  })
})

// ── 11. Parent Abort Integration ──

describe('Parent Abort Integration', () => {
  it('subagent returns interrupted when parent signal is pre-aborted', async () => {
    const registry = new ToolRegistry([])
    const mockModel: ModelAdapter = {
      async next(_messages) {
        return {
          type: 'assistant',
          content: 'Scope: test done\n\nDone.',
          kind: 'final' as const,
        }
      },
    }

    const ac = new AbortController()
    ac.abort()

    const result = await createSubagentRuntime({
      subagentType: 'implementation',
      permissionMode: 'acceptEdits',
      model: 'test-model',
      prompt: 'Test abort.',
      description: 'abort-test',
      runInBackground: false,
      parentSessionId: TEST_SESSION,
      cwd: TEST_DIR,
      modelAdapter: mockModel,
      tools: registry,
      parentAbortSignal: ac.signal,
    })

    assert.equal(result.taskNotification.status, 'interrupted')
    assert.ok(result.taskNotification.summary.includes('interrupted'))
  })

  it('subagent completes normally without parent abort signal', async () => {
    const registry = new ToolRegistry([])
    const mockModel: ModelAdapter = {
      async next(_messages) {
        return {
          type: 'assistant',
          content: 'Scope: normal completion\n\nTask done.',
          kind: 'final' as const,
        }
      },
    }

    const result = await createSubagentRuntime({
      subagentType: 'implementation',
      permissionMode: 'acceptEdits',
      model: 'test-model',
      prompt: 'Normal task.',
      description: 'no-abort',
      runInBackground: false,
      parentSessionId: TEST_SESSION,
      cwd: TEST_DIR,
      modelAdapter: mockModel,
      tools: registry,
    })

    assert.equal(result.taskNotification.status, 'completed')
  })
})

// ── 12. Dispatch Wiring ──

describe('Dispatch Wiring', () => {
  it('passes parentAbortSignal from getParentAbortSignal to subagent runtime', async () => {
    const registry = new ToolRegistry([])
    const mockModel: ModelAdapter = {
      async next(_messages) {
        return {
          type: 'assistant',
          content: 'Scope: done\n\nDone.',
          kind: 'final' as const,
        }
      },
    }

    const ac = new AbortController()
    ac.abort()

    const dispatch = createAgentTaskDispatch({
      cwd: TEST_DIR,
      modelAdapter: mockModel,
      tools: registry,
      sessionId: TEST_SESSION,
      getParentAbortSignal: () => ac.signal,
    })

    const result = await dispatch(
      {
        description: 'Abort test via dispatch',
        prompt: 'Test dispatch abort.',
        subagent_type: 'fork',
        run_in_background: false,
      },
      { cwd: TEST_DIR } as import('../src/tool.js').ToolContext,
    )

    assert.equal(result.ok, false)
    assert.ok(result.output.includes('interrupted'))
  })

  it('dispatch works normally without getParentAbortSignal', async () => {
    const registry = new ToolRegistry([])
    const mockModel: ModelAdapter = {
      async next(_messages) {
        return {
          type: 'assistant',
          content: 'Scope: normal dispatch\n\nDone.',
          kind: 'final' as const,
        }
      },
    }

    const dispatch = createAgentTaskDispatch({
      cwd: TEST_DIR,
      modelAdapter: mockModel,
      tools: registry,
      sessionId: TEST_SESSION,
    })

    const result = await dispatch(
      {
        description: 'Normal dispatch test',
        prompt: 'Test dispatch.',
        subagent_type: 'fork',
        run_in_background: false,
      },
      { cwd: TEST_DIR } as import('../src/tool.js').ToolContext,
    )

    assert.equal(result.ok, true)
    assert.ok(result.output.includes('completed'))
  })
})

// ── 13. Real-time DAG Writing ──

describe('Real-time DAG Writing', () => {
  it('writes tool_call and tool_result DAG entries with correct parentUuid chain', async () => {
    const registry = new ToolRegistry([], {}, undefined)
    registry.addTools([{
      name: 'mock_read',
      description: 'Read a mock file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      schema: z.object({ path: z.string() }),
      async run(input) {
        return { ok: true, output: `Content of ${(input as { path: string }).path}` }
      },
    }])

    let callCount = 0
    const mockModel: ModelAdapter = {
      async next(_messages) {
        callCount++
        if (callCount === 1) {
          return {
            type: 'tool_calls',
            calls: [{ id: 'toolu_dag1', toolName: 'mock_read', input: { path: '/test.txt' } }],
          }
        }
        return {
          type: 'assistant',
          content: 'Scope: dag test done\n\nCompleted.',
          kind: 'final' as const,
        }
      },
    }

    const result = await createSubagentRuntime({
      subagentType: 'implementation',
      permissionMode: 'acceptEdits',
      model: 'test-model',
      prompt: 'DAG writing test.',
      description: 'dag-write-test',
      runInBackground: false,
      parentSessionId: TEST_SESSION,
      cwd: TEST_DIR,
      modelAdapter: mockModel,
      tools: registry,
    })

    assert.equal(result.taskNotification.status, 'completed')

    const { entries, lastEntry } = await readDagEntries(TEST_DIR, TEST_SESSION, result.agentId)
    assert.ok(entries.length >= 2, `Expected at least 2 DAG entries, got ${entries.length}`)

    const toolCallEntry = entries.find(e => e.role === 'tool_call')
    const toolResultEntry = entries.find(e => e.role === 'tool_result')

    assert.ok(toolCallEntry, 'Expected a tool_call DAG entry')
    assert.ok(toolResultEntry, 'Expected a tool_result DAG entry')
    assert.equal(toolCallEntry!.toolUseId, 'toolu_dag1')
    assert.equal(toolResultEntry!.toolUseId, 'toolu_dag1')
    assert.equal(toolResultEntry!.parentUuid, toolCallEntry!.uuid)
  })
})

// ── 14. DAG Healing ──

describe('DAG Healing', () => {
  it('recoverSubagentsForSession appends healing DAG entry for unclosed tool_call', async () => {
    const agentId = 'agent-heal01'

    // Write agent record as running
    await writeAgentRecord(TEST_DIR, TEST_SESSION, {
      agentId,
      sessionId: TEST_SESSION,
      subagentType: 'implementation',
      status: 'running',
      permissionMode: 'acceptEdits',
      model: 'test-model',
      runInBackground: false,
      createdAt: Date.now(),
    })

    // Write an unclosed tool_call DAG entry
    await appendDagEntry(TEST_DIR, TEST_SESSION, agentId, {
      uuid: 'heal-uuid-1',
      parentUuid: null,
      turnId: 'heal-turn-1',
      role: 'tool_call',
      toolUseId: 'toolu_heal_001',
      toolName: 'write_file',
      input: { path: '/test.txt', content: 'hello' },
      timestamp: new Date().toISOString(),
    })

    // Run recovery
    const notifications = await recoverSubagentsForSession(TEST_DIR, TEST_SESSION)

    // Should have one interrupted notification
    const agentNotif = notifications.find(n => n.agentId === agentId)
    assert.ok(agentNotif, 'Expected a recovery notification for the agent')
    assert.equal(agentNotif!.status, 'interrupted')

    // Check that DAG healing entry was appended
    const { entries } = await readDagEntries(TEST_DIR, TEST_SESSION, agentId)
    const toolResultEntries = entries.filter(e => e.role === 'tool_result')
    assert.ok(toolResultEntries.length >= 1, 'Expected a healing tool_result DAG entry')

    const healingEntry = toolResultEntries[0]!
    assert.equal(healingEntry.parentUuid, 'heal-uuid-1')
    assert.equal(healingEntry.toolUseId, 'toolu_heal_001')
    assert.equal(healingEntry.toolName, 'write_file')
    assert.equal(healingEntry.isError, true)
    assert.ok(healingEntry.content!.includes('system crash'))
  })

  it('recoverSubagentsForSession skips completed agents', async () => {
    const agentId = 'agent-heal02'

    await writeAgentRecord(TEST_DIR, TEST_SESSION, {
      agentId,
      sessionId: TEST_SESSION,
      subagentType: 'fork',
      status: 'completed',
      permissionMode: 'readOnly',
      model: 'test-model',
      runInBackground: false,
      createdAt: Date.now(),
    })

    const notifications = await recoverSubagentsForSession(TEST_DIR, TEST_SESSION)
    const agentNotif = notifications.find(n => n.agentId === agentId)

    // Completed agents without a notification written as status won't appear
    // (they need a status meta entry with a notification payload)
    assert.equal(agentNotif, undefined)
  })
})

// ── 15. Legacy ChatMessage Fallback ──

describe('Legacy ChatMessage Fallback', () => {
  it('hasUnclosedToolCall detects unclosed tool_call in legacy message log', async () => {
    const agentId = 'agent-legacy01'

    await appendAgentLogEntry(TEST_DIR, TEST_SESSION, agentId, {
      timestamp: '2025-01-01T00:00:00.000Z',
      type: 'message',
      message: {
        role: 'assistant_tool_call',
        toolUseId: 'toolu_legacy_001',
        toolName: 'grep_files',
        input: { pattern: 'test' },
      },
    })

    const unclosed = await hasUnclosedToolCall(TEST_DIR, TEST_SESSION, agentId)
    assert.equal(unclosed, true)
  })

  it('hasUnclosedToolCall returns false for closed legacy sequence', async () => {
    const agentId = 'agent-legacy02'

    await appendAgentLogEntry(TEST_DIR, TEST_SESSION, agentId, {
      timestamp: '2025-01-01T00:00:00.000Z',
      type: 'message',
      message: {
        role: 'assistant_tool_call',
        toolUseId: 'toolu_legacy_002',
        toolName: 'read_file',
        input: { file: 'test.txt' },
      },
    })
    await appendAgentLogEntry(TEST_DIR, TEST_SESSION, agentId, {
      timestamp: '2025-01-01T00:00:01.000Z',
      type: 'message',
      message: {
        role: 'tool_result',
        toolUseId: 'toolu_legacy_002',
        toolName: 'read_file',
        content: 'file contents',
        isError: false,
      },
    })

    const unclosed = await hasUnclosedToolCall(TEST_DIR, TEST_SESSION, agentId)
    assert.equal(unclosed, false)
  })
})
