# 零入侵理念与控制面协作原理

[English](./zero-intrusion.en.md) · **简体中文** · [返回项目首页](../README.zh-CN.md) · [事项最佳实践](./matters.md) · [架构与嵌入](./integration.md)

许多开发者在使用各类 Agent 编排外壳或工作流框架时，都会遇到同一个痛点：**工具在后台悄悄劫持 System Prompt、每轮对话往上下文里塞入冗长的框架规范、改写本地原生配置文件**。这种做法会迅速稀释上下文窗口、击穿模型的 Prompt Cache（KV-Cache），还会干扰模型原本调优好的工具调用与推理节奏。

**零入侵（Zero-Intrusion）是 AI Pier 最底层的产品理念。** AI Pier 将**控制面（Control Plane）**与**上下文面（Context Plane）**彻底分离：状态流转、自动回调、排队投递、审批路由、无进展看门狗、主控交接与插件能力全部运行在外部守护进程与独立数据库中，你的对话上下文始终干净地留给问题、代码与原生推理。

---

## 1. 一屏看清：四层上下文注入边界

AI Pier 对每一类会话都施加了严格、可验证的注入红线：

| 会话形态                               | 每轮隐藏提示词注入          | 原生目录与配置                 | 协作与上下文传递方式                                                                           |
| -------------------------------------- | --------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| **日常独立原生会话**（默认）           | **严格 0 字节**             | 零修改，原生运行时为唯一事实源 | 文本与图片原样直达 Codex / Claude Code / Agy / ACP，完整保留原生推理质量与 KV-Cache 命中率     |
| **事项默认归组（`organize`）**         | **严格 0 字节**             | 零修改，分组记录落在外部库     | 仅在独立 `matters.sqlite` 建立归属与检索关系，一字节都不写入会话上下文                         |
| **事项显式协作（`collaborate`）**      | **仅首轮 1 次极简指针**     | 零修改，记忆与花名册外置       | 首轮或升格主控时仅给一次性 `<pier-matter>` 指针（或 `coordinatorHint`），后续第 2..N 轮 0 重复 |
| **跨会话 `@mention` 提及（显式触发）** | **仅在你主动敲 `@` 时生效** | 零修改，逐条服务端鉴权         | 由 `mode`（`auto` / `reference` / `summary`）精确控制范围，同机或带 MCP 时只传轻量引用         |

> **实测数据**：基于 182,196 条本机调用观测，在日常独立会话与 `organize` 模式下，Prompt Cache（KV-Cache）读命中率稳定保持在 **95.1%–96.7%**，与直接运行原生终端保持一致；随时关闭 AI Pier，原有会话在 `~/.codex`、`~/.claude` 等原生目录中完整可续聊。

---

## 2. 自动回调如何实现：事件驱动状态机，无需靠 Prompt 教模型回调

传统多 Agent 方案常靠在系统提示词里反复叮嘱子 Agent「做完后务必调用某工具或输出特定暗号通知上级」。一旦模型上下文变长或遗忘规则，回调就会静默丢失，上级会话不得不陷入高成本的轮询循环。

AI Pier 在控制面通过 **持久化状态机 + 原生运行时事件监听 + 合并窗口** 实现确定性自动回调：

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

### 四个关键源码级机制

1. **托管生命周期持久化在独立 `matters.sqlite`**：每条派发任务（`delegation`）都在核心数据库之外独立落盘，完整追踪 7 种明确状态（`active`、`reviewing`、`waiting-approval`、`needs-human`、`paused-by-human`、`completed`、`cancelled`）。守护进程重启后仍能准确恢复在途托管单与回调截止时间，不依赖内存缓存或模型记忆。
2. **Daemon 直接监听底层原生运行时的真实状态变更**：`RecursiveDelegationEngine` 订阅底层原生运行时适配器发布的真实状态流，准确区分活跃执行（`running`）、后台仍有待办（`waiting`）、回合真正停稳（`idle`）、原生审批阻塞（`waiting-approval`）与执行失败（`failed`）。子会话只需专注完成任务，完全不必在 Prompt 里背诵回调协议；原生审批事件如实映射为 `waiting-approval`，把审批权牢牢留给人类。
3. **无打断合并窗口（`coalesceMs` 与 `callbackBatchWindowMs`）**：主控正处于 `running` 或 `waiting-approval` 时，已完成的子会话回执会在控制面静默排队，绝不抢断人类与主控的对话。多个并行子会话陆续停稳时，`computeCallbackBatchDelay` 按事项策略配置的 `callbackBatchWindowMs`（支持 `0..60_000 ms`，基础去抖 `coalesceMs = 800 ms`）把同批子会话的结构化回执（`receipt`、`doneWhen` 清单与精炼摘要）合并为**一条** `<pier-matter-events>` 唤醒主控；紧急事件（`waiting-approval`、`needs-human` 或显式升级）及最后一个并行子会话停稳时（`no_running_siblings`）立刻派发，零额外等待。
4. **守护进程级无进展看门狗（`stallTimeoutMs`）与轮次熔断（`maxAutoRounds`）**：`StallWatchdog` 在控制面独立追踪子会话的实质进展（`reply`、`turn_completed`、`note`、`checklist`），超过 `stallTimeoutMs` 无实质进展自动提醒主控或升级人工，整个监控过程消耗 **0 轮 LLM 轮询**；达到 `maxAutoRounds`（默认 `20`，可配 `0..100`）时自动熔断至 `needs-human`，把拍板权通过工作台行动卡交还给用户。

---

## 3. 多 Agent 协作与共享记忆如何实现：一次性指针 + 按需拉取

为了在多会话协作中避免「每轮重复粘贴几千字项目背景」，AI Pier 采用 **外置存储 + 极简指针 + 按需读取（Pull-First）** 架构：

```mermaid
flowchart LR
  subgraph CP["外置状态层（matters.sqlite · 独立于原生目录）"]
    MEM["继承共享记忆<br/>架构决策 · 规范 · 里程碑"]
    ROS["会话花名册与结构化回执<br/>receipt · summary · workState"]
  end

  subgraph CTX["会话上下文（保持紧凑）"]
    P1["首轮一次性 &lt;pier-matter&gt; 指针<br/>仅含事项 ID · 角色 · 目标 · memory_keys"]
    P2["第 2..N 轮正常对话<br/>0 字节重复背景注入"]
  end

  P1 -->|"需要背景时按需调用<br/>matter_context / session_read"| CP
  CP -->|"只返回所需片段"| P2
  P2 -->|"阶段交付后按需回写<br/>matter_session_note / matter_memory_upsert"| CP
```

1. **一次性极简 `<pier-matter>` 指针**：只有显式开启协作（`collaborate`）的会话（如主控会话或通过 `matter_dispatch` 派发的执行子会话）会在首轮或切换协作后的首次发送收到一条紧凑的 `<pier-matter>` 指针，仅包含事项标识、角色、任务目标、`doneWhen` 清单与最多 12 个可用 `memory_keys` 索引。原地升格既有会话为主控时，接口回执直接返回简洁的 `coordinatorHint` 并标记已引入，防止下一轮重复注入；Web 界面自动将首轮 `<pier-matter>` 折叠为清爽胶囊标签，后续第 2..N 轮 0 重复注入。
2. **记忆正文与邻居进展按需拉取**：项目的架构决策、仓库边界、发布规范沉淀在外部 `matters.sqlite` 的共享记忆中，子会话的交付摘要与结构化 `receipt` 落在花名册中。Agent 仅在真正需要确认约定或验收子会话时，自主调用只读工具 `matter_context`（支持 `onlyActive` / `query` 过滤大事项）或 `session_read`（支持 `recentTurns` 窗口与 `ifRevision` 变更检测）按需拉取；未挂载 MCP 的运行时可通过 CLI `pier matter show` 与 `pier read` 完成同等拉取。
3. **跨会话 `@mention` 由用户显式控制范围**：日常对话默认安静，绝不在后台静默拼入邻居会话内容。当你主动在输入框敲 `@` 或传入 `--mention <sessionId[:auto|reference|summary]>` 时，`resolveMentionSummaryNeed` 先逐条执行服务端鉴权（`authorizeMention`），再按指定模式解析——`auto`（默认）在同设备或接收方启用 MCP 时只传轻量 `reference`，仅在跨设备且无 MCP 时拉取带超时保护的精炼摘要；`reference` 强制仅传轻量引用；`summary` 显式附带目标会话最近一轮的精炼结论。

---

## 4. 控制面与插件彻底解耦

除自动回调与共享记忆外，AI Pier 将所有高可靠协同基础设施全部沉淀在 Daemon 控制面，既无需靠提示词修补可靠性，也不强迫你安装任何插件：

| 控制面能力           | 真实实现位置与行为                                                                                                               | 为什么不依赖 Prompt                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **排队发送**         | `SessionQueueManager` 在 SQLite 持久保存待发队列，前序回合结束后自动按序出队投递                                                 | 排队与冲刷由守护进程事件流驱动，不占用模型思考回合                               |
| **幂等投递与防双发** | 每次写操作携带 UUID `requestId`，由源设备写锁与 `SendJournal` 持久登记；网络模糊时显式返回 `delivery_unknown` 核对原回执         | 避免超时盲目重试导致重复改代码或重复执行命令                                     |
| **进程级故障隔离**   | 原生适配器运行在独立 `runtime-broker` 进程树（`0600` Unix Socket），守护重启可无损重连与排水替换，单运行时故障互不拖垮           | 运行时存活与重启续跑由进程边界保障                                               |
| **原子主控交接**     | `matter_handover` 在单事务内切换主控身份与全部非终态托管单，立即重绑在途回调，旧主控再派发直接返回 `409 coordinator_handed_over` | 主控换棒由数据库事务硬护栏兜底，防止双主控撞车                                   |
| **插件硬隔离边界**   | 核心底座（`@ai-pier/core`、Daemon、SDK、React/Vue、Web）由静态测试门禁禁止硬编码具体插件 ID 或业务词                             | 10 大官方插件全部经 `PierPlugin v1` 外挂在核心会话之外；卸载后核心功能 100% 完整 |

> 底座核心与 10 大官方插件（`matters`、`terminal`、`preview`、`files`、`git`、`screen`、`cron`、`usage`、`notify`、`sync`）严格分层。关掉任意插件，甚至运行 `npx -y @ai-pier/setup --minimal` 以 0 插件模式启动，核心单聊、跨设备 `@session` 与原生读写仍 100% 独立可用；需要更细粒度自动化扩展（例如可选的 `@ai-pier/plugin-succession` 等第三方或社区扩展）时，也遵循完全一致的外置控制面协议。

---

## 5. 自检清单（面向开发者与 Agent）

你可以随时用以下命令核验当前实例的零入侵与隔离边界：

```sh
# 1. 查看已安装插件清单（核心底座允许 0 插件独立运行）
pier plugin list

# 2. 查看事项共享记忆与成员上下文模式（确认普通归类成员为 organize = 0 注入）
pier matter show <matterId>

# 3. 跨会话显式按需引用（明确指定 reference 零摘要开销，或 summary 一次带结论）
pier send <sessionId> "结合刚才的排查结论补一个单测" --mention <peerSessionId>:reference

# 4. 随时无痕停用事项插件，所有原生会话立即回到独立形态
pier plugin remove matters && pier connect --restart
```

延伸阅读：

- [架构设计、生命周期与嵌入指南](./integration.md)（官网交互式架构视图支持实时切换对比「普通独立会话」与「事项协作」真实载荷）
- [事项、共享记忆与主控最佳实践](./matters.md)
- [使用会话工作区与 `@session` 提及](./workspace.md)
- [PierPlugin v1 全栈插件与 10 大官方插件](./plugins.md)
