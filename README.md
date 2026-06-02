# MiniCode

轻量级终端 AI 编码助手，基于 Model-Tool-Loop 架构，支持多轮对话、上下文压缩、DAG 会话图谱、Skills/Tools 双层编排和主从式 Agent 任务调度。

## 快速启动

```bash
# 安装依赖
cd mini-code
npm install
npm run install-local

# 运行安装后的命令：
minicode

# 开发运行（交互模式）
npm run dev
```

**常用命令**：

| 命令 | 说明 |
|------|------|
| `/help` | 查看所有命令 |
| `/status` | 查看模型配置和运行中的子代理 |
| `/compact` | 手动压缩上下文 |
| `/resume` | 恢复之前的会话 |
| `/fork <id>` | 分叉当前会话 |
| `/init` | 初始化项目 (.mini-code/, MINI.md) |
| `/abort <agent-id>` | 中止运行中的后台子代理 |
| `/exit` | 退出 |

---

## 1. Context 管理

### 分层上下文架构（L1-L4）

MiniCode 将上下文分为四层，静态 prompt 与动态运行时解耦，每次 turn 由 `compileContextRuntime()` 动态组装：

```
┌─────────────────────────────────────────┐
│ L1  Static Ledger                        │
│     系统身份、工具使用规则、反模式        │  ← 永久缓存 (Prompt Cache BP2)
├─────────────────────────────────────────┤
│ L2  Dynamic Environment                  │
│     cwd、platform、model、权限、MCP 状态  │  ← 每 turn 刷新
├─────────────────────────────────────────┤
│ L3  Ephemeral Knowledge                  │
│     项目规则 (MINI.md / .mini-code/rules/) │  ← 5 分钟 TTL 缓存 (Prompt Cache BP3)
├─────────────────────────────────────────┤
│ L4  Conversational Array                 │
│     user / assistant / tool_call / result │  ← 压缩唯一目标
└─────────────────────────────────────────┘
```

**核心文件**：`src/prompt.ts`（L1/L2 构建）、`src/context-compiler.ts`（四层组装）、`src/anthropic-adapter.ts`（cache_control 注入）

### 上下文压缩（"信息脱水 + 摘要生成 + 状态回灌"）

当 token 接近上下文窗口的 `autoCompactTrigger` 时，自动触发压缩流水线：

1. **脱水 (Dehydration)**：保留最近 4 轮完整对话；更早的工具结果替换为占位符
2. **LLM 摘要生成**：将脱水后的对话送给模型生成 `context_summary`；支持洋葱剥离 (PTL recovery) —— 若 prompt_too_long 则逐层丢弃最旧 20% 的消息重试（最多 3 次）
3. **状态回灌 (State Reinjection)**：从保留的尾部消息中提取当前计划、下一步、活跃文件（含内容片段）、工具状态，生成 `state_reinjection`
4. **DAG 链路重建**：压缩后写入 `context_summary` + `state_reinjection`，通过 `logicalParentUuid` 保持跨压缩边界的历史连续性

**熔断器**：连续 3 次压缩失败后打开，阻止每 turn 反复重试，须手动 `/compact` 重置。

**核心文件**：`src/compact/auto-compact-pipeline.ts`、`src/compact/constants.ts`

### Prompt Cache 断点复用

Anthropic API 的 `cache_control: { type: "ephemeral" }` 被注入到三个位置：
- **BP1**：工具定义的最后一个 shadow schema（缓存整个 Tools 块）
- **BP2**：L1 Static Ledger（系统身份始终缓存）
- **BP3**：L3 Ephemeral Knowledge（规则文件 5 分钟 TTL）

`stableJson()` 递归排序对象 key 以确保跨 turn 的确定性 cache key。

---

## 2. DAG 会话图谱

### 追加式 JSONL 持久化

会话数据以追加式 JSONL 文件存储：`~/.mini-code/projects/<项目>/<sessionId>.jsonl`

每条 Entry 包含 `uuid`、`parentUuid`、`logicalParentUuid`、`turnId`、`role` 等字段，形成有向无环图（DAG）：

```jsonl
{"entryKind":"message","uuid":"A","parentUuid":null,"turnId":"t1","role":"user","message":{...}}
{"entryKind":"message","uuid":"B","parentUuid":"A","turnId":"t2","role":"assistant","message":{...}}
{"entryKind":"message","uuid":"C","parentUuid":"B","turnId":"t2","role":"tool_call","message":{...}}
{"entryKind":"message","uuid":"D","parentUuid":"C","turnId":"t2","role":"tool_result","message":{...}}
```

### 两阶段恢复协议

会话加载采用两阶段协议，避免加载完整文件：

1. **边界扫描** (`scanResumeBoundary`) — 从文件末尾反向扫描 64KB，找到最近的压缩边界（`isCompactBoundary=true, parentUuid=null`）
2. **DAG 追踪** (`traceTrunk`) — 从活跃 tip 开始沿 `parentUuid` 链路重建主干消息，再缝合 (stitch) 同 turn 的分支消息（tool_call、tool_result、thinking blocks）

**链路愈合**：当 `parentUuid` 指向不存在的节点时（压缩截断后），沿 `logicalParentUuid` 向上查找合法的重连点（最多 5 跳）。

### 会话分叉与续写

- **Fork**：创建新会话文件，写入 `forkSourceSessionId` 元数据。不复制消息——通过 `loadForkAncestors()` 懒加载祖先会话的 DAG 快照，实现零拷贝分叉
- **Resume**：通过两阶段恢复重建完整对话，支持跨进程重启
- **Rename**：重写 session state 元数据
- **History**：`~/.mini-code/history.jsonl` 记录所有会话的标题摘要

**核心文件**：`src/session.ts`（DAG 持久化/恢复/fork） 、`src/history.ts`（会话列表）

---

## 3. Skills / Tools 双层编排

### 统一 Capability Registry

`ToolRegistry` 是核心编排引擎，管理两种能力策略：

| 策略 | 行为 | 适用 |
|------|------|------|
| **Resident** | 始终可见，包含完整 inputSchema | 11 个内置工具、`registry_search`、`agent_task`、task DAG 工具 |
| **Deferred** | 以 shadow schema 占位，按需激活 | Skills (SKILL.md)、MCP 工具、插件 |

**Shadow Schema**：延迟能力在工具列表中显示为占位条目 `[DEFERRED CAPABILITY] name (skill:user)`，附带空 schema。这保持了工具列表的 cache 稳定性，同时提示模型有可用的隐藏能力。

### 按需检索与 LRU 激活

```
模型看到 [DEFERRED CAPABILITY] → 调 registry_search
  → searchCapabilities() 整数评分：
      • 精确名称匹配 → 100 分（直接返回）
      • mcp__ 前缀 → 所有匹配结果按名排序
      • 名称 token 匹配：MCP +12/+6，其他 +10/+5
      • searchHints 词边界：+4/词
      • 描述匹配：+2/词
      • 动态阈值：scoringTerms × 12 × 0.8
  → 结果排序（分数 > 优先级 > 名称）
  → 单项结果自动激活，多项返回 Top-K
```

**LRU 缓存**：最多同时激活 3 个 Skill。超过限制时淘汰最久未用的，保持低 token 占用。

### 子代理的工具视图隔离

通过 Proxy 为子代理生成过滤后的工具视图：
- `agent_task` 对所有子代理不可见（禁止嵌套）
- `roles` 数组精确过滤
- `readOnly` 模式隐藏 `mutates: true` 的工具
- `acceptEdits` 模式允许文件写入并预授权 bash/sh/node

**核心文件**：`src/tool.ts`（ToolRegistry 能力注册/激活/LRU） 、`src/tools/index.ts`（启动注册） 、`src/skills.ts`（Skill 发现/转换） 、`src/tools/registry-search.ts`（搜索工具） 、`src/tool-search.ts`（评分引擎）

---

## 4. 主从式 Agent 编排

### 双路径子代理派发

MiniCode 提供两套独立的子代理派发路径：

| 路径 | 触发方式 | 适用场景 |
|------|----------|----------|
| **agent_task 工具** | 模型直接调用 `agent_task` | 单个子任务委派、临时 fork 会话 |
| **Task DAG 调度器** | `task_create_batch` 创建任务图 | 多步骤依赖任务、并发执行、worktree 隔离 |

### agent_task — 即席子代理派发

模型通过 `agent_task` 工具指定 `subagent_type`（implementation / verification / fork）、`permission_mode`、`run_in_background`：

- **同步模式**：阻塞等待子代理完成，返回 `<task-notification>` XML
- **后台模式**：fire-and-forget，立即返回 task ID，完成后通过 `pendingSubagentNotifications` 注入下轮对话
- **Fork 模式**：继承父会话上下文零拷贝快照，适合需要完整对话历史的任务

### Task DAG — 结构化任务编排

```
main agent: task_create_batch([{
  id: "backend-db", subject: "...", environmentStrategy: "ISOLATED"
}, {
  id: "backend-api", subject: "...", blockedBy: ["backend-db"], environmentStrategy: "ISOLATED"
}, {
  id: "frontend",   subject: "...", blockedBy: ["backend-api"], environmentStrategy: "ISOLATED"
}])
  → scheduler: scanAndDispatch() → 派发 ready 任务
  → subagent 在 ISOLATED worktree 中执行
  → 完成进入 awaiting_merge → task_merge → merged → 下游解锁
```

### 任务状态机

```
pending → ready → in_progress ──┬── completed (SHARED) → 下游解锁
                                │
                                └── awaiting_merge → merge_in_progress
                                       │                    │
                                       ├── merged ───────────┤→ 下游解锁 + task_cleanup
                                       │                     │
                                       └── merge_conflicted ──┘→ 等待人工解决
```

### Worktree 隔离与半自动 Merge

- **ISOLATED 任务**：scheduler 自动创建 git worktree（`git branch minicode/task-<sid>-<tid>` + `git worktree add`），子代理在沙箱中执行，不影响主工作区
- **半自动 Merge**：ISOLATED 任务执行完成后自动进入 `awaiting_merge`，下游依赖不解锁。主 agent 调 `task_merge` 执行 `git merge --no-ff`。冲突进入 `merge_conflicted` 等待人工介入
- **SHARED 任务**：在主工作区直接执行，完成后立即解锁依赖

### 权限与安全

- **路径白名单**：子代理只能访问 worktree 或主工作区的可信路径
- **命令审批**：`bash`/`sh`/`node` 等运行时在子代理中预授权（sandboxed worktree 上下文安全）
- **编辑审批**：ISOLATED worktree 目录自动加入可信编辑白名单
- **禁止嵌套**：子代理不能调用 `agent_task`，防止无限递归

### 崩溃恢复

进程重启后自动恢复：
1. `recoverSubagentsForSession()` 扫描所有子代理 side-chain 日志
2. 已完成的子代理通知注入下一轮对话
3. 未完成的子代理执行 DAG 级链路修复（补 mock tool_result）
4. `recoverInterruptedTasks()` 标记孤儿 `in_progress` 任务为 `interrupted`

**核心文件**：`src/subagents/types.ts`（类型定义） 、`src/subagents/dispatch.ts`（agent_task 入口） 、`src/subagents/runtime.ts`（子代理生命周期） 、`src/subagents/store.ts`（side-chain 持久化） 、`src/tasks/types.ts`（任务状态机） 、`src/tasks/store.ts`（DAG 持久化/恢复） 、`src/tasks/scheduler.ts`（扫描/派发/重试） 、`src/tasks/worktree-manager.ts`（worktree/merge 管理） 、`src/tools/task-tools.ts`（6 个 task 工具） 、`src/subagents/background-registry.ts`（运行中代理注册表）

---

## 技术栈

| 层 | 技术 |
|---|------|
| 运行时 | Node.js 24, TypeScript (ES2022) |
| 执行器 | tsx (TypeScript Execute) |
| 验证 | Zod v4 |
| API | Anthropic Messages API (兼容 OpenAI/DeepSeek) |
| 版本控制 | Git (worktree, branch, merge) |
| 持久化 | JSONL 追加日志 |
