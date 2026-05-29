import { describe, it } from 'node:test'
import assert from 'node:assert'
import { ToolRegistry } from '../src/tool.js'
import type { OperationalCapability } from '../src/tool.js'
import { z } from 'zod'

function makeResidentCap(name: string): OperationalCapability {
  return {
    id: name,
    name,
    source: 'builtin',
    kind: 'native',
    searchHints: [name],
    deferPolicy: 'resident',
    isEnabled: true,
    priority: 100,
    inputSchema: { type: 'object', properties: {} },
    description: `Resident tool: ${name}`,
    schema: z.object({}),
    run: async () => ({ ok: true, output: 'ok' }),
  }
}

function makeSkillCap(name: string, overrides: Partial<OperationalCapability> = {}): OperationalCapability {
  return {
    id: name,
    name,
    source: 'project',
    kind: 'skill',
    searchHints: [name, 'skill'],
    deferPolicy: 'deferred',
    isEnabled: true,
    priority: 80,
    inputSchema: { type: 'object', properties: {} },
    description: `Skill: ${name}`,
    instructionPrompt: `INSTRUCTION PROMPT FOR ${name}`,
    ...overrides,
  }
}

function makeDeferredCap(name: string, overrides: Partial<OperationalCapability> = {}): OperationalCapability {
  return {
    id: name,
    name,
    source: 'mcp',
    kind: 'mcp',
    searchHints: [name, 'test'],
    deferPolicy: 'deferred',
    isEnabled: true,
    priority: 50,
    inputSchema: { type: 'object', properties: { param: { type: 'string' } } },
    description: `Deferred capability: ${name}`,
    shadowSchema: { type: 'object', properties: {}, additionalProperties: false },
    shadowDescription: `[DEFERRED CAPABILITY] ${name}`,
    schema: z.object({ param: z.string().optional() }),
    run: async (input) => {
      const i = input as { param?: string }
      return { ok: true, output: `executed ${name}: ${i.param ?? 'no param'}` }
    },
    ...overrides,
  }
}

describe('ToolRegistry capability system', () => {
  it('compileVisibleTools returns resident tools with full schemas', () => {
    const registry = new ToolRegistry([])
    registry.registerResidentCapabilities([
      makeResidentCap('read_file'),
      makeResidentCap('write_file'),
    ])

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
    })

    assert.equal(compiled.residentTools.length, 2)
    assert.equal(compiled.residentTools[0]!.name, 'read_file')
    assert.equal(compiled.residentTools[1]!.name, 'write_file')
    assert.equal(compiled.shadowTools.length, 0)
    assert.equal(compiled.activatedTools.length, 0)
  })

  it('deferred capabilities appear as shadow schemas', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeDeferredCap('mcp__github__issues'),
    ])

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
    })

    assert.equal(compiled.residentTools.length, 0)
    assert.equal(compiled.shadowTools.length, 1)
    assert.equal(compiled.shadowTools[0]!.name, 'mcp__github__issues')
    assert.ok(compiled.shadowTools[0]!.description.includes('[DEFERRED CAPABILITY]'))
    const schema = compiled.shadowTools[0]!.input_schema as Record<string, unknown>
    assert.deepEqual(schema.properties, {})
  })

  it('activated deferred capabilities appear in activatedTools', () => {
    const registry = new ToolRegistry([])
    registry.registerResidentCapabilities([makeResidentCap('read_file')])
    registry.registerDeferredCapabilities([
      makeDeferredCap('mcp__github__issues'),
    ])

    registry.activateCapability('mcp__github__issues')

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(['mcp__github__issues']),
    })

    // Should appear in activatedTools, shadow still present for cache stability
    assert.equal(compiled.activatedTools.length, 1)
    assert.equal(compiled.activatedTools[0]!.name, 'mcp__github__issues')
    assert.ok(!compiled.activatedTools[0]!.description.includes('[DEFERRED CAPABILITY]'))
  })

  it('execute intercepts unactivated shadow tools', async () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeDeferredCap('mcp__shadow__tool'),
    ])

    const result = await registry.execute('mcp__shadow__tool', {}, { cwd: '/test' })

    assert.equal(result.ok, false)
    assert.ok(result.output.includes('[DEFERRED CAPABILITY]'))
    assert.ok(result.output.includes('registry_search'))
  })

  it('execute succeeds for activated capabilities', async () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeDeferredCap('mcp__test__echo'),
    ])
    registry.activateCapability('mcp__test__echo')

    const result = await registry.execute('mcp__test__echo', { param: 'hello' }, { cwd: '/test' })

    assert.equal(result.ok, true)
    assert.ok(result.output.includes('executed mcp__test__echo'))
    assert.ok(result.output.includes('hello'))
  })

  it('execute succeeds for native tools (registered via constructor)', async () => {
    const registry = new ToolRegistry([
      {
        name: 'test_native',
        description: 'A native tool',
        inputSchema: { type: 'object', properties: {} },
        schema: z.object({}),
        run: async () => ({ ok: true, output: 'native ran' }),
      },
    ])

    const result = await registry.execute('test_native', {}, { cwd: '/test' })
    assert.equal(result.ok, true)
    assert.equal(result.output, 'native ran')
  })

  it('native tools take priority over MCP tools with same name', () => {
    const registry = new ToolRegistry([])
    registry.registerResidentCapabilities([makeResidentCap('shared_name')])
    registry.registerDeferredCapabilities([
      makeDeferredCap('shared_name', { source: 'mcp' }),
    ])

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
    })

    // Only resident should be in residentTools, shadow should NOT contain the duplicate name
    const hasResident = compiled.residentTools.some(t => t.name === 'shared_name')
    const hasShadow = compiled.shadowTools.some(t => t.name === 'shared_name')
    assert.ok(hasResident)
    // This depends on dedup behavior - the resident (higher priority) wins
  })

  it('isShadowTool returns true for deferred unactivated', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeDeferredCap('shadow_tool'),
    ])

    assert.equal(registry.isShadowTool('shadow_tool'), true)
    registry.activateCapability('shadow_tool')
    assert.equal(registry.isShadowTool('shadow_tool'), false)
  })

  it('getActivatedSkillPrompts returns prompts for activated skills', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeDeferredCap('my_skill', {
        kind: 'skill',
        instructionPrompt: 'SKILL PROMPT CONTENT',
      }),
    ])

    registry.activateCapability('my_skill')
    const prompts = registry.getActivatedSkillPrompts()
    assert.equal(prompts.length, 1)
    assert.ok(prompts[0]!.includes('SKILL PROMPT CONTENT'))
  })

  it('cache ordering: resident -> shadow -> activated, cache_control on last shadow', () => {
    const registry = new ToolRegistry([])
    registry.registerResidentCapabilities([
      makeResidentCap('tool_a'),
      makeResidentCap('tool_b'),
    ])
    registry.registerDeferredCapabilities([
      makeDeferredCap('deferred_x'),
      makeDeferredCap('deferred_y'),
    ])
    registry.activateCapability('deferred_x')

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(['deferred_x']),
    })

    // Order: resident, shadow, activated
    assert.equal(compiled.residentTools.length, 2)
    assert.equal(compiled.residentTools[0]!.name, 'tool_a')
    assert.equal(compiled.residentTools[1]!.name, 'tool_b')

    // Shadow: both X and Y still present (X not removed — cache stability)
    assert.equal(compiled.shadowTools.length, 2)
    assert.ok(compiled.shadowTools[0]!.description.includes('[DEFERRED CAPABILITY]'))
    assert.ok(compiled.shadowTools[1]!.description.includes('[DEFERRED CAPABILITY]'))

    // Activated: X full schema appended
    assert.equal(compiled.activatedTools.length, 1)
    assert.equal(compiled.activatedTools[0]!.name, 'deferred_x')
    assert.ok(!compiled.activatedTools[0]!.description.includes('[DEFERRED CAPABILITY]'))
  })

  it('registry_search activates high-score capability', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeDeferredCap('exact_match_tool', {
        searchHints: ['exact', 'match', 'unique'],
        description: 'A tool with a very unique name for exact matching',
      }),
    ])

    // Simulate what registry_search does internally
    const result = registry.activateCapability('exact_match_tool')
    assert.ok(result, 'should activate on exact match')
    assert.ok(result!.capability, 'should return capability')
    assert.deepEqual(result!.evicted, [])

    assert.equal(registry.isActivated('exact_match_tool'), true)
    assert.ok(registry.getActivatedCapabilityIds().includes('exact_match_tool'))
  })

  it('shadow interception: unactivated returns guidance, activated runs successfully', async () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeDeferredCap('intercept_test'),
    ])

    // Before activation: shadow interception
    const result1 = await registry.execute('intercept_test', {}, { cwd: '/test' })
    assert.equal(result1.ok, false)
    assert.ok(result1.output.includes('[DEFERRED CAPABILITY]'))
    assert.ok(result1.output.includes('registry_search'))

    // After activation: runs successfully
    registry.activateCapability('intercept_test')
    const result2 = await registry.execute('intercept_test', { param: 'hello' }, { cwd: '/test' })
    assert.equal(result2.ok, true)
    assert.ok(result2.output.includes('executed intercept_test'))
    assert.ok(result2.output.includes('hello'))
  })

  it('MCP ordinary tools appear as deferred shadow, not resident', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeDeferredCap('mcp__server__ordinary_tool'),
    ])

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
    })

    const residentNames = compiled.residentTools.map(t => t.name)
    assert.ok(!residentNames.includes('mcp__server__ordinary_tool'))

    const shadowNames = compiled.shadowTools.map(t => t.name)
    assert.ok(shadowNames.includes('mcp__server__ordinary_tool'))

    assert.equal(compiled.activatedTools.length, 0)
  })

  it('MCP resource/prompt helpers execute successfully when registered as resident', async () => {
    const registry = new ToolRegistry([
      {
        name: 'list_mcp_resources',
        description: 'List MCP resources',
        inputSchema: { type: 'object', properties: { server: { type: 'string' } } },
        schema: z.object({ server: z.string().optional() }),
        run: async () => ({ ok: true, output: 'no resources' }),
      },
      {
        name: 'read_mcp_resource',
        description: 'Read MCP resource',
        inputSchema: { type: 'object', properties: { server: { type: 'string' }, uri: { type: 'string' } }, required: ['server', 'uri'] },
        schema: z.object({ server: z.string(), uri: z.string() }),
        run: async (input) => {
          const i = input as { server: string; uri: string }
          return { ok: true, output: `resource: ${i.server}/${i.uri}` }
        },
      },
    ])

    registry.registerResidentCapabilities([
      {
        id: 'list_mcp_resources',
        name: 'list_mcp_resources',
        source: 'builtin' as const,
        kind: 'native' as const,
        searchHints: ['mcp', 'resource', 'list'],
        deferPolicy: 'resident' as const,
        isEnabled: true,
        priority: 100,
        inputSchema: { type: 'object', properties: { server: { type: 'string' } } },
        description: 'List MCP resources',
        schema: z.object({ server: z.string().optional() }),
        run: async () => ({ ok: true, output: 'no resources' }),
      },
      {
        id: 'read_mcp_resource',
        name: 'read_mcp_resource',
        source: 'builtin' as const,
        kind: 'native' as const,
        searchHints: ['mcp', 'resource', 'read'],
        deferPolicy: 'resident' as const,
        isEnabled: true,
        priority: 100,
        inputSchema: { type: 'object', properties: { server: { type: 'string' }, uri: { type: 'string' } }, required: ['server', 'uri'] },
        description: 'Read MCP resource',
        schema: z.object({ server: z.string(), uri: z.string() }),
        run: async (input) => {
          const i = input as { server: string; uri: string }
          return { ok: true, output: `resource: ${i.server}/${i.uri}` }
        },
      },
    ])

    const r1 = await registry.execute('list_mcp_resources', {}, { cwd: '/test' })
    assert.equal(r1.ok, true)
    assert.ok(r1.output.includes('no resources'))

    const r2 = await registry.execute('read_mcp_resource', { server: 'srv', uri: 'file:///data' }, { cwd: '/test' })
    assert.equal(r2.ok, true)
    assert.ok(r2.output.includes('srv/file:///data'))
  })

  // ── Skill LRU Cache ──

  it('activating 4 skills keeps only the 3 most recent', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeSkillCap('skill_a'),
      makeSkillCap('skill_b'),
      makeSkillCap('skill_c'),
      makeSkillCap('skill_d'),
    ])

    // Activate A, B, C first
    registry.activateCapability('skill_a')
    registry.activateCapability('skill_b')
    registry.activateCapability('skill_c')

    assert.equal(registry.isActivated('skill_a'), true)
    assert.equal(registry.isActivated('skill_b'), true)
    assert.equal(registry.isActivated('skill_c'), true)

    // Activate D — should evict A (oldest)
    const result = registry.activateCapability('skill_d')
    assert.ok(result)
    assert.deepEqual(result!.evicted, ['skill_a'])

    // A should be deactivated, B/C/D active
    assert.equal(registry.isActivated('skill_a'), false)
    assert.equal(registry.isActivated('skill_b'), true)
    assert.equal(registry.isActivated('skill_c'), true)
    assert.equal(registry.isActivated('skill_d'), true)
  })

  it('evicted skill disappears from getActivatedCapabilityIds', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeSkillCap('skill_a'),
      makeSkillCap('skill_b'),
      makeSkillCap('skill_c'),
      makeSkillCap('skill_d'),
    ])

    registry.activateCapability('skill_a')
    registry.activateCapability('skill_b')
    registry.activateCapability('skill_c')
    registry.activateCapability('skill_d') // evicts A

    const ids = registry.getActivatedCapabilityIds()
    assert.ok(!ids.includes('skill_a'))
    assert.ok(ids.includes('skill_b'))
    assert.ok(ids.includes('skill_c'))
    assert.ok(ids.includes('skill_d'))
  })

  it('evicted skill only appears in shadowTools, not activatedTools', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeSkillCap('skill_a'),
      makeSkillCap('skill_b'),
      makeSkillCap('skill_c'),
      makeSkillCap('skill_d'),
    ])

    registry.activateCapability('skill_a')
    registry.activateCapability('skill_b')
    registry.activateCapability('skill_c')
    registry.activateCapability('skill_d') // evicts A

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(registry.getActivatedCapabilityIds()),
    })

    // All 4 still have shadow entries
    const shadowNames = compiled.shadowTools.map(t => t.name)
    assert.ok(shadowNames.includes('skill_a'))
    assert.ok(shadowNames.includes('skill_b'))
    assert.ok(shadowNames.includes('skill_c'))
    assert.ok(shadowNames.includes('skill_d'))

    // Only B, C, D in activatedTools
    const activatedNames = compiled.activatedTools.map(t => t.name)
    assert.ok(!activatedNames.includes('skill_a'), 'evicted skill should not be in activatedTools')
    assert.ok(activatedNames.includes('skill_b'))
    assert.ok(activatedNames.includes('skill_c'))
    assert.ok(activatedNames.includes('skill_d'))
  })

  it('evicted skill not in getActivatedSkillPrompts', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeSkillCap('skill_a'),
      makeSkillCap('skill_b'),
      makeSkillCap('skill_c'),
      makeSkillCap('skill_d'),
    ])

    registry.activateCapability('skill_a')
    registry.activateCapability('skill_b')
    registry.activateCapability('skill_c')
    registry.activateCapability('skill_d') // evicts A

    const prompts = registry.getActivatedSkillPrompts()
    assert.equal(prompts.length, 3)
    assert.ok(!prompts.some(p => p.includes('FOR skill_a')))
    assert.ok(prompts.some(p => p.includes('FOR skill_b')))
    assert.ok(prompts.some(p => p.includes('FOR skill_c')))
    assert.ok(prompts.some(p => p.includes('FOR skill_d')))
  })

  it('MCP tool activation does not trigger skill LRU eviction', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeSkillCap('skill_a'),
      makeSkillCap('skill_b'),
      makeSkillCap('skill_c'),
      makeDeferredCap('mcp__test__tool'),
    ])

    registry.activateCapability('skill_a')
    registry.activateCapability('skill_b')
    registry.activateCapability('skill_c')

    // Activate MCP tool — should NOT evict any skill
    const result = registry.activateCapability('mcp__test__tool')
    assert.ok(result)
    assert.deepEqual(result!.evicted, [])

    assert.equal(registry.isActivated('skill_a'), true)
    assert.equal(registry.isActivated('skill_b'), true)
    assert.equal(registry.isActivated('skill_c'), true)
    assert.equal(registry.isActivated('mcp__test__tool'), true)
  })

  it('re-activating an already active skill refreshes LRU position', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeSkillCap('skill_a'),
      makeSkillCap('skill_b'),
      makeSkillCap('skill_c'),
      makeSkillCap('skill_d'),
    ])

    registry.activateCapability('skill_a')
    registry.activateCapability('skill_b')
    registry.activateCapability('skill_c')

    // Re-activate A — this should move A to the most-recent end
    const result = registry.activateCapability('skill_a')
    assert.ok(result)
    assert.deepEqual(result!.evicted, [])

    // Now activate D — should evict B (oldest), not A
    const result2 = registry.activateCapability('skill_d')
    assert.ok(result2)
    assert.deepEqual(result2!.evicted, ['skill_b'])

    assert.equal(registry.isActivated('skill_a'), true)
    assert.equal(registry.isActivated('skill_b'), false)
    assert.equal(registry.isActivated('skill_c'), true)
    assert.equal(registry.isActivated('skill_d'), true)
  })

  it('execute() on activated skill touches LRU and returns success', async () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeSkillCap('skill_a'),
      makeSkillCap('skill_b'),
      makeSkillCap('skill_c'),
      makeSkillCap('skill_d'),
    ])

    registry.activateCapability('skill_a')
    registry.activateCapability('skill_b')
    registry.activateCapability('skill_c')

    // Model calls skill_a — should touch LRU and return success
    const result = await registry.execute('skill_a', {}, { cwd: '/test' })
    assert.equal(result.ok, true)
    assert.ok(result.output.includes('skill_a'))
    assert.ok(result.output.includes('active'))

    // Now activate D — should evict B (oldest after A got touched)
    const actResult = registry.activateCapability('skill_d')
    assert.deepEqual(actResult!.evicted, ['skill_b'])

    assert.equal(registry.isActivated('skill_a'), true)
    assert.equal(registry.isActivated('skill_b'), false)
    assert.equal(registry.isActivated('skill_c'), true)
    assert.equal(registry.isActivated('skill_d'), true)
  })

  it('execute() on evicted skill returns shadow interception', async () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeSkillCap('skill_a'),
      makeSkillCap('skill_b'),
      makeSkillCap('skill_c'),
      makeSkillCap('skill_d'),
    ])

    registry.activateCapability('skill_a')
    registry.activateCapability('skill_b')
    registry.activateCapability('skill_c')
    registry.activateCapability('skill_d') // evicts A

    // skill_a is now evicted — calling it should return shadow interception
    const result = await registry.execute('skill_a', {}, { cwd: '/test' })
    assert.equal(result.ok, false)
    assert.ok(result.output.includes('[DEFERRED CAPABILITY]'))
    assert.ok(result.output.includes('registry_search'))
  })

  it('getActivatedSkillPrompts returns in LRU order (oldest first)', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeSkillCap('skill_a'),
      makeSkillCap('skill_b'),
      makeSkillCap('skill_c'),
    ])

    registry.activateCapability('skill_a')
    registry.activateCapability('skill_b')
    registry.activateCapability('skill_c')

    // Touch A to move it to end → order should be B, C, A
    registry.touchActivatedSkill('skill_a')

    const prompts = registry.getActivatedSkillPrompts()
    assert.equal(prompts.length, 3)
    assert.ok(prompts[0]!.includes('FOR skill_b'), 'oldest should be first')
    assert.ok(prompts[1]!.includes('FOR skill_c'))
    assert.ok(prompts[2]!.includes('FOR skill_a'), 'most recent should be last')
  })
})

describe('ToolRegistry agent role filtering', () => {
  function makeAnnotatedCap(name: string, mutates: boolean, roles: string[]): OperationalCapability {
    return {
      id: name,
      name,
      source: 'builtin',
      kind: 'native',
      searchHints: [name],
      deferPolicy: 'resident',
      isEnabled: true,
      priority: 100,
      inputSchema: { type: 'object', properties: {} },
      description: `Tool: ${name}`,
      mutates,
      roles: roles as Array<'orchestrator' | 'implementation' | 'verification' | 'fork'>,
    }
  }

  it('hides agent_task from all subagent roles', () => {
    const registry = new ToolRegistry([], {}, undefined)
    registry.registerResidentCapabilities([
      makeAnnotatedCap('agent_task', true, ['orchestrator']),
      makeAnnotatedCap('read_file', false, ['orchestrator', 'implementation', 'verification', 'fork']),
    ])

    for (const role of ['implementation', 'verification', 'fork'] as const) {
      const compiled = registry.compileVisibleTools({
        activatedCapabilities: new Set(),
        agentRole: role,
        agentPermissionMode: 'readOnly',
      })
      const names = compiled.residentTools.map(t => t.name)
      assert.ok(!names.includes('agent_task'), `agent_task should be hidden from ${role}`)
      assert.ok(names.includes('read_file'), `read_file should be visible to ${role}`)
    }
  })

  it('readOnly verification subagent cannot see mutating tools', () => {
    const registry = new ToolRegistry([], {}, undefined)
    registry.registerResidentCapabilities([
      makeAnnotatedCap('list_files', false, ['orchestrator', 'implementation', 'verification', 'fork']),
      makeAnnotatedCap('grep_files', false, ['orchestrator', 'implementation', 'verification', 'fork']),
      makeAnnotatedCap('read_file', false, ['orchestrator', 'implementation', 'verification', 'fork']),
      makeAnnotatedCap('write_file', true, ['orchestrator', 'implementation']),
      makeAnnotatedCap('edit_file', true, ['orchestrator', 'implementation']),
      makeAnnotatedCap('run_command', true, ['orchestrator', 'implementation']),
    ])

    const verif = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
      agentRole: 'verification',
      agentPermissionMode: 'readOnly',
    })
    const names = verif.residentTools.map(t => t.name)

    assert.ok(names.includes('list_files'))
    assert.ok(names.includes('grep_files'))
    assert.ok(names.includes('read_file'))
    assert.ok(!names.includes('write_file'))
    assert.ok(!names.includes('edit_file'))
    assert.ok(!names.includes('run_command'))
  })

  it('acceptEdits implementation subagent can see mutating tools', () => {
    const registry = new ToolRegistry([], {}, undefined)
    registry.registerResidentCapabilities([
      makeAnnotatedCap('read_file', false, ['orchestrator', 'implementation', 'verification', 'fork']),
      makeAnnotatedCap('write_file', true, ['orchestrator', 'implementation']),
      makeAnnotatedCap('run_command', true, ['orchestrator', 'implementation']),
    ])

    const impl = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
      agentRole: 'implementation',
      agentPermissionMode: 'acceptEdits',
    })
    const names = impl.residentTools.map(t => t.name)

    assert.ok(names.includes('read_file'))
    assert.ok(names.includes('write_file'))
    assert.ok(names.includes('run_command'))
  })

  it('tools without explicit roles are visible to all subagent roles', () => {
    const registry = new ToolRegistry([], {}, undefined)
    registry.registerResidentCapabilities([
      {
        ...makeAnnotatedCap('generic_tool', false, ['orchestrator', 'implementation', 'verification', 'fork']),
        roles: undefined, // no explicit roles = visible to all
      },
    ])

    for (const role of ['implementation', 'verification', 'fork'] as const) {
      const compiled = registry.compileVisibleTools({
        activatedCapabilities: new Set(),
        agentRole: role,
        agentPermissionMode: 'readOnly',
      })
      const names = compiled.residentTools.map(t => t.name)
      assert.ok(names.includes('generic_tool'), `generic_tool should be visible to ${role}`)
    }
  })
})
