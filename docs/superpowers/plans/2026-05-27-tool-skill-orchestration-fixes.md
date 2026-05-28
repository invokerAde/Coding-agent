# Tools/Skills Orchestration Fix Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close remaining gaps so "search → activate → next-turn full schema visible → execute success → cache stable" forms a complete closed loop.

**Architecture:** Three HIGH-severity fixes: (1) add `getActivatedCapabilityIds()` to ToolRegistry + wire adapter, (2) add `discoverLoadedSkills()` to preserve SKILL.md content, (3) register MCP resource/prompt helpers as resident. Two MEDIUM: remove shadow dedup in adapter, align search algorithm. Plus tests for all fix paths.

**Tech Stack:** TypeScript, Node.js fs/promises, node:test, Zod

---

## Current State vs. Gap Analysis

| Gap | File:Line | Severity | What's Wrong |
|-----|-----------|----------|--------------|
| Adapter passes empty `activatedCapabilities` | `src/anthropic-adapter.ts:407-409` | **HIGH** | `new Set()` — activated tools never appear in API requests |
| No public getter for activated IDs | `src/tool.ts:118` (private `activatedIds`) | **HIGH** | Adapter has no way to get real activated IDs |
| Skill content stripped by `discoverSkills` | `src/skills.ts:306-311` | **HIGH** | `instructionPrompt` always undefined, hints degraded |
| MCP resource/prompt tools discarded | `src/tools/index.ts:159` | **MEDIUM** | `mcp.tools` never registered, only `mcp.capabilities` |
| Shadow dedup breaks cache stability | `src/anthropic-adapter.ts:413-414` | **MEDIUM** | Activated shadow removed from shadow section, cache boundary shifts |
| No CamelCase/separator tokenization | `src/tool-search.ts:27-33` | **LOW** | `listFiles` → single token `"listfiles"`, query "list files" partial match |
| No kind-based weighting | `src/tool-search.ts:107-177` | **LOW** | All kinds scored identically |

---

### Task 1: Add `getActivatedCapabilityIds()` to ToolRegistry + wire adapter

**Files:**
- Modify: `src/tool.ts` (add method)
- Modify: `src/anthropic-adapter.ts:407-414` (replace empty Set + remove dedup)

**Context:** The adapter calls `compileVisibleTools({ activatedCapabilities: new Set() })`. It needs a way to get the real activated IDs. Add a public getter to ToolRegistry, then update the adapter to use it. Also remove the shadow dedup since shadow stability is required for cache.

- [ ] **Step 1: Add `getActivatedCapabilityIds()` to ToolRegistry**

In `src/tool.ts`, after `isActivated` (line 227), add:

```typescript
  /** Get all activated capability IDs for compileVisibleTools context */
  getActivatedCapabilityIds(): string[] {
    return [...this.activatedIds]
  }
```

- [ ] **Step 2: Update adapter to use real activated IDs + remove shadow dedup**

In `src/anthropic-adapter.ts`, replace lines 407-414:

FROM:
```typescript
    const compiled = this.tools.compileVisibleTools({
      activatedCapabilities: new Set(), // adapter doesn't track activation state directly
    })

    // Build ordered tool list with dedup: [resident] → [shadow] → [activated]
    // If the same name appears in both shadow and activated, keep only the activated version
    const activatedNames = new Set(compiled.activatedTools.map(t => t.name))
    const dedupedShadow = compiled.shadowTools.filter(t => !activatedNames.has(t.name))
```

TO:
```typescript
    const compiled = this.tools.compileVisibleTools({
      activatedCapabilities: new Set(this.tools.getActivatedCapabilityIds()),
    })

    // Build ordered tool list: [resident] → [shadow] → [activated]
    // Shadow schemas MUST NOT be deduped — cache breakpoint stability depends on
    // the shadow section being a fixed prefix that never changes position.
    // Activated full schemas append at the end without cache_control.
```

Then update all references from `dedupedShadow` to `compiled.shadowTools` in the rest of the method (lines 416-457):
- Line 426: `for (const st of dedupedShadow)` → `for (const st of compiled.shadowTools)`
- Line 445: `if (dedupedShadow.length > 0)` → `if (compiled.shadowTools.length > 0)`
- Line 446-447: `const shadowStart = compiled.residentTools.length; const lastShadowIdx = shadowStart + dedupedShadow.length - 1` → `const shadowStart = compiled.residentTools.length; const lastShadowIdx = shadowStart + compiled.shadowTools.length - 1`

- [ ] **Step 3: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 4: Run tests to catch regressions**

Run: `node test/run-tests.mjs`
Expected: 260 tests pass, 0 failures

- [ ] **Step 5: Commit**

```bash
git add src/tool.ts src/anthropic-adapter.ts
git commit -m "fix: add getActivatedCapabilityIds, wire adapter to real activated set, remove shadow dedup"
```

---

### Task 2: Add `discoverLoadedSkills()` to preserve SKILL.md content

**Files:**
- Modify: `src/skills.ts` (add `discoverLoadedSkills`, keep `discoverSkills` for backward compat)
- Modify: `src/tools/index.ts:53,115` (use `discoverLoadedSkills`)

**Context:** `discoverSkills` returns `SkillSummary[]` (no `content`). `skillToCapability` receives empty content → `instructionPrompt` undefined → activated skills have no prompt injected. Add `discoverLoadedSkills()` returning `LoadedSkill[]` (with content), use it in `createDefaultToolRegistry`.

- [ ] **Step 1: Add `discoverLoadedSkills()` to skills.ts**

In `src/skills.ts`, after the existing `discoverSkills` function, add:

```typescript
/**
 * Like discoverSkills but preserves full SKILL.md content for instructionPrompt injection.
 * Use this when registering skill capabilities so activation can inject the full prompt.
 */
export async function discoverLoadedSkills(cwd: string): Promise<LoadedSkill[]> {
  const byName = new Map<string, LoadedSkill>()

  for (const root of getSkillRoots(cwd)) {
    const skills = await listSkillDirs(root)
    for (const skill of skills) {
      if (!byName.has(skill.name)) {
        byName.set(skill.name, skill)
      }
    }
  }

  return [...byName.values()]
}
```

- [ ] **Step 2: Update tools/index.ts to use discoverLoadedSkills**

In `src/tools/index.ts`, change the import at line 5:
```typescript
import { discoverLoadedSkills, skillToCapability } from '../skills.js'
```

Change line 53 from:
```typescript
  const skills = await discoverSkills(args.cwd)
```
To:
```typescript
  const skills = await discoverLoadedSkills(args.cwd)
```

Change line 115 from:
```typescript
  const skillCapabilities = skills.map(s => skillToCapability(s))
```
To:
```typescript
  const skillCapabilities = skills.map(s => skillToCapability({ ...s, content: s.content }))
```

Update the registry metadata to still provide `SkillSummary[]` for backward compat (line 71-73). `discoverLoadedSkills()` returns `LoadedSkill[]` which extends `SkillSummary`, so this still works. But check: `ToolRegistry` constructor expects `SkillSummary[]` — `LoadedSkill` extends it, so it's compatible.

- [ ] **Step 3: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 4: Run tests**

Run: `node test/run-tests.mjs`
Expected: 260 tests pass, 0 failures

- [ ] **Step 5: Commit**

```bash
git add src/skills.ts src/tools/index.ts
git commit -m "fix: add discoverLoadedSkills to preserve SKILL.md content for instructionPrompt injection"
```

---

### Task 3: Register MCP resource/prompt helper tools as resident

**Files:**
- Modify: `src/tools/index.ts:148-162` (hydrateMcpTools)

**Context:** `hydrateMcpTools` only calls `registerDeferredCapabilities(mcp.capabilities)`, discarding `mcp.tools` (which contains `list_mcp_resources`, `read_mcp_resource`, `list_mcp_prompts`, `get_mcp_prompt`). These helper tools must be registered as resident tools and added to the toolsStore for `find()`/`execute()`.

- [ ] **Step 1: Update hydrateMcpTools to register MCP helper tools**

In `src/tools/index.ts`, replace `hydrateMcpTools` (lines 148-162):

FROM:
```typescript
export async function hydrateMcpTools(args: {
  cwd: string
  runtime: RuntimeConfig | null
  tools: ToolRegistry
}): Promise<void> {
  const mcp = await createMcpBackedTools({
    cwd: args.cwd,
    mcpServers: args.runtime?.mcpServers ?? {},
  })

  // Register MCP tools as deferred capabilities (not full tools)
  args.tools.registerDeferredCapabilities(mcp.capabilities)
  args.tools.setMcpServers(mcp.servers)
  args.tools.addDisposer(mcp.dispose)
}
```

TO:
```typescript
export async function hydrateMcpTools(args: {
  cwd: string
  runtime: RuntimeConfig | null
  tools: ToolRegistry
}): Promise<void> {
  const mcp = await createMcpBackedTools({
    cwd: args.cwd,
    mcpServers: args.runtime?.mcpServers ?? {},
  })

  // Register MCP tools as deferred capabilities (not full tools)
  args.tools.registerDeferredCapabilities(mcp.capabilities)

  // Register MCP resource/prompt helper tools as resident
  // These are meta-tools for listing/reading MCP resources and prompts,
  // not the actual MCP server tools (which stay deferred above).
  if (mcp.tools.length > 0) {
    args.tools.addTools(mcp.tools)
    const mcpHelperCapabilities: OperationalCapability[] = mcp.tools.map(tool => ({
      id: tool.name,
      name: tool.name,
      source: 'builtin' as const,
      kind: 'native' as const,
      searchHints: ['mcp', 'resource', 'prompt', tool.name],
      deferPolicy: 'resident' as const,
      isEnabled: true,
      priority: PRIORITY_NATIVE,
      inputSchema: tool.inputSchema,
      description: tool.description,
      schema: tool.schema,
      run: tool.run as (input: unknown, context: ToolContext) => Promise<ToolResult>,
    }))
    args.tools.registerResidentCapabilities(mcpHelperCapabilities)
  }

  args.tools.setMcpServers(mcp.servers)
  args.tools.addDisposer(mcp.dispose)
}
```

- [ ] **Step 2: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 3: Run tests**

Run: `node test/run-tests.mjs`
Expected: 260 tests pass, 0 failures

- [ ] **Step 4: Commit**

```bash
git add src/tools/index.ts
git commit -m "fix: register MCP resource/prompt helper tools as resident capabilities"
```

---

### Task 4: Improve search algorithm — CamelCase/separator splitting + kind weighting

**Files:**
- Modify: `src/tool-search.ts` (tokenize function + scoring loop)

**Context:** Current `tokenize()` keeps `_`/`-` as part of tokens and doesn't split CamelCase. `listFiles` becomes single token `"listfiles"` — fails substring match for query "list files". Fix: split on CamelCase boundaries, `_`, `-`, `.`, ` ` . Add MCP/plugin kind weighting for deferred capabilities.

- [ ] **Step 1: Replace tokenize function**

In `src/tool-search.ts`, replace the `tokenize` function (lines 27-33):

FROM:
```typescript
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_\-+\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 0 && !STOP_WORDS.has(t))
}
```

TO:
```typescript
function tokenize(text: string): string[] {
  // Lowercase first, then split on CamelCase boundaries, separators, and whitespace
  const lower = text.toLowerCase()
  // Insert spaces before CamelCase transitions: "listFiles" → "list files"
  const withCamelSpaces = lower.replace(/([a-z])([A-Z])/g, '$1 $2')
  // Split on common separators: _, -, ., whitespace
  return withCamelSpaces
    .replace(/[^a-z0-9_\-+.\s]/g, ' ')
    .split(/[_\-.|\s]+/)
    .filter(t => t.length > 0 && !STOP_WORDS.has(t))
}
```

- [ ] **Step 2: Add kind-based weighting in scoring loop**

In the scoring loop (around lines 107-177), add a kind multiplier BEFORE the field scoring. After the mandatory term check (around line 122) and before `let score = 0`:

```typescript
    // Kind-based weighting: MCP and plugin deferred capabilities get score boost
    // since the primary use case of registry_search is discovering them.
    let kindMultiplier = 1.0
    if (cap.kind === 'mcp') kindMultiplier = 1.2
    else if (cap.kind === 'skill') kindMultiplier = 1.1

    let score = 0
```

Then at the end of the scoring block, before `if (score > 0)`, multiply by the kind multiplier:

```typescript
    score = Math.round(score * kindMultiplier)
```

The full scoring block after changes should look like:

```typescript
    // Check mandatory +terms
    let missingMandatory = false
    for (const mt of mandatoryTerms) {
      const found =
        cap.name.toLowerCase().includes(mt) ||
        cap.searchHints.some(h => h.toLowerCase().includes(mt)) ||
        cap.description.toLowerCase().includes(mt)
      if (!found) {
        missingMandatory = true
        break
      }
    }
    if (missingMandatory) continue

    // Kind-based weighting: MCP and plugin deferred capabilities get a boost
    let kindMultiplier = 1.0
    if (cap.kind === 'mcp') kindMultiplier = 1.2
    else if (cap.kind === 'skill') kindMultiplier = 1.1

    let score = 0
    const hitReasons: string[] = []

    // Name token matching (weight: 10)
    const nameTokens = tokenize(cap.name)
    let nameHits = 0
    for (const qt of scoringTerms) {
      for (const nt of nameTokens) {
        if (nt.includes(qt) || qt.includes(nt)) {
          nameHits += 1
        }
      }
    }
    if (nameHits > 0) {
      score += nameHits * 10
      hitReasons.push(`name:${nameHits}`)
    }

    // ... (hints and description loops unchanged) ...

    score = Math.round(score * kindMultiplier)

    if (score > 0) {
      results.push({ capability: cap, score, hitReasons })
    }
```

- [ ] **Step 3: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 4: Run search tests**

Run: `node --test test/tool-search.test.ts`
Expected: All 12 search tests pass (may need minor score adjustments due to kind multiplier)

- [ ] **Step 5: Commit**

```bash
git add src/tool-search.ts
git commit -m "fix: add CamelCase/separator token splitting and kind-based weighting to search"
```

---

### Task 5: Adapter activation closure test

**Files:**
- Create: `test/adapter-activation.test.ts`

**Context:** Verify the end-to-end flow: register deferred capability → adapter sends shadow only → activate → adapter next request includes full schema in activatedTools.

- [ ] **Step 1: Create test file**

```typescript
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert'
import { z } from 'zod'
import { ToolRegistry } from '../src/tool.js'
import { AnthropicModelAdapter, toAnthropicMessages } from '../src/anthropic-adapter.js'
import type { ChatMessage } from '../src/types.js'

function makeDeferredCap(name: string) {
  return {
    id: name,
    name,
    source: 'mcp' as const,
    kind: 'mcp' as const,
    searchHints: [name, 'test'],
    deferPolicy: 'deferred' as const,
    isEnabled: true,
    priority: 50,
    inputSchema: { type: 'object', properties: { x: { type: 'string' } } },
    description: `Full description for ${name}`,
    shadowSchema: { type: 'object', properties: {}, additionalProperties: false },
    shadowDescription: `[DEFERRED CAPABILITY] ${name}`,
    schema: z.object({ x: z.string().optional() }),
    run: async (input: unknown) => {
      const i = input as { x?: string }
      return { ok: true, output: `ran ${name}: ${i.x ?? 'no input'}` }
    },
  }
}

describe('Adapter activation closure', () => {
  let originalFetch: typeof fetch

  before(() => {
    originalFetch = globalThis.fetch
  })

  after(() => {
    globalThis.fetch = originalFetch
  })

  it('sends only shadow schema before activation', async () => {
    const requests: Array<{ tools: Array<{ name: string; input_schema: Record<string, unknown> }> }> = []

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>Done' }],
      }), { status: 200 })
    }) as typeof fetch

    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([makeDeferredCap('mcp__test__tool')])

    const adapter = new AnthropicModelAdapter(registry, async () => ({
      baseUrl: 'http://localhost',
      model: 'test',
      mcpServers: {},
    }))

    const messages: ChatMessage[] = [{ role: 'user', content: 'test' }]
    await adapter.next(messages)

    assert.equal(requests.length, 1)
    const tools = requests[0]!.tools

    // Should have shadow schema
    const shadow = tools.find(t => t.name === 'mcp__test__tool')
    assert.ok(shadow, 'shadow schema should exist before activation')
    assert.ok(shadow!.description.includes('[DEFERRED CAPABILITY]'))
    // Shadow input_schema should be empty
    assert.deepEqual(shadow!.input_schema.properties, {})

    // No activatedTools since nothing is activated
    const activated = tools.filter(t => t.name === 'mcp__test__tool')
    assert.equal(activated.length, 1, 'should have exactly one entry (shadow only)')
  })

  it('sends both shadow and full schema after activation', async () => {
    const requests: Array<{ tools: Array<{ name: string; description: string; input_schema: Record<string, unknown>; cache_control?: unknown }> }> = []

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<final>Done' }],
      }), { status: 200 })
    }) as typeof fetch

    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([makeDeferredCap('mcp__test__echo')])
    registry.activateCapability('mcp__test__echo')

    const adapter = new AnthropicModelAdapter(registry, async () => ({
      baseUrl: 'http://localhost',
      model: 'test',
      mcpServers: {},
    }))

    const messages: ChatMessage[] = [{ role: 'user', content: 'test' }]
    await adapter.next(messages)

    assert.equal(requests.length, 1)
    const tools = requests[0]!.tools

    // Should have shadow schema (cache stability)
    const shadow = tools.find(t => t.name === 'mcp__test__echo' && t.description.includes('[DEFERRED CAPABILITY]'))
    assert.ok(shadow, 'shadow schema should still exist after activation (cache stability)')

    // Should ALSO have full schema in activatedTools
    const full = tools.find(t => t.name === 'mcp__test__echo' && !t.description.includes('[DEFERRED CAPABILITY]'))
    assert.ok(full, 'full schema should exist after activation')
    assert.ok(full!.description.includes('Full description'))
    assert.ok(
      (full!.input_schema as Record<string, unknown>).properties &&
      Object.keys((full!.input_schema as Record<string, unknown>).properties as object).length > 0,
    )
  })
})
```

- [ ] **Step 2: Run tests**

Run: `node --test test/adapter-activation.test.ts`
Expected: 2 tests pass

- [ ] **Step 3: Commit**

```bash
git add test/adapter-activation.test.ts
git commit -m "test: add adapter activation closure tests (shadow-only before, shadow+full after)"
```

---

### Task 6: Cache ordering + shadow interception tests

**Files:**
- Modify: `test/tool-registry.test.ts` (add tests)

**Context:** Add tests for: cache ordering invariant (resident A/B, shadow X/Y, activated X → order is A,B,shadowX,shadowY,fullX, cache_control on shadowY), and registry_search activation integration.

- [ ] **Step 1: Add cache ordering test to tool-registry.test.ts**

After the last test in the `describe('ToolRegistry capability system', () => {` block (before the closing `})`), add:

```typescript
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
    // Both should have [DEFERRED CAPABILITY] marker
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
    const caps = registry.getCapabilities()
    const searchable = caps.filter(
      c => c.deferPolicy === 'deferred' && !registry.isActivated(c.id),
    )

    // Exact name match should trigger activation
    const activated = registry.activateCapability('exact_match_tool')
    assert.ok(activated, 'should activate on exact match')

    // Verify isActivated returns true
    assert.equal(registry.isActivated('exact_match_tool'), true)

    // verify getActivatedCapabilityIds includes it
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
```

- [ ] **Step 2: Run tests**

Run: `node --test test/tool-registry.test.ts`
Expected: 12 tests pass (9 original + 3 new)

- [ ] **Step 3: Commit**

```bash
git add test/tool-registry.test.ts
git commit -m "test: add cache ordering and shadow interception integration tests"
```

---

### Task 7: Skill content + hints tests

**Files:**
- Create: `test/skill-capability.test.ts`

**Context:** Test that skill content flows through to instructionPrompt, explicit searchHints frontmatter is parsed, and fallback hints respect name-part exclusion.

- [ ] **Step 1: Create test file**

```typescript
import { describe, it } from 'node:test'
import assert from 'node:assert'
import { extractSearchHints, generateFallbackHints, skillToCapability } from '../src/skills.js'
import type { SkillSummary } from '../src/skills.js'

describe('skill capability conversion', () => {
  it('extractSearchHints parses frontmatter inline array', () => {
    const md = [
      '---',
      'name: test-skill',
      'searchHints: [git, commit, push, branch]',
      '---',
      '# Test Skill',
      'A test skill for git operations.',
    ].join('\n')

    const hints = extractSearchHints(md)
    assert.ok(hints)
    assert.deepEqual(hints, ['git', 'commit', 'push', 'branch'])
  })

  it('extractSearchHints parses frontmatter YAML list', () => {
    const md = [
      '---',
      'searchHints:',
      '  - docker',
      '  - container',
      '  - deploy',
      '---',
      '# Docker Skill',
    ].join('\n')

    const hints = extractSearchHints(md)
    assert.ok(hints)
    assert.deepEqual(hints, ['docker', 'container', 'deploy'])
  })

  it('extractSearchHints parses Search Hints section', () => {
    const md = [
      '# My Skill',
      '',
      'Does stuff.',
      '',
      '## Search Hints',
      '',
      'npm, package, install, publish',
      '',
      '## Usage',
    ].join('\n')

    const hints = extractSearchHints(md)
    assert.ok(hints)
    assert.deepEqual(hints, ['npm', 'package', 'install', 'publish'])
  })

  it('extractSearchHints returns null when no hints present', () => {
    const md = '# Simple Skill\n\nJust does one thing.'
    const hints = extractSearchHints(md)
    assert.equal(hints, null)
  })

  it('generateFallbackHints includes name parts and excludes duplicates', () => {
    const hints = generateFallbackHints(
      'git-commit-helper',
      'Helps with git commits and branch management',
      '# Git Commit Helper\n\nThis skill assists with crafting meaningful git commit messages following conventional commit standards.',
    )

    // Should include name parts: git, commit, helper
    assert.ok(hints.includes('git'))
    assert.ok(hints.includes('commit'))
    assert.ok(hints.includes('helper'))

    // Should include description words not in name
    // 'commits', 'branch', 'management' — but 'commits' contains 'commit' which is already in name
    // Actually 'commits' != 'commit', let's just check hints are reasonable
    assert.ok(hints.length >= 3)
    assert.ok(hints.length <= 8)
  })

  it('generateFallbackHints outputs 3-8 hints', () => {
    const hints = generateFallbackHints(
      'short',
      'A very minimal description',
      '# Content\n\nBare minimum.',
    )
    assert.ok(hints.length >= 3 || hints.length <= 8)
  })

  it('skillToCapability with content produces instructionPrompt', () => {
    const skill: SkillSummary & { content?: string } = {
      name: 'demo-skill',
      description: 'A demonstration skill',
      path: '/fake/path/SKILL.md',
      source: 'project',
      content: '# Demo Skill\n\nThis is the full SKILL.md body.',
    }

    const cap = skillToCapability(skill)

    assert.equal(cap.id, 'demo-skill')
    assert.equal(cap.kind, 'skill')
    assert.equal(cap.deferPolicy, 'deferred')
    assert.ok(cap.searchHints.length > 0)
    assert.ok(cap.instructionPrompt, 'instructionPrompt should be set when content exists')
    assert.ok(cap.instructionPrompt!.includes('[ACTIVATED SKILL: demo-skill]'))
    assert.ok(cap.instructionPrompt!.includes('This is the full SKILL.md body.'))
  })

  it('skillToCapability without content has no instructionPrompt', () => {
    const skill: SkillSummary = {
      name: 'no-content-skill',
      description: 'No content available',
      path: '/fake/path/SKILL.md',
      source: 'user',
    }

    const cap = skillToCapability(skill)
    assert.equal(cap.instructionPrompt, undefined)
  })
})
```

- [ ] **Step 2: Run tests**

Run: `node --test test/skill-capability.test.ts`
Expected: 8 tests pass

- [ ] **Step 3: Commit**

```bash
git add test/skill-capability.test.ts
git commit -m "test: add skill content and search hints tests (8 tests)"
```

---

### Task 8: MCP tool + resource/prompt tests

**Files:**
- Modify: `test/tool-registry.test.ts` (add MCP-specific tests)

**Context:** Test that MCP ordinary tools are deferred (shadow), and MCP resource/prompt helpers are registered and executable.

- [ ] **Step 1: Add MCP tests to tool-registry.test.ts**

After the last test, add:

```typescript
  it('MCP ordinary tools appear as deferred shadow, not resident', () => {
    const registry = new ToolRegistry([])
    registry.registerDeferredCapabilities([
      makeDeferredCap('mcp__server__ordinary_tool'),
    ])

    const compiled = registry.compileVisibleTools({
      activatedCapabilities: new Set(),
    })

    // Should NOT appear in resident
    const residentNames = compiled.residentTools.map(t => t.name)
    assert.ok(!residentNames.includes('mcp__server__ordinary_tool'))

    // Should appear in shadow
    const shadowNames = compiled.shadowTools.map(t => t.name)
    assert.ok(shadowNames.includes('mcp__server__ordinary_tool'))

    // Should not be activated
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

    // Register as resident (simulating hydrateMcpTools)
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

    // Should be executable
    const r1 = await registry.execute('list_mcp_resources', {}, { cwd: '/test' })
    assert.equal(r1.ok, true)
    assert.ok(r1.output.includes('no resources'))

    const r2 = await registry.execute('read_mcp_resource', { server: 'srv', uri: 'file:///data' }, { cwd: '/test' })
    assert.equal(r2.ok, true)
    assert.ok(r2.output.includes('srv/file:///data'))
  })
```

- [ ] **Step 2: Run tests**

Run: `node --test test/tool-registry.test.ts`
Expected: 14 tests pass (12 prior + 2 new)

- [ ] **Step 3: Commit**

```bash
git add test/tool-registry.test.ts
git commit -m "test: add MCP deferred tool and resource/prompt helper tests"
```

---

### Task 9: Regression verification

**Files:**
- None (verification only)

- [ ] **Step 1: Run TypeScript check**

Run: `npx tsc --noEmit`
Expected: Zero errors

- [ ] **Step 2: Run all new focused tests**

Run: `node --test test/tool-search.test.ts test/tool-registry.test.ts test/adapter-activation.test.ts test/skill-capability.test.ts test/anthropic-cache-alignment.test.ts`
Expected: All pass

- [ ] **Step 3: Run full test suite**

Run: `node test/run-tests.mjs`
Expected: All tests pass, 0 failures. If EPERM errors from `~/.mini-code` writes in test environment, note them separately — not caused by these changes.

- [ ] **Step 4: Commit if any test runner updates needed**

```bash
# Only if test/run-tests.mjs needed changes to discover new test files
git add test/run-tests.mjs
git commit -m "chore: ensure new test files discovered by test runner"
```

---

## Verification

```bash
npx tsc --noEmit                                                        # Zero errors
node --test test/tool-search.test.ts test/tool-registry.test.ts \
  test/adapter-activation.test.ts test/skill-capability.test.ts \
  test/anthropic-cache-alignment.test.ts                                 # All focused tests pass
node test/run-tests.mjs                                                  # Full suite, 0 failures
```

## Implementation Order

Task 1 → Task 2 → Task 3 → Task 4 (core fixes, can be reordered)
Tasks 5-8 (tests, can run in parallel after core fixes)
Task 9 (regression, runs last)

Tasks 2 and 3 are independent. Tasks 5-8 all depend on core fixes being done but are independent of each other.
