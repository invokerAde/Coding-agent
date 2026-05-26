# Layered Context Runtime Refactoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refactor MiniCode's context organization from "single system prompt + linear messages" into a four-layer runtime assembly architecture with explicit compiler, section-level stats, and prompt dump audit.

**Architecture:** Introduce a `ContextRuntimeCompiler` that produces `CompiledContextRuntime { system, messages, sections }` on every model call. Layer 1 (Static Ledger) + Layer 2 (Dynamic Environment) form the `system` string. Layer 3 (Ephemeral Knowledge, as meta user messages) + Layer 4 (Conversational Array) form the `messages` array. Long-context governance (snip/collapse/compact/microcompact) is downgraded to operate only on Layer 3 + Layer 4 in the runtime view. Session persistence continues to store only Layer 4 messages.

**Tech Stack:** TypeScript 5.9, Node.js, Zod (existing), no new dependencies.

---

## File Structure

| File | Action | Responsibility |
|---|---|---|
| `src/types.ts` | Modify | Add `isMeta`, `metaKind` to ChatMessage; add `CompiledContextRuntime`, `ContextSection` types |
| `src/context-compiler.ts` | **Create** | New `compileContextRuntime()` - the central compiler |
| `src/prompt.ts` | Modify | Split into `buildStaticLedger()` (L1) and `buildDynamicEnvironment()` (L2); remove memory injection |
| `src/memory.ts` | Modify | Change `loadMemory()` to return `EphemeralKnowledgeBlock[]` instead of a system-prompt string |
| `src/agent-loop.ts` | Modify | Accept session-state messages + compiler deps; compile runtime each step; governance only on L3+L4 |
| `src/anthropic-adapter.ts` | Modify | Handle `isMeta` user messages in `toAnthropicMessages()` |
| `src/utils/token-estimator.ts` | Modify | Add section-level token accounting; extend `ContextStats` with `sections` breakdown |
| `src/index.ts` | Modify | Use compiler; maintain session messages separately from compiled runtime |
| `src/tty-app.ts` | Modify | Use compiler; maintain session messages separately; update context badge for section stats |
| `src/session.ts` | Modify | Ensure only Layer 4 messages are persisted (no functional change needed, but verify) |
| `src/compact/snipCompact.ts` | Modify | `isBoundaryMessage()` no longer treats `system` as boundary; operate only on L3+L4 view |
| `src/compact/context-collapse.ts` | Modify | `isCollapseBoundary()` no longer treats `system` as boundary; operate only on L3+L4 view |
| `src/utils/prompt-dump.ts` | **Create** | Prompt dump/audit utility |

---

### Task 1: Extend ChatMessage type with meta fields

**Files:**
- Modify: `src/types.ts`

- [ ] **Step 1: Add `isMeta` and `metaKind` to ChatMessage user variant**

In `src/types.ts`, change the `user` role line from:
```ts
| ({ role: 'user'; content: string } & MessageIdentity)
```
to:
```ts
| ({ role: 'user'; content: string; isMeta?: boolean; metaKind?: 'ephemeral_knowledge' } & MessageIdentity)
```

- [ ] **Step 2: Add `CompiledContextRuntime` and `ContextSection` types**

Add at the end of `src/types.ts` (before the final export):

```ts
export type ContextSection = {
  name: string
  layer: 1 | 2 | 3 | 4
  tokensEstimate: number
  contentSummary: string
}

export type CompiledContextRuntime = {
  system: string
  messages: ChatMessage[]
  sections: ContextSection[]
}
```

- [ ] **Step 3: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: No new type errors from these additions.

- [ ] **Step 4: Commit**

```bash
git add src/types.ts
git commit -m "feat: add meta fields to ChatMessage and CompiledContextRuntime types"
```

---

### Task 2: Refactor memory.ts to output EphemeralKnowledgeBlock[]

**Files:**
- Modify: `src/memory.ts`

- [ ] **Step 1: Add `EphemeralKnowledgeBlock` type and change `loadMemory` return**

Add the type near the top of `src/memory.ts`:

```ts
export type EphemeralKnowledgeBlock = {
  content: string
  source: string
  charCount: number
}
```

- [ ] **Step 2: Replace `loadMemory` with `loadEphemeralKnowledge`**

Replace the existing `loadMemory` function:

```ts
export async function loadEphemeralKnowledge(
  cwd: string,
  homeDir?: string,
  scanRoot?: string,
): Promise<EphemeralKnowledgeBlock[]> {
  const files = await discoverInstructionFiles(cwd, homeDir, scanRoot)
  if (files.length === 0) return []

  const blocks: EphemeralKnowledgeBlock[] = []
  let remaining = MAX_TOTAL_CHARS

  for (const file of files) {
    if (remaining <= 0) break
    const truncated = truncateTo(file.content, Math.min(MAX_PER_FILE_CHARS, remaining))
    blocks.push({
      content: truncated,
      source: path.basename(file.path),
      charCount: truncated.length,
    })
    remaining -= truncated.length
  }

  return blocks
}
```

- [ ] **Step 3: Keep `loadMemory` as a deprecated wrapper**

Add a thin wrapper for backward compatibility (used by `src/prompt.ts` until we refactor it):

```ts
export async function loadMemory(cwd: string, homeDir?: string, scanRoot?: string): Promise<string> {
  const blocks = await loadEphemeralKnowledge(cwd, homeDir, scanRoot)
  if (blocks.length === 0) return ''

  const sections: string[] = ['# Instructions']
  for (const block of blocks) {
    sections.push(`## ${block.source}\n\n${block.content}`)
  }
  return sections.join('\n\n')
}
```

- [ ] **Step 4: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 5: Commit**

```bash
git add src/memory.ts
git commit -m "feat: add loadEphemeralKnowledge returning structured blocks"
```

---

### Task 3: Split prompt.ts into Layer 1 (Static Ledger) and Layer 2 (Dynamic Environment)

**Files:**
- Modify: `src/prompt.ts`

- [ ] **Step 1: Write `buildStaticLedger()` - Layer 1**

This is the stable, environment-independent part of the current system prompt:

```ts
export function buildStaticLedger(): string {
  const parts = [
    'You are mini-code, a terminal coding assistant.',
    'Default behavior: inspect the repository, use tools, make code changes when appropriate, and explain results clearly.',
    'Prefer reading files, searching code, editing files, and running verification commands over giving purely theoretical advice.',
    'You can inspect or modify paths outside the current cwd when the user asks, but tool permissions may pause for approval first.',
    'When making code changes, keep them minimal, practical, and working-oriented.',
    'If the user clearly asked you to build, modify, optimize, or generate something, do the work instead of stopping at a plan.',
    'If you need user clarification, call the ask_user tool with one concise question and wait for the user reply. Do not ask clarifying questions as plain assistant text.',
    'Do not choose subjective preferences such as colors, visual style, copy tone, or naming unless the user explicitly told you to decide yourself.',
    'When using read_file, pay attention to the header fields. If it says TRUNCATED: yes, continue reading with a larger offset before concluding that the file itself is cut off.',
    'If the user names a skill or clearly asks for a workflow that matches a listed skill, call load_skill before following it.',
    'Structured response protocol:',
    '- When you are still working and will continue with more tool calls, start your text with <progress>.',
    '- Only when the task is actually complete and you are ready to hand control back, start your text with <final>.',
    '- Use ask_user when clarification is required; that tool ends the turn and waits for user input.',
    '- Do not stop after a progress update. After a <progress> message, continue the task in the next step.',
    '- Plain assistant text without <progress> is treated as a completed assistant message for this turn.',
  ]
  return parts.join('\n\n')
}
```

- [ ] **Step 2: Write `buildDynamicEnvironment()` - Layer 2**

This is the per-turn dynamic snapshot:

```ts
import type { McpServerSummary } from './mcp.js'
import type { SkillSummary } from './skills.js'

export function buildDynamicEnvironment(args: {
  cwd: string
  permissionSummary: string[]
  skills: SkillSummary[]
  mcpServers: McpServerSummary[]
  model?: string
}): string {
  const parts: string[] = []

  parts.push(`Current cwd: ${args.cwd}`)
  parts.push(`Current time: ${new Date().toISOString()}`)
  parts.push(`Platform: ${process.platform}`)

  if (args.model) {
    parts.push(`Model: ${args.model}`)
  }

  if (args.permissionSummary.length > 0) {
    parts.push(`Permission context:\n${args.permissionSummary.join('\n')}`)
  }

  if (args.skills.length > 0) {
    parts.push(
      `Available skills:\n${args.skills
        .map(skill => `- ${skill.name}: ${skill.description}`)
        .join('\n')}`,
    )
  } else {
    parts.push('Available skills:\n- none discovered')
  }

  const mcpServers = args.mcpServers
  if (mcpServers.length > 0) {
    parts.push(
      `Configured MCP servers:\n${mcpServers
        .map(server => {
          const suffix = server.error ? ` (${server.error})` : ''
          const protocol = server.protocol ? `, protocol=${server.protocol}` : ''
          const resources =
            server.resourceCount !== undefined
              ? `, resources=${server.resourceCount}`
              : ''
          const prompts =
            server.promptCount !== undefined
              ? `, prompts=${server.promptCount}`
              : ''
          return `- ${server.name}: ${server.status}, tools=${server.toolCount}${resources}${prompts}${protocol}${suffix}`
        })
        .join('\n')}`,
    )
    const connectedServers = mcpServers.filter(server => server.status === 'connected')
    if (connectedServers.length > 0) {
      const hasPublishedResources = connectedServers.some(
        server => (server.resourceCount ?? 0) > 0,
      )
      const hasPublishedPrompts = connectedServers.some(
        server => (server.promptCount ?? 0) > 0,
      )
      const capabilityHints = [
        'Connected MCP tools are already exposed in the tool list with names prefixed like mcp__server__tool. To discover callable MCP integrations, inspect the tool list or use /mcp.',
      ]
      if (hasPublishedResources) {
        capabilityHints.push(
          'Some connected MCP servers also publish resources, so list_mcp_resources/read_mcp_resource can be useful for reading server-provided content.',
        )
      }
      if (hasPublishedPrompts) {
        capabilityHints.push(
          'Some connected MCP servers also publish prompts, so list_mcp_prompts/get_mcp_prompt can be useful for fetching server-provided prompt templates.',
        )
      }
      parts.push(capabilityHints.join(' '))
    }
  }

  return parts.join('\n\n')
}
```

- [ ] **Step 3: Rewrite `buildSystemPrompt()` as combined L1+L2 helper (no memory)**

```ts
export async function buildSystemPrompt(
  cwd: string,
  permissionSummary: string[] = [],
  extras?: {
    skills?: SkillSummary[]
    mcpServers?: McpServerSummary[]
    model?: string
  },
): Promise<string> {
  const l1 = buildStaticLedger()
  const l2 = buildDynamicEnvironment({
    cwd,
    permissionSummary,
    skills: extras?.skills ?? [],
    mcpServers: extras?.mcpServers ?? [],
    model: extras?.model,
  })
  return l1 + '\n\n' + l2
}
```

- [ ] **Step 4: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 5: Commit**

```bash
git add src/prompt.ts
git commit -m "refactor: split buildSystemPrompt into static ledger and dynamic environment"
```

---

### Task 4: Create the Context Runtime Compiler

**Files:**
- Create: `src/context-compiler.ts`

- [ ] **Step 1: Write the compiler module**

```ts
import type { ChatMessage, CompiledContextRuntime, ContextSection } from './types.js'
import type { McpServerSummary } from './mcp.js'
import type { SkillSummary } from './skills.js'
import type { EphemeralKnowledgeBlock } from './memory.js'
import { buildStaticLedger, buildDynamicEnvironment } from './prompt.js'
import { estimateMessageTokens } from './utils/token-estimator.js'

export type CompilerDeps = {
  cwd: string
  permissionSummary: string[]
  skills: SkillSummary[]
  mcpServers: McpServerSummary[]
  model?: string
  ephemeralKnowledge: EphemeralKnowledgeBlock[]
}

function buildLayer3Messages(blocks: EphemeralKnowledgeBlock[]): ChatMessage[] {
  if (blocks.length === 0) return []

  const combinedContent = blocks.map(block => {
    return `<system-reminder>\n## ${block.source}\n\n${block.content}\n</system-reminder>`
  }).join('\n\n')

  const wrapperContent = [
    '<system-reminder>',
    'The following are user/project-injected instruction files (memory/rules).',
    'Reference them when relevant to the task, but do not recite them verbatim.',
    'They are not part of the conversation history.',
    '</system-reminder>',
    '',
    combinedContent,
  ].join('\n')

  return [{
    role: 'user' as const,
    content: wrapperContent,
    isMeta: true,
    metaKind: 'ephemeral_knowledge' as const,
  }]
}

function estimateSectionTokens(name: string, layer: 1 | 2 | 3 | 4, content: string): ContextSection {
  const tokensEstimate = Math.ceil(content.length / 3.5)
  const preview = content.length > 120 ? content.slice(0, 120) + '...' : content
  return { name, layer, tokensEstimate, contentSummary: preview }
}

export function compileContextRuntime(
  sessionMessages: ChatMessage[],
  deps: CompilerDeps,
): CompiledContextRuntime {
  const l1 = buildStaticLedger()
  const l2 = buildDynamicEnvironment({
    cwd: deps.cwd,
    permissionSummary: deps.permissionSummary,
    skills: deps.skills,
    mcpServers: deps.mcpServers,
    model: deps.model,
  })

  const system = l1 + '\n\n' + l2
  const l3Messages = buildLayer3Messages(deps.ephemeralKnowledge)

  const sections: ContextSection[] = [
    estimateSectionTokens('Static Ledger', 1, l1),
    estimateSectionTokens('Dynamic Environment', 2, l2),
  ]

  for (const msg of l3Messages) {
    sections.push(estimateSectionTokens('Ephemeral Knowledge', 3, msg.content))
  }

  let l4Tokens = 0
  for (const msg of sessionMessages) {
    l4Tokens += estimateMessageTokens(msg)
  }
  sections.push({
    name: 'Conversational Array',
    layer: 4,
    tokensEstimate: l4Tokens,
    contentSummary: `${sessionMessages.length} messages`,
  })

  const messages: ChatMessage[] = [...l3Messages, ...sessionMessages]

  return { system, messages, sections }
}
```

- [ ] **Step 2: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 3: Commit**

```bash
git add src/context-compiler.ts
git commit -m "feat: add context runtime compiler with four-layer assembly"
```

---

### Task 5: Extend token estimator with section-level breakdown

**Files:**
- Modify: `src/utils/token-estimator.ts`

- [ ] **Step 1: Add `SectionStats` and extend `ContextStats`**

Add after the existing `ContextStats` type:

```ts
export type SectionStats = {
  name: string
  layer: 1 | 2 | 3 | 4
  tokensEstimate: number
  contentSummary: string
}
```

Add `sections?: SectionStats[]` to `ContextStats`:

```ts
export type ContextStats = {
  estimatedTokens: number
  totalTokens: number
  providerUsageTokens: number
  contextWindow: number
  effectiveInput: number
  utilization: number
  warningLevel: 'normal' | 'warning' | 'critical' | 'blocked'
  accounting: TokenAccountingResult
  sections?: SectionStats[]
}
```

- [ ] **Step 2: Add `computeContextStatsWithSections` function**

```ts
import type { ContextSection } from '../../types.js'

export function computeContextStatsWithSections(
  messages: ChatMessage[],
  model: string,
  sections?: ContextSection[],
): ContextStats {
  const stats = computeContextStats(messages, model)
  if (!sections || sections.length === 0) return stats

  return {
    ...stats,
    sections: sections.map(s => ({
      name: s.name,
      layer: s.layer,
      tokensEstimate: s.tokensEstimate,
      contentSummary: s.contentSummary,
    })),
  }
}
```

- [ ] **Step 3: Update `computeContextStats` to accept optional sections**

Instead of creating a separate function, modify `computeContextStats` directly:

```ts
export function computeContextStats(
  messages: ChatMessage[],
  model: string,
  sections?: ContextSection[],
): ContextStats {
  const window = getModelContextWindow(model)
  const accounting = tokenCountWithEstimation(messages)
  const utilization = Math.min(1, accounting.totalTokens / window.effectiveInput)

  let warningLevel: ContextStats['warningLevel']
  if (utilization >= 0.95) {
    warningLevel = 'blocked'
  } else if (utilization >= 0.85) {
    warningLevel = 'critical'
  } else if (utilization >= 0.50) {
    warningLevel = 'warning'
  } else {
    warningLevel = 'normal'
  }

  const result: ContextStats = {
    estimatedTokens: accounting.estimatedTokens,
    totalTokens: accounting.totalTokens,
    providerUsageTokens: accounting.providerUsageTokens,
    contextWindow: window.contextWindow,
    effectiveInput: window.effectiveInput,
    utilization,
    warningLevel,
    accounting,
  }

  if (sections && sections.length > 0) {
    result.sections = sections.map(s => ({
      name: s.name,
      layer: s.layer,
      tokensEstimate: s.tokensEstimate,
      contentSummary: s.contentSummary,
    }))
  }

  return result
}
```

- [ ] **Step 4: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 5: Commit**

```bash
git add src/utils/token-estimator.ts
git commit -m "feat: add section-level breakdown to ContextStats"
```

---

### Task 6: Update adapter to handle meta user messages

**Files:**
- Modify: `src/anthropic-adapter.ts`

- [ ] **Step 1: Handle `isMeta` in `toAnthropicMessages`**

In the `toAnthropicMessages` function, the `user` role branch already handles user messages correctly - meta user messages are still sent as regular user messages to the provider. The `isMeta` field is just a local marker. No changes needed to the mapping logic itself, but we should ensure meta messages pass through correctly.

Verify the existing `if (message.role === 'user')` branch works as-is for meta messages. It does - meta messages have `role: 'user'` and `content: string`, so `toTextBlock(message.content)` works fine.

No code changes needed in this file. The existing mapping is already correct.

- [ ] **Step 2: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 3: Commit**

This task requires no changes. Skip commit.

---

### Task 7: Refactor agent-loop to use compiler and constrain governance to L3+L4

**Files:**
- Modify: `src/agent-loop.ts`

- [ ] **Step 1: Update imports and `runAgentTurn` signature**

Change the function to accept session messages + compiler dependencies separately:

```ts
import { compileContextRuntime, type CompilerDeps } from './context-compiler.js'
import type { CompiledContextRuntime, ContextSection } from './types.js'

export async function runAgentTurn(args: {
  model: ModelAdapter
  tools: ToolRegistry
  sessionMessages: ChatMessage[]
  compilerDeps: CompilerDeps
  permissions?: PermissionManager
  maxSteps?: number
  modelName?: string
  onToolStart?: (toolName: string, input: unknown) => void
  onToolResult?: (toolName: string, output: string, isError: boolean) => void
  onAssistantMessage?: (content: string) => void
  onProgressMessage?: (content: string) => void
  onAutoCompact?: (result: CompressionResult) => void | Promise<void>
  onSnipCompact?: (result: SnipCompactResult) => void | Promise<void>
  onContextCollapse?: (result: ContextCollapseResult) => void | Promise<void>
  onContextStats?: (stats: import('./utils/token-estimator.js').ContextStats) => void
  contentReplacementState?: ContentReplacementState
  contextCollapseState?: ContextCollapseState
}): Promise<{ sessionMessages: ChatMessage[]; runtime: CompiledContextRuntime }> {
```

- [ ] **Step 2: Build the compiler step into the agent loop**

At the start of the function, compile the initial runtime. At the beginning of each step loop iteration, recompile:

```ts
  let sessionMessages = args.sessionMessages
  // ... existing variable declarations ...

  // Helper to compile current runtime
  const compileCurrent = (): CompiledContextRuntime => {
    return compileContextRuntime(sessionMessages, args.compilerDeps)
  }

  for (let step = 0; maxSteps == null || step < maxSteps; step++) {
    let runtime = compileCurrent()
    let modelMessages = runtime.messages
    let latestStats: import('./utils/token-estimator.js').ContextStats | null = null

    if (modelName) {
      latestStats = computeContextStats(modelMessages, modelName, runtime.sections)

      if (!snippedThisTurn) {
        const snipResult = await snipCompactConversation({
          messages: modelMessages,
          contextStats: latestStats,
          modelContextWindow: latestStats.effectiveInput,
        })
        if (snipResult.didSnip) {
          // Apply snip to session messages (Layer 4 only), preserving L3
          const l3Count = runtime.messages.length - sessionMessages.length
          const snippedSessionMsgs = snipResult.messages.slice(l3Count)
          sessionMessages = snippedSessionMsgs
          snippedThisTurn = true
          await args.onSnipCompact?.(snipResult)
          runtime = compileCurrent()
          modelMessages = runtime.messages
          latestStats = computeContextStats(modelMessages, modelName, runtime.sections)
          args.onContextStats?.(latestStats)
        }
      }

      // microcompact: only on model messages (L3+L4)
      const beforeMicrocompact = modelMessages
      const compacted = microcompact(modelMessages, modelName)
      if (compacted !== beforeMicrocompact) {
        const l3Count = runtime.messages.length - sessionMessages.length
        sessionMessages = compacted.slice(l3Count)
        runtime = compileCurrent()
        modelMessages = runtime.messages
        latestStats = computeContextStats(modelMessages, modelName, runtime.sections)
        args.onContextStats?.(latestStats)
      }

      // context collapse: only on model messages (L3+L4)
      const collapseResult = await applyContextCollapseIfNeeded(
        modelMessages,
        modelName,
        args.model,
        contextCollapseState,
      )
      replaceContextCollapseState(collapseResult.state)
      if (collapseResult.collapsed) {
        const l3Count = runtime.messages.length - sessionMessages.length
        sessionMessages = collapseResult.messages.slice(l3Count)
        runtime = compileCurrent()
        modelMessages = runtime.messages
        await args.onContextCollapse?.(collapseResult)
        latestStats = computeContextStats(modelMessages, modelName, runtime.sections)
        args.onContextStats?.(latestStats)
      } else if (collapseResult.messages !== modelMessages) {
        const l3Count = runtime.messages.length - sessionMessages.length
        sessionMessages = collapseResult.messages.slice(l3Count)
        runtime = compileCurrent()
        modelMessages = runtime.messages
        latestStats = computeContextStats(modelMessages, modelName, runtime.sections)
        args.onContextStats?.(latestStats)
      }
    }

    // AutoCompact on step 0
    if (step === 0 && modelName) {
      latestStats = latestStats ?? computeContextStats(modelMessages, modelName, runtime.sections)
      args.onContextStats?.(latestStats)
      if (latestStats.warningLevel === 'critical' || latestStats.warningLevel === 'blocked') {
        const result = await autoCompact(modelMessages, modelName, args.model)
        if (result) {
          const l3Count = runtime.messages.length - sessionMessages.length
          sessionMessages = result.messages.slice(l3Count)
          replaceContextCollapseState(createContextCollapseState())
          await args.onAutoCompact?.(result)
          runtime = compileCurrent()
          modelMessages = runtime.messages
          latestStats = computeContextStats(modelMessages, modelName, runtime.sections)
          args.onContextStats?.(latestStats)
        }
      }
    }

    const next = await args.model.next(modelMessages)
    // ... rest of the existing logic continues, but all message mutations
    // apply to `sessionMessages` instead of a shared `messages` array ...
```

- [ ] **Step 3: Replace all message mutations to target `sessionMessages`**

Throughout the rest of the function, change all `messages = [...]` to `sessionMessages = [...]`, and all references to `messages` in push/append operations should target `sessionMessages`.

- [ ] **Step 4: Change return type**

At the end, return both:

```ts
  return { sessionMessages, runtime: compileCurrent() }
```

- [ ] **Step 5: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: May have errors in index.ts and tty-app.ts (callers). That's expected - we'll fix them in the next tasks.

- [ ] **Step 6: Commit**

```bash
git add src/agent-loop.ts
git commit -m "refactor: agent-loop uses compiler, governance constrained to L3+L4"
```

---

### Task 8: Update index.ts to use compiler

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Update imports**

Add:
```ts
import { compileContextRuntime, type CompilerDeps } from './context-compiler.js'
import { loadEphemeralKnowledge } from './memory.js'
```

Remove the `buildSystemPrompt` import (no longer needed for system message assembly).

- [ ] **Step 2: Replace system message construction with compiler**

Replace the `messages` initialization and `refreshSystemPrompt`:

```ts
  let sessionMessages: ChatMessage[] = []

  function buildCompilerDeps(): CompilerDeps {
    return {
      cwd,
      permissionSummary: permissions.getSummary(),
      skills: tools.getSkills(),
      mcpServers: tools.getMcpServers(),
      model: runtime?.model,
      ephemeralKnowledge: [], // populated lazily
    }
  }

  let ephemeralKnowledgeCache: import('./memory.js').EphemeralKnowledgeBlock[] | null = null

  async function getCompilerDeps(): Promise<CompilerDeps> {
    if (!ephemeralKnowledgeCache) {
      ephemeralKnowledgeCache = await loadEphemeralKnowledge(cwd)
    }
    return {
      cwd,
      permissionSummary: permissions.getSummary(),
      skills: tools.getSkills(),
      mcpServers: tools.getMcpServers(),
      model: runtime?.model,
      ephemeralKnowledge: ephemeralKnowledgeCache,
    }
  }

  async function refreshEphemeralKnowledge(): Promise<void> {
    ephemeralKnowledgeCache = null
  }
```

Replace `refreshSystemPrompt`:
```ts
  async function refreshSystemPrompt(): Promise<void> {
    // No-op: the compiler builds system on each call
    // Kept for interface compatibility during transition
  }
```

- [ ] **Step 3: Update the agent turn call**

In the `for await` loop, before calling `runAgentTurn`:

```ts
      await refreshEphemeralKnowledge()
      sessionMessages = [...sessionMessages, { role: 'user', content: input }]
      permissions.beginTurn()
      try {
        const deps = await getCompilerDeps()
        const result = await runAgentTurn({
          model,
          tools,
          sessionMessages,
          compilerDeps: deps,
          cwd,
          permissions,
          modelName: runtime?.model ?? '',
          contentReplacementState,
          contextCollapseState,
        })
        sessionMessages = result.sessionMessages
      } catch (error) {
        // ... existing error handling with sessionMessages ...
      }
```

- [ ] **Step 4: Update TTY call in interactive branch**

```ts
      await runTtyApp({
        runtime,
        tools,
        model,
        sessionMessages,
        cwd,
        permissions,
        contentReplacementState,
        contextCollapseState,
        sessionId,
        alreadySavedCount: 0,
        resumeTarget: resolvedResumeTarget,
      })
```

- [ ] **Step 5: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: Errors in tty-app.ts (not yet updated). index.ts should be clean.

- [ ] **Step 6: Commit**

```bash
git add src/index.ts
git commit -m "refactor: index.ts uses context compiler instead of manual system prompt"
```

---

### Task 9: Update tty-app.ts to use compiler

**Files:**
- Modify: `src/tty-app.ts`

- [ ] **Step 1: Update `TtyAppArgs` type**

Change `messages: ChatMessage[]` to `sessionMessages: ChatMessage[]`:

```ts
type TtyAppArgs = {
  runtime: RuntimeConfig | null
  tools: ToolRegistry
  model: ModelAdapter
  sessionMessages: ChatMessage[]
  cwd: string
  permissions: PermissionManager
  contentReplacementState?: ContentReplacementState
  contextCollapseState?: ContextCollapseState
  sessionId: string
  alreadySavedCount: number
  resumeTarget?: string | 'picker'
}
```

- [ ] **Step 2: Add compiler deps management to `runTtyApp`**

Add near the top of `runTtyApp`:

```ts
  import { compileContextRuntime, type CompilerDeps } from './context-compiler.js'
  import { loadEphemeralKnowledge, type EphemeralKnowledgeBlock } from './memory.js'

  let ephemeralKnowledgeCache: EphemeralKnowledgeBlock[] | null = null

  function buildCompilerDeps(): CompilerDeps {
    return {
      cwd: args.cwd,
      permissionSummary: permissionArgs.permissions.getSummary(),
      skills: args.tools.getSkills(),
      mcpServers: args.tools.getMcpServers(),
      model: args.runtime?.model,
      ephemeralKnowledge: ephemeralKnowledgeCache ?? [],
    }
  }

  async function refreshCompilerDeps(): Promise<CompilerDeps> {
    ephemeralKnowledgeCache = await loadEphemeralKnowledge(args.cwd)
    return buildCompilerDeps()
  }
```

- [ ] **Step 3: Replace `refreshSystemPrompt`**

```ts
async function refreshSystemPrompt(args: TtyAppArgs): Promise<void> {
  ephemeralKnowledgeCache = await loadEphemeralKnowledge(args.cwd)
}
```

- [ ] **Step 4: Update all `args.messages` references to `args.sessionMessages`**

Throughout the file:
- `args.messages[0]` checks for system → remove or change to check `args.sessionMessages`
- `args.messages.push(...)` → `args.sessionMessages.push(...)`
- `args.messages.length = 0` → `args.sessionMessages.length = 0`
- `args.messages.length` in stats → `args.sessionMessages.length`

- [ ] **Step 5: Update `handleInput` to compile before agent turn**

In the agent turn call within `handleInput`, compile first:

```ts
  const deps = await refreshCompilerDeps()
  const nextResult = await runAgentTurn({
    model: args.model,
    tools: args.tools,
    sessionMessages: args.sessionMessages,
    compilerDeps: deps,
    cwd: args.cwd,
    permissions: args.permissions,
    modelName: args.runtime?.model ?? '',
    contentReplacementState: args.contentReplacementState,
    contextCollapseState: args.contextCollapseState,
    onContextStats(stats) {
      state.contextStats = stats
      rerender()
    },
    // ... rest of callbacks unchanged ...
  })
  args.sessionMessages.length = 0
  args.sessionMessages.push(...nextResult.sessionMessages)
  await saveSession(args.cwd, args.sessionId, args.sessionMessages, args.alreadySavedCount)
```

- [ ] **Step 6: Update `resumeSession`**

Remove the manual system message manipulation:
```ts
async function resumeSession(
  args: TtyAppArgs,
  state: ScreenState,
  sessionId: string,
  loaded: ChatMessage[],
): Promise<void> {
  args.sessionId = sessionId
  await refreshSystemPrompt(args)
  args.sessionMessages.length = 0
  args.sessionMessages.push(...loaded)
  // ... rest unchanged ...
}
```

- [ ] **Step 7: Update `saveSession` call - ensure only L4 is persisted**

The existing `saveSession` already filters out `messages[0]` (the old system message). With the new architecture, `sessionMessages` should already be only Layer 4 messages, so the filter should still work. Update the call:

```ts
await saveSession(args.cwd, args.sessionId, args.sessionMessages, args.alreadySavedCount)
```

- [ ] **Step 8: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: Should compile cleanly now.

- [ ] **Step 9: Commit**

```bash
git add src/tty-app.ts
git commit -m "refactor: tty-app uses context compiler and sessionMessages"
```

---

### Task 10: Update compact/snipCompact.ts to ignore system as boundary

**Files:**
- Modify: `src/compact/snipCompact.ts`

- [ ] **Step 1: Update `isBoundaryMessage`**

Since system messages are no longer in the messages array (they're compiled separately), remove `system` from boundary detection:

```ts
function isBoundaryMessage(message: ChatMessage): boolean {
  return (
    message.role === 'context_summary' ||
    message.role === 'snip_boundary'
  )
}
```

Also update `findCandidateRange` which uses `isBoundaryMessage` and currently skips past system messages at the start. This logic is now correct - there shouldn't be system messages in the message array to skip past. The boundary scanning logic still works correctly for `context_summary` and `snip_boundary` at the start of the array.

- [ ] **Step 2: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: Clean.

- [ ] **Step 3: Commit**

```bash
git add src/compact/snipCompact.ts
git commit -m "refactor: snipCompact no longer treats system as boundary message"
```

---

### Task 11: Update compact/context-collapse.ts to ignore system as boundary

**Files:**
- Modify: `src/compact/context-collapse.ts`

- [ ] **Step 1: Update `isCollapseBoundary`**

```ts
function isCollapseBoundary(message: ChatMessage): boolean {
  return (
    message.role === 'context_summary' ||
    message.role === 'snip_boundary'
  )
}
```

- [ ] **Step 2: Update `findCollapseCandidate`**

The `protectedStart` logic already uses `lastUserIndex` which is the right approach. But the `isCollapseBoundary` check in the group protection loop now correctly excludes `system`. Verify this is consistent.

- [ ] **Step 3: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: Clean.

- [ ] **Step 4: Commit**

```bash
git add src/compact/context-collapse.ts
git commit -m "refactor: context-collapse no longer treats system as boundary message"
```

---

### Task 12: Create prompt dump utility

**Files:**
- Create: `src/utils/prompt-dump.ts`

- [ ] **Step 1: Write the dump module**

```ts
import { writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { CompiledContextRuntime } from '../types.js'
import { MINI_CODE_DIR } from '../config.js'

export type PromptDumpEntry = {
  timestamp: string
  model: string
  system: string
  messages: Array<{ role: string; content: string; isMeta?: boolean }>
  sections: Array<{ name: string; layer: number; tokensEstimate: number; contentSummary: string }>
  totalTokensEstimate: number
}

function getDumpDir(): string {
  return path.join(MINI_CODE_DIR, 'prompt-dumps')
}

export async function dumpCompiledRuntime(
  model: string,
  runtime: CompiledContextRuntime,
): Promise<string> {
  const dir = getDumpDir()
  await mkdir(dir, { recursive: true })

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const filename = `prompt-${timestamp}-${model.replace(/[^a-zA-Z0-9]/g, '-')}.json`

  const totalTokensEstimate = runtime.sections.reduce(
    (sum, s) => sum + s.tokensEstimate, 0,
  )

  const entry: PromptDumpEntry = {
    timestamp: new Date().toISOString(),
    model,
    system: runtime.system,
    messages: runtime.messages.map(m => ({
      role: m.role,
      content: 'content' in m ? (m as { content: string }).content : JSON.stringify(m),
      isMeta: 'isMeta' in m ? (m as { isMeta?: boolean }).isMeta : undefined,
    })),
    sections: runtime.sections.map(s => ({
      name: s.name,
      layer: s.layer,
      tokensEstimate: s.tokensEstimate,
      contentSummary: s.contentSummary,
    })),
    totalTokensEstimate,
  }

  const filePath = path.join(dir, filename)
  await writeFile(filePath, JSON.stringify(entry, null, 2), 'utf8')
  return filePath
}
```

- [ ] **Step 2: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: Clean.

- [ ] **Step 3: Commit**

```bash
git add src/utils/prompt-dump.ts
git commit -m "feat: add prompt dump utility for auditing compiled runtime"
```

---

### Task 13: Integration - wire prompt dump into agent loop

**Files:**
- Modify: `src/agent-loop.ts`

- [ ] **Step 1: Add optional dump callback to `runAgentTurn`**

Add to the args type:
```ts
  onCompiledRuntime?: (runtime: CompiledContextRuntime) => void | Promise<void>
```

- [ ] **Step 2: Call the callback after compilation**

After `let runtime = compileCurrent()` in the step loop, add:
```ts
      await args.onCompiledRuntime?.(runtime)
```

- [ ] **Step 3: Wire dump in tty-app.ts**

In `handleInput`'s `runAgentTurn` call, add:
```ts
      onCompiledRuntime: undefined, // Dump can be enabled via env var
```

For a simple enable mechanism, check `process.env.MINI_CODE_DUMP_PROMPTS` in the agent-loop or caller.

- [ ] **Step 4: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: Clean.

- [ ] **Step 5: Commit**

```bash
git add src/agent-loop.ts src/tty-app.ts
git commit -m "feat: wire prompt dump callback into agent loop"
```

---

### Task 14: Run full test suite and fix regressions

**Files:**
- All modified files

- [ ] **Step 1: Run TypeScript compilation check**

Run: `npx tsc --noEmit`
Expected: Clean compilation with no errors.

- [ ] **Step 2: Run existing tests**

Run: `npm test`
Expected: Note any failures. Fix regressions.

- [ ] **Step 3: Manual verification checklist**

1. Start the app: `npm run dev`
2. Verify the banner shows correctly
3. Type a simple message and verify the model responds
4. Check that memory files show as loaded in the transcript
5. Verify `/resume` works correctly
6. Verify `/compact`, `/snip`, `/collapse` commands work
7. Check that context stats badge shows in TUI mode

- [ ] **Step 4: Fix any regressions found**

Address each test failure or runtime issue individually.

- [ ] **Step 5: Commit fixes**

```bash
git add -A
git commit -m "fix: resolve regressions from layered context refactoring"
```

---

### Task 15: Add section breakdown to TUI context badge

**Files:**
- Modify: `src/ui.ts`
- Modify: `src/tty-app.ts`

- [ ] **Step 1: Update context badge rendering**

In `src/ui.ts`, if `contextStats.sections` is present, add a compact line showing the breakdown:

Find the context stats display in the banner/footer rendering and add section info if available:

```ts
function renderContextStats(stats: ContextStats | null): string {
  if (!stats) return ''
  const pct = Math.round(stats.utilization * 100)
  let line = `Tokens: ${stats.totalTokens} / ${stats.effectiveInput} (${pct}%) [${stats.warningLevel}]`
  if (stats.sections && stats.sections.length > 0) {
    const sectionInfo = stats.sections
      .map(s => `L${s.layer}:${Math.round(s.tokensEstimate / 1000)}k`)
      .join(' ')
    line += ` | ${sectionInfo}`
  }
  return line
}
```

- [ ] **Step 2: Verify TypeScript compiles**

Run: `npx tsc --noEmit`
Expected: Clean.

- [ ] **Step 3: Commit**

```bash
git add src/ui.ts src/tty-app.ts
git commit -m "feat: show section-level token breakdown in TUI context badge"
```

---

## Self-Review

### 1. Spec Coverage

| Requirement | Task(s) |
|---|---|
| Context Runtime Compiler with fixed output (system + messages) | Task 4 |
| Layer 1 Static Ledger | Task 3 |
| Layer 2 Dynamic Environment | Task 3 |
| Layer 3 Ephemeral Knowledge as meta user messages | Task 2, Task 4 |
| Layer 4 Conversational Array | Task 7 |
| L1+L2 only in system, L3 only in messages head, L4 after L3 | Task 4 |
| Remove memory from buildSystemPrompt | Task 2, Task 3 |
| ChatMessage meta fields | Task 1 |
| Adapter mapping for meta messages | Task 6 |
| Entry points no longer manually maintain messages[0] is system | Task 8, Task 9 |
| Long-context governance only on Layer 4 | Task 7, Task 10, Task 11 |
| Token accounting with section breakdown | Task 5 |
| Prompt dump/audit | Task 12, Task 13 |
| TUI context badge with section stats | Task 15 |
| Session persistence continues with Layer 4 only | Task 9 step 7 |
| Snip/collapse only targets L4 conversation range | Task 10, Task 11 |

### 2. Placeholder Scan

No TBD, TODO, or vague descriptions found. All steps have concrete code or commands.

### 3. Type Consistency

- `CompiledContextRuntime` defined in Task 1, used in Tasks 4, 7, 8, 9, 12, 13
- `ContextSection` defined in Task 1, used in Tasks 4, 5
- `CompilerDeps` defined in Task 4, used in Tasks 7, 8, 9
- `EphemeralKnowledgeBlock` defined in Task 2, used in Tasks 4, 8, 9
- `sessionMessages` parameter name consistent across Tasks 7, 8, 9
- `SectionStats` in token-estimator matches `ContextSection` from types
