import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { createWorktree, listWorktrees, removeWorktree } from '../../src/tasks/worktree-manager.js'

const execFileAsync = promisify(execFile)
const TEST_DIR = path.join(os.tmpdir(), `mini-code-test-wt-${randomUUID()}`)

describe('Worktree Manager', () => {
  before(async () => {
    // Create a test git repo
    await mkdir(TEST_DIR, { recursive: true })
    await execFileAsync('git', ['init'], { cwd: TEST_DIR })
    await execFileAsync('git', ['config', 'user.email', 'test@test.com'], { cwd: TEST_DIR })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: TEST_DIR })
    // Create initial commit
    await writeFile(path.join(TEST_DIR, 'README.md'), '# test')
    await execFileAsync('git', ['add', 'README.md'], { cwd: TEST_DIR })
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: TEST_DIR })
  })

  after(async () => {
    await rm(TEST_DIR, { recursive: true, force: true })
  })

  it('creates a worktree on a new branch', async () => {
    const sessionId = 'test-session'
    const taskId = 'task-001'

    const { worktreePath, branch } = await createWorktree(
      sessionId, taskId, TEST_DIR, 'HEAD'
    )

    assert.ok(worktreePath)
    assert.ok(branch.startsWith('minicode/task-'))

    // Verify worktree exists in git worktree list
    const wts = await listWorktrees(TEST_DIR)
    assert.ok(wts.some(w => path.resolve(w) === path.resolve(worktreePath)))

    // Clean up
    await removeWorktree(sessionId, taskId, TEST_DIR)
  })

  it('removes a worktree', async () => {
    const sessionId = 'test-session'
    const taskId = 'task-002'

    await createWorktree(sessionId, taskId, TEST_DIR, 'HEAD')
    await removeWorktree(sessionId, taskId, TEST_DIR)

    const wts = await listWorktrees(TEST_DIR)
    // Only the main worktree should remain
    const nonMainWts = wts.filter(w => path.resolve(w) !== path.resolve(TEST_DIR))
    assert.equal(nonMainWts.length, 0)
  })
})
