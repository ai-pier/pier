# PierPlugin v1 全栈插件标准与开发指南

[English](./plugins.en.md) · [零入侵原理](./zero-intrusion.md) · [工作台与 `@session`](./workspace.md) · [事项最佳实践](./matters.md) · [事项参考实现](../plugins/matters/src/index.ts)

## 一眼看懂：零入侵插件底座 ↔ Pier World 模拟经营工作台

Pier 核心底座默认加载 **0 个能力插件**（核心与所有插件由静态门禁硬隔离）。同一份底层事项与会话数据，既可以留在紧凑高效的**原生事项侧栏**，也可以随时按需开启官方可选插件 **Pier World（`@ai-pier/plugin-world`）**，在「赛博工坊 / 阳光田园 / 海上方舟」三套主题下可视化巡检多路事项，并直接通过**原地对话审批浮层**拍板推进。

![原生事项工作台与 Pier World 模拟经营工作台对比](./images/plugins-matters-vs-world.png)

- **Pier World 官方可选插件（内置离线包、默认未安装，按需一行秒装 `pier plugin add world`）**：无需背 CLI 命令，直接对主控说一句 **「帮我打开 Pier World」** 即可自动安装并启用（也可按需运行 `pier plugin add world && pier connect --restart`）；不想用时随时停用或卸载，核心底座与原生会话零残留。
- **使用本指南**：上半部分面向使用者快速了解官方插件矩阵；下半部分（`实现一个包` 至末尾）完整保留 **5 文件 Starter 模板、全部生命周期 API / 事件 / OCC 乐观锁 / 按日统计与 `--pier-hud-*` 样式令牌契约**，供开发者与 Agent 直接按契约编写插件。

## 官方插件矩阵（10 大内置别名插件 + 可选 Pier World）

全部官方插件均遵循 `PierPlugin v1` 标准，零核心耦合、按需独立安装（`npx -y @ai-pier/setup` 默认预装 `matters`、`terminal`、`preview`，传 `--minimal` 保持 0 插件）。一行装齐 10 大别名插件：

```sh
pier plugin add matters terminal preview files git screen cron usage notify sync
pier connect --restart
pier skill install --target all
```

| 短名别名           | npm 包名                   | 定位与核心能力                                                                                                                                                                                                                      | CLI 命令        | MCP 工具与 Skill                                                                                                                   | 跨设备与工作台位置                                                                                                        |
| ------------------ | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `matters`          | `@ai-pier/plugin-matters`  | 递归多级事项、祖先继承共享记忆、托管验收、零手工自举（`pier matter start` / `matter_bootstrap`）、主控 Tab 与待拍板决策卡                                                                                                           | `pier matter`   | 37 个事项 MCP 工具（14 读 + 23 读写）；合并入 `ai-pier` Skill                                                                      | 全工作区跨设备会话编排；侧栏事项树 + 顶部待拍板行动卡                                                                     |
| `terminal`         | `@ai-pier/plugin-terminal` | 基于 `xterm.js` 与零原生 C++ 编译 PTY 桥接的交互式终端，支持将终端输出一键回传输入框草稿                                                                                                                                            | `pier terminal` | 合并入 `ai-pier` Skill                                                                                                             | 支持本地与跨设备（`node()` + 出站 `openDeviceStream`）；右侧工作台「工具」                                                |
| `preview`          | `@ai-pier/plugin-preview`  | 本地与跨设备 Dev Server 无头 Chromium 浏览器预览（回环防 SSRF + 无 Chromium 沙箱降级）+ 选元素 / 截图一键回传输入框草稿                                                                                                             | `pier preview`  | 5 个 `preview_*` MCP 工具；合并入 `ai-pier` Skill                                                                                  | 支持本地与跨设备（`node()` 代理 + 帧流隧道）；右侧工作台「工具」                                                          |
| `files`            | `@ai-pier/plugin-files`    | 工作区文件树浏览、全文搜索与安全文本编辑（`realpath` 沙箱防穿越 + `expectedMtimeMs` 乐观锁 + 一键引用行范围进草稿）                                                                                                                 | `pier files`    | 3 个只读 MCP（`files_tree`/`files_read`/`files_search`）；独立 `ai-pier-files` Skill                                               | 支持本地与跨设备（同构 `node()` RPC）；右侧工作台「工具」                                                                 |
| `git`              | `@ai-pier/plugin-git`      | Git 状态查看、统一 Diff 评审、行级批注回传输入框草稿与本地提交（`execFile` 零 Shell 注入，永不自动 push）                                                                                                                           | `pier git`      | 3 个只读 MCP（`git_status`/`git_diff`/`git_log`）；独立 `pier-git` Skill                                                           | 支持本地与跨设备（同构 `node()` RPC）；右侧工作台「工具」（非 Git 目录通过 `watchVisibility` 自动隐藏）                   |
| `screen`           | `@ai-pier/plugin-screen`   | 跨设备只读 / 交互式远程桌面观测（VNC over 出站 WSS，兼容 RFB 3.3/3.7/3.8，loopback-only 防 SSRF，服务端只读过滤，截图进草稿）                                                                                                       | `pier screen`   | 独立 `pier-screen` Skill                                                                                                           | 支持本地与跨设备（`node()` + 出站 `openDeviceStream`）；右侧工作台「工具」                                                |
| `cron`             | `@ai-pier/plugin-cron`     | 零依赖 5 字段 Cron（支持 IANA 时区/DST）与一次性定时任务，SQLite 持久化、防重入锁、支持唤醒已有或安全新建会话                                                                                                                       | `pier cron`     | 6 个 `cron_*` MCP 工具（2 读 + 4 写）；独立 `pier-cron` Skill                                                                      | 支持唤醒/派发任意在线设备会话；左栏主导航视图（`placement: 'primary'`）                                                   |
| `usage`            | `@ai-pier/plugin-usage`    | 覆盖 Claude Code / Codex / Agy 的统一用量 + 额度 HUD + 每周性能与缓存观测大看板（按周缓存命中率、单次输入膨胀、跨通道同模型对照，零密钥/正文读取，SQLite + PostgreSQL 时区对齐）                                                    | `pier usage`    | 5 个只读 MCP（`usage_summary`/`usage_timeseries`/`usage_session`/`quota_read` + 按需延迟发现 `usage_observability`）；合并入 Skill | 支持本地与跨设备增量联邦（`node()` RPC）；左栏「更多」与 `⌘K`（`placement: 'secondary'`）+ React `/ui` 与 Vue `/vue` 看板 |
| `notify`           | `@ai-pier/plugin-notify`   | 防打扰主动触达与移动闭环（审批/提问/事项拍板/主控与独立会话终态回复 4 类推送、全 Pier 聚焦静默、PWA Web Push + IM 长连接交互卡片）                                                                                                  | `pier notify`   | 1 个只读 MCP（`notify_status`）；合并入 `ai-pier` Skill                                                                            | 仅在 Hub 激活消费事件与通道推送；设置页 `settings.plugin` + 全工作区聚焦心跳                                              |
| `sync`             | `@ai-pier/plugin-sync`     | 跨设备记忆/技能/规则/MCP 双向同步（Hub 中心库 + 可选私有 Git 单向备份、三方合并、零污染局部投影、零明文密钥校验与一键回滚）                                                                                                         | `pier sync`     | 2 个只读 MCP（`sync_status`/`sync_plan_get`，写操作走 Web/CLI）；合并入 Skill                                                      | 支持本地与跨设备（同构 `node()` RPC）；设置页 `settings.plugin`                                                           |
| `world`（可选）    | `@ai-pier/plugin-world`    | 模拟经营可视化工作台（赛博工坊 / 阳光田园 / 海上方舟三皮肤 + 原地对话审批浮层 + 通用能力地标联动与无插件双玩法降级 + 未知扩展识别；内置离线包、默认未安装，按需一行秒装 `pier plugin add world` 或对主控说「帮我打开 Pier World」） | `pier world`    | `world_status` 只读 MCP；独立 `pier-world` Skill                                                                                   | 消费 Core 通用只读能力投影（零插件硬编码）；左栏主导航视图（启用后可见，卸载零残留）                                      |
| `briefing`（可选） | `@ai-pier/plugin-briefing` | 总览收件箱（主控回复防抖分诊队列、优先级过滤规则、AI 统筹排序、内联回复与原会话双向状态同步；内置离线包、默认不开启，按需 `pier plugin add briefing` 安装并在设置开启）                                                             | `pier briefing` | `briefing_*` MCP 工具；独立 `pier-briefing` Skill                                                                                  | 仅在 Hub 激活（`scope: 'hub-only'`）；设置页手动启用后展示左栏「总览」视图                                                |

`matters` 插件提供领航模式、分工预设和角色提示词。领航模式和自动代码副本隔离分别开关，默认均关闭。开启自动隔离后，本机可写托管任务默认使用 Git Worktree。

## 安装与迁移

管理员可在「插件」中订阅目录、安装、配置、开启、停用或卸载插件。Web 安装仅接受 CLI 随附的官方插件 ID 和已启用订阅源中列出的 ID。任意包名或本地路径请通过 CLI 登记。

插件通过 `host.registerSlot('settings.plugin', mount)` 提供「配置」入口。宿主只挂载当前选中的插件，传入 `{ isEn }`，插件自行管理设置的读写。

最省心方式：直接让 Agent 帮你安装并重载，或在终端一键运行：

```sh
# 一行装齐全部 10 个官方插件（也可按需只挑其中几个短名）
pier plugin add matters terminal preview files git screen cron usage notify sync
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

带 `server`、`web` 或 `node` 的插件变更后，若 `restartRequired: true`，请重启服务并刷新工作台、重新连接 MCP。前台进程需重新启动 `pier serve`。纯 CLI / Skill 插件立即生效（`restartRequired: false`）。用 `pier skill status` / `pier skill install` 检查或同步本地 Skill。升级时沿用原状态目录，插件会原地升级 `matters.sqlite`。卸载命令 `pier plugin remove matters` 移除登记并回收不再引用的 `<stateDir>/plugin-packages/install-*` 目录，保留业务数据和外部源码。

`pier plugin add matters --upgrade` 和 `pier plugin add @ai-pier/plugin-matters --upgrade` 都会安装仓库的最新版，并将 `plugins.json` 中的 `source` 保存为不带版本的包名。若要固定版本，请显式指定，例如 `pier plugin add matters@0.13.2 --upgrade`。

`pier plugin add <targets...>` 接受 npm 包名（可带版本）、本地压缩包、带 package.json 的目录或 ESM 文件。对单个目标可传 `--options '{"coalesceMs":250}'`。用 `--registry <url>` 指定私有或自定义 npm 仓库，`--upgrade` 重新安装；已保存的 `registry` 会持久化到 `plugins.json`，后续执行 `--upgrade` 时若未显式传 `--registry` 会自动沿用。`npm install` 失败时会输出脱敏后的关键诊断摘要（区分 401/403 私有源鉴权失败、404 包不存在与网络超时，绝不泄露 Token 或密码）。npm 包和压缩包安装在 `<stateDir>/plugin-packages/`，安装脚本禁用。目录和文件直接登记绝对入口路径。移除可传 ID 或路径。清单默认是 `<stateDir>/plugins.json`，可用绝对路径 `PIER_PLUGINS_CONFIG` 覆盖。最小清单如下。

```json
[{ "module": "/opt/pier/example.mjs", "options": {} }]
```

模块失效时修复路径，或使用 `pier plugin list` 定位后移除。单层 CLI 扩展仍使用 `pier extension` 和 `cli-extensions.json`。适配原生会话与模型通道分别使用 [RuntimeExtension](./runtime-extensions.md) 和 [ProviderExtension](./extensions.md)。

### 停用和重新开启

```sh
pier plugin disable matters
pier plugin list
pier plugin enable matters
```

`pier plugin list` 显示每个条目的 `enabled`。在 `plugins.json` 中省略该字段或写 `true` 表示启用。运行 `pier plugin disable <id>` 会写入 `false`，保留条目、`options`、`source`、`registry`、已下载的包和 `plugin-data/<id>`。停用后新进程跳过插件导入，CLI 子命令立即消失。用 `pier plugin enable <id> [--replace-conflicts]` 恢复。手写停用条目时请同时填写 `id`，以便无需导入就能识别插件。

只有启用的插件参与互斥判断。若任一插件通过 `conflicts` 声明与另一插件互斥，或两者声明了同一项 `exclusiveCapabilities`，切换前需要确认。使用 `--replace-conflicts` 会停用冲突插件并保留其数据。通过 `PIER_PLUGINS` 注入的模块只读，需先调整外部配置。

### 订阅插件目录

```sh
pier plugin source add github:acme/pier-plugins --name Acme --kind community
pier plugin source add https://plugins.example.org/catalog.json --kind internal
pier plugin source list
pier plugin source refresh
pier plugin source remove github:acme/pier-plugins
```

`pier plugin source add <url-or-github-shorthand> [--name <label>] [--kind community|internal|official]` 接受 HTTPS 地址。测试镜像可用 `http://127.0.0.1` 或 `http://localhost`。禁止云元数据地址、重定向和带登录凭据的 URL。来源类型默认 `community`，是管理员设置的标签，不代表身份认证。移除时可传源 ID、URL 或 GitHub 简写，已安装的插件仍可管理。

`github:<owner>/<repo>[@<ref>][/<path>]` 默认读取 `main` 分支根目录的 `catalog.json`。例如 `github:acme/pier-plugins@stable/registry/catalog.json` 会读取 `https://raw.githubusercontent.com/acme/pier-plugins/stable/registry/catalog.json`。贡献者将插件条目合入对应文件后，订阅者在下次刷新即可看到新插件。

订阅保存在 `<stateDir>/plugin-sources.json`（权限 `0600`），缓存保存在 `<stateDir>/plugin-catalog-cache.json`。读取目录时会刷新超过 15 分钟的缓存。也可以点击「刷新目录」或执行 `pier plugin source refresh` 强制刷新。每个源限时 10 秒，响应体最多 512 KiB。拉取失败时展示上次成功的目录和 `lastError`，刷新成功前暂停从该源安装。

#### catalog.json v1

```json
{
  "catalogVersion": 1,
  "name": "Acme",
  "updatedAt": "2026-12-01T12:00:00Z",
  "plugins": [
    {
      "id": "release-notes",
      "name": "Release Notes",
      "description": "Read release notes from the CLI.",
      "descriptionZh": "从命令行查阅发版记录。",
      "version": "1.2.0",
      "package": "@acme/pier-release-notes@1.2.0",
      "registry": "https://npm.example.org/",
      "homepage": "https://github.com/acme/pier-plugins",
      "author": "Acme",
      "tags": ["cli"],
      "conflicts": ["legacy-notes"],
      "exclusiveCapabilities": ["release-notes"]
    }
  ]
}
```

顶层必须有 `catalogVersion: 1`、`name` 和 `plugins` 数组。`updatedAt` 可选，采用带时区的 ISO 8601 时间。每项必填 `id`、`name`、`package`，其余字段可选。两层均拒绝未知字段。目录内 ID 唯一，匹配 `^[a-z0-9][a-z0-9._-]{0,63}$`，必须等于模块导出的 ID。`package` 使用 npm 包名，可带作用域、版本或标签，禁止本地路径和压缩包。建议在 `package` 中固定版本，`version` 仅用于展示。`registry` 与 `homepage` 使用 HTTP(S) URL。互斥声明与插件导出的声明合并。

**刷新只读取元数据。** 确认安装前请核对来源、包名和 npm 仓库。未指定 `registry` 时沿用宿主的 npm 配置。安装禁用生命周期脚本，但会导入插件校验导出，代码可使用宿主进程的权限。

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
- 使用 `host.onSessionCreated` 监听本机与配对设备的创建事件。`info.sourceSessionId` 存在时指向源会话，`info.sessionId` 指向新会话。`info.lineageKind` 可为 `fork`、`switch-runtime` 或 `create`。通过 `pier fork <session> --agent <id>` 或 HTTP 工具 `session_fork` 的 `agent` 指定不同目标即可切换运行时。即使没有 `pluginData`，也应按源 ID 查找绑定，并确保重放幂等。例如 Matters 只继承一次事项归属和未结托管，原主控作为成员保留。
- 判断后台任务是否结束时，同时检查 `activity.waiting` 和 `activity.state`。例如子会话处于 `idle` 且仍有待办时，Matters 会推迟验收。即使状态事件重复到达，同一份输出也只计一轮。
- 使用 `onEvent`、`onHumanSend` 观察活动与人工接管。通过 `listSessions`、`readSession`、`readSessionConfiguration`、`sendSystemMessage` 访问原生能力。变更后调用 `notifyWorkspaceChange()`。日志只记录来源、操作标识和结果。
- 可选只读钩子 `host.onPluginEvent?.(listener)` 实时接收已落盘的 `plugin.<pluginId>.<type>` 事件（含自身）。`onEvent` 仍排除插件事件。发布者应只传标识、枚举和计数等元数据，禁止携带正文、路径、工具输入输出或密钥。
- `host.onAgentToolCall?.(listener)` 观察 `/api/agent-tools` 和 `/api/agent/tools/:toolName` 的已注册工具调用。每次完成时提供工具名、声明权限、耗时、结果、可选错误码和 ISO 时间戳。仅插件工具有 `pluginId`，可信调用会话可提供 `sessionId`。两个钩子均返回退订函数，初始化失败或关闭时自动清理，监听异常只记警告。
- **Core 通用只读能力投影原语（`PierPluginCapabilityHost`，零具体插件耦合）**：
  - 官方与第三方插件可在 `server(host)` 中通过通用提供方契约注册只读概览贡献者：`host.registerScheduleOverviewProvider`（定时任务）、`host.registerChannelOverviewProvider`（外部消息通道）、`host.registerUsageOverviewProvider`（今日/7 日/按 Agent 用量）以及 `host.registerExtensionSummaryProvider`（开放式扩展摘要卡，宿主权威盖章 `pluginId`）；会话拓扑提供方返回的 `SessionTopologyInfo` 同步新增 4 项通用只读字段：`parentSessionId`、`delegationStatus`（`active` / `reviewing` / `waiting_approval` / `needs_human` / `completed` / `paused`）、`goalSummary`（≤ 120 字符）与 `groupSummary`（≤ 160 字符）。
  - 消费侧插件可通过 `host.readCapabilityOverview` / `readCapabilityAvailability` / `readScheduleOverview` / `readChannelOverview` / `readUsageOverview` / `readExtensionSummaries` / `readSessionTopologyOverview`（或前端调用 `GET /api/capabilities/{overview,schedules,channels,usage,summaries}`）零硬编码读取所有已启用提供方的脱敏聚合视图，天然遵守主体可见会话 ACL 与分享访客 `403` 隔离。
- 跨设备与实时流底座：
  - `scope?: 'any' | 'hub-only'`（省略默认为 `'any'`）：声明插件的拓扑作用域。标注 `scope: 'hub-only'` 的插件在 Hub 侧 `server(host)` 照常加载；在采集节点侧 `NodePluginRuntime` 加载阶段由宿主直接硬跳过、绝不执行其 `node()` 入口，并在日志（`pier.node_plugin.hub_only_skipped`）与 `GET /api/plugins/diagnostics` 的 `skipped` 字段记为 `hub_only_skipped`，避免插件依赖易遗漏的手写角色判断。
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

| 接口                                                | 行为                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/plugins`                                  | `PierClient.plugins()` 返回摘要数组，包含路由标志、工具数、CLI、Web、Node、WebSocket 和 Skill 标志，以及可选资源 URL。                                                                                                                                                                                                                                              |
| `GET /api/plugins/diagnostics`                      | 仅管理员可用：返回 `{ loaded: string[], failures: PluginLoadFailure[], skipped: NodePluginSkippedEntry[] }`，列出已成功加载的插件 ID、`resolve`/`load`/`node`/`server` 各阶段被隔离跳过的故障详情与修复建议，以及因 `scope: 'hub-only'` 在 Node 运行时被宿主跳过的 `hub_only_skipped` 记录（故障项在 `pier status` 与 `pier doctor` 中自动汇总为 `pluginIssues`）。 |
| `GET /api/agent/tools?access=read`                  | `pluginAgentTools(access)` 仅列出插件工具。只读过滤写工具，`read-write` 返回全部。                                                                                                                                                                                                                                                                                  |
| `POST /api/agent/tools/:toolName?access=read-write` | 请求体为参数对象。核心工具优先，参数错误返回 400，越权返回 403。原有 `POST /api/agent-tools` 继续支持核心工具。                                                                                                                                                                                                                                                     |

仅工作区管理员可使用 `GET /api/plugin-management` 获取 `{ plugins, sources, restartRequired, issues? }`。条目区分已登记（`installed`）、期望启用（`enabled`）、当前运行（`active`）和可管理（`managed`）。`originKind` 为 `official`、`community`、`internal` 或 `local`，目录插件的 `catalogSource` 记录来源和包信息。以下写操作均相对于 `/api/plugin-management`，返回更新后的清单。嵌入式 Hub 由宿主直接注册插件。

- `POST /sources` 接受 `{ url, name?, kind? }` 并拉取目录。`POST /sources/refresh` 刷新全部已启用源。`DELETE /sources/:sourceId` 取消订阅。
- `POST /:id/install` 可传 `{ sourceId?, replaceConflicts? }`。内置 ID 保留给 CLI 随附插件。多个源提供同一 ID 时必须指定 `sourceId`。Web 用 `If-Match` 携带确认时的目录条目版本，变更后需要重新确认。
- `POST /:id/enable` 可传 `{ replaceConflicts?: boolean }`。设为 `true` 时同时停用互斥的受管插件。`POST /:id/disable` 和 `POST /:id/remove` 使用空请求体。普通用户和分享凭据返回 403，修改外部注入的模块返回 409。

插件路由和资源默认仅向工作区管理员开放（可通过 `allowUserPrincipals` + `authorizeResource` 接入多租户普通用户），外部单会话分享访客始终无权访问（`403`）。MCP 启动时按访问模式自动发现已启用插件声明的工具并保留 JSON Schema。核心工具只读 7 个、读写 16 个；安装 `matters` 后为只读 10 个、读写 30 个（安装 `preview`/`files`/`git`/`cron`/`usage` 后也会自动汇入对应只读或读写 MCP 工具）。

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
- **AI 原生配置协助协议（`configureWithCoordinator` + `PierAssistBar`，`v0.16.8+`）**：所有配置型插件（`cron` / `notify` / `sync` / `matters`）与 Core 设置页统一采用「**状态摘要 + 一句话让 Agent 帮我配 + 折叠手动精细表单**」交互范式。插件通过可选宿主原语 `host.configureWithCoordinator?.(request)` 将用户自然语言配置意图与当前非敏感状态摘要默认交给**独立新建的配置会话**（开启 Pier MCP、`targetScope: 'hub-local'` 时默认预选 Hub 本机设备），避免盲选或污染既有业务主控上下文；仅当调用方显式传入 `targetSessionId` 时，才定向路由到该指定会话（若该会话无效或离线，则安全回落新建独立会话）。所有涉及密钥、API Key、App Secret 与一次性配对码的凭据均受硬拦截与本地表单边界保护，绝不进入聊天上下文。
- **侧栏复用与协作钩子**：在 `sidebar.top` 内渲染分组会话列表时，优先调用 `context.mountSessionRow(li, { session, pills, indent })` 复用宿主完整的 `AgentLogo`、紧凑时间、运行/协作/设备徽章与深浅色主题样式。表单调用 `context.setPluginData(value)` 只写当前插件键，传入 `undefined` 清除。通过 `request`、`getState`、`subscribe`、`selectSession`、`openNewSession`、`refreshCatalog` 协作，数据变更后调用 `invalidate()` 更新视图。`registerBubbleTransformer` 转换消息与标签，`registerMentionRanker` 按会话 ID 提供分数和标签，`registerSidebarPartitioner` 返回分组内的 `hiddenSessionIds`。
- **会话提及分组** 在 `registerMentionRanker` 返回的会话条目中，可选的 `group` 包含稳定的非空 `id`、可搜索的 `label`、可选的 `order`（默认 0，越小越靠前）和 `badge`。同组会话使用相同的分组信息。组内按 `score` 降序，同分按最近活跃时间排序。未分组的会话排在末尾。没有分组命中时保留原来的平铺列表。

```ts
import { createPierHub } from '@ai-pier/hub';
import { createMattersPlugin, MattersClient } from '@ai-pier/plugin-matters';

const hub = createPierHub({ stateDir, plugins: [createMattersPlugin()] });
const workspace = await new MattersClient(client).mattersWorkspace();
```

## 零后端纯前端 WorkspaceView 插件开发指南（HUD & 通用底座原语）

如果只需要自定义仪表盘、自定义工作区视图、看板或换肤视图，**无需编写一行后端代码**，即可基于 AI Pier Core 通用原语完成完整交互：

### 1. 通用底座契约一览

| 层次                | 能力 / API                                                            | 说明                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 宿主上下文          | `ctx.createSdkClient()`                                               | 直接返回满足 `PierWebSdkClient` 的鉴权客户端，零桥接、零类型断言直传 `usePierSessionHudState` / `usePierLeadRoster` / `usePierQuotaOverview` / `<PierLeadQuickDock>` / `<PierQuotaPanel>` / `<PierSessionOverlay>`                                                                                                                                                     |
| 浮层返回栈          | `ctx.pushOverlayLayer(onDismiss)`                                     | 接入桌面端 LIFO `Escape` 键栈与移动端返回手势，返回清理函数                                                                                                                                                                                                                                                                                                            |
| 实时事件流          | `ctx.onEvent(fn)` / `ctx.onPluginEvent(key, fn)`                      | 复用宿主主 SSE 流，增量接收 `session.activity`、`turn.completed`、`session.read_cursors.updated` 与插件事件                                                                                                                                                                                                                                                            |
| 会话已读游标        | `GET/POST /api/sessions/read-cursors`                                 | 每主体持久单调游标，`client.readSessionReadCursors()` / `client.markSessionsRead()`，经 SSE 广播 `session.read_cursors.updated` 打通侧栏、Web 主工作台与插件全屏视图；结合 `PierWebState.consoleActive` 避免全屏插件或移动端浮层遮挡时后台误标已读                                                                                                                     |
| 按日完成统计        | `GET /api/sessions/activity-daily`                                    | 只读查询 `days`（1..90，默认 14）与 `tzOffsetMinutes`（-840..840，相对 UTC 偏移分钟数，如东八区 `+480`，即 `-new Date().getTimezoneOffset()`），按当前主体可见会话过滤并补齐连续日期零值，Share 访客 403；`client.readSessionDailyActivity()`                                                                                                                          |
| 会话拓扑只读投影    | `GET /api/sessions/topology`                                          | 返回 `{ available, hasProvider, providerCount, reason?, items }`，每条 `SessionTopologyInfo` 支持 `parentSessionId`、`delegationStatus`、`goalSummary`（≤120 字）与 `groupSummary`（≤160 字）等通用只读字段，按当前主体可见会话过滤并防原型污染                                                                                                                        |
| 通用能力只读投影    | `GET /api/capabilities/{overview,schedules,channels,usage,summaries}` | 零硬编码探测已启用的能力提供方与脱敏扩展清单，聚合只读定时任务、外部通道、用量摘要与扩展摘要卡片；严格执行主体 ACL 过滤（`schedules` 自动剥离不可见的 `targetSessionId`）与 Share 访客 `403` 隔离                                                                                                                                                                      |
| 额度概览能力探测    | `GET /api/quota/overview`                                             | 返回 `{ items, available, hasProvider, supportedChannelCount, emptyReason? }`，精确区分 `no_provider` / `no_supported_channel` / `empty`                                                                                                                                                                                                                               |
| 活动工具与工作阶段  | `Session.activity.activeTool` + `classifyWorkPhase()`                 | 仅暴露 ≤64 字符脱敏工具名（零路径/参数/密钥）；`@ai-pier/sdk` 导出纯函数 `classifyWorkPhase(activeTool, focusText)` 返回 `research` / `build` / `verify`                                                                                                                                                                                                               |
| 每主体插件状态 KV   | `GET/PUT /api/plugins/:id/state`                                      | SQLite/PostgreSQL 双对称持久化，按 `(principal_id, plugin_id)` 隔离，仅限已启用插件 ID，纯 JSON 对象且 UTF-8 ≤ 64 KB（超限 413，Share 访客 403）；支持 `?expectedRevision` / `If-Match` 乐观并发控制（版本不匹配返回 `409 plugin_state_conflict` 及最新 `currentRevision`/`currentState`，配合 `readPluginStateConflict` / `isPluginStateConflictError` 自动合并重试） |
| HUD 原语与折叠 Dock | `@ai-pier/react` / `@ai-pier/vue`                                     | `usePierSessionHudState` / `usePierLeadRoster` / `usePierQuotaOverview`（Vue 3 composables 零 React 依赖）、`<PierHudStrip>`、`<PierLeadQuickDock collapsible />`、`<PierQuotaPanel>`、`<PierSessionOverlay>`（默认开启原生提问卡 `enableQuestions: true`，可传 `embedProps={{ enableQuestions: false }}` 关闭）                                                       |

### 2. 可选插件能力感知、优雅降级与清晰告知

某些能力（如会话分组拓扑、额度概览）强依赖是否启用了对应的可选扩展提供方。开发纯前端插件时必须遵循「**探测 → 降级控制 → 清晰告知**」三段范式：

1. **探测能力元信息**：不要靠猜测或硬编码插件 ID 判断能力是否存在，而是直接消费 `SessionHudSnapshot`（`topologyHasProvider` / `topologyAvailable` / `topologyEmptyReason`）与 `QuotaOverviewSnapshot`（`quotaHasProvider` / `quotaAvailable` / `emptyReason`）。
2. **优雅降级控制**：当 `topologyHasProvider === false` 时平滑降级为基础会话列表，隐藏无效的拓扑分组/主控筛选开关；当 `quotaHasProvider === false` 或 `emptyReason === 'no_supported_channel'` 时绝不渲染假的 `0%` 进度条或报错红条。
3. **人话清晰告知**：`<PierLeadQuickDock>` 与 `<PierQuotaPanel>` 默认按 `no_provider` / `no_supported_channel` / `empty` 展示易懂的中英文引导；自定义空态可通过 `renderEmpty={(reason) => ...}`（React）或 `#empty="{ reason }"`（Vue 3）接收结构化 `reason`。
4. **双玩法地标联动与未知扩展识别（Pier World 范例）**：基于 `GET /api/capabilities/{overview,schedules,channels,usage,summaries}`，消费型插件可以实现「无插件纯净基础玩法 ↔ 有插件自动解锁联动地标」的双玩法架构。例如 `@ai-pier/plugin-world` 在零硬编码插件 ID 的前提下，检测到对应提供方启用时自动解锁巡逻钟楼（`schedules`）、信号驿站（`channels`）、产值金库（`usage`）等主题地标；未启用时自动隐藏地标并自然降级为工作区基础模式；同时对宿主上报的未知已启用扩展按 `linked`（已深度联动）、`summary_borrowed`（消费通用摘要卡）与 `coming_soon` 自动分类展示。

### 3. `--pier-hud-*` 换肤 CSS 变量对照表

在插件容器 `[data-pier-hud]` 上覆盖以下 CSS 变量即可完成整套 HUD 原语换肤（浅色与 `[data-pier-theme='dark']` / `[data-theme='dark']` 自动适配）：

| CSS 变量                                         | 默认回退                                           | 用途                             |
| ------------------------------------------------ | -------------------------------------------------- | -------------------------------- |
| `--pier-hud-surface`                             | `var(--pier-surface)`                              | 卡片 / Dock / 面板主背景         |
| `--pier-hud-surface-elevated`                    | `var(--pier-surface-elevated)`                     | 浮层 / 抬升面板背景              |
| `--pier-hud-subtle-fill`                         | `var(--pier-subtle-fill)`                          | 徽章 / 次级提示框背景            |
| `--pier-hud-hover-fill`                          | `var(--pier-hover-fill)`                           | 按钮与条目悬停背景               |
| `--pier-hud-text` / `--pier-hud-muted`           | `var(--pier-text)` / `var(--pier-muted)`           | 主文本与次级辅助文案颜色         |
| `--pier-hud-border` / `--pier-hud-border-strong` | `var(--pier-border)` / `var(--pier-border-strong)` | 常规边框与高亮边框               |
| `--pier-hud-focus`                               | `var(--pier-focus)`                                | 键盘焦点环颜色                   |
| `--pier-hud-waiting` / `-bg`                     | `var(--pier-warning)` / `-bg`                      | 待拍板（`waiting`）状态点与徽章  |
| `--pier-hud-unread` / `-bg`                      | `var(--pier-success)` / `-bg`                      | 好了未读（`unread`）状态点与徽章 |
| `--pier-hud-working` / `-bg`                     | `var(--pier-info)` / `-bg`                         | 干活中（`working`）状态点与徽章  |
| `--pier-hud-cooldown` / `-bg`                    | `var(--pier-danger)` / `-bg`                       | 冷却中（`cooldown`）状态点与徽章 |
| `--pier-hud-radius-sm` / `-md` / `-lg`           | `var(--pier-radius-*)`                             | 圆角层级                         |
| `--pier-hud-shadow` / `-lg`                      | `var(--pier-shadow-md)` / `-lg`                    | 阴影层级                         |

### 4. 纯前端自定义 WorkspaceView 完整可构建 Starter 模板（5 文件）

无需编写任何后端代码，直接运行 CLI 一键脚手架即可生成完整 5 文件项目（也支持无浏览器 Agent 直接拉取文档站的机器可读入口 `/llms.txt` 与 `/docs/plugins.md`）：

```sh
pier plugin init ./my-studio-board --template workspace-view
```

生成目录包含以下 5 个核心文件（另附 `.gitignore`），可直接 `npm install && npm run build` 并在本地安装运行：

- `package.json`：标准 ESM 入口 `"exports": "./index.js"`、完整依赖与开启 `--minify --define:process.env.NODE_ENV='"production"'` 的 `esbuild` 生产打包脚本（避免未压缩开发态 React 导致产物膨胀至 ~11 MB）
- `tsconfig.json`：独立 JSX 与 NodeNext 类型检查配置
- `index.js`：真实 `PierPlugin v1` 清单入口，使用 `fileURLToPath(new URL(..., import.meta.url))` 导出绝对路径 `entryFile` / `cssFile`
- `src/style.css`：首行 `@import '@ai-pier/react/primitives.css';` 保证独立插件样式完整自包含，并为 `<PierLeadQuickDock>` 容器设置 `flex-shrink: 0` 防止 390px 窄屏纵向挤压裁切
- `src/web.tsx`：完整交互示例（点击卡片/Dock 统一自动标已读 + `<PierSessionOverlay>` 默认原生提问卡 + `expectedRevision` 409 冲突合并重试 + `readSessionDailyActivity` 按日完成统计）

```json
// package.json
{
  "name": "pier-plugin-studio-board",
  "version": "0.1.0",
  "type": "module",
  "exports": "./index.js",
  "dependencies": {
    "@ai-pier/core": "latest",
    "@ai-pier/react": "latest",
    "@ai-pier/sdk": "latest",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "devDependencies": {
    "@types/react": "^19.0.0",
    "@types/react-dom": "^19.0.0",
    "esbuild": "^0.27.0",
    "typescript": "^5.8.0"
  },
  "scripts": {
    "typecheck": "tsc --noEmit",
    "build": "esbuild src/web.tsx --bundle --format=esm --platform=browser --jsx=automatic --minify --define:process.env.NODE_ENV='\"production\"' --outfile=dist/web.js && esbuild src/style.css --bundle --minify --outfile=dist/style.css"
  }
}
```

```json
// tsconfig.json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "jsx": "react-jsx",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["src/**/*.ts", "src/**/*.tsx"]
}
```

```js
// index.js — 真实 PierPlugin v1 ESM 入口（web.entryFile / cssFile 必须为绝对路径）
import { fileURLToPath } from 'node:url';

export default {
  protocolVersion: 1,
  id: 'studio-board',
  name: 'Studio Board',
  version: '0.1.0',
  web: {
    entryFile: fileURLToPath(new URL('./dist/web.js', import.meta.url)),
    cssFile: fileURLToPath(new URL('./dist/style.css', import.meta.url)),
  },
};
```

```css
/* src/style.css — 首行引入通用原语样式，确保独立插件样式自包含 */
@import '@ai-pier/react/primitives.css';

.studio-board-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  min-width: 0;
  box-sizing: border-box;
  overflow-x: hidden;
  --pier-hud-radius-md: 14px;
}

/* 390px 窄屏 flex 布局下务必给 Dock 容器加 flex-shrink: 0，防止被纵向挤压裁切 */
.studio-board-dock {
  flex-shrink: 0;
  min-width: 0;
}

.studio-board-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(240px, 100%), 1fr));
  gap: 10px;
}
```

```tsx
// src/web.tsx — 纯前端自定义风格 WorkspaceView 插件完整 Starter
import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PierWebPluginHost, PierWorkspaceViewContext } from '@ai-pier/core/plugin';
import {
  classifyWorkPhase,
  isPluginStateConflictError,
  readPluginStateConflict,
  type SessionDailyActivityResponse,
} from '@ai-pier/sdk';
import {
  PierLeadQuickDock,
  PierQuotaPanel,
  PierSessionOverlay,
  usePierLeadRoster,
  usePierQuotaOverview,
} from '@ai-pier/react';

type BoardPrefs = {
  dockCollapsed?: boolean;
};

const PLUGIN_ID = 'studio-board';

function StudioBoardApp({ ctx }: { ctx: PierWorkspaceViewContext }) {
  const [client] = useState(() => ctx.createSdkClient!());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const revisionRef = useRef<number>(0);
  const [daily, setDaily] = useState<SessionDailyActivityResponse | null>(null);
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');

  // 1) visibilitychange 零空转守卫：标签页隐藏时停止自定义动画/副定时器
  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // 2) 零后端持久化：读取当前状态与版本号 revision（用于乐观并发写保护）
  useEffect(() => {
    let alive = true;
    void client
      .readPluginState<BoardPrefs>(PLUGIN_ID)
      .then((res) => {
        if (!alive) return;
        revisionRef.current = res.revision ?? 0;
        if (res.state?.dockCollapsed !== undefined) {
          setCollapsed(Boolean(res.state.dockCollapsed));
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [client]);

  // 3) 乐观并发写（OCC）：携带 expectedRevision，遇 409 冲突时自动合并最新状态并重试一次
  const savePrefs = useCallback(
    async (patch: Partial<BoardPrefs>) => {
      const next: BoardPrefs = { dockCollapsed: collapsed, ...patch };
      try {
        const saved = await client.writePluginState<BoardPrefs>(PLUGIN_ID, next, {
          expectedRevision: revisionRef.current,
        });
        revisionRef.current = saved.revision ?? revisionRef.current + 1;
      } catch (error) {
        if (!isPluginStateConflictError(error)) return;
        const conflict = readPluginStateConflict<BoardPrefs>(error);
        if (!conflict) return;
        const merged: BoardPrefs = { ...(conflict.currentState ?? {}), ...patch };
        const retried = await client.writePluginState<BoardPrefs>(PLUGIN_ID, merged, {
          expectedRevision: conflict.currentRevision,
        });
        revisionRef.current = retried.revision ?? conflict.currentRevision + 1;
      }
    },
    [client, collapsed],
  );

  const handleCollapsedChange = (next: boolean) => {
    setCollapsed(next);
    void savePrefs({ dockCollapsed: next });
  };

  // 4) 按日完成统计：使用 -new Date().getTimezoneOffset() 传入相对 UTC 偏移分钟数（如东八区 +480）
  useEffect(() => {
    if (!visible) return;
    const ac = new AbortController();
    void client
      .readSessionDailyActivity({
        days: 14,
        tzOffsetMinutes: -new Date().getTimezoneOffset(),
        signal: ac.signal,
      })
      .then((res) => setDaily(res))
      .catch(() => {});
    return () => ac.abort();
  }, [client, visible]);

  // 5) 零桥接直传 ctx.createSdkClient()，自动消费已读游标、拓扑与能力状态
  const quota = usePierQuotaOverview({ client, locale: ctx.locale, enabled: visible });
  const roster = usePierLeadRoster({
    client,
    onEvent: ctx.onEvent,
    quota: quota.controller,
    enabled: visible,
  });

  // 6) 统一会话打开入口：无论点击自绘卡片还是 Dock，均同步标已读（消除跨端红点）并打开浮层
  const openSession = useCallback(
    (id: string) => {
      setActiveId(id);
      void roster.markRead(id);
    },
    [roster],
  );

  return (
    <div data-pier-hud="" data-pier-theme={ctx.theme} className="studio-board-root">
      {/* 7) 移动端一键折叠 Dock + 拓扑能力感知降级（外层 .studio-board-dock 设 flex-shrink: 0 防 390px 窄屏裁切） */}
      <div className="studio-board-dock">
        <PierLeadQuickDock
          entries={roster.entries}
          counts={roster.counts}
          topologyHasProvider={roster.topologyHasProvider}
          topologyEmptyReason={roster.topologyEmptyReason}
          selectedSessionId={activeId ?? undefined}
          collapsible
          collapsed={collapsed}
          onCollapsedChange={handleCollapsedChange}
          onSelectSession={openSession}
          onMarkRead={(id) => roster.markRead(id)}
          onMarkAllRead={(ids) => roster.markAllRead(ids)}
          locale={ctx.locale}
          theme={ctx.theme}
        />
      </div>

      {/* 8) 近 14 天完成统计摘要 */}
      {daily ? (
        <div className="pier-hud-capability-hint">
          近 {daily.days} 天累计完成 {daily.totalCompletedTurns} 轮（活跃 {daily.activeDays} 天）
        </div>
      ) : null}

      {/* 9) 业务卡片区：利用 activeTool + classifyWorkPhase 渲染零 Token 阶段标签 */}
      <div className="studio-board-cards">
        {roster.entries.map((entry) => {
          const phase = classifyWorkPhase(
            entry.session.activity.activeTool,
            entry.session.activity.focus?.text,
          );
          return (
            <button
              key={entry.id}
              type="button"
              onClick={() => openSession(entry.id)}
              style={{ textAlign: 'left', padding: 12, borderRadius: 10 }}
            >
              <strong>{entry.session.customTitle || entry.session.title}</strong>
              <div>
                {entry.status} · {phase}
                {entry.topology?.groupTitle ? ` · ${entry.topology.groupTitle}` : ''}
              </div>
            </button>
          );
        })}
      </div>

      {/* 10) 额度面板：无额度提供方或无支持通道时平滑降级为空态引导，绝不显示假 0% */}
      <PierQuotaPanel
        snapshot={quota}
        sessions={roster.entries}
        onSelectSession={openSession}
        onRefresh={() => quota.refresh()}
        locale={ctx.locale}
        theme={ctx.theme}
        renderEmpty={(reason) => (
          <div className="pier-hud-capability-hint">
            {reason === 'no_provider'
              ? '基础模式：启用额度扩展后可展示各通道剩余额度与重置倒计时。'
              : '当前暂无可展示的额度快照。'}
          </div>
        )}
      />

      {/* 11) 最佳实践：将 <PierSessionOverlay> 挂在稳定顶层；原生提问卡已默认开启（enableQuestions: true） */}
      <PierSessionOverlay
        open={activeId !== null}
        sessionId={activeId ?? ''}
        client={client}
        pushOverlayLayer={ctx.pushOverlayLayer}
        theme={ctx.theme}
        locale={ctx.locale}
        onClose={() => setActiveId(null)}
      />
    </div>
  );
}

export function register(host: PierWebPluginHost) {
  return host.registerWorkspaceView({
    id: PLUGIN_ID,
    title: { zh: '工作台看板', en: 'Studio Board' },
    placement: 'primary',
    mount(container, ctx) {
      const root = createRoot(container);
      root.render(<StudioBoardApp ctx={ctx} />);
      return {
        update(nextCtx) {
          root.render(<StudioBoardApp ctx={nextCtx} />);
        },
        dispose() {
          root.unmount();
        },
      };
    },
  });
}
```

本地构建、安装与重载命令：

```bash
npm install && npm run build
pier plugin add ./
pier restart --yes   # 或 pier connect --restart
```

- **重启生效**：`pier plugin add ./` 仅登记本地插件，带 `web`/`server` 资源的插件必须重启守护进程（`pier restart --yes` 或 `pier connect --restart`）并刷新工作台后才会加载。
- **左栏槽位规则**：左栏 `primary` 主视图区最多展示 **3** 个槽位；当主槽占满时，新注册的视图会自动收纳至左下角「**更多 / More**」菜单，也可随时通过 `⌘K` / `Ctrl+K` 命令面板直达。
- **窄屏布局提示**：在 `display: flex; flex-direction: column` 根容器下，务必为 `<PierLeadQuickDock>` 外层包裹容器设置 `flex-shrink: 0`，避免在 390px 移动端窄屏下发生纵向裁切。

> **关键防坑提示**：务必将 `<PierSessionOverlay />` 挂载在视图根组件（如上例 `StudioBoardApp` 顶层），**不要**挂在会随 `roster.entries` 快照排序重排或筛选切换而被卸载的子卡片组件内部；否则会话状态变化触发卡片重排时，浮层会意外销毁并丢失草稿输入与返回栈状态。

嵌入式 Hub 只使用显式传入的插件。源码运行前执行 `pnpm build`。插件只依赖公开包与通用库。执行 `pnpm pack:distribution` 生成独立压缩包，包含 Node ESM、声明、浏览器资源、Skill、README 和许可证。发布前用空目录验证无插件、安装、重启后直接访问、两种工具权限、访客隔离、卸载、旧数据迁移，以及桌面端与移动端浅/深色真实截图目视检查。
