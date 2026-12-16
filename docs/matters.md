# 多级事项分组、共享记忆与多主会话递归托管

[English](./matters.en.md) · **简体中文** · [文档中心](./README.md) · [CLI、MCP 与 HTTP 参考](./api.md)

Pier 默认加载 0 个能力插件，核心 MCP 只读 7 个工具、读写 16 个。运行 `pier plugin add matters` 安装独立包 `@ai-pier/plugin-matters`。服务已运行时执行 `pier connect --restart`，再启动新的 MCP 连接。此时只读 9 个、读写 25 个。嵌入时显式传入 `createPierHub({ stateDir, plugins: [createMattersPlugin()] })`。详见 [PierPlugin v1](./plugins.md)。

当你在多个项目、多台设备上同时推进几十上百个 Agent 会话时，单一长会话会严重阻塞，而完全扁平的几十个独立会话又会导致上下文难以管理。

**Matters（多级事项分组）** 是按需安装的 **PierPlugin v1 插件**：在保持 Pier Core 纯净、原生会话零污染的前提下，提供无限级事项树、可插拔继承共享记忆、同事项 `@` 优先共享，以及支持「多主会话」与「主会话托管主会话」的非阻塞递归编排。

---

## 核心设计原则

1. **事项与独立会话平级并存**
   用户不被强制把所有对话放进事项。在左侧工作台，根级事项树与未归组的「独立会话」并排存在；尚未创建任何事项时，界面不增加任何多余元素。
2. **可插拔扩展架构，零污染原生会话**
   - 事项分组、记忆和托管引擎全部通过 [`PierPlugin`](../packages/core/src/plugin.ts) 宿主钩子接入，所有状态独立存储在 `<stateDir>/matters.sqlite`，绝不修改 `pier.sqlite` 或原生 Agent 文件。
   - 运行 `pier plugin remove matters` 并重启（或在嵌入式 Hub 中传 `plugins: []`）即可彻底卸载该扩展，原生能力完全不受影响。
   - **严格隔离注入边界**：
     - 独立会话（未归入事项）：**零注入**；
     - 归入事项但模式为 `organize`（普通成员默认）：**零注入**；
     - 开启 `collaborate`（参与协作）的会话，才会在创建首轮或切换为协作后的**下一条续聊**中附加**一次性**精简 `<pier-matter>` 指针（前端气泡自动剥离，不污染展示），具体背景与进展全部通过 MCP 按需拉取（Pull-first）。
3. **任意层级无限递归**
   - 事项树支持无限级父子嵌套（内置防环校验 `409 matter_cycle`），删除中间节点时自动将子事项上移、成员会话平滑恢复为独立会话。
   - 同一事项允许存在**多个主控会话（`coordinator`）**，且主控会话既可以托管执行子会话，也可以被更上层的主控会话托管（强制 DAG 无环校验 `409 delegation_cycle`），具体组织形态完全由用户决定。

---

## 继承共享记忆（可插拔存储）

每个事项都可以按主题 `key`（如 `repos`、`architecture`、`decisions`、`progress`）维护精炼的 Markdown 共享记忆：

- **父级向下自动继承**：读取任意子事项上下文（Web 抽屉、`pier matter show` 或 MCP `matter_context`）时，系统自动按「根事项 → 父事项 → 当前事项」顺序聚合祖先记忆（只读继承）与本事项自有记忆。
- **按需拉取（Pull-first）**：`<pier-matter>` 中仅暴露 `memory_keys` 索引列表，绝不把长篇文档硬塞进每轮 prompt；Agent 按需调用 `matter_context` 拉取，并在吸收新背景或决策后通过 `matter_memory_upsert` 持续沉淀。
- **可插拔记忆存储**：记忆读写抽象为 `MatterMemoryStore` 接口（默认内置 SQLite 实现 `SqliteMatterMemoryStore`），外部平台可在 `createMattersPlugin({ memoryStore })` 中无缝替换为外部知识库、向量检索或企业记忆服务。

---

## 多主会话与非阻塞递归托管

### 会话花名册与派发

1. 先用 `matter_context` 或 `pier matter show` 查花名册。大事项可用 `onlyActive`、`query`、`includeDescendants` 缩小范围。跳过无关的 `fresh`、`done`、`archived`，只用 `session_read` 或 `pier read` 深读相关的 `stale`、`unindexed` 或命中会话。读后或阶段收口时用 `matter_session_note` 或 `pier matter note` 回写短摘要、标签和工作状态，供同组主控复用。
2. **开发、排障、多文件改动、长单测以及需可见、介入或验收的独立交付，必须用 `matter_dispatch` 或 `pier matter dispatch` 派发正式事项子会话。** 严禁用运行时私有 subagent（`invoke_subagent`、`Agent`、`spawn_agent`）替代。用户与同组主控在事项中无法看到或接管这些任务。原生 subagent 仅限单回合内无独立交付物的一次性只读检索。
3. 用 `supervisorSessionId` 或 `--supervisor` 指定自身会话以接收回调，子会话默认继承主控的运行时、目录、设备及兼容配置。仅当用户指定或任务确需特长时切换，例如用 Codex/Claude 严谨评审、用支持生图或多模态交互的模型、指定远程 `deviceId`。先用 `workspace_devices` 或 `pier doctor` 探测能力。周知子会话用 `session_send` 或 `pier send --as-agent`，避免暂停回调。
4. 主控默认 `collaborate`，普通成员归类默认 `organize`，零注入。显式模式优先。派发的子会话参与协作。

索引只写 `<stateDir>/matters.sqlite` 的 `matter_sessions`，不改原生会话，不调用后台 LLM。派发取目标前 500 字初始化摘要。备注记录目录的 `updatedAt` 水位，新进展会让摘要变为 stale。回调只更新摘要预览，不推进水位。最后一个未结托管验收完成时，普通成员转为 done，主控保持原状态。成员页可搜索、只看活跃、内联编辑备注。

### 主控会话职责规范

开启 `collaborate` 模式的主控会话（无论是新建还是既有会话升级后在下次续聊收到一次性告知）会遵循四项协作约定：

1. **只协调不阻塞 + 先查后派**：理解用户场景诉求后，先用 `matter_context` / `session_read` 检查继承记忆与组内正在跑的会话——已有会话在做相关工作时先告知用户当前进展，避免重复开新会话；尚无承接时用 `matter_dispatch` 非阻塞派发新子会话（复杂独立子方向可将 `childRole` 设为 `coordinator` 递归托管）。
2. **冲突感知与跨会话周知**：当用户的新想法或方向变更与正在执行的子会话存在目标冲突、接口/文件依赖或需要互相感知时，主动调用 `session_send` 周知受影响的会话，并向用户同步已通知对象。
3. **主动沉淀背景记忆**：吸收用户补充的场景背景、架构约束与阶段决策后，及时调用 `matter_memory_upsert` 写入共享记忆，供自身后续轮次及所有子会话/下级事项复用。
4. **验收与升级边界**：收到子会话完成回调后用 `session_read` 验收，有明确缺漏直接 `session_send` 打回继续迭代，达标则 `matter_delegate(status="completed")` 收口；涉及需求拍板或超出自治范围时调用 `matter_escalate` 升级给用户。

### 事件驱动的非阻塞状态机与安全护栏

```mermaid
flowchart LR
  TOP["上级主控 M"] -->|"matter_dispatch (childRole=coordinator)"| MID["中层主控 A"]
  MID -->|"matter_dispatch"| W1["子会话 B1"]
  MID -->|"matter_dispatch"| W2["子会话 B2"]
  W1 & W2 -->|"空闲后合并为 1 条回调"| MID
  MID -->|"全部子托管 completed 后向上冒泡"| TOP
  W1 -.->|"waiting-approval / 熔断 / matter_escalate"| HUMAN["工作台「待介入」"]
```

- **不打断正在对话的主控**：主控处于 `running` 或 `waiting-approval` 时，多个子会话陆续完成会暂存排队，等主控空闲后合并为**一条** `<pier-matter-events>` 唤醒验收。
- **中层防提前冒泡**：中层主控自身还有未收口的下级托管任务时，其阶段性空闲**不会**提前惊动上级主控；待所有下级托管标记 `completed` 并完成本轮总结后，才自动向上汇报。
- **原生审批透传**：子会话触发原生 `waiting-approval` 时，托管状态同步切为 `waiting-approval` 并直接浮出等待用户审批。启用自动唤醒时同时通知主控，不消耗验收轮次，仍由用户决定。
- **人工接管保护（`paused-by-human`）**：当用户直接向某个被托管子会话发消息时，系统自动暂停该子会话的自动回调（避免主控抢话），而主控通过 MCP `session_send` 推进不受影响；用户随时可在抽屉一键「恢复自动回调」。
- **自动推进熔断（`maxAutoRounds`）**：每条托管单默认上限 `3` 轮（可配 `0..10`），超限自动转入 `needs-human` 并附结构化升级原因，防止无限打回死循环。

---

## Web 工作台、CLI、MCP 与 HTTP 用法

### 1. Web 工作台

- **新建/嵌套事项**：点击左侧栏刷新按钮旁的文件夹图标新建根级事项；点击任意事项标题打开 `MatterDrawer` 抽屉，可继续「新建子事项」、管理继承/自有记忆、查看托管任务板和切换成员角色。
- **归类与协作切换**：在任意会话顶栏点击文件夹图标可一键「归入事项」（默认 `organize` 零注入）或「移出恢复独立」；在抽屉「成员会话」里可一键「设为主控」/「开启协作」，并明确标注 `参与协作 · 下次续聊告知` 或 `参与协作 · 已告知`。
- **同事项 `@` 优先共享**：在事项内会话输入 `@` 时，候选列表自动按 **同事项 → 同事项树（父子/兄弟分支）→ 独立会话** 优先排序。

### 2. CLI 命令

```sh
# 查看完整工作区事项快照 / 仅看根级事项
pier matter list
pier matter list --parent root

# 创建多级事项（支持配置默认自动推进轮次上限或关闭自动唤醒）
pier matter create "AI Pier" --summary "跨设备 Agent 底座"
pier matter create "运行时扩展" --parent "$ROOT_ID" --max-auto-rounds 3

# 查看事项详情、祖先继承记忆、成员会话与托管进度
pier matter show "$MATTER_ID" --only-active --query layout --descendants
pier matter dispatch "$MATTER_ID" --supervisor "$LEAD_ID" --goal "Review layout" --acceptance "Check narrow screens"
pier matter note "$CHILD_ID" --summary "Reviewed narrow screens" --tags web,layout --state done
pier send "$CHILD_ID" --as-agent --text "Include the compact view"

# 归类既有会话（成员默认 --mode organize 零注入；传 --mode collaborate 下次续聊自动告知角色）
pier matter assign "$MATTER_ID" "$SESSION_ID" --role member
pier matter assign "$MATTER_ID" "$SESSION_ID" --role coordinator
pier matter unassign "$SESSION_ID"

# 管理共享记忆（自动展示父级继承记忆）
pier matter memory "$MATTER_ID"
pier matter memory "$MATTER_ID" --set architecture --title "核心原则" --content "原生会话零污染"
pier matter memory "$MATTER_ID" --delete architecture

# 手动建立递归托管关系或升级至「待介入」
pier matter delegate "$MATTER_ID" "$SUPERVISOR_ID" "$CHILD_ID" --goal "完成单测与文档" --acceptance "全量测试通过"
pier matter escalate "$DELEGATION_ID" --reason "需确认是否保留旧接口兼容" --option "保留兼容层" --option "直接移除"
```

### 3. MCP 工具与 HTTP 端点

事项扩展向 MCP 暴露 9 个标准工具（详见 [api.md](./api.md)）：

- 只读（`read` / `read-write`）：`matters_list`、`matter_context`
- 读写编排（`read-write`）：`matter_session_note`、`matter_create`、`matter_memory_upsert`、`matter_memory_delete`、`matter_dispatch`、`matter_delegate`、`matter_escalate`

所有 HTTP 路由挂载在管理员鉴权的 `/api/matters/*` 命名空间下（单会话分享访客默认拒绝 `403`）；在 `POST /api/sessions` 或 `POST /api/workspace/sessions` 中可选传入 `pluginData.matters` 直接在事项内创建会话。

### 4. 禁用与自定义记忆存储

```sh
# 移除插件并重启服务（/api/matters/* 返回 404，核心能力不受影响）
pier plugin remove matters
pier connect --restart
```

在嵌入式 Hub（`@ai-pier/hub` / `buildServer`）中，可通过 `plugins: []` 关闭，或通过 `createMattersPlugin({ memoryStore: customStore })` 注入自定义记忆后端。
