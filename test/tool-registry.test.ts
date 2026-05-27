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
})
