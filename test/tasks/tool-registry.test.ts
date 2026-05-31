// Tests: task tools registered via ToolRegistry are visible and executable
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { ToolRegistry } from '../../src/tool.js'
import type { ToolContext } from '../../src/tool.js'
import { createTaskTools } from '../../src/tools/task-tools.js'
import { setStoreBaseDir, resetStoreBaseDir, writeTask, rebuildDependents } from '../../src/tasks/store.js'
import { scanAndDispatch } from '../../src/tasks/scheduler.js'
import type { SchedulerContext } from '../../src/tasks/scheduler.js'

const TEST_DIR = path.join(os.tmpdir(), `mini-code-test-toolreg-${randomUUID()}`)

function makeSchedulerCtx(sessionId: string): SchedulerContext {
  return {
    sessionId,
    cwd: process.cwd(),
    modelAdapter: {} as any,
    tools: {} as any,
  }
}

// Build a minimal ToolRegistry with task tools registered as resident capabilities
function makeRegistry(sessionId: string): ToolRegistry {
  const registry = new ToolRegistry([], {}, undefined)

  const toolDefs = createTaskTools({
    getSessionId: () => sessionId,
    getSchedulerCtx: () => makeSchedulerCtx(sessionId),
  })

  for (const toolDef of toolDefs) {
    registry.registerResidentCapabilities([{
      id: toolDef.name,
      name: toolDef.name,
      description: toolDef.description,
      source: 'builtin' as const,
      kind: 'native' as const,
      searchHints: [toolDef.name],
      deferPolicy: 'resident' as const,
      isEnabled: true,
      priority: 100,
      inputSchema: toolDef.inputSchema,
      roles: ['orchestrator'] as Array<'orchestrator'>,
      mutates: true,
      run: toolDef.run as (input: unknown, ctx: ToolContext) => Promise<{ ok: boolean; output: string }>,
    }])
  }

  return registry
}

const toolCtx: ToolContext = { cwd: process.cwd() }

describe('Task tools via ToolRegistry', () => {
  const sessionId = `test-toolreg-${randomUUID().slice(0, 8)}`

  before(() => {
    setStoreBaseDir(TEST_DIR)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('task tools are visible in compileVisibleTools', () => {
    const registry = makeRegistry(sessionId)
    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
    })

    const toolNames = compiled.residentTools.map(t => t.name)
    assert.ok(toolNames.includes('task_create_batch'))
    assert.ok(toolNames.includes('task_list'))
    assert.ok(toolNames.includes('task_update'))
    assert.ok(toolNames.includes('task_dispatch_ready'))
  })

  it('task tools are findable via find()', () => {
    const registry = makeRegistry(sessionId)
    assert.ok(registry.find('task_list'))
    assert.ok(registry.find('task_create_batch'))
    assert.ok(registry.find('task_update'))
    assert.ok(registry.find('task_dispatch_ready'))
  })

  it('task_create_batch executes via ToolRegistry.execute()', async () => {
    const registry = makeRegistry(sessionId)
    const result = await registry.execute('task_create_batch', {
      tasks: [{
        id: 'batch-test-1',
        subject: 'Batch test task',
        description: 'Test batch creation',
      }],
    }, toolCtx)

    assert.ok(result.ok, `Expected ok, got: ${result.output}`)
    assert.ok(result.output.includes('Created 1 task'))
    assert.ok(result.output.includes('batch-test-1'))
  })

  it('task_list executes via ToolRegistry.execute()', async () => {
    const registry = makeRegistry(sessionId)

    // Create a task first
    await writeTask(sessionId, {
      id: 'list-test-1',
      subject: 'List test',
      description: 'Testing task_list',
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

    const result = await registry.execute('task_list', {}, toolCtx)
    assert.ok(result.ok)
    assert.ok(result.output.includes('list-test-1'))
    assert.ok(result.output.includes('Task DAG Summary'))
  })

  it('task_update executes via ToolRegistry.execute()', async () => {
    const registry = makeRegistry(sessionId)

    await writeTask(sessionId, {
      id: 'update-test-1',
      subject: 'Original subject',
      description: 'Will be updated',
      status: 'pending',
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

    const result = await registry.execute('task_update', {
      id: 'update-test-1',
      subject: 'Updated subject',
    }, toolCtx)

    assert.ok(result.ok, `Expected ok, got: ${result.output}`)
    assert.ok(result.output.includes('Updated subject'))
  })

  it('task_dispatch_ready executes via ToolRegistry.execute()', async () => {
    const registry = makeRegistry(sessionId)

    const result = await registry.execute('task_dispatch_ready', {}, toolCtx)
    assert.ok(result.ok)
    // No tasks to dispatch = message about nothing to dispatch
    assert.ok(
      result.output.includes('No ready tasks') || result.output.includes('Dispatched'),
    )
  })

  it('Unknown tool returns error via execute()', async () => {
    const registry = makeRegistry(sessionId)
    const result = await registry.execute('nonexistent_tool', {}, toolCtx)
    assert.equal(result.ok, false)
    assert.ok(result.output.includes('Unknown tool'))
  })
})

describe('Dependents index via task_create_batch', () => {
  const sessionId = `test-depidx-${randomUUID().slice(0, 8)}`

  before(() => {
    setStoreBaseDir(TEST_DIR)
  })

  after(() => {
    resetStoreBaseDir()
  })

  it('task_create_batch builds dependents on parent tasks', async () => {
    const registry = makeRegistry(sessionId)

    // Create parent first
    await writeTask(sessionId, {
      id: 'dep-parent',
      subject: 'Parent for dep test',
      description: 'Parent',
      status: 'pending',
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

    // Create children that depend on parent
    await registry.execute('task_create_batch', {
      tasks: [
        { id: 'dep-child-a', subject: 'Child A', description: 'Child of parent', blockedBy: ['dep-parent'] },
        { id: 'dep-child-b', subject: 'Child B', description: 'Child of parent', blockedBy: ['dep-parent'] },
      ],
    }, toolCtx)

    // Verify parent's dependents were rebuilt
    const { readTask } = await import('../../src/tasks/store.js')
    const parent = await readTask(sessionId, 'dep-parent')
    assert.ok(parent!.dependents.includes('dep-child-a'))
    assert.ok(parent!.dependents.includes('dep-child-b'))
  })

  it('task_update blockedBy rebuilds dependents', async () => {
    const registry = makeRegistry(sessionId)

    // Three tasks: base, old-dep, new-dep
    await writeTask(sessionId, {
      id: 'rebuild-base',
      subject: 'Base',
      description: 'Base task',
      status: 'pending',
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
      id: 'rebuild-old',
      subject: 'Old dep',
      description: 'Old',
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
    })

    await writeTask(sessionId, {
      id: 'rebuild-moving',
      subject: 'Moving task',
      description: 'Changes dependency',
      status: 'pending',
      blockedBy: ['rebuild-old'],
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

    // Manually rebuild so old has correct dependents
    await rebuildDependents(sessionId)

    // Move dependency from rebuild-old to rebuild-base
    await registry.execute('task_update', {
      id: 'rebuild-moving',
      blockedBy: ['rebuild-base'],
    }, toolCtx)

    const { readTask } = await import('../../src/tasks/store.js')

    // Old dependency should no longer have rebuild-moving as dependent
    const oldDep = await readTask(sessionId, 'rebuild-old')
    assert.ok(!oldDep!.dependents.includes('rebuild-moving'))

    // New dependency should have rebuild-moving as dependent
    const base = await readTask(sessionId, 'rebuild-base')
    assert.ok(base!.dependents.includes('rebuild-moving'))
  })
})

describe('BackgroundRegistry abortController preservation', () => {
  it('register preserves abortController from existing entry', async () => {
    const { backgroundRegistry } = await import('../../src/subagents/background-registry.js')
    const agentId = `abort-test-${randomUUID().slice(0, 8)}`
    const ac = new AbortController()

    // Scheduler registers with abortController
    backgroundRegistry.register({
      agentId,
      sessionId: 'test-abort',
      description: 'Test abort',
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      status: 'running',
      startedAt: Date.now(),
      abortController: ac,
    })

    // Runtime re-registers without abortController
    backgroundRegistry.register({
      agentId,
      sessionId: 'test-abort',
      description: 'Test abort',
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      status: 'running',
      startedAt: Date.now(),
    })

    const entry = backgroundRegistry.get(agentId)
    assert.ok(entry!.abortController)
    // The abortController should be the original one
    assert.equal(entry!.abortController, ac)

    backgroundRegistry.remove(agentId)
  })

  it('abortTask aborts via preserved abortController', async () => {
    const { backgroundRegistry } = await import('../../src/subagents/background-registry.js')
    const agentId = `abort-exec-${randomUUID().slice(0, 8)}`
    const ac = new AbortController()

    backgroundRegistry.register({
      agentId,
      sessionId: 'test-abort-exec',
      description: 'Test abort exec',
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      status: 'running',
      startedAt: Date.now(),
      abortController: ac,
    })

    // Re-register (simulating runtime) without abortController
    backgroundRegistry.register({
      agentId,
      sessionId: 'test-abort-exec',
      description: 'Test abort exec',
      subagentType: 'implementation' as const,
      permissionMode: 'acceptEdits' as const,
      status: 'running',
      startedAt: Date.now(),
    })

    backgroundRegistry.abortTask(agentId)
    assert.equal(ac.signal.aborted, true)

    backgroundRegistry.remove(agentId)
  })
})
