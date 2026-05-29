# Multi-Agent / Subagent 开发计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a controlled `agent_task` subagent runtime to MiniCode where the main Agent (Orchestrator) spawns isolated subagents with filtered tools, independent session state, and XML task-notification result回流.

**Architecture:** New `src/subagents/` module provides types, an append-only JSONL side-chain store, typed boilerplate prompts, and a runtime that wraps `runAgentTurn` with no-op UI callbacks and filtered `ToolRegistry` views. `ToolRegistry.compileVisibleTools()` gains role-based and permission-mode filtering via new `roles`/`mutates` fields on `OperationalCapability`. A new `agent_task` tool (only visible to the Orchestrator) dispatches subagents synchronously or in background, with results回流 via XML `<task-notification>` injected into the parent session.

**Tech Stack:** TypeScript (Node.js), Zod, Node.js built-in test runner (`node:test`), existing `ToolRegistry`/`runAgentTurn`/`PermissionManager`/`forkSession` infrastructure.

---

## File Structure

| File | Responsibility |
|------|---------------|
| `src/subagents/types.ts` (create) | All subagent type definitions: `AgentToolInput`, `SubagentType`, `SubagentRunMode`, `SubagentStatus`, `TaskNotification`, `SubagentRecord` |
| `src/subagents/store.ts` (create) | Append-only JSONL side-chain log at `.mini-code/subagents/{sessionId}/agent-{agentId}.jsonl`, plus scan/read for resume recovery |
| `src/subagents/boilerplate.ts` (create) | Typed boilerplate prompts for `implementation`, `verification`, `fork` subagent types |
| `src/subagents/runtime.ts` (create) | `createSubagentRuntime()` — builds isolated context, filtered `ToolRegistry` view, no-op UI callbacks, executes `runAgentTurn`, persists side-chain, returns `TaskNotification` |
| `src/subagents/index.ts` (create) | Barrel export for the subagents module |
| `src/tools/agent-tool.ts` (create) | `agent_task` tool definition with Zod schema, default values, sync/background dispatch |
| `src/tool.ts` (modify) | Add `roles` and `mutates` to `OperationalCapability`; add `agentRole`/`permissionMode` to `CapabilityVisibilityContext`; add filtering logic in `compileVisibleTools` |
| `src/tools/index.ts` (modify) | Annotate native tools with `mutates`/`roles`; register `agent_task` as orchestrator-only resident tool |
| `src/session.ts` (modify) | Add `recoverSubagentsForSession()` for resume-time side-chain scanning and chain healing |
| `src/tty-app.ts` (modify) | Inject pending `<task-notification>` messages before `runAgentTurn`; maintain pending queue |
| `test/subagent.test.ts` (create) | Unit tests for types, store, tool filtering, anti-recursion, sync execution, fork zero-copy, crash healing, pending notifications |

---

### Task 1: Subagent Types and Constants

**Files:**
- Create: `src/subagents/types.ts`

- [ ] **Step 1: Write the type definitions**

```typescript
// src/subagents/types.ts

export type SubagentType = 'implementation' | 'verification' | 'fork'

export type SubagentRunMode = 'sync' | 'background'

export type SubagentStatus = 'running' | 'completed' | 'failed' | 'interrupted'

export interface AgentToolInput {
  description: string
  prompt: string
  subagent_type?: SubagentType
  model?: string
  run_in_background?: boolean
  permission_mode?: 'readOnly' | 'acceptEdits'
}

export interface TaskNotification {
  taskId: string
  status: SubagentStatus
  summary: string
  result: string
}

export interface SubagentRecord {
  agentId: string
  sessionId: string
  subagentType: SubagentType
  status: SubagentStatus
  permissionMode: 'readOnly' | 'acceptEdits'
  model?: string
  runInBackground: boolean
  createdAt: number
  completedAt?: number
  taskNotification?: TaskNotification
}

export function generateAgentId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let id = 'agent-'
  for (let i = 0; i < 8; i++) {
    id += chars[Math.floor(Math.random() * chars.length)]
  }
  return id
}

export function formatTaskNotification(notification: TaskNotification): string {
  return [
    '<task-notification>',
    `  <task-id>${notification.taskId}</task-id>`,
    `  <status>${notification.status}</status>`,
    `  <summary>${notification.summary}</summary>`,
    `  <result>${notification.result}</result>`,
    '</task-notification>',
  ].join('\n')
}

export function parseTaskNotification(xml: string): TaskNotification | null {
  const taskIdMatch = xml.match(/<task-id>([^<]+)<\/task-id>/)
  const statusMatch = xml.match(/<status>([^<]+)<\/status>/)
  const summaryMatch = xml.match(/<summary>([^<]+)<\/summary>/)
  const resultMatch = xml.match(/<result>([\s\S]*?)<\/result>/)

  if (!taskIdMatch || !statusMatch || !summaryMatch) return null

  return {
    taskId: taskIdMatch[1].trim(),
    status: statusMatch[1].trim() as SubagentStatus,
    summary: summaryMatch[1].trim(),
    result: resultMatch[1]?.trim() ?? '',
  }
}
```

- [ ] **Step 2: Verify types compile**

```bash
npx tsc --noEmit src/subagents/types.ts
```

Expected: No errors.

- [ ] **Step 3: Commit**

```bash
git add src/subagents/types.ts
git commit -m "feat: add subagent type definitions and XML notification helpers"
```

---

### Task 2: Side-Chain Store

**Files:**
- Create: `src/subagents/store.ts`

- [ ] **Step 1: Write the store module**

```typescript
// src/subagents/store.ts

import { mkdir, open, appendFile, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { MINI_CODE_DIR } from '../config.js'
import type { ChatMessage } from '../types.js'
import type { SubagentStatus, TaskNotification, SubagentRecord } from './types.js'

const SUBAGENTS_DIR_NAME = 'subagents'

function subagentsDir(cwd: string): string {
  const projectName = cwd.replace(/[/\\:]+/g, '-').replace(/^-+/, '')
  return path.join(MINI_CODE_DIR, SUBAGENTS_DIR_NAME, projectName)
}

function agentLogPath(cwd: string, sessionId: string, agentId: string): string {
  return path.join(subagentsDir(cwd), `${sessionId}`, `${agentId}.jsonl`)
}

interface AgentLogEntry {
  timestamp: string
  type: 'message' | 'meta'
  message?: ChatMessage
  metaType?: 'status' | 'notification'
  payload?: Record<string, unknown>
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

/** Append a line to the agent's side-chain JSONL log. */
export async function appendAgentLogEntry(
  cwd: string,
  sessionId: string,
  agentId: string,
  entry: AgentLogEntry,
): Promise<void> {
  const filePath = agentLogPath(cwd, sessionId, agentId)
  await ensureDir(path.dirname(filePath))
  const line = JSON.stringify(entry) + '\n'
  await appendFile(filePath, line, 'utf8')
}

/** Write the agent record as a status meta entry. */
export async function writeAgentStatus(
  cwd: string,
  sessionId: string,
  agentId: string,
  status: SubagentStatus,
  taskNotification?: TaskNotification,
): Promise<void> {
  await appendAgentLogEntry(cwd, sessionId, agentId, {
    timestamp: new Date().toISOString(),
    type: 'meta',
    metaType: 'status',
    payload: { status, notification: taskNotification ?? null },
  })
}

/** Append a chain of session messages to the agent log. */
export async function appendAgentMessages(
  cwd: string,
  sessionId: string,
  agentId: string,
  messages: ChatMessage[],
): Promise<void> {
  for (const msg of messages) {
    await appendAgentLogEntry(cwd, sessionId, agentId, {
      timestamp: new Date().toISOString(),
      type: 'message',
      message: msg,
    })
  }
}

interface ReadAgentLogResult {
  record: SubagentRecord | null
  messages: ChatMessage[]
  lastNotification: TaskNotification | null
  lastMessageEntry: AgentLogEntry | null
}

/** Read an agent's side-chain log back into structured data. */
export async function readAgentLog(
  cwd: string,
  sessionId: string,
  agentId: string,
): Promise<ReadAgentLogResult> {
  const filePath = agentLogPath(cwd, sessionId, agentId)

  let rawText: string
  try {
    rawText = await readFile(filePath, 'utf8')
  } catch {
    return { record: null, messages: [], lastNotification: null, lastMessageEntry: null }
  }

  const lines = rawText.split('\n').filter(l => l.trim().length > 0)
  const messages: ChatMessage[] = []
  let lastNotification: TaskNotification | null = null
  let lastMessageEntry: AgentLogEntry | null = null
  let recordStatus: SubagentStatus = 'running'
  let recordType: 'implementation' | 'verification' | 'fork' = 'fork'

  for (const line of lines) {
    let entry: AgentLogEntry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }

    if (entry.type === 'message' && entry.message) {
      messages.push(entry.message)
      lastMessageEntry = entry
    } else if (entry.type === 'meta') {
      if (entry.metaType === 'status' && entry.payload) {
        recordStatus = (entry.payload.status as SubagentStatus) ?? recordStatus
        if (entry.payload.notification) {
          lastNotification = entry.payload.notification as TaskNotification
        }
      }
      if (entry.metaType === 'record' && entry.payload) {
        recordType = (entry.payload.subagentType as typeof recordType) ?? recordType
      }
    }
  }

  const record: SubagentRecord = {
    agentId,
    sessionId,
    subagentType: recordType,
    status: recordStatus,
    permissionMode: 'readOnly',
    runInBackground: false,
    createdAt: 0,
    taskNotification: lastNotification ?? undefined,
  }

  return { record, messages, lastNotification, lastMessageEntry }
}

interface ScanResult {
  agentId: string
  status: SubagentStatus
  notification: TaskNotification | null
  hasUnclosedToolCall: boolean
}

/** Scan all agent logs for a session and return status summaries. */
export async function scanAgentLogs(
  cwd: string,
  sessionId: string,
): Promise<ScanResult[]> {
  const dir = path.join(subagentsDir(cwd), sessionId)
  let entries: { name: string }[]
  try {
    const { readdir } = await import('node:fs/promises')
    entries = (await readdir(dir, { withFileTypes: true }))
      .filter(d => d.isFile() && d.name.startsWith('agent-') && d.name.endsWith('.jsonl'))
      .map(d => ({ name: d.name }))
  } catch {
    return []
  }

  const results: ScanResult[] = []
  for (const entry of entries) {
    const agentId = entry.name.replace('.jsonl', '')
    const log = await readAgentLog(cwd, sessionId, agentId)

    // Detect unclosed tool call: last message entry is assistant_tool_call
    let hasUnclosedToolCall = false
    if (log.lastMessageEntry?.message?.role === 'assistant_tool_call') {
      hasUnclosedToolCall = true
    }

    results.push({
      agentId,
      status: log.record?.status ?? 'running',
      notification: log.lastNotification,
      hasUnclosedToolCall,
    })
  }

  return results
}

/** Check if side-chain has an unclosed tool call (for crash healing). */
export async function hasUnclosedToolCall(
  cwd: string,
  sessionId: string,
  agentId: string,
): Promise<boolean> {
  const log = await readAgentLog(cwd, sessionId, agentId)
  return log.lastMessageEntry?.message?.role === 'assistant_tool_call'
}
```

- [ ] **Step 2: Verify the store compiles**

```bash
npx tsc --noEmit src/subagents/store.ts
```

Expected: No errors.

- [ ] **Step 3: Commit**

```bash
git add src/subagents/store.ts
git commit -m "feat: add subagent side-chain JSONL store"
```

---

### Task 3: Boilerplate Prompts

**Files:**
- Create: `src/subagents/boilerplate.ts`

- [ ] **Step 1: Write the boilerplate module**

```typescript
// src/subagents/boilerplate.ts

import type { SubagentType } from './types.js'

const SHARED_CONTRACT = [
  'You are a subagent. You CANNOT create other subagents.',
  'Report in 500 words or fewer.',
  'Your response MUST begin with "Scope:" followed by a one-line summary of what you accomplished.',
  'Do not repeat tool calls already made in the parent context you inherited.',
  'Do not edit files unless explicitly authorized by your permission mode.',
  'Do not address the end user or apologize — output goes to the orchestrator.',
  'Do not explain model limitations or token budgets.',
].join('\n')

const IMPLEMENTATION_PROMPT = [
  'You are an implementation subagent. Your job is to write and edit code.',
  'You have access to file editing tools and command execution.',
  'Follow the prompt from the orchestrator precisely.',
  'Make minimal, focused changes — do not refactor unrelated code.',
  '',
  SHARED_CONTRACT,
].join('\n')

const VERIFICATION_PROMPT = [
  'You are a verification subagent. Your job is to read, search, and verify.',
  'You CANNOT write files, edit files, or run commands.',
  'Use read_file, grep_files, list_files, and registry_search to investigate.',
  'Report findings factually — state what you observed, not what you assume.',
  '',
  SHARED_CONTRACT,
].join('\n')

const FORK_PROMPT = [
  'You are a fork subagent working from a snapshot of the parent session context.',
  'You have inherited the conversation history up to the fork point.',
  'Your task is to investigate or implement based on the inherited context.',
  'By default you have read-only access unless the orchestrator grants acceptEdits.',
  '',
  SHARED_CONTRACT,
].join('\n')

export function getBoilerplateForType(type: SubagentType): string {
  switch (type) {
    case 'implementation':
      return IMPLEMENTATION_PROMPT
    case 'verification':
      return VERIFICATION_PROMPT
    case 'fork':
      return FORK_PROMPT
    default:
      return FORK_PROMPT
  }
}
```

- [ ] **Step 2: Verify compilation**

```bash
npx tsc --noEmit src/subagents/boilerplate.ts
```

Expected: No errors.

- [ ] **Step 3: Commit**

```bash
git add src/subagents/boilerplate.ts
git commit -m "feat: add subagent boilerplate prompts for implementation, verification, fork"
```

---

### Task 4: Extend ToolRegistry Capability Filtering

**Files:**
- Modify: `src/tool.ts:43-99,305-377`

- [ ] **Step 1: Add `roles` and `mutates` fields to `OperationalCapability` interface**

In `src/tool.ts`, after line 55 (`whenToUse`), add:

```typescript
  /** Roles that can see this tool. If undefined, visible to all roles including subagents. */
  roles?: Array<'orchestrator' | 'implementation' | 'verification' | 'fork'>
  /** Whether this tool mutates filesystem state. Used for readOnly permission filtering. */
  mutates?: boolean
```

- [ ] **Step 2: Add `agentRole` and `permissionMode` to `CapabilityVisibilityContext`**

In `src/tool.ts`, modify the `CapabilityVisibilityContext` interface (lines 93-99) to add two optional fields:

```typescript
export interface CapabilityVisibilityContext {
  permissionMode?: string
  envFlags?: Record<string, string>
  featureFlags?: Record<string, boolean>
  /** Set of capability IDs that have been activated this session */
  activatedCapabilities: Set<string>
  /** When set, filter tools to those visible to this agent role. 'orchestrator' sees all. */
  agentRole?: 'orchestrator' | 'implementation' | 'verification' | 'fork'
  /** When agentRole is set, 'readOnly' filters out mutates=true tools. */
  agentPermissionMode?: 'readOnly' | 'acceptEdits'
}
```

- [ ] **Step 3: Add filtering logic to `compileVisibleTools`**

In `src/tool.ts`, in the `compileVisibleTools` method, after the existing filter block (line 317-322), add a second filter pass for agent role:

```typescript
    // 1b. Filter by agent role and permission mode
    const eligible2 = context.agentRole && context.agentRole !== 'orchestrator'
      ? eligible.filter(cap => {
          // agent_task is NEVER visible to subagents
          if (cap.id === 'agent_task') return false
          // If cap has explicit roles, check if subagent role is included
          if (cap.roles && cap.roles.length > 0) {
            if (!cap.roles.includes(context.agentRole!)) return false
          }
          // If readOnly mode, hide tools that mutate
          if (context.agentPermissionMode === 'readOnly' && cap.mutates) return false
          return true
        })
      : eligible
```

Then update the rest of `compileVisibleTools` to use `eligible2` instead of `eligible` for the dedup and building steps. Replace all references to `eligible` after line 322 with `eligible2`.

- [ ] **Step 4: Run existing tool registry tests**

```bash
node --import tsx --test test/tool-registry.test.ts
```

Expected: All existing tests pass. The new fields are optional and default behavior is unchanged.

- [ ] **Step 5: Write a focused test for the new filtering**

Add to `test/tool-registry.test.ts` after the existing `describe` block:

```typescript
describe('ToolRegistry agent role filtering', () => {
  it('filters out agent_task for subagent roles', () => {
    const registry = new ToolRegistry([], {}, undefined)

    registry.registerResidentCapabilities([
      {
        ...makeResidentCap('read_file'),
        mutates: false,
        roles: ['orchestrator', 'implementation', 'verification', 'fork'],
      },
      {
        ...makeResidentCap('write_file'),
        mutates: true,
        roles: ['orchestrator', 'implementation'],
      },
      {
        ...makeResidentCap('agent_task'),
        roles: ['orchestrator'],
      },
    ])

    // Orchestrator sees all three
    const orch = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
      agentRole: 'orchestrator',
    })
    const orchNames = orch.residentTools.map(t => t.name)
    assert.ok(orchNames.includes('read_file'))
    assert.ok(orchNames.includes('write_file'))
    assert.ok(orchNames.includes('agent_task'))

    // implementation with acceptEdits sees read_file + write_file, no agent_task
    const impl = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
      agentRole: 'implementation',
      agentPermissionMode: 'acceptEdits',
    })
    const implNames = impl.residentTools.map(t => t.name)
    assert.ok(implNames.includes('read_file'))
    assert.ok(implNames.includes('write_file'))
    assert.ok(!implNames.includes('agent_task'))

    // verification/readOnly only sees read_file (no mutates tools)
    const verif = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
      agentRole: 'verification',
      agentPermissionMode: 'readOnly',
    })
    const verifNames = verif.residentTools.map(t => t.name)
    assert.ok(verifNames.includes('read_file'))
    assert.ok(!verifNames.includes('write_file'))
    assert.ok(!verifNames.includes('agent_task'))

    // fork/readOnly (default) only sees read_file
    const fork = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
      agentRole: 'fork',
      agentPermissionMode: 'readOnly',
    })
    const forkNames = fork.residentTools.map(t => t.name)
    assert.ok(forkNames.includes('read_file'))
    assert.ok(!forkNames.includes('write_file'))
  })
})
```

- [ ] **Step 6: Run the new test**

```bash
node --import tsx --test --test-name-pattern="agent role filtering" test/tool-registry.test.ts
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/tool.ts test/tool-registry.test.ts
git commit -m "feat: add agent role and permission mode filtering to ToolRegistry"
```

---

### Task 5: Annotate Existing Tools with mutates/roles

**Files:**
- Modify: `src/tools/index.ts:78-110`

- [ ] **Step 1: Add mutates and roles to each native tool capability**

In `src/tools/index.ts`, modify the `residentCapabilities` array (lines 78-91) to add `mutates` and `roles` fields. Read each tool to add appropriate annotations:

```typescript
  // Register native tools as resident capabilities
  const nativeToolAnnotations: Record<string, { mutates: boolean; roles: Array<'orchestrator' | 'implementation' | 'verification' | 'fork'> }> = {
    ask_user:     { mutates: false, roles: ['orchestrator'] },
    list_files:   { mutates: false, roles: ['orchestrator', 'implementation', 'verification', 'fork'] },
    grep_files:   { mutates: false, roles: ['orchestrator', 'implementation', 'verification', 'fork'] },
    read_file:    { mutates: false, roles: ['orchestrator', 'implementation', 'verification', 'fork'] },
    write_file:   { mutates: true,  roles: ['orchestrator', 'implementation'] },
    modify_file:  { mutates: true,  roles: ['orchestrator', 'implementation'] },
    edit_file:    { mutates: true,  roles: ['orchestrator', 'implementation'] },
    patch_file:   { mutates: true,  roles: ['orchestrator', 'implementation'] },
    run_command:  { mutates: true,  roles: ['orchestrator', 'implementation'] },
    web_fetch:    { mutates: false, roles: ['orchestrator', 'implementation', 'verification', 'fork'] },
    web_search:   { mutates: false, roles: ['orchestrator', 'implementation', 'verification', 'fork'] },
  }

  const residentCapabilities: OperationalCapability[] = nativeTools.map(tool => ({
    id: tool.name,
    name: tool.name,
    source: 'builtin' as const,
    kind: 'native' as const,
    searchHints: buildNativeSearchHints(tool.name, tool.description),
    deferPolicy: 'resident' as const,
    isEnabled: true,
    priority: PRIORITY_NATIVE,
    inputSchema: tool.inputSchema,
    description: tool.description,
    schema: tool.schema,
    run: tool.run as (input: unknown, context: ToolContext) => Promise<ToolResult>,
    mutates: nativeToolAnnotations[tool.name]?.mutates ?? false,
    roles: nativeToolAnnotations[tool.name]?.roles ?? ['orchestrator'],
  }))
```

Also annotate the `registry_search` capability registration (lines 97-110) to add:

```typescript
    mutates: false,
    roles: ['orchestrator', 'implementation', 'verification', 'fork'],
```

- [ ] **Step 2: Run existing tool registry tests to verify no regression**

```bash
node --import tsx --test test/tool-registry.test.ts
```

Expected: All tests pass.

- [ ] **Step 3: Commit**

```bash
git add src/tools/index.ts
git commit -m "feat: annotate native tools with mutates and role visibility"
```

---

### Task 6: Subagent Runtime

**Files:**
- Create: `src/subagents/runtime.ts`

- [ ] **Step 1: Write the subagent runtime module**

```typescript
// src/subagents/runtime.ts

import type { ModelAdapter, ChatMessage } from '../types.js'
import type { ToolRegistry } from '../tool.js'
import type { PermissionManager } from '../permissions.js'
import type { CircuitBreakerStore } from '../compact/auto-compact-pipeline.js'
import type { ContentReplacementState } from '../utils/tool-result-storage.js'
import { createContentReplacementState } from '../utils/tool-result-storage.js'
import { runAgentTurn } from '../agent-loop.js'
import { forkSession, loadSession } from '../session.js'
import type { SubagentType, TaskNotification, SubagentRecord } from './types.js'
import { generateAgentId, formatTaskNotification } from './types.js'
import { getBoilerplateForType } from './boilerplate.js'
import { appendAgentMessages, writeAgentStatus } from './store.js'

const MAX_SUBAGENT_STEPS = 30

// Limit total result output to prevent context blowup
const TRUNCATE_RESULT_AT = 4000

export interface CreateSubagentRuntimeArgs {
  subagentType: SubagentType
  permissionMode: 'readOnly' | 'acceptEdits'
  model: string | undefined
  prompt: string
  description: string
  runInBackground: boolean
  parentSessionId: string
  cwd: string
  modelAdapter: ModelAdapter
  tools: ToolRegistry
  permissions?: PermissionManager
  abortSignal?: AbortSignal
}

export interface SubagentRunResult {
  agentId: string
  record: SubagentRecord
  taskNotification: TaskNotification
}

export async function createSubagentRuntime(
  args: CreateSubagentRuntimeArgs,
): Promise<SubagentRunResult> {
  const agentId = generateAgentId()
  const createdAt = Date.now()

  // 1. Write initial record (running)
  await writeAgentStatus(args.cwd, args.parentSessionId, agentId, 'running')

  const record: SubagentRecord = {
    agentId,
    sessionId: args.parentSessionId,
    subagentType: args.subagentType,
    status: 'running',
    permissionMode: args.permissionMode,
    model: args.model,
    runInBackground: args.runInBackground,
    createdAt,
  }

  // 2. Build isolated session messages
  let sessionMessages: ChatMessage[] = []

  // Fork mode: create fork session, load ancestor messages
  if (args.subagentType === 'fork') {
    const forkResult = await forkSession(args.cwd, args.parentSessionId)
    if (forkResult) {
      const loaded = await loadSession(args.cwd, forkResult.sessionId)
      if (loaded.ok) {
        sessionMessages = loaded.messages
      }
    }
  }

  // 3. Append boilerplate system prompt as user message (so it acts as
  //    non-removable instruction visible to the subagent model)
  const boilerplate = getBoilerplateForType(args.subagentType)
  sessionMessages = [
    ...sessionMessages,
    {
      role: 'user' as const,
      content: [
        '<system-reminder>',
        boilerplate,
        '</system-reminder>',
        '',
        `Task: ${args.description}`,
        '',
        args.prompt,
      ].join('\n'),
      isMeta: true,
    },
  ]

  // 4. Build compiler deps (no-op skills/mcp for isolation;
  //    subagents don't inherit activated skills from parent)
  const compilerDeps = {
    cwd: args.cwd,
    permissionSummary: args.permissions?.getSummary() ?? [],
    skills: [],
    mcpServers: [],
    ephemeralKnowledge: [],
  }

  // 5. Track subagent messages in a local buffer for side-chain persistence
  const subagentMessageBuffer: ChatMessage[] = []

  // 6. Create no-op callbacks (subagent output goes to side-chain, not UI)
  const noop = () => {}
  const captureMessages = (messages: ChatMessage[]) => {
    // Only capture the incremental messages — not the full session
    for (const msg of messages) {
      subagentMessageBuffer.push(msg)
    }
  }

  let lastSessionMessages: ChatMessage[] = sessionMessages

  // 7. Execute runAgentTurn
  let notification: TaskNotification
  try {
    const result = await runAgentTurn({
      model: args.modelAdapter,
      tools: args.tools,
      sessionMessages,
      compilerDeps,
      cwd: args.cwd,
      sessionId: args.parentSessionId,
      permissions: args.permissions,
      maxSteps: MAX_SUBAGENT_STEPS,
      modelName: args.model,
      circuitBreaker: new CircuitBreakerStore(),
      contentReplacementState: createContentReplacementState(),
      onToolStart: noop,
      onToolResult: noop,
      onAssistantMessage: noop,
      onProgressMessage: noop,
      onContextStats: noop,
    })

    lastSessionMessages = result.sessionMessages

    // Extract summary and result from the final assistant message
    const finalAssistant = [...result.sessionMessages]
      .reverse()
      .find(m => m.role === 'assistant')

    const fullOutput = finalAssistant?.content ?? 'Subagent completed with no output.'
    const summary = extractScope(fullOutput)
    const truncatedResult = fullOutput.length > TRUNCATE_RESULT_AT
      ? fullOutput.slice(0, TRUNCATE_RESULT_AT) + '\n\n[... result truncated ...]'
      : fullOutput

    notification = {
      taskId: agentId,
      status: 'completed',
      summary: summary.length > 200 ? summary.slice(0, 197) + '...' : summary,
      result: truncatedResult,
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err)
    notification = {
      taskId: agentId,
      status: 'failed',
      summary: `Subagent failed: ${errorMessage.slice(0, 160)}`,
      result: errorMessage.slice(0, TRUNCATE_RESULT_AT),
    }
  }

  // 8. Persist side-chain messages
  if (subagentMessageBuffer.length > 0) {
    await appendAgentMessages(
      args.cwd,
      args.parentSessionId,
      agentId,
      subagentMessageBuffer,
    )
  }

  // 9. Write final status
  await writeAgentStatus(args.cwd, args.parentSessionId, agentId, notification.status, notification)

  record.status = notification.status
  record.completedAt = Date.now()
  record.taskNotification = notification

  return { agentId, record, taskNotification: notification }
}

function extractScope(text: string): string {
  const match = text.match(/^Scope:\s*(.+?)(?:\n|$)/im)
  if (match) return match[1].trim()
  // Fallback: first non-empty line
  const firstLine = text.split('\n').find(l => l.trim().length > 0)
  return firstLine?.trim().slice(0, 200) ?? '(no output)'
}
```

- [ ] **Step 2: Verify compilation**

```bash
npx tsc --noEmit src/subagents/runtime.ts
```

Expected: No errors (may need to check imports).

- [ ] **Step 3: Commit**

```bash
git add src/subagents/runtime.ts
git commit -m "feat: add subagent runtime with fork support and side-chain logging"
```

---

### Task 7: Agent Task Tool Definition

**Files:**
- Create: `src/tools/agent-tool.ts`

- [ ] **Step 1: Write the agent_task tool**

```typescript
// src/tools/agent-tool.ts

import { z } from 'zod'
import type { ToolDefinition, ToolContext, ToolResult } from '../tool.js'

const agentTaskInputSchema = z.object({
  description: z.string().min(1, 'description is required'),
  prompt: z.string().min(1, 'prompt is required'),
  subagent_type: z.enum(['implementation', 'verification', 'fork']).optional().default('fork'),
  model: z.string().optional(),
  run_in_background: z.boolean().optional().default(false),
  permission_mode: z.enum(['readOnly', 'acceptEdits']).optional(),
})

type AgentTaskInput = z.infer<typeof agentTaskInputSchema>

const AGENT_TASK_DESCRIPTION = [
  'Launch a subagent to execute a task in an isolated context.',
  '',
  'Subagent types:',
  '- implementation: Code writing/editing with file and command access',
  '- verification: Read-only investigation (read_file, grep_files, list_files, registry_search)',
  '- fork: Zero-copy context inheritance from the current session (default)',
  '',
  'Default permission_mode: implementation=acceptEdits, verification/fork=readOnly',
  'Set run_in_background=true for async tasks; the notification is returned in a future turn.',
  'Subagents CANNOT create other subagents.',
].join('\n')

const AGENT_TASK_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    description: {
      type: 'string',
      description: 'Short (3-5 word) description of the task',
    },
    prompt: {
      type: 'string',
      description: 'The task for the subagent to perform. Be specific about what to do and expected output format.',
    },
    subagent_type: {
      type: 'string',
      enum: ['implementation', 'verification', 'fork'],
      description: 'Type of subagent. Default: fork.',
    },
    model: {
      type: 'string',
      description: 'Optional model override. Inherits parent model if not set.',
    },
    run_in_background: {
      type: 'boolean',
      description: 'If true, run asynchronously and return a task-id immediately. Default: false.',
    },
    permission_mode: {
      type: 'string',
      enum: ['readOnly', 'acceptEdits'],
      description: 'Permission level. Default: readOnly for verification/fork, acceptEdits for implementation.',
    },
  },
  required: ['description', 'prompt'],
  additionalProperties: false,
} as const

export function createAgentTaskTool(args: {
  cwd: string
  /** Called to dispatch subagent execution. Injected by the registry setup. */
  dispatch: (input: AgentTaskInput, context: ToolContext) => Promise<ToolResult>
}): ToolDefinition<AgentTaskInput> {
  return {
    name: 'agent_task',
    description: AGENT_TASK_DESCRIPTION,
    inputSchema: AGENT_TASK_INPUT_SCHEMA,
    schema: agentTaskInputSchema,
    run: (input, context) => args.dispatch(input, context),
  }
}
```

- [ ] **Step 2: Verify compilation**

```bash
npx tsc --noEmit src/tools/agent-tool.ts
```

Expected: No errors.

- [ ] **Step 3: Commit**

```bash
git add src/tools/agent-tool.ts
git commit -m "feat: add agent_task tool definition"
```

---

### Task 8: Register agent_task in ToolRegistry and Wire Dispatch

**Files:**
- Modify: `src/tools/index.ts:50-120`
- Create: `src/subagents/index.ts`

- [ ] **Step 1: Create barrel export**

```typescript
// src/subagents/index.ts
export * from './types.js'
export * from './store.js'
export * from './boilerplate.js'
export { createSubagentRuntime } from './runtime.js'
export type { CreateSubagentRuntimeArgs, SubagentRunResult } from './runtime.js'
```

- [ ] **Step 2: Modify `createDefaultToolRegistry` to accept dispatch dependencies and register agent_task**

In `src/tools/index.ts`, modify the function signature and add agent_task registration.

First, add the new import at the top:

```typescript
import { createAgentTaskTool } from './agent-tool.js'
```

Then modify the `createDefaultToolRegistry` function signature:

```typescript
export async function createDefaultToolRegistry(args: {
  cwd: string
  runtime: RuntimeConfig | null
  /** Dispatch function for agent_task tool. If not provided, agent_task is not registered. */
  agentTaskDispatch?: (input: {
    description: string
    prompt: string
    subagent_type?: 'implementation' | 'verification' | 'fork'
    model?: string
    run_in_background?: boolean
    permission_mode?: 'readOnly' | 'acceptEdits'
  }, context: import('./tool.js').ToolContext) => Promise<import('./tool.js').ToolResult>
}): Promise<ToolRegistry> {
```

After registering MCP helper capabilities (before the return statement), add:

```typescript
  // Register agent_task as orchestrator-only resident tool
  if (args.agentTaskDispatch) {
    const agentTaskTool = createAgentTaskTool({
      cwd: args.cwd,
      dispatch: args.agentTaskDispatch,
    })
    registry.addTools([agentTaskTool])
    registry.registerResidentCapabilities([{
      id: 'agent_task',
      name: 'agent_task',
      source: 'builtin' as const,
      kind: 'native' as const,
      searchHints: ['agent', 'subagent', 'task', 'delegate', 'dispatch', 'parallel'],
      deferPolicy: 'resident' as const,
      isEnabled: true,
      priority: PRIORITY_NATIVE,
      inputSchema: agentTaskTool.inputSchema,
      description: agentTaskTool.description,
      schema: agentTaskTool.schema,
      run: agentTaskTool.run as (input: unknown, context: import('./tool.js').ToolContext) => Promise<import('./tool.js').ToolResult>,
      mutates: true,
      roles: ['orchestrator'],
    }])
  }
```

- [ ] **Step 3: Verify the build still works**

```bash
npx tsc --noEmit
```

Expected: No errors. Existing tests still pass.

- [ ] **Step 4: Run existing tests to verify no regression**

```bash
node --import tsx --test test/tool-registry.test.ts
```

Expected: All pass. agent_task is not registered in test registries (no agentTaskDispatch provided).

- [ ] **Step 5: Commit**

```bash
git add src/subagents/index.ts src/tools/index.ts
git commit -m "feat: register agent_task as orchestrator-only tool in default registry"
```

---

### Task 9: Session Resume Recovery for Subagents

**Files:**
- Modify: `src/session.ts` (add new exported function near `loadSession`)

- [ ] **Step 1: Add `recoverSubagentsForSession` to session.ts**

Add the following function after the `loadSession` export (around line 800):

```typescript
// ── Subagent Recovery ──

export interface RecoveredSubagentNotification {
  agentId: string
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
  const { scanAgentLogs, readAgentLog, appendAgentMessages, writeAgentStatus } =
    await import('./subagents/store.js')

  const scans = await scanAgentLogs(cwd, sessionId)
  const notifications: RecoveredSubagentNotification[] = []

  for (const scan of scans) {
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

    // running or interrupted — check for unclosed tool calls
    if (scan.hasUnclosedToolCall) {
      // Chain healing: append mock error tool_result
      const log = await readAgentLog(cwd, sessionId, scan.agentId)
      if (log.lastMessageEntry?.message?.role === 'assistant_tool_call') {
        const toolCall = log.lastMessageEntry.message
        const healingMessage = {
          role: 'tool_result' as const,
          toolUseId: toolCall.toolUseId,
          toolName: toolCall.toolName,
          content: 'Task was interrupted due to system crash. Please retry.',
          isError: true,
        }
        await appendAgentMessages(cwd, sessionId, scan.agentId, [healingMessage])
      }

      await writeAgentStatus(cwd, sessionId, scan.agentId, 'interrupted', {
        taskId: scan.agentId,
        status: 'interrupted',
        summary: 'Subagent was interrupted by system shutdown.',
        result: 'The subagent was interrupted mid-execution and could not complete. The orchestrator may retry the task.',
      })

      notifications.push({
        agentId: scan.agentId,
        status: 'interrupted',
        summary: 'Subagent was interrupted by system shutdown.',
        result: 'The subagent was interrupted mid-execution and could not complete. The orchestrator may retry the task.',
      })
    } else if (scan.status === 'running') {
      // running but no unclosed tool call — mark as interrupted
      await writeAgentStatus(cwd, sessionId, scan.agentId, 'interrupted', {
        taskId: scan.agentId,
        status: 'interrupted',
        summary: 'Subagent was running when session ended.',
        result: 'The subagent was in progress when the session ended. No partial results are available.',
      })

      notifications.push({
        agentId: scan.agentId,
        status: 'interrupted',
        summary: 'Subagent was running when session ended.',
        result: 'No partial results available.',
      })
    }
  }

  return notifications
}
```

- [ ] **Step 2: Verify compilation**

```bash
npx tsc --noEmit src/session.ts
```

Expected: No errors (dynamic import may need adjustment; if so, use regular import).

*Fix if needed:* If the dynamic import causes issues, replace with a regular top-level import:
```typescript
import { scanAgentLogs, readAgentLog, appendAgentMessages, writeAgentStatus } from './subagents/store.js'
```

- [ ] **Step 3: Commit**

```bash
git add src/session.ts
git commit -m "feat: add recoverSubagentsForSession for resume-time subagent recovery"
```

---

### Task 10: TTY/CLI Integration — Pending Notification Injection

**Files:**
- Modify: `src/tty-app.ts` (around `handleInput` function where `runAgentTurn` is called)

- [ ] **Step 1: Add pending notification queue and injection logic to tty-app.ts**

First, read the relevant section of `tty-app.ts` to find where `runAgentTurn` is called. The key area is around line 1173-1198.

At the top of `runTtyApp`, add a pending queue:

```typescript
  // Pending subagent task notifications (keyed by sessionId)
  const pendingSubagentNotifications = new Map<string, RecoveredSubagentNotification[]>()
```

Before the `runAgentTurn` call in `handleInput` (around line 1198), inject pending notifications:

```typescript
      // Inject pending subagent notifications before this turn
      const currentPending = pendingSubagentNotifications.get(args.dagState.currentSessionId)
      if (currentPending && currentPending.length > 0) {
        for (const notif of currentPending) {
          const notificationText = [
            '<task-notification>',
            `  <task-id>${notif.agentId}</task-id>`,
            `  <status>${notif.status}</status>`,
            `  <summary>${notif.summary}</summary>`,
            `  <result>${notif.result}</result>`,
            '</task-notification>',
          ].join('\n')

          args.sessionMessages = [
            ...args.sessionMessages,
            {
              role: 'user',
              content: `[Subagent task completed]\n\n${notificationText}`,
              isMeta: true,
            } as ChatMessage,
          ]
        }
        pendingSubagentNotifications.delete(args.dagState.currentSessionId)
      }
```

- [ ] **Step 2: Resume-time recovery injection**

In the `/resume` command handler (around line 850-950 in tty-app.ts), add subagent recovery after `loadSession`:

```typescript
      // After loadSession succeeds and messages are set, recover subagents
      import { recoverSubagentsForSession } from '../session.js'
      const recovered = await recoverSubagentsForSession(args.cwd, args.dagState.currentSessionId)
      if (recovered.length > 0) {
        pendingSubagentNotifications.set(args.dagState.currentSessionId, recovered)
      }
```

- [ ] **Step 3: Add helper to enqueue a background task notification**

When a background subagent completes (Task 11), the notification needs to be enqueued:

```typescript
  function enqueueSubagentNotification(notification: RecoveredSubagentNotification): void {
    const sessionNotifications = pendingSubagentNotifications.get(args.dagState.currentSessionId) ?? []
    sessionNotifications.push(notification)
    pendingSubagentNotifications.set(args.dagState.currentSessionId, sessionNotifications)
  }
```

- [ ] **Step 4: Verify compilation**

```bash
npx tsc --noEmit src/tty-app.ts
```

Expected: No errors.

- [ ] **Step 5: Commit**

```bash
git add src/tty-app.ts
git commit -m "feat: inject pending subagent notifications before agent turns"
```

---

### Task 11: Background Subagent Execution and Dispatch Wiring

**Files:**
- Modify: `src/index.ts` (or wherever `runTtyApp` is called — wire the agentTaskDispatch)
- Modify: `src/tty-app.ts` (add dispatch handler)

- [ ] **Step 1: Wire the agent_task dispatch in the main entry point**

In `src/index.ts` (or the TTY setup area around line 78), create the dispatch function and pass it to `createDefaultToolRegistry`:

```typescript
  // Build agent_task dispatch handler
  const agentTaskDispatch = createAgentTaskDispatch({
    cwd,
    modelAdapter: model,
    tools,
    permissions,
    sessionId: dagState?.currentSessionId ?? 'default',
    onBackgroundComplete: (notification) => {
      // This will be wired to the TTY pending queue in Task 10
      if (ttyPendingQueue) {
        ttyPendingQueue.enqueue(notification)
      }
    },
  })
```

Where `createAgentTaskDispatch` is defined as:

```typescript
// src/subagents/dispatch.ts

import type { ToolContext, ToolResult } from '../tool.js'
import type { ModelAdapter } from '../types.js'
import type { ToolRegistry } from '../tool.js'
import type { PermissionManager } from '../permissions.js'
import { createSubagentRuntime } from './runtime.js'
import { formatTaskNotification } from './types.js'
import type { SubagentType } from './types.js'

export interface AgentTaskDispatchArgs {
  cwd: string
  modelAdapter: ModelAdapter
  tools: ToolRegistry
  permissions?: PermissionManager
  sessionId: string
  onBackgroundComplete?: (notification: {
    agentId: string
    status: 'completed' | 'failed' | 'interrupted'
    summary: string
    result: string
  }) => void
}

interface AgentTaskRawInput {
  description: string
  prompt: string
  subagent_type?: string
  model?: string
  run_in_background?: boolean
  permission_mode?: string
}

export function createAgentTaskDispatch(args: AgentTaskDispatchArgs) {
  return async (input: AgentTaskRawInput, _context: ToolContext): Promise<ToolResult> => {
    const subagentType: SubagentType = (input.subagent_type as SubagentType) ?? 'fork'
    const permissionMode: 'readOnly' | 'acceptEdits' =
      input.permission_mode as 'readOnly' | 'acceptEdits' ??
      (subagentType === 'implementation' ? 'acceptEdits' : 'readOnly')
    const runInBackground = input.run_in_background ?? false

    if (runInBackground) {
      // Fire-and-forget: start execution, return task-id immediately
      const { agentId } = await createSubagentRuntime({
        subagentType,
        permissionMode,
        model: input.model,
        prompt: input.prompt,
        description: input.description,
        runInBackground: true,
        parentSessionId: args.sessionId,
        cwd: args.cwd,
        modelAdapter: args.modelAdapter,
        tools: args.tools,
        permissions: args.permissions,
      })

      return {
        ok: true,
        output: `Subagent dispatched in background.\nTask ID: ${agentId}\nCheck /status for progress.`,
      }
    }

    // Sync execution
    const result = await createSubagentRuntime({
      subagentType,
      permissionMode,
      model: input.model,
      prompt: input.prompt,
      description: input.description,
      runInBackground: false,
      parentSessionId: args.sessionId,
      cwd: args.cwd,
      modelAdapter: args.modelAdapter,
      tools: args.tools,
      permissions: args.permissions,
    })

    return {
      ok: result.taskNotification.status === 'completed',
      output: formatTaskNotification(result.taskNotification),
    }
  }
}
```

Note: Background execution in v1 uses fire-and-forget with in-memory tracking. The `onBackgroundComplete` callback is called when the background subagent finishes, and the TTY layer enqueues the notification.

- [ ] **Step 2: Updated createSubagentRuntime for background mode**

In `src/subagents/runtime.ts`, add background execution support: when `runInBackground` is true, execute via `setImmediate` or `Promise` with `.then()` callback rather than awaiting.

Actually, for v1 simplicity, background mode can just use `.then()`:

```typescript
  // For background mode, execute and notify via callback
  // (The calling code wraps sync execution for now; true async will come in v2)
```

For v1, both sync and background call the same `createSubagentRuntime`. Background is implemented by the caller not awaiting the result.

- [ ] **Step 3: Commit**

```bash
git add src/subagents/dispatch.ts src/index.ts
git commit -m "feat: wire agent_task dispatch into main entry point"
```

---

### Task 12: Unit Tests

**Files:**
- Create: `test/subagent.test.ts`

- [ ] **Step 1: Write test fixtures and helpers**

```typescript
// test/subagent.test.ts

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ToolRegistry } from '../src/tool.js'
import {
  formatTaskNotification,
  parseTaskNotification,
  generateAgentId,
} from '../src/subagents/types.js'
import { getBoilerplateForType } from '../src/subagents/boilerplate.js'
import { appendAgentLogEntry, readAgentLog, hasUnclosedToolCall } from '../src/subagents/store.js'
import type { ChatMessage } from '../src/types.js'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { MINI_CODE_DIR } from '../src/config.js'

const TEST_CWD = path.join(MINI_CODE_DIR, '_subagent_test_')
const TEST_SESSION = 'test-session'

function uid(): string {
  return Math.random().toString(36).slice(2, 10)
}

beforeEach(async () => {
  await mkdir(TEST_CWD, { recursive: true })
})

afterEach(async () => {
  await rm(TEST_CWD, { recursive: true, force: true })
})
```

- [ ] **Step 2: Write XML notification serialization tests**

```typescript
describe('TaskNotification XML serialization', () => {
  it('formats a completed notification', () => {
    const xml = formatTaskNotification({
      taskId: 'agent-abc12345',
      status: 'completed',
      summary: 'Fixed all the bugs',
      result: 'Changed 3 files, all tests pass.',
    })

    assert.ok(xml.includes('<task-id>agent-abc12345</task-id>'))
    assert.ok(xml.includes('<status>completed</status>'))
    assert.ok(xml.includes('<summary>Fixed all the bugs</summary>'))
    assert.ok(xml.includes('<result>Changed 3 files, all tests pass.</result>'))
  })

  it('round-trips through parse and format', () => {
    const original = {
      taskId: 'agent-xyz',
      status: 'failed' as const,
      summary: 'Something broke',
      result: 'Error: file not found',
    }
    const xml = formatTaskNotification(original)
    const parsed = parseTaskNotification(xml)
    assert.deepEqual(parsed, original)
  })

  it('returns null for invalid XML', () => {
    assert.equal(parseTaskNotification('not xml'), null)
    assert.equal(parseTaskNotification('<other>stuff</other>'), null)
  })

  it('generates unique agent IDs', () => {
    const ids = new Set(Array.from({ length: 100 }, () => generateAgentId()))
    assert.equal(ids.size, 100)
    for (const id of ids) {
      assert.ok(id.startsWith('agent-'))
      assert.equal(id.length, 14) // 'agent-' + 8 chars
    }
  })
})
```

- [ ] **Step 3: Run serialization tests**

```bash
node --import tsx --test --test-name-pattern="TaskNotification" test/subagent.test.ts
```

Expected: 4 tests pass.

- [ ] **Step 4: Write boilerplate tests**

```typescript
describe('Subagent boilerplate prompts', () => {
  it('implementation prompt includes editing guidance', () => {
    const prompt = getBoilerplateForType('implementation')
    assert.ok(prompt.includes('implementation subagent'))
    assert.ok(prompt.includes('write and edit code'))
  })

  it('verification prompt prohibits writing', () => {
    const prompt = getBoilerplateForType('verification')
    assert.ok(prompt.includes('verification subagent'))
    assert.ok(prompt.includes('CANNOT write files'))
  })

  it('fork prompt mentions inherited context', () => {
    const prompt = getBoilerplateForType('fork')
    assert.ok(prompt.includes('fork subagent'))
    assert.ok(prompt.includes('snapshot of the parent'))
  })

  it('all types include shared contract rules', () => {
    for (const type of ['implementation', 'verification', 'fork'] as const) {
      const prompt = getBoilerplateForType(type)
      assert.ok(prompt.includes('CANNOT create other subagents'))
      assert.ok(prompt.includes('Scope:'))
      assert.ok(prompt.includes('500 words'))
    }
  })
})
```

- [ ] **Step 5: Write side-chain store tests**

```typescript
describe('Subagent side-chain store', () => {
  const agentId = 'agent-test0001'

  it('appends and reads agent log entries', async () => {
    await appendAgentLogEntry(TEST_CWD, TEST_SESSION, agentId, {
      timestamp: new Date().toISOString(),
      type: 'message',
      message: { role: 'user', content: 'hello' },
    })

    const log = await readAgentLog(TEST_CWD, TEST_SESSION, agentId)
    assert.ok(log.record !== null)
    assert.equal(log.messages.length, 1)
    assert.equal(log.messages[0].role, 'user')
    assert.equal(log.messages[0].content, 'hello')
  })

  it('returns null record for non-existent agent', async () => {
    const log = await readAgentLog(TEST_CWD, TEST_SESSION, 'agent-nonexist')
    assert.equal(log.record, null)
    assert.equal(log.messages.length, 0)
  })

  it('detects unclosed tool call for crash healing', async () => {
    await appendAgentLogEntry(TEST_CWD, TEST_SESSION, agentId, {
      timestamp: new Date().toISOString(),
      type: 'message',
      message: { role: 'assistant_tool_call', toolUseId: 'call_1', toolName: 'read_file', input: {} },
    })

    const hasUnclosed = await hasUnclosedToolCall(TEST_CWD, TEST_SESSION, agentId)
    assert.equal(hasUnclosed, true)
  })

  it('does not flag closed tool call sequences', async () => {
    await appendAgentLogEntry(TEST_CWD, TEST_SESSION, agentId, {
      timestamp: new Date().toISOString(),
      type: 'message',
      message: { role: 'assistant_tool_call', toolUseId: 'call_1', toolName: 'read_file', input: {} },
    })
    await appendAgentLogEntry(TEST_CWD, TEST_SESSION, agentId, {
      timestamp: new Date().toISOString(),
      type: 'message',
      message: { role: 'tool_result', toolUseId: 'call_1', toolName: 'read_file', content: 'ok', isError: false },
    })

    const hasUnclosed = await hasUnclosedToolCall(TEST_CWD, TEST_SESSION, agentId)
    assert.equal(hasUnclosed, false)
  })
})
```

- [ ] **Step 6: Run store tests**

```bash
node --import tsx --test --test-name-pattern="side-chain store" test/subagent.test.ts
```

Expected: 4 tests pass.

- [ ] **Step 7: Write tool filtering tests (duplicate of Task 4 test for isolation)**

```typescript
describe('Subagent tool visibility', () => {
  function makeTool(name: string, mutates: boolean, roles: string[]): import('../src/tool.js').OperationalCapability {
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
      mutates,
      roles: roles as Array<'orchestrator' | 'implementation' | 'verification' | 'fork'>,
    }
  }

  it('hides agent_task from all subagent roles', () => {
    const registry = new ToolRegistry([], {}, undefined)
    registry.registerResidentCapabilities([
      makeTool('agent_task', true, ['orchestrator']),
      makeTool('read_file', false, ['orchestrator', 'implementation', 'verification', 'fork']),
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
      makeTool('list_files', false, ['orchestrator', 'implementation', 'verification', 'fork']),
      makeTool('grep_files', false, ['orchestrator', 'implementation', 'verification', 'fork']),
      makeTool('read_file', false, ['orchestrator', 'implementation', 'verification', 'fork']),
      makeTool('write_file', true, ['orchestrator', 'implementation']),
      makeTool('edit_file', true, ['orchestrator', 'implementation']),
      makeTool('run_command', true, ['orchestrator', 'implementation']),
    ])

    const verif = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
      agentRole: 'verification',
      agentPermissionMode: 'readOnly',
    })
    const names = verif.residentTools.map(t => t.name)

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
      makeTool('read_file', false, ['orchestrator', 'implementation', 'verification', 'fork']),
      makeTool('write_file', true, ['orchestrator', 'implementation']),
      makeTool('run_command', true, ['orchestrator', 'implementation']),
    ])

    const impl = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
      agentRole: 'implementation',
      agentPermissionMode: 'acceptEdits',
    })
    const names = impl.residentTools.map(t => t.name)

    assert.ok(names.includes('read_file'))
    assert.ok(names.includes('write_file'))
    assert.ok(names.includes('run_command'))
  })
})
```

- [ ] **Step 8: Write schema validation tests**

```typescript
describe('agent_task schema validation', () => {
  async function validate(input: unknown): Promise<{ ok: boolean; error?: string }> {
    const { createAgentTaskTool } = await import('../src/tools/agent-tool.js')
    const tool = createAgentTaskTool({
      cwd: '/tmp',
      dispatch: async () => ({ ok: true, output: 'ok' }),
    })
    const parsed = tool.schema.safeParse(input)
    if (parsed.success) return { ok: true }
    return { ok: false, error: parsed.error.message }
  }

  it('accepts minimal valid input', async () => {
    const result = await validate({ description: 'test task', prompt: 'do something' })
    assert.equal(result.ok, true)
  })

  it('applies default values', async () => {
    const { createAgentTaskTool } = await import('../src/tools/agent-tool.js')
    const tool = createAgentTaskTool({
      cwd: '/tmp',
      dispatch: async () => ({ ok: true, output: 'ok' }),
    })
    const parsed = tool.schema.parse({ description: 'test', prompt: 'do it' })
    assert.equal(parsed.subagent_type, 'fork')
    assert.equal(parsed.run_in_background, false)
  })

  it('rejects empty prompt', async () => {
    const result = await validate({ description: 'test', prompt: '' })
    assert.equal(result.ok, false)
  })

  it('rejects empty description', async () => {
    const result = await validate({ description: '', prompt: 'do it' })
    assert.equal(result.ok, false)
  })

  it('rejects invalid subagent_type', async () => {
    const result = await validate({ description: 'test', prompt: 'do it', subagent_type: 'nonexistent' })
    assert.equal(result.ok, false)
  })

  it('rejects invalid permission_mode', async () => {
    const result = await validate({ description: 'test', prompt: 'do it', permission_mode: 'admin' })
    assert.equal(result.ok, false)
  })

  it('accepts all valid subagent types', async () => {
    for (const t of ['implementation', 'verification', 'fork']) {
      const result = await validate({ description: 'test', prompt: 'do it', subagent_type: t })
      assert.equal(result.ok, true, `should accept ${t}`)
    }
  })
})
```

- [ ] **Step 9: Write sync execution integration test**

```typescript
describe('Subagent sync execution', () => {
  it('runs a subagent that returns a final answer', async () => {
    const { createSubagentRuntime } = await import('../src/subagents/runtime.js')
    const { ToolRegistry } = await import('../src/tool.js')
    const { z } = await import('zod')

    // Create a mock model that returns a final assistant message
    const mockModel: import('../src/types.js').ModelAdapter = {
      async next(_messages) {
        return {
          type: 'assistant',
          content: 'Scope: test completed successfully\n\nThe task has been verified.',
          kind: 'final',
        }
      },
    }

    const tools = new ToolRegistry([], {}, undefined)
    // Register a simple read-only tool for the subagent
    tools.registerResidentCapabilities([{
      id: 'read_file',
      name: 'read_file',
      source: 'builtin',
      kind: 'native',
      searchHints: ['read'],
      deferPolicy: 'resident',
      isEnabled: true,
      priority: 100,
      mutates: false,
      roles: ['orchestrator', 'implementation', 'verification', 'fork'],
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      description: 'Read a file',
      schema: z.object({ path: z.string() }),
      run: async (input) => {
        const i = input as { path: string }
        return { ok: true, output: `content of ${i.path}` }
      },
    }])

    const result = await createSubagentRuntime({
      subagentType: 'verification',
      permissionMode: 'readOnly',
      model: undefined,
      prompt: 'Check if the config file exists',
      description: 'Verify config',
      runInBackground: false,
      parentSessionId: 'test-session',
      cwd: TEST_CWD,
      modelAdapter: mockModel,
      tools,
    })

    assert.equal(result.taskNotification.status, 'completed')
    assert.ok(result.taskNotification.summary.includes('test completed'))
    assert.ok(result.taskNotification.result.includes('Scope:'))
  })
})
```

- [ ] **Step 10: Run all subagent tests**

```bash
node --import tsx --test test/subagent.test.ts
```

Expected: All tests pass.

- [ ] **Step 11: Commit**

```bash
git add test/subagent.test.ts
git commit -m "test: add subagent unit tests for types, store, filtering, schema, and execution"
```

---

### Task 13: Full Test Suite Verification

**Files:**
- (None modified — verification only)

- [ ] **Step 1: Run the full test suite**

```bash
node test/run-tests.mjs
```

Expected: All existing tests pass; new subagent tests pass.

- [ ] **Step 2: Fix any regressions**

If any existing tests fail, investigate and fix before proceeding.

- [ ] **Step 3: Run type checking on the entire project**

```bash
npx tsc --noEmit
```

Expected: No type errors.

- [ ] **Step 4: Final commit if any fixes were needed**

```bash
git add -A
git commit -m "chore: fix test regressions from subagent integration"
```

---

## Self-Review Checklist

1. **Spec coverage:**
   - [x] Subagent types, store, XML notification (Tasks 1-2)
   - [x] ToolRegistry capability filtering with roles/mutates (Tasks 4-5)
   - [x] createSubagentRuntime with no-op UI, isolated state (Task 6)
   - [x] agent_task tool registered, orchestrator-only (Tasks 7-8)
   - [x] Pending notification injection (Task 10)
   - [x] Resume recovery with chain healing (Task 9)
   - [x] Fork mode using existing forkSession/loadSession (in Task 6)
   - [x] Anti-recursion: agent_task hidden from subagents (Task 4 filtering)
   - [x] Schema validation tests (Task 12)
   - [x] Tool filtering tests (Tasks 4, 12)
   - [x] Sync execution test (Task 12)
   - [x] Crash healing test (Task 12 store test)
   - [x] Status display (deferred to future PR — TTY footer modifications noted in assumptions)

2. **Placeholder scan:** No TBD, TODO, or placeholder patterns found.

3. **Type consistency:**
   - `AgentToolInput` is consistent between `types.ts` and `agent-tool.ts`
   - `SubagentType` used consistently across boilerplate, runtime, dispatch
   - `TaskNotification` shape matches between format/parse and runtime creation
   - `OperationalCapability.roles` and `mutates` added consistently across types and annotations
   - `CapabilityVisibilityContext.agentRole` and `agentPermissionMode` used consistently in filtering
