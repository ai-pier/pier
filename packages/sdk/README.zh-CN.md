# @ai-pier/sdk

[English](./README.md) · **简体中文** · [返回项目首页](../../README.zh-CN.md) · [CLI、MCP 与 HTTP 参考](../../docs/api.md) · [生命周期与扩展](../../docs/integration.md#定制读取缓存和重连)

从 Node.js CLI、自建作战平台或 Agent 宿主查找、读取、编排和加密分享跨设备原生会话。

## 安装

```sh
npm install @ai-pier/sdk
```

仓库内的 workspace 包可直接依赖 `"@ai-pier/sdk": "workspace:*"`。本机入口 `/local` 需要 Node.js `>= 24.12`。

## 读取一段会话

先在同一用户下[启动 Pier](../../README.md#快速开始)。把以下代码存为 `read-session.mjs`，再运行 `node read-session.mjs`。第一行输出选中的会话标题及 ID，随后输出最近两段对话的紧凑视图。工作区为空时，先在原生客户端完成一次对话。

```js
import { openLocalPier } from '@ai-pier/sdk/local';

const pier = openLocalPier();
const { sessions } = await pier.find(process.argv[2] ?? '', { limit: 1 });
const session = sessions[0];

if (!session) {
  console.log('没有匹配的会话');
} else {
  console.log(session.title, session.id);
  const result = await pier.readConversation(session.id, { turns: 2 });
  if (result.changed) console.log(JSON.stringify(result.conversation, null, 2));
}
```

`openLocalPier()` 读取当前用户的私有状态目录。浏览器宿主或已持有访问凭据的服务可使用 `new PierClient({ baseUrl, token })`。会话 ID 是不透明标识，直接使用查询返回的整串 ID。

## 查找其他设备的会话

| 需求                                       | 调用                                                                                                              |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| 获取当前连接的服务所发布的目录             | `list()` 或 `find(query, options)`                                                                                |
| 批量查询一组会话的轻量状态                 | `sessionStatuses(sessionIds)`                                                                                     |
| 在已配对节点上查看整个工作区的设备和会话数 | `workspaceDevices()`                                                                                              |
| 短配对码入网与清理过期离线设备             | `createDevicePairCode()` / `pairDeviceWithCode()` / `pruneOfflineDevices()`                                       |
| 通过配对中心搜索、按设备和来源过滤         | `findWorkspaceSessions(query, { deviceId, agent, limit })`                                                        |
| 从原设备读取已选会话的最近几轮             | `readWorkspaceConversation(sessionId, { turns })`                                                                 |
| 事件驱动等待会话完成（告别轮询）           | `waitSession(sessionId, { until, timeoutMs })`                                                                    |
| 管理代理 API 网关与无损 Fork 切换通道      | `providers()` / `probeProviderDraft()` / `upsertProvider()` / `providerModels()` / `fork(id, requestId, options)` |
| 跨端持久化清理 / 恢复失败状态提示          | `attentionDismissals()` / `dismissAttention(items)` / `restoreAttention(sessionIds)`                              |
| 签发免密单会话能力凭证（嵌入式 UI）        | `issueSessionGrant(sessionId, opts)` / `listSessionGrants()` / `revokeSessionGrant()`                             |
| 多组件共享单条 SSE 连接（引用计数与退避）  | `createSharedEventStream(client, options)`（`SharedEventStream`，支持按 `sessionId`/事件类型过滤）                |

先从 `workspaceDevices()` 的 `devices` 取得完整设备 ID。以下代码可接在上例中，`deviceId` 来自调用方选择的设备。

```ts
const query = '周报';
const filters = { deviceId, agent: 'codex', limit: 20 } as const;
const page = await pier.findWorkspaceSessions(query, filters);

if (page.changed && page.nextCursor) {
  const nextPage = await pier.findWorkspaceSessions(query, {
    ...filters,
    cursor: page.nextCursor,
  });
  if (nextPage.changed) console.log(nextPage.sessions);
}
```

有缓存时，复用同一组检索条件和页游标，并将之前的 `revision` 作为 `ifRevision` 传回。收到 `changed: false` 时继续使用缓存页。会话条目缺少 `device` 字段时，其来源设备 ID 取响应的 `workspaceId`。

会话条目的 `pierMcp` 来自原设备保存的会话授权。`read-write` 表示可以查看设备和会话并发送消息，`read` 表示只提供查询能力。可用这个字段显示协作标签。`findWorkspaceSessions()` 支持用 `collaboration: 'enabled'` 或 `'none'` 分别查询两类会话，每类独立分页。

### 注册和管理设备

调用 `registerDevice(invitation)` 将当前设备加入工作区。邀请由中心的「设备」面板或 `deviceInvitation(origin)` 生成。用 `devices()` 获取本机配对和连接状态。中心可调用 `revokeDevice(id)`，节点确认撤销后可调用 `leaveDevice()`。[设备接入步骤](../../docs/multi-device.md)

## 给 Agent 接入会话工具

在 Pier 的新建会话界面勾选「接入跨设备会话」，或在 SDK 的创建选项中设置 `pierMcp`。

```ts
const { pierMcp } = await pier.creationCapabilities('codex');

if (pierMcp) {
  const receipt = await pier.create('codex', projectDir, firstMessage, crypto.randomUUID(), {
    pierMcp: 'read-write',
  });
  console.log(receipt.sessionId);
}
```

`projectDir` 是运行服务的机器上可访问的项目目录。把创建时的 UUID 保留到操作得到明确回执，便于核对同一次提交。

在指定设备上创建时，从 `workspaceDevices()` 返回的在线设备选择 `deviceId`，再从该设备的 `creationAgents` 选择来源。中心和目标设备都需支持工作区新建会话。

```ts
const receipt = await pier.createWorkspaceSession({
  deviceId,
  agent: 'codex',
  cwd: projectDirOnDevice,
  text: firstMessage,
  requestId: crypto.randomUUID(),
  pierMcp: 'read-write',
});
console.log(receipt.sessionId);
```

| 模式         | 提供的能力                               |
| ------------ | ---------------------------------------- |
| `read`       | 枚举设备、检索会话和读取历史。           |
| `read-write` | 另外提供向选定会话发消息及核对投递结果。 |

宿主自行启动运行时时，可用 `pierMcpServers({ access: 'read' })` 生成 MCP 配置。默认命令为 `pier`，运行环境需能找到该可执行文件。也可传入 `command`、`args` 和与服务一致的环境变量。已配对设备会通过认证连接转发给中心。[MCP 工具清单](../../docs/api.md#mcp-接入)

## 续聊、流式更新和缓存

- 直连汇总中心时，用 `send(id, text, requestId)` 投递消息。通过采集节点访问其他设备时，使用 `session_send` MCP 工具或 `callAgentTool('session_send', { sessionId, text, requestId })`。保持同一次逻辑发送使用同一个请求 ID。
- 发送回执确认投递。回复和执行状态从原会话读取。初次订阅与重连的处理方式详见[事件参考](../../docs/api.md#订阅事件)。
- `@ai-pier/sdk/lifecycle` 提供共享查询缓存、历史窗口及事件消费。宿主可定制查询范围、重连观测和缓存策略。[接入生命周期](../../docs/integration.md#定制读取缓存和重连)

## 创建与重命名会话

可选显示标题最多 160 个字符。省略或留空时使用运行时原标题。按目标设备选择一种创建方式，每次新操作使用新的 UUID。

```ts
await pier.create(agent, cwd, text, requestId, { title });
```

```ts
await pier.createWorkspaceSession({ deviceId, agent, cwd, text, requestId, title });
```

已有会话使用 `pier.renameSession(sessionId, title)`。第二个参数传 `null` 恢复运行时原标题，等同于「⋯ → 重命名会话 → 恢复默认标题」。CLI 创建时可用 `pier create --title <title>` 配合常规创建参数，改名用 `pier rename <session> <title>`，恢复用 `pier rename <session> --reset`。MCP 工具 `workspace_session_create` 接受顶层字段 `title`。

跨运行时接续时，调用 `pier.fork(sessionId, requestId, { agent, text })` 并指定不同的目标运行时。交接内容只摘录最近一条助手回复，请用 `text` 补充必要上下文。

## 原生 `@session` 会话提及

在 `send()`、`create()`、`createWorkspaceSession()` 或 `fork()` 中传入 `mentions`。默认 `mode: 'auto'` 会在同机或已开协作时仅附轻量纯引用，跨设备未开协作时自动附精炼结论摘要：

```ts
await pier.send(targetId, '请对照 @问题排查 核对口径', crypto.randomUUID(), {
  mentions: [{ sessionId: peerId, mode: 'auto' }], // 'auto' | 'reference' | 'summary'
});
```

## 官方 Vite 插件（`@ai-pier/sdk/vite`）

在 React / Vue Vite 宿主应用中一行配置 QuickJS HTML 沙箱静态资产（dev/preview 自动附严格 CSP、build 自动发射）、反代子路径前缀适配、HTTP/SSE/WS 开发态代理与虚拟模块（`virtual:ai-pier/runtime`、`virtual:ai-pier/styles.css`）：

```ts
import { defineConfig } from 'vite';
import { pierHtmlRuntime } from '@ai-pier/sdk/vite';

export default defineConfig({
  base: '/console/',
  plugins: [
    pierHtmlRuntime({
      outDir: 'pier-html',
      proxy: { target: 'http://127.0.0.1:4477', prefix: '/pier-hub' },
      styles: 'react', // 或 'vue'
    }),
  ],
});
```

## 单会话密码分享

支持为任意单个会话签发独立密码和有效期的隔离分享链接。服务端严格限制访客令牌只能读取（或按需续聊）该单个会话，无法访问目录、其他会话、设备或权限审批。

```ts
// 1. 拥有者创建分享（mode 可选 'read-only' | 'reply'，ttlHours 为 null 表示永久）
const share = await pier.createSessionShare(sessionId, {
  password: 'shared-password',
  mode: 'read-only',
  ttlHours: 24,
});

// 2. 访客端或第三方前端用密码换取严格绑定的单会话令牌
const anon = new PierClient({ baseUrl });
const grant = await anon.loginShare(share.id, 'shared-password');
const guest = new PierClient({ baseUrl, token: grant.token });
const detail = await guest.read(grant.sessionId);

// 3. 拥有者随时改密（令旧访客失效）或撤销分享
await pier.updateSessionSharePassword(sessionId, share.id, 'new-password');
await pier.revokeSessionShare(sessionId, share.id);
```
