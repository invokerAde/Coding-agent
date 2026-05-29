# Subagent Runtime 完整性修复计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Complete the v1 subagent runtime with abort chains, background task registry, notification consumption dedup, XML escaping, and DAG-level side-chain logs for reliable crash recovery.

**Architecture:** Incremental fixes to the existing `src/subagents/` module. `agent-loop.ts` gains `abortSignal` support. `types.ts` and `store.ts` gain XML escaping, consumed markers, and DAG entry format. New `background-registry.ts` tracks background tasks in memory. `runtime.ts` wires abort, DAG entries, and registry updates. `session.ts` and `tty-app.ts` gain consumed-marker logic and `/status` display.

**Tech Stack:** TypeScript (Node.js), Zod, node:test

---

### Task 1: XML Escaping in types.ts

**Files:**
- Modify: `src/subagents/types.ts`

Add XML escape/unescape to `formatTaskNotification` and `parseTaskNotification`.

Add at the top:
```typescript
function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function unescapeXml(s: string): string {
  return s
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
}
```

Then update `formatTaskNotification` to escape all fields, and `parseTaskNotification` to unescape them.

---

### Task 2: notification_consumed Marker in store.ts

**Files:**
- Modify: `src/subagents/store.ts`

1. Add `'notification_consumed'` to `AgentLogEntry.metaType` union
2. Add `markAgentNotificationConsumed(cwd, sessionId, agentId)` — writes a meta entry with `metaType: 'notification_consumed'`
3. Update `readAgentLog` to track whether a `notification_consumed` entry exists (add `consumed: boolean` to `ReadAgentLogResult`)
4. Update `scanAgentLogs` to include `consumed` in `ScanResult`

---

### Task 3: DAG-Level Side-Chain Entries

**Files:**
- Modify: `src/subagents/store.ts`
- Modify: `src/subagents/types.ts`

1. Add `DagSideChainEntry` interface to types.ts with fields: `uuid`, `parentUuid`, `turnId`, `role`, `message`, `timestamp`
2. Add `appendDagEntry(cwd, sessionId, agentId, entry: DagSideChainEntry)` to store.ts
3. Add `readDagEntries(cwd, sessionId, agentId)` — reads DAG entries, returns `{ entries: DagSideChainEntry[], lastEntry }`
4. Update `readAgentLog` to also parse DAG entries (backward compat with old bare ChatMessage entries)
5. Add `lastUnclosedDagEntry(cwd, sessionId, agentId)` — returns last entry if it's an unclosed tool_call

---

### Task 4: Background Task Registry

**Files:**
- Create: `src/subagents/background-registry.ts`

```typescript
interface BackgroundSubagentTask {
  agentId: string
  sessionId: string
  description: string
  subagentType: SubagentType
  permissionMode: 'readOnly' | 'acceptEdits'
  status: SubagentStatus
  startedAt: number
  completedAt?: number
  notification?: TaskNotification
}

class BackgroundRegistry {
  private tasks = new Map<string, BackgroundSubagentTask>()
  register(task): void
  update(agentId, status, notification?): void
  get(agentId): BackgroundSubagentTask | undefined
  listBySession(sessionId): BackgroundSubagentTask[]
  summaryBySession(sessionId): { running, completed, failed, interrupted, recent }
}
```

Export singleton or factory.

---

### Task 5: AbortSignal Support in agent-loop.ts

**Files:**
- Modify: `src/agent-loop.ts`

1. Add `abortSignal?: AbortSignal` to `runAgentTurn` args
2. In the for-loop (line 175), add: `if (args.abortSignal?.aborted) break` at the top of each iteration
3. Before `args.model.next(modelMessages)` (line 255), check abort
4. Before tool execution (line 421), check abort
5. On abort, return a partial result with status indicating interruption

---

### Task 6: Update runtime.ts with Abort + Registry + DAG Entries

**Files:**
- Modify: `src/subagents/runtime.ts`

1. Add `parentAbortSignal?: AbortSignal` to `CreateSubagentRuntimeArgs`
2. Create internal `AbortController` linked to parent signal
3. Pass `abortSignal: controller.signal` to `runAgentTurn`
4. On parent abort: catch, write `interrupted` status, return interrupted notification
5. Call `BackgroundRegistry.register()` on start, `update()` on completion/failure/interruption
6. Use `appendDagEntry()` for real-time side-chain persistence via `onTurnPlanEntryPersisted`-style callback

---

### Task 7: Dispatch.ts — Real agentId for Background

**Files:**
- Modify: `src/subagents/dispatch.ts`

1. Import `generateAgentId` from types.ts
2. For background mode: generate `agentId` before calling `createSubagentRuntime`, return it in output
3. Accept `agentId` in `createSubagentRuntime` args (optional, auto-generated if not provided)
4. Register in BackgroundRegistry before fire-and-forget
5. Remove `generateTaskId()` — use real agentId

---

### Task 8: Session Recovery — Skip Consumed + DAG Healing

**Files:**
- Modify: `src/session.ts`

1. In `recoverSubagentsForSession`: skip agents where `scan.consumed === true`
2. For healing: use `lastUnclosedDagEntry()` to get DAG-level unclosed tool_call, append mock error tool_result with proper DAG parentUuid linkage

---

### Task 9: TTY — Consumed Marking + /status

**Files:**
- Modify: `src/tty-app.ts`

1. After injecting recovered/pending notifications, call `markAgentNotificationConsumed` for each
2. Add `/status` command handler that displays BackgroundRegistry summary
3. Import BackgroundRegistry

---

### Task 10: Unit Tests

**Files:**
- Modify: `test/subagent.test.ts`

Add tests:
- XML escape/unescape round-trip with special chars
- notification_consumed: marked notifications not returned by recovery scan
- DAG entry append/read round-trip
- BackgroundRegistry register/update/summary
- Abort: parent signal abort produces interrupted notification

---

### Task 11: Full Suite Verification

Run full test suite, fix any regressions.
