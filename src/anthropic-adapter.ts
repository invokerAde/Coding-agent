import type { ToolRegistry } from './tool.js'
import type {
  ChatMessage,
  ModelAdapter,
  ProviderThinkingBlock,
  ProviderUsage,
  StepDiagnostics,
  ToolCall,
} from './types.js'
import type { RuntimeConfig } from './config.js'
import { resolveMaxOutputTokens } from './utils/context.js'

const DEFAULT_MAX_RETRIES = 4
const BASE_RETRY_DELAY_MS = 500
const MAX_RETRY_DELAY_MS = 8_000

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }
  | { type: string; [key: string]: unknown }

type AnthropicMessage = {
  role: 'user' | 'assistant'
  content: AnthropicContentBlock[]
}

type SystemBlock = {
  type: 'text'
  text: string
  cache_control?: { type: 'ephemeral' }
}

type AnthropicUsage = {
  input_tokens?: number
  output_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, Math.max(0, ms))
  })
}

function getRetryLimit(): number {
  const value = Number(process.env.MINI_CODE_MAX_RETRIES)
  if (!Number.isFinite(value) || value < 0) {
    return DEFAULT_MAX_RETRIES
  }
  return Math.floor(value)
}

function shouldRetryStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600)
}

function parseRetryAfterMs(retryAfter: string | null): number | null {
  if (!retryAfter) return null
  const asSeconds = Number(retryAfter)
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.floor(asSeconds * 1000)
  }

  const at = Date.parse(retryAfter)
  if (!Number.isFinite(at)) {
    return null
  }
  return Math.max(0, at - Date.now())
}

function getRetryDelayMs(attempt: number, retryAfterMs: number | null): number {
  if (retryAfterMs !== null) {
    return retryAfterMs
  }
  const base = Math.min(
    BASE_RETRY_DELAY_MS * Math.pow(2, Math.max(0, attempt - 1)),
    MAX_RETRY_DELAY_MS,
  )
  const jitter = Math.random() * 0.25 * base
  return Math.floor(base + jitter)
}

async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text.trim()) {
    return {}
  }
  try {
    return JSON.parse(text)
  } catch {
    return { error: { message: text.trim() } }
  }
}

function extractErrorMessage(data: unknown, status: number): string {
  if (typeof data === 'string' && data.trim()) {
    return data.trim()
  }

  if (
    typeof data === 'object' &&
    data !== null &&
    'error' in data &&
    typeof data.error === 'object' &&
    data.error !== null &&
    'message' in data.error &&
    typeof data.error.message === 'string' &&
    data.error.message.trim()
  ) {
    return data.error.message.trim()
  }

  if (
    typeof data === 'object' &&
    data !== null &&
    'error' in data &&
    typeof data.error === 'string' &&
    data.error.trim()
  ) {
    return data.error.trim()
  }

  if (
    typeof data === 'object' &&
    data !== null &&
    'message' in data &&
    typeof data.message === 'string' &&
    data.message.trim()
  ) {
    return data.message.trim()
  }

  return `Model request failed: ${status}`
}

function isTextBlock(block: AnthropicContentBlock): block is Extract<AnthropicContentBlock, {
  type: 'text'
}> {
  return block.type === 'text' && typeof block.text === 'string'
}

function isToolUseBlock(block: AnthropicContentBlock): block is Extract<AnthropicContentBlock, {
  type: 'tool_use'
}> {
  return (
    block.type === 'tool_use' &&
    typeof block.id === 'string' &&
    typeof block.name === 'string'
  )
}

function isThinkingBlock(block: AnthropicContentBlock): block is ProviderThinkingBlock {
  return block.type === 'thinking' || block.type === 'redacted_thinking'
}

function parseAssistantText(content: string): {
  content: string
  kind?: 'final' | 'progress'
} {
  const trimmed = content.trim()
  if (!trimmed) {
    return { content: '' }
  }

  const markers: Array<{
    prefix: string
    kind: 'final' | 'progress'
  }> = [
    { prefix: '<final>', kind: 'final' },
    { prefix: '[FINAL]', kind: 'final' },
    { prefix: '<progress>', kind: 'progress' },
    { prefix: '[PROGRESS]', kind: 'progress' },
  ]

  for (const marker of markers) {
    if (trimmed.startsWith(marker.prefix)) {
      const rawContent = trimmed.slice(marker.prefix.length).trim()
      const closingTag =
        marker.kind === 'progress'
          ? /<\/progress>/gi
          : /<\/final>/gi
      return {
        content: rawContent.replace(closingTag, '').trim(),
        kind: marker.kind,
      }
    }
  }

  return { content: trimmed }
}

function toTextBlock(text: string): AnthropicContentBlock {
  return { type: 'text', text }
}

function normalizeAnthropicUsage(usage: AnthropicUsage | undefined): ProviderUsage | undefined {
  if (!usage) return undefined
  const inputTokens =
    (usage.input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0)
  const outputTokens = usage.output_tokens ?? 0
  const totalTokens = inputTokens + outputTokens
  if (totalTokens <= 0) return undefined
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    source: 'anthropic',
    cacheReadInputTokens: usage.cache_read_input_tokens,
    cacheCreationInputTokens: usage.cache_creation_input_tokens,
  }
}

function toAssistantText(message: Extract<ChatMessage, {
  role: 'assistant' | 'assistant_progress'
}>): string {
  if (message.role === 'assistant_progress') {
    return `<progress>\n${message.content}\n</progress>`
  }

  return message.content
}

function pushAnthropicMessage(
  messages: AnthropicMessage[],
  role: 'user' | 'assistant',
  block: AnthropicContentBlock,
): void {
  const last = messages.at(-1)
  if (last?.role === role) {
    last.content.push(block)
    return
  }

  messages.push({ role, content: [block] })
}

/**
 * Stable JSON serialization: recursively sorts object keys so that
 * semantically identical objects produce identical JSON strings.
 * This prevents cache misses caused by key ordering differences
 * in tool schemas and tool_use.input.
 */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableJson).join(',') + ']'
  }
  const keys = Object.keys(value as Record<string, unknown>).sort()
  const pairs = keys.map(k => {
    return JSON.stringify(k) + ':' + stableJson((value as Record<string, unknown>)[k])
  })
  return '{' + pairs.join(',') + '}'
}

export function toAnthropicMessages(messages: ChatMessage[]): {
  system: SystemBlock[]
  messages: AnthropicMessage[]
} {
  // ── Extract structured system info ──
  let l1 = ''
  let l2 = ''
  for (const m of messages) {
    if (m.role === 'system') {
      try {
        const parsed = JSON.parse(m.content) as { l1?: string; l2?: string }
        if (parsed.l1) l1 = parsed.l1
        if (parsed.l2) l2 = parsed.l2
      } catch {
        // Plain text system — treat entire content as L1 (backwards compat)
        l1 = m.content
      }
      break
    }
  }

  // ── Build system block array ──
  const system: SystemBlock[] = []
  if (l1) {
    system.push({
      type: 'text' as const,
      text: l1,
      cache_control: { type: 'ephemeral' }, // BP2: L1 Static Ledger
    })
  }
  if (l2) {
    system.push({
      type: 'text' as const,
      text: l2,
      // L2: no explicit cache_control — it changes more often
    })
  }

  // ── Convert messages ──
  const converted: AnthropicMessage[] = []

  for (const message of messages) {
    if (message.role === 'system') continue // handled above

    if (message.role === 'user') {
      const block: AnthropicContentBlock = { type: 'text', text: message.content }
      // BP3: L3 Ephemeral Knowledge meta block gets cache_control
      if (message.isMeta && message.metaKind === 'ephemeral_knowledge') {
        pushAnthropicMessage(converted, 'user', {
          ...block,
          cache_control: { type: 'ephemeral' as const },
        })
        continue
      }
      pushAnthropicMessage(converted, 'user', block)
      continue
    }

    if (message.role === 'assistant_thinking') {
      for (const block of message.blocks) {
        pushAnthropicMessage(converted, 'assistant', block)
      }
      continue
    }

    if (message.role === 'assistant' || message.role === 'assistant_progress') {
      pushAnthropicMessage(
        converted,
        'assistant',
        toTextBlock(toAssistantText(message)),
      )
      continue
    }

    if (message.role === 'assistant_tool_call') {
      pushAnthropicMessage(converted, 'assistant', {
        type: 'tool_use',
        id: message.toolUseId,
        name: message.toolName,
        input: JSON.parse(stableJson(message.input)),
      })
      continue
    }

    if (message.role === 'context_summary') {
      pushAnthropicMessage(converted, 'user', toTextBlock(
        `[Context Summary from earlier conversation]\n${message.content}`,
      ))
      continue
    }

    if (message.role === 'state_reinjection') {
      pushAnthropicMessage(converted, 'user', toTextBlock(
        `[State Reinjection]\n${message.content}`,
      ))
      continue
    }

    if (message.role === 'dehydrated_placeholder' || message.role === 'media_placeholder') {
      pushAnthropicMessage(converted, 'user', toTextBlock(
        `[${message.originalType} placeholder: ${message.placeholderFor}]\n${message.content}`,
      ))
      continue
    }

    if (message.role === 'tool_result') {
      pushAnthropicMessage(converted, 'user', {
        type: 'tool_result',
        tool_use_id: message.toolUseId,
        content: message.content,
        is_error: message.isError,
      })
      continue
    }
  }

  return { system, messages: converted }
}

export class AnthropicModelAdapter implements ModelAdapter {
  constructor(
    private readonly tools: ToolRegistry,
    private readonly getRuntimeConfig: () => Promise<RuntimeConfig>,
  ) {}

  async next(messages: ChatMessage[], signal?: AbortSignal) {
    const runtime = await this.getRuntimeConfig()
    const payload = toAnthropicMessages(messages)

    const url = `${runtime.baseUrl.replace(/\/$/, '')}/v1/messages`
    const maxOutputTokens = resolveMaxOutputTokens(
      runtime.model,
      runtime.maxOutputTokens,
    )

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    }

    if (runtime.authToken) {
      headers.Authorization = `Bearer ${runtime.authToken}`
    } else if (runtime.apiKey) {
      headers['x-api-key'] = runtime.apiKey
    }

    const compiled = this.tools.compileVisibleTools({
      activatedCapabilities: new Set(this.tools.getActivatedCapabilityIds()),
    })

    // Build ordered tool list: [resident] → [shadow] → [activated]
    // Activated tools override their shadow entries (the API requires unique names).
    // Cache breakpoint stays on the last shadow tool.

    const activatedNames = new Set(compiled.activatedTools.map(t => t.name))
    const toolDefs: Record<string, unknown>[] = []

    for (const rt of compiled.residentTools) {
      toolDefs.push(JSON.parse(stableJson({
        name: rt.name,
        description: rt.description,
        input_schema: rt.input_schema,
      })))
    }

    let shadowCount = 0
    for (const st of compiled.shadowTools) {
      if (activatedNames.has(st.name)) continue // full schema in activatedTools takes precedence
      shadowCount++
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
    if (shadowCount > 0) {
      const lastShadowIdx = compiled.residentTools.length + shadowCount - 1
      if (toolDefs[lastShadowIdx]) {
        (toolDefs[lastShadowIdx] as Record<string, unknown>).cache_control = { type: 'ephemeral' }
      }
    } else if (toolDefs.length > 0) {
      const lastResidentIdx = compiled.residentTools.length - 1
      if (toolDefs[lastResidentIdx]) {
        (toolDefs[lastResidentIdx] as Record<string, unknown>).cache_control = { type: 'ephemeral' }
      }
    }

    const requestBody = {
      model: runtime.model,
      system: payload.system,
      messages: payload.messages,
      tools: toolDefs,
      max_tokens: maxOutputTokens,
      cache_control: { type: 'ephemeral' as const },
    }

    const maxRetries = getRetryLimit()
    let response: Response | null = null
    let lastError: Error | null = null
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
          signal,
        })
        lastError = null
        if (response.ok) {
          break
        }
        if (!shouldRetryStatus(response.status) || attempt >= maxRetries) {
          break
        }
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
        await sleep(getRetryDelayMs(attempt + 1, retryAfterMs))
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
        if (attempt >= maxRetries) break
        // Abort errors don't retry — propagate immediately
        if (signal?.aborted) throw lastError
        await sleep(getRetryDelayMs(attempt + 1, null))
      }
    }

    if (!response) {
      if (lastError) throw lastError
      throw new Error('Model request failed before receiving a response')
    }

    const data = (await readJsonBody(response)) as {
      stop_reason?: string
      content?: AnthropicContentBlock[]
      usage?: AnthropicUsage
      error?: { message?: string }
    }

    if (!response.ok) {
      throw new Error(extractErrorMessage(data, response.status))
    }

    const toolCalls: ToolCall[] = []
    const textParts: string[] = []
    const thinkingBlocks: ProviderThinkingBlock[] = []
    const blockTypes: string[] = []
    const ignoredBlockTypes = new Set<string>()

    for (const block of data.content ?? []) {
      blockTypes.push(block.type)

      if (isTextBlock(block)) {
        textParts.push(block.text)
        continue
      }

      if (isToolUseBlock(block)) {
        toolCalls.push({
          id: block.id,
          toolName: block.name,
          input: block.input,
        })
        continue
      }

      if (isThinkingBlock(block)) {
        thinkingBlocks.push(block)
        continue
      }

      ignoredBlockTypes.add(block.type)
    }

    const parsedText = parseAssistantText(textParts.join('\n').trim())
    const diagnostics: StepDiagnostics = {
      stopReason: data.stop_reason,
      blockTypes,
      ignoredBlockTypes: [...ignoredBlockTypes],
    }
    const usage = normalizeAnthropicUsage(data.usage)

    if (toolCalls.length > 0) {
      return {
        type: 'tool_calls' as const,
        calls: toolCalls,
        content: parsedText.content || undefined,
        contentKind:
          parsedText.kind === 'progress'
            ? ('progress' as const)
            : undefined,
        thinkingBlocks,
        diagnostics,
        usage,
      }
    }

    return {
      type: 'assistant' as const,
      content: parsedText.content,
      kind: parsedText.kind,
      thinkingBlocks,
      diagnostics,
      usage,
    }
  }
}
