# Matters 收敛重构方案（整合 Matters Next 增强能力并下线双轨）

- **代码基准**：`ai-pier/pier` `origin/main` @ `b2595c4`（`v0.16.9`），配套核对 `ai-pier/runtime-extensions` 全部 7 个官方运行时
- **方案定位**：彻底重构（不兼容旧 `matters-next` 数据与历史双轨协议），以最新版 `plugins/matters` 为唯一主干，将 `matters-next` 的高价值增强能力作为**默认关闭的实验性开关**接入，随后正式下线 `plugins/matters-next`
- **状态**：已定稿，待排期开发

---

## 一、核心产品原则与已敲定决策

**第一性原理**：用户在绝大多数场景下**只跟主控对话，由主控操办一切**（拆解、派发、跟进、验收与汇总）。

| #   | 决策项                   | 已定稿结论                                                                                                                                                                                                                                                                                         |
| --- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 插件形态                 | 全仓只保留 **`matters`** 一套插件，**彻底删除 `plugins/matters-next`** 及全仓旧引用                                                                                                                                                                                                                |
| 2   | 实验性开关               | 在 `matters` 设置中新增实验性增强总开关，**默认关闭**；关闭时老用户行为零侵入                                                                                                                                                                                                                      |
| 3   | 自动归组权限（方案 A）   | 开启自动归组后，新对话直接采用**与原版主控一致的完整协作权限**（在开关旁明确提示），彻底放弃“受限临时访客凭据”体系                                                                                                                                                                                 |
| 4   | 自动归组粒度与决策范围   | **去掉粒度配置项，统一按需求粒度（一需求一事项）**；若该仓库已存在用户手动绑定目录的父项目事项，自动将新需求挂为其子事项以继承共享记忆，否则建平级事项。同时**彻底砍掉“新会话自动变成旧主控子会话”**——用户主动新建的对话要么当主控，要么提示重复跳转，要么保持独立                                 |
| 5   | 发现重复时的停手与操作   | 模型上报重复后停手等待确认（服务端同时拦住待确认期间的子任务派发）；卡片提供 3 个按钮：**「查看已有会话」**、**「仍在这里做并作为新主控加入事项」**、**「仍在这里做（独立）」**                                                                                                                    |
| 6   | 人工给子会话插话         | **直接升级为 `matters` 默认行为**：插话/排队不再自动进入 `paused-by-human`，子会话跑完新轮次继续自动回报主控；需人工接管时手动点“接管”                                                                                                                                                             |
| 7   | 验收机制                 | **沿用原版轻快机制**（含标 `done` / `archived` 顺带收口待验收托管），彻底砍掉 `matters-next` 强制 `reviewRev` + 结构化 `findings` 验收流                                                                                                                                                           |
| 8   | 自动代码副本（Worktree） | 作为实验面板内的**独立子开关，默认关闭**，不与自动归组绑死默认开启                                                                                                                                                                                                                                 |
| 9   | 全 Runtime 兼容          | 彻底移除 `codex / agy` 硬编码白名单，通过**统一 `intakeId` + MCP/CLI 双通道**兼容 Pier 全部官方与第三方 Runtime                                                                                                                                                                                    |
| 10  | 角色提示词与自定义       | 吸收本地备份 `f45ce02` 提炼的通用协作角色提示（`coordinator`/`work`/`plan`/`review`，去掉强制 `reviewRev` 条目）及只读自动 Git 基线、关联待审 Diff/方案上下文；同时支持在设置中按 4 个角色分别**可选自定义行为提示词**（留空用内置默认，自定义仅覆写行为纪律段，不可覆盖底层协议与只读禁写硬边界） |
| 11  | 双存储与底座             | SQLite 与 PostgreSQL 同步建干净；完整保留多租户 ACL、`MatterGrant`、远端主控、Handover、Fork 血缘继承与 Notify 飞书闭环                                                                                                                                                                            |

---

## 二、能力盘点与去留总表

### 2.1 `matters-next` 增强能力去留

| 能力模块                                                                                       | 去留与定位                                    | 说明                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 网页自动归组（纯问答跳过、实干查重、建议/一键撤销、确认后自动唤醒）                            | **接入（实验开关，默认关）**                  | 去掉 `delegate_to_coordinator` 自动降级分支；新增全 Runtime 支持与重复卡片三按钮                                                                                                                                                                                  |
| 多仓库项目目录绑定（`matter_project_roots`）                                                   | **接入（随自动归组启用）**                    | 本机 Git 仓库按 `git-common-dir` 归一化（同一仓库多个 Worktree 视为同一项目），支持单事项绑定多仓库                                                                                                                                                               |
| 人工给子会话插话不自动暂停 + 输入消费追踪 + 显式接管/恢复                                      | **直接改为 `matters` 默认行为**               | 接入宿主 `onHumanSendLifecycle`，杜绝“插句话断回调”及“新输入未消费前误收口旧结果”                                                                                                                                                                                 |
| 分模式派发（`work` / `plan` / `review`）与默认模型预设                                         | **接入（实验开关，默认关）**                  | 仅在开启实验开关并配置预设或显式传 `mode` 时生效；未配置时沿用原版主控继承规则；复用会话框同款 `ExecutionPanel` 选择器（含 `provider` 通道）                                                                                                                      |
| 角色协作提示词、只读 Git 基线与关联待审上下文（来自 `backup/local-main-20261222` @ `f45ce02`） | **接入（随实验开关生效 + 支持按角色自定义）** | 内置 `coordinator`/`work`/`plan`/`review` 通用协作提示与只读自动 Git 基线、关联待审 Diff/方案摘录，跨所有 Runtime 生效；支持设置页按角色可选自定义                                                                                                                |
| 自动独立代码副本（Git Worktree）与安全清理                                                     | **接入（实验内独立子开关，默认关）**          | 异步执行 Git 命令避免阻塞主线程；取消/验收后校验无脏文件且已合入再安全清理                                                                                                                                                                                        |
| 新版首页插槽（`home.attention`、`home.context-pills`、`composer.top`、`settings.plugin`）      | **直接升级 `matters` 前端**                   | 统一迁到 `NewSessionEnvironment` 的 `home.context-pills`，移除重复的 `new-session.fields`；同时吸收 `backup/local-main-20261222` 的 3 项体验打磨（归档防未结托管 + 侧栏折叠已归档事项、子会话顶部条默认紧凑折叠、回复中隐藏陈旧归组按钮）及新建记忆自动生成 `key` |
| 强制带版本号的结构化验收流（`reviewRev` / `findings` / `matter_delegation_reviews`）           | **彻底砍掉**                                  | 原版 `callback-state.ts` + `child-reviews.ts` 已有内部轮次防误收口，不再增加外部心智负担                                                                                                                                                                          |
| 受限临时访客凭据体系（`restrictedMcp` + `server-auth.ts` 白名单）                              | **彻底砍掉**                                  | 改用方案 A 与原版主控权限对齐，同时扫清了全 Runtime 兼容的障碍                                                                                                                                                                                                    |

### 2.2 必须完整保留的原版 `matters`（v0.16.9）底座能力

- SQLite + PostgreSQL 双存储（含可插拔 `MatterMemoryStore` 与 `MattersClient` SDK）
- 多级嵌套事项树、祖先继承共享记忆、花名册水位与摘要索引
- 多租户 `ownerId`/`scopeKey` ACL、`MatterGrant` 跨事项分享令牌、远端设备主控
- 主控原子交接（Handover）、Fork / 切运行时血缘继承、批量历史纳管
- 聚合回调、持久化回调认领（`callback-state` / `callback-delivery`）、默认 20 轮（上限 100）熔断
- 服务端幂等拍板 `/resolve`（支持预设选项与自定义回复）及 Notify 飞书按钮卡片与默认事项直派
- 侧栏聚焦范围（`[独立]` / `[主控]` Tab、未读红点、一键清理 24h 闲置会话+撤销）、AI 快捷配置助手

---

## 三、全 Runtime 兼容设计（彻底移除 `codex / agy` 白名单）

### 3.1 为什么原来只支持 `codex` 和 `agy`？

`matters-next` 里硬编码了 `supportsIntake(agent) => agent === 'codex' || agent === 'agy'`，背后只有两个历史原因：

1. **受限凭据怕从命令行参数泄露**：原设计往 MCP 进程环境变量里塞了一串敏感的临时会话密钥（`PIER_MCP_SESSION_CREDENTIAL`），而 `claude` 是通过 `--mcp-config <JSON>` 命令行参数启动的，会被系统进程表看到；
2. **仅靠受限凭据识别“我是谁”**：服务端只从受限凭据里取 `requestId`，导致不支持动态按会话挂 MCP 的运行时（`agy-app`、`pi`、`zcode`）以及未列入白名单的 `acp` 全部被拒之门外。

采用 **方案 A（不再发敏感的临时访客凭据）** 后，第一个障碍直接彻底消失；再加上下面的 **统一 `intakeId` + MCP/CLI 双通道** 设计，就可以零硬编码白名单、一次性兼容 Pier 全部官方和第三方 Runtime。

### 3.2 Pier 全量 Runtime 能力矩阵与接入方式

| Runtime                                                   | 动态会话 `pierMcp`                       | 原生权限模式                          | 自动归组接入通道                                                  | 分工派发与插话支持                           |
| --------------------------------------------------------- | ---------------------------------------- | ------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------- |
| **Codex CLI** (`codex`)                                   | 支持（RPC）                              | 支持（含 `read-only`）                | **通道 1：自动开 `pierMcp` + MCP 工具**                           | 全支持（`work/plan/review` + `steer/queue`） |
| **Agy CLI** (`agy`)                                       | 支持（ACP RPC）                          | 支持（含 `plan`）                     | **通道 1：自动开 `pierMcp` + MCP 工具**                           | 全支持（`work/plan/review`）                 |
| **Claude Code** (`claude`)                                | 支持（`--mcp-config`）                   | 支持（含 `plan`）                     | **通道 1：自动开 `pierMcp` + MCP 工具**（无敏感凭据，可安全传参） | 全支持（`work/plan/review`）                 |
| **ACP Agent** (`acp`：Gemini CLI / OpenCode / 自定义 ACP) | 视 Agent 能力（`mcpCapabilities.stdio`） | 视 Agent 能力                         | **能力自动分流**：支持 `pierMcp` 走通道 1，否则走通道 2           | 按能力自动协商                               |
| **Agy App** (`agy-app`)                                   | 不支持按会话动态挂载（支持全局 MCP）     | 全局管理（不接单次 `permissionMode`） | **通道 2：CLI 引导词**（已配全局 Pier MCP 时也可直接调 MCP）      | `work` 与插话全支持；只读审查不降级放权      |
| **Pi CLI** (`pi`)                                         | 不支持按会话动态挂载                     | 不支持单次 `permissionMode`           | **通道 2：CLI 引导词**                                            | `work` 与插话全支持；只读审查不降级放权      |
| **ZCode CLI** (`zcode`)                                   | 不支持按会话动态挂载                     | 不支持单次 `permissionMode`           | **通道 2：CLI 引导词**                                            | `work` 与插话全支持；只读审查不降级放权      |
| **任意未来/私有第三方扩展**（如 Relay）                   | 自动探测 `creationCapabilities`          | 自动探测 `permissionModes`            | **零硬编码自动分流**（通道 1 或通道 2）                           | 按声明能力自动适配                           |

### 3.3 核心设计：统一 `intakeId` + MCP/CLI 双通道

1. **一次性的公开归组编号 `intakeId`（即本次创建 `requestId`）**：
   - 当网页发起新会话且命中自动归组（实验开关开启、非只读模式、目标 Runtime 支持 `create`）时，服务端先异步落库一条 `matter_intakes(request_id, cwd, ...)` 记录；
   - `intakeId` 只是一次性的 UUID 编号，**不是认证密钥**，写入 `<pier-intake intakeId="...">` 注入到首条提示词末尾（前端气泡折叠器会自动完整隐藏，不影响阅读）。
2. **按能力自动选择通道（零 Runtime 名称硬编码）**：
   - **通道 1（`creationCapabilities(agent).pierMcp === true`）**：新建会话自动附带标准 `pierMcp: 'read-write'`（与手动新建主控权限一致），`<pier-intake>` 指引 AI 调用 MCP 工具 `matter_intake_candidates({ intakeId })` 和 `matter_route({ intakeId, ... })`。
   - **通道 2（`creationCapabilities(agent).pierMcp === false`）**：不传 `pierMcp`，`<pier-intake>` 指引 AI 执行本机命令 `pier matter intake candidates <intakeId>` 和 `pier matter intake route <intakeId> --decision ...`；如果该桌面客户端（如 Agy App）已配置全局 Pier MCP，AI 同样可以直接调 MCP 工具传入同一个 `intakeId`，两条路打到同一个后端接口。
3. **跨 Runtime 细节兜底**：
   - **零改动 `runtime-extensions` 仓库**：以上方案完全复用现有 `RuntimeExtension v1` 契约，不需要立刻改动 7 个运行时扩展包；未来某个扩展新增 `supportsPierMcp` 时会自动无缝升级到通道 1。
   - **改文件兜底检测兼容多 Runtime 工具名**：当 AI 忘记调归组工具却实际改动了代码时，回合结束后补弹归组建议卡。识别逻辑同时看 Pier 统一时间线中的文件变更步骤类型，以及各 Runtime 写工具名（补充覆盖 `pi` / `zcode` / `claude` / `acp` 的 `write`/`edit`/`patch` 工具名）。
   - **只读模式与无权限档位 Runtime 边界**：
     - 用户在新建页选了只读模式（`read-only` / `plan`）时，所有 Runtime 统一跳过自动归组注入；
     - `dispatch` 的 `plan` / `review` 模式依赖只读权限上限，对于不支持单次 `permissionMode` 的 Runtime（`agy-app` / `pi` / `zcode`），严禁静默降级为可写执行，直接报错提示改派给支持只读权限的 Runtime（`work` 模式不受影响，不传 `permissionMode`）。
   - **人工插话不暂停天然全 Runtime 通用**：统一监听宿主 `onHumanSendLifecycle`（兼容 `start` / `steer` / `queue` 三种投递模式），所有 Runtime 零差异生效。

---

## 四、核心模块改造设计

### 4.1 实验性开关与配置（默认全部关闭）

复用原版 `matter_settings`（SQLite 与 PostgreSQL 已有该 KV 表），新增 `experimental_config` 配置项：

```ts
export interface MatterExperimentalSettings {
  enabled: boolean; // 实验性增强总开关，默认 false
  autoGroupEnabled: boolean; // 自动归组子开关，默认 true（仅在 enabled=true 时生效）
  autoWorktreeEnabled: boolean; // 自动代码副本隔离，默认 false（独立子开关）
  dispatchProfiles: {
    work?: { agent?: string; provider?: string; model?: string; effort?: string };
    review?: { agent?: string; provider?: string; model?: string; effort?: string };
    plan?: { agent?: string; provider?: string; model?: string; effort?: string };
  };
  rolePrompts?: {
    coordinator?: string; // 留空使用内置默认；每项上限 4,000 字
    work?: string;
    plan?: string;
    review?: string;
  };
}
```

- **角色提示词分层防改坏**：每个角色注入的 `<pier-matter>` 由两段组成——**① 系统硬边界段**（事项 ID/角色/目标/验收标准、工具调用方式、只读模式“严禁修改文件或调用写工具”、自动 Git 基线与关联待审任务 Diff/方案摘要，始终由插件固定生成，不可被覆盖）+ **② 角色行为纪律段**（默认使用 `f45ce02` 提炼的通用协作规范，若 `rolePrompts[role]` 非空则直接替换为用户的自定义文本；项目/需求专属规则仍建议放在对应事项的共享记忆，避免全局串味）。

- **默认关闭硬约束**：服务端默认值、数据库初始值、Web 前端兜底值统一为 `enabled: false`、`autoWorktreeEnabled: false`；配置读取失败时自动回退为关闭。
- **关闭态零侵入**：关闭时不落 `matter_intakes`、不注入 `<pier-intake>`、不触发目录扫描、新建页保持原版手动归属体验、派发不自动建 Worktree。
- **权限范围**：仅管理员可修改全局实验设置；自动归组第一阶段限定管理员在网页新建本机对话时触发，多租户普通用户仍走原版手动事项，权限零退化。

### 4.2 数据存储重构（SQLite + PostgreSQL 同步对齐）

直接基于原版 `matters.sqlite` 与 PostgreSQL（最新已到 migration v5，本次新增 v6）做干净扩展，**不迁移、不读取 `matters-next.sqlite`**，且不做 1:1 冗余拆表：

1. **新增 3 张核心表**（PostgreSQL 对应 `pier_matters_*`）：
   - `matter_project_roots(matter_id, root_key, display_path, added_at, added_by_request_id)`：事项与 Git 仓库/目录的多对多关联；
   - `matter_intakes(request_id, session_id, cwd, root_key, decision, pending_json, target_matter_id, duplicate_session_id, created_matter_id, created_title, suggestion_json, suggestion_shown_at, suggestion_dismissed_at, undone_at, locked_standalone, input_rev, manual_override, pending_wakeup_json, created_at, updated_at)`：完整承载自动归组状态、撤销依据与 1:1 挂起唤醒状态（不再另拆 `matter_intake_wakeups`）；同时配一张极轻的 `matter_intake_roots(request_id, matter_id, root_key)` 记录本次归组新增的目录来源防撤销误删；
   - `matter_delegation_inputs(delegation_id, request_id, state, delivery, turn_id, queued_id, client_message_id, text_preview, updated_at)`：持久化人工给子会话插话的投递与消费事实。
2. **扩展现有 `matter_delegations` 表**（直接挂 1:1 字段，不另建 `matter_worktrees` 表，不建 `matter_delegation_reviews` 表）：
   - 新增：`dispatch_mode`（默认 `'work'`）、`cwd`、`device_id`、`target_delegation_id`、`worktree_managed`、`worktree_path`、`worktree_branch`、`worktree_repo_root`、`worktree_base_branch`、`worktree_base_commit`、`input_rev`（默认 `1`）。
3. **宿主底层小改（解决云端数据库异步竞态）**：
   - 将 `packages/core/src/plugin.ts` 的 `SessionCreationHook` 返回类型扩展为 `MaybePromise<...>`，并在 `apps/daemon/src/server/session-hooks.ts` / `create.ts` / `workspace.ts` 正确 `await`，确保 PostgreSQL 下先完成 `matter_intakes` 落库再启动原生运行时（对现有同步插件 100% 兼容）。
   - 同时扩展创建钩子支持返回 `{ text, pierMcp?: PierMcpAccess }`（而不再强制绑定 `restrictedMcp: true`），供方案 A 在通道 1 下直接启用标准 `pierMcp: 'read-write'`。

### 4.3 托管状态机与人工插话改造（默认生效）

保留原版 7 种托管状态与现有 `callback-state.ts` / `callback-delivery.ts` / `child-reviews.ts` 核心引擎，仅做精准升级：

1. **订阅完整人工发送生命周期**：把 `plugins/matters/src/index.ts` 中的 `host.onHumanSend` 替换为 `host.onHumanSendLifecycle`。
2. **插话不再自动暂停托管**：
   - 子会话处于 `active` / `reviewing` / `waiting-approval` 时收到用户消息：
     - `dispatching` 阶段：记录 `matter_delegation_inputs(state='dispatching')`，若原为 `reviewing` 则暂缓回调结算并拉回 `active`；
     - `delivered` 阶段：记录回执中的 `turnId` / `queuedId` / `clientMessageId`，递增 `input_rev`；若投递方式为 `queue`，在原生历史确认该排队消息已消费前，阻止把旧产出当成新完成结果；
     - `failed` 阶段：标记输入失败，不影响原托管继续；若 `deliveryUnknown` 为真，暂停自动收口并标记待核对。
   - 子会话处于 `needs-human` 时，普通插话不自动解除升级告警（沿用点击拍板卡片或明确恢复解除）。
3. **显式人工接管与恢复**：
   - 新增 `POST /api/matters/delegations/:id/takeover`（显式切入 `paused-by-human`，停止自动回调）和 `POST /api/matters/delegations/:id/resume`（恢复 `active` 并核对是否有最新未审产出）。
   - **归档防呆与取消托管自动清理空副本**：归档事项前校验是否存在未结托管任务（有则拦截提示先验收或取消）；取消托管时若关联了系统托管的 Worktree 且无未提交改动、无新增提交，自动顺手清理该空壳副本，有改动则保留并提示路径和分支。
4. **验收行为完全对齐原版**：
   - 继续保持“主控看完回调回到 `idle` 自动收口 `completed`”（有 `callback-state` 内部认领 + `input_rev` 防误收口兜底）；
   - 沿用原版 `PATCH /sessions/:id/note` 将成员标为 `done` / `archived` 时顺带收口 `reviewing` 托管的行为。
5. **回调内容增强**：回调信封在保留摘要的同时，附带子会话最新一轮的完整终稿（上限 30,000 字，超长标明截断），减少主控额外再调一次 `session_read`。

### 4.4 自动归组决策模型与重复停手闭环

1. **固定需求粒度（支持自动挂到父项目事项）与 5 种归组决定（彻底移除 `delegate_to_coordinator`）**：
   - `create_matter`：按需求名新建独立事项，当前会话直接成为**主控**。若当前仓库目录已手动绑定到某个活跃父事项（非自动归组创建的单需求事项），则自动传入该 `parentId` 挂为子事项以继承项目共享记忆；否则建顶级需求事项（仍自动关联当前仓库目录用于后续同仓查重）；
   - `join_as_coordinator`：用户或模型判断该对话属于某个**已有需求事项**的并行分支/补充视角时，加入该事项担任**并行主控**；
   - `duplicate_in_progress`：发现已有活跃会话在做同一件事，上报并停手等用户决策；
   - `suggest_only`：存在多个候选事项或意图拿不准，弹出建议卡片等用户确认；
   - `standalone`：确认独立推进，不归入任何事项。
2. **重复任务停手护栏（软+硬双保险）**：
   - **软提示**：`matter_route` 收到 `duplicate_in_progress` 或 `suggest_only` 时，返回值显式携带 `{ status: "waiting_user_confirmation", instruction: "请立刻停手，不要修改代码或派发子任务，简述原因等待用户点击卡片或回复。" }`；
   - **硬拦截**：在 `POST /api/matters/dispatch` 入口校验发起会话的 `intake` 状态——只要该会话正处于未确认的 `duplicate_in_progress` / `suggest_only` 状态，服务端直接拒绝派发并返回 `409 intake_confirmation_required`；同时在用户发新消息或点卡片前，服务端拒绝 AI 自行再次调用 `matter_route` 强行落定。
3. **重复任务卡片 3 个按钮闭环**：
   - **「查看已有会话」**：直接跳转到正在进行的旧会话，当前会话保持已停手状态，零脏改动；
   - **「仍在这里做并作为新主控加入事项」**（当 `targetMatterId` 明确时展示）：立即以 `join_as_coordinator` 把当前会话并入该事项担任并行主控，并自动唤醒当前会话继续处理上一轮任务；
   - **「仍在这里做（独立）」**：忽略重复提醒并标记 `standalone`，自动唤醒当前会话以独立模式继续执行上一轮任务。
4. **安全撤销**：保留事务级 `canUndo` / `undo`，仅在未被人工编辑、未写共享记忆、未派发子任务、未发生 Handover、未产生其他成员时允许一键干净撤回（同时不误删人工绑定的目录）。

---

## 五、API、MCP、CLI 与 Web 前端改造设计

### 5.1 HTTP API（全部收敛到 `/api/matters/*`）

在保留原版全部接口（`/workspace`、`/matters`、`/bootstrap`、`/memory`、`/sessions`、`/delegations`、`/dispatch`、`/resolve`、`/handover`、`/grants`）的基础上，新增/扩展：

| 方法                  | 路径                                                      | 用途                                                                                                                     |
| --------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET / PATCH`         | `/api/matters/settings`                                   | 读取与更新实验性开关、自动归组开关、自动副本开关与分工预设（仅管理员可写）                                               |
| `GET / POST / DELETE` | `/api/matters/:matterId/roots`                            | 管理事项关联的项目仓库/目录                                                                                              |
| `GET`                 | `/api/matters/intake/candidates?intakeId=<uuid>`          | 查询当前新建对话的目录匹配、活跃事项与在办任务候选                                                                       |
| `POST`                | `/api/matters/intake/route`                               | 提交归组决定（传 `intakeId` + `decision` 等参数，不依赖受限凭据）                                                        |
| `GET`                 | `/api/matters/sessions/:sessionId/intake`                 | 查询指定会话的当前归组状态、待确认建议与 `canUndo`                                                                       |
| `POST`                | `/api/matters/sessions/:sessionId/intake/apply`           | 确认建议卡片（含重复卡片点击「仍在这里做并作为新主控加入事项」）并自动唤醒                                               |
| `POST`                | `/api/matters/sessions/:sessionId/intake/dismiss`         | 忽略建议/重复卡片，转为独立会话并自动唤醒                                                                                |
| `POST`                | `/api/matters/sessions/:sessionId/intake/undo`            | 安全撤销自动归组                                                                                                         |
| `POST`                | `/api/matters/dispatch`                                   | 扩展可选参数：`mode`（`work`/`plan`/`review`）、`targetDelegationId`、`worktree`（`auto`/`create`/`none`）、`baseBranch` |
| `POST`                | `/api/matters/delegations/:delegationId/takeover`         | 显式人工接管（切为 `paused-by-human`）                                                                                   |
| `POST`                | `/api/matters/delegations/:delegationId/resume`           | 恢复自动托管并检查未审产出                                                                                               |
| `POST`                | `/api/matters/delegations/:delegationId/worktree/cleanup` | 校验干净且已合入后安全清理托管代码副本                                                                                   |

### 5.2 MCP 工具与 CLI

- **MCP 工具（12 → 14 个）**：保留原版全部 12 个工具与语义（含 `matter_assign`、`matter_handover`、`matter_delegate` 原语义），仅新增 2 个归组工具：
  - `matter_intake_candidates({ intakeId })`（只读）
  - `matter_route({ intakeId, decision, matterId?, matterIds?, duplicateSessionId?, title?, goal?, reason?, projectPaths? })`（读写）
  - `matter_dispatch` 扩展可选字段 `mode`、`targetDelegationId`、`worktree`、`baseBranch`。
  - **不再新增** `matter_child_read`、`matter_child_followup`、`matter_review`（方案 A 下主控直接具备标准 `session_read` / `session_send`）。
- **CLI 命令（全部走 `pier matter ...`，并同步支撑无动态 MCP 的 Runtime）**：
  - `pier matter settings [--experimental on|off] [--auto-group on|off] [--auto-worktree on|off] [--set <json>]`
  - `pier matter roots <matterId> [--add <path>] [--remove <rootKey>]`
  - `pier matter intake candidates <intakeId>` / `pier matter intake route <intakeId> --decision <...>`
  - `pier matter intake show <sessionId>` / `pier matter intake undo <sessionId>`
  - `pier matter takeover <delegationId>` / `pier matter resume <delegationId>` / `pier matter cleanup <delegationId> [--target-branch <branch>]`
  - `pier matter dispatch` 增加 `--mode work|plan|review`、`--target-delegation <id>`、`--worktree auto|create|none`、`--base-branch <branch>`
- 同步更新 `plugins/matters/src/client.ts`（`MattersClient`）和 `plugins/matters/SKILL.md`。

### 5.3 Web 前端融合（统一基于原版 `plugins/matters/src/web/` 演进）

| Web 插槽 / 区域                                       | 改造方式                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`home.context-pills`**（替代 `new-session.fields`） | 接入新版 `NewSessionEnvironment`「归属范围」区域：实验关闭时保持手动选择（独立 / 指定事项担任主控或仅归类）；实验开启时默认选中「自动归组」（**不提供**“作为旧主控子会话新建”选项），并清晰标注当前 Runtime 走 MCP 还是 CLI 通道                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **`home.attention`**                                  | 首页顶部待处理提醒条（有 N 个待拍板/待审批事项时一键直达）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **`composer.top`**                                    | 输入框上方归组卡片：确认建议（选择候选事项作为新主控 / 新建事项当主控 / 忽略）、重复任务三按钮（「查看已有会话」/「仍在这里做并作为新主控加入事项」/「仍在这里做（独立）」）、一键撤销条与唤醒失败重试提示；会话正在回复或发了新消息导致旧建议失效时自动隐藏过期操作按钮防误点                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **`settings.plugin`**                                 | 插件设置面板：实验性总开关（默认关闭，旁注说明开启后自动归组对话默认启用与主控一致的跨设备协作权限）、自动归组开关（默认随实验总开关生效，已去除粒度切换项）、自动 Worktree 子开关（默认关闭）；`work / plan / review` 三模式的 Runtime / 通道 / 模型 / 思考强度配置**直接复用会话框同款 `ExecutionPanel` 选择器**——参照 `sidebar.top` 的 `mountSessionRow` 模式，在 `PierWebPluginHost` 暴露通用的 `mountExecutionPicker(container, options)`（关闭权限栏与预设栏，增加“恢复默认/继承主控”清空动作），既保持与会话框 100% 视觉/交互一致（含图标、通道、模型搜索与移动端底部抽屉），又砍掉原版 500 行手写级联下拉且可供 `cron` 等其他插件复用；底部提供默认折叠的 **「角色提示词（可选）」** 区块，按 `coordinator / work / plan / review` 四个角色支持自由编辑、一键「填入内置默认」微调与一键「恢复默认」 |
| **`sidebar.top` & `session.header.actions`**          | 完整保留原版成熟交互（`[独立]` / `[主控]` Tab、事项速切器、主控未读红点、悬停一键验收归档、一键清理 24h 闲置会话+撤销、AI 快捷建事项与一键升格）；新增底部折叠的 **「已归档事项」** 列表（配合需求粒度高频归档，方便随时回看或一键恢复）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **`thread.top`**                                      | 保留原版拍板行动卡（含预设选项与自定义回复）；子会话托管信息条默认**紧凑单行折叠**（点击展开查看目标、接管/恢复按钮及托管副本分支与「安全清理副本」按钮），遇到待拍板时自动展开                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **`MatterDrawer`（`overlay`）**                       | 保留原版全部标签页与 Handover 弹窗；管理页补充「关联仓库目录」增删入口；共享记忆页新建条目时支持按标题**自动生成唯一 `key`**（允许手改）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Bubble Transformer**                                | 保留原版 `<pier-matter>` / `<pier-matter-events>` 胶囊折叠；新增剥离 `<pier-intake ...>` 与格式化 `<pier-intake-wakeup>` 确认唤醒胶囊                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

---

## 六、Notify 简化与全仓下线 `matters-next` 清单

完成能力合入并验证后，彻底删除 `plugins/matters-next/` 与全仓所有双轨分支：

1. **删除插件源码与专属测试**：
   - 删除 `plugins/matters-next/` 目录；
   - 将有价值的归组、多仓、撤销、重复停手、Worktree 安全清理测试迁入 `tests/matters*.test.ts` 与 `plugins/matters/test/`，随后删除 `tests/matters-next*.test.ts`、`tests/matters-next-grouping*.ts`。
2. **精简 `plugins/notify/`（飞书能力 100% 统一）**：
   - `plugins/notify/src/model.ts`、`router.ts`、`notify-runtime.ts`：移除 `matters-next` 来源枚举、事件名与去重前缀，统一只认 `matters`；
   - `plugins/notify/src/channels/feishu.ts`、`feishu-cards.ts`、`feishu-sessions.ts`：移除 `matters-next` 纯文本降级分支，保留飞书卡片文本对 `<pier-intake>` / `<pier-intake-wakeup>` 标签的清理；飞书按钮拍板与默认事项直派从此全量一致。
3. **清理核心注册、构建、CI 与文档**：
   - `plugins/catalog.ts`、`apps/daemon/src/plugins.ts`、`apps/daemon/src/plugin-server.ts`：移除 `matters-next` 展示项与别名（保留通用 `exclusiveCapabilities: ['session-grouping']` 冲突机制供未来三方插件使用）；
   - `scripts/build-distributions.mjs`、`.github/workflows/release.yml`、`.github/workflows/verify.yml`：更新官方插件与分发包清单（11 → 10 个官方插件，18 → 17 个分发包）；
   - `pnpm-lock.yaml`：通过原生包管理命令重新生成；
   - 同步更新 `docs/plugins*.md`、`docs/matters*.md`、`docs/development*.md`、`apps/web/src/docs-site/arch-*`、`plugins/notify/README.md` / `SKILL.md` 及冲突/打包相关测试。

---

## 七、三阶段实施计划与验收标准

### 阶段 1｜底座重构与托管机制升级

- **范围**：
  - 扩展 `packages/core/src/plugin.ts` 与 `apps/daemon/src/server/session-hooks.ts` / `create.ts` / `workspace.ts`：`SessionCreationHook` 支持异步 `MaybePromise` 与标准 `{ text, pierMcp }` 返回；
  - 升级 `plugins/matters` 的 SQLite + PostgreSQL（v6 migration）表结构与 `matter_settings`（默认全部关闭）；
  - 改造 `plugins/matters/src/engine.ts`：接入 `onHumanSendLifecycle`，默认实现“插话不自动暂停 + 排队消费追踪 + 防旧结果误收口”、显式 `takeover / resume` 接口、回调附带完整终稿（≤30,000 字）。
- **验收**：
  - 实验开关关闭时，原版 `matters` 回归测试（含 Handover、Fork 血缘、回调认领、多租户、PostgreSQL）全绿；
  - 新增单测覆盖：人工 `start/steer/queue` 插话不暂停、排队消息未消费前不误收口、手动接管/恢复、`done`/`archived` 沿用原版行为。

### 阶段 2｜全 Runtime 自动归组与新版 Web 接入

- **范围**：
  - 在 `plugins/matters/src/` 实现模块化的 `grouping`（目录识别、候选查询、5 种决策、`intakeId` 驱动、重复停手硬拦截 + 软提示、确认后唤醒、安全撤销）；
  - 落地 `/api/matters/settings`、`/roots`、`/intake/*`、2 个 MCP 工具（`matter_intake_candidates` / `matter_route`）及对应 CLI 命令；
  - 升级 `plugins/matters/src/web/`：迁至 `home.context-pills`、新增 `home.attention`、`composer.top`（含重复任务三按钮）、`settings.plugin`、管理页目录维护与气泡标签折叠。
- **验收**：
  - 覆盖通道 1（Codex / Agy CLI / Claude / ACP，自动挂标准 `pierMcp`）和通道 2（Agy App / Pi / ZCode 等无动态 MCP 运行时，走 `pier matter intake` CLI）的端到端归组测试；
  - 覆盖：默认关闭零注入、重复任务停手 + 派发拦截 + 三按钮闭环、同仓多 Worktree 识别为同一项目、跨仓绑定、撤销防误删、SQLite 与 PostgreSQL 并发一致性、桌面/移动与浅深色 UI 验收。

### 阶段 3｜分工派发预设、角色提示词、Worktree 隔离与彻底下线 `matters-next`

- **范围**：
  - 接入 `work / plan / review` 分工模式、复用会话框 `ExecutionPanel` 的设置页模型预设、只读权限上限守卫（对不支持 `permissionMode` 的 Runtime 明确拒绝只读审查不静默放权）；
  - 迁入 `f45ce02` 提炼的通用角色提示词、只读自动 Git 基线与关联待审任务 Diff/方案摘要，并补齐 4 角色可选自定义提示词（保护底层协议与只读禁写硬边界）；
  - 接入异步版 Git Worktree 隔离（受独立子开关控制，默认关闭）与安全清理接口及顶部条 UI；
  - 删除 `plugins/matters-next/`，清理 `plugins/notify/` 双分支及全仓构建/CI/文档/测试引用。
- **验收**：
  - Worktree 创建、冲突警告、取消清理（保留有改动副本）、验收后合入校验清理全绿；
  - Notify 飞书按钮拍板、默认事项直派、全仓 `typecheck` / `build` / 分发包数量校验与串行测试全绿。
