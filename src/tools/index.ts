import type { McpServerConfig, RuntimeConfig } from '../config.js'
import type { McpServerSummary } from '../mcp.js'
import type { OperationalCapability, ToolContext, ToolResult } from '../tool.js'
import { createMcpBackedTools } from '../mcp.js'
import { discoverLoadedSkills, skillToCapability } from '../skills.js'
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
import { createAgentTaskTool } from './agent-tool.js'
import { createRegistrySearchTool } from './registry-search.js'
import { generateAutoHints } from '../utils/search-hints.js'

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
  agentTaskDispatch?: (input: {
    description: string
    prompt: string
    subagent_type?: 'implementation' | 'verification' | 'fork'
    model?: string
    run_in_background?: boolean
    permission_mode?: 'readOnly' | 'acceptEdits'
  }, context: ToolContext) => Promise<ToolResult>
  taskTools?: Array<{
    name: string
    description: string
    inputSchema: Record<string, unknown>
    run: (input: unknown, ctx: ToolContext) => Promise<ToolResult>
  }>
}): Promise<ToolRegistry> {
  const skills = await discoverLoadedSkills(args.cwd)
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

  // Tool annotations: mutates (filesystem side-effects) and roles (which agents can use)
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
    run: tool.run as (input: unknown, context: ToolContext) => Promise<ToolResult>,
    mutates: nativeToolAnnotations[tool.name]?.mutates ?? false,
    roles: nativeToolAnnotations[tool.name]?.roles ?? ['orchestrator'],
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
    run: searchTool.run as (input: unknown, context: ToolContext) => Promise<ToolResult>,
    mutates: false,
    roles: ['orchestrator', 'implementation', 'verification', 'fork'],
  }])

  // Also add to toolsStore so find() works
  registry.addTools([searchTool])

  // Register skills as deferred capabilities
  const skillCapabilities = skills.map(s => skillToCapability({ ...s, content: s.content }))
  registry.registerDeferredCapabilities(skillCapabilities)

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
      run: agentTaskTool.run as (input: unknown, context: ToolContext) => Promise<ToolResult>,
      mutates: true,
      roles: ['orchestrator'],
    }])
  }

  // Register task DAG tools (orchestrator-only)
  if (args.taskTools) {
    for (const toolDef of args.taskTools) {
      registry.registerResidentCapabilities([
        {
          id: toolDef.name,
          name: toolDef.name,
          description: toolDef.description,
          source: 'builtin' as const,
          kind: 'native' as const,
          searchHints: generateAutoHints(toolDef.name, toolDef.description),
          deferPolicy: 'resident' as const,
          isEnabled: true,
          priority: PRIORITY_NATIVE,
          inputSchema: toolDef.inputSchema,
          roles: ['orchestrator'],
          mutates: toolDef.name === 'task_create_batch' || toolDef.name === 'task_update' || toolDef.name === 'task_dispatch_ready',
          run: toolDef.run,
        },
      ])
    }
  }

  return registry
}

function buildNativeSearchHints(name: string, description: string): string[] {
  return generateAutoHints(name, description)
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

  // Register MCP resource/prompt helper tools as resident.
  // These are meta-tools (list_mcp_resources, read_mcp_resource,
  // list_mcp_prompts, get_mcp_prompt) for reading server-provided
  // resources and prompts, NOT the actual MCP server tools.
  if (mcp.tools.length > 0) {
    args.tools.addTools(mcp.tools)
    const mcpHelperCapabilities: OperationalCapability[] = mcp.tools.map(tool => ({
      id: tool.name,
      name: tool.name,
      source: 'builtin' as const,
      kind: 'native' as const,
      searchHints: ['mcp', 'resource', 'prompt', tool.name],
      deferPolicy: 'resident' as const,
      isEnabled: true,
      priority: PRIORITY_NATIVE,
      inputSchema: tool.inputSchema,
      description: tool.description,
      schema: tool.schema,
      run: tool.run as (input: unknown, context: ToolContext) => Promise<ToolResult>,
    }))
    args.tools.registerResidentCapabilities(mcpHelperCapabilities)
  }

  args.tools.setMcpServers(mcp.servers)
  args.tools.addDisposer(mcp.dispose)
}
