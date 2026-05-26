// ── 400k-targeted Context Budget ──

export const CONTEXT_BUDGET = {
  /** Tokens reserved for model output (thinking + tool results + final answer) */
  RESERVED_TOKENS: 40_000,
  /** Safety buffer before triggering auto-compact */
  BUFFER_TOKENS: 26_000,
  /** Default context window for unknown models */
  DEFAULT_CONTEXT_WINDOW: 400_000,
} as const

/** effectiveWindow = contextWindow - RESERVED_TOKENS */
/** autoCompactTrigger = currentTokens > effectiveWindow - BUFFER_TOKENS */

// ── Pressure Level Thresholds (fraction of effectiveWindow) ──

export const PRESSURE_THRESHOLDS = {
  /** Below this: normal */
  ELEVATED: 0.70,
  /** Below this but above ELEVATED: elevated */
  CRITICAL: 0.85,
  /** At or above this: exhausted (blocks new turns) */
  EXHAUSTED: 0.95,
} as const

// ── Circuit Breaker ──

export const CIRCUIT_BREAKER = {
  MAX_FAILURES: 3,
} as const

// ── PTL Recovery ──

export const PTL_RECOVERY = {
  MAX_RETRIES: 3,
  ONION_PEELING_RATIO: 0.20,
} as const

// ── Dehydration ──

export const DEHYDRATION = {
  /** Number of full user/assistant round-trips whose tool results are preserved in full */
  KEEP_RECENT_FULL_ROUNDS: 4,
  /** Maximum characters for a tool result preview after clearing */
  CLEARED_PREVIEW_CHARS: 200,
} as const

// ── Retention (for microcompact and compaction tail) ──

export const RETENTION = {
  KEEP_RECENT_TOOL_RESULTS: 3,
  MIN_KEEP_MESSAGES: 6,
  MIN_KEEP_TOKENS: 10_000,
  MAX_KEEP_TOKENS: 40_000,
} as const

// ── Summary ──

export const SUMMARY = {
  MAX_OUTPUT_TOKENS: 4_096,
} as const
