import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import {
  setStoreBaseDir,
  resetStoreBaseDir,
  setStoreWorkspace,
  writeTask,
  readTask,
  listTasks,
  updateTask,
  detectCycle,
  validateTaskBatch,
  resolveDependents,
  appendTaskEvent,
  readTaskEvents,
} from '../../src/tasks/store.js'

const TEST_DIR = path.join(os.tmpdir(), `mini-code-test-store-${randomUUID()}`)

describe('Task Store CRUD', () => {
  const sessionId = 'test-session-1'

  before(() => {
    setStoreBaseDir(TEST_DIR)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('writes and reads a task', async () => {
    const task = {
      id: 'task-001',
      subject: 'Test task',
      description: 'Do something',
      status: 'ready' as const,
      blockedBy: [] as string[],
      dependents: [] as string[],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    await writeTask(sessionId, task)
    const read = await readTask(sessionId, 'task-001')

    assert.ok(read)
    assert.equal(read!.id, 'task-001')
    assert.equal(read!.subject, 'Test task')
    assert.equal(read!.status, 'ready')
  })

  it('lists all tasks', async () => {
    await writeTask(sessionId, {
      id: 'task-002',
      subject: 'Task 2',
      description: 'Second task',
      status: 'pending',
      blockedBy: ['task-001'],
      dependents: [],
      subagentType: 'verification' as const,
      permissionMode: 'readOnly' as const,
      environmentStrategy: 'SHARED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 2,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    const tasks = await listTasks(sessionId)
    assert.ok(tasks.length >= 1)
    assert.ok(tasks.some(t => t.id === 'task-002'))
  })

  it('updates a task', async () => {
    const updated = await updateTask(sessionId, 'task-001', {
      status: 'in_progress' as const,
      attempts: 1,
    })
    assert.ok(updated)
    assert.equal(updated!.status, 'in_progress')
    assert.equal(updated!.attempts, 1)
  })

  it('returns null for missing task', async () => {
    const task = await readTask(sessionId, 'nonexistent')
    assert.equal(task, null)
  })
})

describe('Task Events', () => {
  const sessionId = 'test-events'

  before(() => {
    setStoreBaseDir(TEST_DIR)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('appends and reads events', async () => {
    const event = {
      timestamp: new Date().toISOString(),
      type: 'task_created' as const,
      taskId: 'evt-task-1',
      payload: { subject: 'Test' },
    }
    await appendTaskEvent(sessionId, event)

    const events = await readTaskEvents(sessionId)
    assert.ok(events.length >= 1)
    assert.equal(events[events.length - 1].taskId, 'evt-task-1')
  })
})

describe('DAG Validation', () => {
  it('detects no cycle in a valid DAG', () => {
    const tasks = new Map()
    tasks.set('a', { id: 'a', blockedBy: [] })
    tasks.set('b', { id: 'b', blockedBy: ['a'] })
    tasks.set('c', { id: 'c', blockedBy: ['a'] })
    tasks.set('d', { id: 'd', blockedBy: ['b', 'c'] })

    const cycle = detectCycle(tasks)
    assert.equal(cycle, null)
  })

  it('detects a cycle', () => {
    const tasks = new Map()
    tasks.set('a', { id: 'a', blockedBy: ['c'] })
    tasks.set('b', { id: 'b', blockedBy: ['a'] })
    tasks.set('c', { id: 'c', blockedBy: ['b'] })

    const cycle = detectCycle(tasks)
    assert.ok(cycle)
    assert.ok(cycle!.length > 0)
  })

  it('rejects missing dependencies in batch', () => {
    const existing = new Map()
    const inputs = [
      { id: 'task-1', subject: 'One', description: 'First', blockedBy: ['task-2'] },
    ]
    const result = validateTaskBatch(inputs, existing)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some(e => e.includes('task-2')))
  })

  it('rejects duplicate task IDs', () => {
    const existing = new Map()
    existing.set('task-1', { id: 'task-1', blockedBy: [] })
    const inputs = [
      { id: 'task-1', subject: 'Duplicate', description: 'Duplicate' },
    ]
    const result = validateTaskBatch(inputs, existing)
    assert.equal(result.ok, false)
  })
})

describe('Dependency Resolution', () => {
  const sessionId = 'test-deps'

  before(() => {
    setStoreBaseDir(TEST_DIR)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('unblocks dependents when a task completes', async () => {
    await writeTask(sessionId, {
      id: 'parent',
      subject: 'Parent',
      description: 'Parent task',
      status: 'completed',
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 1,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await writeTask(sessionId, {
      id: 'child',
      subject: 'Child',
      description: 'Child task',
      status: 'pending',
      blockedBy: ['parent'],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    const unblocked = await resolveDependents(sessionId, 'parent')
    assert.ok(unblocked.includes('child'))

    const child = await readTask(sessionId, 'child')
    assert.equal(child!.status, 'ready')
    assert.equal(child!.blockedBy.length, 0)
  })

  it('blockDependents blocks pending tasks too, not just ready', async () => {
    const { blockDependents } = await import('../../src/tasks/store.js')

    await writeTask(sessionId, {
      id: 'failed-parent',
      subject: 'Failed parent',
      description: 'Will fail',
      status: 'failed' as const,
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 1,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await writeTask(sessionId, {
      id: 'pending-dep',
      subject: 'Pending dependent',
      description: 'Should be blocked',
      status: 'pending' as const,
      blockedBy: ['failed-parent'],
      dependents: [],
      subagentType: 'verification' as const,
      permissionMode: 'readOnly' as const,
      environmentStrategy: 'SHARED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await blockDependents(sessionId, 'failed-parent')

    const blocked = await readTask(sessionId, 'pending-dep')
    assert.equal(blocked!.status, 'blocked')
  })

  it('blockDependents does not block in_progress dependents', async () => {
    const { blockDependents } = await import('../../src/tasks/store.js')

    await writeTask(sessionId, {
      id: 'failed-parent2',
      subject: 'Failed parent 2',
      description: 'Will fail',
      status: 'failed' as const,
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 1,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await writeTask(sessionId, {
      id: 'running-dep',
      subject: 'Already running',
      description: 'Should stay in_progress',
      status: 'in_progress' as const,
      blockedBy: ['failed-parent2'],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await blockDependents(sessionId, 'failed-parent2')

    const running = await readTask(sessionId, 'running-dep')
    assert.equal(running!.status, 'in_progress')
  })

  it('blockDependents does not re-block already blocked tasks', async () => {
    const { blockDependents } = await import('../../src/tasks/store.js')

    await writeTask(sessionId, {
      id: 'failed-parent3',
      subject: 'Failed parent 3',
      description: 'Will fail',
      status: 'failed' as const,
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 1,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await writeTask(sessionId, {
      id: 'already-blocked-dep',
      subject: 'Already blocked',
      description: 'Should stay blocked',
      status: 'blocked' as const,
      blockedBy: ['failed-parent3', 'other-failed'],
      dependents: [],
      subagentType: 'verification' as const,
      permissionMode: 'readOnly' as const,
      environmentStrategy: 'SHARED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await blockDependents(sessionId, 'failed-parent3')

    const blocked = await readTask(sessionId, 'already-blocked-dep')
    assert.equal(blocked!.status, 'blocked')
  })

  it('blockDependents blocks ready dependents', async () => {
    const { blockDependents } = await import('../../src/tasks/store.js')

    await writeTask(sessionId, {
      id: 'failed-parent4',
      subject: 'Failed parent 4',
      description: 'Will fail',
      status: 'failed' as const,
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 1,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await writeTask(sessionId, {
      id: 'ready-dep',
      subject: 'Ready dependent',
      description: 'Should become blocked',
      status: 'ready' as const,
      blockedBy: ['failed-parent4'],
      dependents: [],
      subagentType: 'verification' as const,
      permissionMode: 'readOnly' as const,
      environmentStrategy: 'SHARED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await blockDependents(sessionId, 'failed-parent4')

    const blocked = await readTask(sessionId, 'ready-dep')
    assert.equal(blocked!.status, 'blocked')
  })
})

describe('Dependents Index', () => {
  const sessionId = 'test-dep-index'

  before(() => {
    setStoreBaseDir(TEST_DIR)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('rebuilds dependents from blockedBy', async () => {
    const { rebuildDependents } = await import('../../src/tasks/store.js')

    await writeTask(sessionId, {
      id: 'base',
      subject: 'Base',
      description: 'Base task',
      status: 'pending' as const,
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await writeTask(sessionId, {
      id: 'dep-a',
      subject: 'Dep A',
      description: 'Depends on base',
      status: 'pending' as const,
      blockedBy: ['base'],
      dependents: [],
      subagentType: 'verification' as const,
      permissionMode: 'readOnly' as const,
      environmentStrategy: 'SHARED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await writeTask(sessionId, {
      id: 'dep-b',
      subject: 'Dep B',
      description: 'Also depends on base',
      status: 'pending' as const,
      blockedBy: ['base'],
      dependents: [],
      subagentType: 'verification' as const,
      permissionMode: 'readOnly' as const,
      environmentStrategy: 'SHARED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await rebuildDependents(sessionId)

    const base = await readTask(sessionId, 'base')
    assert.ok(base!.dependents.includes('dep-a'))
    assert.ok(base!.dependents.includes('dep-b'))
    assert.equal(base!.dependents.length, 2)
  })
})

describe('Recovery with active agent IDs', () => {
  const sessionId = 'test-recovery-ids'

  before(() => {
    setStoreBaseDir(TEST_DIR)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('skips tasks whose agentId is still active', async () => {
    const { recoverInterruptedTasks } = await import('../../src/tasks/store.js')

    await writeTask(sessionId, {
      id: 'still-running',
      subject: 'Still running',
      description: 'Has active agent',
      status: 'in_progress' as const,
      blockedBy: [],
      dependents: [],
      agentId: 'agent-abc12345',
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 2,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await writeTask(sessionId, {
      id: 'orphaned',
      subject: 'Orphaned task',
      description: 'No active agent',
      status: 'in_progress' as const,
      blockedBy: [],
      dependents: [],
      agentId: 'agent-dead9999',
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'SHARED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 2,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    const activeIds = new Set(['agent-abc12345'])
    const interrupted = await recoverInterruptedTasks(sessionId, { activeAgentIds: activeIds })

    // Only orphaned should be interrupted
    assert.equal(interrupted.length, 1)
    assert.equal(interrupted[0].id, 'orphaned')

    // Still-running should remain in_progress
    const running = await readTask(sessionId, 'still-running')
    assert.equal(running!.status, 'in_progress')
  })
})

describe('Workspace-local path default', () => {
  const sessionId = 'test-ws-path'
  const wsRoot = path.join(TEST_DIR, 'my-project')

  before(() => {
    // Clear override so we use workspace-local default
    resetStoreBaseDir()
    setStoreWorkspace(wsRoot)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('stores tasks under <workspace>/.mini-code/tasks/<sessionId> by default', async () => {
    await writeTask(sessionId, {
      id: 'ws-task',
      subject: 'Workspace path test',
      description: 'Verifies default path is workspace-local',
      status: 'ready',
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    // Task file should exist at the workspace-local path
    const expectedPath = path.join(wsRoot, '.mini-code', 'tasks', sessionId, 'ws-task.json')
    const { stat } = await import('node:fs/promises')
    const st = await stat(expectedPath)
    assert.ok(st.isFile())
  })
})
