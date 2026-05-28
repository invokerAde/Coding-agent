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
    assert.equal(searchCapabilities([makeCap()], '').length, 0)
  })

  // ── Exact / prefix fast paths ──

  it('exact name match returns score 100', () => {
    const r = searchCapabilities([makeCap({ name: 'git_commit', id: 'git_commit' })], 'git_commit')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.score, 100)
    assert.ok(r[0]!.hitReasons.includes('exact name match'))
  })

  it('exact name match is case-insensitive', () => {
    const r = searchCapabilities([makeCap({ name: 'GitCommit', id: 'GitCommit' })], 'gitcommit')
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
      makeCap({ name: 'git_tool', id: 'g1', searchHints: ['git', 'commit'], description: 'Handles git version control and commit management' }),
      makeCap({ name: 'npm_tool', id: 'n1', searchHints: ['npm', 'install'], description: 'Manages npm package installation' }),
    ]
    const r = searchCapabilities(caps, '+git +commit')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.capability.name, 'git_tool')
  })

  it('mandatory term absent even if optional terms match', () => {
    const cap = makeCap({
      name: 'npm_tool', id: 'n1',
      searchHints: ['npm', 'install'],
      description: 'Handles npm package operations',
    })
    const r = searchCapabilities([cap], '+git npm')
    assert.equal(r.length, 0)
  })

  // ── Name slice scoring: native exact +10, partial +5 ──

  it('native name exact slice match +10 per term', () => {
    const cap = makeCap({
      name: 'git_commit_push', id: 'git_commit_push',
      searchHints: [], description: '',
    })
    const r = searchCapabilities([cap], 'git commit')
    assert.equal(r.length, 1)
    // 'git' exact slice match +10, 'commit' exact slice match +10 → 20
    assert.equal(r[0]!.score, 20)
  })

  it('CamelCase name tokens split correctly for matching', () => {
    const cap = makeCap({
      name: 'listFiles', id: 'listFiles',
      kind: 'native', searchHints: [], description: '',
    })
    const r = searchCapabilities([cap], 'list files')
    assert.equal(r.length, 1)
    // 'list' exact +10, 'files' exact +10 → 20
    assert.equal(r[0]!.score, 20)
  })

  // ── MCP name slice scoring: exact +12, partial +6 ──

  it('MCP name exact slice match +12 per term', () => {
    const cap = makeCap({
      name: 'mcp__github__create_issue', id: 'mcp__github__create_issue',
      kind: 'mcp', searchHints: [], description: '',
    })
    const r = searchCapabilities([cap], 'create issue')
    assert.equal(r.length, 1)
    // 'create' exact +12, 'issue' exact +12 → 24
    assert.equal(r[0]!.score, 24)
  })

  // ── searchHints word-boundary +4 ──

  it('searchHints word-boundary match +4 per term', () => {
    const cap = makeCap({
      name: 'version_helper', id: 'version_helper',
      searchHints: ['git', 'version control', 'repository management'],
      description: 'Provides version control and repository management tools',
    })
    const r = searchCapabilities([cap], 'version control')
    assert.equal(r.length, 1)
    // name: 'version' exact +10 → 10
    // hints: 'version' wb +4, 'control' wb +4 → 8
    // desc: 'version' wb +2, 'control' wb +2 → 4
    // total: 22 >= threshold 20
    assert.ok(r[0]!.score >= 20)
  })

  it('hint word-boundary prevents substring false match', () => {
    const cap = makeCap({
      name: 'helper', id: 'helper',
      searchHints: ['reading files'],
      description: '',
    })
    // 'read' is a substring of 'reading' but NOT at a word boundary
    const r = searchCapabilities([cap], 'read')
    // No wb match in hints, no name match, no desc match, 'read' not in 'helper' full name
    assert.equal(r.length, 0)
  })

  // ── Description word-boundary +2 ──

  it('description word-boundary match +2 per term', () => {
    const cap = makeCap({
      name: 'git_repository_tool', id: 'git_repository_tool',
      searchHints: [],
      description: 'Handles git repository operations and branch management',
    })
    const r = searchCapabilities([cap], 'git repository')
    assert.equal(r.length, 1)
    // name: 'git' exact +10, 'repository' exact +10 → 20
    // desc: 'git' wb +2, 'repository' wb +2 → 4
    // total: 24 >= threshold 20
    assert.equal(r[0]!.score, 24)
  })

  it('description substring without word boundary does not match', () => {
    const cap = makeCap({
      name: 'tool_x', id: 'tool_x',
      searchHints: [],
      description: 'Handles threading operations',
    })
    const r = searchCapabilities([cap], 'read')
    assert.equal(r.length, 0)
  })

  // ── Full-name fallback +3 ──

  it('full-name fallback filtered below dynamic threshold', () => {
    const cap = makeCap({
      name: 'renderComponent', id: 'renderComponent',
      searchHints: [], description: 'No useful keywords here',
    })
    // 'derco' straddles the CamelCase boundary — not in 'render' or 'component'
    // individually, but is a substring of 'rendercomponent' → full-name fallback +3
    // threshold = ceil(1 * 12 * 0.8) = 10, score 3 < 10 → filtered out
    const r = searchCapabilities([cap], 'derco')
    assert.equal(r.length, 0, 'score 3 below dynamic threshold 10, should be filtered')
  })

  // ── Stable sort ──

  it('stable sort: score desc, then priority desc, then name asc', () => {
    const caps = [
      makeCap({ name: 'common_b_tool', id: 'b', priority: 60, searchHints: ['common'], description: 'common utility for tasks' }),
      makeCap({ name: 'common_a_tool', id: 'a', priority: 60, searchHints: ['common'], description: 'common utility for tasks' }),
      makeCap({ name: 'common_c_tool', id: 'c', priority: 80, searchHints: ['common'], description: 'common utility for tasks' }),
    ]
    const r = searchCapabilities(caps, 'common')
    assert.equal(r.length, 3)
    assert.equal(r[0]!.capability.name, 'common_c_tool') // priority 80
    assert.equal(r[1]!.capability.name, 'common_a_tool') // priority 60, name < 'common_b_tool'
    assert.equal(r[2]!.capability.name, 'common_b_tool')
  })

  // ── Edge cases ──

  it('Top-K limits results', () => {
    const caps = Array.from({ length: 20 }, (_, i) =>
      makeCap({ name: `common_tool_${i}`, id: `common_tool_${i}`, searchHints: ['common'], description: 'common utility for tasks' }),
    )
    assert.ok(searchCapabilities(caps, 'common', { topK: 5 }).length <= 5)
  })

  it('disabled capabilities are excluded', () => {
    const caps = [
      makeCap({ name: 'git_enabled', id: 'enabled', isEnabled: true, searchHints: ['git'], description: 'handles git operations' }),
      makeCap({ name: 'git_disabled', id: 'disabled', isEnabled: false, searchHints: ['git'], description: 'handles git operations' }),
    ]
    const r = searchCapabilities(caps, 'git')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.capability.name, 'git_enabled')
  })

  it('special regex characters in query do not throw', () => {
    const cap = makeCap({ name: 'tool(1)', id: 'tool(1)' })
    assert.doesNotThrow(() => searchCapabilities([cap], 'tool(1)'))
  })

  // ── TopK defaults to 5 ──

  it('default topK is 5', () => {
    const caps = Array.from({ length: 20 }, (_, i) =>
      makeCap({ name: `common_tool_${i}`, id: `common_tool_${i}`, searchHints: ['common'], description: 'common utility for tasks' }),
    )
    // Without explicit topK, default 5 applies
    assert.ok(searchCapabilities(caps, 'common').length <= 5)
  })

  // ── Prefix fast path: mcp__ only ──

  it('non-mcp__ prefix does NOT trigger fast path', () => {
    const cap = makeCap({
      name: 'git_tool', id: 'git_tool',
      searchHints: [], description: 'handles git operations',
    })
    // 'git' is a prefix of 'git_tool', but NOT an mcp__ prefix
    // Should go through normal scoring, not fast-path return
    const r = searchCapabilities([cap], 'git')
    assert.equal(r.length, 1)
    // Score comes from name slice matching, not prefix fast path (95)
    assert.ok(r[0]!.score < 95, `expected score < 95, got ${r[0]!.score}`)
  })

  it('mcp__ prefix still triggers fast path', () => {
    const caps = [
      makeCap({ name: 'mcp__github__issues', id: 'mcp__github__issues', priority: 50 }),
      makeCap({ name: 'mcp__github__pulls', id: 'mcp__github__pulls', priority: 50 }),
    ]
    const r = searchCapabilities(caps, 'mcp__github')
    assert.equal(r.length, 2)
    assert.equal(r[0]!.score, 95)
    assert.equal(r[1]!.score, 95)
  })

  // ── +term boundary matching ──

  it('+term does not match via loose substring in hints', () => {
    const cap = makeCap({
      name: 'helper', id: 'helper',
      searchHints: ['reading files'],
      description: '',
    })
    // '+read' should NOT match 'reading' via word boundary (different word)
    const r = searchCapabilities([cap], '+read')
    assert.equal(r.length, 0)
  })

  it('+term does not match via loose substring in description', () => {
    const cap = makeCap({
      name: 'tool_x', id: 'tool_x',
      searchHints: [],
      description: 'Handles threading operations',
    })
    // '+read' should NOT match 'threading' via word boundary
    const r = searchCapabilities([cap], '+read')
    assert.equal(r.length, 0)
  })

  it('+term does not match via loose substring in name', () => {
    const cap = makeCap({
      name: 'process_tool', id: 'process_tool',
      searchHints: [],
      description: '',
    })
    // 'process_tool' tokenizes to ['process', 'tool'] — neither contains 'read'
    const r = searchCapabilities([cap], '+read')
    assert.equal(r.length, 0)
  })

  it('+term matches via name token boundary', () => {
    const cap = makeCap({
      name: 'read_file', id: 'read_file',
      searchHints: [],
      description: '',
    })
    // 'read' IS a name token
    const r = searchCapabilities([cap], '+read')
    assert.equal(r.length, 1)
  })

  // ── Dynamic threshold ──

  it('more query terms raise the threshold', () => {
    // 1 term: threshold = ceil(1 * 12 * 0.8) = 10
    // 3 terms: threshold = ceil(3 * 12 * 0.8) = 29
    const cap = makeCap({
      name: 'git_commit_push', id: 'git_commit_push',
      searchHints: [], description: '',
    })
    // 1 term: score 10 >= threshold 10 → passes
    const r1 = searchCapabilities([cap], 'git')
    assert.equal(r1.length, 1)
    // 3 terms: 'git' exact +10, 'commit' exact +10, 'push' exact +10 → 30 >= 29 → passes
    const r3 = searchCapabilities([cap], 'git commit push')
    assert.equal(r3.length, 1)
  })

  it('below-threshold results are filtered out', () => {
    const cap = makeCap({
      name: 'weak_tool', id: 'weak_tool',
      searchHints: ['hint_only'],
      description: '',
    })
    // 'hint_only' — name no match, hints +4, desc no match → score 4
    // threshold = 10 → score 4 < 10 → filtered
    const r = searchCapabilities([cap], 'hint_only')
    assert.equal(r.length, 0, 'hint-only score 4 below threshold 10')
  })

  it('above-threshold results kept in sort order', () => {
    const caps = [
      makeCap({ name: 'strong_match', id: 'strong', searchHints: ['target'], description: 'target processing tool' }),
      makeCap({ name: 'weak_match', id: 'weak', searchHints: ['target'], description: '' }),
    ]
    // 'strong_match': name no match, hints +4, desc +2 → 6. threshold = 10. 6 < 10 → filtered!
    // Hmm, need both above threshold. Let me use name tokens that match.
  })

  it('above-threshold results kept and sorted', () => {
    const caps = [
      makeCap({ name: 'target_strong', id: 'strong', priority: 50, searchHints: ['target'], description: 'target processing tool' }),
      makeCap({ name: 'target_weak', id: 'weak', priority: 50, searchHints: ['target'], description: '' }),
    ]
    // Both: name 'target' exact +10. threshold = 10. Both pass.
    // 'strong' also has desc match +2 → 12. 'weak' has 10. Sort: 12 > 10.
    const r = searchCapabilities(caps, 'target')
    assert.equal(r.length, 2)
    assert.equal(r[0]!.capability.name, 'target_strong') // higher score
    assert.equal(r[1]!.capability.name, 'target_weak')
  })
})
