# Fork Subagent 隐藏化与日志归位

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make fork subagents invisible to users by replacing `forkSession()` + `loadSession(forkId)` with a direct read-only parent session snapshot, eliminating spurious session files from `listSessions()`.

**Architecture:** The fix is surgical — only the fork branch in `runtime.ts` changes. Instead of creating a new session file via `forkSession()` then loading it, we directly call `loadSession(cwd, parentSessionId)` which already provides full DAG recovery (compact boundary, trunk tracing, sibling stitching, mid-turn continuation). No new session files, no `listSessions()` pollution. The `/fork` user command is untouched.

**Tech Stack:** TypeScript, existing session DAG infrastructure

---

### Task 1: Replace fork branch in runtime.ts

**Files:**
- Modify: `src/subagents/runtime.ts:100-108`

- [ ] **Step 1: Read the current fork branch code**

Read `src/subagents/runtime.ts` lines 100-108 to confirm the current code:
```typescript
    if (args.subagentType === 'fork') {
      const forkResult = await forkSession(args.cwd, args.parentSessionId)
      if (forkResult) {
        const loaded = await loadSession(args.cwd, forkResult.sessionId)
        if (loaded.ok) {
          sessionMessages = loaded.messages
        }
      }
    }
```

- [ ] **Step 2: Replace with direct parent session load**

Replace the above with:
```typescript
    if (args.subagentType === 'fork') {
      const loaded = await loadSession(args.cwd, args.parentSessionId)
      if (loaded.ok) {
        sessionMessages = loaded.messages
      }
    }
```

- [ ] **Step 3: Remove unused import of forkSession from runtime.ts**

Check the imports at the top of `src/subagents/runtime.ts`. Currently line 7:
```typescript
import { forkSession, loadSession } from '../session.js'
```
Change to:
```typescript
import { loadSession } from '../session.js'
```

- [ ] **Step 4: Verify compilation**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 5: Run existing tests**

Run: `node --import tsx --test test/subagent.test.ts`
Expected: All 48 tests pass.

- [ ] **Step 6: Commit**

```bash
git add src/subagents/runtime.ts
git commit -m "fix: fork subagent uses read-only parent session snapshot instead of creating new session file"
```

---

### Task 2: Add regression tests

**Files:**
- Modify: `test/subagent.test.ts` (add new test blocks at end)

- [ ] **Step 1: Add test — fork subagent does NOT create new session file**

Read the existing `test/subagent.test.ts` to understand current structure and imports, then add this test at the end of the file:

```typescript
describe('Fork subagent session isolation', () => {
  it('does not create a new session file in the project sessions directory', async () => {
    const { listSessions } = await import('../src/session.js')
    const { createSubagentRuntime } = await import('../src/subagents/runtime.js')
    const { ToolRegistry } = await import('../src/tool.js')

    // Count existing sessions
    const before = await listSessions(TEST_DIR)
    const beforeCount = before.length

    // Create a mock model
    const mockModel: import('../src/types.js').ModelAdapter = {
      async next(_messages) {
        return {
          type: 'assistant',
          content: 'Scope: fork test completed\n\nThe inherited context was verified.',
          kind: 'final',
        }
      },
    }

    const tools = new ToolRegistry([], {}, undefined)

    // Run a fork subagent
    const result = await createSubagentRuntime({
      subagentType: 'fork',
      permissionMode: 'readOnly',
      model: undefined,
      prompt: 'Check the inherited context',
      description: 'Verify fork isolation',
      runInBackground: false,
      parentSessionId: 'fork-test-session',
      cwd: TEST_DIR,
      modelAdapter: mockModel,
      tools,
    })

    assert.equal(result.taskNotification.status, 'completed')

    // Verify no new session file was created
    const after = await listSessions(TEST_DIR)
    assert.equal(after.length, beforeCount,
      'fork subagent should not create a new session file')
  })
})
```

- [ ] **Step 2: Run the new test**

Run: `node --import tsx --test --test-name-pattern="Fork subagent session isolation" test/subagent.test.ts`
Expected: 1 test passes.

- [ ] **Step 3: Run all subagent tests**

Run: `node --import tsx --test test/subagent.test.ts`
Expected: All 49 tests pass.

- [ ] **Step 4: Commit**

```bash
git add test/subagent.test.ts
git commit -m "test: verify fork subagent does not create new session file"
```

---

### Task 3: Full suite verification

**Files:**
- (None — verification only)

- [ ] **Step 1: Run full test suite**

Run: `node test/run-tests.mjs`
Expected: All tests pass, no regressions.

- [ ] **Step 2: Run type check**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 3: Verify `/fork` user command still works**

Search for `/fork` handler in `src/tty-app.ts` (around line 1093) — confirm it still calls `forkSession()` directly and is NOT affected by the runtime.ts change. The user `/fork` command and subagent fork are now separate code paths.

---

## Self-Review

**1. Spec coverage:**
- [x] fork subagent no longer calls `forkSession()` → Task 1
- [x] fork subagent uses read-only parent session snapshot → Task 1
- [x] No new session file created → Task 2 (test verifies this)
- [x] `/fork` user command preserved → Task 3 Step 3 (verification)
- [x] Side-chain logging still works → All existing tests pass (Task 3)

**2. Placeholder scan:** No TODOs, TBDs, or placeholders.

**3. Type consistency:** `loadSession()` return type (`LoadSessionResult`) has `.messages: ChatMessage[]` — consistent with the existing `sessionMessages` variable.
