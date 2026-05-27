import process from 'node:process'
import type { ContextPressureLevel } from './types.js'
import type { McpServerSummary } from './mcp.js'
import type { SkillSummary } from './skills.js'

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

  parts.push(`Current cwd: ${args.cwd}`)
  parts.push(`Platform: ${process.platform}`)

  if (args.model) {
    parts.push(`Model: ${args.model}`)
  }

  if (args.permissionSummary.length > 0) {
    parts.push(`Permission context:\n${args.permissionSummary.join('\n')}`)
  }

  // Capability governance state with budget tiering
  if (args.capabilityState) {
    const cs = args.capabilityState
    const pressure = args.pressureLevel ?? 'normal'

    if (pressure === 'critical' || pressure === 'exhausted') {
      // Critical: only counts + registry_search instruction
      parts.push([
        '## Capability Governance',
        `Resident tools: ${cs.residentToolCount}`,
        `Deferred capabilities: ${cs.deferredCapabilityCount} total (use registry_search to discover and activate)`,
        cs.activatedCapabilityIds.length > 0
          ? `Activated: ${cs.activatedCapabilityIds.join(', ')}`
          : 'Activated: none',
      ].join('\n'))
    } else if (pressure === 'elevated') {
      // Elevated: category counts only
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
      // Normal: full display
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
      deferredByKind?: Record<string, number>
    }
    pressureLevel?: ContextPressureLevel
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
    pressureLevel: extras?.pressureLevel,
  })
  return l1 + '\n\n' + l2
}
