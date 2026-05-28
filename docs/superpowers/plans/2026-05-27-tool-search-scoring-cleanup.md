# Tools/Skills Final Cleanup Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Align search scoring to the deterministic integer matrix and clean up the old `loadSkill()` public export path.

**Architecture:** Replace the float `kindMultiplier` approach with fixed integer weights per dimension. Name slice matching uses +12/+6 for MCP/plugin, +10/+5 for others. searchHints uses word-boundary +4. Description uses word-boundary +2. Full-name fallback +3. Stable sort by score→priority→name. Remove `loadSkill()` as a public export (no external callers remain).

**Tech Stack:** TypeScript, node:test

---

## Current State vs. Gap Analysis

| Gap | Current Behavior | Target |
|-----|-----------------|--------|
| Name scoring | `kindMultiplier` float (1.0/1.1/1.2) × 10 per substring hit | Integer: MCP exact slice +12/partial +6, non-MCP +10/+5 |
| Hint scoring | 5 per substring hit | 4 per word-boundary hit |
| Desc scoring | 1 per substring hit | 2 per word-boundary weak hit |
| Full-name fallback | None | +3 if other dims contribute 0 |
| Stable sort | Score only | Score → priority desc → name asc |
| `loadSkill()` export | `src/skills.ts:333` exported, 0 callers | Remove export, make internal |

---

### Task 1: Rewrite searchCapabilities with deterministic integer scoring matrix

**Files:**
- Modify: `src/tool-search.ts` (full rewrite of scoring logic)

**Context:** Replace the float `kindMultiplier` and substring-based hint/description matching with the precise integer matrix. The tokenize function stays — it already handles CamelCase, underscore, dash, dot splitting.

- [ ] **Step 1: Replace the scoring loop in searchCapabilities**

In `src/tool-search.ts`, add a word-boundary match helper before `searchCapabilities`:

```typescript
/** Word-boundary match: term appears as a whole word or at a separator boundary */
function wordBoundaryMatch(term: string, text: string): boolean {
  const lower = text.toLowerCase()
  const idx = lower.indexOf(term.toLowerCase())
  if (idx === -1) return false
  // Check left boundary: start of string or preceded by non-alphanumeric
  const leftOk = idx === 0 || /[^a-z0-9]/.test(lower[idx - 1]!)
  // Check right boundary: end of string or followed by non-alphanumeric
  const rightOk = idx + term.length === lower.length || /[^a-z0-9]/.test(lower[idx + term.length]!)
  return leftOk && rightOk
}
```

Then replace the entire scoring loop body (lines 128-187, from `let kindMultiplier` through `score = Math.round(score * kindMultiplier)`) with:

```typescript
    let score = 0
    const hitReasons: string[] = []
    const isMcp = cap.kind === 'mcp' || cap.source === 'plugin'

    // Name slice matching: tokenize capability name, match query terms against slices
    const nameTokens = tokenize(cap.name)
    let nameHits = 0
    for (const qt of scoringTerms) {
      for (const nt of nameTokens) {
        if (nt === qt) {
          // Exact slice match
          nameHits += 1
        } else if (nt.includes(qt) || qt.includes(nt)) {
          // Partial contain (only count if no exact slice match for this qt)
          nameHits += 1
        }
      }
    }
    if (nameHits > 0) {
      // Determine weight: MCP/plugin uses 12/6, others use 10/5
      // Count exact vs partial separately
      let exactHits = 0
      let partialHits = 0
      for (const qt of scoringTerms) {
        let hasExact = false
        for (const nt of nameTokens) {
          if (nt === qt) { hasExact = true; break }
        }
        if (hasExact) {
          exactHits += 1
        } else {
          // Check partial
          for (const nt of nameTokens) {
            if (nt.includes(qt) || qt.includes(nt)) { partialHits += 1; break }
          }
        }
      }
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

    // Full-name fallback: if no other dimension contributed, check if full name contains term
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
```

- [ ] **Step 2: Replace the sort with stable multi-key sort**

Replace line 191:
```typescript
  results.sort((a, b) => b.score - a.score)
```

With:
```typescript
  // Stable sort: score desc → priority desc → name asc
  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (b.capability.priority !== a.capability.priority) return b.capability.priority - a.capability.priority
    return a.capability.name.localeCompare(b.capability.name)
  })
```

- [ ] **Step 3: Update JSDoc comment**

Replace the JSDoc (lines 39-51) with:
```typescript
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
 * 5. Stable sort: score desc → priority desc → name asc, truncate to topK
 */
```

- [ ] **Step 4: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 5: Run existing search tests**

Run: `node --import tsx --test test/tool-search.test.ts`
Expected: Tests may fail due to score changes — this is expected. Note which fail for Task 3 (test update).

- [ ] **Step 6: Commit**

```bash
git add src/tool-search.ts
git commit -m "fix: rewrite search scoring with deterministic integer matrix (12/6 MCP, 10/5 native, 4 hints, 2 desc, 3 fallback)"
```

---

### Task 2: Remove loadSkill() public export

**Files:**
- Modify: `src/skills.ts` (remove `export` from `loadSkill`)

**Context:** `loadSkill()` at line 333 is exported but has ZERO external callers. The grep across all `*.ts` files shows only the definition itself. Remove the `export` keyword, add a comment marking it as internal.

- [ ] **Step 1: Unexport loadSkill**

In `src/skills.ts`, line 333, change:
```typescript
export async function loadSkill(
```
To:
```typescript
/** Internal helper for skill discovery. Do NOT register as a model tool. */
async function loadSkill(
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 3: Run full test suite**

Run: `node test/run-tests.mjs`
Expected: All tests pass — no external code depends on `loadSkill`

- [ ] **Step 4: Commit**

```bash
git add src/skills.ts
git commit -m "refactor: unexport loadSkill, mark as internal discovery helper only"
```

---

### Task 3: Update search tests for new scoring matrix

**Files:**
- Rewrite: `test/tool-search.test.ts`

**Context:** The old tests used weights 10/5/1 with substring matching. Update to match the new integer matrix with word-boundary matching.

- [ ] **Step 1: Rewrite test file**

```typescript
import { describe, it } from 'node:test'
import assert from 'node:assert'
import { searchCapabilities } from '../src/tool-search.js'
import type { OperationalCapability } from '../src/tool.js'

function makeCap(overrides: Partial<OperationalCapability> = {}): OperationalCapability {
  return {
    id: 'test-tool',
    name: 'test_tool',
    source: 'builtin',
    kind: 'native',
    searchHints: [],
    deferPolicy: 'deferred',
    isEnabled: true,
    priority: 50,
    inputSchema: { type: 'object', properties: {} },
    description: 'A test tool for searching',
    ...overrides,
  }
}

describe('searchCapabilities', () => {
  it('returns empty for empty query', () => {
    const caps = [makeCap()]
    assert.equal(searchCapabilities(caps, '').length, 0)
  })

  // ── Exact / prefix fast paths ──

  it('exact name match returns score 100', () => {
    const caps = [makeCap({ name: 'git_commit', id: 'git_commit' })]
    const r = searchCapabilities(caps, 'git_commit')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.score, 100)
    assert.ok(r[0]!.hitReasons.includes('exact name match'))
  })

  it('exact name match is case-insensitive', () => {
    const caps = [makeCap({ name: 'GitCommit', id: 'GitCommit' })]
    const r = searchCapabilities(caps, 'gitcommit')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.score, 100)
  })

  it('mcp__ prefix returns all matching results sorted by name', () => {
    const caps = [
      makeCap({ name: 'mcp__github__create_pr', id: 'mcp__github__create_pr', priority: 50 }),
      makeCap({ name: 'mcp__github__list_issues', id: 'mcp__github__list_issues', priority: 50 }),
    ]
    const r = searchCapabilities(caps, 'mcp__github')
    assert.equal(r.length, 2)
    assert.equal(r[0]!.score, 95)
    assert.equal(r[1]!.score, 95)
    // Stable sort by name
    assert.equal(r[0]!.capability.name, 'mcp__github__create_pr')
  })

  // ── Mandatory +term filtering ──

  it('+term excludes non-matching capabilities', () => {
    const caps = [
      makeCap({ name: 'git_tool', id: 'git_tool', searchHints: ['git', 'commit'] }),
      makeCap({ name: 'npm_tool', id: 'npm_tool', searchHints: ['npm', 'install'] }),
    ]
    const r = searchCapabilities(caps, '+git tool')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.capability.name, 'git_tool')
  })

  it('multiple +terms all must match', () => {
    const caps = [
      makeCap({ name: 'git_tool', id: 'g1', searchHints: ['git', 'commit'] }),
      makeCap({ name: 'npm_tool', id: 'n1', searchHints: ['npm', 'install'] }),
    ]
    const r = searchCapabilities(caps, '+git +commit')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.capability.name, 'git_tool')
  })

  it('mandatory term absent even if optional terms match', () => {
    const caps = [makeCap({
      name: 'npm_tool', id: 'n1',
      searchHints: ['npm', 'install'],
      description: 'Handles npm package operations',
    })]
    // 'npm' matches description but 'git' is mandatory and missing
    const r = searchCapabilities(caps, '+git npm')
    assert.equal(r.length, 0)
  })

  // ── Name slice scoring (native: exact +10, partial +5) ──

  it('native name exact slice match +10 per term', () => {
    const caps = [makeCap({
      name: 'git_commit_push', id: 'git_commit_push',
      searchHints: [], description: '',
    })]
    const r = searchCapabilities(caps, 'git commit')
    assert.equal(r.length, 1)
    // 'git' exact match 'git' = +10, 'commit' exact match 'commit' = +10 → 20
    assert.equal(r[0]!.score, 20)
  })

  it('CamelCase name tokens split correctly for matching', () => {
    const caps = [makeCap({
      name: 'listFiles', id: 'listFiles',
      kind: 'native', searchHints: [], description: '',
    })]
    const r = searchCapabilities(caps, 'list files')
    assert.equal(r.length, 1)
    // 'list' exact match 'list' (+10), 'files' exact match 'files' (+10) → 20
    assert.equal(r[0]!.score, 20)
  })

  // ── MCP name slice scoring (exact +12, partial +6) ──

  it('MCP name exact slice match +12 per term', () => {
    const caps = [makeCap({
      name: 'mcp__github__create_issue', id: 'mcp__github__create_issue',
      kind: 'mcp', searchHints: [], description: '',
    })]
    const r = searchCapabilities(caps, 'create issue')
    assert.equal(r.length, 1)
    // 'create' exact +12, 'issue' exact +12 → score 24
    assert.equal(r[0]!.score, 24)
  })

  // ── searchHints word-boundary +4 ──

  it('searchHints word-boundary match +4 per term', () => {
    const caps = [makeCap({
      name: 'helper', id: 'helper',
      searchHints: ['git', 'version control', 'repository'],
      description: '',
    })]
    const r = searchCapabilities(caps, 'version control')
    assert.equal(r.length, 1)
    // 'version' word-boundary in 'version control' (+4), 'control' word-boundary in 'version control' (+4) → 8
    assert.equal(r[0]!.score, 8)
  })

  it('hint word-boundary prevents substring false match', () => {
    const caps = [makeCap({
      name: 'helper', id: 'helper',
      searchHints: ['reading files'],
      description: '',
    })]
    // 'read' should NOT match 'reading' on word boundary (different word)
    const r = searchCapabilities(caps, 'read')
    // 'read' is substring of 'reading' but NOT a word-boundary match
    // Score comes from name (if 'read' in 'helper' → no), hints (no wb match), desc (no wb match), fullname fallback (no)
    assert.equal(r.length, 0)
  })

  // ── Description word-boundary +2 ──

  it('description word-boundary match +2 per term', () => {
    const caps = [makeCap({
      name: 'tool_x', id: 'tool_x',
      searchHints: [],
      description: 'Handles git repository operations',
    })]
    const r = searchCapabilities(caps, 'git repository')
    assert.equal(r.length, 1)
    // 'git' word-boundary in desc (+2), 'repository' word-boundary in desc (+2) → 4
    assert.equal(r[0]!.score, 4)
  })

  it('description substring without word boundary does not match', () => {
    const caps = [makeCap({
      name: 'tool_x', id: 'tool_x',
      searchHints: [],
      description: 'Handles threading operations',
    })]
    // 'read' is substring of 'threading' but NOT at a word boundary
    const r = searchCapabilities(caps, 'read')
    assert.equal(r.length, 0)
  })

  // ── Full-name fallback +3 ──

  it('full-name fallback +3 when other dimensions contribute 0', () => {
    const caps = [makeCap({
      name: 'obscure_tool_name', id: 'obscure_tool_name',
      searchHints: [], description: 'No useful keywords here',
    })]
    const r = searchCapabilities(caps, 'obscure')
    assert.equal(r.length, 1)
    // 'obscure' not a separate name slice (underscore-joined), not in hints/desc
    // But found in full name string → +3
    assert.equal(r[0]!.score, 3)
  })

  // ── Stable sort ──

  it('stable sort: score desc, then priority desc, then name asc', () => {
    const caps = [
      makeCap({ name: 'b_tool', id: 'b', priority: 60, searchHints: ['common'] }),
      makeCap({ name: 'a_tool', id: 'a', priority: 60, searchHints: ['common'] }),
      makeCap({ name: 'c_tool', id: 'c', priority: 80, searchHints: ['common'] }),
    ]
    const r = searchCapabilities(caps, 'common')
    assert.equal(r.length, 3)
    // All same score → sort by priority desc
    assert.equal(r[0]!.capability.name, 'c_tool') // priority 80
    // a_tool and b_tool both priority 60 → sort by name asc
    assert.equal(r[1]!.capability.name, 'a_tool')
    assert.equal(r[2]!.capability.name, 'b_tool')
  })

  // ── Edge cases ──

  it('Top-K limits results', () => {
    const caps = Array.from({ length: 20 }, (_, i) =>
      makeCap({ name: `tool_${i}`, id: `tool_${i}`, searchHints: ['common'] }),
    )
    assert.ok(searchCapabilities(caps, 'common', { topK: 5 }).length <= 5)
  })

  it('disabled capabilities are excluded', () => {
    const caps = [
      makeCap({ name: 'enabled_tool', id: 'enabled', isEnabled: true, searchHints: ['git'] }),
      makeCap({ name: 'disabled_tool', id: 'disabled', isEnabled: false, searchHints: ['git'] }),
    ]
    const r = searchCapabilities(caps, 'git')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.capability.name, 'enabled_tool')
  })

  it('special regex characters in query do not throw', () => {
    const caps = [makeCap({ name: 'tool(1)', id: 'tool(1)' })]
    // Should not throw regex error — search uses includes(), not regex
    assert.doesNotThrow(() => searchCapabilities(caps, 'tool(1)'))
  })
})
```

- [ ] **Step 2: Run search tests**

Run: `node --import tsx --test test/tool-search.test.ts`
Expected: All 20 tests pass

- [ ] **Step 3: Run full test suite**

Run: `node test/run-tests.mjs`
Expected: All tests pass, 0 failures

- [ ] **Step 4: Commit**

```bash
git add test/tool-search.test.ts
git commit -m "test: rewrite search tests for deterministic integer scoring matrix (20 tests)"
```

---

### Task 4: Regression verification

**Files:**
- None (verification only)

- [ ] **Step 1: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test test/tool-search.test.ts test/tool-registry.test.ts test/adapter-activation.test.ts test/skill-capability.test.ts test/anthropic-cache-alignment.test.ts`
Expected: All pass

- [ ] **Step 3: Run full test suite**

Run: `node test/run-tests.mjs`
Expected: All tests pass. Note any pre-existing failures unrelated to this work.

- [ ] **Step 4: Verify load_skill is fully removed**

Run: `grep -r "load_skill" src/ test/ --include="*.ts" | grep -v "registry_search" | grep -v "// " | grep -v "instead of"`
Expected: No output (no functional references to load_skill as a tool)

---

## Verification

```bash
npx tsc --noEmit                                                        # Zero errors
node --import tsx --test test/tool-search.test.ts                        # 20 tests pass
node test/run-tests.mjs                                                  # Full suite, 0 failures
grep -r "load_skill" src/ test/ --include="*.ts" | grep -v "instead of"  # No live references
```

## Implementation Order

Task 1 → Task 2 → Task 3 → Task 4

Tasks 1 and 2 are independent (different files). Task 3 depends on Task 1 (new scoring). Task 4 runs last.
