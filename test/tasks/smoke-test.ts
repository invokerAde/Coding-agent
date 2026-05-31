// Smoke test: full Task DAG + scheduler lifecycle in real workspace
// Run: npx tsx test/tasks/smoke-test.ts

import { mkdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const WORKSPACE = 'C:/Users/20450/Desktop/测试'
const sessionId = `smoke-${randomUUID().slice(0, 8)}`

async function main() {
  console.log('=== Task DAG Smoke Test ===\n')
  console.log(`Workspace: ${WORKSPACE}`)
  console.log(`Session:   ${sessionId}\n`)

  // 1. Set workspace root BEFORE importing store
  const store = await import('../../src/tasks/store.js')
  store.setStoreWorkspace(WORKSPACE)
  console.log('[1] Workspace root set to:', WORKSPACE)

  // 2. Create test files for subagents to work on
  const files = ['src/a.py', 'src/b.py', 'src/c.py']
  for (const f of files) {
    const fullPath = path.join(WORKSPACE, f)
    await mkdir(path.dirname(fullPath), { recursive: true })
    await writeFile(fullPath, `# ${f} - placeholder\nprint("hello from ${f}")\n`)
  }
  console.log('[2] Created test files:', files.join(', '))

  // 3. Create 3 independent ready tasks
  const now = new Date().toISOString()
  const taskDefs = [
    { id: 'task-001', subject: 'Edit src/a.py', description: 'Add docstring and main guard to src/a.py. Do NOT touch other files.', env: 'ISOLATED' as const, perm: 'acceptEdits' as const },
    { id: 'task-002', subject: 'Edit src/b.py', description: 'Add docstring and main guard to src/b.py. Do NOT touch other files.', env: 'ISOLATED' as const, perm: 'acceptEdits' as const },
    { id: 'task-003', subject: 'Edit src/c.py', description: 'Add docstring and main guard to src/c.py. Do NOT touch other files.', env: 'ISOLATED' as const, perm: 'acceptEdits' as const },
  ]

  for (const t of taskDefs) {
    await store.writeTask(sessionId, {
      id: t.id, subject: t.subject, description: t.description,
      status: 'ready', blockedBy: [], dependents: [],
      subagentType: 'implementation', permissionMode: t.perm,
      environmentStrategy: t.env, baseRef: 'HEAD',
      attempts: 0, maxAttempts: 1, createdAt: now, updatedAt: now,
    })
    await store.appendTaskEvent(sessionId, {
      timestamp: now, type: 'task_created', taskId: t.id,
      payload: { subject: t.subject, status: 'ready' },
    })
  }
  console.log('[3] Created 3 ready ISOLATED tasks\n')

  // 4. Verify workspace-local path
  const expectedDir = path.join(WORKSPACE, '.mini-code', 'tasks', sessionId)
  const { stat } = await import('node:fs/promises')
  const dirStat = await stat(expectedDir).catch(() => null)
  console.log(`[4] Workspace-local path: ${dirStat?.isDirectory() ? 'PASS' : 'FAIL'}`)

  // 5. List tasks
  const listed = await store.listTasks(sessionId)
  console.log(`[5] Listed ${listed.length} tasks:`)
  for (const t of listed) console.log(`    ${t.id}: [${t.status}] ${t.subject}`)

  // 6. Build tool registry and test
  const { ToolRegistry } = await import('../../src/tool.js')
  const { createTaskTools } = await import('../../src/tools/task-tools.js')

  const registry = new ToolRegistry([], {}, undefined)
  const toolDefs = createTaskTools({
    getSessionId: () => sessionId,
    getSchedulerCtx: () => ({ sessionId, cwd: WORKSPACE, modelAdapter: {} as any, tools: registry }),
  })
  for (const toolDef of toolDefs) {
    registry.registerResidentCapabilities([{
      id: toolDef.name, name: toolDef.name, description: toolDef.description,
      source: 'builtin' as const, kind: 'native' as const,
      searchHints: [toolDef.name], deferPolicy: 'resident' as const,
      isEnabled: true, priority: 100, inputSchema: toolDef.inputSchema,
      roles: ['orchestrator'] as any, mutates: true,
      run: toolDef.run as any,
    }])
  }

  // 6a. find()
  console.log(`\n[6a] registry.find('task_list'): ${registry.find('task_list') ? 'PASS' : 'FAIL'}`)

  // 6b. compileVisibleTools
  const compiled = registry.compileVisibleTools({ activatedCapabilities: new Set() })
  const toolNames = compiled.residentTools.map(t => t.name)
  const allVisible = ['task_create_batch','task_list','task_update','task_dispatch_ready'].every(n => toolNames.includes(n))
  console.log(`[6b] All task tools visible: ${allVisible ? 'PASS' : 'FAIL'}`)

  // 6c. execute task_list
  const listResult = await registry.execute('task_list', {}, { cwd: WORKSPACE })
  console.log(`[6c] task_list execute(): ${listResult.ok ? 'PASS' : 'FAIL'}`)
  console.log('    ' + listResult.output.split('\n').slice(0, 3).join('\n    '))

  // 6d. execute task_update — reject SHARED+acceptEdits
  const upd1 = await registry.execute('task_update', { id: 'task-001', environmentStrategy: 'SHARED' }, { cwd: WORKSPACE })
  console.log(`[6d] SHARED+acceptEdits rejection: ${!upd1.ok ? 'PASS (rejected)' : 'FAIL (unexpected OK)'}`)

  // 6e. execute task_update — allow SHARED+readOnly
  const upd2 = await registry.execute('task_update', { id: 'task-001', environmentStrategy: 'SHARED', permissionMode: 'readOnly' }, { cwd: WORKSPACE })
  console.log(`[6e] SHARED+readOnly update: ${upd2.ok ? 'PASS (accepted)' : `FAIL (${upd2.output})`}`)

  // 7. Rebuild dependents and verify
  await store.rebuildDependents(sessionId)
  const task003 = await store.readTask(sessionId, 'task-003')
  console.log(`[7] Dependents on task-003: "${task003?.dependents.join(',') || '(none)'}" (should be empty for independent tasks)`)

  // 8. Create dependent tasks and verify dependents propagation
  await store.writeTask(sessionId, {
    id: 'task-004', subject: 'Verify all files',
    description: 'Check that all src/*.py files have docstrings.',
    status: 'pending', blockedBy: ['task-001', 'task-002', 'task-003'], dependents: [],
    subagentType: 'verification', permissionMode: 'readOnly', environmentStrategy: 'SHARED',
    baseRef: 'HEAD', attempts: 0, maxAttempts: 1, createdAt: now, updatedAt: now,
  })
  await store.rebuildDependents(sessionId)
  const t1 = await store.readTask(sessionId, 'task-001')
  const t2 = await store.readTask(sessionId, 'task-002')
  const t3 = await store.readTask(sessionId, 'task-003')
  const t4 = await store.readTask(sessionId, 'task-004')
  console.log(`[8] Dependent chain:`)
  console.log(`    task-001 dependents: [${t1?.dependents.join(',')}] (expect: task-004)`)
  console.log(`    task-002 dependents: [${t2?.dependents.join(',')}] (expect: task-004)`)
  console.log(`    task-003 dependents: [${t3?.dependents.join(',')}] (expect: task-004)`)
  console.log(`    task-004 blockedBy: [${t4?.blockedBy.join(',')}] (expect: task-001,task-002,task-003)`)

  // 9. scanAndDispatch should find all 3 ready tasks
  const scheduler = await import('../../src/tasks/scheduler.js')
  const preScanTasks = await store.listTasks(sessionId)
  const readyCount = preScanTasks.filter(t => t.status === 'ready').length
  console.log(`\n[9] Ready tasks before scanAndDispatch: ${readyCount}`)

  // 10. Background registry test
  const bg = await import('../../src/subagents/background-registry.js')
  const agentId = 'test-agent-smoke'
  const ac = new AbortController()
  bg.backgroundRegistry.register({
    agentId, sessionId, description: 'smoke', subagentType: 'implementation',
    permissionMode: 'acceptEdits', status: 'running', startedAt: Date.now(), abortController: ac,
  })
  bg.backgroundRegistry.register({
    agentId, sessionId, description: 'smoke', subagentType: 'implementation',
    permissionMode: 'acceptEdits', status: 'running', startedAt: Date.now(),
  })
  const entry = bg.backgroundRegistry.get(agentId)
  console.log(`[10] AbortController preserved on re-registration: ${entry?.abortController === ac ? 'PASS' : 'FAIL'}`)
  bg.backgroundRegistry.abortTask(agentId)
  console.log(`     abortTask signal aborted: ${ac.signal.aborted ? 'PASS' : 'FAIL'}`)
  bg.backgroundRegistry.remove(agentId)

  // 11. Recovery test
  const { backgroundRegistry } = bg
  const activeIds = new Set(['active-agent-123'])
  await store.writeTask(sessionId, {
    id: 'running-task', subject: 'Running', description: 'Has active agent',
    status: 'in_progress', blockedBy: [], dependents: [],
    agentId: 'active-agent-123', subagentType: 'implementation', permissionMode: 'acceptEdits',
    environmentStrategy: 'ISOLATED', baseRef: 'HEAD',
    attempts: 0, maxAttempts: 1, createdAt: now, updatedAt: now,
  })
  const interrupted = await store.recoverInterruptedTasks(sessionId, { activeAgentIds: activeIds })
  const runningAfterRecovery = await store.readTask(sessionId, 'running-task')
  console.log(`[11] Recovery skips active agent: ${runningAfterRecovery?.status === 'in_progress' ? 'PASS' : 'FAIL'}`)

  // 12. blockDependents edge cases
  await store.writeTask(sessionId, {
    id: 'failed-parent', subject: 'Failed', description: 'Failed task',
    status: 'failed', blockedBy: [], dependents: [],
    subagentType: 'implementation', permissionMode: 'acceptEdits', environmentStrategy: 'ISOLATED',
    baseRef: 'HEAD', attempts: 1, maxAttempts: 1, createdAt: now, updatedAt: now,
  })
  await store.writeTask(sessionId, {
    id: 'pending-child', subject: 'Pending child', description: 'Should be blocked',
    status: 'pending', blockedBy: ['failed-parent'], dependents: [],
    subagentType: 'verification', permissionMode: 'readOnly', environmentStrategy: 'SHARED',
    baseRef: 'HEAD', attempts: 0, maxAttempts: 1, createdAt: now, updatedAt: now,
  })
  await store.blockDependents(sessionId, 'failed-parent')
  const blockedChild = await store.readTask(sessionId, 'pending-child')
  console.log(`[12] blockDependents: ${blockedChild?.status === 'blocked' ? 'PASS' : 'FAIL'}`)

  // 13. Clean up
  await rm(path.join(WORKSPACE, '.mini-code'), { recursive: true, force: true }).catch(() => {})
  console.log('\n[13] Cleaned up .mini-code/')

  console.log('\n=== Smoke test complete ===')
}

main().catch(err => {
  console.error('FAIL:', err)
  process.exit(1)
})
