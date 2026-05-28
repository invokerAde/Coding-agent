// ── Shared automatic search-hints generation pipeline ──
// Used by native tools, MCP tools, and skill fallback hints.
// Rule: hints must NOT contain tokens that overlap with the capability's name.
// Hints describe what the user wants to DO, not what the tool is CALLED.

const HINT_STOP_WORDS = new Set([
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
  'call', 'using', 'used', 'via', 'please',
])

/**
 * Split a capability name into normalized tokens.
 * Handles snake_case, kebab-case, dot.separated, and CamelCase.
 */
export function splitNameTokens(name: string): Set<string> {
  const tokens = new Set<string>()
  // Insert spaces before CamelCase transitions, then lowercase
  const withSpaces = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  for (const part of withSpaces.split(/[_\-.|\s]+/)) {
    const trimmed = part.trim()
    if (trimmed.length > 1 && !HINT_STOP_WORDS.has(trimmed)) {
      tokens.add(trimmed)
    }
  }
  return tokens
}

/** Tokenize description text into individual words (filtering stop words) */
function tokenizeDesc(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_\-\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 1 && !HINT_STOP_WORDS.has(t))
}

/** Extract candidate 2-4 word phrases from description text */
function extractPhrases(text: string, nameTokens: Set<string>): string[] {
  const lower = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ')
  const words = lower.split(/\s+/).filter(w => w.length > 0 && !HINT_STOP_WORDS.has(w))

  const phrases: string[] = []
  for (let len = 4; len >= 2; len--) {
    for (let i = 0; i <= words.length - len; i++) {
      const phrase = words.slice(i, i + len).join(' ')
      if (phrase.length < 6) continue
      phrases.push(phrase)
    }
  }

  // Deduplicate, filter out phrases that are entirely name tokens, return up to 8
  const seen = new Set<string>()
  const result: string[] = []
  for (const p of phrases) {
    if (seen.has(p)) continue
    seen.add(p)
    if (isAllNameTokens(p, nameTokens)) continue
    result.push(p)
    if (result.length >= 8) break
  }
  return result
}

/** Check if a phrase is composed entirely of the capability's name tokens */
function isAllNameTokens(phrase: string, nameTokens: Set<string>): boolean {
  const words = phrase.split(/\s+/)
  if (words.length === 0) return true
  return words.every(w => nameTokens.has(w))
}

/** Check if a single-word hint overlaps with any name token */
function overlapsName(word: string, nameTokens: Set<string>): boolean {
  if (nameTokens.has(word)) return true
  // Also check if the word contains a name token or vice versa
  for (const nt of nameTokens) {
    if (word.includes(nt) || nt.includes(word)) return true
  }
  return false
}

/**
 * Generate automatic search hints from a tool's description.
 *
 * Strategy (description-first):
 * 1. Extract 2-4 word phrases from description, filter out name-token-only phrases
 * 2. Fall back to individual non-name words from description
 * 3. Allow returning empty if description is too weak
 */
export function generateAutoHints(
  name: string,
  description: string,
  extraText?: string,
): string[] {
  const nameTokens = splitNameTokens(name)
  const hints: string[] = []
  const seen = new Set<string>()

  // Phase 1: Extract phrases from description
  for (const phrase of extractPhrases(description, nameTokens)) {
    if (!seen.has(phrase)) {
      seen.add(phrase)
      hints.push(phrase)
    }
  }

  // Phase 2: If still few hints, add individual non-name words from description
  if (hints.length < 4) {
    for (const word of tokenizeDesc(description)) {
      if (overlapsName(word, nameTokens)) continue
      if (seen.has(word)) continue
      if (word.length < 3) continue
      seen.add(word)
      hints.push(word)
      if (hints.length >= 8) break
    }
  }

  // Phase 3: If still few hints and extraText provided, extract from it
  if (hints.length < 4 && extraText) {
    for (const phrase of extractPhrases(extraText, nameTokens)) {
      if (!seen.has(phrase)) {
        seen.add(phrase)
        hints.push(phrase)
      }
    }
    if (hints.length < 4) {
      for (const word of tokenizeDesc(extraText)) {
        if (overlapsName(word, nameTokens)) continue
        if (seen.has(word)) continue
        if (word.length < 3) continue
        seen.add(word)
        hints.push(word)
        if (hints.length >= 8) break
      }
    }
  }

  return hints.slice(0, 8)
}
