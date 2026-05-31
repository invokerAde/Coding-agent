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
  /** Roles that can see this tool. If undefined, visible to all roles including subagents. */
  roles?: Array<'orchestrator' | 'implementation' | 'verification' | 'fork'>
  /** Whether this tool mutates filesystem state. Used for readOnly permission filtering. */
  mutates?: boolean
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

export interface ActivateResult {
  capability: OperationalCapability
  /** IDs of skills evicted from the LRU cache (max 3 active skills) */
  evicted: string[]
}

// ── Context for compileVisibleTools ──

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

// ── Compiled tool list output ──

export interface CompiledToolList {
  /** Resident tools with full schemas (always visible) */
  residentTools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>
  /** Shadow schemas for deferred capabilities */
  shadowTools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>
  /** Activated full schemas appended after shadow segment */
  activatedTools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>
}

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
  /** Skill-only LRU: most-recently-used at end, oldest at front */
  private activatedSkillLru: string[] = []
  private static readonly SKILL_LRU_MAX = 3

  constructor(
    tools: ToolDefinition[],
    metadata: ToolRegistryMetadata = {},
    disposer?: () => Promise<void>,
  ) {
    this.toolsStore = [...tools]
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

    // Also register executable capabilities in toolsStore so find() and execute() work
    for (const cap of capabilities) {
      if (!cap.run) continue
      if (this.toolsStore.some(t => t.name === cap.name)) continue
      this.toolsStore.push({
        name: cap.name,
        description: cap.description,
        inputSchema: cap.inputSchema,
        schema: cap.schema ?? (z.any() as z.ZodType<unknown>),
        run: cap.run,
      })
    }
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

  /** Activate a deferred capability by ID. Returns structured result with evicted skill IDs. */
  activateCapability(id: string): ActivateResult | null {
    const cap = this.capabilities.find(c => c.id === id)
    if (!cap || cap.deferPolicy === 'resident') return null

    this.activatedIds.add(id)

    // Register the full tool definition for execute() (MCP tools only)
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

    // Skill LRU tracking (MCP tools not affected)
    let evicted: string[] = []
    if (cap.kind === 'skill') {
      this.touchActivatedSkill(id)
      evicted = this.enforceSkillLruLimit()
    }

    return { capability: cap, evicted }
  }

  /** Check if a capability is activated */
  isActivated(id: string): boolean {
    return this.activatedIds.has(id)
  }

  /** Move an activated skill to the most-recent end of the LRU. No-op for non-skills or unactivated. */
  touchActivatedSkill(id: string): void {
    const cap = this.capabilities.find(c => c.id === id)
    if (!cap || cap.kind !== 'skill' || !this.activatedIds.has(id)) return
    const idx = this.activatedSkillLru.indexOf(id)
    if (idx >= 0) {
      this.activatedSkillLru.splice(idx, 1)
    }
    this.activatedSkillLru.push(id)
  }

  /** Fully deactivate a capability: remove from activatedIds, LRU, and toolsStore. */
  deactivateCapability(id: string): void {
    this.activatedIds.delete(id)
    const toolIdx = this.toolsStore.findIndex(t => t.name === id)
    if (toolIdx >= 0) {
      this.toolsStore.splice(toolIdx, 1)
    }
    const lruIdx = this.activatedSkillLru.indexOf(id)
    if (lruIdx >= 0) {
      this.activatedSkillLru.splice(lruIdx, 1)
    }
  }

  /** Evict oldest skills when active skill count exceeds SKILL_LRU_MAX. Returns evicted IDs. */
  enforceSkillLruLimit(): string[] {
    const evicted: string[] = []
    while (this.activatedSkillLru.length > ToolRegistry.SKILL_LRU_MAX) {
      const oldest = this.activatedSkillLru.shift()!
      this.deactivateCapability(oldest)
      evicted.push(oldest)
    }
    return evicted
  }

  /** Get all activated capability IDs for compileVisibleTools context */
  getActivatedCapabilityIds(): string[] {
    return [...this.activatedIds]
  }

  /** Get activated skill instruction prompts in LRU order (oldest first, newest last). */
  getActivatedSkillPrompts(): string[] {
    const prompts: string[] = []
    for (const id of this.activatedSkillLru) {
      const cap = this.capabilities.find(c => c.id === id)
      if (cap?.instructionPrompt) {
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
    // 0. Backward compat: if no capabilities registered, fall back to toolsStore
    if (this.capabilities.length === 0 && this.toolsStore.length > 0) {
      const residentTools: CompiledToolList['residentTools'] = this.toolsStore.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }))
      return { residentTools, shadowTools: [], activatedTools: [] }
    }

    // 1. Filter by enabled, permissions, feature flags
    const eligible = this.capabilities.filter(cap => {
      if (!cap.isEnabled) return false
      if (cap.kind === 'mcp' && context.featureFlags?.mcp === false) return false
      if (cap.kind === 'skill' && context.featureFlags?.skills === false) return false
      return true
    })

    // 1b. Filter by agent role and permission mode
    const eligibleForRole = context.agentRole && context.agentRole !== 'orchestrator'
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

    // 2. Dedup: by name, higher priority wins (native > project > user > mcp/plugin)
    const deduped = new Map<string, OperationalCapability>()
    for (const cap of eligibleForRole) {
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
      if (cap.deferPolicy === 'resident') {
        residentTools.push({
          name: cap.name,
          description: cap.description,
          input_schema: cap.inputSchema,
        })
      } else {
        // Always in shadow (even if activated — for cache stability)
        shadowTools.push({
          name: cap.name,
          description: cap.shadowDescription ?? cap.description,
          input_schema: cap.shadowSchema ?? { type: 'object', properties: {}, additionalProperties: false },
        })
        // If activated, ALSO append full schema in activatedTools
        if (context.activatedCapabilities.has(cap.id)) {
          activatedTools.push({
            name: cap.name,
            description: cap.description,
            input_schema: cap.inputSchema,
          })
        }
      }
    }

    // 4. Stable sort: resident by static order, shadow by kind/source/name
    shadowTools.sort((a, b) => {
      const capA = deduped.get(a.name)
      const capB = deduped.get(b.name)
      if (!capA || !capB) return 0
      const kindOrder: Record<string, number> = { native: 0, skill: 1, mcp: 2 }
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

    // Activated skill: touch LRU and return success (skills have no executable run())
    const activatedCap = this.capabilities.find(c => c.id === toolName)
    if (activatedCap?.kind === 'skill' && this.activatedIds.has(toolName)) {
      this.touchActivatedSkill(toolName)
      return {
        ok: true,
        output: `Skill "${toolName}" is active. Continue applying its instructions.`,
      }
    }

    // Resident capability with executable run() — execute directly
    const residentCap = this.capabilities.find(c => c.id === toolName)
    if (residentCap?.run && residentCap.deferPolicy === 'resident') {
      if (residentCap.schema) {
        const parsed = residentCap.schema.safeParse(input)
        if (!parsed.success) {
          return { ok: false, output: parsed.error.message }
        }
        return residentCap.run(parsed.data, context)
      }
      return residentCap.run(input, context)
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
