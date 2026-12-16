# PierPlugin v1 全栈插件标准与开发指南

[English](./plugins.en.md) · [文档中心](./README.md) · [事项参考实现](../plugins/matters/src/index.ts)

Pier 核心底座（`@ai-pier/cli`、`createPierHub`、`Dockerfile.hub`）默认加载 **0 个能力插件**。使用一键引导 `npx -y @ai-pier/setup` 时，默认会自动为你安装推荐官方插件（`matters`、`terminal`、`preview`）并同步 Skill（传 `--minimal` 或 `--no-plugins` 可保持核心 0 插件）。一个独立插件包可以同时提供 HTTP 路由、会话钩子、MCP 工具、CLI 命令、Skill 章节和浏览器界面。只安装可信代码，插件与宿主共享 Node 进程或浏览器源。原生会话仍归所属运行时及其配置档案管理。

## 安装与迁移

在 CLI 工作区，管理员可从左侧导航栏的「插件」查看已安装和可安装的插件，在确认后安装或卸载官方 Matters、Terminal 和 Preview。Web 安装使用 CLI 随附的代码，不接受任意包名或路径。外部配置加载的插件由原配置管理。变更登记后，重启服务并刷新网页，重新连接 MCP。卸载保留插件数据。

插件通过 `host.registerSlot('settings.plugin', mount)` 提供「配置」入口。宿主只挂载当前选中的插件，传入 `{ isEn }`，插件自行管理设置的读写。

最省心方式：直接让 Agent 帮你安装并重载，或在终端一键运行：

```sh
# 推荐官方插件一键装齐（已通过 npx -y @ai-pier/setup 安装时默认已包含）
pier plugin add matters terminal preview
pier connect --restart
pier skill install --target all
```

也可以按需单独安装或查看状态：

```sh
pier plugin add matters
pier plugin list
pier connect --restart
pier skill print
pier matter list
```

`matters` 是 `@ai-pier/plugin-matters` 的简称。仅在已有后台服务时需要重启。前台进程需重新启动 `pier serve`。重新连接 MCP、刷新工作台，再用 `pier skill install` 更新已安装的 Skill。升级旧版时使用相同状态目录，插件会原地升级 `matters.sqlite`。运行 `pier plugin remove matters` 后重启即可停用，数据库和安装文件保留。

`pier plugin add <targets...>` 接受 npm 包名（可带版本）、本地压缩包、带 package.json 的目录或 ESM 文件。对单个目标可传 `--options '{"coalesceMs":250}'`。用 `--registry <url>` 指定仓库，`--upgrade` 重新安装。npm 包和压缩包安装在 `<stateDir>/plugin-packages/`，安装脚本禁用。目录和文件直接登记绝对入口路径。移除可传 ID 或路径。清单默认是 `<stateDir>/plugins.json`，可用绝对路径 `PIER_PLUGINS_CONFIG` 覆盖。最小清单如下。

```json
[{ "module": "/opt/pier/example.mjs", "options": {} }]
```

模块失效时修复路径，或使用 `pier plugin list` 定位后移除。单层 CLI 扩展仍使用 `pier extension` 和 `cli-extensions.json`。适配原生会话与模型通道分别使用 [RuntimeExtension](./runtime-extensions.md) 和 [ProviderExtension](./extensions.md)。

## 实现一个包

以 [公开契约](../packages/core/src/plugin.ts) 为准，从 `@ai-pier/core/plugin` 或 `@ai-pier/core/runtime` 导入。默认导出版本 1 对象。ID 匹配 `^[a-z0-9][a-z0-9._-]{0,63}$`，工具名匹配 `^[a-z][a-z0-9_]{1,63}$`。重复 ID、重名工具、错误版本或缺失资源会阻止启动。

```ts
import type { PierPlugin } from '@ai-pier/core/plugin';

export default {
  protocolVersion: 1,
  id: 'example',
  name: 'Example',
  server(host) {
    host.registerAgentTool({
      name: 'example_count',
      title: '会话数量',
      description: '读取工作区会话总数',
      access: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      async handler() {
        return { count: (await host.listSessions()).sessions.length };
      },
    });
  },
  skill: '## 会话数量\n使用 example_count 读取工作区会话总数。',
} satisfies PierPlugin;
```

- 每次 `server(host)` 为该实例构造依赖，从 `host.stateDir` 恢复持久化状态，校验 `host.options`。通过 `registerRoutes` 在已鉴权的 Fastify 作用域注册相对路径，例如 `/example` 会成为 `/api/example`。工具用 `ctx.request({ method, url, payload })` 调用同一 HTTP 处理链。返回的 `close()` 负责注销监听器、清理定时器和关闭数据库。
- `PierClient.create` 和 `host.createSession` 接受 `pluginData`，顶层必须为普通 JSON 对象，序列化上限 64 KiB。插件读取自己的键，例如 `{ matters: { matterId, role: 'coordinator' } }`。在 `registerCreatePromptContributor` 中先校验，未参与时原样返回文本。在 `onSessionCreated` 中按请求和会话标识幂等写入。使用 `registerSendPromptContributor` 的 `onDelivered` 确认投递后再记录一次性状态。
- 使用 `onEvent`、`onHumanSend` 观察活动与人工接管。通过 `listSessions`、`readSession`、`readSessionConfiguration`、`sendSystemMessage` 访问原生能力。变更后调用 `notifyWorkspaceChange()`。日志只记录来源、操作标识和结果。
- `cli(ctx)` 通过 Commander 根命令 `ctx.program` 挂载命令，复用 `ctx.client()` 和 `ctx.output()`。插件客户端用 `PierClient.requestJson<T>(path, init)` 复用鉴权与错误处理。`skill` 支持字符串或返回字符串的同步或异步函数，按清单顺序追加到核心 Skill。

## 发现与权限

| 接口                                                | 行为                                                                                                            |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `GET /api/plugins`                                  | `PierClient.plugins()` 返回摘要数组，包含路由标志、工具数、CLI、Web 和 Skill 标志，以及可选资源 URL。           |
| `GET /api/agent/tools?access=read`                  | `pluginAgentTools(access)` 仅列出插件工具。只读过滤写工具，`read-write` 返回全部。                              |
| `POST /api/agent/tools/:toolName?access=read-write` | 请求体为参数对象。核心工具优先，参数错误返回 400，越权返回 403。原有 `POST /api/agent-tools` 继续支持核心工具。 |

管理员可用 `GET /api/plugin-management` 查询 `{ plugins, restartRequired }`。每项的 `installed`、`active`、`managed` 分别表示清单已登记、当前正在运行、可从 Web 安装或卸载。向 `/api/plugin-management/:id/install` 或 `/api/plugin-management/:id/remove` 发送空请求体的 `POST`，返回更新后的清单。嵌入式 Hub 由宿主直接注册插件。

插件路由和资源仅向工作区管理员开放，分享访客无权访问。MCP 启动时按访问模式发现工具，保留插件声明的 JSON Schema。核心只读 7 个、读写 16 个。安装 Matters 后分别为 9 个和 25 个。

## 浏览器与发布

`web.entryFile` 和可选的 `web.cssFile` 必须是绝对文件路径。浏览器 ESM 自包含，导出 `register(host: PierWebPluginHost)`，可返回清理函数。工作台仅在登录后发现资源。清单请求签发短时 HttpOnly 资源 Cookie，原生模块和样式请求无需在 URL 中附带密钥。资源禁止缓存。演示页和分享页不加载插件。

```ts
import type { PierWebPluginHost } from '@ai-pier/core/plugin';

export function register(host: PierWebPluginHost) {
  return host.registerSlot('sidebar.top', (node, context) => {
    const update = ({ sessions }: typeof context) => {
      node.textContent = String(sessions.length);
    };
    update(context);
    return { update, dispose: () => node.replaceChildren() };
  });
}
```

插槽还包括 `session.header.actions`、`new-session.fields` 和 `overlay`。保留挂载节点，使用 `update(context)` 增量更新。在 `sidebar.top` 内渲染分组会话列表时，优先调用 `context.mountSessionRow(li, { session, pills, indent })` 复用宿主完整的 `AgentLogo`、紧凑时间、运行/协作/设备徽章与深浅色主题样式，避免插件重复手写会话行。表单调用 `context.setPluginData(value)` 只写当前插件键，传入 undefined 清除。通过 `request`、`getState`、`subscribe`、`selectSession`、`openNewSession`、`refreshCatalog` 协作。插件数据改变时调用 `invalidate()` 更新视图。`registerBubbleTransformer` 转换消息与标签，`registerMentionRanker` 按会话 ID 提供分数和标签，`registerSidebarPartitioner` 返回分组内的 `hiddenSessionIds`。

```ts
import { createPierHub } from '@ai-pier/hub';
import { createMattersPlugin, MattersClient } from '@ai-pier/plugin-matters';

const hub = createPierHub({ stateDir, plugins: [createMattersPlugin()] });
const workspace = await new MattersClient(client).mattersWorkspace();
```

嵌入式 Hub 只使用显式传入的插件。源码运行前执行 `pnpm build`。插件只依赖公开包与通用库。执行 `pnpm pack:distribution` 生成独立压缩包，包含 Node ESM、声明、浏览器资源、Skill、README 和许可证。发布前用空目录验证无插件、安装、重启后直接访问、两种工具权限、访客隔离、卸载、旧数据迁移，以及桌面端与移动端浅/深色真实截图目视检查。
