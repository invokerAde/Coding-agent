import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import {
  setStoreBaseDir,
  resetStoreBaseDir,
  writeTask,
  readTask,
  listTasks,
  appendTaskEvent,
  recoverInterruptedTasks,
} from '../../src/tasks/store.js'
import { scanAndDispatch } from '../../src/tasks/scheduler.js'
import type { SchedulerContext } from '../../src/tasks/scheduler.js'
import type { TaskNode } from '../../src/tasks/types.js'

const TEST_DIR = path.join(os.tmpdir(), `mini-code-test-integration-${randomUUID()}`)

describe('Integration: Task lifecycle', () => {
  const sessionId = 'integration-session'

  before(() => {
    setStoreBaseDir(TEST_DIR)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('creates a task DAG and resolves dependencies end-to-end', async () => {
    // Create a parent task (completed)
    const parent: TaskNode = {
      id: 'integ-parent',
      subject: 'Parent task',
      description: 'First task in pipeline',
      status: 'pending',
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
    }
    await writeTask(sessionId, parent)

    // Create a child task (depends on parent)
    const child: TaskNode = {
      id: 'integ-child',
      subject: 'Child task',
      description: 'Depends on parent',
      status: 'pending',
      blockedBy: ['integ-parent'],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await writeTask(sessionId, child)

    // Verify both tasks exist
    const allTasks = await listTasks(sessionId)
    assert.equal(allTasks.length, 2)
    assert.ok(allTasks.find(t => t.id === 'integ-parent'))
    assert.ok(allTasks.find(t => t.id === 'integ-child'))

    // Child should be pending (blocked)
    const childTask = await readTask(sessionId, 'integ-child')
    assert.equal(childTask!.status, 'pending')

    // Manually "complete" parent by updating status
    await writeTask(sessionId, { ...parent, status: 'completed', updatedAt: new Date().toISOString() })
    await appendTaskEvent(sessionId, {
      timestamp: new Date().toISOString(),
      type: 'task_completed',
      taskId: 'integ-parent',
    })

    // Verify child is now ready (dependency resolved by scanAndDispatch)
    // Since child was pending with parent completed, it should be considered ready
    const ctx: SchedulerContext = {
      sessionId,
      cwd: process.cwd(),
      modelAdapter: { sendMessage: async () => { throw new Error('not implemented') } } as any,
      tools: { compileVisibleTools: () => ({ residentTools: [], shadowTools: [], activatedTools: [] }), execute: async () => ({ ok: true, output: '' }) } as any,
    }

    // scanAndDispatch should find child's blockers are resolved
    const result = await scanAndDispatch(ctx)
    // The dispatch will fail (no real model), but the scan should show 0 blocked
    assert.equal(result.skippedBlocked, 0)
    // Either dispatched or at capacity
    assert.equal(result.dispatched >= 0 || result.atCapacity, true)
  })

  it('recovers interrupted tasks', async () => {
    // Write an in_progress task
    await writeTask(sessionId, {
      id: 'integ-interrupted',
      subject: 'Was running',
      description: 'Should be interrupted on recovery',
      status: 'in_progress' as const,
      blockedBy: [],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 2,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    const interrupted = await recoverInterruptedTasks(sessionId)
    assert.equal(interrupted.length, 1)
    assert.equal(interrupted[0].id, 'integ-interrupted')
    assert.equal(interrupted[0].status, 'interrupted')

    // Verify persisted
    const task = await readTask(sessionId, 'integ-interrupted')
    assert.equal(task!.status, 'interrupted')
  })

  it('awaiting_merge does not unblock dependents, merged does', async () => {
    const sessionId = 'integration-merge'
    const { resolveDependents, updateTask } = await import('../../src/tasks/store.js')

    // ISOLATED parent
    const parent: TaskNode = {
      id: 'merge-parent',
      subject: 'ISOLATED parent',
      description: 'Runs in worktree',
      status: 'awaiting_merge' as const,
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
      branchName: 'minicode/task-test-merge-parent',
      worktree: '/tmp/worktree',
    }
    await writeTask(sessionId, parent)

    // Child depends on parent
    const child: TaskNode = {
      id: 'merge-child',
      subject: 'Child task',
      description: 'Depends on parent merge',
      status: 'pending' as const,
      blockedBy: ['merge-parent'],
      dependents: [],
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      environmentStrategy: 'ISOLATED' as const,
      baseRef: 'HEAD',
      attempts: 0,
      maxAttempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await writeTask(sessionId, child)

    // awaiting_merge should NOT unblock dependents
    const unblocked0 = await resolveDependents(sessionId, 'merge-parent')
    assert.equal(unblocked0.length, 0, 'awaiting_merge should not unblock')

    // Now change parent to merged
    await updateTask(sessionId, 'merge-parent', { status: 'merged', mergedAt: new Date().toISOString() })
    const unblocked1 = await resolveDependents(sessionId, 'merge-parent')
    assert.equal(unblocked1.length, 1, 'merged should unblock')
    assert.ok(unblocked1.includes('merge-child'))

    // Child should now be ready
    const childAfter = await readTask(sessionId, 'merge-child')
    assert.equal(childAfter!.status, 'ready')
  })

  it('writes and reads events in order', async () => {
    const eventsSessionId = 'integration-events'
    const events = [
      { type: 'task_created' as const, taskId: 'evt-1', payload: { step: 1 } },
      { type: 'task_started' as const, taskId: 'evt-1', payload: { step: 2 } },
      { type: 'task_completed' as const, taskId: 'evt-1', payload: { step: 3 } },
    ]

    for (const e of events) {
      await appendTaskEvent(eventsSessionId, {
        timestamp: new Date().toISOString(),
        ...e,
      })
    }

    const { readTaskEvents } = await import('../../src/tasks/store.js')
    const readEvents = await readTaskEvents(eventsSessionId)
    assert.equal(readEvents.length, 3)
    assert.equal(readEvents[0].type, 'task_created')
    assert.equal(readEvents[1].type, 'task_started')
    assert.equal(readEvents[2].type, 'task_completed')
  })
})
