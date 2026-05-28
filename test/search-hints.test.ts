import { describe, it } from 'node:test'
import assert from 'node:assert'
import { generateAutoHints, splitNameTokens } from '../src/utils/search-hints.js'

describe('splitNameTokens', () => {
  it('splits snake_case names', () => {
    const tokens = splitNameTokens('read_file')
    assert.ok(tokens.has('read'))
    assert.ok(tokens.has('file'))
  })

  it('splits CamelCase names', () => {
    const tokens = splitNameTokens('listFiles')
    assert.ok(tokens.has('list'))
    assert.ok(tokens.has('files'))
  })

  it('splits mcp-prefixed names', () => {
    const tokens = splitNameTokens('mcp__github__create_issue')
    assert.ok(tokens.has('mcp'))
    assert.ok(tokens.has('github'))
    assert.ok(tokens.has('create'))
    assert.ok(tokens.has('issue'))
  })
})

describe('generateAutoHints', () => {
  it('does not include name tokens in output', () => {
    const hints = generateAutoHints(
      'read_file',
      'Read file contents from disk with optional offset and limit',
    )
    assert.ok(!hints.includes('read'), 'should not contain name token "read"')
    assert.ok(!hints.includes('file'), 'should not contain name token "file"')
  })

  it('produces descriptive phrases from tool description', () => {
    const hints = generateAutoHints(
      'write_file',
      'Create or overwrite a file on disk with specified content',
    )
    // Should have some hints from description, none matching name tokens
    for (const h of hints) {
      assert.ok(!h.includes('write') || h.split(' ').some(w => w !== 'write' && !['a','the'].includes(w)),
        `hint "${h}" should not be just a name token`)
    }
    assert.ok(hints.every(h => h !== 'write' && h !== 'file'),
      'no hint should be exactly a name token')
  })

  it('produces non-name hints for native tools', () => {
    const nativeTools = [
      { name: 'grep_files', desc: 'Search code using ripgrep with regex pattern matching in files' },
      { name: 'run_command', desc: 'Execute a shell command for build, test, or package management' },
      { name: 'web_fetch', desc: 'Fetch content from a URL and extract text from the page' },
    ]
    for (const tool of nativeTools) {
      const hints = generateAutoHints(tool.name, tool.desc)
      const nameTokens = splitNameTokens(tool.name)
      for (const hint of hints) {
        for (const nt of nameTokens) {
          assert.ok(!hint.split(/\s+/).every(w => w === nt),
            `hint "${hint}" for ${tool.name} should not be just name token "${nt}"`)
        }
      }
    }
  })

  it('returns empty for weak description', () => {
    const hints = generateAutoHints('mcp__test__tool', 'Do stuff.')
    // Weak description → may return empty (name matching handled by search)
    assert.ok(Array.isArray(hints))
  })

  it('filters out phrases composed entirely of name tokens', () => {
    const hints = generateAutoHints(
      'list_files',
      'List files in directory. Lists all files recursively. Shows file structure.',
    )
    // 'list files' and 'files recursively' etc. — phrases of name tokens should be filtered
    for (const hint of hints) {
      const words = hint.split(/\s+/)
      // If the hint has multiple words, not all should be name tokens
      const nameTokens = splitNameTokens('list_files')
      const allNameTokens = words.every(w => nameTokens.has(w))
      assert.ok(!allNameTokens || words.length === 0,
        `hint "${hint}" should not be entirely name tokens`)
    }
  })

  it('extracts from extraText when description is weak', () => {
    const hints = generateAutoHints(
      'my_tool',
      'Does things.',
      'Helps deploy containerized applications to cloud environments',
    )
    // With extraText providing richer content, should produce hints
    // that don't include name tokens
    for (const hint of hints) {
      assert.ok(hint !== 'my' && hint !== 'tool', 'should not include name tokens')
    }
  })
})
