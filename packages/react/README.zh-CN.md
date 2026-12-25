# @ai-pier/react

[English](./README.md) · **简体中文** · [返回项目首页](../../README.zh-CN.md) · [架构与扩展](../../docs/integration.md)

在自己的 React 19 页面嵌入原生 Agent 会话能力——不想定制时可直接嵌入开箱即用的 `PierSessionPicker` / `PierSessionEmbed`，需要深度定制时则组合底层 `MessageFlow`、`PlanDock`、`RunningBar`、`CardHost` 与 `HtmlPreview`。

## 开箱即用：5 行嵌入完整会话选择器与实时详情

无需自己处理 SSE 订阅、发送回执、审批交互、中断或凭证过期续期，直接挂载高层组件即可：

```tsx
import { PierSessionPicker, PierSessionEmbed } from '@ai-pier/react';
import '@ai-pier/react/styles.css';

<PierSessionPicker
  hubOrigin="https://hub.example.com"
  token={userToken}
  selectedSessionId={selectedId}
  onSelect={(session) => setSelectedId(session.id)}
/>;

<PierSessionEmbed
  hubOrigin="https://hub.example.com"
  token={grantToken}
  sessionId={selectedId}
  mode="auto"
  onTokenExpired={async () => fetchFreshGrantToken(selectedId)}
/>;
```

按需渐进式开启高级交互能力（均默认 `false`，保持轻量嵌入兼容）：`enableMentions`（`@` 会话引用）、`enableImages`（图片附件）、`enableReplyControls`（模型/思考深度/权限模式控制，含 `read-only` 只读标签）、`enableDeliveryControls`（运行中 `steer` 插话引导 / `queue` 排队待发切换与排队预览条）以及 `enableQuestions`（原生提问答题卡，也可按需独立导入 `<PierQuestionCard />`）。

同时提供 **5 个对称导出的独立嵌入式原语**（统一支持 `client` / `theme` / `locale` 与 `--pier-*` 变量）：`PierAttentionList`（跨设备待办）、`PierDevicesPanel`（设备列表与一键配对码）、`PierNewSessionDialog`（跨设备新建会话）、`PierShareDialog`（口令分享与 `SessionGrant` 管理）及 `PierForkDialog`（普通 Fork 与锁定只读上限的只读 Fork）；Vite 项目推荐配合 `@ai-pier/sdk/vite`（或 `@ai-pier/react/vite`）的 `pierHtmlRuntime()` 一行完成沙箱资产、CSP 与反代代理配置。详见 [架构、接入与扩展](../../docs/integration.md#嵌入式原语矩阵react-19--vue-3-对称导出wave-3)。

### 同步宿主顶栏

给 `PierSessionEmbed` 传入 `onDetailChange={updateHeader}`。详情变化时，处理函数收到 `Detail | null`（`Detail` 来自 `@ai-pier/core`）。会话重置时收到 `null`，此时应清除旧标题和状态。内置 Fork 或切换运行时后的会话跳转由 `onSessionChange` 单独通知。

为 `PierToolsMenu` 设置 `presentation="auto"`，视口宽度不超过 760 px 时显示三列底部抽屉，更宽时显示弹出菜单。也可用 `"sheet"` 固定为抽屉，或用默认值 `"popover"` 固定为弹出菜单。传入 `session` 并启用 `showHeaderActions` 可挂载 `session.header.actions` 插件插槽。

## 自由组装：嵌入底层 `MessageFlow` 渲染器

宿主提供 core 的消息和轮次事实，组件负责分组、折叠、流式 Markdown、`@session` 提及芯片渲染、图片预览、互动卡片与 QuickJS 沙箱 HTML 预览。

```tsx
import { MessageFlow, PlanDock, RunningBar } from '@ai-pier/react';
import '@ai-pier/react/styles.css';
import type { Detail } from '@ai-pier/core';
import type { PierImageLoader, MessageRenderers } from '@ai-pier/react';

const renderers: MessageRenderers = {
  answer: ({ preset }) => <div className="team-answer">{preset}</div>,
};

export function TeamThread({ detail, media }: { detail: Detail; media?: PierImageLoader }) {
  const active = detail.session.activity.state === 'running';
  return (
    <>
      <MessageFlow
        className="team-thread"
        sessionId={detail.session.id}
        agent={detail.session.agent}
        messages={detail.messages}
        turns={detail.turns}
        active={active}
        client={media}
        renderers={renderers}
      />
      <PlanDock
        sessionId={detail.session.id}
        messages={detail.messages}
        turns={detail.turns}
        active={active}
      />
      <RunningBar activity={detail.session.activity} turns={detail.turns} />
    </>
  );
}
```

将 SDK 订阅收到的最新消息和执行状态传回同一组件即可更新原会话。使用稳定的会话与原生消息 ID，更新内容时替换对应的数据对象。宿主已显示同一轮运行计时时，可以传入 `hideClock`，消息摘要仍显示工具调用步数。长会话可通过 `start` 指定起始消息索引，组件会保留该段完整过程。同一原生轮中途追加的用户消息各自开始一个可见段，其所属附件留在相应气泡。

`client` 为可选的图片加载器。现有的 `PierClient` 可直接传入。也可实现 `PierImageLoader.image(sessionId, imageKey, { size, signal })` 返回带有 PNG、JPEG、WebP、GIF 或 AVIF MIME 类型的栅格图片 `Promise<Blob>`，复用宿主已有的鉴权与媒体服务。缩略图接近视窗时请求 `thumb`，点开后请求 `full`。仅有文件记录时展示附件名称。页面的图片 CSP 需要允许 `blob:`，Mermaid 预览使用 `data:`。可单独使用同包的 `TurnImages`、`TurnImagesProps` 与 `TurnImage` 类型。

可替换 `user`、`answer`、`work`、`reasoning`、`tool`、`plan`、`questions`、`notice`、`visualization`、`attachment`。每个回调获得类型化的本段数据、`sessionId`、`agent`、整轮的 `exchange` 和预设的 `preset`。返回元素可替换或包裹预设，返回 `undefined` 沿用预设，返回 `null` 隐藏该段。其中 `plan` 回调仅作用于执行过程中的纯 Markdown 计划文档；结构化步骤清单不在执行过程中重复展示，需要配合挂载 `<PlanDock />` 在运行中显示（可传入 `onOpenFile` 保留附注中 `file://` 链接的点击预览）。传入 `onOpenMention={(mention) => ...}` 后，消息中的 `<pier-mentions>` 信封会自动隐藏并把 `@标题` 渲染为可点击内联芯片（便于打开预览抽屉或跳转目标会话）。需要自行布局时，可从 `@ai-pier/core/timeline` 导入 `selectExchanges` 和 `groupWorkSteps`。

样式限定在组件根节点内，宿主可在自己的类上覆盖主题。常用变量包括 `--pier-font`、`--pier-mono`、`--pier-text`、`--pier-muted`、`--pier-user-fill`、`--pier-surface`、`--pier-subtle-fill`、`--pier-code-fill`、`--pier-border`、`--pier-link` 和 `--pier-focus`。图片使用原生 `dialog` 模态层，支持键盘和宿主主题继承。

### 可交互卡片与 HTML

```tsx
import { CardHost, MessageFlow } from '@ai-pier/react';

<CardHost
  onReply={async ({ protocolText }) => {
    await client.send(id, protocolText, crypto.randomUUID());
  }}
  canOpen={(target) => target.kind === 'web'}
  onOpen={(target) => {
    if (target.kind === 'web') window.open(target.url, '_blank', 'noopener,noreferrer');
  }}
>
  <MessageFlow
    sessionId={id}
    agent={detail.session.agent}
    messages={detail.messages}
    turns={detail.turns}
    active={detail.session.activity.state === 'running'}
    client={client}
  />
</CardHost>;
```

请仅在原生会话可投递时传入 `onReply`。宿主接到的 `protocolText` 已包含字段值及 原生动作记录。自行接管投递时，应像内置工作区一样为同一次手动提交保留相同 requestId，直至得到明确回执。

HTML 预览需要同源静态运行时。在宿主构建中调用 `import { buildHtmlRuntime } from '@ai-pier/react/build-html-runtime'` 并执行 `await buildHtmlRuntime(dist)`，产物发布到站点根的 `/assets/pier-html/`。宿主的 CSP 需要允许同源 Worker、iframe 及 WebAssembly 编译，图片需要 `blob:`。Worker 和显示壳的独立 CSP 可参考 [daemon 的响应头](../../apps/daemon/src/server.ts)。原生文件预览由 `client.html(sessionId, htmlKey, { signal })` 返回片段，独立的字符串可交给 `HtmlPreview`。普通网页链接保留正常浏览器导航语义。

### 步骤清单和运行状态栏

将最新详情的 `latestPlan`、`messages`、`turns` 和会话 ID 传给 `PlanDock`，并在会话运行时设置 `active`。清单中的待办和进行中步骤会跨轮保留，空闲时停止动效。清单结束且会话空闲后自动隐藏。

`RunningBar` 接收 `activity` 和可选的 `turns`，在执行、等待审批、等待输入时显示对应状态。运行时优先显示 `activity.focus.text`。计时依次采用 `activity.focus.since`、运行轮次开始时间和当前活动开始时间。有可靠时间时才显示时钟。可用 `leading` 自定义图标，`trailing` 放置宿主的中断或审批控件，`className` 提供样式入口。组件挂载范围内采用同一份 `@ai-pier/react/styles.css`。

```tsx
import { RunningBar } from '@ai-pier/react';

<RunningBar
  activity={detail.session.activity}
  turns={detail.turns}
  trailing={detail.interruptibleTurnId && interruptControl}
/>;
```

`interruptControl` 由宿主绑定当前会话及 `interruptibleTurnId`，并处理键盘快捷键、鉴权和请求回执。在同一页面展示消息流时，可以将 `hideClock` 传给 `MessageFlow`，只在状态栏显示经过时间。
