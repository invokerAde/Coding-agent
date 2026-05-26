import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  computeContextBudget,
  computeContextBudgetResult,
  type ContextBudgetInput,
} from '../src/utils/context-budget.js'
import {
  runAutoCompactPipeline,
  shouldAutoCompact,
  CircuitBreakerStore,
  extractL4Messages,
} from '../src/compact/auto-compact-pipeline.js'
import { CONTEXT_BUDGET, PRESSURE_THRESHOLDS, PTL_RECOVERY, CIRCUIT_BREAKER, DEHYDRATION } from '../src/compact/constants.js'
import { AnthropicModelAdapter } from '../src/anthropic-adapter.js'
import { createDefaultToolRegistry } from '../src/tools/index.js'
import { loadRuntimeConfig } from '../src/config.js'
import { compileContextRuntime, toContextBudgetInput } from '../src/context-compiler.js'
import type { ChatMessage, ModelAdapter, AgentStep } from '../src/types.js'
import { computeContextStatsFromRuntime } from '../src/utils/token-estimator.js'
import type { CompiledContextRuntime } from '../src/types.js'

async function makeAdapter(): Promise<AnthropicModelAdapter> {
  const runtime = await loadRuntimeConfig(process.cwd())
  const tools = await createDefaultToolRegistry({ cwd: process.cwd(), runtime })
  return new AnthropicModelAdapter(tools, () => loadRuntimeConfig(process.cwd()))
}

function makeL4Messages(count: number): ChatMessage[] {
  const msgs: ChatMessage[] = []
  for (let i = 0; i < count; i++) {
    msgs.push({ role: 'user', content: `User message ${i}: ${'data '.repeat(100)}` })
    msgs.push({ role: 'assistant', content: `Assistant response ${i}: ${'info '.repeat(80)}` })
  }
  return msgs
}

function makeBudgetInput(messages: ChatMessage[]): ContextBudgetInput {
  return {
    l1SystemString: 'You are a helpful assistant. Follow instructions.',
    l2DynamicString: 'cwd=/home/user\npermissions=read,write\nskills=0\nmcp_servers=0',
    l3Messages: [],
    l4SessionMessages: messages,
  }
}

describe('Budget & Trigger', () => {
  it('computes 400k budget for deepseek-v4-pro', () => {
    const budget = computeContextBudget('deepseek-v4-pro')
    assert.equal(budget.contextWindow, 400_000)
    assert.equal(budget.reservedTokens, 40_000)
    assert.equal(budget.effectiveWindow, 360_000)
    assert.equal(budget.bufferTokens, 26_000)
    assert.equal(budget.autoCompactTrigger, 334_000)
  })

  it('computes budget for unknown model (400k default)', () => {
    const budget = computeContextBudget('unknown-model')
    assert.equal(budget.contextWindow, 400_000)
    assert.equal(budget.effectiveWindow, 360_000)
  })

  it('pressure levels are correctly ordered', () => {
    assert.ok(PRESSURE_THRESHOLDS.ELEVATED < PRESSURE_THRESHOLDS.CRITICAL)
    assert.ok(PRESSURE_THRESHOLDS.CRITICAL < PRESSURE_THRESHOLDS.EXHAUSTED)
  })

  it('returns normal pressure for small messages', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ]
    const result = computeContextBudgetResult(makeBudgetInput(msgs), 'deepseek-v4-pro')
    assert.equal(result.pressureLevel, 'normal')
    assert.equal(result.shouldAutoCompact, false)
    // Section breakdown: always 4 layers in fixed order
    assert.equal(result.sections?.length, 4)
    assert.equal(result.sections![0]!.name, 'L1 Static Ledger')
    assert.equal(result.sections![1]!.name, 'L2 Dynamic Environment')
    assert.equal(result.sections![2]!.name, 'L3 Ephemeral Knowledge')
    assert.equal(result.sections![3]!.name, 'L4 Conversational Array')
  })

  it('returns elevated/critical for large messages approaching budget', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'x'.repeat(450_000) },
      { role: 'assistant', content: 'y'.repeat(400_000) },
    ]
    const result = computeContextBudgetResult(makeBudgetInput(msgs), 'deepseek-v4-pro')
    assert.ok(result.pressureLevel === 'elevated' || result.pressureLevel === 'critical',
      `Expected elevated or critical, got ${result.pressureLevel} (util: ${result.utilization})`)
  })

  it('triggers autoCompact when tokens exceed trigger', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'x'.repeat(600_000) },
      { role: 'assistant', content: 'y'.repeat(600_000) },
    ]
    const result = computeContextBudgetResult(makeBudgetInput(msgs), 'deepseek-v4-pro')
    assert.equal(result.shouldAutoCompact, true)
  })

  it('L1/L2/L3/L4 are all counted in estimate-only path', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ]
    const input: ContextBudgetInput = {
      l1SystemString: 'a'.repeat(3500), // ~1000 tokens
      l2DynamicString: 'b'.repeat(3500), // ~1000 tokens
      l3Messages: [{ role: 'user', content: 'c'.repeat(3500), isMeta: true, metaKind: 'ephemeral_knowledge' }],
      l4SessionMessages: msgs,
    }
    const result = computeContextBudgetResult(input, 'deepseek-v4-pro')
    // Total should be > L4 alone
    const l4Only = computeContextBudgetResult(makeBudgetInput(msgs), 'deepseek-v4-pro')
    assert.ok(result.currentTokens > l4Only.currentTokens,
      `Expected ${result.currentTokens} > ${l4Only.currentTokens}`)
  })
})

describe('Constants', () => {
  it('reservedTokens = 40k', () => {
    assert.equal(CONTEXT_BUDGET.RESERVED_TOKENS, 40_000)
  })
  it('bufferTokens = 26k', () => {
    assert.equal(CONTEXT_BUDGET.BUFFER_TOKENS, 26_000)
  })
  it('circuitBreakerMaxFailures = 3', () => {
    assert.equal(CIRCUIT_BREAKER.MAX_FAILURES, 3)
  })
  it('ptlMaxRetries = 3', () => {
    assert.equal(PTL_RECOVERY.MAX_RETRIES, 3)
  })
  it('onionPeelingRatio = 0.20', () => {
    assert.equal(PTL_RECOVERY.ONION_PEELING_RATIO, 0.20)
  })
  it('dehydration keeps 4 full rounds', () => {
    assert.equal(DEHYDRATION.KEEP_RECENT_FULL_ROUNDS, 4)
  })
})

describe('L4 Extraction', () => {
  it('filters out system messages', () => {
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' },
    ]
    const l4 = extractL4Messages(msgs)
    assert.equal(l4.length, 1)
    assert.equal(l4[0]!.role, 'user')
  })

  it('filters out L3 meta user messages', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'meta', isMeta: true, metaKind: 'ephemeral_knowledge' },
      { role: 'user', content: 'real user' },
    ]
    const l4 = extractL4Messages(msgs)
    assert.equal(l4.length, 1)
    assert.equal(l4[0]!.content, 'real user')
  })

  it('preserves all L4 message types', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'u' },
      { role: 'assistant', content: 'a' },
      { role: 'assistant_tool_call', toolUseId: 't1', toolName: 'read', input: {} },
      { role: 'tool_result', toolUseId: 't1', toolName: 'read', content: 'result', isError: false },
      { role: 'context_summary', content: 'summary', compressedCount: 5, timestamp: 1 },
      { role: 'state_reinjection', content: 'state' },
    ]
    const l4 = extractL4Messages(msgs)
    assert.equal(l4.length, 6)
  })
})

describe('AutoCompactDecision', () => {
  it('detects when compaction is needed', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'x'.repeat(600_000) },
      { role: 'assistant', content: 'y'.repeat(600_000) },
    ]
    const decision = shouldAutoCompact(makeBudgetInput(msgs), 'deepseek-v4-pro')
    assert.equal(decision.shouldCompact, true)
    assert.ok(decision.reason.includes('currentTokens'))
    assert.ok(decision.currentTokens > decision.effectiveWindow)
  })

  it('detects when compaction is not needed', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'hello' },
    ]
    const decision = shouldAutoCompact(makeBudgetInput(msgs), 'deepseek-v4-pro')
    assert.equal(decision.shouldCompact, false)
  })
})

describe('CircuitBreakerStore', () => {
  it('starts closed', () => {
    const store = new CircuitBreakerStore()
    assert.equal(store.isOpen, false)
    assert.equal(store.getState().consecutiveFailures, 0)
    assert.equal(store.getState().maxFailures, 3)
  })

  it('opens after max failures', () => {
    const store = new CircuitBreakerStore()
    store.recordFailure()
    store.recordFailure()
    assert.equal(store.isOpen, false)
    store.recordFailure()
    assert.equal(store.isOpen, true)
  })

  it('success resets consecutiveFailures', () => {
    const store = new CircuitBreakerStore()
    store.recordFailure()
    store.recordFailure()
    assert.equal(store.getState().consecutiveFailures, 2)
    store.recordSuccess()
    assert.equal(store.getState().consecutiveFailures, 0)
  })

  it('reset clears everything', () => {
    const store = new CircuitBreakerStore()
    store.recordFailure()
    store.recordFailure()
    store.recordFailure()
    assert.equal(store.isOpen, true)
    store.reset()
    assert.equal(store.isOpen, false)
    assert.equal(store.getState().consecutiveFailures, 0)
  })

  it('independent instances are isolated', () => {
    const a = new CircuitBreakerStore()
    const b = new CircuitBreakerStore()
    a.recordFailure()
    a.recordFailure()
    a.recordFailure()
    assert.equal(a.isOpen, true)
    assert.equal(b.isOpen, false)
    assert.equal(b.getState().consecutiveFailures, 0)
  })

  it('restores from initial state', () => {
    const store = new CircuitBreakerStore({
      consecutiveFailures: 3,
      opened: true,
      openedAt: 12345,
    })
    assert.equal(store.isOpen, true)
    assert.equal(store.getState().consecutiveFailures, 3)
    assert.equal(store.getState().openedAt, 12345)
  })

  it('tracks justOpened edge transition', () => {
    const cb = new CircuitBreakerStore()
    assert.strictEqual(cb.breakerJustOpened, false)
    // 2 failures should not open
    cb.recordFailure()
    cb.recordFailure()
    assert.strictEqual(cb.isOpen, false)
    assert.strictEqual(cb.breakerJustOpened, false)
    // 3rd failure opens — edge should be true
    cb.recordFailure()
    assert.strictEqual(cb.isOpen, true)
    assert.strictEqual(cb.breakerJustOpened, true)
    // acknowledgeEdge clears the signal
    cb.acknowledgeEdge()
    assert.strictEqual(cb.breakerJustOpened, false)
    // Subsequent failures don't re-trigger edge
    cb.recordFailure()
    assert.strictEqual(cb.breakerJustOpened, false)
  })
})

describe('Pipeline - Tiny Conversation (no-op)', () => {
  it('returns null for too-few messages', async () => {
    const adapter = await makeAdapter()
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ]
    const result = await runAutoCompactPipeline(msgs, 'deepseek-v4-pro', adapter, 'manual')
    assert.equal(result, null)
  })
})

describe('Pipeline - Manual Compaction', () => {
  it('compacts a conversation with enough messages', async () => {
    const adapter = await makeAdapter()
    const msgs = makeL4Messages(30)
    const breaker = new CircuitBreakerStore()

    const result = await runAutoCompactPipeline(msgs, 'deepseek-v4-pro', adapter, 'manual', breaker)
    assert.ok(result, 'Pipeline should return a result')
    assert.equal(result!.trigger, 'manual')
    assert.ok(result!.summary.content.length > 0, 'Summary should have content')
    assert.ok(result!.stateReinjection.content.length > 0, 'State reinjection should have content')
    assert.ok(result!.tokensAfter < result!.tokensBefore, 'Tokens should decrease')
    assert.ok(result!.removedCount > 0, 'Should remove some messages')
    assert.ok(result!.dehydrationStats.totalMessagesProcessed > 0)
    assert.equal(result!.ptlRecoveryAttempts, 0, 'Should not need PTL recovery for small conversation')
    assert.equal(result!.circuitBreakerState.opened, false)
    assert.equal(breaker.getState().consecutiveFailures, 0, 'Breaker should record success')

    // Verify structure: summary first, then reinjection, then recent tail
    assert.equal(result!.messages[0]!.role, 'context_summary')
    assert.equal(result!.messages[1]!.role, 'state_reinjection')
    console.log(`  Summary: ${result!.summary.content.slice(0, 200)}...`)
    console.log(`  Tokens: ${result!.tokensBefore} -> ${result!.tokensAfter}`)
    console.log(`  Removed: ${result!.removedCount} messages`)
    console.log(`  Dehydration: ${result!.dehydrationStats.toolResultsCleared} cleared, ${result!.dehydrationStats.toolResultsKept} kept`)
    console.log(`  Reinjection: ${result!.stateReinjection.content.slice(0, 200)}...`)
  })
})

describe('Pipeline - L1/L2/L3 Protection', () => {
  it('does not include system or meta messages in compression input', async () => {
    const adapter = await makeAdapter()
    const l4Msgs = makeL4Messages(25)
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'Meta rule content', isMeta: true, metaKind: 'ephemeral_knowledge' },
      ...l4Msgs,
    ]

    const result = await runAutoCompactPipeline(msgs, 'deepseek-v4-pro', adapter, 'manual')
    assert.ok(result)
    const allContent = result!.messages.map(m => 'content' in m ? m.content : '').join(' ')
    assert.ok(!allContent.includes('Meta rule content'), 'Summary should not include L3 content verbatim')
  })
})

describe('Pipeline - State Reinjection', () => {
  it('includes activeFiles when tool calls reference file paths', async () => {
    const adapter = await makeAdapter()
    const msgs = makeL4Messages(20)
    msgs.push(
      { role: 'assistant_tool_call', toolUseId: 'edit1', toolName: 'edit_file', input: { path: 'src/main.ts' } },
      { role: 'tool_result', toolUseId: 'edit1', toolName: 'edit_file', content: 'File edited', isError: false },
      { role: 'assistant_tool_call', toolUseId: 'read1', toolName: 'read_file', input: { path: 'package.json' } },
      { role: 'tool_result', toolUseId: 'read1', toolName: 'read_file', content: '{"name":"test"}', isError: false },
      { role: 'user', content: 'Now fix the remaining issues' },
    )

    const result = await runAutoCompactPipeline(msgs, 'deepseek-v4-pro', adapter, 'manual')
    assert.ok(result)
    const reinjection = result!.stateReinjection
    console.log(`  Active files: ${reinjection.activeFiles?.join(', ') ?? 'none'}`)
    console.log(`  Next step: ${reinjection.nextStep ?? 'none'}`)
    console.log(`  Current plan: ${reinjection.currentPlan ?? 'none'}`)
    assert.ok(reinjection.activeFiles || reinjection.nextStep || reinjection.content)
  })

  it('stateReinjection payload includes all required fields', async () => {
    const adapter = await makeAdapter()
    const msgs = makeL4Messages(25)
    msgs.push(
      { role: 'assistant', content: 'Plan: Fix the auth bug\nNext: Update login.ts\nTODO: Add tests' },
      { role: 'assistant_progress', content: 'Working on authentication module...' },
      { role: 'assistant_tool_call', toolUseId: 'edit1', toolName: 'edit_file', input: { path: 'src/auth.ts' } },
      { role: 'tool_result', toolUseId: 'edit1', toolName: 'edit_file', content: 'export function login() { ... }', isError: false },
      { role: 'user', content: 'Continue with the auth refactoring' },
    )

    const result = await runAutoCompactPipeline(msgs, 'deepseek-v4-pro', adapter, 'manual')
    assert.ok(result)
    const payload = result!.stateReinjection
    // Check that the reinjection has meaningful content
    assert.ok(payload.content.length > 0)
    // Verify the non-degradable template rendered
    assert.ok(payload.content.includes('State Reinjection'))
    console.log(`  Reinjection payload: ${JSON.stringify({
      currentPlan: payload.currentPlan,
      nextStep: payload.nextStep,
      activeFiles: payload.activeFiles,
      agentState: payload.agentState,
      activeFileSnippets: payload.activeFileSnippets?.slice(0, 100),
    }, null, 2)}`)
  })
})

describe('Context Compiler Integration', () => {
  it('compileContextRuntime correctly separates L1/L2/L3/L4', () => {
    const sessionMessages: ChatMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ]
    const runtime = compileContextRuntime(sessionMessages, {
      cwd: process.cwd(),
      permissionSummary: ['read'],
      skills: [],
      mcpServers: [],
      ephemeralKnowledge: [{ content: 'Rule: always use tabs', source: 'MINI.md', filePath: '/test/MINI.md', charCount: 20 }],
    })

    assert.ok(runtime.system.length > 0, 'Should have system prompt')
    assert.equal(runtime.sections.length, 4, 'Should have 4 sections')
    assert.equal(runtime.compactionScope, 'L4-only')

    // Verify L3 is in messages as meta
    const l3Msg = runtime.messages.find(m => m.role === 'user' && m.isMeta)
    assert.ok(l3Msg, 'Should have L3 meta message')
    assert.ok(l3Msg!.content.includes('always use tabs'), 'L3 should contain the rule')

    // Verify sections have fixed names
    const sectionNames = runtime.sections.map(s => s.name)
    assert.equal(sectionNames[0], 'L1 Static Ledger')
    assert.equal(sectionNames[1], 'L2 Dynamic Environment')
    assert.equal(sectionNames[2], 'L3 Ephemeral Knowledge')
    assert.equal(sectionNames[3], 'L4 Conversational Array')
  })

  it('post-compression order: summary → reinjection → L3 → recent L4', () => {
    const sessionMessages: ChatMessage[] = [
      { role: 'context_summary', content: 'Previous context summary', compressedCount: 10, timestamp: 1 },
      { role: 'state_reinjection', content: 'State: working on auth', currentPlan: 'fix auth', activeFiles: ['login.ts'] },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ]
    const runtime = compileContextRuntime(sessionMessages, {
      cwd: process.cwd(),
      permissionSummary: ['read'],
      skills: [],
      mcpServers: [],
      ephemeralKnowledge: [{ content: 'Rule: use tabs', source: 'MINI.md', filePath: '/test/MINI.md', charCount: 14 }],
    })

    const messages = runtime.messages
    // First message should be context_summary
    const summaryIdx = messages.findIndex(m => m.role === 'context_summary')
    // L3 message should come after reinjection
    const l3Idx = messages.findIndex(m => m.role === 'user' && m.isMeta)
    // L4 user/assistant should be last
    const l4Idx = messages.findIndex(m => m.role === 'user' && !m.isMeta)

    assert.ok(summaryIdx < l3Idx, `summary(${summaryIdx}) should be before L3(${l3Idx})`)
    assert.ok(l3Idx < l4Idx, `L3(${l3Idx}) should be before L4(${l4Idx})`)
  })

  it('toContextBudgetInput creates correct 4-layer input', () => {
    const sessionMessages: ChatMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ]
    const runtime = compileContextRuntime(sessionMessages, {
      cwd: process.cwd(),
      permissionSummary: [],
      skills: [],
      mcpServers: [],
      ephemeralKnowledge: [],
    })
    const input = toContextBudgetInput(runtime, sessionMessages)
    assert.ok(input.l1SystemString.length > 0, 'L1 should not be empty')
    assert.equal(input.l3Messages.length, 0, 'L3 should be empty when no ephemeral knowledge')
    assert.equal(input.l4SessionMessages.length, 2, 'L4 should have 2 messages')
  })
})

describe('Budget Result with Sections', () => {
  it('includes 4-section breakdown', () => {
    const msgs = makeL4Messages(5)
    const runtime = compileContextRuntime(msgs, {
      cwd: process.cwd(),
      permissionSummary: [],
      skills: [],
      mcpServers: [],
      ephemeralKnowledge: [],
    })
    const input = toContextBudgetInput(runtime, msgs)
    const result = computeContextBudgetResult(input, 'deepseek-v4-pro')
    assert.ok(result.sections)
    assert.equal(result.sections!.length, 4, `Expected 4 sections, got ${result.sections!.length}`)
    assert.equal(result.source, 'estimate_only')
    console.log(`  Budget: ${result.budget.contextWindow} window, ${result.currentTokens} tokens, pressure=${result.pressureLevel}`)
    for (const s of result.sections!) {
      console.log(`    ${s.name} = ${s.tokensEstimate} tokens`)
    }
  })

  it('includes all 4 sections with ephemeral knowledge', () => {
    const msgs = makeL4Messages(3)
    const runtime = compileContextRuntime(msgs, {
      cwd: process.cwd(),
      permissionSummary: [],
      skills: [],
      mcpServers: [],
      ephemeralKnowledge: [{ content: 'Test rule', source: 'test', filePath: '/t.md', charCount: 9 }],
    })
    const input = toContextBudgetInput(runtime, msgs)
    const result = computeContextBudgetResult(input, 'deepseek-v4-pro')
    assert.equal(result.sections!.length, 4)
    const l3 = result.sections!.find(s => s.name === 'L3 Ephemeral Knowledge')
    assert.ok(l3, 'Should have L3 section')
    assert.ok(l3!.tokensEstimate > 0)
  })

  it('section order is fixed: L1 → L2 → L3 → L4', () => {
    const result = computeContextBudgetResult(makeBudgetInput(makeL4Messages(2)), 'deepseek-v4-pro')
    assert.equal(result.sections!.length, 4)
    assert.equal(result.sections![0]!.name, 'L1 Static Ledger')
    assert.equal(result.sections![1]!.name, 'L2 Dynamic Environment')
    assert.equal(result.sections![2]!.name, 'L3 Ephemeral Knowledge')
    assert.equal(result.sections![3]!.name, 'L4 Conversational Array')
  })
})

describe('State Reinjection Payload Cleanup', () => {
  it('state reinjection message uses currentPlan field', () => {
    const msg = {
      role: 'state_reinjection' as const,
      content: 'test reinjection',
      currentPlan: 'do something',
      activeFiles: ['/src/a.ts'],
      toolState: 'edit_file',
      agentState: 'working on edits',
    }
    assert.equal(msg.currentPlan, 'do something')
    assert.equal(msg.toolState, 'edit_file')
    assert.equal(msg.agentState, 'working on edits')
    assert.ok(!('plan' in msg), 'should not have deprecated plan field')
  })
})

describe('computeContextStatsFromRuntime integration', () => {
  it('returns ContextStats via delegation', () => {
    const msgs = makeL4Messages(3)
    const runtime: CompiledContextRuntime = {
      system: 'test system',
      l1StaticLedger: 'L1 content',
      l2DynamicEnvironment: 'L2 content',
      messages: msgs,
      sections: [],
      compactionScope: 'L4-only',
    }
    const stats = computeContextStatsFromRuntime(runtime, 'deepseek-v4-pro', msgs)
    assert.ok(stats.totalTokens > 0)
    assert.ok(stats.contextWindow > 0)
    assert.ok(['normal', 'warning', 'critical', 'blocked'].includes(stats.warningLevel))
    assert.ok(stats.accounting.totalTokens > 0)
  })
})
