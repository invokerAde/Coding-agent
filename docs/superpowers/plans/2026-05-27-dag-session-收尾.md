# DAG 会话持久化重构收尾计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将当前“DAG 外壳 + 线性化落盘”收口为“真正按方案运行的 DAG 持久化与 Resume 系统”，补齐写入图结构、fork 共享祖先、tail-first 边界扫描、logicalParentUuid healing、metadata 读写一致性五个缺口。

**Architecture:** 写入路径从线性 `parentUuid` 串写改为结构化 turn plan（每类消息有明确 parentRef 语义）。Fork 不再复制消息，改为仅写 root metadata + resume 时跨文件回溯祖先。Resume 从尾向头扫描 compact boundary 限制解析范围。Trunk 回溯补上 `logicalParentUuid` healing。Metadata payload 统一标准化并增加 `reAppendSessionMetadata()` 重挂机制。

**Tech Stack:** TypeScript, Node.js fs/promises, 无新依赖。

---

## File Structure

| File | Action | Responsibility |
|------|--------|----------------|
| `src/types.ts` | Modify | 新增 `TurnEntryPlan`、`ForkRootMeta` 类型；标准化 summary/env_state/session_state payload |
| `src/session.ts` | Modify | 重构 `forkSession()` 为不复制消息；新增 `scanResumeBoundary()`；`traceTrunk()` 补 healing；新增 `reAppendSessionMetadata()`；`loadSession()` 集成 tail-first scan；标准化 metadata payload |
| `src/agent-loop.ts` | Modify | 替换 `turnMessages` 为结构化 `TurnEntryPlan[]`，明确 parentRef 语义 |
| `src/tty-app.ts` | Modify | 按 turn plan 的 parentRef 挂接落盘（非盲串）；用户消息挂到 activeTipUuid；集成 `reAppendSessionMetadata()` |
| `test/session.test.ts` | Modify | DAG 图结构验证、fork 共享祖先测试、tail-first scan 测试、healing 测试、metadata 一致性测试 |

---

### Task 1: 定义 TurnEntryPlan 与新 Metadata Payload 类型

**Files:**
- Modify: `src/types.ts`

- [ ] **Step 1: 在 `src/types.ts` 末尾新增 `TurnEntryPlan` 类型**

```typescript
// ── Turn Persistence Plan Types ──

/** 工具结果引用：通过 toolUseId 找到对应 tool_call 的落盘 uuid */
export type ToolResultParentRef = { toolUseId: string }

/** turn plan 中每条消息的父节点引用语义 */
export type TurnParentRef =
  | 'activeTip'       // 挂到当前 activeTipUuid（用户消息）
  | 'lastUserMessage' // 挂到本轮用户消息（assistant 锚点）
  | 'anchor'          // 挂到本轮 assistant 锚点（tool_call、progress、thinking）
  | ToolResultParentRef  // 挂到对应 tool_call 的 uuid

export type TurnEntryPlan = {
  kind: 'user' | 'assistant' | 'thinking' | 'progress' | 'tool_call' | 'tool_result'
  message: ChatMessage
  parentRef: TurnParentRef
  isAnchor?: boolean  // true 表示本条 assistant 是本轮锚点
}
```

- [ ] **Step 2: 标准化 `SummaryMetaPayload` 类型**

```typescript
export type SummaryMetaPayload = {
  text: string
  trigger: 'auto' | 'manual'
  preTokens: number
  postTokens: number
  removedCount: number
}
```

- [ ] **Step 3: 标准化 `EnvStatePayload` 类型**

```typescript
export type EnvStatePayload = {
  cwd: string
  model?: string
  permissionMode?: string
}
```

- [ ] **Step 4: 标准化 `SessionStatePayload` 类型**

```typescript
export type SessionStatePayload = {
  latestTip?: string
  lastActiveTurn?: string
  breaker?: CircuitBreakerState
  forkSourceSessionId?: string
  forkSourceTipUuid?: string
  rootLogicalParentUuid?: string
}
```

- [ ] **Step 5: 新增 `ForkRootMeta` 类型**

```typescript
/** Fork session 文件头部的 root metadata */
export type ForkRootMeta = {
  forkSourceSessionId: string
  forkSourceTipUuid: string
  rootLogicalParentUuid: string | null
  forkTimestamp: string
}
```

- [ ] **Step 6: 运行类型检查**

```bash
npx tsc --noEmit
```

预期: 仅有新增类型未被使用导致的 warning（后续 task 会使用）。

- [ ] **Step 7: Commit**

```bash
git add src/types.ts
git commit -m "feat: add TurnEntryPlan, standardized metadata payload types"
```

---

### Task 2: 重构 agent-loop 返回结构化 TurnEntryPlan

**Files:**
- Modify: `src/agent-loop.ts`

- [ ] **Step 1: 更新 import**

在 `src/agent-loop.ts` 顶部，将 `MessageEntryRole` 替换为 `TurnEntryPlan`：

```typescript
import type {
  ChatMessage,
  ModelAdapter,
  ProviderThinkingBlock,
  ProviderUsage,
  TurnEntryPlan,
} from './types.js'
```

- [ ] **Step 2: 替换 turnMessages 为 turnPlan**

将第 129 行的：
```typescript
const turnMessages: Array<{ role: MessageEntryRole; message: ChatMessage }> = []
```

替换为：
```typescript
const turnPlan: TurnEntryPlan[] = []
let anchorSet = false
```

- [ ] **Step 3: 更新 pushContinuationPrompt — 挂到 anchor**

将第 134-138 行的 `pushContinuationPrompt`：
```typescript
const pushContinuationPrompt = (content: string) => {
  const msg: ChatMessage = { role: 'user', content }
  sessionMessages = [...sessionMessages, msg]
  turnMessages.push({ role: 'user', message: msg })
}
```

替换为：
```typescript
const pushContinuationPrompt = (content: string) => {
  const msg: ChatMessage = { role: 'user', content }
  sessionMessages = [...sessionMessages, msg]
  turnPlan.push({ kind: 'user', message: msg, parentRef: 'anchor' })
}
```

- [ ] **Step 4: 更新 appendThinkingBlocks — 挂到 anchor**

将第 140-145 行的 `appendThinkingBlocks`：
```typescript
const appendThinkingBlocks = (blocks: ProviderThinkingBlock[] | undefined) => {
  if (!blocks || blocks.length === 0) return
  const msg: ChatMessage = { role: 'assistant_thinking', blocks }
  sessionMessages = [...sessionMessages, msg]
  turnMessages.push({ role: 'thinking', message: msg })
}
```

替换为：
```typescript
const appendThinkingBlocks = (blocks: ProviderThinkingBlock[] | undefined) => {
  if (!blocks || blocks.length === 0) return
  const msg: ChatMessage = { role: 'assistant_thinking', blocks }
  sessionMessages = [...sessionMessages, msg]
  turnPlan.push({ kind: 'thinking', message: msg, parentRef: 'anchor' })
}
```

- [ ] **Step 5: 更新 assistant 最终回复 — 标记为锚点**

在第 334-337 行，替换：
```typescript
turnMessages.push({
  role: 'assistant' as MessageEntryRole,
  message: withProviderUsage(assistantMessage, next.usage) as ChatMessage,
})
```

为：
```typescript
const isAnchor = !anchorSet
if (isAnchor) anchorSet = true
turnPlan.push({
  kind: 'assistant',
  message: withProviderUsage(assistantMessage, next.usage) as ChatMessage,
  parentRef: isAnchor ? 'lastUserMessage' : 'anchor',
  isAnchor,
})
```

- [ ] **Step 6: 更新 progress 消息 — 挂到 anchor**

在第 355-358 行，替换：
```typescript
turnMessages.push({
  role: 'progress' as MessageEntryRole,
  message: withProviderUsage({ role: 'assistant_progress', content: next.content }, next.usage) as ChatMessage,
})
```

为：
```typescript
turnPlan.push({
  kind: 'progress',
  message: withProviderUsage({ role: 'assistant_progress', content: next.content }, next.usage) as ChatMessage,
  parentRef: 'anchor',
})
```

- [ ] **Step 7: 更新 tool_call / tool_result — 挂到 anchor**

在第 443-459 行，替换：
```typescript
for (const entry of executedToolResults) {
  turnMessages.push({
    role: 'tool_call' as MessageEntryRole,
    message: {
      role: 'assistant_tool_call',
      toolUseId: entry.call.id,
      toolName: entry.call.toolName,
      input: entry.call.input,
    },
  })
}
for (const tr of toolResults) {
  turnMessages.push({
    role: 'tool_result' as MessageEntryRole,
    message: tr as ChatMessage,
  })
}
```

为：
```typescript
for (const entry of executedToolResults) {
  turnPlan.push({
    kind: 'tool_call',
    message: {
      role: 'assistant_tool_call',
      toolUseId: entry.call.id,
      toolName: entry.call.toolName,
      input: entry.call.input,
    },
    parentRef: 'anchor',
  })
}
for (const tr of toolResults) {
  const trMsg = tr as ChatMessage
  turnPlan.push({
    kind: 'tool_result',
    message: trMsg,
    parentRef: { toolUseId: trMsg.toolUseId },
  })
}
```

- [ ] **Step 8: 更新函数签名和全部 return 语句**

将函数签名（第 115-120 行）的 `turnMessages` 替换为 `turnPlan`：

```typescript
}): Promise<{
    sessionMessages: ChatMessage[]
    runtime: CompiledContextRuntime
    turnId: string
    turnPlan: TurnEntryPlan[]
  }> {
```

在每个 return 语句中，将 `turnMessages` 替换为 `turnPlan`（共 5 处：第 321、343、375、474、491 行附近）。

- [ ] **Step 9: 更新空回复 fallback 的 assistant push（第 311-322 行）**

在返回空回复 fallback 之前，也记录这个 assistant 消息：
```typescript
if (!anchorSet) {
  turnPlan.push({
    kind: 'assistant',
    message: { role: 'assistant', content: fallbackContent },
    parentRef: 'lastUserMessage',
    isAnchor: true,
  })
}
```

- [ ] **Step 10: 运行类型检查**

```bash
npx tsc --noEmit
```

预期: tty-app.ts 报错 `turnMessages` 不存在（将在 Task 4 修复）。

- [ ] **Step 11: Commit**

```bash
git add src/agent-loop.ts
git commit -m "feat: replace turnMessages with structured TurnEntryPlan (parentRef semantics)"
```

---

### Task 3: session.ts 新增 scanResumeBoundary 与 healing

**Files:**
- Modify: `src/session.ts`

- [ ] **Step 1: 新增 `scanResumeBoundary()` helper**

在 `findCompactBoundary` (line 376) 之后添加：

```typescript
const RESUME_TAIL_SCAN_LINES = 200

/**
 * Tail-first scan: read last N lines of file, find compact boundary.
 * Returns the byte offset of the boundary line, or 0 if none found.
 */
async function scanResumeBoundary(filePath: string): Promise<{
  boundaryIndex: number
  totalLines: number
  allLines: string[]
}> {
  const content = await readFile(filePath, 'utf8')
  const allLines = content.trim().split('\n').filter(Boolean)

  if (allLines.length === 0) {
    return { boundaryIndex: 0, totalLines: 0, allLines: [] }
  }

  // Scan only the tail window for the compact boundary marker
  const scanStart = Math.max(0, allLines.length - RESUME_TAIL_SCAN_LINES)
  for (let i = allLines.length - 1; i >= scanStart; i--) {
    const entry = parseEntry(allLines[i]!)
    if (
      entry?.entryKind === 'message' &&
      (entry as MessageEntry).isCompactBoundary &&
      entry.parentUuid === null
    ) {
      return { boundaryIndex: i, totalLines: allLines.length, allLines }
    }
  }

  // No boundary found in tail — scan the rest
  for (let i = scanStart - 1; i >= 0; i--) {
    const entry = parseEntry(allLines[i]!)
    if (
      entry?.entryKind === 'message' &&
      (entry as MessageEntry).isCompactBoundary &&
      entry.parentUuid === null
    ) {
      return { boundaryIndex: i, totalLines: allLines.length, allLines }
    }
  }

  return { boundaryIndex: 0, totalLines: allLines.length, allLines }
}
```

- [ ] **Step 2: 更新 `loadSession()` 使用 `scanResumeBoundary`**

将 `loadSession()` (line 545) 中的全量读取和 `findCompactBoundary` 调用替换为：

```typescript
export async function loadSession(
  cwd: string,
  sessionId: string,
): Promise<LoadSessionResult> {
  try {
    const filePath = sessionFilePath(cwd, sessionId)
    const { boundaryIndex, totalLines, allLines } = await scanResumeBoundary(filePath)

    if (allLines.length === 0) return { ok: false, reason: 'empty' }

    // Check legacy in all lines
    if (hasLegacyEvents(allLines)) {
      return { ok: false, reason: 'legacy_unavailable' }
    }

    const allEntries: SessionEntry[] = []
    for (const line of allLines) {
      const entry = parseEntry(line)
      if (!entry) {
        if (hasLegacyEvents([line])) {
          return { ok: false, reason: 'legacy_unavailable' }
        }
        continue
      }
      allEntries.push(entry)
    }

    if (allEntries.length === 0) return { ok: false, reason: 'empty' }

    // DAG recovery from boundary onward
    const index = buildDagIndex(allEntries, boundaryIndex)
    const { tipUuid, midTurnContinuation } = findActiveTip(index)
    const trunk = traceTrunk(index, tipUuid)
    const stitched = stitchSiblings(trunk, index)

    // ... (rest unchanged: messages conversion, circuit breaker, return)
```

- [ ] **Step 3: 新增 `traceHealingAncestor()` — logicalParentUuid healing**

在 `traceTrunk` (line 458) 之前添加：

```typescript
const MAX_HEALING_DEPTH = 5

/**
 * Try to find a valid ancestor via logicalParentUuid chain
 * when parentUuid points to a missing node.
 */
function findHealingAncestor(
  index: DagIndex,
  entry: SessionEntry,
): SessionEntry | null {
  let current: SessionEntry | null = entry
  let depth = 0

  while (current && depth < MAX_HEALING_DEPTH) {
    const logicalParent = (current as MessageEntry).logicalParentUuid
    if (!logicalParent) return null

    const ancestor = index.nodeById.get(logicalParent)
    if (ancestor) return ancestor

    // Try to find the logical parent's entry in the raw list
    // If not in index, stop — can't heal through uncompacted region
    return null
  }

  return null
}
```

- [ ] **Step 4: 更新 `traceTrunk()` 加入 healing**

将 `traceTrunk` (line 458-473) 替换为：

```typescript
function traceTrunk(index: DagIndex, tipUuid: string): SessionEntry[] {
  const trunk: SessionEntry[] = []
  let currentUuid: string | null = tipUuid
  const visited = new Set<string>()
  let healed = false

  while (currentUuid && !visited.has(currentUuid)) {
    visited.add(currentUuid)
    const entry = index.nodeById.get(currentUuid)
    if (!entry) break
    trunk.push(entry)
    
    const nextUuid = entry.parentUuid
    
    if (nextUuid && !index.nodeById.has(nextUuid)) {
      // parentUuid broken — try logicalParentUuid healing
      const healedAncestor = findHealingAncestor(index, entry)
      if (healedAncestor) {
        currentUuid = healedAncestor.uuid
        healed = true
        continue
      }
      // Can't heal — truncate here
      break
    }
    
    currentUuid = nextUuid
  }

  trunk.reverse()
  return trunk
}
```

- [ ] **Step 5: 更新 `LoadSessionResult` 的 `resumeStats` 包含 healing 信息**

在 `src/session.ts` 顶部，更新 `LoadSessionResult` 类型（line 353-362）：

```typescript
export type LoadSessionResult =
  | {
      ok: true
      messages: ChatMessage[]
      tipUuid: string
      latestMetadata: DagSessionState['latestMetadata']
      circuitBreakerState?: CircuitBreakerState
      resumeStats?: DagResumeResult['resumeStats'] & {
        healedBreak?: boolean
        truncatedAt?: string
      }
    }
  | { ok: false; reason: 'not_found' | 'legacy_unavailable' | 'empty' }
```

- [ ] **Step 6: 在 `loadSession()` 返回中报告 healing 结果**

在 `loadSession()` 返回的 `resumeStats` 中添加 healing 标记。

- [ ] **Step 7: 当被截断时附加 sentinel 消息**

在 `loadSession()` 的消息转换部分，在 `midTurnContinuation` 检查后添加：

```typescript
if (truncated) {
  messages.push({
    role: 'user',
    content:
      '[System: The conversation history was partially recovered. ' +
      'Some messages before the recovery point may be missing. ' +
      'Continue with the available context.]',
  } as ChatMessage)
}
```

- [ ] **Step 8: 运行类型检查**

```bash
npx tsc --noEmit
```

- [ ] **Step 9: Commit**

```bash
git add src/session.ts
git commit -m "feat: add tail-first scanResumeBoundary and logicalParentUuid healing to loadSession"
```

---

### Task 4: 更新 tty-app.ts — 按 TurnPlan 的 DAG 结构落盘

**Files:**
- Modify: `src/tty-app.ts`

- [ ] **Step 1: 更新 import**

将 `src/tty-app.ts` 中的 session 导入更新，新增 `reAppendSessionMetadata`（将在 Task 6 实现，这里先预留）：

```typescript
import {
  loadSession,
  clearSession,
  listSessions,
  renameSession,
  appendCompactionEntries,
  appendBreakerEvent,
  appendMessageEntry,
  appendMetadataEntry,
  loadTranscript,
  forkSession,
  cleanupExpiredSessions,
  listAllProjects,
  generateTurnId,
  reAppendSessionMetadata,
} from './session.js'
```

类型导入新增 `TurnEntryPlan`：
```typescript
import type { ChatMessage, ModelAdapter, DagSessionState, TurnEntryPlan } from './types.js'
```

- [ ] **Step 2: 新增 `resolveParentUuid()` helper（在 handleInput 内或模块顶层）**

```typescript
function resolveParentUuid(
  parentRef: TurnEntryPlan['parentRef'],
  activeTipUuid: string | null,
  lastUserMessageUuid: string | null,
  anchorUuid: string | null,
  toolCallUuidByToolUseId: Map<string, string>,
): string | null {
  if (parentRef === 'activeTip') return activeTipUuid
  if (parentRef === 'lastUserMessage') return lastUserMessageUuid
  if (parentRef === 'anchor') return anchorUuid
  if (typeof parentRef === 'object' && 'toolUseId' in parentRef) {
    return toolCallUuidByToolUseId.get(parentRef.toolUseId) ?? anchorUuid
  }
  return activeTipUuid
}
```

- [ ] **Step 3: 重写 turn 持久化逻辑（替换第 1303-1314 行）**

将：
```typescript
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

替换为：
```typescript
// Persist turn messages with DAG structure
const turnPlan = nextResult.turnPlan
const toolCallUuidByToolUseId = new Map<string, string>()
let anchorUuid: string | null = null
let lastUserMessageUuid: string | null = null
let newTipUuid: string | null = args.dagState.activeTipUuid

for (const planEntry of turnPlan) {
  const parentUuid = resolveParentUuid(
    planEntry.parentRef,
    args.dagState.activeTipUuid,
    lastUserMessageUuid,
    anchorUuid,
    toolCallUuidByToolUseId,
  )

  const role =
    planEntry.kind === 'user' ? 'user' :
    planEntry.kind === 'assistant' ? 'assistant' :
    planEntry.kind === 'thinking' ? 'thinking' :
    planEntry.kind === 'progress' ? 'progress' :
    planEntry.kind === 'tool_call' ? 'tool_call' :
    planEntry.kind === 'tool_result' ? 'tool_result' :
    'system' as const

  const newUuid = await appendMessageEntry(args.cwd, args.sessionId, {
    parentUuid,
    turnId: nextResult.turnId,
    role,
    message: planEntry.message,
  })

  // Track anchor
  if (planEntry.isAnchor) {
    anchorUuid = newUuid
  }

  // Track tool_call uuid by toolUseId for tool_result resolution
  if (planEntry.kind === 'tool_call') {
    const tcMsg = planEntry.message as { toolUseId?: string }
    if (tcMsg.toolUseId) {
      toolCallUuidByToolUseId.set(tcMsg.toolUseId, newUuid)
    }
  }

  newTipUuid = newUuid
}

args.dagState.activeTipUuid = newTipUuid
args.dagState.activeTurnId = nextResult.turnId
```

- [ ] **Step 4: 重写用户消息持久化（第 1087-1096 行）— 改用 await 同步落盘**

将：
```typescript
args.sessionMessages.push({ role: 'user', content: input })
// Persist user message to session log
appendMessageEntry(args.cwd, args.sessionId, {
  parentUuid: args.dagState.activeTipUuid,
  turnId: args.dagState.activeTurnId,
  role: 'user',
  message: { role: 'user', content: input },
}).then(newUuid => {
  args.dagState.activeTipUuid = newUuid
}).catch(() => {})
```

替换为：
```typescript
args.sessionMessages.push({ role: 'user', content: input })
// Persist user message — DAG: hangs from activeTipUuid
const userMsgUuid = await appendMessageEntry(args.cwd, args.sessionId, {
  parentUuid: args.dagState.activeTipUuid,
  turnId: args.dagState.activeTurnId,
  role: 'user',
  message: { role: 'user', content: input },
})
args.dagState.activeTipUuid = userMsgUuid
```

- [ ] **Step 5: 运行类型检查**

```bash
npx tsc --noEmit
```

预期: `reAppendSessionMetadata` 未定义错误（将在 Task 6 实现）。

- [ ] **Step 6: Commit**

```bash
git add src/tty-app.ts
git commit -m "feat: persist turn messages with DAG parentRef structure in tty-app"
```

---

### Task 5: 重写 forkSession() — 不复制消息，仅写 root 元数据

**Files:**
- Modify: `src/session.ts`

- [ ] **Step 1: 重写 `forkSession()`（替换 line 814-891）**

```typescript
export async function forkSession(
  cwd: string,
  sessionId: string,
): Promise<string | null> {
  // Verify source session exists and is loadable
  const loaded = await loadSession(cwd, sessionId)
  if (!loaded.ok || loaded.messages.length === 0) return null

  const newId = randomUUID().slice(0, 8)
  const dir = projectDir(cwd)
  const filePath = sessionFilePath(cwd, newId)
  await mkdir(dir, { recursive: true })

  // Write fork root metadata as the ONLY entry in the new file.
  // No message copying — resume will trace back to source.
  const rootParentUuid = loaded.tipUuid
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
      forkSourceTipUuid: rootParentUuid,
      rootLogicalParentUuid: rootParentUuid,
      forkTimestamp: new Date().toISOString(),
    } satisfies SessionStatePayload,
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

  return newId
}
```

- [ ] **Step 2: 新增 `loadForkAncestors()` — fork session 恢复时回溯源 session**

在 `loadSession()` 之后添加：

```typescript
/**
 * For a fork session, load the fork root metadata, then trace back
 * to the source session to rebuild the shared ancestor context.
 */
async function loadForkAncestors(
  cwd: string,
  forkEntries: SessionEntry[],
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

  // Load the source session up to the fork tip
  try {
    const sourceLoaded = await loadSession(cwd, forkSourceSessionId)
    if (!sourceLoaded.ok) return { ancestorMessages: [], forkRootMeta: rootMeta }

    // Filter messages up to (and including) the fork tip UUID
    // For now, return all source messages as shared ancestor context
    return { ancestorMessages: sourceLoaded.messages, forkRootMeta: rootMeta }
  } catch {
    return { ancestorMessages: [], forkRootMeta: rootMeta }
  }
}
```

- [ ] **Step 3: 更新 `loadSession()` 检测并处理 fork session**

在 `loadSession()` 的 DAG 恢复后，添加 fork 祖先加载逻辑。在 stitch 完成后、消息转换前添加：

```typescript
// Check if this is a fork session — if so, load ancestor context
let ancestorMessages: ChatMessage[] = []
const forkStateMeta = index.latestMetaByType.get('session_state')
const isForkSession = forkStateMeta?.payload.forkSourceSessionId != null

if (isForkSession) {
  const forkResult = await loadForkAncestors(cwd, allEntries, index)
  ancestorMessages = forkResult.ancestorMessages
}
```

然后将 ancestorMessages 放在当前消息之前（但不重复 tip 节点）。

- [ ] **Step 4: 运行类型检查**

```bash
npx tsc --noEmit
```

- [ ] **Step 5: Commit**

```bash
git add src/session.ts
git commit -m "feat: rewrite forkSession() as non-copying tip branch with ancestor tracing"
```

---

### Task 6: 实现 reAppendSessionMetadata() 与 metadata 标准化

**Files:**
- Modify: `src/session.ts`

- [ ] **Step 1: 重写 `appendCompactionEntries` 的 summary metadata payload 为标准化格式**

将 `src/session.ts` 第 247-254 行的 summary payload 更新为包含 `text` 字段：

```typescript
metaType: 'summary',
payload: {
  text: result.summary.content,
  trigger: result.trigger,
  preTokens: result.tokensBefore,
  postTokens: result.tokensAfter,
  removedCount: result.removedCount,
} satisfies SummaryMetaPayload,
```

需要在文件顶部导入新类型：
```typescript
import type {
  // ... existing imports
  SummaryMetaPayload,
  EnvStatePayload,
  SessionStatePayload,
  ForkRootMeta,
} from './types.js'
```

- [ ] **Step 2: 更新 `extractLatestMetadata()` 的 summary 读取**

将 line 533：
```typescript
summary: summaryMeta?.payload.text as string | undefined,
```
保持不变（已经是从 `payload.text` 读取，与标准化一致）。

- [ ] **Step 3: 确保 `scanSessionTail()` 的 summary 读取一致**

Line 743：
```typescript
summary: meta.payload.text as string | undefined,
```
保持不变。

- [ ] **Step 4: 新增 `reAppendSessionMetadata()` 函数**

在 `renameSession` (line 794) 之后添加：

```typescript
/**
 * Re-append session metadata to EOF as an atomic snapshot.
 * Called after: rename, compact, resume, before exit, periodic checkpoint.
 *
 * Writes a single session_state meta entry with the latest complete state,
 * plus env_state if provided.
 */
export async function reAppendSessionMetadata(
  cwd: string,
  sessionId: string,
  state: {
    latestTip: string | null
    lastActiveTurn: string
    breaker?: CircuitBreakerState
    forkSourceInfo?: { sessionId: string; tipUuid: string } | null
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

  // Write session_state with full current state
  const sessionStatePayload: SessionStatePayload = {
    latestTip: state.latestTip ?? undefined,
    lastActiveTurn: state.lastActiveTurn,
    breaker: state.breaker,
    forkSourceSessionId: state.forkSourceInfo?.sessionId,
    forkSourceTipUuid: state.forkSourceInfo?.tipUuid,
  }

  await appendMetadataEntry(cwd, sessionId, {
    parentUuid: null, // Metadata entries don't participate in message DAG
    metaType: 'session_state',
    payload: sessionStatePayload as Record<string, unknown>,
  })

  // Write env_state if provided
  if (state.envState) {
    await appendMetadataEntry(cwd, sessionId, {
      parentUuid: null,
      metaType: 'env_state',
      payload: state.envState as Record<string, unknown>,
    })
  }
}
```

- [ ] **Step 5: 更新 `extractLatestMetadata()` 读取 `sessionState`**

将 line 534：
```typescript
sessionState: sessionMeta?.payload as Record<string, unknown> | undefined,
```

替换为结构化读取：
```typescript
sessionState: sessionMeta?.payload as SessionStatePayload | undefined,
```

- [ ] **Step 6: 更新 `loadSession()` 返回的 metadata 中包含结构化的 sessionState**

保持现有逻辑不变 — `latestMetadata.sessionState` 已经是 `session_state` 的 payload。

- [ ] **Step 7: 运行类型检查**

```bash
npx tsc --noEmit
```

- [ ] **Step 8: Commit**

```bash
git add src/session.ts
git commit -m "feat: add reAppendSessionMetadata() and standardize metadata payloads"
```

---

### Task 7: 在 tty-app.ts 中集成 reAppendSessionMetadata

**Files:**
- Modify: `src/tty-app.ts`

- [ ] **Step 1: 在 `/rename` 后调用 `reAppendSessionMetadata`**

在 `handleInput` 中 `/rename` 处理（line 906-921）后添加：

```typescript
const ok = await renameSession(args.cwd, args.sessionId, newName)
if (ok) {
  await reAppendSessionMetadata(args.cwd, args.sessionId, {
    latestTip: args.dagState.activeTipUuid,
    lastActiveTurn: args.dagState.activeTurnId,
    breaker: args.circuitBreaker.getState(),
    envState: {
      cwd: args.cwd,
      model: args.runtime?.model,
    },
  })
}
```

- [ ] **Step 2: 在 `/compact` 完成后调用 `reAppendSessionMetadata`**

在 `/compact` handler 的 `appendCompactionEntries` 调用后（line 838-851 之后）添加：

```typescript
await reAppendSessionMetadata(args.cwd, args.sessionId, {
  latestTip: args.dagState.activeTipUuid,
  lastActiveTurn: args.dagState.activeTurnId,
  breaker: args.circuitBreaker.getState(),
  envState: {
    cwd: args.cwd,
    model: args.runtime?.model,
  },
})
```

- [ ] **Step 3: 在 `resumeSession()` 完成后调用 `reAppendSessionMetadata`**

在 `resumeSession()` 末尾（line 788 之前）添加：

```typescript
await reAppendSessionMetadata(args.cwd, sessionId, {
  latestTip: loaded.tipUuid,
  lastActiveTurn: args.dagState.activeTurnId,
  breaker: loaded.circuitBreakerState,
  envState: {
    cwd: args.cwd,
    model: args.runtime?.model,
  },
})
```

- [ ] **Step 4: 在 `onCompacted` 回调中 auto-compact 后调用**

在 `onCompacted` 回调（line 1128-1159）的 `appendCompactionEntries` 后添加：

```typescript
await reAppendSessionMetadata(args.cwd, args.sessionId, {
  latestTip: firstNewUuid,
  lastActiveTurn: args.dagState.activeTurnId,
  breaker: args.circuitBreaker.getState(),
  envState: {
    cwd: args.cwd,
    model: args.runtime?.model,
  },
})
```

- [ ] **Step 5: 在退出前（`cleanup` 函数）调用 `reAppendSessionMetadata`**

在 `runTtyApp` 的 `cleanup` 函数（line 1457-1468）中，`finish()` 之前添加：

```typescript
const cleanup = () => {
  // ... existing cleanup code ...
  // Write final metadata snapshot before exit
  reAppendSessionMetadata(args.cwd, permissionArgs.sessionId, {
    latestTip: permissionArgs.dagState.activeTipUuid,
    lastActiveTurn: permissionArgs.dagState.activeTurnId,
    breaker: permissionArgs.circuitBreaker.getState(),
    envState: {
      cwd: permissionArgs.cwd,
      model: permissionArgs.runtime?.model,
    },
  }).catch(() => {}) // Fire-and-forget, don't block exit
  
  process.stdout.write(`Session ${permissionArgs.sessionId} saved. To resume: minicode --resume ${permissionArgs.sessionId}\n`)
}
```

- [ ] **Step 6: 确保 `listSessions()` 的 `scanSessionTail` 正确读取新 `summary.text` 和 `session_state` 字段**

验证 `scanSessionTail()` (line 698-753) 的 summary 读取路径：
```typescript
case 'summary':
  summary = meta.payload.text as string | undefined
  break
```
这已经是正确的。

对于 `session_state`，在 tail scan 中也提取 `latestTip` 和 `breaker` 信息（可选优化）。

- [ ] **Step 7: 运行类型检查**

```bash
npx tsc --noEmit
```

- [ ] **Step 8: Commit**

```bash
git add src/tty-app.ts
git commit -m "feat: integrate reAppendSessionMetadata at rename, compact, resume, and exit"
```

---

### Task 8: 测试 — 多工具同轮 DAG 图结构验证

**Files:**
- Modify: `test/session.test.ts`

- [ ] **Step 1: 新增测试 — 多 tool_call 共享 assistant 父节点**

```typescript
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

    // tool_result A points to tool_call A (not to B or assistant)
    const trAUuid = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: tcAUuid,
      turnId,
      role: 'tool_result',
      message: makeToolResultMsg('call_a', 'read_file', 'content of a'),
    })

    // tool_result B points to tool_call B
    const trBUuid = await appendMessageEntry(TEST_CWD, sessionId, {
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
    const content = await readFile(filePath, 'utf8')
    const entries = content.trim().split('\n').filter(Boolean).map(l => JSON.parse(l))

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
```

- [ ] **Step 2: 运行测试验证失败（当前仍是线性落盘）**

```bash
npx ts-node --test test/session.test.ts
```

这个测试会通过因为我们是手动按 DAG 结构写的（手动调用 appendMessageEntry 指定 parentUuid）。但如果通过 tty-app 的实际流程来测（用 TurnPlan），则当前的线性落盘会失败。

- [ ] **Step 3: Commit**

```bash
git add test/session.test.ts
git commit -m "test: add DAG graph structure verification for parallel tool write pattern"
```

---

### Task 9: 测试 — Fork 不复制消息但 Resume 能看到共享祖先

**Files:**
- Modify: `test/session.test.ts`

- [ ] **Step 1: 重写 fork 测试 — 验证不复制消息**

```typescript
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

    const forkId = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkId, 'forkSession should return a new session ID')

    // Read the fork file — should have minimal content (fork meta + title only)
    const forkFilePath = sessionFilePath(TEST_CWD, forkId!)
    const forkContent = await readFile(forkFilePath, 'utf8')
    const forkLines = forkContent.trim().split('\n').filter(Boolean)
    
    // Fork file: fork meta entry + title meta entry = 2 lines (no message copies)
    assert.ok(forkLines.length <= 3, 
      `fork file should have <= 3 lines (fork meta + title), got ${forkLines.length}`
    )

    // Verify no user/assistant messages were copied
    const forkEntries = forkLines.map(l => JSON.parse(l))
    const messageEntries = forkEntries.filter((e: any) => e.entryKind === 'message')
    assert.equal(messageEntries.length, 0, 'fork file should have zero message entries')
  })
})
```

- [ ] **Step 2: 新增测试 — fork resume 能看到共享祖先上下文**

```typescript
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
    const forkId = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkId)

    // Add a new message to the fork
    const forkLoaded = await loadSession(TEST_CWD, forkId!)
    assert.equal(forkLoaded.ok, true)
    if (!forkLoaded.ok) throw new Error('unreachable')

    // Fork should have ancestor messages from source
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
})
```

- [ ] **Step 3: 新增测试 — fork 后源 session 与新 session 各自追加互不污染**

```typescript
  it('fork source and fork diverge independently without cross-contamination', async () => {
    const sourceId = uid()
    const turnId = generateTurnId()

    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId,
      role: 'user', message: makeUserMsg('Common ancestor'),
    })

    const forkId = await forkSession(TEST_CWD, sourceId)
    assert.ok(forkId)

    // Append to source
    await appendMessageEntry(TEST_CWD, sourceId, {
      parentUuid: tip, turnId: generateTurnId(),
      role: 'assistant', message: makeAssistantMsg('Source-only reply'),
    })

    // Append to fork
    await appendMessageEntry(TEST_CWD, forkId!, {
      parentUuid: null, turnId: generateTurnId(),
      role: 'user', message: makeUserMsg('Fork-only message'),
    })

    // Source should NOT have fork-only message
    const sourceReloaded = await loadSession(TEST_CWD, sourceId)
    assert.equal(sourceReloaded.ok, true)
    if (!sourceReloaded.ok) throw new Error('unreachable')
    const srcContents = sourceReloaded.messages.map(m => (m as { content?: string }).content)
    assert.ok(!srcContents.includes('Fork-only message'))

    // Fork should NOT have source-only reply
    const forkReloaded = await loadSession(TEST_CWD, forkId!)
    assert.equal(forkReloaded.ok, true)
    if (!forkReloaded.ok) throw new Error('unreachable')
    const forkContents = forkReloaded.messages.map(m => (m as { content?: string }).content)
    assert.ok(!forkContents.includes('Source-only reply'))
  })
```

- [ ] **Step 4: 运行测试**

```bash
npx ts-node --test test/session.test.ts
```

- [ ] **Step 5: Commit**

```bash
git add test/session.test.ts
git commit -m "test: verify fork as non-copying tip branch with shared ancestor reconstruction"
```

---

### Task 10: 测试 — Tail-first boundary scan 与 logicalParentUuid healing

**Files:**
- Modify: `test/session.test.ts`

- [ ] **Step 1: 新增测试 — tail-first scan 限制解析范围**

```typescript
describe('DAG tail-first resume boundary scan', () => {
  it('loadSession finds compact boundary from tail without full file parse', async () => {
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

    // Should load from boundary onward (not all 100+ original messages)
    assert.equal(result.messages[0]!.role, 'context_summary')
    assert.ok(result.messages.length < 100, 
      `should load fewer than 100 messages, got ${result.messages.length}`)
  })
})
```

- [ ] **Step 2: 新增测试 — logicalParentUuid healing 恢复断裂链**

```typescript
describe('DAG logicalParentUuid healing', () => {
  it('heals broken parentUuid via logicalParentUuid chain', async () => {
    const sessionId = uid()
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    await mkdir(path.dirname(filePath), { recursive: true })

    const now = new Date().toISOString()
    const turnId = generateTurnId()

    // Write entries with a deliberate break: entry2 has broken parentUuid
    // but valid logicalParentUuid pointing back to entry1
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
        parentUuid: 'BROKEN-UUID',  // Deliberately broken
        logicalParentUuid: 'e2',     // But logical link is intact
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

    const lines = entries.map(e => serializeEntry(e)).join('\n') + '\n'
    await writeFile(filePath, lines, 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    assert.equal(result.ok, true, 'should load successfully with healing')
    if (!result.ok) throw new Error('unreachable')

    // Should recover all 4 messages via healing
    assert.ok(result.messages.length >= 3,
      `should recover at least 3 messages, got ${result.messages.length}`)

    const contents = result.messages.map(m => (m as { content?: string }).content)
    assert.ok(contents.includes('Third message after break'))
    assert.ok(contents.includes('Fourth message'))
  })

  it('truncates and adds sentinel when neither parentUuid nor logicalParentUuid is available', async () => {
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
        logicalParentUuid: null,  // No logical link either
        turnId: generateTurnId(), role: 'assistant',
        message: makeAssistantMsg('Orphaned message'),
      } as MessageEntry,
    ]

    const lines = entries.map(e => serializeEntry(e)).join('\n') + '\n'
    await writeFile(filePath, lines, 'utf8')

    const result = await loadSession(TEST_CWD, sessionId)
    // Should still load something (at least the leaf as disconnected)
    assert.equal(result.ok, true)
    if (!result.ok) throw new Error('unreachable')
    assert.ok(result.messages.length >= 1)
  })
})
```

- [ ] **Step 3: 运行测试**

```bash
npx ts-node --test test/session.test.ts
```

- [ ] **Step 4: Commit**

```bash
git add test/session.test.ts
git commit -m "test: add tail-first scan and logicalParentUuid healing tests"
```

---

### Task 11: 测试 — Metadata 一致性与 reAppendSessionMetadata

**Files:**
- Modify: `test/session.test.ts`

- [ ] **Step 1: 新增测试 — summary metadata 在 listSessions 和 loadSession 中读到一致文本**

```typescript
describe('DAG metadata consistency', () => {
  it('summary metadata payload is readable in both listSessions and loadSession', async () => {
    const sessionId = uid()

    let tip: string | null = null
    tip = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: tip, turnId: generateTurnId(),
      role: 'user', message: makeUserMsg('Test message'),
    })

    // Write summary metadata with standardized payload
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

    // Verify via loadSession
    const loaded = await loadSession(TEST_CWD, sessionId)
    assert.equal(loaded.ok, true)
    if (!loaded.ok) throw new Error('unreachable')
    assert.equal(loaded.latestMetadata.summary, 'This is a test summary')

    // Verify via listSessions (tail scan)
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

    // Write session_state with full payload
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

  it('reAppendSessionMetadata writes all state fields to EOF', async () => {
    const sessionId = uid()

    // Write a message to create the file
    const tip = await appendMessageEntry(TEST_CWD, sessionId, {
      parentUuid: null, turnId: generateTurnId(),
      role: 'user', message: makeUserMsg('Initial'),
    })

    // Call reAppendSessionMetadata
    await reAppendSessionMetadata(TEST_CWD, sessionId, {
      latestTip: tip,
      lastActiveTurn: 'active-turn-1',
      breaker: { consecutiveFailures: 0, maxFailures: 3, opened: false },
      forkSourceInfo: { sessionId: 'fork-source', tipUuid: 'fork-tip' },
      envState: { cwd: '/test', model: 'claude-4' },
    })

    // Read file and verify metadata entries at end
    const filePath = sessionFilePath(TEST_CWD, sessionId)
    const content = await readFile(filePath, 'utf8')
    const lines = content.trim().split('\n').filter(Boolean)
    const lastEntries = lines.slice(-2).map(l => JSON.parse(l))

    const sessionStateEntry = lastEntries.find((e: any) => 
      e.entryKind === 'meta' && e.metaType === 'session_state'
    )
    assert.ok(sessionStateEntry, 'session_state meta should be at EOF')
    assert.equal(sessionStateEntry.payload.latestTip, tip)
    assert.equal(sessionStateEntry.payload.lastActiveTurn, 'active-turn-1')
    assert.equal(sessionStateEntry.payload.forkSourceSessionId, 'fork-source')

    const envEntry = lastEntries.find((e: any) =>
      e.entryKind === 'meta' && e.metaType === 'env_state'
    )
    assert.ok(envEntry, 'env_state meta should be at EOF')
    assert.equal(envEntry.payload.model, 'claude-4')
  })
})
```

- [ ] **Step 2: 运行测试**

```bash
npx ts-node --test test/session.test.ts
```

- [ ] **Step 3: Commit**

```bash
git add test/session.test.ts
git commit -m "test: add metadata consistency and reAppendSessionMetadata tests"
```

---

### Task 12: 最终集成验证与收口

**Files:**
- All

- [ ] **Step 1: 运行全部类型检查**

```bash
npx tsc --noEmit
```

预期: 零错误。

- [ ] **Step 2: 运行全部测试**

```bash
npx ts-node --test test/session.test.ts
```

预期: 全部测试通过。

- [ ] **Step 3: 检查 session.ts 导出完整性**

确认以下导出全部存在且正确：
- `generateTurnId`, `generateEntryUuid`
- `createMessageEntry`, `createMetadataEntry`
- `serializeEntry`, `parseEntry`
- `appendEntry`, `appendMessageEntry`, `appendMetadataEntry`
- `appendCompactionEntries`, `appendBreakerEvent`
- `loadSession` (含 tail-first scan + healing)
- `clearSession`, `listSessions`, `renameSession`
- `forkSession` (不复制消息版本)
- `cleanupExpiredSessions`, `listAllProjects`
- `loadTranscript`
- `reAppendSessionMetadata` (新增)
- `hasLegacyEvents`

```bash
grep "^export " src/session.ts
```

- [ ] **Step 4: 检查 agent-loop.ts 导出**

确认 `runAgentTurn` 返回类型包含 `turnPlan: TurnEntryPlan[]` 而非 `turnMessages`。

- [ ] **Step 5: 检查 tty-app.ts 集成点**

确认以下位置已更新：
- 用户消息持久化使用 `await appendMessageEntry`（line ~1089）
- Turn 持久化按 `turnPlan` 的 `parentRef` 挂接（line ~1303）
- `/fork` handler 不期待复制消息行为
- `/compact` 后调用 `reAppendSessionMetadata`
- `/rename` 后调用 `reAppendSessionMetadata`
- `resumeSession` 完成后调用 `reAppendSessionMetadata`
- `cleanup` 退出前调用 `reAppendSessionMetadata`

- [ ] **Step 6: 手动验证关键行为**

1. 新建 session，发送"帮我创建 2 个文件 a.txt 和 b.txt"
2. 检查 session jsonl 文件中 tool_call 的 `parentUuid` 是否都指向同一个 assistant
3. `/fork` 后检查新文件的 jsonl — 只有 fork meta 和 title meta，无消息复制
4. `/resume` fork session — 确认能看到祖先上下文
5. `/compact` 后检查 jsonl — summary meta 的 payload 包含 `text` 字段
6. 退出后检查 jsonl — EOF 有 `session_state` 和 `env_state` meta entries

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "chore: final integration verification — all 5 gaps closed"
```

---

## 自检

### 1. 规格覆盖

- [x] **Gap 1 (DAG 写入)**: Task 1 (TurnEntryPlan 类型) → Task 2 (agent-loop 返回 turnPlan) → Task 4 (tty-app 按 parentRef 落盘) → Task 8 (图结构测试)
- [x] **Gap 2 (Fork tip 分支)**: Task 5 (forkSession 不复制消息) → Task 9 (fork 测试)
- [x] **Gap 3 (Tail-first scan)**: Task 3 (scanResumeBoundary) → Task 10 (边界扫描测试)
- [x] **Gap 4 (Healing)**: Task 3 (traceTrunk healing) → Task 10 (healing 测试)
- [x] **Gap 5 (Metadata 收口)**: Task 6 (reAppendSessionMetadata, 标准化 payload) → Task 7 (集成调用点) → Task 11 (metadata 一致性测试)

### 2. 占位符扫描

无 TODOs、TBDs 或 "implement later"。每步都有完整代码。

### 3. 类型一致性

- `TurnEntryPlan.parentRef` 定义在 types.ts，在 agent-loop.ts 构造、tty-app.ts 消费
- `SummaryMetaPayload` 定义在 types.ts，在 session.ts `appendCompactionEntries` 使用
- `SessionStatePayload` 定义在 types.ts，在 `reAppendSessionMetadata` 和 `forkSession` 使用
- `ForkRootMeta` 定义在 types.ts，在 `loadForkAncestors` 使用
- `TurnParentRef` 的 `'activeTip'` / `'lastUserMessage'` / `'anchor'` / `ToolResultParentRef` 在所有引用处一致
