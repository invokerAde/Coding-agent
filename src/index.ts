import crypto from 'node:crypto'
import readline from 'node:readline'
import process from 'node:process'
import { AnthropicModelAdapter } from './anthropic-adapter.js'
import {
  completeSlashCommand,
  findMatchingSlashCommands,
  tryHandleLocalCommand,
} from './cli-commands.js'
import { loadRuntimeConfig, type RuntimeConfig } from './config.js'
import { forkSession } from './session.js'
import { maybeHandleManagementCommand } from './manage-cli.js'
import { summarizeMcpServers } from './mcp-status.js'
import { MockModelAdapter } from './mock-model.js'
import { PermissionManager } from './permissions.js'
import { compileContextRuntime, type CompilerDeps } from './context-compiler.js'
import { loadEphemeralKnowledge, type EphemeralKnowledgeBlock } from './memory.js'
import { createDefaultToolRegistry, hydrateMcpTools } from './tools/index.js'
import type { ChatMessage } from './types.js'
import { renderBanner } from './ui.js'
import { runTtyApp } from './tty-app.js'
import { runAgentTurn } from './agent-loop.js'
import {
  applyContextCollapseIfNeeded,
  createContextCollapseState,
} from './compact/context-collapse.js'
import { createContentReplacementState } from './utils/tool-result-storage.js'

async function main(): Promise<void> {
  const cwd = process.cwd()
  const argv = process.argv.slice(2)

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
    runtime = await loadRuntimeConfig()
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
  const model =
    process.env.MINI_CODE_MODEL_MODE === 'mock'
      ? new MockModelAdapter()
      : new AnthropicModelAdapter(tools, loadRuntimeConfig)
  let sessionMessages: ChatMessage[] = []
  const contentReplacementState = createContentReplacementState()
  const contextCollapseState = createContextCollapseState()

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
      let resolvedResumeTarget = resumeTarget

      if (forkTarget) {
        const forkedId = await forkSession(cwd, forkTarget)
        if (forkedId) {
          sessionId = forkedId
          resolvedResumeTarget = forkedId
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
        contextCollapseState,
        sessionId,
        alreadySavedCount: 0,
        resumeTarget: resolvedResumeTarget,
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
          if (!runtime?.model) {
            console.log('\nNo model configured. Cannot collapse context.\n')
            continue
          }

          const compilerDeps = await getCompilerDeps()
          const compileResult = compileContextRuntime(sessionMessages, compilerDeps)
          const modelMessages = compileResult.messages

          const result = await applyContextCollapseIfNeeded(
            modelMessages,
            runtime.model,
            model,
            contextCollapseState,
            {
              utilizationThreshold: 0,
              reason: 'manual',
            },
          )
          contextCollapseState.spans = [...result.state.spans]
          contextCollapseState.enabled = result.state.enabled
          contextCollapseState.consecutiveFailures = result.state.consecutiveFailures

          if (!result.collapsed) {
            console.log(
              result.state.enabled
                ? '\nNothing safe to collapse.\n'
                : '\nContext collapse is disabled after repeated summary failures.\n',
            )
            continue
          }

          const l3Count = compileResult.messages.length - sessionMessages.length
          sessionMessages = result.messages.slice(l3Count)

          const savedTokens = result.spans.reduce(
            (sum, span) => sum + Math.max(0, span.tokensBefore - span.tokensAfter),
            0,
          )
          console.log(
            `\nContext collapse projected ${result.spans.length} span${result.spans.length === 1 ? '' : 's'} into model-visible summaries, saving ~${Math.round(savedTokens)} tokens. Original transcript is preserved.\n`,
          )
          continue
        }

        const localCommandResult = await tryHandleLocalCommand(input, { cwd, tools })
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
          contextCollapseState,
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
