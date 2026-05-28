import type { OperationalCapability } from './tool.js'

export interface SearchResult {
  capability: OperationalCapability
  score: number
  hitReasons: string[]
}

export interface SearchOptions {
  /** Maximum results to return (default 5) */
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
  // Split CamelCase BEFORE lowercasing: "listFiles" → "list Files"
  const withCamelSpaces = text.replace(/([a-z])([A-Z])/g, '$1 $2')
  // Lowercase AFTER CamelCase split so both cases are normalized
  const lower = withCamelSpaces.toLowerCase()
  // Split on common separators: _, -, ., whitespace
  return lower
    .replace(/[^a-z0-9_\-+.\s]/g, ' ')
    .split(/[_\-.|\s]+/)
    .filter(t => t.length > 0 && !STOP_WORDS.has(t))
}

/** Word-boundary match: term appears as a whole word or at a separator boundary */
function wordBoundaryMatch(term: string, text: string): boolean {
  const lower = text.toLowerCase()
  const idx = lower.indexOf(term.toLowerCase())
  if (idx === -1) return false
  const leftOk = idx === 0 || /[^a-z0-9]/.test(lower[idx - 1]!)
  const rightOk = idx + term.length === lower.length || /[^a-z0-9]/.test(lower[idx + term.length]!)
  return leftOk && rightOk
}

/**
 * Search capabilities by query string using deterministic integer scoring.
 *
 * Algorithm:
 * 1. Extract mandatory +terms and optional terms from query
 * 2. Exact name match → instant single result (score 100)
 * 3. mcp__ prefix match → all matching results (score 95), stable sorted
 * 4. For each capability, compute integer score:
 *    - Name slice (CamelCase/separator tokens): MCP exact +12/partial +6, other +10/+5
 *    - searchHints word-boundary match: +4 per term
 *    - Description word-boundary match: +2 per term
 *    - Full-name fallback: +3 per term (only if above dimensions contribute 0)
 *    - +term mandatory filter: if any mandatory term is absent, score = 0
 * 5. Dynamic elimination: filter results below threshold (scoringTerms * 18 * 0.8)
 * 6. Stable sort: score desc → priority desc → name asc, truncate to topK
 */
export function searchCapabilities(
  capabilities: OperationalCapability[],
  query: string,
  options: SearchOptions = {},
): SearchResult[] {
  const topK = options.topK ?? 5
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

  // Fast path: mcp__ prefix match (e.g., "mcp__github" matches all github MCP tools)
  // Only triggers for mcp__ queries to avoid short-prefix false positives
  if (queryLower.startsWith('mcp__') && queryLower.length > 5) {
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
  }

  const results: SearchResult[] = []

  for (const cap of capabilities) {
    if (!cap.isEnabled) continue

    // Check mandatory +terms with boundary/token-level matching
    let missingMandatory = false
    const capNameTokens = tokenize(cap.name)
    for (const mt of mandatoryTerms) {
      // Name: token-level match (term must match a name slice, not just substring)
      const nameMatch = capNameTokens.some(nt => nt === mt || nt.includes(mt) || mt.includes(nt))
      // searchHints: word-boundary match
      const hintMatch = cap.searchHints.some(h => wordBoundaryMatch(mt, h))
      // description: word-boundary match
      const descMatch = wordBoundaryMatch(mt, cap.description)
      if (!nameMatch && !hintMatch && !descMatch) {
        missingMandatory = true
        break
      }
    }
    if (missingMandatory) continue

    let score = 0
    const hitReasons: string[] = []
    const isMcp = cap.kind === 'mcp' || cap.source === 'plugin'

    // Name slice matching: tokenize capability name, match query terms against slices
    const nameTokens = tokenize(cap.name)
    let nameHits = 0
    let exactHits = 0
    let partialHits = 0
    for (const qt of scoringTerms) {
      let hasExact = false
      for (const nt of nameTokens) {
        if (nt === qt) { hasExact = true; break }
      }
      if (hasExact) {
        exactHits += 1
        nameHits += 1
      } else {
        for (const nt of nameTokens) {
          if (nt.includes(qt) || qt.includes(nt)) { partialHits += 1; nameHits += 1; break }
        }
      }
    }
    if (nameHits > 0) {
      const nameWeight = isMcp
        ? exactHits * 12 + partialHits * 6
        : exactHits * 10 + partialHits * 5
      score += nameWeight
      hitReasons.push(`name:${nameHits}`)
    }

    // Search hints matching: word-boundary, +4 per term hit
    let hintHits = 0
    for (const qt of scoringTerms) {
      for (const hint of cap.searchHints) {
        if (wordBoundaryMatch(qt, hint)) {
          hintHits += 1
        }
      }
    }
    if (hintHits > 0) {
      score += hintHits * 4
      hitReasons.push(`hints:${hintHits}`)
    }

    // Description weak match: word-boundary, +2 per term hit
    let descHits = 0
    for (const qt of scoringTerms) {
      if (wordBoundaryMatch(qt, cap.description)) {
        descHits += 1
      }
    }
    if (descHits > 0) {
      score += descHits * 2
      hitReasons.push(`desc:${descHits}`)
    }

    // Full-name fallback: if no other dimension contributed, check full name contains term
    if (score === 0) {
      let fullNameHits = 0
      const nameLower = cap.name.toLowerCase()
      for (const qt of scoringTerms) {
        if (nameLower.includes(qt)) {
          fullNameHits += 1
        }
      }
      if (fullNameHits > 0) {
        score += fullNameHits * 3
        hitReasons.push(`fullname:${fullNameHits}`)
      }
    }

    if (score > 0) {
      results.push({ capability: cap, score, hitReasons })
    }
  }

  // Dynamic elimination threshold: per-term max from strongest single dimension (MCP name exact 12) * 0.8
  const PER_TERM_MAX = 12
  const threshold = Math.ceil(scoringTerms.length * PER_TERM_MAX * 0.8)
  const qualified = results.filter(r => r.score >= threshold)

  // Stable sort: score desc → priority desc → name asc
  qualified.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (b.capability.priority !== a.capability.priority) return b.capability.priority - a.capability.priority
    return a.capability.name.localeCompare(b.capability.name)
  })

  return qualified.slice(0, topK)
}
