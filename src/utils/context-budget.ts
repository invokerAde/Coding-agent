import type { ChatMessage, ContextBudget, ContextBudgetResult, ContextPressureLevel, ContextSection } from '../types.js'
import { CONTEXT_BUDGET, PRESSURE_THRESHOLDS } from '../compact/constants.js'
import { getModelContextWindow } from './model-context.js'
import { tokenCountWithEstimation, estimateMessagesTokens, estimateStringTokens, type TokenAccountingResult } from './token-estimator.js'

export type ContextBudgetInput = {
  l1SystemString: string
  l2DynamicString: string
  l3Messages: ChatMessage[]
  l4SessionMessages: ChatMessage[]
}

export function computeContextBudget(model: string): ContextBudget {
  const window = getModelContextWindow(model)
  const contextWindow = window.contextWindow
  const reservedTokens = CONTEXT_BUDGET.RESERVED_TOKENS
  const bufferTokens = CONTEXT_BUDGET.BUFFER_TOKENS
  const effectiveWindow = Math.max(0, contextWindow - reservedTokens)
  const autoCompactTrigger = Math.max(0, effectiveWindow - bufferTokens)

  return {
    contextWindow,
    reservedTokens,
    effectiveWindow,
    bufferTokens,
    autoCompactTrigger,
  }
}

function computePressureLevel(
  currentTokens: number,
  effectiveWindow: number,
): ContextPressureLevel {
  if (effectiveWindow <= 0) return 'exhausted'
  const utilization = currentTokens / effectiveWindow

  if (utilization >= PRESSURE_THRESHOLDS.EXHAUSTED) return 'exhausted'
  if (utilization >= PRESSURE_THRESHOLDS.CRITICAL) return 'critical'
  if (utilization >= PRESSURE_THRESHOLDS.ELEVATED) return 'elevated'
  return 'normal'
}

function buildSectionsFromInput(input: ContextBudgetInput, l4Estimate: number): ContextSection[] {
  const l1Estimate = estimateStringTokens(input.l1SystemString)
  const l2Estimate = estimateStringTokens(input.l2DynamicString)
  const l3Estimate = estimateMessagesTokens(input.l3Messages)

  return [
    { name: 'L1 Static Ledger', layer: 1 as const, tokensEstimate: l1Estimate, contentSummary: 'System prompt (static ledger)' },
    { name: 'L2 Dynamic Environment', layer: 2 as const, tokensEstimate: l2Estimate, contentSummary: 'Dynamic environment (cwd, permissions, skills, MCP)' },
    { name: 'L3 Ephemeral Knowledge', layer: 3 as const, tokensEstimate: l3Estimate, contentSummary: `${input.l3Messages.length} ephemeral knowledge blocks` },
    { name: 'L4 Conversational Array', layer: 4 as const, tokensEstimate: l4Estimate, contentSummary: `${input.l4SessionMessages.length} session messages` },
  ]
}

export function computeContextBudgetResult(
  input: ContextBudgetInput,
  model: string,
): ContextBudgetResult {
  const budget = computeContextBudget(model)

  // Use provider usage from L4 messages (which are the ones that carry per-message usage)
  const l4Accounting: TokenAccountingResult = tokenCountWithEstimation(input.l4SessionMessages)
  const l4ProviderTokens = l4Accounting.providerUsageTokens
  const l4Estimated = l4Accounting.estimatedTokens

  let currentTokens: number
  let providerUsageTokens: number
  let estimatedTokens: number
  let source: ContextBudgetResult['source']
  let sections: ContextSection[]

  if (l4Accounting.source !== 'estimate_only') {
    // Provider usage exists on L4 messages.
    // The usage.totalTokens already covers L1+L2+L3+L4 as sent to the API.
    // We add estimated tail tokens for any messages after the last provider usage point.
    providerUsageTokens = l4ProviderTokens
    const tailEstimate = l4Estimated
    currentTokens = l4ProviderTokens + tailEstimate
    estimatedTokens = tailEstimate
    source = tailEstimate > 0 ? 'provider_usage_plus_estimate' : 'provider_usage'

    // Sections: always full 4-layer estimate for stable breakdown display.
    // L4 section uses the full message estimate, not just the tail.
    // currentTokens still uses provider usage as the total-truth value.
    const l4FullEstimate = estimateMessagesTokens(input.l4SessionMessages)
    sections = buildSectionsFromInput(input, l4FullEstimate)
  } else {
    // Estimate-only: sum all four layers explicitly
    const l1Estimate = estimateStringTokens(input.l1SystemString)
    const l2Estimate = estimateStringTokens(input.l2DynamicString)
    const l3Estimate = estimateMessagesTokens(input.l3Messages)
    const l4EstimateAll = estimateMessagesTokens(input.l4SessionMessages)

    currentTokens = l1Estimate + l2Estimate + l3Estimate + l4EstimateAll
    providerUsageTokens = 0
    estimatedTokens = currentTokens
    source = 'estimate_only'

    sections = [
      { name: 'L1 Static Ledger', layer: 1 as const, tokensEstimate: l1Estimate, contentSummary: 'System prompt (static ledger)' },
      { name: 'L2 Dynamic Environment', layer: 2 as const, tokensEstimate: l2Estimate, contentSummary: 'Dynamic environment (cwd, permissions, skills, MCP)' },
      { name: 'L3 Ephemeral Knowledge', layer: 3 as const, tokensEstimate: l3Estimate, contentSummary: `${input.l3Messages.length} ephemeral knowledge blocks` },
      { name: 'L4 Conversational Array', layer: 4 as const, tokensEstimate: l4EstimateAll, contentSummary: `${input.l4SessionMessages.length} session messages` },
    ]
  }

  const effectiveWindow = budget.effectiveWindow
  const utilization = effectiveWindow > 0 ? Math.min(1, currentTokens / effectiveWindow) : 1
  const pressureLevel = computePressureLevel(currentTokens, effectiveWindow)
  const shouldAutoCompact = currentTokens > budget.autoCompactTrigger

  return {
    budget,
    currentTokens,
    providerUsageTokens,
    estimatedTokens,
    source,
    utilization,
    pressureLevel,
    shouldAutoCompact,
    sections,
  }
}

export function pressureLevelToWarningLevel(
  pressureLevel: ContextPressureLevel,
): 'normal' | 'warning' | 'critical' | 'blocked' {
  switch (pressureLevel) {
    case 'normal':
      return 'normal'
    case 'elevated':
      return 'warning'
    case 'critical':
      return 'critical'
    case 'exhausted':
      return 'blocked'
  }
}
