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
      makeCap({ name: 'git_tool', id: 'g1', searchHints: ['git', 'commit'] }),
      makeCap({ name: 'npm_tool', id: 'n1', searchHints: ['npm', 'install'] }),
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
      name: 'helper', id: 'helper',
      searchHints: ['git', 'version control', 'repository'],
      description: '',
    })
    const r = searchCapabilities([cap], 'version control')
    assert.equal(r.length, 1)
    // 'version' wb in 'version control' +4, 'control' wb in 'version control' +4 → 8
    assert.equal(r[0]!.score, 8)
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
      name: 'tool_x', id: 'tool_x',
      searchHints: [],
      description: 'Handles git repository operations',
    })
    const r = searchCapabilities([cap], 'git repository')
    assert.equal(r.length, 1)
    assert.equal(r[0]!.score, 4)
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

  it('full-name fallback +3 when other dimensions contribute 0', () => {
    const cap = makeCap({
      name: 'renderComponent', id: 'renderComponent',
      searchHints: [], description: 'No useful keywords here',
    })
    // 'derco' straddles the CamelCase boundary: not in 'render' or 'component'
    // individually, but is a substring of 'rendercomponent'
    const r = searchCapabilities([cap], 'derco')
    assert.equal(r.length, 1)
    // No name-slice exact/partial, no hint/desc match → full-name fallback +3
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
    assert.equal(r[0]!.capability.name, 'c_tool') // priority 80
    assert.equal(r[1]!.capability.name, 'a_tool') // priority 60, name 'a'
    assert.equal(r[2]!.capability.name, 'b_tool') // priority 60, name 'b'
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
    const cap = makeCap({ name: 'tool(1)', id: 'tool(1)' })
    assert.doesNotThrow(() => searchCapabilities([cap], 'tool(1)'))
  })

  // ── TopK defaults to 5 ──

  it('default topK is 5', () => {
    const caps = Array.from({ length: 20 }, (_, i) =>
      makeCap({ name: `tool_${i}`, id: `tool_${i}`, searchHints: ['common'] }),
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
})
