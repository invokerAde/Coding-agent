import type { OperationalCapability } from './tool.js'

export interface SearchResult {
  capability: OperationalCapability
  score: number
  hitReasons: string[]
}

export interface SearchOptions {
  /** Maximum results to return (default 10) */
  topK?: number
}

// Common stop words to exclude from query parsing
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been',
  'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will',
  'would', 'could', 'should', 'may', 'might', 'can', 'shall',
  'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from',
  'as', 'into', 'through', 'during', 'before', 'after',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she',
  'it', 'its', 'they', 'them', 'their', 'this', 'that', 'these',
  'those', 'and', 'but', 'or', 'nor', 'not', 'so', 'if', 'then',
  'than', 'too', 'very', 'just', 'about', 'also',
])

function tokenize(text: string): string[] {
  // Lowercase first, then split on CamelCase boundaries, separators, and whitespace
  const lower = text.toLowerCase()
  // Insert spaces before CamelCase transitions: "listFiles" → "list files"
  const withCamelSpaces = lower.replace(/([a-z])([A-Z])/g, '$1 $2')
  // Split on common separators: _, -, ., whitespace
  return withCamelSpaces
    .replace(/[^a-z0-9_\-+.\s]/g, ' ')
    .split(/[_\-.|\s]+/)
    .filter(t => t.length > 0 && !STOP_WORDS.has(t))
}

/**
 * Search capabilities by query string.
 *
 * Algorithm:
 * 1. Extract mandatory +terms and optional terms from query
 * 2. Exact name match → instant top result (score 100)
 * 3. For each capability, compute weighted score:
 *    - Name token overlap (weight: 10 per token)
 *    - searchHints overlap (weight: 5 per token)
 *    - Description weak match (weight: 1 per token)
 *    - +term penalty: if mandatory terms missing, score = 0
 * 4. Sort by score descending, truncate to topK
 */
export function searchCapabilities(
  capabilities: OperationalCapability[],
  query: string,
  options: SearchOptions = {},
): SearchResult[] {
  const topK = options.topK ?? 10
  const rawQuery = query.trim()
  if (!rawQuery) return []

  // Parse +terms (mandatory) and regular terms
  const allTokens = tokenize(rawQuery)
  const mandatoryTerms: string[] = []
  const optionalTerms: string[] = []

  for (const token of allTokens) {
    if (token.startsWith('+') && token.length > 1) {
      mandatoryTerms.push(token.slice(1))
    } else {
      optionalTerms.push(token)
    }
  }

  const scoringTerms = optionalTerms.length > 0 ? optionalTerms : mandatoryTerms
  if (mandatoryTerms.length === 0 && optionalTerms.length === 0) return []

  // Fast path: exact name match
  const queryLower = rawQuery.toLowerCase()
  for (const cap of capabilities) {
    if (!cap.isEnabled) continue
    if (
      cap.name.toLowerCase() === queryLower ||
      cap.id.toLowerCase() === queryLower
    ) {
      return [{
        capability: cap,
        score: 100,
        hitReasons: ['exact name match'],
      }]
    }
  }

  // Fast path: exact prefix match (e.g., "mcp__github" matches mcp tools)
  const prefixMatches: SearchResult[] = []
  for (const cap of capabilities) {
    if (!cap.isEnabled) continue
    if (cap.name.toLowerCase().startsWith(queryLower)) {
      prefixMatches.push({
        capability: cap,
        score: 95,
        hitReasons: ['name prefix match'],
      })
    }
  }
  if (prefixMatches.length > 0) {
    return prefixMatches.sort((a, b) => a.capability.name.localeCompare(b.capability.name))
  }

  const results: SearchResult[] = []

  for (const cap of capabilities) {
    if (!cap.isEnabled) continue

    // Check mandatory +terms
    let missingMandatory = false
    for (const mt of mandatoryTerms) {
      const found =
        cap.name.toLowerCase().includes(mt) ||
        cap.searchHints.some(h => h.toLowerCase().includes(mt)) ||
        cap.description.toLowerCase().includes(mt)
      if (!found) {
        missingMandatory = true
        break
      }
    }
    if (missingMandatory) continue

    // Kind-based weighting: MCP and plugin deferred capabilities get score boost
    let kindMultiplier = 1.0
    if (cap.kind === 'mcp') kindMultiplier = 1.2
    else if (cap.kind === 'skill') kindMultiplier = 1.1

    let score = 0
    const hitReasons: string[] = []

    // Name token matching (weight: 10)
    const nameTokens = tokenize(cap.name)
    let nameHits = 0
    for (const qt of scoringTerms) {
      for (const nt of nameTokens) {
        if (nt.includes(qt) || qt.includes(nt)) {
          nameHits += 1
        }
      }
    }
    if (nameHits > 0) {
      score += nameHits * 10
      hitReasons.push(`name:${nameHits}`)
    }

    // Search hints matching (weight: 5)
    let hintHits = 0
    for (const qt of scoringTerms) {
      for (const hint of cap.searchHints) {
        const hintTokens = tokenize(hint)
        for (const ht of hintTokens) {
          if (ht.includes(qt) || qt.includes(ht)) {
            hintHits += 1
          }
        }
      }
    }
    if (hintHits > 0) {
      score += hintHits * 5
      hitReasons.push(`hints:${hintHits}`)
    }

    // Description weak match (weight: 1)
    let descHits = 0
    const descTokens = tokenize(cap.description)
    for (const qt of scoringTerms) {
      for (const dt of descTokens) {
        if (dt.includes(qt) || qt.includes(dt)) {
          descHits += 1
        }
      }
    }
    if (descHits > 0) {
      score += descHits * 1
      hitReasons.push(`desc:${descHits}`)
    }

    score = Math.round(score * kindMultiplier)

    if (score > 0) {
      results.push({ capability: cap, score, hitReasons })
    }
  }

  // Sort by score descending
  results.sort((a, b) => b.score - a.score)

  return results.slice(0, topK)
}
