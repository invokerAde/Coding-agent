import crypto from 'node:crypto'
import readline from 'node:readline'
import process from 'node:process'
import { stat } from 'node:fs/promises'
import { AnthropicModelAdapter } from './anthropic-adapter.js'
import {
  completeSlashCommand,
  findMatchingSlashCommands,
  tryHandleLocalCommand,
} from './cli-commands.js'
import { loadRuntimeConfig, type RuntimeConfig } from './config.js'
import { forkSession, generateTurnId, type RecoveredSubagentNotification } from './session.js'
import { maybeHandleManagementCommand } from './manage-cli.js'
import { summarizeMcpServers } from './mcp-status.js'
import { MockModelAdapter } from './mock-model.js'
import { PermissionManager } from './permissions.js'
import type { CompilerDeps } from './context-compiler.js'
import { loadEphemeralKnowledge, type EphemeralKnowledgeBlock } from './memory.js'
import { createDefaultToolRegistry, hydrateMcpTools } from './tools/index.js'
import { createAgentTaskTool } from './tools/agent-tool.js'
import { createAgentTaskDispatch } from './subagents/dispatch.js'
import { createTaskTools } from './tools/task-tools.js'
import { setStoreWorkspace } from './tasks/store.js'
import { scanAndDispatch } from './tasks/scheduler.js'
import type { ToolContext, ToolResult } from './tool.js'
import type { ChatMessage } from './types.js'
import { renderBanner } from './ui.js'
import { runTtyApp } from './tty-app.js'
import { runAgentTurn } from './agent-loop.js'
import {
  runAutoCompactPipeline,
  CircuitBreakerStore,
} from './compact/auto-compact-pipeline.js'
import { createContentReplacementState } from './utils/tool-result-storage.js'
import { resolveLaunchContext } from './launch-context.js'

async function main(): Promise<void> {
  const launch = resolveLaunchContext(process.argv.slice(2))
  const cwdStats = await stat(launch.cwd).catch(() => null)
  if (!cwdStats?.isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${launch.cwd}`)
  }

  process.chdir(launch.cwd)
  const cwd = process.cwd()
  const argv = launch.argv

  // Initialize task store to workspace-local path for both TTY and non-TTY paths
  setStoreWorkspace(cwd)
  const taskSessionId = crypto.randomUUID().slice(0, 8)

  let resumeTarget: string | 'picker' | undefined
  const resumeIndex = argv.indexOf('--resume')
  if (resumeIndex !== -1) {
    argv.splice(resumeIndex, 1)
    const nextArg = argv[resumeIndex]
    if (nextArg && !nextArg.startsWith('-')) {
      resumeTarget = nextArg
      argv.splice(resumeIndex, 1)
    } else {
      resumeTarget = 'picker'
    }
  }

  let forkTarget: string | undefined
  const forkIndex = argv.indexOf('--fork')
  if (forkIndex !== -1) {
    argv.splice(forkIndex, 1)
    const nextArg = argv[forkIndex]
    if (nextArg && !nextArg.startsWith('-')) {
      forkTarget = nextArg
      argv.splice(forkIndex, 1)
    }
  }

  if (await maybeHandleManagementCommand(cwd, argv)) {
    return
  }

  const isInteractiveTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  let runtime: RuntimeConfig | null = null
  try {
    runtime = await loadRuntimeConfig(cwd)
  } catch {
    runtime = null
  }

  const tools = await createDefaultToolRegistry({
    cwd,
    runtime,
  })
  const mcpHydration = hydrateMcpTools({
    cwd,
    runtime,
    tools,
  }).catch(() => {
    // Keep startup resilient even if some MCP servers fail.
  })
  const permissions = new PermissionManager(cwd)
  await permissions.whenReady()
  permissions.addTrustedEditDirectory(cwd)
  const model =
    process.env.MINI_CODE_MODEL_MODE === 'mock'
      ? new MockModelAdapter()
      : new AnthropicModelAdapter(tools, () => loadRuntimeConfig(cwd))

  // Wire agent_task dispatch
  const pendingSubagentNotifications: RecoveredSubagentNotification[] = []

  // Mutable reference for turn-level abort cascade to subagents
  let currentTurnAbortController: AbortController | null = null

  const dispatchArgs = {
    cwd,
    modelAdapter: model,
    tools,
    permissions,
    sessionId: taskSessionId,
    onBackgroundComplete(notification: RecoveredSubagentNotification) {
      pendingSubagentNotifications.push(notification)
    },
    getParentAbortSignal: () => currentTurnAbortController?.signal,
  }

  const agentTaskDispatch = createAgentTaskDispatch(dispatchArgs)

  const agentTaskTool = createAgentTaskTool({
    cwd,
    dispatch: agentTaskDispatch,
  })
  tools.addTools([agentTaskTool])
  tools.registerResidentCapabilities([{
    id: 'agent_task',
    name: 'agent_task',
    source: 'builtin' as const,
    kind: 'native' as const,
    searchHints: ['agent', 'subagent', 'task', 'delegate', 'dispatch', 'parallel'],
    deferPolicy: 'resident' as const,
    isEnabled: true,
    priority: 100,
    inputSchema: agentTaskTool.inputSchema,
    description: agentTaskTool.description,
    schema: agentTaskTool.schema,
    run: agentTaskTool.run as (input: unknown, context: ToolContext) => Promise<ToolResult>,
    mutates: true,
    roles: ['orchestrator'],
  }])

  // Register task DAG tools for both TTY and non-TTY paths
  const taskTools = createTaskTools({
    getSessionId: () => taskSessionId,
    getSchedulerCtx: () => ({
      sessionId: taskSessionId,
      cwd,
      modelAdapter: model,
      tools,
      permissions,
      model: runtime?.model,
      onTaskCompleted: (_taskId, result) => {
        pendingSubagentNotifications.push({
          agentId: result.agentId,
          taskId: _taskId,
          status: result.taskNotification.status as 'completed' | 'failed' | 'interrupted',
          summary: result.taskNotification.summary,
          result: result.taskNotification.result,
        })
      },
    }),
  })
  for (const toolDef of taskTools) {
    tools.registerResidentCapabilities([{
      id: toolDef.name,
      name: toolDef.name,
      description: toolDef.description,
      source: 'builtin' as const,
      kind: 'native' as const,
      searchHints: [toolDef.name],
      deferPolicy: 'resident' as const,
      isEnabled: true,
      priority: 100,
      inputSchema: toolDef.inputSchema,
      roles: ['orchestrator'] as Array<'orchestrator'>,
      mutates: toolDef.name === 'task_create_batch' || toolDef.name === 'task_update' || toolDef.name === 'task_dispatch_ready' || toolDef.name === 'task_merge' || toolDef.name === 'task_cleanup',
      schema: (toolDef as any).schema,
      run: toolDef.run as (input: unknown, context: ToolContext) => Promise<ToolResult>,
    }])
  }

  let sessionMessages: ChatMessage[] = []
  const contentReplacementState = createContentReplacementState()

  let ephemeralKnowledgeCache: EphemeralKnowledgeBlock[] | null = null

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

  async function refreshSystemPrompt(): Promise<void> {
    // No-op: the compiler builds system on each model call
  }

  try {
    if (isInteractiveTerminal) {
      let sessionId = crypto.randomUUID().slice(0, 8)
      dispatchArgs.sessionId = sessionId
      let resolvedResumeTarget = resumeTarget

      if (forkTarget) {
        const forkResult = await forkSession(cwd, forkTarget)
        if (forkResult) {
          sessionId = forkResult.sessionId
          dispatchArgs.sessionId = sessionId
          resolvedResumeTarget = forkResult.sessionId
        } else {
          console.error(`Session ${forkTarget} not found or empty.`)
        }
      }

      await runTtyApp({
        runtime,
        tools,
        model,
        sessionMessages,
        cwd,
        permissions,
        contentReplacementState,
        sessionId,
        alreadySavedCount: 0,
        resumeTarget: resolvedResumeTarget,
        circuitBreaker: new CircuitBreakerStore(),
        dagState: {
          activeTipUuid: null,
          activeTurnId: generateTurnId(),
          currentSessionId: sessionId,
          compactLogicalParentUuid: null,
          latestMetadata: {},
        },
        pendingSubagentNotifications,
        setTurnAbortController: (controller) => {
          currentTurnAbortController = controller
        },
      })
      return
    }

    const mcpStatus = summarizeMcpServers(tools.getMcpServers())
    console.log(
      renderBanner(runtime, cwd, permissions.getSummary(), {
        transcriptCount: 0,
        messageCount: sessionMessages.length,
        skillCount: tools.getSkills().length,
        mcpTotalCount: mcpStatus.total,
        mcpConnectedCount: mcpStatus.connected,
        mcpConnectingCount: mcpStatus.connecting,
        mcpErrorCount: mcpStatus.error,
      }),
    )
    console.log('')

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      completer: completeSlashCommand,
    })

    for await (const rawInput of rl) {
      const input = rawInput.trim()
      if (!input) {
        continue
      }
      if (input === '/exit') break

      try {
        if (input === '/tools') {
          console.log(
            `\n${tools.list().map(tool => `${tool.name}: ${tool.description}`).join('\n')}\n`,
          )
          continue
        }

        if (input === '/collapse') {
          console.log('\n/collapse has been merged into /compact. Use /compact instead.\n')
          continue
        }

        if (input === '/snip') {
          console.log('\n/snip has been merged into /compact. Use /compact instead.\n')
          continue
        }

        if (input === '/compact') {
          if (!runtime?.model) {
            console.log('\nNo model configured. Cannot compact.\n')
            continue
          }

          const result = await runAutoCompactPipeline(
            sessionMessages,
            runtime.model,
            model,
            'manual',
          )
          if (result) {
            sessionMessages = result.messages
            const savedPct = Math.round((1 - result.tokensAfter / result.tokensBefore) * 100)
            const savedTokens = result.tokensBefore - result.tokensAfter
            console.log(
              `\nContext compressed: ${result.removedCount} messages summarized. ${savedPct}% reduction (${savedTokens >= 1000 ? `${Math.round(savedTokens / 1000)}K` : savedTokens} tokens saved).\n`,
            )
          } else {
            console.log('\nCould not compress further. The conversation may already be minimal.\n')
          }
          continue
        }

        const localCommandResult = await tryHandleLocalCommand(input, { cwd, tools, sessionId: taskSessionId })
        if (localCommandResult !== null) {
          console.log(`\n${localCommandResult}\n`)
          continue
        }

        if (input.startsWith('/')) {
          const matches = findMatchingSlashCommands(input)
          if (matches.length > 0) {
            console.log(`\n未识别命令。你是不是想输入：\n${matches.join('\n')}\n`)
          } else {
            console.log(`\n未识别命令。输入 /help 查看可用命令。\n`)
          }
          continue
        }
      } catch (error) {
        console.log(
          `\n${error instanceof Error ? error.message : String(error)}\n`,
        )
        continue
      }

      await refreshEphemeralKnowledge()
      sessionMessages = [...sessionMessages, { role: 'user', content: input }]
      permissions.beginTurn()
      try {
        const compilerDeps = await getCompilerDeps()
        const result = await runAgentTurn({
          model,
          tools,
          sessionMessages,
          compilerDeps,
          cwd,
          permissions,
          modelName: runtime?.model ?? '',
          contentReplacementState,
        })
        sessionMessages = result.sessionMessages
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error)
        sessionMessages = [
          ...sessionMessages,
          {
            role: 'assistant',
            content: `请求失败: ${message}`,
          },
        ]
      } finally {
        permissions.endTurn()
      }

      // Auto-dispatch ready tasks after each turn (non-TTY path)
      scanAndDispatch({
        sessionId: taskSessionId,
        cwd,
        modelAdapter: model,
        tools,
        permissions,
        model: runtime?.model,
      }).catch(() => {})

      const lastAssistant = [...sessionMessages]
        .reverse()
        .find(message => message.role === 'assistant')

      if (lastAssistant?.role === 'assistant') {
        console.log(`\n${lastAssistant.content}\n`)
      }
    }

    try {
      rl.close()
    } catch {
      // Ignore double-close during EOF teardown.
    }
  } finally {
    await mcpHydration
    await tools.dispose()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
