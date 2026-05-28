import { describe, it } from 'node:test'
import assert from 'node:assert'
import { searchCapabilities } from '../src/tool-search.js'
import type { OperationalCapability } from '../src/tool.js'

function makeCap(overrides: Partial<OperationalCapability> = {}): OperationalCapability {
  return {
    id: 'test-tool', name: 'test_tool', source: 'builtin', kind: 'native',
    searchHints: [], deferPolicy: 'deferred', isEnabled: true, priority: 50,
    inputSchema: { type: 'object', properties: {} },
    description: 'A test tool for searching',
    ...overrides,
  }
}

// threshold = ceil(scoringTerms * 18 * 0.8)
// 1 term → 15, 2 terms → 29, 3 terms → 44

// Helper: cap with name+desc+hints all containing given terms
function rich(name: string, terms: string[], overrides: Partial<OperationalCapability> = {}): OperationalCapability {
  const desc = terms.map(t => `${t} operations`).join(' and ')
  return makeCap({ id: name, name, searchHints: terms, description: desc, ...overrides })
}

describe('searchCapabilities', () => {
  // ── Empty / fast paths ──

  it('returns empty for empty query', () => {
    assert.equal(searchCapabilities([makeCap()], '').length, 0)
  })

  it('exact name match returns score 100 (bypasses threshold)', () => {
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

  it('mcp__ prefix returns all matching results sorted by name (bypasses threshold)', () => {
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
      rich('git_tool', ['git', 'tool', 'commit']),
      rich('npm_tool', ['npm', 'install', 'package']),
    ]
    // query '+git tool': mandatory 'git', optional 'tool'
    // npm_tool: 'git' not in name/hints/desc → filtered by mandatory
    // git_tool: name 'tool' exact +10, hints 'tool' +4, desc 'tool' +2 → 16 >= 15 ✓
    const r = searchCapabilities(caps, '+git tool')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.capability.name, 'git_tool')
  })

  it('multiple +terms all must match', () => {
    const caps = [
      rich('git_commit_tool', ['git', 'commit']),
      rich('npm_tool', ['npm', 'install']),
    ]
    // '+git +commit': both mandatory, 2 terms, threshold = 29
    // git_commit_tool: 'git' name exact +10, hints +4, desc +2 → 16
    //                   'commit' name exact +10, hints +4, desc +2 → 16
    //                   total = 32 >= 29 ✓
    const r = searchCapabilities(caps, '+git +commit')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.capability.name, 'git_commit_tool')
  })

  it('mandatory term absent even if optional terms match', () => {
    const cap = rich('npm_tool', ['npm', 'install'])
    const r = searchCapabilities([cap], '+git npm')
    assert.equal(r.length, 0)
  })

  // ── Scoring: multi-dimensional passes threshold ──

  it('native name + hints + desc passes threshold', () => {
    const cap = rich('git_commit_push', ['git', 'commit', 'push'])
    // 2 terms 'git commit': name 20 + hints 8 + desc 4 = 32 >= 29
    const r = searchCapabilities([cap], 'git commit')
    assert.equal(r.length, 1)
    assert.ok(r[0]!.score >= 29)
  })

  it('CamelCase name tokens split correctly', () => {
    const cap = makeCap({
      name: 'listFiles', id: 'listFiles', kind: 'native',
      searchHints: ['list', 'files'],
      description: 'list directory contents and files metadata',
    })
    // 'list files': name 'list' exact +10, 'files' exact +10 → 20
    // hints 'list' +4, 'files' +4 → 8. desc 'list' +2, 'files' +2 → 4. total 32 >= 29
    const r = searchCapabilities([cap], 'list files')
    assert.equal(r.length, 1)
    assert.ok(r[0]!.score >= 29)
  })

  it('MCP name exact +12 with hints and desc passes threshold', () => {
    const cap = makeCap({
      name: 'mcp__github__create_issue', id: 'mcp__github__create_issue', kind: 'mcp',
      searchHints: ['create', 'issue'],
      description: 'create issues and issue tracking',
    })
    // 'create issue': MCP name exact +12+12=24, hints +4+4=8, desc +2+2=4 → 36 >= 29
    const r = searchCapabilities([cap], 'create issue')
    assert.equal(r.length, 1)
    assert.ok(r[0]!.score >= 29)
  })

  it('hint-only match below threshold is filtered', () => {
    const cap = makeCap({
      name: 'helper', id: 'helper',
      searchHints: ['version control'],
      description: '',
    })
    // 'version control': 2 terms, threshold 29. hints +4+4=8. 8 < 29 → filtered
    const r = searchCapabilities([cap], 'version control')
    assert.equal(r.length, 0)
  })

  it('desc-only match below threshold is filtered', () => {
    const cap = makeCap({
      name: 'tool_x', id: 'tool_x',
      searchHints: [],
      description: 'Handles git repository operations',
    })
    // 'git repository': 2 terms, threshold 29. desc +2+2=4. 4 < 29 → filtered
    const r = searchCapabilities([cap], 'git repository')
    assert.equal(r.length, 0)
  })

  // ── Full-name fallback ──

  it('full-name fallback +3 below threshold is filtered', () => {
    const cap = makeCap({
      name: 'renderComponent', id: 'renderComponent',
      searchHints: [], description: 'No useful keywords here',
    })
    // 'derco' not in name tokens, not in hints/desc → fullname +3
    // 1 term, threshold 15, 3 < 15 → filtered
    const r = searchCapabilities([cap], 'derco')
    assert.equal(r.length, 0)
  })

  // ── Stable sort ──

  it('stable sort: score desc, then priority desc, then name asc', () => {
    const caps = [
      makeCap({ name: 'common_b_tool', id: 'b', priority: 60, searchHints: ['common'], description: 'common utility for tasks' }),
      makeCap({ name: 'common_a_tool', id: 'a', priority: 60, searchHints: ['common'], description: 'common utility for tasks' }),
      makeCap({ name: 'common_c_tool', id: 'c', priority: 80, searchHints: ['common'], description: 'common utility for tasks' }),
    ]
    // 1 term 'common': name exact +10, hints +4, desc +2 = 16 >= 15 ✓ all pass
    const r = searchCapabilities(caps, 'common')
    assert.equal(r.length, 3)
    assert.equal(r[0]!.capability.name, 'common_c_tool')
    assert.equal(r[1]!.capability.name, 'common_a_tool')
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
      makeCap({ name: 'common_enabled', id: 'enabled', isEnabled: true, searchHints: ['common'], description: 'common utility for tasks' }),
      makeCap({ name: 'common_disabled', id: 'disabled', isEnabled: false, searchHints: ['common'], description: 'common utility for tasks' }),
    ]
    const r = searchCapabilities(caps, 'common')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.capability.name, 'common_enabled')
  })

  it('special regex characters in query do not throw', () => {
    const cap = makeCap({ name: 'tool(1)', id: 'tool(1)' })
    assert.doesNotThrow(() => searchCapabilities([cap], 'tool(1)'))
  })

  // ── TopK default ──

  it('default topK is 5', () => {
    const caps = Array.from({ length: 20 }, (_, i) =>
      makeCap({ name: `common_tool_${i}`, id: `common_tool_${i}`, searchHints: ['common'], description: 'common utility for tasks' }),
    )
    // Without explicit topK, default 5 applies
    assert.ok(searchCapabilities(caps, 'common').length <= 5)
  })

  // ── Prefix fast path: mcp__ only ──

  it('non-mcp__ prefix goes through scoring (and may be filtered)', () => {
    const cap = makeCap({
      name: 'git_tool', id: 'git_tool',
      searchHints: ['git'], description: 'git operations tool',
    })
    // 'git' matches via scoring: name +10, hints +4, desc +2 = 16 >= 15 ✓
    const r = searchCapabilities([cap], 'git')
    assert.equal(r.length, 1)
    // Not prefix fast path (95), goes through scoring
    assert.ok(r[0]!.score < 95)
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
    const r = searchCapabilities([cap], '+read')
    assert.equal(r.length, 0)
  })

  it('+term does not match via loose substring in description', () => {
    const cap = makeCap({
      name: 'tool_x', id: 'tool_x',
      searchHints: [],
      description: 'Handles threading operations',
    })
    const r = searchCapabilities([cap], '+read')
    assert.equal(r.length, 0)
  })

  it('+term does not match via loose substring in name', () => {
    const cap = makeCap({
      name: 'process_tool', id: 'process_tool',
      searchHints: [], description: '',
    })
    const r = searchCapabilities([cap], '+read')
    assert.equal(r.length, 0)
  })

  it('+term matches via name token boundary', () => {
    const cap = makeCap({
      name: 'read_file', id: 'read_file',
      searchHints: ['read'], description: 'read operations',
    })
    // 1 term 'read': name exact +10, hints +4, desc +2 = 16 >= 15 ✓
    const r = searchCapabilities([cap], '+read')
    assert.equal(r.length, 1)
  })

  // ── Dynamic threshold ──

  it('more query terms raise the threshold', () => {
    const cap = rich('git_commit_push', ['git', 'commit', 'push'])
    // 1 term 'git': name 10 + hints 4 + desc 2 = 16 >= 15 ✓
    const r1 = searchCapabilities([cap], 'git')
    assert.equal(r1.length, 1)
    // 3 terms: name 10*3=30 + hints 4*3=12 + desc 2*3=6 = 48 >= 44 ✓
    const r3 = searchCapabilities([cap], 'git commit push')
    assert.equal(r3.length, 1)
    assert.ok(r3[0]!.score >= r1[0]!.score, '3-term score should exceed 1-term score')
  })

  it('below-threshold results are filtered', () => {
    const cap = makeCap({
      name: 'weak_tool', id: 'weak_tool',
      searchHints: ['hint_only'],
      description: '',
    })
    // 1 term: hints +4. threshold 15. 4 < 15 → filtered
    const r = searchCapabilities([cap], 'hint_only')
    assert.equal(r.length, 0)
  })

  it('above-threshold results kept and sorted by score', () => {
    const caps = [
      makeCap({ name: 'target_strong', id: 'strong', priority: 50, searchHints: ['target'], description: 'target processing tool' }),
      makeCap({ name: 'target_weak', id: 'weak', priority: 50, searchHints: ['target'], description: '' }),
    ]
    // strong: name 10 + hints 4 + desc 2 = 16, weak: name 10 + hints 4 = 14
    // threshold = ceil(1 * 12 * 0.8) = 10 → both pass
    const r = searchCapabilities(caps, 'target')
    assert.equal(r.length, 2)
    assert.equal(r[0]!.capability.name, 'target_strong')
    assert.equal(r[1]!.capability.name, 'target_weak')
  })
})
