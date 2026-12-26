# 架构、接入与扩展

[English](./architecture.md) · **简体中文** · [1 分钟开箱](../examples/README.zh-CN.md) · [API 参考](api.md) · [插件标准](plugins.md) · [开发与验证](development.md)

**开放的多设备 Agent 控制面底座：可整套开箱、按组件嵌入现有 React 19 / Vue 3 产品，或完全丢弃自带前端直连协议自建指挥台。** 原生运行时始终持有对话与执行事实，控制面负责稳定寻址、权限校验、可重放事件与跨设备路由。

| 你的目标                      | 推荐接入粒度                                                      | 入口                                                                          |
| ----------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **直接使用完整工作台**        | 1 分钟开箱 + 内置 Web 样板间                                      | [1 分钟开箱](../examples/README.zh-CN.md) · [工作台指南](workspace.md)        |
| **几行代码嵌入现有产品**      | `<PierSessionPicker />` + `<PierSessionEmbed />` + 5 大嵌入式原语 | [接入现有界面](#接入现有界面)                                                 |
| **Agent 跨机协作 / 自建编排** | 16 核心 MCP 工具、HTTP/SSE 与 `@ai-pier/sdk/lifecycle`            | [CLI / MCP / HTTP 参考](api.md) · [怎么扩展](#怎么扩展)                       |
| **多租户 BFF / 私有运行时**   | 嵌入式 `@ai-pier/hub`、`PierPlugin v1` 与 `RuntimeExtension v1`   | [平台化 Hub](../packages/hub/README.md) · [运行时扩展](runtime-extensions.md) |

## 架构与职责

| 层       | 当前实现                                                                    | 职责                                                                                                                                                     |
| -------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 来源     | [运行时扩展](runtime-extensions.md)                                         | 发现原生会话，读取原生历史和执行状态，向当前有权处理的运行时投递操作。原生运行时持有对话和执行事实。                                                     |
| 共享契约 | `packages/core`                                                             | 定义消息、轮次、状态、事件及能力。`selectExchanges`、`groupWorkSteps` 将事实组织成可展示的会话片段和工作过程。                                           |
| 访问服务 | `apps/daemon`、`packages/sdk`                                               | 按稳定会话 ID 寻址，经项目范围和原生能力校验后提供 HTTP、SSE、CLI 和 MCP。SQLite 保留操作回执和可重放的事件元数据，正文从来源读取。                      |
| 展示     | `packages/react`、`packages/vue`、`apps/web`                                | 提供消息流、工具过程、运行状态、图片和 HTML 预览。独立 Web 组合目录、阅读和续聊。Vue 使用 Veaury 复用富内容渲染，运行条和工作过程的折叠控件由 Vue 管理。 |
| 配置扩展 | [ai-pier/runtime-extensions](https://github.com/ai-pier/runtime-extensions) | 为宿主启动的 Codex app-server 生成 provider 参数和子进程环境，并提供共用的 Codex 协议转换函数。                                                          |

```mermaid
flowchart LR
  N[原生运行时] --> D[原生适配器与 daemon]
  D --> A[主 Agent / SDK / CLI / MCP]
  D --> F[共享消息与状态]
  B[业务 Agent 历史与实时事件] --> H[宿主来源映射]
  H --> F
  F --> V[React / Vue 展示]
```

嵌入业务产品时，宿主持有会话路由、登录授权、分页、发送、审批和任务调度。组件接收已归一化的展示数据和宿主回调。消息完成、轮次结束、工具完成分别记录，`Activity` 和可续聊的 `access` 独立。工具、审批、附件等按来源实际提供的能力显示。

## 选择接入方式

| 你的应用                                 | 从这里开始                                |
| ---------------------------------------- | ----------------------------------------- |
| 用户在浏览器查找并续聊自己的会话         | [使用会话工作区](workspace.md)            |
| Agent 需要查看其他设备的目录、读取或投递 | [MCP 工具](api.md#mcp-接入)               |
| CLI 或服务需要访问原生会话和设备         | [SDK 快速开始](../packages/sdk/README.md) |
| 现有产品希望嵌入消息详情                 | [接入现有界面](#接入现有界面)             |

## 会话读取、投递与更新

通过 SDK 创建会话时调用 `create(agent, cwd, text, requestId, { images, settings })`，返回的 `sessionId` 可用于后续读取和续聊。用 `createModels(agent, cwd)` 读取该来源和目录下的可选模型及思考深度，将选择传入 `settings` 即可应用到首轮。目录必须是服务所在机器可访问、且在授权范围内的目录。创建使用调用方提供的请求 ID 记录结果，重复提交同一请求可查询原回执。

- **读和缓存**。主 Agent 按服务、会话 ID 和 `turns` 窗口保存 `revision` 与正文。手上已有同一窗口正文时传 `ifRevision`，服务复核当前来源与权限后，内容相同只返回 `{ changed: false, revision }`。这样减少传输和主 Agent 上下文，原生读取仍然发生。图形界面可按会话缓存 `read` 的详情，独立 Web 使用 TanStack Query。
- **会话目录**。`list()` 和 `find()` 读取直连服务已发布的目录。通过已配对节点使用 `findWorkspaceSessions()`、`pier find --workspace` 或 `sessions_find` 时，查询由中心处理。中心使用各设备的已发布快照，单次查询无需扫描原生历史。Node SDK 与 MCP 继续通过完整 ID 访问同一个会话。
- **目录缓存**。按连接与授权范围、检索词、设备、Agent、页大小及游标保存结果和 `revision`。只在缓存了该页数据时传 `ifRevision`，收到 `changed: false` 可继续使用原页。相同目录重复上报时版本保持稳定。设备离线、来源异常、解除配对或命中结果变化会更新受影响结果的版本。
- **目录采集**。Codex 平时从原生状态索引读取已登记的会话。首次采集、手动刷新和约每两分钟的完整扫描会检查并纳入未登记的历史文件。`catalog.reconciledAt` 记录最近一次完整扫描的发布时间，同一响应的 `issues` 报告来源是否可用。Adapter 可按 `CatalogScan` 提供原生索引读取和完整扫描，只有一种读取方式的来源可以直接沿用 `list`。
- **会话增量采集**。分页模式的 Codex 使用原生轮次清单和持久化检查点。采集器读取新增、变化、正在执行及最后一个轮次，原生撤回会重新校验受影响的历史。只有已读取的轮次或原生清单明确移除的轮次才会产生对应的消息删除事件。Adapter 可实现 `readObserved`，回传完整的轮次清单、已读取的轮次 ID 和这些轮次的消息。详情读取继续遵循调用方请求的历史范围。
- **订阅**。SSE 通知携带会话、轮次、消息或工具等标识，消费者收到变化后读取正文。`after` 使用同一 daemon 的事件游标，遇到 `reset` 就重新读取快照。业务流中的临时帧可以保留 `eventId`，`cursor` 留给可重放的持久事件。
- **实时正文**。Codex 共享 app-server 提供原生消息增量，Claude Code 等运行时 的续聊也能提供实时片段。使用 `readLive(id)` 可单独读取正文片段和来源版本。详情中的 `provisional` 表示内容仍在生成或等待对话记录同步，`provisionalFrom: 'mid-message'` 表示订阅开始前的正文尚未取得。最终按同一来源、轮次和消息身份替换。独立运行且没有共享 app-server 的 Codex 会话通过原生历史更新展示。
- **历史分页**。`read(id, { recentTurns: 4 })` 请求最近窗口。详情返回 `history.before` 时，可用 `readHistory(id, { before, turns: 4 })` 继续加载。游标属于同一会话，取到的旧页按时间从早到晚排列。支持当前 Codex app-server 的两种历史模式，以及 Claude Code 等运行时。早期未声明历史模式的 Codex app-server 提供完整读取。省略 `recentTurns` 获取完整详情。
- **工具详情**。图形界面可在 `read` 和 `readHistory` 传入 `toolBodies: 'on-demand'`。支持的来源会随历史返回工具摘要和 `presentation.bodyRef`。React 和 Vue 的 `MessageFlow` 支持传入 `toolBodyLoader`，展开对应步骤时调用 `readToolBody(sessionId, ref)`。同一来源、会话、原生轮次和条目版本共同定位详情，读取会重新验证访问范围。轻量调用和仍在执行的工具保留内联详情。
- **续聊**。根据当前会话的 `access` 提交。每次逻辑发送由调用方生成一个 UUID 用作 `requestId`，回执不明确时用它查操作记录，再结合原会话历史核对。`sourceMessageId` 与 `requestId` 相同时，原生记录已确认这条消息。回执若带 `turnStatus: 'failed'`，表示消息已确认送达、本轮执行失败。保留原消息并展示轮次结果，避免重复提交。
- **轮次设置**。详情声明 `canConfigureReply` 时可用 `replyModels(id)` 获取原生模型目录。`controls.model` 和 `controls.effort` 分别表示能否覆盖模型和深度。每个模型的 `efforts` 给出它支持的深度，空列表表示没有可选深度。来源提供当前选择时读取 `current`，详情亦可提供 `replySelection`。调用 `send` 时可传 `{ settings: { model } }`、`{ settings: { effort } }` 或两项一起传，省略 `settings` 就沿用原生设置。仅传 `effort` 时服务按原生当前模型校验。Codex、Claude Code 等运行时 都通过原会话应用设置，正在执行的 Codex 轮次收到追加消息时沿用该轮设置。
- **历史模型**。Claude Code 等运行时 的详情可提供 `lastReplyModel`，值来自该会话最近一条有效原生回复。它用于展示上次使用的模型。下一轮选择和参数校验仍以来源的设置和模型目录为准。
- **权限模式**。新建时用 `permissionModes(agent)` 获取来源的选项，续聊时用 `sessionPermissionModes(id)` 查询原会话。将用户选择作为 `settings.permissionMode` 随创建或下一轮发送。来源负责校验并应用原生参数。选项包含名称、说明和是否需要用户确认。Codex 执行中的追加消息沿用当前轮设置，Claude Code 等运行时的新配置在下次启动原生轮次时生效。当前 Web 使用独立的非交互执行端，Claude Code 等运行时中需要授权的操作会按所选模式处理，未获授权的操作会被拒绝。

## 接入现有界面

| 已有条件                                              | 接入粒度                                                                                                                                                                                                                                                    |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 想几行代码嵌入完整实时会话面板（React / Vue）         | 使用 `@ai-pier/react` 或 `@ai-pier/vue` 的 `<PierSessionPicker />` + `<PierSessionEmbed />`（支持 `theme`、`onOpenFile`、`enableDeliveryControls`、`enableQuestions` 与 `<PierQuestionCard />`）。                                                          |
| 想零胶水拼装跨设备待办、设备管理、新建/分享/Fork 弹窗 | 直接复用 `@ai-pier/react` / `@ai-pier/vue` 对称导出的 5 个嵌入式原语：`PierAttentionList`、`PierDevicesPanel`、`PierNewSessionDialog`、`PierShareDialog`、`PierForkDialog`，并配合 `@ai-pier/sdk/vite` 的 `pierHtmlRuntime()` 一行完成 Vite 资源/反代配置。 |
| 宿主已有会话导航，想接入整段消息时间线                | 使用 React 或 Vue `MessageFlow`，传入稳定会话 ID、`messages`、`turns` 与当前运行状态。宿主通过 React `renderers` 或 Vue 作用域插槽定制内容。                                                                                                                |
| 宿主已有聊天布局和分页，想替换正文和工作过程          | Vue 用 `MessageBlock` 展示单条输出，用 `WorkDisclosure`、`WorkSteps` 和 `RunningBar` 组合折叠、工具列表和执行状态。由宿主接入继续输入、中断或审批。                                                                                                         |
| 宿主要自己绘制消息                                    | 在 workspace 用 `@ai-pier/core/timeline` 的 `selectExchanges`、`groupWorkSteps` 得到分段和步骤，自行渲染交互。                                                                                                                                              |

### 嵌入式 `<PierSessionEmbed />` 全能力对齐（React 19 & Vue 3，RFC-4）

`@ai-pier/react` 与 `@ai-pier/vue` 提供的开箱组件 `<PierSessionEmbed />` 已完成功能对齐，所有高级交互均采用渐进式开关（默认 `false`，保持轻量嵌入零破坏兼容）：

- **`onOpenFile` 透传**：React 通过 `onOpenFile={(ref) => ...}`、Vue 通过 `onOpenFile` prop 或 `@open-file` 事件接收解析后的 `FileLinkRef`（`path`、`name`、`startLine`、`endLine`、`rawHref`），点击对话中的 `file://` 内联文件芯片即可直接打开 `<PierArtifactPreview />` 或宿主自有文件抽屉。
- **运行中投递控制（`enableDeliveryControls`）**：开启后在会话运行中支持切换 `steer`（插话引导当前轮）与 `queue`（排队待发），并展示可折叠的 `queuedMessages` 待发消息预览条。
- **原生提问答题卡（`enableQuestions` 与独立 `<PierQuestionCard />`）**：开启 `enableQuestions` 后自动渲染 `detail.pendingQuestions`（单选、多选与自定义填写，通过 `client.answerQuestion` 提交）；宿主也可直接从 `@ai-pier/react` 或 `@ai-pier/vue` 独立导入 **`<PierQuestionCard />`**（支持 `request` / `requests`、`sessionId`、`client` / `onSubmit`、`collapsible`、`locale`、`embedded`）嵌入自定义页面。
- **向上滚动无感加载历史与多段正式回复直显**：向上滚至顶部自动分页加载更早历史并保持零跳动锚定；底层 `@ai-pier/core/timeline`（`selectExchanges`）会自动把同一 `turnId` 下的多段 `phase: 'final_answer'` 正式回复切分为独立顶层对话分段，而 `enableReplyControls` 同步展示标准 `read-only` 权限模式标签。

- **正文与工作折叠边界**：`phase` 表示原生回复阶段，不表示文字是否重要。简短旁白、阶段汇报以及无 phase 的历史正文均按原生顺序直接显示一次。`Exchange.content` 将这些回复与可独立折叠的结构化工作段交错排列，`WorkDisclosure` 只容纳工具、思考等过程项；混合步骤标题同时计入命名工具与命令/文件操作。
- **只读恢复动作、Flex 高度自适应与顶部插件插槽**：`<PierSessionEmbed />` 在 React 与 Vue 均已内建只读恢复条（支持「切换通道（Fork）」「切换 Runtime」及「上次使用模型」展示，可通过 `onForkSession`、`onSwitchRuntime`、`onSessionChange` 接管或监听导航）；Vue 桥接层（`.pier-vue-embed-bridge`）原生采用 `flex: 1 1 0%; min-height: 0;` 约束，在窄屏或上方挂载 `<PierPluginSlot name="thread.top" />` 卡片时底部输入框不再被推出视口。
- **多泳道 / 网关 Webhook 透传头一致性**：当宿主配置了 `HubAuthPolicy.webhookForwardHeaders`（如 `PIER_WEBHOOK_FORWARD_HEADERS`）时，`host.captureSubject(req)` 会按同一白名单捕获入站标量路由/链路头并在 `host.requestAs(...)` 内部子请求中自动透传（优先级低于内部鉴权头，防头注入），确保需要二次鉴权的插件路由在多环境/泳道网关下路由一致。

### 嵌入式原语矩阵（React 19 & Vue 3 对称导出，Wave 3）

除 `<PierSessionPicker />`、`<PierSessionEmbed />` 与 `<PierQuestionCard />` 外，`@ai-pier/react` 与 `@ai-pier/vue` 现已对称导出 **5 个可独立组合的嵌入式原语**，全部复用同一套 `client` / `hubOrigin` / `token` / `theme`（`'light' | 'dark'`）/ `locale`（`'zh' | 'en'`）、`SharedEventStream` 与 `--pier-*` CSS Token，无需宿主重复编写胶水代码：

| 组件                       | 职责与核心能力                                                                                                                                                                                                                         | 关键 Props / 事件                                                                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **`PierAttentionList`**    | 基于统一 `GET /api/attention` 与 SSE（含插件事件）实时渲染跨设备待办（待审批、待输入、执行失败、插件需人工介入），支持去处理、忽略失败项、恢复已忽略项与空态。                                                                         | `client`、`eventStream`、`sessionIds`、`items`、`selectedId`、`theme`、`locale`、`onSelectSession` / `@select-session`、`onAction` / `@action`、`onDismiss` / `@dismiss`          |
| **`PierDevicesPanel`**     | 展示本机与已配对 Hub/Node 设备列表、在线状态、OS / 会话数 / 运行时能力徽标，支持一键签发配对码、复制接入命令、重命名、撤销与清理离线设备。                                                                                             | `client`、`eventStream`、`defaultOrigin`、`allowPairCode`、`allowRename`、`allowRevoke`、`theme`、`locale`、`onPairCodeCreated` / `@pair-code-created`、`onRevoked` / `@revoked`  |
| **`PierNewSessionDialog`** | 跨设备新建会话弹窗/内联面板：选择目标设备、运行时、工作目录（内置 `PierDirectoryPicker`）、模型通道、模型/思考深度、权限模式（支持 `maxPermissionMode` 上限与高权限二次确认）与首条消息。                                              | `client`、`open`、`inline`、`initialDeviceId`、`initialAgent`、`initialCwd`、`preferredPermissionMode`、`maxPermissionMode`、`theme`、`locale`、`onCreated(receipt)` / `@created` |
| **`PierShareDialog`**      | 单会话口令分享链接与免密能力令牌（`SessionGrant`）管理弹窗：支持 `read-only` / `reply` 权限、有效期、随机/自定义口令、一键复制、改密轮换与即时撤销。                                                                                   | `client`、`sessionId`、`sessionTitle`、`open`、`inline`、`defaultTab`、`shareOrigin`、`theme`、`locale`、`onShareCreated`、`onShareRevoked`、`onGrantIssued`、`onGrantRevoked`    |
| **`PierForkDialog`**       | 单会话 **普通 Fork / 只读 Fork** 弹窗：支持切换通道/模型与普通分叉，或切换「只读 Fork」（自动锁定只读权限模式并展示不可突破权限上限提示，向服务端写入 `maxPermissionMode`）；传入 `readOnlyOnly` 或源会话已锁只读时自动禁用普通 Fork。 | `client`、`sessionId`、`detail`、`open`、`inline`、`defaultForkMode`（`'normal'                                                                                                   | 'read-only'`）、`allowReadOnlyFork`、`readOnlyOnly`、`visibility`、`ephemeral`、`theme`、`locale`、`onForked(receipt)`/`@forked` |

```tsx
// React 19 宿主示例（Vue 3 从 '@ai-pier/vue' 与 '@ai-pier/vue/styles.css' 对称导入）
import { PierClient, createSharedEventStream } from '@ai-pier/sdk';
import {
  PierAttentionList,
  PierDevicesPanel,
  PierNewSessionDialog,
  PierShareDialog,
  PierForkDialog,
} from '@ai-pier/react';
import '@ai-pier/react/styles.css';

const client = new PierClient({ baseUrl: '/pier-hub', token });
const eventStream = createSharedEventStream(client);

<PierAttentionList client={client} eventStream={eventStream} theme="dark" onSelectSession={(id) => open(id)} />
<PierDevicesPanel client={client} eventStream={eventStream} theme="dark" defaultOrigin="https://host.example/pier-hub" />
<PierNewSessionDialog client={client} open={newOpen} theme="dark" onCreated={(r) => open(r.sessionId)} onClose={() => setNewOpen(false)} />
<PierShareDialog client={client} sessionId={activeId} open={shareOpen} theme="dark" onClose={() => setShareOpen(false)} />
<PierForkDialog client={client} sessionId={activeId} open={forkOpen} defaultForkMode="read-only" theme="dark" onForked={(r) => open(r.sessionId)} onClose={() => setForkOpen(false)} />
```

### 在现有工作台加载浏览器插件（RFC-7 Phase 1）

React 19 和 Vue 3 共享 `createPierWebPluginHost(client, options)`。只需把顶栏和面板置于同一个 `<PierPluginHost>` 下。示例假设宿主已有当前会话 `session`、登录凭据 `token` 和仅更新本地草稿的 `appendDraft`。

```tsx
import { PierClient } from '@ai-pier/sdk';
import { PierPluginHost, PierPluginSlot, PierToolsMenu, PierSidePane } from '@ai-pier/react';
import '@ai-pier/react/styles.css';

const client = new PierClient({ baseUrl: '/pier-hub', token });
const actions = { appendComposerContext: appendDraft };

<PierPluginHost
  client={client}
  actions={actions}
  allowPlugins={['files', 'git', 'usage', 'preview']}
  denyPlugins={['preview']}
>
  <header>
    <PierToolsMenu
      session={session}
      sessionId={session.id}
      showHeaderActions
      locale="zh"
      theme="dark"
    />
  </header>
  <PierPluginSlot name="overlay" />
  <PierSidePane />
</PierPluginHost>;
```

Vue 单文件组件在 `<script setup>` 中从 `@ai-pier/vue` 导入同名组件和 `@ai-pier/vue/styles.css`，复用上面的 `client` 和 `actions`。

```vue
<template>
  <PierPluginHost :client="client" :actions="actions" :allow-plugins="['files', 'git', 'usage']">
    <PierToolsMenu :session="session" :session-id="session.id" show-header-actions locale="zh" />
    <PierPluginSlot name="overlay" />
    <PierSidePane />
  </PierPluginHost>
</template>
```

- 子路径反代保留浏览器的 `Host`，转发时去掉 `/pier-hub`，在 Hub 设置 `publicBasePath: '/pier-hub'`。发现、资源和插件 API 统一继承客户端前缀。`denyPlugins` 优先，未入选插件不会请求 JS 或 CSS。
- `showHeaderActions` 挂载 `session.header.actions`，可显示用量徽标。工具入口按可见数量自动隐藏、平铺或收拢。面板沿用菜单的会话、目录、设备、语言和主题。宿主自行管理标签时，用 `pluginId:tabId` 作为键，向菜单和面板传 `openTabIds`、`activeTabId`，处理菜单的 `onOpenTab` / `onToggleTab` 和面板的选中、关闭回调。
- React 的 `usePierPluginHost()` 返回实例，Vue 返回响应式浅引用，通过 `.value` 访问。也可传入外部创建的 `host`，由创建者调用 `dispose()`。详见[浏览器插件协议](plugins.md#浏览器宿主接入)。

### 拼装带会话侧栏的工作台（RFC-7 Phase 2）

给 `PierSessionSidebar`、`PierPluginHost` 和 `PierSessionEmbed` 传同一个客户端和共享事件流。侧栏负责拉取目录、筛选和重命名，宿主只保存选中的公开会话 ID。下面的例子假定应用已有登录凭据 `token` 和打开新建表单的函数 `openNewSession(seed?)`。没有新建入口时可以省略这个回调。

**React 19**

```tsx
import { useState } from 'react';
import { PierClient, createSharedEventStream } from '@ai-pier/sdk';
import {
  PierPluginHost,
  PierSessionSidebar,
  PierToolsMenu,
  PierSessionEmbed,
  PierSidePane,
} from '@ai-pier/react';
import '@ai-pier/react/styles.css';

const client = new PierClient({ baseUrl: '/pier-hub', token });
const eventStream = createSharedEventStream(client);

export function Workbench() {
  const [id, select] = useState('');
  return (
    <PierPluginHost client={client} eventStream={eventStream}>
      <div style={{ display: 'flex', height: '100dvh' }}>
        <PierSessionSidebar
          client={client}
          eventStream={eventStream}
          selectedSessionId={id}
          onSelectSession={select}
          onNewSession={openNewSession}
          renderSessionExtra={(session) => <small>{session.agent}</small>}
          locale="zh"
          theme="light"
        />
        <main style={{ flex: 1, minWidth: 0 }}>
          {id && <PierToolsMenu sessionId={id} />}
          {id && <PierSessionEmbed client={client} eventStream={eventStream} sessionId={id} />}
        </main>
        <PierSidePane />
      </div>
    </PierPluginHost>
  );
}
```

**Vue 3**

```vue
<script setup lang="ts">
import { ref } from 'vue';
import { PierClient, createSharedEventStream } from '@ai-pier/sdk';
import {
  PierPluginHost,
  PierSessionSidebar,
  PierToolsMenu,
  PierSessionEmbed,
  PierSidePane,
  type PierSessionSidebarProps,
} from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

const props = defineProps<{
  token: string;
  openNewSession: NonNullable<PierSessionSidebarProps['onNewSession']>;
}>();
const client = new PierClient({ baseUrl: '/pier-hub', token: props.token });
const eventStream = createSharedEventStream(client);
const id = ref('');
</script>

<template>
  <PierPluginHost :client="client" :event-stream="eventStream">
    <div style="display: flex; height: 100dvh">
      <PierSessionSidebar
        :client="client"
        :event-stream="eventStream"
        :selected-session-id="id"
        locale="zh"
        theme="light"
        @select-session="id = $event"
        @new-session="props.openNewSession"
      >
        <template #session-extra="{ session }"
          ><small>{{ session.agent }}</small></template
        >
      </PierSessionSidebar>
      <main style="flex: 1; min-width: 0">
        <PierToolsMenu v-if="id" :session-id="id" />
        <PierSessionEmbed v-if="id" :client="client" :event-stream="eventStream" :session-id="id" />
      </main>
      <PierSidePane />
    </div>
  </PierPluginHost>
</template>
```

- 不传 `sessions` 时，侧栏通过 `client.list()` 获取目录，订阅共享流中的目录和运行状态变更。省略 `eventStream` 时沿用插件宿主的流，若两处都未提供则从客户端创建。共享流由创建者关闭。
- 传入 `sessions`（包括空数组）时，宿主负责更新目录。可另传 `devices` 补充没有会话的设备。失败提醒使用服务端保存的清理时间，宿主也可成组传入 `dismissals`、`onDismissAttention` 和 `onRestoreAttention`。
- 每个插件宿主挂一个侧栏，可用 `host` 显式指定实例。插件通过 `sidebar.top` 和分区器呈现事项树，行扩展在普通列表和插件分组内均生效。新建表单应保留插件传入的 `seed.pluginData`。已有全局 `overlay` 插槽时，将 `showPluginOverlays` 设为 `false`。未加载插件时直接使用会话列表。
- 重命名弹窗默认调用 `client.renameSession(id, title)`。提供 `onRenameSession` 或 Vue 的 `@rename-session` 后，由该回调负责写入，恢复默认标题时收到 `null`。受控模式需同步更新传入的数组。可用 `sessionMenuItems(session)` 添加分享等操作。
- `headerExtra`、`footerExtra` 分别对应 `#header-extra`、`#footer-extra`。⌘K 或 Ctrl+K 默认聚焦搜索框，可用 `onOpenCommandBar` 或 `@open-command-bar` 接管。主题支持 `light` / `dark`，语言支持 `zh` / `en`。只嵌入侧栏时也可单独引入对应包的 `primitives.css`。窄屏宿主可按选中状态切换侧栏和正文的可见性。

### 官方 Vite 插件（`@ai-pier/sdk/vite` -> `pierHtmlRuntime()`）

下游 React / Vue Vite 应用无需手动拷贝 QuickJS 沙箱文件、手写 CSP 中间件或拼装反代前缀，直接在 `vite.config.ts` 中一行接入 **`pierHtmlRuntime()`**（同时以 `pierHtmlRuntimePlugin` 别名导出，并由 `@ai-pier/react/vite` 与 `@ai-pier/vue/vite` 同步复出）：

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { pierHtmlRuntime } from '@ai-pier/sdk/vite';

export default defineConfig({
  base: '/console/', // 兼容同域子路径反代
  plugins: [
    pierHtmlRuntime({
      outDir: 'pier-html', // dev/preview 挂载至 /console/pier-html/，build 自动发射 4 个运行时资产
      proxy: {
        target: 'http://127.0.0.1:4477', // 本地开发态 HTTP + SSE + WS 代理
        prefix: '/pier-hub', // 自动剥离前缀并注入 X-Forwarded-Prefix: /pier-hub
      },
      styles: 'react', // 或 'vue'，按需通过 `import 'virtual:ai-pier/styles.css'` 引入样式与主题覆盖
      themeTokens: { '--pier-accent': '#2563eb' },
    }),
  ],
});
```

- **自动静态资产与严格 CSP**：dev/preview 自动以独立严格 CSP 头提供 `worker.js`、`quickjs.wasm`、`frame.js`、`frame.html`；`vite build` 自动输出至 `<outDir>/*` 并注入 `__PIER_HTML_RUNTIME_ASSETS__`，使 `<HtmlPreview />` 与 `<PierSessionEmbed />` 在任意 `base` 反代前缀下开箱即用。
- **虚拟模块辅助**：支持在宿主代码中 `import { htmlRuntimeAssets, hubBaseUrl } from 'virtual:ai-pier/runtime'` 与 `import 'virtual:ai-pier/styles.css'`，保证开发态代理前缀与生产构建路径完全一致。

### 多租户 Hub、权限锁、子路径反代与云原生持久化（RFC-1 / 3 / 5 / 6）

在自有 Node 24 BFF 中通过 `@ai-pier/hub`（`await createPierHub(...)`）集成多租户托管中心时：

- **只读 Fork 与不可突破权限锁（RFC-1）**：`HubSessionAction` 新增 `'fork-readonly'`；创建或 Fork 会话传入 `maxPermissionMode` 写入服务端持久上限锁，后续任何越权发送、Fork 或审批均返回 `403 permission_locked`。
- **临时 / 隐藏会话与委托归属（RFC-3）**：`client.create` / `client.fork` 支持 `visibility: 'hidden'`、`ephemeral: true` 与 `delegatedOwnerId`；默认目录自动过滤隐藏会话，按租户权限传入 `client.list({ includeHidden: true })` / `client.refreshCatalog({ includeHidden: true })` 查询。
- **可插拔异步存储、可选 PostgreSQL 后端与跨实例事件总线（RFC-5 Phase 1 + 2）**：未配置外部数据库时保持 100% 零配置本地 `node:sqlite` 与零开销进程内 `HubEventBus`；在容器 / Kubernetes / PaaS 等无持久本地盘场景下，可通过 `PIER_DATABASE_URL`（搭配可选 `PIER_DATABASE_SCHEMA`、`PIER_DATABASE_SSL`）或 `createPierHub({ database: { connectionString, password: async () => token } })` / `createPostgresHubStorage({ pool })` 启用 PostgreSQL 持久化（零云厂商 SDK 耦合，原生支持动态短期 Token 回调与宿主已有 `pg.Pool` 复用，配置错误或连接失败时启动阶段 Fail-Fast 显式报错，绝不静默降级回 SQLite）。完整覆盖 **`DevicesStore`**、**`SendJournal`** 与 **`EventStore`**（设备配对凭证、配对码防重放、发送幂等流水、不可突破权限锁、隐藏/临时会话隔离、`SessionGrant`、事件流与目录游标），并通过 **`PierPluginServerHost.database`** 向官方插件（`matters` / `cron` / `usage`）透传受控 PostgreSQL 上下文（自动执行带前缀表的幂等迁移）；同时在 PG 模式下自动启用基于 **`PG LISTEN/NOTIFY`**（含指数退避重连与自回声抑制）的 **`HubEventBus`** 跨实例广播 `catalog.changed` / `event.appended` / `attention.changed` / `device.status`，为无状态容器重建与多副本水平扩容打好地基。
- **同域子路径反代（RFC-6）**：为 `createPierHub({ publicBasePath: '/pier-hub', trustForwardedPrefix: true })`（或环境变量 `PIER_PUBLIC_BASE_PATH` / `PIER_TRUST_FORWARDED_PREFIX`）配置路径前缀后，插件资源 Cookie `pier_assets` 自动适配 `Path=/pier-hub/api/plugins/` 与 `; Secure`；采集节点 `hubOrigin` 同样原生支持 `https://host.example/pier-hub` 路径前缀。

跨仓接入时可从源码构建 `@ai-pier/vue` 安装包，并导入其 `styles.css`。Vue 依赖最低为 3.3.8，富内容渲染使用 React 19 运行时。开发者可单独使用 `@ai-pier/sdk` 连接会话与设备服务。[Vue 接入示例](../packages/vue/README.md) · [React 接入示例](../packages/react/README.md) · [SDK 使用说明](../packages/sdk/README.md)

宿主可用 `submissionProgress(detail, requestId)` 从同一份会话快照判断发送阶段。找不到对应的原生用户消息时，仍显示提交状态。`awaitingReply` 为真时，可给 React 或 Vue 的 `RunningBar` 传入 `awaitingReply`，其中 `since` 可使用原生消息的时间。收到首段输出或看到轮次结束后，改由原生运行状态驱动状态栏。

## 怎么扩展

### 定制读取、缓存和重连

`@ai-pier/sdk/lifecycle` 提供框架无关的 `createPierLifecycle`。传入 `PierClient` 或宿主自己的来源，以及 React、Vue 或服务端已有的 TanStack `QueryClient`。React、Vue 都可以把 `detailOptions(id)` 交给 `useQuery`，主 Agent 服务也可以通过 `fetchQuery(conversationOptions(id, turns))` 管理同一窗口的正文和版本。

```ts
import { createPierLifecycle } from '@ai-pier/sdk/lifecycle';

const pier = createPierLifecycle(source, queryClient, {
  scope: 'weekly-report-viewer',
  batchMs: 140,
  onRead: ({ resource, outcome, durationMs }) => recordRead(resource, outcome, durationMs),
});
const stop = pier.watch({
  session: sessionId,
  after: savedCursor,
  onConnection: showConnectionState,
  onObservation: recordEvent,
  refreshTransient: () => false,
});

const detail = await queryClient.fetchQuery(pier.detailOptions(sessionId));
// Call stop() when the host releases this subscription.
```

- `onConnection` 提供连接中、已连接、重连中和关闭。已连接通知附带游标及 `reset`。`PierClient` 通过 EventSource 恢复，宿主也能注入自己的订阅传输。首次连接、重连及游标重置均按会话范围重新校验快照。
- `PierClient.subscribe` 的 `onCatalog` 报告工作区目录变化，包括来源健康变化。目录通知在完整工作区订阅上发送，`createPierLifecycle` 会据此更新目录缓存。消息和执行事件继续使用会话事件游标。
- `onObservation` 能收到归一化事件。`refreshTransient` 只筛选无持久游标的消息增量和进度提示，持久事件与轮次终态仍会触发读取。流式正文由宿主来源维护，快照合并通过该来源的读取接口完成。
- 详情返回 `liveVersion` 时启用 `liveOptions(id)`，用 `@ai-pier/core/live` 的 `applyLiveConversation` 把增量投影到已加载的历史。挂载实时查询后，`message.delta` 只刷新这条查询和正在使用的紧凑读取。轮次或历史发生变化时仍刷新原生详情。来源版本可防止慢历史响应覆盖较新的片段。
- `detailOptions(id, recentTurns)` 和 `historyOptions(id, { before, turns })` 各自缓存。`createPierHistoryView` 可在 React、Vue 或其他宿主共用分页状态。把详情查询返回的当前窗口交给 `replaceHead`，通过 `getSnapshot` 和 `subscribe` 读取状态，用户点击时调用 `loadEarlier`。宿主继续负责渲染和滚动。Adapter 扩展可用 `read(nativeId, { recentTurns })` 和 `readHistory(nativeId, request)` 提供窗口，返回有稳定 ID 的轮次和消息。
- `toolBodyOptions(id, ref)` 提供按条目版本隔离的缓存和读取观测。接入新的延迟读取来源时，Adapter 只给可按原生身份重新读取的工具记录生成引用，实现 `readToolBody(nativeId, ref)`，并用与历史相同的转换规则返回详情。
- `operationOptions(sessionId, requestId)` 按会话和操作 ID 缓存原设备的投递记录，校验回执属于当前会话。发生 `delivery_unknown` 后可启用此查询，在原设备报 `submitted` 时继续查询结果，收到 `completed` 后结清原草稿。
- 缓存按 `scope`、会话和读取窗口隔离。宿主通过 `QueryClient` 配置新鲜期和回收时机。账号切换时使用独立缓存或清理原有范围。使用 `visiblePierData` 在鉴权、权限或会话不存在的错误后隐藏旧正文。
- `onRead` 可记录资源、读结果和耗时，`onHookError` 可记录钩子名。钩子接收元数据，不需要把正文或凭据交给观测系统。

独立 Web 的 React 工作区和 Vue 详情都使用这套生命周期。可在服务的 `/examples/` 中操作「断开事件」「重连并补读」「模拟游标失效」，或连续读取两次紧凑历史查看版本复核。

### 接新的 Agent 来源

独立运行时包的协议、仓库和分发边界见[运行时扩展设计](runtime-extensions.md)。

已有自研或第三方业务 Agent 接口时，在宿主的来源边界将授权后的历史映射为 `Message[]`、`TurnSummary[]`，将实时通知映射为 `PierObservation`，传给宿主的会话状态和公共渲染。历史与实时通知使用相同的会话、轮次、消息、工具调用 ID，以便刷新后定位同一条记录。通过宿主的已有 API 执行发送和审批。这个接法可以独立使用展示包。

若希望 Web、HTTP 和 MCP 直接发现新来源，在原生设备启用 [RuntimeExtension](runtime-extensions.md)。运行时声明来源和能力，工作区、设备协议和 SDK 使用同一会话身份。

业务卡片使用 `presentation.kind: 'card'`。`card` 包含 `type`、`version`、`summary` 和 JSON `data`。Vue 用 `createPierCards` 按 `(type, version)` 注册渲染器，`app.use` 设置应用默认值，也可通过 `extensions` 为某个会话提供配置。没有对应渲染器时显示 `summary`。例如，宿主可注册 `team.approval` 第 1 版，把 `sessionId`、`messageId` 和审核数据交给自己的组件，点击确认时调用宿主已有的权限校验和命令入口。已有互动卡片协议则通过 `CardHost` 把回复和打开动作交给宿主。

在宿主的主题容器设置 `--pier-*` 变量，使用宿主已有的消息行和交互控件承接插槽。图片通过 `TurnImages` 和实现 `PierImageLoader` 的客户端鉴权读取缩略图与原图。HTML 预览资产由 `buildHtmlRuntime` 在构建时部署，宿主需配置静态资产路径和 CSP。Vue 的 `MessageBlock` 可以显式设 `htmlRuntimeAssets`，HTML 单块和原生可视化也可以由宿主单独组合 `HtmlPreview`。[Vue 扩展示例](../packages/vue/README.zh-CN.md#保留现有会话框架的接入) · [HTML 运行时说明](../packages/react/README.zh-CN.md#可交互卡片与-html)

### 选用 Codex 启动配置

宿主已有 Codex 启动器时，可从源码打包 `@ai-pier/codex-runtime`。从 `/launch` 创建 `createCodexLaunchPreset(defaultSelection)`，用 `prepare(selection, credentials)` 获得 `clientArgs` 和 `childOnlyEnv`。应用可选择原生配置、为整个应用设置一个完整的默认 provider，也可在单次启动时明确覆盖。宿主负责模型选择、凭据、子进程和审批，只把凭据环境交给对应子进程。启动配置与消息渲染可分别接入。[启动配置示例](https://github.com/ai-pier/runtime-extensions/blob/main/packages/codex-runtime/README.md)

## 调试与验证

联调时先用 `pier doctor` 检查本机来源，再用 `show` 看会话和实际能力，用 `events` 核对状态和轮次事件，用 `trace` 按操作 ID 查投递回执。接入一个新来源时，最小验收涵盖首次直接读、发送后读回、断开后重订阅，以及工具、附件和业务卡片的展示。日志可关联会话 ID、原生事件 ID 与操作 ID，正文和凭据由各自有权的读取入口提供。[调试命令](development.md#调试与验证)
