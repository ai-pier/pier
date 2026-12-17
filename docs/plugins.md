# PierPlugin v1 全栈插件标准与开发指南

[English](./plugins.en.md) · [文档中心](./README.md) · [事项参考实现](../plugins/matters/src/index.ts)

Pier 核心底座（`@ai-pier/cli`、`createPierHub`、`Dockerfile.hub`）默认加载 **0 个能力插件**。使用一键引导 `npx -y @ai-pier/setup` 时，默认会自动为你安装推荐官方插件（`matters`、`terminal`、`preview`）并同步 Skill（传 `--minimal` 或 `--no-plugins` 可保持核心 0 插件）。一个独立插件包可以同时提供 HTTP 路由、会话钩子、MCP 工具、CLI 命令、Skill 章节和浏览器界面。只安装可信代码，插件与宿主共享 Node 进程或浏览器源。原生会话仍归所属运行时及其配置档案管理。

## 官方插件矩阵（8 大内置别名插件）

全部 8 个官方插件均遵循 `PierPlugin v1` 标准，零硬编码耦合、按需独立安装。一行装齐全部官方插件：

```sh
pier plugin add matters terminal preview files git screen cron usage
pier connect --restart
pier skill install --target all
```

| 短名别名   | npm 包名                   | 定位与核心能力                                                                                                                | CLI 命令        | MCP 工具与 Skill                                                                     | 跨设备与工作台位置                                                                                                        |
| ---------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `matters`  | `@ai-pier/plugin-matters`  | 递归多级事项、祖先继承共享记忆、托管验收、零手工自举（`pier matter start` / `matter_bootstrap`）、主控 Tab 与待拍板决策卡     | `pier matter`   | 10 个 `matter_*` MCP 工具（2 读 + 8 写）；合并入 `ai-pier` Skill                     | 全工作区跨设备会话编排；侧栏事项树 + 顶部待拍板行动卡                                                                     |
| `terminal` | `@ai-pier/plugin-terminal` | 基于 `xterm.js` 与零原生 C++ 编译 PTY 桥接的交互式终端，支持将终端输出一键回传输入框草稿                                      | `pier terminal` | 合并入 `ai-pier` Skill                                                               | 支持本地与跨设备（`node()` + 出站 `openDeviceStream`）；右侧工作台「工具」                                                |
| `preview`  | `@ai-pier/plugin-preview`  | 本地与跨设备 Dev Server 无头 Chromium 浏览器预览（回环防 SSRF + 无 Chromium 沙箱降级）+ 选元素 / 截图一键回传输入框草稿       | `pier preview`  | 5 个 `preview_*` MCP 工具；合并入 `ai-pier` Skill                                    | 支持本地与跨设备（`node()` 代理 + 帧流隧道）；右侧工作台「工具」                                                          |
| `files`    | `@ai-pier/plugin-files`    | 工作区文件树浏览、全文搜索与安全文本编辑（`realpath` 沙箱防穿越 + `expectedMtimeMs` 乐观锁 + 一键引用行范围进草稿）           | `pier files`    | 3 个只读 MCP（`files_tree`/`files_read`/`files_search`）；独立 `ai-pier-files` Skill | 支持本地与跨设备（同构 `node()` RPC）；右侧工作台「工具」                                                                 |
| `git`      | `@ai-pier/plugin-git`      | Git 状态查看、统一 Diff 评审、行级批注回传输入框草稿与本地提交（`execFile` 零 Shell 注入，永不自动 push）                     | `pier git`      | 3 个只读 MCP（`git_status`/`git_diff`/`git_log`）；独立 `pier-git` Skill             | 支持本地与跨设备（同构 `node()` RPC）；右侧工作台「工具」（非 Git 目录通过 `watchVisibility` 自动隐藏）                   |
| `screen`   | `@ai-pier/plugin-screen`   | 跨设备只读 / 交互式远程桌面观测（VNC over 出站 WSS，兼容 RFB 3.3/3.7/3.8，loopback-only 防 SSRF，服务端只读过滤，截图进草稿） | `pier screen`   | 独立 `pier-screen` Skill                                                             | 支持本地与跨设备（`node()` + 出站 `openDeviceStream`）；右侧工作台「工具」                                                |
| `cron`     | `@ai-pier/plugin-cron`     | 零依赖 5 字段 Cron（支持 IANA 时区/DST）与一次性定时任务，SQLite 持久化、防重入锁、支持唤醒已有或安全新建会话                 | `pier cron`     | 6 个 `cron_*` MCP 工具（2 读 + 4 写）；独立 `pier-cron` Skill                        | 支持唤醒/派发任意在线设备会话；左栏主导航视图（`placement: 'primary'`）                                                   |
| `usage`    | `@ai-pier/plugin-usage`    | 覆盖 Claude Code / Codex / Agy 的多通道 & 跨设备联邦 Token 用量统计（零密钥/正文读取，4+2 正交指标）                          | `pier usage`    | 3 个只读 MCP（`usage_summary`/`usage_timeseries`/`usage_session`）；合并入 Skill     | 支持本地与跨设备增量联邦（`node()` RPC）；左栏「更多」与 `⌘K`（`placement: 'secondary'`）+ React `/ui` 与 Vue `/vue` 看板 |

## 安装与迁移

在 CLI 工作区，管理员可从左侧导航栏的「插件」查看已安装和可安装的插件，在确认后安装或卸载官方 Matters、Terminal 和 Preview。Web 安装使用 CLI 随附的代码，不接受任意包名或路径。外部配置加载的插件由原配置管理。变更登记后，重启服务并刷新网页，重新连接 MCP。卸载保留插件数据。

插件通过 `host.registerSlot('settings.plugin', mount)` 提供「配置」入口。宿主只挂载当前选中的插件，传入 `{ isEn }`，插件自行管理设置的读写。

最省心方式：直接让 Agent 帮你安装并重载，或在终端一键运行：

```sh
# 一行装齐全部 8 个官方插件（也可按需只挑其中几个短名）
pier plugin add matters terminal preview files git screen cron usage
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

`matters`、`terminal`、`preview`、`usage`、`files`、`git`、`screen`、`cron` 分别对应 `@ai-pier/plugin-*` 的内置短名别名。仅当插件声明了 `server` 或 `web` 能力且已有后台服务运行时才需要重启（`restartRequired: true`）；纯 CLI + Skill 插件安装或卸载返回 `restartRequired: false`，无需重启守护进程。前台进程需重新启动 `pier serve`。重新连接 MCP、刷新工作台，或用 `pier skill status` / `pier skill install` 检查并同步本地 Skill。升级旧版时使用相同状态目录，插件会原地升级 `matters.sqlite`。运行 `pier plugin remove matters` 后重启即可停用：插件业务数据（如 `plugin-data/<id>` 或数据库）保留，不再被任何条目引用的旧 `<stateDir>/plugin-packages/install-*` 目录会自动回收。

`pier plugin add <targets...>` 接受 npm 包名（可带版本）、本地压缩包、带 package.json 的目录或 ESM 文件。对单个目标可传 `--options '{"coalesceMs":250}'`。用 `--registry <url>` 指定私有或自定义 npm 仓库，`--upgrade` 重新安装；已保存的 `registry` 会持久化到 `plugins.json`，后续执行 `--upgrade` 时若未显式传 `--registry` 会自动沿用。`npm install` 失败时会输出脱敏后的关键诊断摘要（区分 401/403 私有源鉴权失败、404 包不存在与网络超时，绝不泄露 Token 或密码）。npm 包和压缩包安装在 `<stateDir>/plugin-packages/`，安装脚本禁用。目录和文件直接登记绝对入口路径。移除可传 ID 或路径。清单默认是 `<stateDir>/plugins.json`，可用绝对路径 `PIER_PLUGINS_CONFIG` 覆盖。最小清单如下。

```json
[{ "module": "/opt/pier/example.mjs", "options": {} }]
```

模块失效时修复路径，或使用 `pier plugin list` 定位后移除。单层 CLI 扩展仍使用 `pier extension` 和 `cli-extensions.json`。适配原生会话与模型通道分别使用 [RuntimeExtension](./runtime-extensions.md) 和 [ProviderExtension](./extensions.md)。

## 实现一个包

以 [公开契约](../packages/core/src/plugin.ts) 为准，从 `@ai-pier/core/plugin` 或 `@ai-pier/core/runtime` 导入。默认导出版本 1 对象。ID 匹配 `^[a-z0-9][a-z0-9._-]{0,63}$`，工具名匹配 `^[a-z][a-z0-9_]{1,63}$`。在 `pier serve` 启动阶段，**单插件故障完全隔离**：无论是模块解析/导入失败、`node(host)` 异常、`server(host)` 抛错、路由注册失败还是非法契约/重复 ID，宿主都会自动回滚该插件的部分注册（Prompt 贡献者、路由、WebSocket、Attention 提供方）、记录结构化 `pier.plugin.load_failed` 警告日志并跳过故障插件，绝不拖垮主服务或其他健康插件；管理员可通过 `GET /api/plugins/diagnostics`（以及 `pier status` / `pier doctor` 的 `pluginIssues` 字段）随时查看加载状态与修复提示。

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
- 可选只读钩子 `host.onPluginEvent?.(listener)` 实时接收已落盘的 `plugin.<pluginId>.<type>` 事件（含自身）。`onEvent` 仍排除插件事件。发布者应只传标识、枚举和计数等元数据，禁止携带正文、路径、工具输入输出或密钥。
- `host.onAgentToolCall?.(listener)` 观察 `/api/agent-tools` 和 `/api/agent/tools/:toolName` 的已注册工具调用。每次完成时提供工具名、声明权限、耗时、结果、可选错误码和 ISO 时间戳。仅插件工具有 `pluginId`，可信调用会话可提供 `sessionId`。两个钩子均返回退订函数，初始化失败或关闭时自动清理，监听异常只记警告。
- 跨设备与实时流底座：
  - `node(host)` 在本机 Hub 与远端 `DeviceNode` 上 100% 同构运行，通过 `host.registerMethod(method, handler)` 与 `host.registerStreamHandler(streamType, handler)` 注册设备侧 RPC 与双向数据流处理器，并提供只读路径辅助 `resolveLocalPath` / `inspectLocalPath`。远端节点在握手时自动通告可选 `plugins` 与 `capabilities`（严格向后兼容未通告插件的旧节点）。
  - Hub 侧 `host.listDevices()` 返回本机 Hub 与已配对远端设备的在线状态、`plugins` 能力列表与协议能力位；`host.callDevicePlugin(deviceId, pluginId, method, params, options?)` 在本机直接分发、在远端透明经 `plugin.call` RPC 路由，并强制校验 `pluginId` 归属与多租户隔离。
  - Hub 侧 `host.registerWebSocket(path, handler, options?)` 挂载 `/api/plugins/<pluginId>/<path>`，内置强制 `Origin` 校验（防 CSWSH）、一次性 30s 短时 WS Ticket（`issueStreamTicket` / `consumeStreamTicket`，禁止在 URL query 中传递长期凭证）、`allowUserPrincipals` / `authorizeResource` 隔离（外部 Share Token 恒拒 403）及设备离线/吊销秒级断开回调。
  - Hub 侧 `host.openDeviceStream(deviceId, { pluginId, streamType, params, maxBufferedBytes? })` 为本机直连内存双工流、为远端节点签发一次性 30s `streamTicket` 并由远端反向发起独立出站 WSS 连接到 `/api/device-stream`（不占用 JSON-RPC 控制面），内置默认 512 KiB 发送队列背压控制、单设备并发上限（默认 8）、心跳与空闲回收，以及设备断连秒级销毁。
- `cli(ctx)` 通过 Commander 根命令 `ctx.program` 挂载命令，复用 `ctx.client()`、`ctx.output()` 与 `ctx.pluginDataDir(pluginId)`。
  - **独立隔离数据目录**：调用 `ctx.pluginDataDir(pluginId)` 返回并确保权限为 `0700` 的 `<stateDir>/plugin-data/<pluginId>` 目录（严格校验 `pluginId` 防路径穿越），用于存放凭据、缓存或审计日志，避免污染 `plugins.json`。
  - **按命令懒加载与单插件故障隔离**：`pier plugin add` 时自动探测并缓存插件注册的顶层子命令名到 `plugins.json` 的 `commands` 字段。执行常规 `pier <subcommand>` 时仅按目标子命令动态 `import()` 匹配插件（其余插件零导入、零冷启动开销；缺 `commands` 的旧条目自动回退全量加载）。单个插件加载或 `cli()` 初始化失败时仅输出 `stderr` 诊断警告并隔离跳过，绝不击穿 `pier status`/`list`/`--help` 或其他正常插件；仅在调用该故障插件自身子命令时返回非零退出码。
  - **语义退出码与结构化错误透传**：插件命令可抛出 `@ai-pier/core/plugin` 导出的 `PierPluginCliError`（含 `code`、`message`、`exitCode`、`recoverable`、`hint`、`details`）或具备 `code` 与数字 `exitCode` 的同结构错误对象。CLI 顶层捕获后会向 `stderr` 输出标准 JSON 并精确保留 `process.exitCode = err.exitCode`（如 `2`/`3`/`10`）。
- **渐进式多文件 Skill 托管（兼容既有 `skill`）**：
  - `skill` 支持字符串或同步/异步函数，按清单顺序追加到核心 `ai-pier/SKILL.md`。
  - 若提供 `skillSummary`，`ai-pier/SKILL.md` 仅追加轻量 `skillSummary`（不再重复拼接旧 `skill`），避免核心 Skill 膨胀。
  - 若提供 `skills`（`PierPluginSkillBundle[]` 或其同步/异步工厂），每个条目会按 `name`（严格匹配 `/^[a-z0-9][a-z0-9-]{0,63}$/` 且不可为 `ai-pier`）独立落盘到 `<skillRoot>/<name>/SKILL.md`（自动生成 YAML 头部及归属指纹注释 `<!-- pier-managed-skill: plugin=<pluginId>@<version> -->`）及按需读取的 `references/<relPath>`（严格防 `../` 路径穿越）。
  - `pier plugin add` 除刷新已安装的 `ai-pier/SKILL.md` 外，会自动向本机已存在的 Agent 宿主目录（`~/.agents` / `~/.claude` / `~/.codex`，亦可通过 `PIER_SKILL_ROOTS` 指定额外绝对路径目录）落盘独立插件 Skill，且**绝不覆盖**缺少同插件归属指纹的用户手写 Skill；`pier plugin remove` 仅精准删除带有该插件归属指纹的托管目录；`pier skill install` 与 `pier skill status` 同步覆盖与漂移检测核心与独立插件 Skill 及 `references/`。

## 发现与权限

| 接口                                                | 行为                                                                                                                                                                                                                                             |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/plugins`                                  | `PierClient.plugins()` 返回摘要数组，包含路由标志、工具数、CLI、Web、Node、WebSocket 和 Skill 标志，以及可选资源 URL。                                                                                                                           |
| `GET /api/plugins/diagnostics`                      | 仅管理员可用：返回 `{ loaded: string[], failures: PluginLoadFailure[] }`，列出已成功加载的插件 ID 以及 `resolve`/`load`/`node`/`server` 各阶段被隔离跳过的单插件故障详情与修复建议（`pier status` 与 `pier doctor` 自动汇总为 `pluginIssues`）。 |
| `GET /api/agent/tools?access=read`                  | `pluginAgentTools(access)` 仅列出插件工具。只读过滤写工具，`read-write` 返回全部。                                                                                                                                                               |
| `POST /api/agent/tools/:toolName?access=read-write` | 请求体为参数对象。核心工具优先，参数错误返回 400，越权返回 403。原有 `POST /api/agent-tools` 继续支持核心工具。                                                                                                                                  |

在 CLI 工作区，管理员还可通过独立「**设置**」与「**插件管理**」页面或 `GET /api/plugin-management` 查询 `{ plugins, restartRequired, issues? }`。每项的 `installed`、`active`、`managed`、`cliOnly`、`issue` 分别表示清单已登记、当前正在运行、可从 Web 端安装或卸载随 CLI 打包的 8 大官方插件、纯 CLI / Skill 插件（安装后即刻生效，展示为「已启用 · CLI / Skill」，无需重启服务）以及单插件启动故障隔离详情与修复建议。向 `/api/plugin-management/:id/install` 或 `/api/plugin-management/:id/remove` 发送空请求体的 `POST`，返回更新后的清单。嵌入式 Hub 由宿主直接注册插件。

插件路由和资源默认仅向工作区管理员开放（可通过 `allowUserPrincipals` + `authorizeResource` 接入多租户普通用户），外部单会话分享访客始终无权访问（`403`）。MCP 启动时按访问模式自动发现所有已安装插件声明的工具并保留 JSON Schema。核心工具只读 7 个、读写 16 个；安装 `matters` 后为只读 9 个、读写 26 个（安装 `preview`/`files`/`git`/`cron`/`usage` 后也会自动汇入对应只读或读写 MCP 工具）。

## 浏览器宿主接入

`@ai-pier/sdk` 根入口与 `@ai-pier/sdk/plugins` 均导出 `createPierWebPluginHost(client, options?)`。它返回浏览器宿主实例。每个插件的 `register(host)` 接收独立的 `PierWebPluginHost` 接口。

```ts
import { PierClient } from '@ai-pier/sdk';
import { createPierWebPluginHost } from '@ai-pier/sdk/plugins';

const client = new PierClient({ token, baseUrl: '/pier-hub' });
const host = createPierWebPluginHost(client, {
  allowPlugins: ['files', 'git', 'usage', 'screen'],
  denyPlugins: ['screen'],
  actions: { getState, subscribe, appendComposerContext: appendLocalDraft },
});
await host.ready;
const ctx = { sessionId, cwd, locale: 'zh', theme: 'light' } as const;
const stop = host.watchVisibility(ctx);
const render = () => drawTools(host.visibleSidePaneTabs(ctx), host.getSnapshot().failures);
const off = host.subscribe(render);
render();
// 页面销毁时调用 off()、stop()、host.dispose()
```

- 不传 `allowPlugins` 即允许服务端授权列表中的全部插件，空数组禁用全部，`denyPlugins` 优先。过滤发生在加载资源之前。只加载可信插件，插件脚本与页面共享执行环境。
- 发现请求使用客户端凭据。可通过同源 `options.baseUrl` 覆盖默认前缀。反代应保留原始 Host，剥离路径前缀，Hub 配置 `publicBasePath: '/pier-hub'`。浏览器使用短时 HttpOnly Cookie 加载 `/pier-hub/api/plugins/<id>/web/entry.js` 和可选的 `style.css`。
- `actions` 可提供 `selectSession`、`openNewSession`、`refreshCatalog`、`openSidePaneTab`、`openWorkspaceView`、`appendComposerContext`、`getState` 与 `subscribe`。草稿回调只追加内容，禁止自动发送。可选 `eventStream` 复用现有 SSE。导入、注册或挂载失败会撤销该插件贡献，在 `failures` 中记录插件 ID 与阶段。
- React 19 和 Vue 3 均提供 `<PierPluginHost>`、`usePierPluginHost()`、`<PierPluginSlot>`、`<PierToolsMenu>` 和 `<PierSidePane>`。用 `name="settings.plugin"` 与 `pluginId` 限定配置槽，按 `PierWebSlotContexts` 传上下文。表单槽的 `setPluginData(pluginId, value)` 由组件绑定插件 ID。面板同步挂载对应 Tab 和同插件的 `workbench.sidePane`，卸载时清理命令和 DOM。自定义布局还可用 `<PierPluginWorkspaceView>` 和 `<PierPluginSidePaneTab>` 传入注册项 `entry` 和挂载上下文 `context`。[查看双端示例](integration.md#在现有工作台加载浏览器插件rfc-7-phase-1)。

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

插槽还包括 `session.header.actions`、`thread.top`、`new-session.fields`、`workbench.sidePane` 和 `overlay`。保留挂载节点，使用 `update(context)` 增量更新。此外，浏览器宿主在 `v0.11` 提供完整的跨设备工作台与导航扩展原语：

- **右侧工作台标签与动态显隐（`registerSidePaneTab` + `watchVisibility`）**：通过 `registerSidePaneTab` / `openSidePaneTab` 注册右侧常驻工具栏标签（如 `terminal`、`preview`、`files`、`git`、`screen`）。当同时存在 2 个及以上可见侧栏标签时，对话顶栏会自动收拢为一个紧凑的「**工具 ⌄**」下拉菜单（带已打开数量徽标）。标签可同时声明同步 `isVisible(ctx)` 与异步响应式 `watchVisibility(ctx, notify)`（并可调用 `host.invalidateSidePaneTabs()`），例如 `@ai-pier/plugin-git` 异步探测当前会话 `cwd` 是否为 Git 仓库并在非 Git 目录下自动隐藏入口。
- **顶层工作区主/次视图分层（`registerWorkspaceView({ placement })`）**：通过 `registerWorkspaceView` / `openWorkspaceView` 注册全屏工作区视图。`placement: 'primary'`（默认，左栏主导航最多展示 3 项，如 `cron` 定时任务）直接显示在左栏主视图区；`placement: 'secondary'`（如 `usage` Token 用量看板，以及超出主区上限的视图）自动收纳至左栏底部「**更多**」菜单并注册进 `⌘K` / `Ctrl+K` 命令面板，保持左栏极简清爽。
- **安全草稿上下文回传（`appendComposerContext`）与全局命令（`registerCommand`）**：右侧工作台上下文与浏览器宿主均提供 `appendComposerContext({ text, markdown, images, focus, sessionId })`，供终端输出、浏览器选元素/截图、文件行范围引用、Git Diff 行级批注、远程桌面截图安全追加草稿并聚焦输入框（严格仅填草稿、绝不静默自动发送）；通过 `registerCommand(...)` / `getRegisteredCommands()` 注册的命令与快捷键由 `CommandBar` 命令面板（`⌘K` / `Mod+Shift+P`）统一消费，0 插件态零渲染开销。
- **侧栏复用与协作钩子**：在 `sidebar.top` 内渲染分组会话列表时，优先调用 `context.mountSessionRow(li, { session, pills, indent })` 复用宿主完整的 `AgentLogo`、紧凑时间、运行/协作/设备徽章与深浅色主题样式。表单调用 `context.setPluginData(value)` 只写当前插件键，传入 `undefined` 清除。通过 `request`、`getState`、`subscribe`、`selectSession`、`openNewSession`、`refreshCatalog` 协作，数据变更后调用 `invalidate()` 更新视图。`registerBubbleTransformer` 转换消息与标签，`registerMentionRanker` 按会话 ID 提供分数和标签，`registerSidebarPartitioner` 返回分组内的 `hiddenSessionIds`。

```ts
import { createPierHub } from '@ai-pier/hub';
import { createMattersPlugin, MattersClient } from '@ai-pier/plugin-matters';

const hub = createPierHub({ stateDir, plugins: [createMattersPlugin()] });
const workspace = await new MattersClient(client).mattersWorkspace();
```

嵌入式 Hub 只使用显式传入的插件。源码运行前执行 `pnpm build`。插件只依赖公开包与通用库。执行 `pnpm pack:distribution` 生成独立压缩包，包含 Node ESM、声明、浏览器资源、Skill、README 和许可证。发布前用空目录验证无插件、安装、重启后直接访问、两种工具权限、访客隔离、卸载、旧数据迁移，以及桌面端与移动端浅/深色真实截图目视检查。
