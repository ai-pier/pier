# @ai-pier/vue

[English](./README.md) · **简体中文** · [返回项目首页](../../README.zh-CN.md) · [架构与扩展](../../docs/integration.md)

Vue 3.3.8 及以上版本的原生 Agent 会话组件：不想定制时可直接嵌入开箱即用的 `PierSessionPicker` 与 `PierSessionEmbed`，需要定制展示或融入现有对话框架时则用 `MessageFlow` / `MessageBlock` 配合 Vue 作用域插槽自由拼装。组件通过 Veaury 复用现有 React 19 渲染器，因此消息折叠、工具详情、`@session` 提及渲染、图片手势与 HTML 沙箱共享同一份实现。包会引入 React 和 React DOM 运行时，业务代码使用普通 Vue 单文件组件即可。[Veaury 跨框架组件说明](https://github.com/gloriasoft/veaury)

## 开箱即用：`PierSessionPicker` 与 `PierSessionEmbed`

几行模板代码即可在任意 Vue 3 页面嵌入完整的设备/会话选择器，以及内置 SSE 实时流、追问、审批、中断与凭证过期续期的会话详情面板：

```vue
<script setup lang="ts">
import { ref } from 'vue';
import { PierSessionPicker, PierSessionEmbed } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

const selectedId = ref('');
</script>

<template>
  <PierSessionPicker
    hub-origin="https://hub.example.com"
    :token="userToken"
    :selected-session-id="selectedId"
    @select="(session) => (selectedId = session.id)"
  />
  <PierSessionEmbed
    v-if="selectedId"
    hub-origin="https://hub.example.com"
    :token="grantToken"
    :session-id="selectedId"
    mode="auto"
    :on-token-expired="() => fetchFreshGrantToken(selectedId)"
  />
</template>
```

`PierSessionEmbed` 与 React 版本对称支持按需开启 `enable-mentions`、`enable-images`、`enable-reply-controls`、`enable-delivery-controls`（运行中插话引导/排队待发切换与排队预览条）及 `enable-questions`（原生提问答题卡），并对称导出 `PierQuestionCard` 与 **5 个 Wave 3 独立嵌入式原语**：`PierAttentionList`、`PierDevicesPanel`、`PierNewSessionDialog`、`PierShareDialog`、`PierForkDialog`（含普通 Fork 与锁定只读上限的只读 Fork，均支持 `theme` 与 `locale`）。详见 [架构、接入与扩展](../../docs/integration.md#嵌入式原语矩阵react-19--vue-3-对称导出wave-3)。

### 同步宿主顶栏

在 `PierSessionEmbed` 上绑定 `@detail-change="updateHeader"`。显式回调属性 `:on-detail-change="updateHeader"`（`onDetailChange`）优先，选择一种绑定方式即可。详情变化时，处理函数收到 `Detail | null`（`Detail` 来自 `@ai-pier/core`）。会话重置时收到 `null`，此时应清除旧标题和状态。内置 Fork 或切换运行时后的会话跳转由 `onSessionChange` 单独通知。

为 `PierToolsMenu` 设置 `presentation="auto"`，视口宽度不超过 760 px 时显示三列底部抽屉，更宽时显示弹出菜单。也可用 `"sheet"` 固定为抽屉，或用默认值 `"popover"` 固定为弹出菜单。传入 `session` 并启用 `showHeaderActions` 可挂载 `session.header.actions` 插件插槽。

## 自由组装：接入底层 `MessageFlow`

在你的 Vue 应用中安装 `@ai-pier/vue`（仓库内使用 `"workspace:*"`）。以下组件接收 SDK 的会话详情，宿主在首次读取和事件刷新后更新 `detail`。

```vue
<script setup lang="ts">
import type { Detail } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { MessageFlow, PlanDock, RunningBar } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

defineProps<{ detail: Detail; client: PierClient }>();
</script>

<template>
  <MessageFlow
    :session-id="detail.session.id"
    :agent="detail.session.agent"
    :messages="detail.messages"
    :turns="detail.turns"
    :active="detail.session.activity.state === 'running'"
    :client="client"
    hide-clock
  >
    <template #answer="{ preset }">
      <section class="team-answer"><component :is="preset" /></section>
    </template>
  </MessageFlow>
  <PlanDock
    :session-id="detail.session.id"
    :messages="detail.messages"
    :turns="detail.turns"
    :latest-plan="detail.latestPlan"
    :active="detail.session.activity.state === 'running'"
  />
  <RunningBar :activity="detail.session.activity" :turns="detail.turns" />
</template>
```

翻页时保留最新详情的 `latestPlan`。待办和进行中步骤会跨轮保留，清单结束且会话空闲后自动隐藏。运行时 `RunningBar` 优先显示 `activity.focus.text`，有 `activity.focus.since` 时从该阶段开始计时。

同一轮追加消息、原地修改工具结果或替换整份详情都会更新视图。稳定的会话 ID 和原生消息 ID 用于保留展开状态。切换到另一会话后，即使两段会话有相同的消息 ID，其状态也各自独立。

`MessageFlow` 提供 `user`、`answer`、`work`、`tool`、`reasoning`、`plan`、`questions`、`notice`、`visualization`、`attachment` 插槽。每种插槽都能访问本段类型化数据、`exchange`、`sessionId`、`agent` 和默认内容 `preset`。省略插槽即可使用预设。其中 `#plan` 插槽仅用于执行过程中的纯 Markdown 计划文档；结构化步骤清单不在执行过程中重复展示，需单独挂载 `PlanDock` 在运行中显示（支持 `:on-open-file` 打开附注中的 `file://` 链接）。`RunningBar` 的 `#leading` 和 `#trailing` 可放入自己的图标、中断或审批控件。颜色和排版使用和 React 预设相同的 `--pier-*` CSS 变量。

## 保留现有会话框架的接入

已有会话列表、分页和发送流程的应用可以把来源输出转换成 `Message`，用 `MessageBlock` 处理正文、工具记录和互动内容。宿主传入稳定的会话和消息 ID，并按实时状态更新 `active`。跨仓接入可安装从本仓构建的 `@ai-pier/vue` 包。

接入业务 Agent 时，历史记录和实时通知可共用 `PierObservation`。`type` 区分消息完成和轮次结束，也能描述工具或审批变化。`nativeType` 和 `eventId` 用于定位原始事件。`cursor` 只用于可重放的持久事件，临时流帧保留自己的身份。宿主可以用 `isPierTurnTerminal` 识别轮次终态，通过自己的合法读取接口获取正文，并按业务规则执行审批等操作。

```ts
import { createPierCards, MessageBlock } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';
import { h } from 'vue';

const extensions = createPierCards([
  {
    type: 'team.approval',
    version: 1,
    render: ({ card, sessionId, messageId }) =>
      h(ApprovalCard, { card, sessionId, messageId, onConfirm: confirmAuthorizedRequest }),
  },
]);
```

`MessageBlock`、`MessageFlow` 和独立的 `PierCard` 共用扩展注册表。通过 `:extensions` 提供会话级配置，或用 `app.use(extensions)` 注册应用默认值。卡片数据仅包含类型、版本、文案和 JSON 数据。业务动作通过宿主的权限和命令入口执行。

部署 HTML 预览资产与开发态反代时，Vite 项目推荐直接引入官方插件 `import { pierHtmlRuntime } from '@ai-pier/sdk/vite'`（同时由 `@ai-pier/vue/vite` 以 `pierHtmlRuntime` / `pierHtmlRuntimePlugin` 复出，支持 `outDir`、`base`、`proxy`、`styles: 'vue'` 与 `themeTokens`，dev/preview 自动附带严格 CSP 响应头，build 自动发射静态资产）；非 Vite 构建可用 `buildHtmlRuntime(publicRoot)` 复制打包产物。`MessageFlow`、`PierSessionEmbed` 与 `SubmissionPreview` 均支持 `:on-open-mention` 透传 `@session` 芯片点击事件。若应用从子路径或可信 CDN 提供静态资源，向 `MessageFlow`、`MessageBlock` 或 `HtmlPreview` 传入完整的 `htmlRuntimeAssets` 目录地址。跨域模式要求 CDN 支持 CORS，宿主 CSP 允许使用 Blob Worker。

## 附件和卡片

- `TurnImages` 接收 `sessionId`、`images` 和实现 `PierImageLoader` 的客户端。预览按需读取缩略图与原图，图库支持键盘和触摸。
- 在 `MessageFlow` 或 `HtmlPreview` 外层使用 `<CardHost :on-reply="reply" :can-open="canOpen" :on-open="open">`。回调是返回 `void | Promise<void>` 的 prop，宿主可等待原生投递回执。回复使用 `request.protocolText` 和业务层持有的 requestId。未提供回调的动作显示只读状态。
- `HtmlPreview` 接收 HTML 字符串。使用 HTML 代码块、原生可视化或单独的预览组件时，在宿主构建中调用 `import { buildHtmlRuntime } from '@ai-pier/vue/build-html-runtime'`，再执行 `await buildHtmlRuntime(dist)`。运行时资产需从同源的 `/assets/pier-html/` 提供。[运行时和 CSP 配置](../react/README.md#可交互卡片与-html)

运行仓库 Web 后，在选定会话的“会话信息”中点击“用 Vue 版查看”，即可打开真实 Vue 详情。页面里的链接会带着同一个会话 ID 回到工作区续聊。[真实服务接入示例](../../apps/web/src/vue-preview.ts) · [可运行的单文件组件用例](test/fixtures/Host.vue)
