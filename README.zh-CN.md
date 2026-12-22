<div align="center">

# AI Pier

**零入侵的多设备通用 Agent 事项指挥底座**

_不再在十几扇终端、多台机器和聊天窗口间充当“人肉路由器”。AI Pier 零入侵接管你本机与远端机器上已有的 Codex、Claude Code、Agy、Gemini/OpenCode 等原生 Agent，以 **「事项（Matter）+ 继承记忆 + 跨机委派」** 统一推进研发、深度调研、文档与自动化工作流——手机和电脑一样顺手，随时无缝切回原生客户端，亦可完全丢弃自带界面，基于 HTTP/SSE、SDK、MCP 与 React/Vue 组件自建你的 Agent 平台。_

<p>
  <a href="./README.md">English</a> &nbsp;·&nbsp; <strong>简体中文</strong>
</p>

<p>
  <a href="https://ai-pier.github.io/pier/?lang=zh"><strong>在线文档站</strong></a> &nbsp;·&nbsp;
  <a href="https://ai-pier.github.io/pier/demo/?lang=zh"><strong>60 秒在线交互体验</strong></a> &nbsp;·&nbsp;
  <a href="./docs/matters.md"><strong>事项与主控最佳实践</strong></a> &nbsp;·&nbsp;
  <a href="#快速开始">1 分钟上手</a> &nbsp;·&nbsp;
  <a href="#为什么选择-ai-pier">核心差异</a> &nbsp;·&nbsp;
  <a href="#系统架构">系统架构</a> &nbsp;·&nbsp;
  <a href="./examples/README.zh-CN.md">代码示例</a>
</p>

<p>
  <img src="https://img.shields.io/badge/License-MIT-111827?style=flat-square" alt="MIT 开源协议" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A524.12-111827?style=flat-square" alt="Node.js >= 24.12" />
  <img src="https://img.shields.io/badge/Protocol-HTTP%20%7C%20SSE%20%7C%20MCP%20%7C%20WSS-111827?style=flat-square" alt="开放协议" />
  <img src="https://img.shields.io/badge/UI%20Packages-React%2019%20%7C%20Vue%203-111827?style=flat-square" alt="React 19 与 Vue 3" />
  <img src="https://img.shields.io/badge/Scope-%40ai--pier-111827?style=flat-square" alt="@ai-pier scope" />
</p>

<br />

<img src="./docs/images/showcase-context-handoff.png" alt="AI Pier — 跨设备多 Agent 事项指挥与上下文直供" width="100%" />

</div>

---

## 为什么选择 AI Pier

大多数多 Agent 工具要么把你锁死在单一模型厂商，要么把产品骨架焊死在 `Git Repo → Worktree → PR`（离开写代码就难以运转）。**AI Pier** 从底座出发，提供 4 个截然不同的工程优势：

| 核心差异                             | AI Pier 怎么做                                                                                                                                                                         | 带给你的直接收益                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **1. 不止写代码（Matter-First）**    | 核心底座默认 **0 插件、100% 领域无关**；以「递归事项 + Pull-first 继承记忆 + 托管回调 + Handover 2.0 原子交接」组织任意长周期工作，`git`/`terminal`/`preview` 插件在非代码目录自动隐藏 | 一套工作台同时推进**软件研发、深度调研、方案文档、定时巡检与跨部门事项**，换主控不丢活 |
| **2. 零入侵保原味（Zero-Hijack）**   | 原生运行时始终是唯一事实源；独立会话与纯归类会话 **0 提示词注入**，绝不篡改或隔离 `~/.codex` / `~/.claude`；Pinned WSS 多机联邦直连原设备                                              | 100% 保留模型原生推理质量与高 Prompt 缓存命中率，随时无感切回原生终端或客户端          |
| **3. 实证智能路由与配额保护**        | 提供只读 `quota_read` / `route_recommend`，合并同账号多端共享额度池，在派发前阻断子会话隐式继承主控 `xhigh`，支持策略包 + 自然语言个人/事项偏好覆盖                                    | 告别额度黑盒与隐式高档烧额，低余量自动保护分流，开箱零心智负担                         |
| **4. 把复杂藏在 AI 后面 + 手机秒开** | 全平台内置 **AI 原生主控代配**（一句话配定时任务、通知、同步与规则，敏感凭据本地 `0600` 隔离）；移动端冷启动同步 JS 瘦身 **54.5%**（`581.9 KB`）+ `2 KB` 零闪白骨架                    | 告别配置表单墙；手机零安装秒开即用，支持裸路径文件链接与 `.pdf` 安全产物预览           |

---

## 四大高频场景（研发与非代码皆为一等公民）

1. **长周期通用事项协同（研发 × 调研 × 文档 × 汇报）**：在父事项沉淀事实基线与共享记忆，拆出子事项并行做竞品调研、文档定稿或产品发布；主控非阻塞统筹，通过结构化交付回执（`receipt`）与并行短窗合批唤醒收口，上下文过长时用 **Handover 2.0** 单事务原子交接主控，物理拦截旧主控误派。
2. **多机多模型并发研发与跨家族复核**：跨 Mac 与多台 Linux 开发机统一纳管 Codex、Claude Code、Agy、Gemini/OpenCode 等异构 Agent；同一事项下用擅长高速执行的模型并行实现，再由另一家族模型独立只读复核，消除单模型盲区。
3. **跨设备 `@session` 上下文直供（零复制粘贴）**：在任意对话敲 `@` 即可引用另一台机器、另一个运行时的实时或历史会话；同机或 MCP 会话传极轻引用，跨机非 MCP 自动附精炼摘要，点芯片右侧滑出实时原文。
4. **手机一等公民工作台 + 单会话密码分享**：通勤手机秒开处理审批、拍板、预览本地 Markdown/PDF 产物；也可对任意单条会话生成带密码、权限（只读/可续聊）和有效期的隔离分享链接（默认拒绝白名单严格隔离其他一切会话）。

---

## 一句话选型参考

- 只需要**单机写代码**且强依赖现成 Git Worktree / 一键 PR 按钮 → 可选专注代码场景的桌面 ADE；
- 只使用**单一厂商模型**与单一本机环境 → 厂商自带远程客户端即可满足；
- 需要**跨多台机器、多模型零锁定协同**，希望把**研发、调研、文档与自动化统一装进长周期「事项」**，或需要**开源可嵌入的 SDK / React·Vue / Webhook Hub 底座** → **AI Pier 正是为此而生**。

---

## 两条接入路径：开箱即用 vs 自由组装

不想定制？几分钟就能开箱跑起完整的多设备工作台或嵌入现成组件；想要深度定制？可以只取底层协议与插件扩展点，按需组装自己的 Agent 平台。

| 接入路径                                    | 适合场景                                                                                 | 使用方式                                                                                                                                                                                   |
| ------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **1. 开箱即用 · 完整多设备工作台**          | 个人或团队希望零前端开发，立刻在 PC 与手机端统一调度多机 Agent 会话                      | 把快速开始指令发给 Agent，或终端 1 行 `npx -y @ai-pier/setup`（新增机器同样 1 行 `npx -y @ai-pier/setup --hub ... --pair <CODE>` 入网）                                                    |
| **2. 开箱即用 · 嵌入现成组件 / 零代码 Hub** | 已有 React/Vue 产品或 Go/Python/Java/Serverless 平台，想快速嵌入实时会话面板             | 直接引入 `<PierSessionPicker />` + `<PierSessionEmbed />`（`@ai-pier/react` / `@ai-pier/vue`），可选部署 `Dockerfile.hub`（HMAC-SHA256 Webhook 鉴权/ACL/事件）                             |
| **3. 自由组装 · 自建 UI 与编排引擎**        | 平台团队需要打造定制化指挥台、自动化编排器或无头工作流                                   | 完全丢弃内置 Web 界面，直接基于 HTTP/SSE、`@ai-pier/sdk`（+ `/lifecycle`）、16 个核心 stdio MCP 工具、`@ai-pier/core/timeline` 或底层 `<MessageFlow />` / `<MessageBlock />` 拼装          |
| **4. 自由组装 · 嵌入式 Hub 与开放插件**     | 需要打通企业 SSO、私有 Agent 运行时、内部代理网关或自定义 CLI 工作流（无需 Fork 核心仓） | 进程内嵌入 `@ai-pier/hub`（`createPierHub`）+ `createPierNode`，按需挂载 [`RuntimeExtension`](./docs/runtime-extensions.md)、[`ProviderExtension` 或 `CliExtension`](./docs/extensions.md) |

---

## 核心场景与能力样板间

启动服务后打开 `/examples/` 即可零配置、零私有接口调用体验全部典型场景；同一套界面也直接作用于你的真实多设备工作区。

### 1. 跨设备上下文直供（在 Mac 的 Codex 中 `@` 开发机的 Agy 会话）

最经典、每天都会用到的多设备工作流：你在 **Linux 开发机的 Agy App / Claude Code** 里排查完一个接口超时或堆栈根因，切回 **Mac 的 Codex** 改代码（或反过来）——不用再手动复制大段日志和结论，直接敲 **`@`** 即可把另一台机器上的会话上下文传过来。

- **在任意对话敲 `@`（或命令行 `pier send --mention`）**：跨设备、跨运行时联想并提及任意在线或历史会话。
- **自动省 Token 解析**：同机或已开协作（MCP）只传极轻量结构化引用；跨设备且未开协作时，自动从源设备提取精炼结论摘要随消息投递。
- **一键穿透预览**：发出后渲染为干净的可点击 `@会话标题` 芯片，点一下右侧即可滑出源设备会话的实时原位记录，不打断当前节奏。

> 底层原语：`SessionMention`、`pier send --mention`、`GET /api/sessions/search`、`session_read`、`POST /api/sessions/:id/messages`

<img src="./docs/images/showcase-context-handoff.png" alt="跨设备上下文直供 — 在 Mac Codex 中 @ 开发机 Agy App 会话" width="100%" />

### 2. 全会话网状协作（Mesh）

打破跨设备、跨模型运行时的会话孤岛。分散在 Linux 构建机、Mac 工作站上的任意会话都可以互相发现、即时拉取对方最近上下文（`session_read`）、携带本机截图跨设备投递消息（`session_send` + `imagePaths`），实现跨模型交叉 Review 与接力排障。

> 底层原语：`sessions_find`、`session_read`、`session_send`（支持跨设备传图）、`operation_get`

<img src="./docs/images/showcase-mesh.png" alt="全会话网状协作画布" width="100%" />

### 3. 千级会话工作台与原生渲染底座（Console）

**手机端**从会话列表开始。长按会话行打开操作菜单，通过底部标签栏进入「搜索」和「更多」，点悬浮按钮新建对话。系统返回键先关闭浮层，再回列表。52 px 详情顶栏分为返回、会话信息和操作三个热区。工具从底部弹出三列宫格，回看长对话时可用悬浮目录跳转。

**桌面端**顶栏随对话分栏宽度调整。用目录按钮跳转到提问，或从 **⋯** 重命名、分享会话。详见[工作台指南](./docs/workspace.md)。

- **清爽的注意力分流**：统一时间序会话列表 + `可协作` 标签 + 按时间 / 项目 / 设备筛选；「待介入」聚焦此刻需要审批/输入的实时阻塞与 72 小时内的近期失败（主动暂停和陈旧历史不打扰，单条/批量清理跨端持久化且锚定失败事件本身）。
- **原生 `@session` 会话提及**：在任意对话或新建会话框输入 `@`（或点 `@` 按钮）即可智能联想并提及同机或跨设备会话；发出后渲染为干净的可点击内联芯片，点击即在右侧滑出穿透预览抽屉。底层自动按场景精简 token（同机或已开协作纯引用，跨设备未开协作自动附精炼结论摘要）。
- **完整原生渲染**：可折叠工作步骤、按需延迟加载工具详情、流式代码差异、缩放图库、互动卡片、QuickJS 沙箱 HTML 看板——全部抽离在 `@ai-pier/react` 与 `@ai-pier/vue` 中供外部宿主复用。
- **单会话密码分享**：为任意指定会话设置独立密码、权限（`仅查看` 或 `允许续聊`）与有效期，支持改密与立即撤销，服务端通过默认拒绝白名单严格隔离其他一切会话与设备。

> 底层原语：`GET /api/sessions`（ETag 304）、`GET /api/events`（SSE）、`SessionMention`、`POST /api/sessions/:id/shares`、`MessageFlow`

<img src="./docs/images/showcase-console.png" alt="千级会话工作台与原生渲染底座" width="100%" />

---

## 系统架构

```mermaid
flowchart LR
  subgraph Devices["源设备（macOS / Linux / Windows）"]
    R1["Codex CLI"]
    R2["Claude Code"]
    R3["自定义 RuntimeExtension v1"]
    N["采集节点 Daemon（持有原生事实）"]
    R1 & R2 & R3 --> N
  end

  subgraph Hub["汇总中心 / 本地 Daemon（Fastify + SQLite）"]
    FED["多设备路由与证书固定 WSS"]
    AUTH["鉴权与单会话分享硬隔离"]
    EVT["可重放事件流（SSE）与幂等投递账本"]
    N <-->|"Pinned WSS / JSON-RPC"| FED
    FED --- EVT
    FED --- AUTH
  end

  subgraph Primitives["开放平台原语层"]
    HTTP["HTTP / SSE 协议"]
    MCP["Stdio MCP 服务（16 个核心工具）"]
    SDK["@ai-pier/sdk + 生命周期"]
    CLI["pier 命令行"]
  end

  Hub --> HTTP & MCP & SDK & CLI

  subgraph Consumers["直接使用、按需嵌入或完全自建"]
    WEB["自带 Web 样板间（会话工作台 · 跨机 @ 上下文 · 协作网）"]
    CUSTOM["自建 Agent 指挥平台（React · Vue · 移动端 · 编排器）"]
    GUEST["独立隔离的单会话分享访客页"]
  end

  SDK & HTTP --> WEB & CUSTOM & GUEST
  MCP -->|"跨会话发现、传图续聊与跨设备派发"| Devices
```

---

## 核心能力矩阵

| 能力维度                                     | 核心特性                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **多设备联邦聚合与一键入网**                 | 将开发机、Mac 与算力节点通过证书指纹固定的 WSS 接入同一汇总中心——支持一键后台入网（`pier connect --hub ... --pair <短配对码>` / `status` / `disconnect --stop`）、免配对码登录直连入网（`pier join --hub`）、设备元数据上报与离线设备定期清理（`DELETE /api/devices/offline`），以及桌面/IDE 进程内采集节点（`createPierNode`）。                                                                                                                                                                                                       |
| **三形态底座：自托管、嵌入式 & Webhook Hub** | 既可直接运行 `@ai-pier/cli` 作为独立自托管中心，也可通过 `Dockerfile.hub` + 环境变量启动零代码 Webhook 托管 Hub（HMAC-SHA256 签名委托鉴权/ACL/事件推送 + Chrome PNA 预检），或在自有 Node 24 后端内嵌 `@ai-pier/hub`（`createPierHub`）接入 `HubAuthPolicy`、批量会话状态查询（`POST /api/sessions/status`）、单会话能力凭证（`pier grant`）与进程内 `onEvent` 回调。                                                                                                                                                                   |
| **跨会话 MCP 协作与 Agent Skill**            | 标准 stdio MCP 服务（`pier mcp --access read \| read-write`），提供 16 个核心工具（含 `workspace_devices`、`sessions_find`、`session_read`、事件驱动 `session_wait`、`session_send` 跨设备传图与 `mentions`、`session_fork`、`workspace_session_create`、通道管理）；并内置标准 [`ai-pier` Agent Skill](./skills/ai-pier/SKILL.md)（支持 `pier skill print` / `pier skill install`），让任意命令行 Agent 零摸索熟练使用 `pier`。                                                                                                        |
| **可插拔多级事项、继承记忆与多主控托管**     | 基于 [`PierPlugin`](./docs/matters.md) 插件接入（独立 `matters.sqlite`，`pier plugin add matters`）：支持零手工自举（`pier matter start` / `matter_bootstrap`）、跨事项「主控」Tab 与切事项记忆会话、祖先记忆继承（可替换 `MatterMemoryStore`）、同事项 `@` 优先、会话顶部待拍板决策卡及多主控非阻塞派发验收，对独立与 `organize` 会话保持绝对零污染。                                                                                                                                                                                  |
| **原生 `@session` 会话提及**                 | 贯穿 Core、Daemon、HTTP、SDK、MCP、CLI（`--mention <id[:mode]>`）、`@ai-pier/react`（`onOpenMention`）与 Web 前端的公共原语。默认按设备与协作状态智能决策（同机/已开 MCP 纯引用零 token 冗余；跨设备未开 MCP 自动附精炼摘要），单会话访客严格拦截（`403`）。                                                                                                                                                                                                                                                                            |
| **模型通道、按协议默认网关与无损 Fork 切换** | 在原生 CLI 认证与任意自定义/扩展代理网关（`openai-responses`、`anthropic-messages`、`openai-chat`）之间快速切换，绝不污染 `~/.codex/config.toml` 或 `~/.claude/settings.json`。支持按 `wireApi` 设为默认网关（`pier provider default` / Web 一键星标，新建会话自动走默认且绝不劫持既有原生会话）、开源双协议快捷模板（**Magpie** / **CLIProxyAPI** / **LiteLLM** / 自定义）、一条命令安装通道扩展（`pier provider extension add`）、上游 `/models` 实时发现与无损 Fork 切换。                                                           |
| **单会话密码分享**                           | 贯穿 Core、Daemon、CLI（`pier share`）、SDK（`createSessionShare` / `loginShare`）与 Web 界面的通用能力。`scrypt` 加盐哈希、`read-only` / `reply` 双模式、有效期、改密即踢、立即撤销、路径脱敏与 API/SSE 默认拒绝隔离。                                                                                                                                                                                                                                                                                                                 |
| **可嵌入 React / Vue 组件**                  | 直接从 `@ai-pier/react` / `@ai-pier/vue` 引入开箱即用的 `PierSessionPicker` 与 `PierSessionEmbed`（内置 SSE、向上滚动无感加载历史、`onOpenFile` 透传、渐进式 `enableDeliveryControls` 运行中 `steer`/`queue`、`enableQuestions` 与可独立复用的 `<PierQuestionCard />`、审批、中断与凭证续期），或组合底层 `MessageFlow` / `HtmlPreview` 与 `@ai-pier/core/timeline`。                                                                                                                                                                   |
| **开放插件扩展点（无需 Fork）**              | 通过 [PierPlugin v1](./docs/plugins.md) 开发跨设备全栈插件（同构 `node()` RPC、出站 WSS `openDeviceStream`、`appendComposerContext`、`registerWorkspaceView({ placement })`、`registerSidePaneTab({ watchVisibility })`、`registerCommand`、渐进式 `skills`、`pier serve` 单插件启动故障隔离与 `/api/plugins/diagnostics`，以及 10 大官方 `@ai-pier/plugin-*` 插件）。专项扩展包括 [`RuntimeExtension` v1](./docs/runtime-extensions.md)、[`ProviderExtension` v1](./docs/extensions.md) 与 [`CliExtension` v1](./docs/extensions.md)。 |
| **幂等投递与断线恢复**                       | 调用方生成 UUID `requestId`、SQLite 按会话写锁与投递账本、基于 `ETag`/`revision` 的紧凑读取缓存、支持游标重放与自动重置的 SSE 订阅。                                                                                                                                                                                                                                                                                                                                                                                                    |

---

### 事项主控工作方式（实战最佳实践）

> **推荐阅读**：直接查看完整指南 **[事项（Matters）、共享记忆与主控协调器最佳实践](./docs/matters.md)**，内含可直接复制的 5 套共享记忆模板、多路独立 `git worktree` 零冲突并行工作流、侧栏速切（`⌘J` / `Ctrl+J`、一键归档与 `清理 N`）、`PierSidePane` 终端/浏览器同屏检视及托管生命周期治理。

Pier 默认加载 0 个能力插件，核心 MCP 只读 7 个工具、读写 16 个。在 CLI 工作区，管理员可直接在左侧导航栏的「**插件**」（或独立「**设置**」页）一键安装随 CLI 打包的官方插件，也可运行 `pier plugin add matters`（或 `@ai-pier/plugin-matters`，按需搭配 `terminal`、`preview`、`usage`、`files`、`git`、`screen`、`cron`）。后台服务已运行时执行 `pier connect --restart`，刷新网页并重新连接 MCP，启用 Matters 后即可获得只读 9 个、读写 26 个工具。嵌入时显式传入 `createPierHub({ stateDir, plugins: [createMattersPlugin()] })`。详见 [PierPlugin v1](./docs/plugins.md)。

1. 先用 `matter_context` 或 `pier matter show` 查花名册。大事项可用 `onlyActive`、`query`、`includeDescendants` 缩小范围。跳过无关的 `fresh`、`done`、`archived`，只用 `session_read` 或 `pier read` 深读相关的 `stale`、`unindexed` 或命中会话。读后或阶段收口时用 `matter_session_note` 或 `pier matter note` 回写短摘要、标签和工作状态，供同组主控复用。
2. **开发、排障、多文件改动、长单测以及需可见、介入或验收的独立交付，必须用 `matter_dispatch` 或 `pier matter dispatch` 派发正式事项子会话。** 严禁用运行时私有 subagent（`invoke_subagent`、`Agent`、`spawn_agent`）替代。用户与同组主控在事项中无法看到或接管这些任务。原生 subagent 仅限单回合内无独立交付物的一次性只读检索。
3. 用 `supervisorSessionId` 或 `--supervisor` 指定自身会话以接收回调，子会话默认继承主控的运行时、目录、设备及兼容配置。仅当用户指定或任务确需特长时切换，例如用 Codex/Claude 严谨评审、用支持生图或多模态交互的模型、指定远程 `deviceId`。先用 `workspace_devices` 或 `pier doctor` 探测能力。周知子会话用 `session_send` 或 `pier send --as-agent`，避免暂停回调。
4. 主控默认 `collaborate`，普通成员归类默认 `organize`，零注入。显式模式优先。派发的子会话参与协作。

## 快速开始

### 1. 1 分钟开箱 — 本机 Mac、Linux、Windows 与 SSH 开发机自动适配

无需克隆仓库、无需先用 `nvm` 切 Node 24（兼容 **Node.js 18+**），也不用背 SSH 端口转发命令。

在 **Windows x64 或 arm64** 上打开 Windows PowerShell 5.1 或更高版本，运行[一键安装脚本](./packages/setup/README.md#windows)即可自动准备 Node。

```powershell
irm https://raw.githubusercontent.com/ai-pier/pier/main/packages/setup/install.ps1 | iex
```

**方式 A：直接发给你的 Agent（最省心，推荐）**

把下面这段话直接复制给 **Claude Code / Codex / Antigravity**：

```text
请在本机运行 `npx -y @ai-pier/setup --json` 安装并启动 AI Pier（自动准备 Node 24、探测本机 Agent 运行时、装齐推荐官方插件与 Skill 并启动后台服务）。
读取输出的 JSON 后回复我：
1. 如果 `isSsh` 为 true，请直接把 `access.sshForwardCommand`、`access.ideAutoForwardHint` 和 `access.loginUrl` 发给我（提醒我：若在 VS Code / Cursor / Antigravity Remote-SSH 中，4477 通常会自动转发，直接点开登录链接即可）；
2. 如果 `isSsh` 为 false，请直接把 `access.loginUrl` 发给我打开工作台；
3. 如果 `warnings` 非空，简短列出需要我关注的项目。
```

**方式 B：终端 1 行开箱**

```sh
# 自动准备 Node 24、探测并注册本机运行时、安装推荐官方插件与 Skill，并后台启动 Pier
npx -y @ai-pier/setup

# 只需要核心底座（跳过推荐官方插件）
npx -y @ai-pier/setup --minimal
```

> **远程 SSH 开发机？** `@ai-pier/setup` 会自动识别 SSH 环境、切入无头模式并打印可直接复制执行的真实 `ssh -N -L ...` 转发命令与 10 分钟一次性登录链接；如果你在 VS Code / Cursor / Antigravity Remote-SSH 中，4477 端口通常会自动转发，直接打开链接即可。
>
> **希望手动全局安装（需本机已有 Node.js `>= 24.12`）？** 可依次执行 `npm install -g @ai-pier/cli && pier runtime add codex claude agy-app && pier connect --restart && pier open --print`，详见[快速开始与示例](./examples/README.zh-CN.md)和 [`@ai-pier/setup`](./packages/setup/README.md)。

### 2. 多机互联与手机直连（1 行入网）

```sh
# 方案 A：个人零服务器（Tailscale）— 在常开中心机运行，自动开启私有 HTTPS 并签发配对码
pier expose tailscale
# 在第二台机器执行输出的 1 行命令（新机器无需预装 Node 24 / Pier，一步装好并入网）：
npx -y @ai-pier/setup --hub https://<your-node>.tailnet.ts.net --pair <CODE>
# 手机或另一台电脑浏览器直开（无需端口转发）：
pier open --tailscale --print

# 方案 B：已有 HTTPS 入口 — 中心机生成短码，节点机同样 1 行入网
pier pair-code --origin https://pier.example
npx -y @ai-pier/setup --hub https://pier.example --pair <CODE>
# （若目标机已装 @ai-pier/cli，也可直接运行 pier connect --hub https://pier.example --pair <CODE>）
```

- **核验在线设备**：中心机运行 `pier workspace-devices`，节点机运行 `pier status`
- **个人零服务器完整指南**：[零服务器多设备方案（Tailscale Serve）](./docs/zero-server-tailscale.md)
- **零依赖体验样板间**：直接访问 `http://127.0.0.1:4477/examples/`
- **干净退出或解绑**：节点端运行 `pier disconnect --stop`；中心端移除设备运行 `pier revoke-device <deviceId>`
- **从源码运行或二次开发**：`git clone https://github.com/ai-pier/pier.git && cd pier && bash start-device.sh`

### 3. 为 Agent 接入跨会话 MCP 工具

在你的 Agent 宿主中注册 `pier mcp`（`--access read` 为只读发现，`--access read-write` 开启跨会话投递、传图与跨设备派发）：

```json
{
  "command": "pier",
  "args": ["mcp", "--access", "read-write"]
}
```

### 4. 为指定单个会话生成密码分享链接（Web / CLI / SDK）

```sh
# 创建单会话加密分享（省略 --password 时自动生成 12 位随机密码）
pier share create "$SESSION_ID" --mode read-only --ttl 24 --origin https://pier.example

# 改密（旧访客令牌立即失效）或立即撤销
pier share password "$SESSION_ID" "$SHARE_ID" --password "new-secret-pass"
pier share revoke "$SESSION_ID" "$SHARE_ID"
```

---

## 可运行代码示例

除浏览器内 `/examples/` 交互式样板间外，仓库还在 `examples/` 目录提供了直接基于 `@ai-pier/sdk` 编写的独立 TypeScript 示例：

| 示例                  | 演示场景                                                                                                                              | 文件                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **跨设备上下文直供**  | 把 Linux 开发机上 Agy / Claude 会话的排查上下文通过 `@session` 提及（`client.send(..., { mentions })`）直接传递给 Mac 上的 Codex 会话 | [examples/cross-device-context/handoff-context.ts](./examples/cross-device-context/handoff-context.ts) · [说明](./examples/cross-device-context/README.zh-CN.md) |
| **网状跨模型 Review** | 跨设备检索目标会话（`findWorkspaceSessions`）、带 `ifRevision` 缓存读取上下文并经 `session_send` 发起交叉评审                         | [examples/mesh-review/cross-review.ts](./examples/mesh-review/cross-review.ts) · [说明](./examples/mesh-review/README.md)                                        |
| **单会话密码分享**    | 拥有者创建隔离分享、访客经 `loginShare()` 换取受限令牌、验证访问全量目录被 `403` 拦截并即时撤销                                       | [examples/session-share/share-session.ts](./examples/session-share/share-session.ts) · [说明](./examples/session-share/README.md)                                |

运行方法见 [examples/README.zh-CN.md](./examples/README.zh-CN.md)。

---

## Monorepo 包清单（`@ai-pier/*`）

| 包名                 | 职责                                                                                                                                             | 文档                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `@ai-pier/cli`       | CLI（`pier`）、Fastify HTTP/SSE/WSS 服务端、SQLite 账本、MCP 服务与内置 Web 样板间                                                               | [apps/daemon/README.md](./apps/daemon/README.md)                   |
| `@ai-pier/hub`       | 可嵌入宿主 BFF/平台的多用户 Hub 服务端（`createPierHub`），支持 `HubAuthPolicy`、登录直连入网、免密单会话能力凭证与 `onEvent` 回调               | [packages/hub/README.md](./packages/hub/README.md)                 |
| `@ai-pier/core`      | 会话、消息、事件、分享与 `RuntimeExtension` v1 协议契约；无 UI 时间线与流式归约函数                                                              | [docs/integration.md](./docs/integration.md)                       |
| `@ai-pier/sdk`       | 类型安全 HTTP/SSE 客户端、本机鉴权入口（`/local`）、MCP 配置生成与框架无关生命周期（`/lifecycle`）                                               | [packages/sdk/README.zh-CN.md](./packages/sdk/README.zh-CN.md)     |
| `@ai-pier/react`     | 可嵌入 React 19 的 `MessageFlow`、`RunningBar`、`TurnImages`、`CardHost` 与 QuickJS `HtmlPreview`                                                | [packages/react/README.zh-CN.md](./packages/react/README.zh-CN.md) |
| `@ai-pier/vue`       | 可嵌入 Vue 3（`>= 3.3.8`）的 `MessageFlow`、`MessageBlock`、作用域插槽、自定义卡片注册表与 `HtmlPreview`                                         | [packages/vue/README.zh-CN.md](./packages/vue/README.zh-CN.md)     |
| `@ai-pier/setup`     | 零依赖一键开箱引导包（`npx -y @ai-pier/setup` / `install.sh` / `install.ps1`，兼容 Node 18+，自动准备 Node 24、运行时、插件与 SSH 适配）         | [packages/setup/README.md](./packages/setup/README.md)             |
| `@ai-pier/runtime-*` | 独立运行时适配器（Codex CLI、Claude Code、Agy CLI、Agy App），位于 [`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) | [docs/runtime-extensions.md](./docs/runtime-extensions.md)         |

### 官方插件矩阵（`@ai-pier/plugin-*`，10 大内置短名别名）

一行装齐全部 10 个官方 `PierPlugin v1` 插件（或按需只选其中几个短名）：

```sh
pier plugin add matters terminal preview files git screen cron usage notify sync
```

| 短名别名   | 包名                       | 核心能力、CLI、MCP / Skill 与跨设备支持                                                                                                                                            | 文档                                                       |
| ---------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `matters`  | `@ai-pier/plugin-matters`  | 递归多级事项、共享记忆、托管验收、零手工自举（`pier matter start` / `matter_bootstrap`）、跨事项「主控」Tab 与会话顶部待拍板决策卡（`pier matter`，10 个 `matter_*` MCP 工具）     | [plugins/matters/README.md](./plugins/matters/README.md)   |
| `terminal` | `@ai-pier/plugin-terminal` | `xterm.js` 本地与跨设备交互式 PTY 终端（`node()` + 出站 `openDeviceStream` + 输出回填 Composer，`pier terminal`）                                                                  | [plugins/terminal/README.md](./plugins/terminal/README.md) |
| `preview`  | `@ai-pier/plugin-preview`  | 本地与跨设备 Dev Server 无头浏览器预览（回环防 SSRF）+ 选元素 / 截图一键回传输入框（`pier preview`，5 个 `preview_*` MCP 工具）                                                    | [plugins/preview/README.md](./plugins/preview/README.md)   |
| `files`    | `@ai-pier/plugin-files`    | 跨设备工作区文件浏览、检索与安全文本编辑（`realpath` 沙箱隔离与乐观锁校验，`pier files`，只读 `files_*` MCP，`ai-pier-files` Skill）                                               | [plugins/files/README.md](./plugins/files/README.md)       |
| `git`      | `@ai-pier/plugin-git`      | 跨设备 Git Diff 评审、行级批注回传输入框与本地提交（`pier git`，只读 `git_*` MCP，`pier-git` Skill；非 Git 目录通过 `watchVisibility` 自动隐藏）                                   | [plugins/git/README.md](./plugins/git/README.md)           |
| `screen`   | `@ai-pier/plugin-screen`   | 跨设备只读 / 交互式远程桌面观测（VNC over 出站 WSS，兼容 RFB 3.3/3.7/3.8，loopback-only 防 SSRF，服务端只读过滤与一键截图进草稿，`pier screen`，`pier-screen` Skill）              | [plugins/screen/README.md](./plugins/screen/README.md)     |
| `cron`     | `@ai-pier/plugin-cron`     | 定时与一次性自动化任务（5 字段 Cron + IANA 时区/DST，SQLite 持久化与防重入锁，支持唤醒已有或新建会话，`pier cron`，6 个 `cron_*` MCP 工具，`pier-cron` Skill，左栏主视图）         | [plugins/cron/README.md](./plugins/cron/README.md)         |
| `usage`    | `@ai-pier/plugin-usage`    | 多通道 & 跨设备联邦 Token 用量统计（归入左栏「更多」与 `⌘K`，`pier usage`，只读 `usage_*` MCP，支持嵌入 `@ai-pier/plugin-usage/ui` React 与 `@ai-pier/plugin-usage/vue` Vue 看板） | [plugins/usage/README.md](./plugins/usage/README.md)       |
| `notify`   | `@ai-pier/plugin-notify`   | 防打扰主动触达与移动闭环（4 类事件精准推送、在看自动静默、PWA Web Push 与飞书长连接交互卡片审批/拍板/追问，`pier notify`，只读 `notify_status` MCP）                               | [plugins/notify/README.md](./plugins/notify/README.md)     |
| `sync`     | `@ai-pier/plugin-sync`     | 跨设备记忆/技能/规则/MCP 双向同步（Hub 中心标准库 + 可选私有 Git 单向备份、三方合并、Dry-run 预览与冲突副本、零污染局部写入与无损回滚，`pier sync`，2 个只读 `sync_*` MCP 工具）   | [plugins/sync/README.md](./plugins/sync/README.md)         |

---

## 完整文档导航

中英文双语文档总览见 [docs/README.md](./docs/README.md)：

| 主题                                | 简体中文                                                         | English                                                                |
| ----------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **使用会话工作区与单会话分享**      | [docs/workspace.md](./docs/workspace.md)                         | [docs/workspace.en.md](./docs/workspace.en.md)                         |
| **事项、共享记忆与主控最佳实践**    | [docs/matters.md](./docs/matters.md)                             | [docs/matters.en.md](./docs/matters.en.md)                             |
| **多设备汇总中心与配对**            | [docs/multi-device.md](./docs/multi-device.md)                   | [docs/multi-device.en.md](./docs/multi-device.en.md)                   |
| **零服务器多设备方案（Tailscale）** | [docs/zero-server-tailscale.md](./docs/zero-server-tailscale.md) | [docs/zero-server-tailscale.en.md](./docs/zero-server-tailscale.en.md) |
| **CLI、MCP 与 HTTP 接口参考**       | [docs/api.md](./docs/api.md)                                     | [docs/api.en.md](./docs/api.en.md)                                     |
| **Agent CLI 技能（`ai-pier`）**     | [skills/ai-pier/SKILL.md](./skills/ai-pier/SKILL.md)             | [skills/ai-pier/SKILL.md](./skills/ai-pier/SKILL.md)                   |
| **架构设计、生命周期与嵌入指南**    | [docs/integration.md](./docs/integration.md)                     | [docs/architecture.md](./docs/architecture.md)                         |
| **PierPlugin v1 与 10 大官方插件**  | [docs/plugins.md](./docs/plugins.md)                             | [docs/plugins.en.md](./docs/plugins.en.md)                             |
| **运行时扩展（协议 v1）**           | [docs/runtime-extensions.md](./docs/runtime-extensions.md)       | [docs/runtime-extensions.en.md](./docs/runtime-extensions.en.md)       |
| **代理网关与 CLI 插件扩展指南**     | [docs/extensions.md](./docs/extensions.md)                       | [docs/extensions.en.md](./docs/extensions.en.md)                       |
| **开发、测试、打包与免密发包**      | [docs/development.md](./docs/development.md)                     | [docs/development.en.md](./docs/development.en.md)                     |
| **包命名与扩展边界**                | [docs/naming.md](./docs/naming.md)                               | —                                                                      |

---

## 已验证的原生客户端

| 来源                            | 已验证版本                             | 续聊条件                                                                                                                                   |
| ------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Codex CLI**                   | `0.167.2`（`@ai-pier/runtime-codex`）  | 原工作目录可用；app-server 确认写入归属；新增标准 `read-only` 权限模式与零消息即时 `thread/fork`                                           |
| **Claude Code**                 | `2.1.296`（`@ai-pier/runtime-claude`） | 原工作目录可用；原生会话未被其他活跃客户端占用；支持 `plan`/`ask`/`auto`/`full-access` 与 `--fork-session`                                 |
| **Agy CLI**                     | `@ai-pier/runtime-agy`                 | 本机具备 `agy acp`；支持流式、图片、新建、动态 MCP 与原生 ACP `session/fork`                                                               |
| **Agy App**                     | `@ai-pier/runtime-agy-app`             | 开箱支持只读发现；启用内置 Sidecar `agentapi` 桥接后解锁续聊、新建、图片落盘传递与跨会话 MCP                                               |
| **Gemini CLI / OpenCode / ACP** | `@ai-pier/runtime-acp`                 | 本机已装并登录对应 ACP CLI（安装器自动探测 `gemini` / `opencode`，或用 `pier runtime add gemini opencode`；自定义 ACP 走 `acp --options`） |
| **自定义运行时**                | `RuntimeExtension` v1                  | 由各适配器按能力声明（`list` / `lookup` / `read` / `send`，可选 `create`、`fork`、中断、传图、审批与 `sessionMcp`）                        |

图片、模型目录、思考深度、权限模式、中断与审批能力均由原会话对应的运行时实时声明。官方运行时适配器已统一时间线语义对齐：支持图文同气泡展示，精准区分 `phase: 'commentary'` 过程说明与顶层正式回复 `phase: 'final_answer'`。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
