import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { resolveLaunchContext } from '../src/launch-context.js'

describe('resolveLaunchContext', () => {
  test('uses current cwd when no workspace flag is provided', () => {
    const currentCwd = path.resolve('/tmp/current')
    const result = resolveLaunchContext(['--resume', 'abc123'], currentCwd)

    assert.equal(result.cwd, currentCwd)
    assert.deepEqual(result.argv, ['--resume', 'abc123'])
  })

  test('resolves --cwd relative to the current cwd', () => {
    const currentCwd = path.resolve('/tmp/current')
    const result = resolveLaunchContext(
      ['--cwd', '../workspace-a', '--resume'],
      currentCwd,
    )

    assert.equal(result.cwd, path.resolve(currentCwd, '../workspace-a'))
    assert.deepEqual(result.argv, ['--resume'])
  })

  test('supports -C shorthand', () => {
    const currentCwd = path.resolve('/tmp/current')
    const result = resolveLaunchContext(['-C', 'workspace-b'], currentCwd)

    assert.equal(result.cwd, path.resolve(currentCwd, 'workspace-b'))
    assert.deepEqual(result.argv, [])
  })

  test('throws when --cwd is missing a value', () => {
    assert.throws(() => resolveLaunchContext(['--cwd']), /Missing value for --cwd/)
  })
})
