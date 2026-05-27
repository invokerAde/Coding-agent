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
    const results = searchCapabilities(caps, '')
    assert.equal(results.length, 0)
  })

  it('exact name match returns score 100', () => {
    const caps = [makeCap({ name: 'git_commit', id: 'git_commit' })]
    const results = searchCapabilities(caps, 'git_commit')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.score, 100)
    assert.ok(results[0]!.hitReasons.includes('exact name match'))
  })

  it('exact name match is case-insensitive', () => {
    const caps = [makeCap({ name: 'GitCommit', id: 'GitCommit' })]
    const results = searchCapabilities(caps, 'gitcommit')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.score, 100)
  })

  it('name prefix match returns all matches with score 95', () => {
    const caps = [
      makeCap({ name: 'mcp__github__list_issues', id: 'mcp__github__list_issues' }),
      makeCap({ name: 'mcp__github__create_pr', id: 'mcp__github__create_pr' }),
    ]
    const results = searchCapabilities(caps, 'mcp__github')
    assert.equal(results.length, 2)
    assert.equal(results[0]!.score, 95)
    assert.equal(results[1]!.score, 95)
  })

  it('+term filtering excludes non-matching capabilities', () => {
    const caps = [
      makeCap({ name: 'git_tool', id: 'git_tool', searchHints: ['git', 'commit', 'push'] }),
      makeCap({ name: 'npm_tool', id: 'npm_tool', searchHints: ['npm', 'install', 'package'] }),
    ]
    const results = searchCapabilities(caps, '+git tool')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.capability.name, 'git_tool')
  })

  it('name token matching weights at 10 per hit', () => {
    const caps = [makeCap({
      name: 'git_commit_push',
      id: 'git_commit_push',
      searchHints: [],
      description: '',
    })]
    const results = searchCapabilities(caps, 'git commit')
    assert.ok(results.length >= 1)
    // 'git' and 'commit' each match name tokens = 2 * 10 = 20
    assert.equal(results[0]!.score, 20)
  })

  it('searchHints matching weights at 5 per hit', () => {
    const caps = [makeCap({
      name: 'helper',
      id: 'helper',
      searchHints: ['git', 'version control', 'repository management'],
      description: '',
    })]
    const results = searchCapabilities(caps, 'version')
    assert.ok(results.length >= 1)
    // 'version' matches 'version' in 'version control' = 1 hit * 5 = 5
    assert.equal(results[0]!.score, 5)
  })

  it('description weak match weights at 1 per hit', () => {
    const caps = [makeCap({
      name: 'tool_x',
      id: 'tool_x',
      searchHints: [],
      description: 'Handles git repository operations and commit workflows',
    })]
    const results = searchCapabilities(caps, 'repository')
    assert.ok(results.length >= 1)
    // 'repository' matches in description = 1 hit * 1 = 1
    assert.equal(results[0]!.score, 1)
  })

  it('Top-K limits results', () => {
    const caps = Array.from({ length: 20 }, (_, i) =>
      makeCap({
        name: `tool_${i}`,
        id: `tool_${i}`,
        searchHints: ['common'],
      }),
    )
    const results = searchCapabilities(caps, 'common', { topK: 5 })
    assert.ok(results.length <= 5)
  })

  it('sorts by score descending', () => {
    const caps = [
      makeCap({ name: 'weak_match', id: 'weak', searchHints: [], description: 'git stuff' }),
      makeCap({ name: 'strong_git_match', id: 'strong', searchHints: ['git'], description: '' }),
    ]
    const results = searchCapabilities(caps, 'git')
    assert.equal(results.length, 2)
    assert.ok(results[0]!.score >= results[1]!.score)
  })

  it('disabled capabilities are excluded', () => {
    const caps = [
      makeCap({ name: 'enabled_tool', id: 'enabled', isEnabled: true, searchHints: ['git'] }),
      makeCap({ name: 'disabled_tool', id: 'disabled', isEnabled: false, searchHints: ['git'] }),
    ]
    const results = searchCapabilities(caps, 'git')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.capability.name, 'enabled_tool')
  })

  it('multiple +terms all must match', () => {
    const caps = [
      makeCap({ name: 'git_tool', id: 'g1', searchHints: ['git', 'commit'], description: '' }),
      makeCap({ name: 'npm_tool', id: 'n1', searchHints: ['npm', 'install'], description: '' }),
    ]
    const results = searchCapabilities(caps, '+git +commit')
    assert.equal(results.length, 1)
    assert.equal(results[0]!.capability.name, 'git_tool')
  })
})
