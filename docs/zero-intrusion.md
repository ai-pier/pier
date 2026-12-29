# 零入侵理念与控制面协作原理

[English](./zero-intrusion.en.md) · **简体中文** · [工作台与 `@session`](./workspace.md) · [事项最佳实践](./matters.md) · [插件标准](./plugins.md) · [架构与嵌入](./integration.md)

**AI Pier 将「控制面」留在外层守护进程与独立状态库，把「干净上下文」原封不动还给原生模型。** 不改 `~/.codex` / `~/.claude`、不往日常对话塞隐藏提示词、随时停用零残留。

![传统劫持包装壳 vs AI Pier 零入侵控制面对比](./images/zero-intrusion-compare.png)

## 1. 30 秒对比：传统包装壳 vs AI Pier 零入侵控制面

| 对比维度           | 传统劫持包装壳                             | AI Pier 零入侵控制面                                                     |
| ------------------ | ------------------------------------------ | ------------------------------------------------------------------------ |
| **原生配置与目录** | 改写 `~/.codex` / `~/.claude` 或接管历史库 | **零修改**，原生运行时始终是唯一事实源，随时无缝回原生终端               |
| **上下文与缓存**   | 每轮注入框架规范与回调脚本，击穿 KV-Cache  | 日常与 `organize` **严格 0 B 注入**，Prompt Cache 命中率 **95.1%–96.7%** |
| **多 Agent 协作**  | 靠 Prompt 催模型发回调，长会话易忘或空轮询 | 外置 `matters.sqlite` 状态机 + 事件监听 + 按需拉取，0 轮 LLM 轮询        |

### 上下文注入边界

| 会话形态                          | 每轮隐藏提示词注入      | 原生目录与配置 | 协作与上下文传递方式                                                               |
| --------------------------------- | ----------------------- | -------------- | ---------------------------------------------------------------------------------- |
| **日常独立原生会话**（默认）      | **严格 0 B**            | 零修改         | 原样直达 Codex / Claude Code / Agy / ACP，完整保留原生推理与 KV-Cache              |
| **事项默认归组（`organize`）**    | **严格 0 B**            | 零修改         | 归属仅存独立 `matters.sqlite`，不向会话上下文写入任何字符                          |
| **领航模式**（需开启）            | **普通轮次不重复追加**  | 不修改原生配置 | 新建主控会话时附上核心职责和行为要求。已有独立会话续聊不注入。                     |
| **事项显式协作（`collaborate`）** | **仅首轮 1 次极简指针** | 零修改         | 首轮或升格主控时给一次性 `<pier-matter>` 指针（或 `coordinatorHint`），后续 0 重复 |
| **跨会话 `@mention` 提及**        | **仅主动敲 `@` 时生效** | 零修改         | 按 `mode`（`auto` / `reference` / `summary`）控范围，同机或带 MCP 时只传轻量引用   |

> **实测基线**：182,196 条本机调用观测下，独立会话与 `organize` 模式的 Prompt Cache 读命中率稳居 **95.1%–96.7%**，与直连原生终端一致。

---

## 2. 事件驱动自动回调：状态机托管，无需靠 Prompt 教模型

```mermaid
sequenceDiagram
  autonumber
  participant C as 主控会话 (Coordinator)
  participant E as 控制面引擎 (matters.sqlite)
  participant R as 底层原生运行时 (Codex / Claude / Agy)
  participant W as 并行子会话 A / B

  C->>E: matter_dispatch 派发托管单 (status=active)
  E->>R: 独立工作目录/worktree 启动子会话
  W-->>R: 原生推理、编码、跑测（无需背诵回调规则）
  R-->>E: 发出真实生命周期事件（idle / waiting-approval / failed）
  Note over E: 持久化状态 active → reviewing<br/>按 callbackBatchWindowMs 合并同批子会话回执<br/>若超时无进展，StallWatchdog 触发告警/升级
  E->>C: 主控空闲时，一次聚合投递 <pier-matter-events>
  C->>E: 按需 session_read 验收，达标自动收口 completed
```

### 四个源码级机制

1. **托管生命周期外置落盘**：每条派发托管单在独立 `matters.sqlite` 追踪 7 种状态（`active`、`reviewing`、`waiting-approval`、`needs-human`、`paused-by-human`、`completed`、`cancelled`），守护重启无损恢复。
2. **直接监听原生运行时真实状态**：`RecursiveDelegationEngine` 订阅底层适配器状态流，精准区分 `running`、`waiting`、`idle`、`waiting-approval` 与 `failed`；子会话免背回调协议，原生审批直映 `waiting-approval` 交由人类拍板。
3. **无打断合批窗口**：主控忙碌时回执静默排队；多个并行子会话停稳时按 `callbackBatchWindowMs`（`0..60_000 ms`，去抖 `coalesceMs = 800 ms`）合并为**一条** `<pier-matter-events>`；紧急事件与最后一条子会话（`no_running_siblings`）零等待立刻投递。
4. **看门狗与轮次熔断**：`StallWatchdog` 在控制面追踪实质进展（`reply`/`turn_completed`/`note`/`checklist`），超时自动提醒或升级（**0 轮 LLM 轮询**）；触及 `maxAutoRounds`（默认 `20`）自动熔断至 `needs-human`。

---

## 3. 多 Agent 共享记忆：一次性指针 + 按需拉取（Pull-First）

```mermaid
flowchart LR
  subgraph CP["外置状态层（matters.sqlite · 独立于原生目录）"]
    MEM["继承共享记忆<br/>架构决策 · 规范 · 里程碑"]
    ROS["会话花名册与结构化回执<br/>receipt · summary · workState"]
  end

  subgraph CTX["会话上下文（保持紧凑）"]
    P1["首轮一次性 &lt;pier-matter&gt; 指针<br/>仅含事项 ID · 角色 · 目标 · memory_keys"]
    P2["第 2..N 轮正常对话<br/>0 B 重复背景注入"]
  end

  P1 -->|"需要背景时按需调用<br/>matter_context / session_read"| CP
  CP -->|"只返回所需片段"| P2
  P2 -->|"阶段交付后按需回写<br/>matter_session_note / matter_memory_upsert"| CP
```

- **一次性 `<pier-matter>` 指针**：仅 `collaborate` 会话首轮收到精简指针（事项 ID、角色、目标、`doneWhen` 与最多 12 个 `memory_keys`），Web 自动折叠为胶囊标签，后续轮次 0 重复注入。
- **按需拉取正文与邻居进展**：Agent 需要背景或验收时，再调只读 `matter_context`（支持 `onlyActive` / `query`）或 `session_read`（支持 `recentTurns` / `ifRevision`）；无 MCP 运行时等价使用 `pier matter show` 与 `pier read`。
- **显式 `@mention` 鉴权**：服务端逐条校验 `authorizeMention`，`auto` 在同机或启用 MCP 时仅传轻量 `reference`，跨设备且无 MCP 时才附带精炼摘要。

---

## 4. 控制面能力与插件硬隔离

| 控制面能力         | 实现机制                                                                           | 为什么不依赖 Prompt                                     |
| ------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **排队发送**       | `SessionQueueManager` SQLite 持久化待发队列，前序回合结束自动冲刷                  | 守护进程事件流驱动，0 额外思考回合                      |
| **幂等防双发**     | UUID `requestId` + 源设备写锁 + `SendJournal`，模糊超时显式返回 `delivery_unknown` | 避免盲目重试导致重复改代码或重复执行命令                |
| **进程级故障隔离** | 原生适配器运行在独立 `runtime-broker`（`0600` Unix Socket），重启无损重连          | 单运行时异常互不拖垮                                    |
| **原子主控交接**   | `matter_handover` 单事务切换主控与在途托管单，旧主控派发返回 `409`                 | 数据库事务硬护栏防双主控撞车                            |
| **插件硬隔离边界** | 静态门禁禁止 Core / Daemon / SDK / Web 硬编码任何具体插件 ID                       | 官方插件均经 `PierPlugin v1` 外挂，卸载后核心 100% 完整 |

> 底座默认 0 插件可独立运行（`npx -y @ai-pier/setup --minimal`）。官方插件（`matters`、`terminal`、`preview`、`files`、`git`、`screen`、`cron`、`usage`、`notify`、`sync` 及可选的 `world`）均遵循完全一致的外置控制面协议。

---

## 5. 自检命令（面向开发者与 Agent）

```sh
# 1. 查看已安装插件清单（核心底座允许 0 插件独立运行）
pier plugin list

# 2. 查看事项共享记忆与成员上下文模式（确认普通归类成员为 organize = 0 注入）
pier matter show <matterId>

# 3. 跨会话显式按需引用（reference 零摘要开销，summary 一次带结论）
pier send <sessionId> "结合刚才的排查结论补一个单测" --mention <peerSessionId>:reference

# 4. 随时无痕停用事项插件，所有原生会话立即回到独立形态
pier plugin remove matters && pier connect --restart
```

站内延伸阅读：[使用会话工作区与 `@session`](./workspace.md) · [事项、共享记忆与主控最佳实践](./matters.md) · [PierPlugin v1 全栈插件标准](./plugins.md) · [架构设计与嵌入指南](./integration.md)
