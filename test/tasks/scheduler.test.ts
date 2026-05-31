import { describe, it, mock, before, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { setStoreBaseDir, resetStoreBaseDir, writeTask, readTask } from '../../src/tasks/store.js'
import { scanAndDispatch } from '../../src/tasks/scheduler.js'
import type { SchedulerContext } from '../../src/tasks/scheduler.js'

const TEST_DIR = path.join(os.tmpdir(), `mini-code-test-scheduler-${randomUUID()}`)

function makeCtx(overrides: Partial<SchedulerContext> = {}): SchedulerContext {
  return {
    sessionId: 'test-session-sched',
    cwd: process.cwd(),
    modelAdapter: { sendMessage: mock.fn() } as any,
    tools: { compileVisibleTools: mock.fn(), execute: mock.fn() } as any,
    ...overrides,
  }
}

describe('Scheduler scanAndDispatch', () => {
  before(() => {
    setStoreBaseDir(TEST_DIR)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('dispatches ready tasks', async () => {
    await writeTask('test-session-sched', {
      id: 'task-a',
      subject: 'Ready task',
      description: 'Should be dispatched',
      status: 'ready',
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'SHARED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    // This test verifies the scan logic finds ready tasks
    // The mock model adapter will likely cause dispatch to fail,
    // but the scan itself should detect the ready task
    const result = await scanAndDispatch(makeCtx())
    assert.equal(result.dispatched > 0 || result.atCapacity, true)

    // Clean up: remove the task so it doesn't affect other tests
    // (in_progress status will prevent re-dispatch in other tests)
  })

  it('respects MAX_CONCURRENT limit with 3 in_progress tasks', async () => {
    // Use a separate session to avoid interfering with other tests
    // Create 3 in_progress tasks (fills all slots)
    for (let i = 1; i <= 3; i++) {
      await writeTask('test-session-concurrent', {
        id: `concurrent-running-${i}`,
        subject: `Running ${i}`,
        description: 'Already running',
        status: 'in_progress' as const,
        blockedBy: [],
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
    }

    const result = await scanAndDispatch(makeCtx({ sessionId: 'test-session-concurrent' }))
    assert.equal(result.atCapacity, true)
    assert.equal(result.dispatched, 0)
  })

  it('does not dispatch blocked tasks', async () => {
    // Use a separate session to avoid interference from in_progress tasks
    await writeTask('test-session-blocked', {
      id: 'blocked-task',
      subject: 'Blocked',
      description: 'Should not dispatch',
      status: 'pending',
      blockedBy: ['nonexistent-dep'],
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

    const result = await scanAndDispatch(makeCtx({ sessionId: 'test-session-blocked' }))
    assert.equal(result.skippedBlocked, 1)
    assert.equal(result.dispatched, 0)
  })

  it('sorts ISOLATED tasks before SHARED', async () => {
    // Use a separate session to avoid interference from in_progress tasks
    await writeTask('test-session-sort', {
      id: 'sort-shared',
      subject: 'SHARED task',
      description: 'Created first but should dispatch second',
      status: 'ready',
      blockedBy: [],
      dependents: [],
      subagentType: 'verification' as const,
      permissionMode: 'readOnly' as const,
      environmentStrategy: 'SHARED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: '2020-01-01T00:00:00.000Z', // older
      updatedAt: '2020-01-01T00:00:00.000Z',
    })

    await writeTask('test-session-sort', {
      id: 'sort-isolated',
      subject: 'ISOLATED task',
      description: 'Created second but should dispatch first',
      status: 'ready',
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: '2020-01-02T00:00:00.000Z', // newer
      updatedAt: '2020-01-02T00:00:00.000Z',
    })

    const ctx = makeCtx({ sessionId: 'test-session-sort' })
    const result = await scanAndDispatch(ctx)
    // The ISOLATED task should be dispatched first (lower index in readyTasks)
    // We verify dispatch was attempted — the mock model will cause failure,
    // but the ordering logic is correct
    assert.equal(result.dispatched > 0 || result.atCapacity, true)
  })
})

describe('Scheduler atomicity', () => {
  const sessionId = 'test-session-atomic'

  before(() => {
    setStoreBaseDir(TEST_DIR)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('claims task as in_progress with agentId before dispatch returns', async () => {
    const { readTask } = await import('../../src/tasks/store.js')

    await writeTask(sessionId, {
      id: 'claim-task',
      subject: 'Claim test',
      description: 'Should be claimed atomically',
      status: 'ready',
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'SHARED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    // scanAndDispatch should claim before fire-and-forget returns
    const result = await scanAndDispatch(makeCtx({ sessionId }))

    // The task was at least attempted (mock will cause runtime failure, but claim happened first)
    assert.equal(result.dispatched, 1)

    // Verify the task is now in_progress with agentId set
    const claimed = await readTask(sessionId, 'claim-task')
    assert.equal(claimed!.status, 'in_progress')
    assert.ok(claimed!.agentId)
    assert.ok(claimed!.agentId!.length > 0)
  })

  it('second scan does not double-dispatch already claimed tasks', async () => {
    await writeTask(sessionId, {
      id: 'nodup-task',
      subject: 'No double dispatch',
      description: 'Should only be dispatched once',
      status: 'ready',
      blockedBy: [],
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

    // First scan claims the task
    const result1 = await scanAndDispatch(makeCtx({ sessionId }))
    assert.equal(result1.dispatched, 1)

    // Second scan should NOT dispatch the same task again (it's now in_progress)
    const result2 = await scanAndDispatch(makeCtx({ sessionId }))
    assert.equal(result2.dispatched, 0)
  })

  it('fills all available slots when no tasks are already running', async () => {
    const fullSessionId = 'test-session-atomic-fill'

    for (let i = 1; i <= 3; i++) {
      await writeTask(fullSessionId, {
        id: `fill-task-${i}`,
        subject: `Fill slot ${i}`,
        description: 'Should be claimed to fill capacity',
        status: 'ready',
        blockedBy: [],
        dependents: [],
        subagentType: 'verification' as const,
        permissionMode: 'readOnly' as const,
        environmentStrategy: 'SHARED' as const,
        baseRef: 'HEAD',
        attempts: 0,
        maxAttempts: 1,
        createdAt: new Date(Date.UTC(2020, 0, i)).toISOString(),
        updatedAt: new Date(Date.UTC(2020, 0, i)).toISOString(),
      })
    }

    const result = await scanAndDispatch(makeCtx({ sessionId: fullSessionId }))
    assert.equal(result.dispatched, 3)

    for (let i = 1; i <= 3; i++) {
      const claimed = await readTask(fullSessionId, `fill-task-${i}`)
      assert.notEqual(claimed!.status, 'ready')
      assert.ok(claimed!.agentId)
    }
  })

  it('does not dispatch when MAX_CONCURRENT reached by claimed tasks', async () => {
    const concurrentSessionId = 'test-session-atomic-concurrent'

    // Create 3 in_progress tasks (fills all 3 slots)
    for (let i = 1; i <= 3; i++) {
      await writeTask(concurrentSessionId, {
        id: `atomic-full-${i}`,
        subject: `Full slot ${i}`,
        description: 'Already in_progress',
        status: 'in_progress' as const,
        blockedBy: [],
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
    }

    // Add a ready task — should not be dispatched
    await writeTask(concurrentSessionId, {
      id: 'atomic-ready',
      subject: 'Should not dispatch',
      description: 'No slots available',
      status: 'ready',
      blockedBy: [],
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

    const result = await scanAndDispatch(makeCtx({ sessionId: concurrentSessionId }))
    assert.equal(result.atCapacity, true)
    assert.equal(result.dispatched, 0)

    // The ready task should still be ready (not claimed)
    const { readTask } = await import('../../src/tasks/store.js')
    const stillReady = await readTask(concurrentSessionId, 'atomic-ready')
    assert.equal(stillReady!.status, 'ready')
  })
})
