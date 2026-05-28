# Tools/Skills Orchestration Refactor — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the current `ToolRegistry + skills summary + load_skill` lightweight orchestration with a unified `OperationalCapability Registry` using a five-layer architecture: static filtering, namespace dedup, hard routing hints, deferred retrieval activation, and budget tiering.

**Architecture:** Introduce `OperationalCapability` as a unified type covering native tools, MCP tools, and skill workflows. Native core tools stay resident with full schemas. MCP tools, plugins, and skills default to shadow schemas (legal tool definitions with `[DEFERRED CAPABILITY]` marker and empty `input_schema`) and must be activated via `registry_search`. Delete `load_skill` — skills register as deferred capabilities whose `instructionPrompt` is injected into context upon activation. Add hard routing rules prohibiting shell-based file operations.

**Tech Stack:** TypeScript, Node.js, Zod, Anthropic API

---

## File Structure

| File | Action | Responsibility |
|------|--------|----------------|
| `src/tool.ts` | **Rewrite** | `OperationalCapability` type, extended `ToolRegistry` with `compileVisibleTools()`, activation tracking, shadow schema generation, execute interception |
| `src/tool-search.ts` | **Create** | `searchCapabilities()` pure-text multi-dimensional retrieval algorithm |
| `src/tools/registry-search.ts` | **Create** | `registry_search` resident tool definition |
| `src/tools/load-skill.ts` | **Delete** | Removed; replaced by deferred skill capability activation |
| `src/tools/index.ts` | **Modify** | Updated registration flow: native tools resident, MCP/skills as deferred capabilities |
| `src/anthropic-adapter.ts` | **Modify** | `compileVisibleTools()` replaces `list()`, cache breakpoint on shadow segment tail |
| `src/prompt.ts` | **Modify** | Add Routing Rules and Anti-Patterns sections, restructure L2 for capability governance |
| `src/context-compiler.ts` | **Modify** | Accept capability governance state, pass through to L2, budget-tier capability display |
| `src/mcp.ts` | **Modify** | `createMcpBackedTools` returns `OperationalCapability[]` with deferred policy instead of full `ToolDefinition[]` |
| `src/skills.ts` | **Modify** | Add `extractSearchHints()`, `generateFallbackHints()`, skill→capability conversion |
| `src/agent-loop.ts` | **Modify** | Handle activated skill instruction prompt injection |
| `src/types.ts` | **Modify** | Add capability-related types to context system |
| `test/tool-search.test.ts` | **Create** | Search algorithm unit tests |
| `test/tool-registry.test.ts` | **Create** | Shadow schema, activation, cache ordering, execute interception tests |
| `test/prompt-context.test.ts` | **Modify** | Routing rules, anti-patterns, L2 capability governance tests |

---

### Task 1: Define OperationalCapability types and extend ToolRegistry core

**Files:**
- Modify: `src/tool.ts` (full rewrite, ~129 → ~350 lines)

**Context:** The current `ToolRegistry` is a flat list of `ToolDefinition[]`. We extend it with capability tracking, shadow schema generation, activation state, and `compileVisibleTools()`. The `execute()` method gains shadow-tool interception. The `list()` method is kept for backward compat during transition but marked deprecated.

- [ ] **Step 1: Add new types at top of tool.ts**

Replace the existing imports and type definitions (lines 1-38) with:

```typescript
import { z } from 'zod'
import type { PermissionManager } from './permissions.js'
import type { SkillSummary } from './skills.js'
import type { McpServerSummary } from './mcp.js'

export type ToolContext = {
  cwd: string
  permissions?: PermissionManager
}

export type BackgroundTaskResult = {
  taskId: string
  type: 'local_bash'
  command: string
  pid: number
  status: 'running' | 'completed' | 'failed'
  startedAt: number
}

export type ToolResult = {
  ok: boolean
  output: string
  backgroundTask?: BackgroundTaskResult
  awaitUser?: boolean
}

export type ToolDefinition<TInput = unknown> = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  schema: z.ZodType<TInput>
  run(input: TInput, context: ToolContext): Promise<ToolResult>
}

// ── Operational Capability System ──

export type CapabilityKind = 'native' | 'mcp' | 'skill'

export type CapabilitySource = 'builtin' | 'project' | 'user' | 'mcp' | 'plugin'

export type DeferPolicy = 'resident' | 'deferred'

export interface OperationalCapability {
  /** Unique identifier (tool name for native/mcp, skill name for skills) */
  id: string
  /** Display name */
  name: string
  /** Source category */
  source: CapabilitySource
  /** Capability kind */
  kind: CapabilityKind
  /** Search hints for registry_search matching */
  searchHints: string[]
  /** When-to-use guidance shown after activation */
  whenToUse?: string
  /** Defer policy: resident = always visible full schema, deferred = shadow until activated */
  deferPolicy: DeferPolicy
  /** Whether this capability is currently enabled */
  isEnabled: boolean
  /** Priority for dedup (higher = wins). native=100, project=80, user=70, mcp/plugin=50 */
  priority: number

  /** Full Anthropic tool definition (for resident or post-activation) */
  inputSchema: Record<string, unknown>
  /** Full description (for resident or post-activation) */
  description: string

  /** Shadow schema: legal tool def with [DEFERRED CAPABILITY] marker, empty input_schema */
  shadowSchema?: Record<string, unknown>
  shadowDescription?: string

  /** Execution: Zod schema + run function */
  schema?: z.ZodType<unknown>
  run?: (input: unknown, context: ToolContext) => Promise<ToolResult>

  /** Skill-specific: instruction prompt injected into context upon activation */
  instructionPrompt?: string

  /** MCP server name (for mcp kind) */
  mcpServer?: string
  /** Original MCP tool name (for mcp kind) */
  mcpToolName?: string
}

// ── Context for compileVisibleTools ──

export interface CapabilityVisibilityContext {
  permissionMode?: string
  envFlags?: Record<string, string>
  featureFlags?: Record<string, boolean>
  /** Set of capability IDs that have been activated this session */
  activatedCapabilities: Set<string>
}

// ── Compiled tool list output ──

export interface CompiledToolList {
  /** Resident tools with full schemas (always visible) */
  residentTools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>
  /** Shadow schemas for deferred capabilities */
  shadowTools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>
  /** Activated full schemas appended after shadow segment */
  activatedTools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>
}
```

- [ ] **Step 2: Rewrite ToolRegistry class**

Replace the entire class (lines 40-129) with:

```typescript
type ToolRegistryMetadata = {
  skills?: SkillSummary[]
  mcpServers?: McpServerSummary[]
}

export class ToolRegistry {
  private readonly toolsStore: ToolDefinition[]
  private metadataStore: ToolRegistryMetadata
  private readonly disposers: Array<() => Promise<void>> = []

  // ── Capability registry ──
  private capabilities: OperationalCapability[] = []
  private activatedIds: Set<string> = new Set()
  private residentToolDefs: ToolDefinition[] = []

  constructor(
    tools: ToolDefinition[],
    metadata: ToolRegistryMetadata = {},
    disposer?: () => Promise<void>,
  ) {
    this.toolsStore = [...tools]
    this.residentToolDefs = [...tools]
    this.metadataStore = metadata
    if (disposer) {
      this.disposers.push(disposer)
    }
  }

  // ── Legacy API (kept for backward compat during transition) ──

  /** @deprecated Use compileVisibleTools() for API requests, find()/execute() for runtime */
  list(): ToolDefinition[] {
    return this.toolsStore
  }

  getSkills(): SkillSummary[] {
    return this.metadataStore.skills ?? []
  }

  getMcpServers(): McpServerSummary[] {
    return this.metadataStore.mcpServers ?? []
  }

  setMcpServers(servers: McpServerSummary[]): void {
    this.metadataStore = { ...this.metadataStore, mcpServers: [...servers] }
  }

  addTools(nextTools: ToolDefinition[]): void {
    const existingNames = new Set(this.toolsStore.map(t => t.name))
    for (const tool of nextTools) {
      if (existingNames.has(tool.name)) continue
      this.toolsStore.push(tool)
      existingNames.add(tool.name)
    }
  }

  addDisposer(disposer: () => Promise<void>): void {
    this.disposers.push(disposer)
  }

  find(name: string): ToolDefinition | undefined {
    return this.toolsStore.find(tool => tool.name === name)
  }

  // ── Capability API ──

  /** Register capabilities (native resident tools) */
  registerResidentCapabilities(capabilities: OperationalCapability[]): void {
    for (const cap of capabilities) {
      cap.deferPolicy = 'resident'
      cap.isEnabled = true
    }
    this.capabilities = [...this.capabilities, ...capabilities]
  }

  /** Register deferred capabilities (MCP tools, skills) */
  registerDeferredCapabilities(capabilities: OperationalCapability[]): void {
    for (const cap of capabilities) {
      cap.deferPolicy = 'deferred'
      // Build shadow schema
      cap.shadowDescription = `[DEFERRED CAPABILITY] ${cap.name} (${cap.kind}:${cap.source}). Call registry_search first to activate this capability. Search hint: try "${cap.searchHints.slice(0, 3).join(', ')}"`

      cap.shadowSchema = {
        type: 'object',
        properties: {},
        additionalProperties: false,
      }
    }
    this.capabilities = [...this.capabilities, ...capabilities]
  }

  /** Get all registered capabilities */
  getCapabilities(): OperationalCapability[] {
    return this.capabilities
  }

  /** Activate a deferred capability by ID */
  activateCapability(id: string): OperationalCapability | null {
    const cap = this.capabilities.find(c => c.id === id)
    if (!cap || cap.deferPolicy === 'resident') return null

    this.activatedIds.add(id)

    // Register the full tool definition for execute()
    if (cap.schema && cap.run) {
      const existing = this.toolsStore.find(t => t.name === id)
      if (!existing) {
        this.toolsStore.push({
          name: id,
          description: cap.description,
          inputSchema: cap.inputSchema,
          schema: cap.schema,
          run: cap.run,
        })
      }
    }

    return cap
  }

  /** Check if a capability is activated */
  isActivated(id: string): boolean {
    return this.activatedIds.has(id)
  }

  /** Get activated skill instruction prompts for context injection */
  getActivatedSkillPrompts(): string[] {
    const prompts: string[] = []
    for (const id of this.activatedIds) {
      const cap = this.capabilities.find(c => c.id === id)
      if (cap?.kind === 'skill' && cap.instructionPrompt) {
        prompts.push(cap.instructionPrompt)
      }
    }
    return prompts
  }

  /** Check if a tool name is a shadow (deferred but not yet activated) */
  isShadowTool(name: string): boolean {
    const cap = this.capabilities.find(c => c.id === name)
    return cap?.deferPolicy === 'deferred' && !this.activatedIds.has(name)
  }

  // ── Core: Compile visible tools for API request ──

  compileVisibleTools(context: CapabilityVisibilityContext): CompiledToolList {
    // 1. Filter by enabled, permissions, feature flags
    const eligible = this.capabilities.filter(cap => {
      if (!cap.isEnabled) return false
      if (cap.kind === 'mcp' && context.featureFlags?.mcp === false) return false
      if (cap.kind === 'skill' && context.featureFlags?.skills === false) return false
      return true
    })

    // 2. Dedup: by name, higher priority wins (native > project > user > mcp/plugin)
    const deduped = new Map<string, OperationalCapability>()
    for (const cap of eligible) {
      const existing = deduped.get(cap.name)
      if (!existing || cap.priority > existing.priority) {
        deduped.set(cap.name, cap)
      }
    }

    // 3. Build resident tools (always full schema)
    const residentTools: CompiledToolList['residentTools'] = []
    const shadowTools: CompiledToolList['shadowTools'] = []
    const activatedTools: CompiledToolList['activatedTools'] = []

    for (const cap of deduped.values()) {
      if (cap.deferPolicy === 'resident' || context.activatedCapabilities.has(cap.id)) {
        residentTools.push({
          name: cap.name,
          description: cap.description,
          input_schema: cap.inputSchema,
        })
      } else {
        shadowTools.push({
          name: cap.name,
          description: cap.shadowDescription ?? cap.description,
          input_schema: cap.shadowSchema ?? { type: 'object', properties: {}, additionalProperties: false },
        })
      }
    }

    // 4. Stable sort: resident by static order, shadow by kind/source/name
    // Resident order is fixed by registration order (native tools registered first)
    shadowTools.sort((a, b) => {
      const capA = deduped.get(a.name)
      const capB = deduped.get(b.name)
      if (!capA || !capB) return 0
      const kindOrder = { native: 0, skill: 1, mcp: 2 }
      const k = (kindOrder[capA.kind] ?? 3) - (kindOrder[capB.kind] ?? 3)
      if (k !== 0) return k
      const s = capA.source.localeCompare(capB.source)
      if (s !== 0) return s
      return capA.name.localeCompare(capB.name)
    })

    return { residentTools, shadowTools, activatedTools }
  }

  // ── Execute with shadow interception ──

  async execute(
    toolName: string,
    input: unknown,
    context: ToolContext,
  ): Promise<ToolResult> {
    // Shadow tool interception
    if (this.isShadowTool(toolName)) {
      const cap = this.capabilities.find(c => c.id === toolName)
      const hints = cap?.searchHints?.slice(0, 5).join('", "') ?? toolName
      return {
        ok: false,
        output: [
          `[DEFERRED CAPABILITY] "${toolName}" has not been activated yet.`,
          `This capability requires explicit activation before use.`,
          `Call registry_search with a query describing what you need.`,
          `Suggested search: registry_search({ query: "${hints}" })`,
        ].join('\n'),
      }
    }

    const tool = this.find(toolName)
    if (!tool) {
      return { ok: false, output: `Unknown tool: ${toolName}` }
    }

    const parsed = tool.schema.safeParse(input)
    if (!parsed.success) {
      return { ok: false, output: parsed.error.message }
    }

    try {
      return await tool.run(parsed.data, context)
    } catch (error) {
      return {
        ok: false,
        output: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async dispose(): Promise<void> {
    await Promise.all(this.disposers.map(d => d()))
  }
}
```

- [ ] **Step 3: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors (may have unused import warnings for new types — acceptable)

- [ ] **Step 4: Commit**

```bash
git add src/tool.ts
git commit -m "refactor: add OperationalCapability types and extend ToolRegistry with compileVisibleTools"
```

---

### Task 2: Implement capability search algorithm

**Files:**
- Create: `src/tool-search.ts`

**Context:** Pure-text multi-dimensional retrieval. Input: `OperationalCapability[]` + query string. Output: ranked matches with scores and hit reasons. Algorithm: exact name fast-path → `+term` mandatory filter → name token weighting → searchHints weighting → description weak match → Top-K truncation (K=10).

- [ ] **Step 1: Create src/tool-search.ts**

```typescript
import type { OperationalCapability } from './tool.js'

export interface SearchResult {
  capability: OperationalCapability
  score: number
  hitReasons: string[]
}

export interface SearchOptions {
  /** Maximum results to return (default 10) */
  topK?: number
}

// Common stop words to exclude from query parsing
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been',
  'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will',
  'would', 'could', 'should', 'may', 'might', 'can', 'shall',
  'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from',
  'as', 'into', 'through', 'during', 'before', 'after',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she',
  'it', 'its', 'they', 'them', 'their', 'this', 'that', 'these',
  'those', 'and', 'but', 'or', 'nor', 'not', 'so', 'if', 'then',
  'than', 'too', 'very', 'just', 'about', 'also',
])

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_\-+\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 0 && !STOP_WORDS.has(t))
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Search capabilities by query string.
 *
 * Algorithm:
 * 1. Extract mandatory +terms and optional terms from query
 * 2. Exact name match → instant top result (score 100)
 * 3. For each capability, compute weighted score:
 *    - Name token overlap (weight: 10 per token)
 *    - searchHints overlap (weight: 5 per token)
 *    - Description weak match (weight: 1 per token)
 *    - +term penalty: if mandatory terms missing, score = 0
 * 4. Sort by score descending, truncate to topK
 */
export function searchCapabilities(
  capabilities: OperationalCapability[],
  query: string,
  options: SearchOptions = {},
): SearchResult[] {
  const topK = options.topK ?? 10
  const rawQuery = query.trim()
  if (!rawQuery) return []

  // Parse +terms (mandatory) and regular terms
  const allTokens = tokenize(rawQuery)
  const mandatoryTerms: string[] = []
  const optionalTerms: string[] = []

  for (const token of allTokens) {
    if (token.startsWith('+') && token.length > 1) {
      mandatoryTerms.push(token.slice(1))
    } else {
      optionalTerms.push(token)
    }
  }

  const queryTokens = [...mandatoryTerms, ...optionalTerms]
  if (queryTokens.length === 0) return []

  // Fast path: exact name match
  const queryLower = rawQuery.toLowerCase()
  for (const cap of capabilities) {
    if (!cap.isEnabled) continue
    if (
      cap.name.toLowerCase() === queryLower ||
      cap.id.toLowerCase() === queryLower
    ) {
      return [{
        capability: cap,
        score: 100,
        hitReasons: ['exact name match'],
      }]
    }
  }

  // Fast path: exact prefix match (e.g., "mcp__github" matches mcp tools)
  for (const cap of capabilities) {
    if (!cap.isEnabled) continue
    if (cap.name.toLowerCase().startsWith(queryLower)) {
      return [{
        capability: cap,
        score: 95,
        hitReasons: ['name prefix match'],
      }]
    }
  }

  const results: SearchResult[] = []

  for (const cap of capabilities) {
    if (!cap.isEnabled) continue

    // Check mandatory +terms
    let missingMandatory = false
    for (const mt of mandatoryTerms) {
      const found =
        cap.name.toLowerCase().includes(mt) ||
        cap.searchHints.some(h => h.toLowerCase().includes(mt)) ||
        cap.description.toLowerCase().includes(mt)
      if (!found) {
        missingMandatory = true
        break
      }
    }
    if (missingMandatory) continue

    let score = 0
    const hitReasons: string[] = []

    // Name token matching (weight: 10)
    const nameTokens = tokenize(cap.name)
    let nameHits = 0
    for (const qt of queryTokens) {
      for (const nt of nameTokens) {
        if (nt.includes(qt) || qt.includes(nt)) {
          nameHits += 1
        }
      }
    }
    if (nameHits > 0) {
      score += nameHits * 10
      hitReasons.push(`name:${nameHits}`)
    }

    // Search hints matching (weight: 5)
    let hintHits = 0
    for (const qt of queryTokens) {
      for (const hint of cap.searchHints) {
        const hintTokens = tokenize(hint)
        for (const ht of hintTokens) {
          if (ht.includes(qt) || qt.includes(ht)) {
            hintHits += 1
          }
        }
      }
    }
    if (hintHits > 0) {
      score += hintHits * 5
      hitReasons.push(`hints:${hintHits}`)
    }

    // Description weak match (weight: 1)
    let descHits = 0
    const descTokens = tokenize(cap.description)
    for (const qt of queryTokens) {
      for (const dt of descTokens) {
        if (dt.includes(qt) || qt.includes(dt)) {
          descHits += 1
        }
      }
    }
    if (descHits > 0) {
      score += descHits * 1
      hitReasons.push(`desc:${descHits}`)
    }

    if (score > 0) {
      results.push({ capability: cap, score, hitReasons })
    }
  }

  // Sort by score descending
  results.sort((a, b) => b.score - a.score)

  return results.slice(0, topK)
}
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 3: Commit**

```bash
git add src/tool-search.ts
git commit -m "feat: add capability search algorithm (exact match, +terms, weighted scoring, Top-K)"
```

---

### Task 3: Create registry_search resident tool

**Files:**
- Create: `src/tools/registry-search.ts`

**Context:** The `registry_search` tool is a resident (always-visible) tool that the model calls to activate deferred capabilities. It searches the registry, returns ranked results, and activates the top match automatically if confidence is high enough.

- [ ] **Step 1: Create src/tools/registry-search.ts**

```typescript
import { z } from 'zod'
import type { ToolDefinition, ToolContext, ToolRegistry } from '../tool.js'
import { searchCapabilities } from '../tool-search.js'

type RegistrySearchInput = {
  query: string
}

export function createRegistrySearchTool(getRegistry: () => ToolRegistry): ToolDefinition<RegistrySearchInput> {
  return {
    name: 'registry_search',
    description:
      'Search for available capabilities (skills, MCP tools, plugins) that are not currently visible. ' +
      'Use this BEFORE attempting to use any tool that was described as [DEFERRED CAPABILITY]. ' +
      'Upon finding a match, the capability will be activated and its full tool definition becomes available in the next turn. ' +
      'Query with descriptive terms: what you want to accomplish, not tool names you are guessing.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural-language description of what you want to do. Use +term for mandatory keywords. Example: "search code for patterns" or "+git +commit history"',
        },
      },
      required: ['query'],
    },
    schema: z.object({
      query: z.string().min(1).max(500),
    }),
    async run(input: RegistrySearchInput, context: ToolContext) {
      const registry = getRegistry()
      const capabilities = registry.getCapabilities()

      // Only search deferred capabilities that aren't yet activated
      const searchable = capabilities.filter(
        c => c.deferPolicy === 'deferred' && !registry.isActivated(c.id),
      )

      const results = searchCapabilities(searchable, input.query, { topK: 10 })

      if (results.length === 0) {
        return {
          ok: true,
          output: [
            'No matching deferred capabilities found.',
            `Query: "${input.query}"`,
            `Deferred capabilities available: ${searchable.length}`,
            '',
            'Try broader search terms or check /tools for a full listing.',
          ].join('\n'),
        }
      }

      // Auto-activate top result if score >= 80 (strong match)
      const activated: string[] = []
      if (results[0]!.score >= 80) {
        const activated_cap = registry.activateCapability(results[0]!.capability.id)
        if (activated_cap) {
          activated.push(results[0]!.capability.id)
        }
      }

      const lines: string[] = [
        `Found ${results.length} matching capabilities (query: "${input.query}"):`,
        '',
      ]

      for (let i = 0; i < results.length; i++) {
        const r = results[i]!
        const cap = r.capability
        const marker = activated.includes(cap.id) ? ' [ACTIVATED]' : ''
        lines.push(
          `${i + 1}. ${cap.name} (${cap.kind}:${cap.source}) score=${r.score}${marker}`,
        )
        lines.push(`   ${cap.description.slice(0, 120)}`)
        if (cap.searchHints.length > 0) {
          lines.push(`   hints: ${cap.searchHints.slice(0, 5).join(', ')}`)
        }
        if (cap.whenToUse) {
          lines.push(`   when to use: ${cap.whenToUse}`)
        }
        lines.push('')
      }

      if (activated.length === 0 && results[0]!.score >= 50) {
        lines.push(
          `Top result confidence is moderate (score=${results[0]!.score}). ` +
          `To activate "${results[0]!.capability.name}", call registry_search with a more specific query.`,
        )
      }

      return { ok: true, output: lines.join('\n') }
    },
  }
}
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 3: Commit**

```bash
git add src/tools/registry-search.ts
git commit -m "feat: add registry_search resident tool for deferred capability activation"
```

---

### Task 4: Add skill-to-capability conversion in skills.ts

**Files:**
- Modify: `src/skills.ts`

**Context:** Add `extractSearchHints()`, `generateFallbackHints()`, and `skillToCapability()` functions. These convert discovered skills into `OperationalCapability` objects with proper search hints. Runs before Task 6 (tools/index.ts) which imports `skillToCapability`.

- [ ] **Step 1: Rewrite src/tools/index.ts**

Replace the entire file:

```typescript
import type { McpServerConfig, RuntimeConfig } from '../config.js'
import type { McpServerSummary } from '../mcp.js'
import type { OperationalCapability } from '../tool.js'
import { createMcpBackedTools } from '../mcp.js'
import { discoverSkills, skillToCapability } from '../skills.js'
import { ToolRegistry } from '../tool.js'
import { askUserTool } from './ask-user.js'
import { editFileTool } from './edit-file.js'
import { grepFilesTool } from './grep-files.js'
import { listFilesTool } from './list-files.js'
import { modifyFileTool } from './modify-file.js'
import { patchFileTool } from './patch-file.js'
import { readFileTool } from './read-file.js'
import { runCommandTool } from './run-command.js'
import { webFetchTool } from './web-fetch.js'
import { webSearchTool } from './web-search.js'
import { writeFileTool } from './write-file.js'
import { createRegistrySearchTool } from './registry-search.js'

function summarizeServerEndpoint(config: McpServerConfig): string {
  const remoteUrl = config.url?.trim()
  if (remoteUrl) return remoteUrl
  const command = config.command?.trim() ?? ''
  const args = config.args?.join(' ') ?? ''
  return `${command} ${args}`.trim()
}

function buildConnectingMcpSummaries(
  mcpServers: Record<string, McpServerConfig>,
): McpServerSummary[] {
  return Object.entries(mcpServers).map(([name, config]) => ({
    name,
    command: summarizeServerEndpoint(config),
    status: config.enabled === false ? 'disabled' : 'connecting',
    toolCount: 0,
    protocol:
      config.protocol === 'auto' || config.protocol === undefined
        ? undefined
        : config.protocol,
  }))
}

// Priority constants
const PRIORITY_NATIVE = 100
const PRIORITY_PROJECT = 80
const PRIORITY_USER = 70
const PRIORITY_MCP = 50

export async function createDefaultToolRegistry(args: {
  cwd: string
  runtime: RuntimeConfig | null
}): Promise<ToolRegistry> {
  const skills = await discoverSkills(args.cwd)
  const mcpServers = args.runtime?.mcpServers ?? {}

  // Create registry with native tools as the initial ToolDefinition set
  const nativeTools = [
    askUserTool,
    listFilesTool,
    grepFilesTool,
    readFileTool,
    writeFileTool,
    modifyFileTool,
    editFileTool,
    patchFileTool,
    runCommandTool,
    webFetchTool,
    webSearchTool,
  ]

  const registry = new ToolRegistry(nativeTools, {
    skills,
    mcpServers: buildConnectingMcpSummaries(mcpServers),
  })

  // Register native tools as resident capabilities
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
    run: tool.run,
  }))

  registry.registerResidentCapabilities(residentCapabilities)

  // Register registry_search as resident (needs registry reference for search)
  const searchTool = createRegistrySearchTool(() => registry)
  registry.registerResidentCapabilities([{
    id: 'registry_search',
    name: 'registry_search',
    source: 'builtin' as const,
    kind: 'native' as const,
    searchHints: ['search', 'find', 'discover', 'capability', 'skill', 'mcp', 'plugin', 'tool', 'activate', 'deferred'],
    deferPolicy: 'resident' as const,
    isEnabled: true,
    priority: PRIORITY_NATIVE,
    inputSchema: searchTool.inputSchema,
    description: searchTool.description,
    schema: searchTool.schema,
    run: searchTool.run,
  }])

  // Also add to toolsStore so find() works
  registry.addTools([searchTool])

  // Register skills as deferred capabilities
  const skillCapabilities = skills.map(s => skillToCapability(s))
  registry.registerDeferredCapabilities(skillCapabilities)

  return registry
}

function buildNativeSearchHints(name: string, description: string): string[] {
  // Pre-defined hints for each native tool
  const known: Record<string, string[]> = {
    ask_user: ['ask', 'question', 'user', 'clarify', 'prompt', 'input'],
    list_files: ['list', 'directory', 'files', 'ls', 'folder', 'structure'],
    grep_files: ['grep', 'search', 'code', 'find', 'pattern', 'regex', 'content'],
    read_file: ['read', 'file', 'view', 'open', 'content', 'cat'],
    write_file: ['write', 'file', 'create', 'save', 'output'],
    modify_file: ['modify', 'edit', 'change', 'line', 'replace', 'update'],
    edit_file: ['edit', 'search', 'replace', 'find', 'string', 'substitute'],
    patch_file: ['patch', 'diff', 'unified', 'apply', 'hunk'],
    run_command: ['run', 'command', 'shell', 'bash', 'execute', 'terminal', 'build', 'test', 'npm', 'git'],
    web_fetch: ['fetch', 'web', 'http', 'url', 'download', 'page'],
    web_search: ['search', 'web', 'internet', 'find', 'google', 'query'],
  }
  if (known[name]) return known[name]!

  const tokens = new Set<string>()
  for (const t of name.toLowerCase().split(/[_\-\s]+/)) {
    if (t.length > 1) tokens.add(t)
  }
  for (const t of description.toLowerCase().split(/\s+/)) {
    if (t.length > 3 && !tokens.has(t)) tokens.add(t)
  }
  return [...tokens].slice(0, 8)
}

export async function hydrateMcpTools(args: {
  cwd: string
  runtime: RuntimeConfig | null
  tools: ToolRegistry
}): Promise<void> {
  const mcp = await createMcpBackedTools({
    cwd: args.cwd,
    mcpServers: args.runtime?.mcpServers ?? {},
  })

  // Register MCP tools as deferred capabilities (not full tools)
  args.tools.registerDeferredCapabilities(mcp.capabilities)
  args.tools.setMcpServers(mcp.servers)
  args.tools.addDisposer(mcp.dispose)
}
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Errors about missing exports from skills.ts and mcp.ts (will be fixed in Tasks 9 and 10). For now, note expected errors.

- [ ] **Step 3: Commit**

```bash
git add src/tools/index.ts
git commit -m "refactor: update tool registration flow for capability registry (resident + deferred)"
```

---

### Task 5: Add skill-to-capability conversion in skills.ts

**Files:**
- Modify: `src/skills.ts`

**Context:** Add `extractSearchHints()`, `generateFallbackHints()`, and `skillToCapability()` functions. These convert discovered skills into `OperationalCapability` objects with proper search hints.

- [ ] **Step 1: Add new functions to skills.ts**

After the existing `extractDescription` function (line 47), add:

```typescript
// ── Search Hints Extraction ──

const SKILL_HINT_STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been',
  'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will',
  'would', 'could', 'should', 'may', 'might', 'can', 'shall',
  'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from',
  'as', 'into', 'through', 'during', 'before', 'after',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she',
  'it', 'its', 'they', 'them', 'their', 'this', 'that', 'these',
  'those', 'and', 'but', 'or', 'nor', 'not', 'so', 'if', 'then',
  'than', 'too', 'very', 'just', 'about', 'also', 'use', 'when',
  'how', 'what', 'where', 'which', 'who', 'why', 'all', 'each',
  'every', 'any', 'some', 'no', 'other', 'only', 'more', 'most',
  'new', 'old', 'good', 'bad', 'big', 'small', 'high', 'low',
])

function tokenizeSkillText(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_\-+\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 1 && !SKILL_HINT_STOP_WORDS.has(t))
}

/**
 * Extract explicit search hints from skill markdown content.
 * Looks for frontmatter `searchHints:` field or a `Search Hints:` section.
 */
export function extractSearchHints(markdown: string): string[] | null {
  const normalized = markdown.replace(/\r\n/g, '\n')

  // Try YAML frontmatter
  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---/)
  if (fmMatch) {
    const fm = fmMatch[1]!
    const hintMatch = fm.match(/^searchHints:\s*\[(.*?)\]/m)
    if (hintMatch) {
      const raw = hintMatch[1]!
      return raw
        .split(',')
        .map(s => s.trim().replace(/^["']|["']$/g, ''))
        .filter(s => s.length > 0)
    }
    const listMatch = fm.match(/^searchHints:\s*\n((?:\s+-\s+.+\n?)+)/m)
    if (listMatch) {
      return listMatch[1]!
        .split('\n')
        .map(line => line.replace(/^\s+-\s+/, '').trim())
        .filter(s => s.length > 0)
    }
  }

  // Try "Search Hints:" section
  const sectionMatch = normalized.match(/#+\s*Search Hints:?\s*\n([\s\S]*?)(?:\n#+\s|\n\n\n|$)/i)
  if (sectionMatch) {
    const body = sectionMatch[1]!
    if (body.includes(',')) {
      return body.split(',').map(s => s.trim()).filter(s => s.length > 0)
    }
    return body
      .split('\n')
      .map(line => line.replace(/^[\s\-*]+/, '').trim())
      .filter(s => s.length > 0 && !s.startsWith('#'))
  }

  return null
}

/**
 * Generate fallback search hints from skill name, description, and first paragraph.
 * Algorithm:
 * 1. Parse skill name parts (split on separators: -, _, ., space, camelCase)
 * 2. Extract non-stop words from description and first content paragraph
 * 3. Exclude words already in name parts
 * 4. Prioritize action-object and scenario phrases
 * 5. Output 3-8 high information-entropy hints
 */
export function generateFallbackHints(
  name: string,
  description: string,
  content: string,
): string[] {
  const nameParts = new Set<string>()

  // Split name on common separators
  for (const part of name.toLowerCase().split(/[_\-\s.]+/)) {
    if (part.length > 1 && !SKILL_HINT_STOP_WORDS.has(part)) {
      nameParts.add(part)
    }
  }

  // Also split camelCase
  const camelParts = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/\s+/)
  for (const part of camelParts) {
    if (part.length > 1 && !SKILL_HINT_STOP_WORDS.has(part)) {
      nameParts.add(part)
    }
  }

  const hints: string[] = [...nameParts]

  // Extract from description
  const descTokens = tokenizeSkillText(description)
  for (const t of descTokens) {
    if (!nameParts.has(t) && hints.length < 8) {
      hints.push(t)
    }
  }

  // Extract from first paragraph of content (after any frontmatter)
  let bodyContent = content.replace(/\r\n/g, '\n')
  // Strip frontmatter
  bodyContent = bodyContent.replace(/^---\n[\s\S]*?\n---\n?/, '')
  // Get first non-heading paragraph
  const firstPara = bodyContent
    .split('\n\n')
    .map(b => b.trim())
    .find(b => b.length > 0 && !b.startsWith('#') && !b.startsWith('>'))

  if (firstPara) {
    const paraTokens = tokenizeSkillText(firstPara)
    for (const t of paraTokens) {
      if (!nameParts.has(t) && !hints.includes(t) && hints.length < 8) {
        hints.push(t)
      }
    }
  }

  return hints.slice(0, 8)
}

// ── Skill to Capability Conversion ──

import type { OperationalCapability } from './tool.js'

const PRIORITY_PROJECT = 80
const PRIORITY_USER = 70
const PRIORITY_COMPAT_PROJECT = 75
const PRIORITY_COMPAT_USER = 65

function skillSourceToPriority(source: SkillSummary['source']): number {
  switch (source) {
    case 'project': return PRIORITY_PROJECT
    case 'user': return PRIORITY_USER
    case 'compat_project': return PRIORITY_COMPAT_PROJECT
    case 'compat_user': return PRIORITY_COMPAT_USER
  }
}

function skillSourceToCapSource(source: SkillSummary['source']): OperationalCapability['source'] {
  switch (source) {
    case 'project':
    case 'compat_project':
      return 'project'
    case 'user':
    case 'compat_user':
      return 'user'
  }
}

export function skillToCapability(skill: SkillSummary & { content?: string }): OperationalCapability {
  const content = skill.content ?? ''
  const explicitHints = extractSearchHints(content)
  const searchHints = explicitHints ?? generateFallbackHints(skill.name, skill.description, content)

  return {
    id: skill.name,
    name: skill.name,
    source: skillSourceToCapSource(skill.source),
    kind: 'skill',
    searchHints,
    deferPolicy: 'deferred',
    isEnabled: true,
    priority: skillSourceToPriority(skill.source),
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    description: skill.description,
    instructionPrompt: content
      ? `[ACTIVATED SKILL: ${skill.name}]\nSource: ${skill.source}\nPath: ${skill.path}\n\n${content}`
      : undefined,
  }
}
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 3: Commit**

```bash
git add src/skills.ts
git commit -m "feat: add searchHints extraction, fallback hints, and skill-to-capability conversion"
```

---

### Task 6: Modify mcp.ts to return deferred capabilities

**Files:**
- Modify: `src/mcp.ts`

**Context:** `createMcpBackedTools` currently returns `{ tools: ToolDefinition[], servers, dispose }`. Change it to also return `capabilities: OperationalCapability[]` for deferred registration. The existing `tools` return is kept for the MCP helper tools (`list_mcp_resources`, `read_mcp_resource`, `list_mcp_prompts`, `get_mcp_prompt`) which stay as resident tools.

- [ ] **Step 1: Update createMcpBackedTools return type and add capability generation**

In `src/mcp.ts`, find the function signature at line 976-983 and add `capabilities` to the return:

```typescript
export async function createMcpBackedTools(args: {
  cwd: string
  mcpServers: Record<string, McpServerConfig>
}): Promise<{
  tools: ToolDefinition<unknown>[]
  capabilities: OperationalCapability[]
  servers: McpServerSummary[]
  dispose: () => Promise<void>
}> {
```

At the top of mcp.ts, add the import:

```typescript
import type { OperationalCapability } from './tool.js'
```

After line 988 (the `const tools: ToolDefinition<unknown>[] = []`), add:

```typescript
  const capabilities: OperationalCapability[] = []
```

Then, after each `tools.push({...})` for MCP tool descriptors (around line 1066-1077), add the corresponding capability:

```typescript
        capabilities.push({
          id: wrappedName,
          name: wrappedName,
          source: 'mcp' as const,
          kind: 'mcp' as const,
          searchHints: buildMcpSearchHints(serverName, descriptor),
          deferPolicy: 'deferred' as const,
          isEnabled: true,
          priority: 50, // MCP priority
          inputSchema,
          description: descriptor.description?.trim() ||
            `Call MCP tool ${descriptor.name} from server ${serverName}.`,
          schema: z.unknown(),
          run: async (input: unknown) => client.callTool(descriptor.name, input),
          mcpServer: serverName,
          mcpToolName: descriptor.name,
        })
```

Add the helper function before `createMcpBackedTools`:

```typescript
function buildMcpSearchHints(
  serverName: string,
  descriptor: { name: string; description?: string },
): string[] {
  const hints: string[] = []
  // Add server name parts
  for (const part of serverName.toLowerCase().split(/[_\-\s]+/)) {
    if (part.length > 1) hints.push(part)
  }
  // Add tool name parts
  for (const part of descriptor.name.toLowerCase().split(/[_\-\s]+/)) {
    if (part.length > 1 && !hints.includes(part)) hints.push(part)
  }
  // Add description keywords
  if (descriptor.description) {
    const descTokens = descriptor.description
      .toLowerCase()
      .replace(/[^a-z0-9_\-\s]/g, ' ')
      .split(/\s+/)
      .filter(t => t.length > 3)
    for (const t of descTokens) {
      if (!hints.includes(t)) hints.push(t)
    }
  }
  return hints.slice(0, 8)
}
```

Update the return statement at line 1270-1276 to include `capabilities`:

```typescript
  return {
    tools,
    capabilities,
    servers,
    async dispose() {
      await Promise.all(clients.map(client => client.close()))
    },
  }
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 3: Commit**

```bash
git add src/mcp.ts
git commit -m "refactor: MCP tools return deferred capabilities alongside full tool definitions"
```

---

### Task 7: Update anthropic-adapter.ts for compileVisibleTools and cache rules

**Files:**
- Modify: `src/anthropic-adapter.ts`

**Context:** Replace `this.tools.list()` with `this.tools.compileVisibleTools()`. Apply cache breakpoint rules: `cache_control` goes on the last shadow schema tool. If no shadow schemas, it goes on the last resident tool. Activated tools append after without cache_control.

- [ ] **Step 1: Rewrite the tool serialization in AnthropicModelAdapter.next()**

Replace lines 407-418 in `src/anthropic-adapter.ts`:

FROM:
```typescript
    const toolDefs = this.tools.list().map(tool =>
      JSON.parse(stableJson({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      }))
    )
    // BP1: Last tool definition gets cache_control
    if (toolDefs.length > 0) {
      const lastTool = toolDefs[toolDefs.length - 1] as Record<string, unknown>
      lastTool.cache_control = { type: 'ephemeral' }
    }
```

TO:
```typescript
    const compiled = this.tools.compileVisibleTools({
      activatedCapabilities: new Set(), // adapter doesn't track activation state directly
    })

    // Build ordered tool list:
    // [resident tools] → [shadow schemas] → [activated tools]
    const toolDefs: Record<string, unknown>[] = []

    for (const rt of compiled.residentTools) {
      toolDefs.push(JSON.parse(stableJson({
        name: rt.name,
        description: rt.description,
        input_schema: rt.input_schema,
      })))
    }

    for (const st of compiled.shadowTools) {
      toolDefs.push(JSON.parse(stableJson({
        name: st.name,
        description: st.description,
        input_schema: st.input_schema,
      })))
    }

    for (const at of compiled.activatedTools) {
      toolDefs.push(JSON.parse(stableJson({
        name: at.name,
        description: at.description,
        input_schema: at.input_schema,
      })))
    }

    // BP1: Cache breakpoint on last shadow schema.
    // If no shadow schemas, put on last resident tool.
    // Activated tools do NOT carry cache_control (they change dynamically).
    if (compiled.shadowTools.length > 0) {
      const shadowStart = compiled.residentTools.length
      const lastShadowIdx = shadowStart + compiled.shadowTools.length - 1
      if (toolDefs[lastShadowIdx]) {
        (toolDefs[lastShadowIdx] as Record<string, unknown>).cache_control = { type: 'ephemeral' }
      }
    } else if (toolDefs.length > 0) {
      const lastResidentIdx = compiled.residentTools.length - 1
      if (toolDefs[lastResidentIdx]) {
        (toolDefs[lastResidentIdx] as Record<string, unknown>).cache_control = { type: 'ephemeral' }
      }
    }
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 3: Commit**

```bash
git add src/anthropic-adapter.ts
git commit -m "refactor: use compileVisibleTools with cache breakpoint on shadow segment tail"
```

---

### Task 8: Rewrite prompt.ts with routing rules and anti-patterns

**Files:**
- Modify: `src/prompt.ts`

**Context:** Add hard routing rules prohibiting shell-based file operations. Add anti-patterns section. Restructure L2 to show capability governance state instead of flat skills/MCP lists.

- [ ] **Step 1: Add routing rules and anti-patterns to buildStaticLedger()**

Replace the `buildStaticLedger` function:

```typescript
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
    '',
    '## Routing Rules (HARD)',
    '',
    'These rules are ABSOLUTE. Violating them causes wasted work and incorrect results.',
    '',
    '1. **File reading MUST use read_file, NOT shell cat/head/tail.** Shell commands cannot display images, PDFs, or binary content. Use read_file for ALL file content access.',
    '2. **Code searching MUST use grep_files, NOT shell grep/rg.** grep_files is optimized for the codebase with correct permissions. Shell grep may miss files or produce incorrect matches.',
    '3. **File editing MUST use edit_file, modify_file, or patch_file, NOT shell sed/awk.** Shell text manipulation is error-prone with escaping and encoding. Dedicated editing tools handle these correctly.',
    '4. **File writing MUST use write_file, NOT shell echo/cat redirection.** write_file handles encoding and permissions correctly.',
    '5. **Directory listing MUST use list_files, NOT shell ls/find.** list_files is optimized for large directories.',
    '6. **Shell (run_command) is ONLY for: builds, tests, package managers (npm/pip/git), dev servers, and other CLI commands that have NO dedicated tool.**',
    '',
    '## Anti-Patterns',
    '',
    '- NEVER use run_command to read, search, or edit files when a dedicated tool exists.',
    '- NEVER guess at file paths — use list_files or grep_files to find them first.',
    '- NEVER write documentation files (*.md) or README files unless explicitly requested by the user.',
    '- NEVER create planning, decision, or analysis documents unless the user asks for them.',
    '- NEVER add error handling, fallbacks, or validation for scenarios that cannot happen.',
    '- NEVER add features, refactor, or introduce abstractions beyond what the task requires.',
    '',
    '## Tool Capabilities',
    '',
    'Core tools are always available. Additional capabilities (skills, MCP tools, plugins) appear as [DEFERRED CAPABILITY] entries.',
    'To activate a deferred capability, call the registry_search tool with a description of what you want to accomplish.',
    'Once activated, the full tool definition becomes available in the next turn.',
    '',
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

- [ ] **Step 2: Restructure buildDynamicEnvironment for capability governance**

Replace `buildDynamicEnvironment`:

```typescript
export function buildDynamicEnvironment(args: {
  cwd: string
  permissionSummary: string[]
  skills: SkillSummary[]
  mcpServers: McpServerSummary[]
  model?: string
  capabilityState?: {
    residentToolCount: number
    deferredCapabilityCount: number
    activatedCapabilityIds: string[]
    activatedSkillPrompts: string[]
  }
}): string {
  const parts: string[] = []

  parts.push(`Current cwd: ${args.cwd}`)
  parts.push(`Platform: ${process.platform}`)

  if (args.model) {
    parts.push(`Model: ${args.model}`)
  }

  if (args.permissionSummary.length > 0) {
    parts.push(`Permission context:\n${args.permissionSummary.join('\n')}`)
  }

  // Capability governance state
  if (args.capabilityState) {
    const cs = args.capabilityState
    parts.push([
      '## Capability Governance',
      `Resident tools: ${cs.residentToolCount}`,
      `Deferred capabilities: ${cs.deferredCapabilityCount}`,
      cs.activatedCapabilityIds.length > 0
        ? `Activated: ${cs.activatedCapabilityIds.join(', ')}`
        : 'Activated: none',
    ].join('\n'))
  }

  // MCP server status (compact)
  const mcpServers = args.mcpServers
  if (mcpServers.length > 0) {
    const connectedMcp = mcpServers.filter(s => s.status === 'connected')
    const errorMcp = mcpServers.filter(s => s.status === 'error')
    const disabledMcp = mcpServers.filter(s => s.status === 'disabled')

    const statusLines: string[] = []
    if (connectedMcp.length > 0) {
      statusLines.push(
        `MCP connected: ${connectedMcp.map(s => `${s.name}(${s.toolCount} tools)`).join(', ')}`,
      )
    }
    if (errorMcp.length > 0) {
      statusLines.push(
        `MCP errors: ${errorMcp.map(s => `${s.name}(${s.error})`).join(', ')}`,
      )
    }
    if (disabledMcp.length > 0) {
      statusLines.push(
        `MCP disabled: ${disabledMcp.map(s => s.name).join(', ')}`,
      )
    }
    if (statusLines.length > 0) {
      parts.push(statusLines.join('\n'))
    }
  }

  // Activated skill prompts injected directly
  if (args.capabilityState?.activatedSkillPrompts?.length) {
    for (const prompt of args.capabilityState.activatedSkillPrompts) {
      parts.push(prompt)
    }
  }

  return parts.join('\n\n')
}
```

- [ ] **Step 3: Update buildSystemPrompt signature**

```typescript
export async function buildSystemPrompt(
  cwd: string,
  permissionSummary: string[] = [],
  extras?: {
    skills?: SkillSummary[]
    mcpServers?: McpServerSummary[]
    model?: string
    capabilityState?: {
      residentToolCount: number
      deferredCapabilityCount: number
      activatedCapabilityIds: string[]
      activatedSkillPrompts: string[]
    }
  },
): Promise<string> {
  const l1 = buildStaticLedger()
  const l2 = buildDynamicEnvironment({
    cwd,
    permissionSummary,
    skills: extras?.skills ?? [],
    mcpServers: extras?.mcpServers ?? [],
    model: extras?.model,
    capabilityState: extras?.capabilityState,
  })
  return l1 + '\n\n' + l2
}
```

- [ ] **Step 4: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors (but context-compiler.ts will need updating — Task 9)

- [ ] **Step 5: Commit**

```bash
git add src/prompt.ts
git commit -m "feat: add routing rules, anti-patterns, and capability governance to system prompt"
```

---

### Task 9: Update context-compiler.ts for capability governance and budget tiering

**Files:**
- Modify: `src/context-compiler.ts`

**Context:** Accept capability governance state in `CompilerDeps`, pass through to L2, implement budget-tiered capability display. Budget tiering: **normal** pressure shows full deferred capability short index; **elevated** shows only category counts; **critical** keeps only `registry_search` instruction and activated capability names. The tiering is applied by `buildDynamicEnvironment` based on a `pressureLevel` parameter.

- [ ] **Step 1: Extend CompilerDeps and add budget tiering**

Replace the `CompilerDeps` type and `compileContextRuntime` function:

```typescript
import type { ContextPressureLevel } from './types.js'

export type CompilerDeps = {
  cwd: string
  permissionSummary: string[]
  skills: SkillSummary[]
  mcpServers: McpServerSummary[]
  model?: string
  ephemeralKnowledge: EphemeralKnowledgeBlock[]
  capabilityState?: {
    residentToolCount: number
    deferredCapabilityCount: number
    activatedCapabilityIds: string[]
    activatedSkillPrompts: string[]
    /** Per-kind counts for deferred capabilities */
    deferredByKind?: Record<string, number>
  }
  /** Context budget pressure level for tiered capability display */
  pressureLevel?: ContextPressureLevel
}

export function compileContextRuntime(
  sessionMessages: ChatMessage[],
  deps: CompilerDeps,
): CompiledContextRuntime {
  const l1 = buildStaticLedger()

  // Budget-tiered capability display:
  // - normal: full deferred capability index
  // - elevated: category counts only
  // - critical: registry_search instruction + activated names only
  const l2 = buildDynamicEnvironment({
    cwd: deps.cwd,
    permissionSummary: deps.permissionSummary,
    skills: deps.skills,
    mcpServers: deps.mcpServers,
    model: deps.model,
    capabilityState: deps.capabilityState,
    pressureLevel: deps.pressureLevel,
  })

  // ... rest of function unchanged (lines 80-135) ...
```

Update the import at the top of the file to include `ContextPressureLevel`:

```typescript
import type { ChatMessage, CompiledContextRuntime, ContextPressureLevel, ContextSection } from './types.js'
```

- [ ] **Step 2: Add budget tiering logic to buildDynamicEnvironment in prompt.ts**

In `src/prompt.ts`, update the `buildDynamicEnvironment` function signature to accept `pressureLevel` and apply tiering to the capability display. Add after the capability governance section:

```typescript
export function buildDynamicEnvironment(args: {
  cwd: string
  permissionSummary: string[]
  skills: SkillSummary[]
  mcpServers: McpServerSummary[]
  model?: string
  capabilityState?: {
    residentToolCount: number
    deferredCapabilityCount: number
    activatedCapabilityIds: string[]
    activatedSkillPrompts: string[]
    deferredByKind?: Record<string, number>
  }
  pressureLevel?: ContextPressureLevel
}): string {
  const parts: string[] = []
  // ... existing cwd, platform, model, permissions sections ...

  // Capability governance state with budget tiering
  if (args.capabilityState) {
    const cs = args.capabilityState
    const pressure = args.pressureLevel ?? 'normal'

    if (pressure === 'critical' || pressure === 'exhausted') {
      // Critical: only registry_search instruction + activated names
      parts.push([
        '## Capability Governance',
        `Resident tools: ${cs.residentToolCount}`,
        `Deferred capabilities: ${cs.deferredCapabilityCount} total (use registry_search to discover and activate)`,
        cs.activatedCapabilityIds.length > 0
          ? `Activated: ${cs.activatedCapabilityIds.join(', ')}`
          : 'Activated: none',
      ].join('\n'))
    } else if (pressure === 'elevated') {
      // Elevated: category counts only, no individual names
      const byKind = cs.deferredByKind ?? {}
      const kindSummary = Object.entries(byKind)
        .map(([k, v]) => `${k}:${v}`)
        .join(', ')
      parts.push([
        '## Capability Governance',
        `Resident tools: ${cs.residentToolCount}`,
        `Deferred capabilities: ${cs.deferredCapabilityCount} total (${kindSummary})`,
        cs.activatedCapabilityIds.length > 0
          ? `Activated: ${cs.activatedCapabilityIds.length} capabilities`
          : 'Activated: none',
      ].join('\n'))
    } else {
      // Normal: full short index
      parts.push([
        '## Capability Governance',
        `Resident tools: ${cs.residentToolCount}`,
        `Deferred capabilities: ${cs.deferredCapabilityCount}`,
        cs.activatedCapabilityIds.length > 0
          ? `Activated: ${cs.activatedCapabilityIds.join(', ')}`
          : 'Activated: none',
      ].join('\n'))
    }
  }
  // ... rest of function unchanged ...
}
```

- [ ] **Step 3: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 4: Commit**

```bash
git add src/context-compiler.ts src/prompt.ts
git commit -m "feat: wire capability governance state through context compiler with budget tiering"
```

---

### Task 10: Delete load_skill tool

**Files:**
- Delete: `src/tools/load-skill.ts`
- Modify: `src/prompt.ts` (remove load_skill reference)

**Context:** Remove the `load_skill` tool entirely. Skills are now activated via `registry_search`. The old prompt line about `load_skill` must be removed.

- [ ] **Step 1: Remove load_skill reference from prompt.ts**

In `src/prompt.ts`, remove the line (was line 16):
```
    'If the user names a skill or clearly asks for a workflow that matches a listed skill, call load_skill before following it.',
```

- [ ] **Step 2: Delete the file**

```bash
rm src/tools/load-skill.ts
```

- [ ] **Step 3: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 4: Commit**

```bash
git rm src/tools/load-skill.ts
git add src/prompt.ts
git commit -m "refactor: remove load_skill tool, replaced by registry_search deferred activation"
```

---

### Task 11: Update agent-loop for capability state and skill prompt injection

**Files:**
- Modify: `src/agent-loop.ts`

**Context:** The agent loop needs to pass capability state to the compiler and handle skill instruction prompts. The `compilerDeps` already flows through — we add capability state there.

- [ ] **Step 1: Update compilerDeps construction**

Find where `compilerDeps` is passed to `runAgentTurn` (or constructed in the caller) and add capability state. In `src/agent-loop.ts`, find the `compileCurrent` function (around line 148) and the `args.compilerDeps` usage. The capability state needs to come from the ToolRegistry.

In `runAgentTurn`, before the step loop, add:

```typescript
  const buildCapabilityState = () => ({
    residentToolCount: args.tools.compileVisibleTools({
      activatedCapabilities: new Set(),
    }).residentTools.length,
    deferredCapabilityCount: args.tools.getCapabilities().filter(
      c => c.deferPolicy === 'deferred',
    ).length,
    activatedCapabilityIds: [...args.tools.getCapabilities()
      .filter(c => args.tools.isActivated(c.id))
      .map(c => c.id)],
    activatedSkillPrompts: args.tools.getActivatedSkillPrompts(),
  })
```

Then modify `compileCurrent`:

```typescript
  const compileCurrent = (): CompiledContextRuntime => {
    const compiled = compileContextRuntime(sessionMessages, {
      ...args.compilerDeps,
      capabilityState: buildCapabilityState(),
    })
    return { ...compiled, turnId }
  }
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 3: Commit**

```bash
git add src/agent-loop.ts
git commit -m "feat: wire capability governance state and activated skill prompts into agent loop"
```

---

### Task 12: Add search algorithm unit tests

**Files:**
- Create: `test/tool-search.test.ts`

- [ ] **Step 1: Create test file**

```typescript
import { describe, it } from 'node:test'
import assert from 'node:assert'
import { searchCapabilities } from '../src/tool-search.js'
import type { OperationalCapability } from '../src/tool.js'

function makeCap(overrides: Partial<OperationalCapability> = {}): OperationalCapability {
  return {
    id: 'test-tool',
    name: 'test_tool',
    source: 'builtin',
    kind: 'native',
    searchHints: [],
    deferPolicy: 'deferred',
    isEnabled: true,
    priority: 50,
    inputSchema: { type: 'object', properties: {} },
    description: 'A test tool for searching',
    ...overrides,
  }
}

describe('searchCapabilities', () => {
  it('returns empty for empty query', () => {
    const caps = [makeCap()]
    const results = searchCapabilities(caps, '')
    assert.equal(results.length, 0)
  })

  it('exact name match returns score 100', () => {
    const caps = [makeCap({ name: 'git_commit', id: 'git_commit' })]
    const results = searchCapabilities(caps, 'git_commit')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.score, 100)
    assert.ok(results[0]!.hitReasons.includes('exact name match'))
  })

  it('exact name match is case-insensitive', () => {
    const caps = [makeCap({ name: 'GitCommit', id: 'GitCommit' })]
    const results = searchCapabilities(caps, 'gitcommit')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.score, 100)
  })

  it('name prefix match returns score 95', () => {
    const caps = [makeCap({ name: 'mcp__github__list_issues', id: 'mcp__github__list_issues' })]
    const results = searchCapabilities(caps, 'mcp__github')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.score, 95)
  })

  it('+term filtering excludes non-matching capabilities', () => {
    const caps = [
      makeCap({ name: 'git_tool', id: 'git_tool', searchHints: ['git', 'commit', 'push'] }),
      makeCap({ name: 'npm_tool', id: 'npm_tool', searchHints: ['npm', 'install', 'package'] }),
    ]
    const results = searchCapabilities(caps, '+git tool')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.capability.name, 'git_tool')
  })

  it('name token matching weights at 10 per hit', () => {
    const caps = [makeCap({
      name: 'git_commit_push',
      id: 'git_commit_push',
      searchHints: [],
      description: '',
    })]
    const results = searchCapabilities(caps, 'git commit')
    assert.ok(results.length >= 1)
    // 'git' matches 'git' in name = 1 hit, 'commit' matches 'commit' in name = 1 hit
    // Score = 2 * 10 = 20
    assert.equal(results[0]!.score, 20)
  })

  it('searchHints matching weights at 5 per hit', () => {
    const caps = [makeCap({
      name: 'helper',
      id: 'helper',
      searchHints: ['git', 'version control', 'repository management'],
      description: '',
    })]
    const results = searchCapabilities(caps, 'version')
    assert.ok(results.length >= 1)
    // 'version' matches 'version' in searchHints = 1 hit * 5 = 5
    assert.equal(results[0]!.score, 5)
  })

  it('description weak match weights at 1 per hit', () => {
    const caps = [makeCap({
      name: 'tool_x',
      id: 'tool_x',
      searchHints: [],
      description: 'Handles git repository operations and commit workflows',
    })]
    const results = searchCapabilities(caps, 'repository')
    assert.ok(results.length >= 1)
    // 'repository' matches in description = 1 hit * 1 = 1
    assert.equal(results[0]!.score, 1)
  })

  it('Top-K limits results', () => {
    const caps = Array.from({ length: 20 }, (_, i) =>
      makeCap({
        name: `tool_${i}`,
        id: `tool_${i}`,
        searchHints: ['common'],
      }),
    )
    const results = searchCapabilities(caps, 'common', { topK: 5 })
    assert.ok(results.length <= 5)
  })

  it('sorts by score descending', () => {
    const caps = [
      makeCap({ name: 'weak_match', id: 'weak', searchHints: [], description: 'git stuff' }),
      makeCap({ name: 'strong_git_match', id: 'strong', searchHints: ['git'], description: '' }),
    ]
    const results = searchCapabilities(caps, 'git')
    assert.equal(results.length, 2)
    assert.ok(results[0]!.score >= results[1]!.score)
  })

  it('regular expression characters in query are escaped', () => {
    const caps = [makeCap({ name: 'tool(1)', id: 'tool(1)' })]
    // Should not throw regex error
    const results = searchCapabilities(caps, 'tool(1)')
    assert.equal(results.length, 1)
  })

  it('disabled capabilities are excluded', () => {
    const caps = [
      makeCap({ name: 'enabled_tool', id: 'enabled', isEnabled: true, searchHints: ['git'] }),
      makeCap({ name: 'disabled_tool', id: 'disabled', isEnabled: false, searchHints: ['git'] }),
    ]
    const results = searchCapabilities(caps, 'git')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.capability.name, 'enabled_tool')
  })

  it('multiple +terms all must match', () => {
    const caps = [
      makeCap({ name: 'git_tool', id: 'g1', searchHints: ['git', 'commit'], description: '' }),
      makeCap({ name: 'npm_tool', id: 'n1', searchHints: ['npm', 'install'], description: '' }),
    ]
    const results = searchCapabilities(caps, '+git +commit')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.capability.name, 'git_tool')
  })
})
```

- [ ] **Step 2: Run tests**

Run: `node test/run-tests.mjs`
Expected: 12 new search tests pass

- [ ] **Step 3: Commit**

```bash
git add test/tool-search.test.ts
git commit -m "test: add capability search algorithm unit tests (12 tests)"
```

---

### Task 13: Add registry integration tests

**Files:**
- Create: `test/tool-registry.test.ts`

- [ ] **Step 1: Create test file**

```typescript
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert'
import { ToolRegistry } from '../src/tool.js'
import type { OperationalCapability } from '../src/tool.js'
import { z } from 'zod'

function makeResidentCap(name: string): OperationalCapability {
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
    description: `Resident tool: ${name}`,
    schema: z.object({}),
    run: async () => ({ ok: true, output: 'ok' }),
  }
}

function makeDeferredCap(name: string, overrides: Partial<OperationalCapability> = {}): OperationalCapability {
  return {
    id: name,
    name,
    source: 'mcp',
    kind: 'mcp',
    searchHints: [name, 'test'],
    deferPolicy: 'deferred',
    isEnabled: true,
    priority: 50,
    inputSchema: { type: 'object', properties: { param: { type: 'string' } } },
    description: `Deferred capability: ${name}`,
    shadowSchema: { type: 'object', properties: {}, additionalProperties: false },
    shadowDescription: `[DEFERRED CAPABILITY] ${name}`,
    schema: z.object({ param: z.string().optional() }),
    run: async (input) => {
      const i = input as { param?: string }
      return { ok: true, output: `executed ${name}: ${i.param ?? 'no param'}` }
    },
    ...overrides,
  }
}

describe('ToolRegistry capability system', () => {
  let registry: ToolRegistry

  before(() => {
    registry = new ToolRegistry([])
  })

  it('compileVisibleTools returns resident tools with full schemas', () => {
    registry.registerResidentCapabilities([
      makeResidentCap('read_file'),
      makeResidentCap('write_file'),
    ])

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
    })

    assert.equal(compiled.residentTools.length, 2)
    assert.equal(compiled.residentTools[0]!.name, 'read_file')
    assert.equal(compiled.residentTools[1]!.name, 'write_file')
    assert.equal(compiled.shadowTools.length, 0)
    assert.equal(compiled.activatedTools.length, 0)
  })

  it('deferred capabilities appear as shadow schemas', () => {
    const registry2 = new ToolRegistry([])
    registry2.registerDeferredCapabilities([
      makeDeferredCap('mcp__github__issues'),
    ])

    const compiled = registry2.compileVisibleTools({
      activatedCapabilities: new Set(),
    })

    assert.equal(compiled.residentTools.length, 0)
    assert.equal(compiled.shadowTools.length, 1)
    assert.equal(compiled.shadowTools[0]!.name, 'mcp__github__issues')
    assert.ok(compiled.shadowTools[0]!.description.includes('[DEFERRED CAPABILITY]'))
    // Shadow schema should be empty object
    const schema = compiled.shadowTools[0]!.input_schema as Record<string, unknown>
    assert.deepEqual(schema.properties, {})
  })

  it('activated deferred capabilities appear in resident tools', () => {
    const registry3 = new ToolRegistry([])
    registry3.registerResidentCapabilities([makeResidentCap('read_file')])
    registry3.registerDeferredCapabilities([
      makeDeferredCap('mcp__github__issues'),
    ])

    registry3.activateCapability('mcp__github__issues')

    const compiled = registry3.compileVisibleTools({
      activatedCapabilities: new Set(['mcp__github__issues']),
    })

    // Should be in resident tools now, not shadow
    assert.equal(compiled.shadowTools.length, 0)
    const activated = compiled.residentTools.find(t => t.name === 'mcp__github__issues')
    assert.ok(activated)
    assert.ok(!activated!.description.includes('[DEFERRED CAPABILITY]'))
  })

  it('execute intercepts unactivated shadow tools', async () => {
    const registry4 = new ToolRegistry([])
    registry4.registerDeferredCapabilities([
      makeDeferredCap('mcp__shadow__tool'),
    ])

    const result = await registry4.execute('mcp__shadow__tool', {}, { cwd: '/test' })

    assert.equal(result.ok, false)
    assert.ok(result.output.includes('[DEFERRED CAPABILITY]'))
    assert.ok(result.output.includes('registry_search'))
  })

  it('execute succeeds for activated capabilities', async () => {
    const registry5 = new ToolRegistry([])
    registry5.registerDeferredCapabilities([
      makeDeferredCap('mcp__test__echo'),
    ])
    registry5.activateCapability('mcp__test__echo')

    const result = await registry5.execute('mcp__test__echo', { param: 'hello' }, { cwd: '/test' })

    assert.equal(result.ok, true)
    assert.ok(result.output.includes('executed mcp__test__echo'))
    assert.ok(result.output.includes('hello'))
  })

  it('native tools are not intercepted', async () => {
    const registry6 = new ToolRegistry([
      {
        name: 'test_native',
        description: 'A native tool',
        inputSchema: { type: 'object', properties: {} },
        schema: z.object({}),
        run: async () => ({ ok: true, output: 'native ran' }),
      },
    ])
    registry6.registerResidentCapabilities([makeResidentCap('test_native')])

    const result = await registry6.execute('test_native', {}, { cwd: '/test' })
    assert.equal(result.ok, true)
    assert.equal(result.output, 'native ran')
  })

  it('native tools take priority over MCP tools with same name', () => {
    const registry7 = new ToolRegistry([])
    registry7.registerResidentCapabilities([makeResidentCap('shared_name')])
    registry7.registerDeferredCapabilities([
      makeDeferredCap('shared_name', { source: 'mcp' }),
    ])

    // The resident version should remain, MCP version deduped away
    const cap = registry7.getCapabilities().find(c => c.name === 'shared_name' && c.deferPolicy === 'resident')
    assert.ok(cap, 'resident capability should exist')
  })

  it('isShadowTool returns true for deferred unactivated', () => {
    const registry8 = new ToolRegistry([])
    registry8.registerDeferredCapabilities([
      makeDeferredCap('shadow_tool'),
    ])

    assert.equal(registry8.isShadowTool('shadow_tool'), true)
    registry8.activateCapability('shadow_tool')
    assert.equal(registry8.isShadowTool('shadow_tool'), false)
  })

  it('getActivatedSkillPrompts returns prompts for activated skills', () => {
    const registry9 = new ToolRegistry([])
    registry9.registerDeferredCapabilities([
      makeDeferredCap('my_skill', {
        kind: 'skill',
        instructionPrompt: 'SKILL PROMPT CONTENT',
      }),
    ])

    registry9.activateCapability('my_skill')
    const prompts = registry9.getActivatedSkillPrompts()
    assert.equal(prompts.length, 1)
    assert.ok(prompts[0]!.includes('SKILL PROMPT CONTENT'))
  })
})
```

- [ ] **Step 2: Run tests**

Run: `node test/run-tests.mjs`
Expected: 9 new registry tests pass

- [ ] **Step 3: Commit**

```bash
git add test/tool-registry.test.ts
git commit -m "test: add capability registry integration tests (shadow schema, activation, interception)"
```

---

### Task 14: Update /tools and /skills slash commands

**Files:**
- Modify: `src/tty-app.ts` (search for `/tools` and `/skills` command handlers)

**Context:** `/tools` should display capability stats: resident count, shadow count, activated list, deferred count. `/skills` stays as management view but notes activation via `registry_search`.

- [ ] **Step 1: Find and update /tools handler**

In `src/tty-app.ts`, search for the `/tools` handler and update to show capability stats. Since this file is ~2000 lines, the exact location varies. Find the handler by searching for `case '/tools'` or similar.

Replace the handler content with:

```typescript
    case '/tools': {
      const caps = tools.getCapabilities()
      const resident = caps.filter(c => c.deferPolicy === 'resident')
      const deferred = caps.filter(c => c.deferPolicy === 'deferred')
      const activated = deferred.filter(c => tools.isActivated(c.id))
      const shadow = deferred.filter(c => !tools.isActivated(c.id))

      const lines = [
        '## Capability Registry',
        '',
        `Resident tools: ${resident.length}`,
        `  ${resident.map(c => c.name).join(', ')}`,
        '',
        `Deferred capabilities: ${deferred.length} total`,
        `  Activated: ${activated.length} (${activated.map(c => c.name).join(', ') || 'none'})`,
        `  Shadow (call registry_search to activate): ${shadow.length}`,
      ]

      if (shadow.length > 0 && shadow.length <= 20) {
        lines.push('')
        for (const s of shadow) {
          lines.push(`  - ${s.name} (${s.kind}:${s.source}) — ${s.searchHints.slice(0, 3).join(', ')}`)
        }
      } else if (shadow.length > 20) {
        lines.push(`  (${shadow.length} shadow capabilities — use registry_search to discover)`)
      }

      return lines.join('\n')
    }
```

- [ ] **Step 2: Update /skills handler**

Find the `/skills` handler and add a note:

```typescript
    case '/skills': {
      // existing skills listing code...
      // Add at the end:
      lines.push('')
      lines.push('Skills are now activated via registry_search instead of load_skill.')
      lines.push('Use registry_search with a description of what you want to accomplish.')
      return lines.join('\n')
    }
```

- [ ] **Step 3: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 4: Commit**

```bash
git add src/tty-app.ts
git commit -m "feat: update /tools and /skills commands for capability registry display"
```

---

### Task 15: Regression tests and final verification

**Files:**
- Modify: `test/run-tests.mjs` (if needed for new test files)

- [ ] **Step 1: Ensure new test files are picked up by the runner**

Check `test/run-tests.mjs` to verify it discovers `test/tool-search.test.ts` and `test/tool-registry.test.ts`. If it uses a glob like `test/*.test.ts`, they should be auto-discovered.

- [ ] **Step 2: Run full test suite**

Run: `node test/run-tests.mjs`
Expected: All existing tests pass + new tests pass. Zero failures.

- [ ] **Step 3: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 4: Verify cache ordering invariant**

Run a quick Node.js script to verify tool ordering:

```bash
node -e "
const { ToolRegistry } = require('./src/tool.js');
// This test is documented for manual verification:
// 1. Create registry with resident + deferred
// 2. compileVisibleTools with no activations
// 3. Verify order: residentTools then shadowTools, no activatedTools
// 4. Activate one deferred
// 5. Verify: activated tool moves to residentTools
console.log('Cache ordering: manual verification step');
"
```

- [ ] **Step 5: Commit**

```bash
git add test/run-tests.mjs
git commit -m "test: add new test files to runner, verify regression suite passes"
```

---

### Task 16: Update types.ts with capability-related context types

**Files:**
- Modify: `src/types.ts`

- [ ] **Step 1: Add capability types to the CompiledContextRuntime**

The `CompiledContextRuntime` and related types may need extension. Check if `ContextSection` descriptions need updating for L2 capability governance.

If needed, no code changes — the `contentSummary` field already describes the section generically.

- [ ] **Step 2: Commit (if changes made, otherwise skip)**

```bash
# Skip if no changes needed
```

---

## Verification

```bash
npx tsc --noEmit                    # Zero errors
node test/run-tests.mjs             # All tests pass (existing + ~21 new tests)
```

## Implementation Order

Tasks 1-2 are foundational (types + search). Tasks 3-6 build on them (tool, skills, MCP integration). Tasks 7-9 wire everything into the adapter and prompt. Tasks 10-11 remove old paths and update agent loop. Tasks 12-13 add tests. Tasks 14-15 update commands and verify.

**Dependency chain:** Task 1 → Task 2 → Task 3 → Task 4 (skills.ts) → Task 5 (mcp.ts) → Task 6 (tools/index.ts, imports from both skills.ts and mcp.ts) → Task 7 → Task 8 → Task 9 → Task 10 → Task 11 → Task 12 → Task 13 → Task 14 → Task 15

Tasks 4 and 5 can be done in parallel since they're independent. Tasks 12 and 13 can be done in parallel.

**Important:** Task 6 (tools/index.ts) MUST run after Tasks 4 and 5 because it imports `skillToCapability` from skills.ts and uses the updated `createMcpBackedTools` return type from mcp.ts.
