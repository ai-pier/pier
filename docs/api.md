# CLI、MCP 与 HTTP 参考

[English](./api.en.md) · **简体中文** · [1 分钟开箱](../examples/README.zh-CN.md) · [插件标准](./plugins.md) · [架构与嵌入](./integration.md)

**一套统一协议覆盖终端命令行、Agent MCP 工具与 HTTP/SSE 接口。** 核心默认 0 插件（完整 MCP 列表只读 9 个 / 读写 21 个）；安装 `matters`（注册 37 个事项工具：14 读 + 23 读写）等官方插件并 `pier connect --restart` 后自动扩展（启用 Matters 后为完整列表只读 23 / 读写 58 个，详见 [PierPlugin v1](./plugins.md)）。

| 接入形态              | 适用场景                                                       | 推荐入口                                                    |
| --------------------- | -------------------------------------------------------------- | ----------------------------------------------------------- |
| **CLI（`pier`）**     | 开发者本机/SSH 排查、配对入网、插件与分享管理                  | 全局安装直接用 `pier <cmd>`（源码仓内用 `pnpm pier <cmd>`） |
| **MCP（`pier mcp`）** | 让 Codex / Claude Code / Agy 跨机跨会话发现、读取、传图与派活  | 注册 stdio 服务 `pier mcp --access read-write`              |
| **HTTP / SSE**        | 自建前端、编排器或 BFF 集成（`Authorization: Bearer <token>`） | 直调 `/api/*` 或使用类型安全 `@ai-pier/sdk`                 |

## CLI 查询与续聊

先在运行 Pier 的机器上列出最近的 Codex 会话（源码仓库内执行时加 `pnpm` 前缀）：

```sh
# 列出最近会话，或按标题/目录/ID 与对话正文全文搜索（带关键词时默认 --scope all，支持 meta | content | all）
pier find --agent codex
pier find "remoteCompaction" --scope content
pier find "gateway" --scope all --workspace
```

将选中的 `sessions[].id` 复制到下面的 `SESSION_ID`。读取最近两段，并向选中的测试会话发送一条追问。

```sh
SESSION_ID='复制找到的完整会话 ID'
pier read "$SESSION_ID" --turns 2
OPERATION_ID=$(node -e 'console.log(crypto.randomUUID())')
printf '%s' '请用一句话概括当前结果。' | pier send "$SESSION_ID" --request-id "$OPERATION_ID"
pier trace "$OPERATION_ID"

# 在发送、新建或 Fork 时附加原生 @session 会话提及（可重复传入，支持 :auto | :reference | :summary）
pier send "$SESSION_ID" --text "对照 @问题排查 核对结论" --mention "$OTHER_SESSION_ID"
pier send "$SESSION_ID" --text "带上对方结论一起分析" --mention "$OTHER_SESSION_ID:summary"

# 事件驱动等待目标会话到达终态（idle / failed / interrupted / waiting-approval），告别轮询
pier wait "$SESSION_ID" --timeout 300
```

### 跨会话发送与回执

```sh
pier send "$TARGET_ID" --as-agent --from "$MY_ID" --reply-mode send-back --text "请核对结论"
```

HTTP 消息接口、MCP `session_send` 和 SDK `client.send(targetId, text, requestId, { actor: 'agent', fromSessionId, replyMode })` 均支持可选字段 `fromSessionId` 和 `replyMode`。CLI 的 `--from` 和 `--reply-mode` 均隐含 `--as-agent`。HTTP 直接指定来源或模式需要管理员权限。普通人工发送保持原样。

| `replyMode`    | 接收方如何处理 `<pier-peer-message>`                                                                                                                                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send-back`    | 需要与目标不同的发送方 ID。完成后仅回传一次，调用 `session_send` 时用头部 `fromSessionId` 作为目标 `sessionId`，传入结果、新 `requestId` 和 `replyMode: "none"`。CLI 可用 `pier send "$FROM_SESSION_ID" --as-agent --reply-mode none --text "$RESULT"`。 |
| `caller-waits` | 有发送方 ID 时的默认值。发送方自行调用 `session_wait` 和 `session_read`，接收方只在本会话作答。                                                                                                                                                          |
| `none`         | 单向通知或回执，禁止自动回发，避免循环。                                                                                                                                                                                                                 |

`--reply-back` 等价于 `--reply-mode send-back`。显式指定的完整工作区会话 ID 优先。会话已绑定时，Pier MCP 和 Agent CLI 可使用 `PIER_SESSION_ID`。配对设备优先使用绑定的 MCP，由中心转换本机 ID。创建或派生时可能还没有新会话 ID，切勿猜测。既无来源也无模式时不加信封。

客户端只提交正文和结构化参数。Daemon 从会话目录补全标题、运行时和设备名，找不到时只保留来源 ID 和回复模式。来源是路由提示，不授予访问权限。头部信封可与尾部 `<pier-mentions>` 共存。Web、React 和 Vue 显示来源徽标，嵌入方可用 `onPreviewSession(id)` 打开来源。

### 一键入网、运行时安装与单会话能力凭证（`0.7+`）

```sh
# 一键安装并注册本机运行时扩展（codex / claude / agy / agy-app、npm 包或本地 ESM 路径）
# 注意：agy-app 需要本机或桌面端开启对应 Sidecar 才能读写活跃会话；若守护进程已在运行，执行 `pier connect --restart` 重载生效
pier runtime add codex claude agy-app
pier runtime list
pier runtime remove codex

# 零服务器个人多机推荐：通过 Tailscale Serve 自动暴露私有 HTTPS（免云服务器/反代/自签证书）
pier expose tailscale [--https-port 8443] [--force] [--no-start] [--no-pair-code]
pier expose status
pier expose off [--https-port 8443]
pier open --print                  # 输出 127.0.0.1 一次性链接（SSH 远程打开前请先转发 4477 端口）
pier open --tailscale --print

# 中心端生成短配对码（省略 --origin 时自动探测本机 Tailscale HTTPS 入口），节点端一条命令后台接入
pier pair-code [--origin https://pier.example]
pier invite-device [--origin https://pier.example]
pier connect [--restart]           # 启动或无损重启本机后台守护进程（保留既有配对状态）
pier autostart enable              # Linux 用户级 systemd 自启，下次启动时执行 pier connect
pier autostart status              # 查看启动时机，开启 linger 时为开机，否则为登录后
pier autostart disable             # 移除自启配置，保留当前进程
pier connect --hub https://pier.example --pair ABCD-EFGH
pier status
pier disconnect --stop

# 签发免密单会话能力凭证（用于外部平台嵌入式组件或受限子 Agent）
pier grant create "$SESSION_ID" --mode read-only --ttl 3600
pier grant list "$SESSION_ID"
pier grant revoke "$SESSION_ID" "$GRANT_ID"

# 多级事项分组、共享记忆与多主控递归托管（详见 docs/matters.md；先运行 pier plugin add matters）
pier matter start "AI Pier" [--session "$SELF_ID" | --prompt "首条目标"] [--memory "初始共享记忆"] [--parent "$ROOT_ID"]
pier matter list [--parent root]
pier matter create "AI Pier" [--parent "$ROOT_ID"] [--summary "事项目标"] [--max-auto-rounds 20] [--no-auto-wake]
pier matter update "$MATTER_ID" [--max-auto-rounds <n>] [--permission-mode <mode> | --clear-permission-mode] [--summary <text>]
pier matter show "$MATTER_ID" [--session <id>] [--query <text>] [--only-active] [--descendants]
pier matter note "$SESSION_ID" [--summary <text> | --clear-summary] [--tags <a,b> | --clear-tags] [--state active|done|archived]
pier matter dispatch "$MATTER_ID" --goal <text> [--mode <mode>] [--route-role <role>] [--supervisor <id>] [--agent <agent>] [--cwd <dir>] [--text <text> | --stdin] [--acceptance <text>] [--role member|coordinator] [--device <id>] [--provider <id>] [--model <model>] [--effort <effort>] [--permission-mode <mode>] [--mcp read|read-write] [--max-auto-rounds <n>] [--request-id <uuid>]
pier matter assign "$MATTER_ID" "$SESSION_ID" [--role member|coordinator] [--mode organize|collaborate]
pier matter unassign "$SESSION_ID"
pier matter progress "$MATTER_ID"
pier matter distill-submit "$MATTER_ID" --input -
pier matter memory "$MATTER_ID" [--set <key> --title <title> --content <text> | --delete <key>]
pier matter delegate "$MATTER_ID" "$SUPERVISOR_ID" "$CHILD_ID" --goal "子任务目标" [--acceptance "验收标准"]
pier matter escalate "$DELEGATION_ID" --reason "需要人工拍板" [--option "方案 A" --option "方案 B"]

# 用量与每周性能/缓存观测（安装 @ai-pier/plugin-usage 后可用）
pier usage observability [--weeks 8] [--tz Asia/Shanghai] [--device local] [--runtime codex] [--channel native] [--model <name>] [--no-subagents] [--refresh] [--json]

# Agent Skill 自发现与一键安装（让其他 Agent 零摸索掌握 pier CLI）
pier skill print
pier skill path
pier skill install [--target agents|claude|codex|all]
```

已安装 CLI 的环境可直接使用 `pier`。从已配对节点查其他设备时，用 `workspace-devices`、`find --workspace` 和 `read --workspace`。从节点向另一台设备发送时，使用 [MCP 或 SDK 的工作区操作](../packages/sdk/README.zh-CN.md#续聊流式更新和缓存)。[跨设备配对与命令示例](multi-device.md#终端等价命令2-步完成)

### 单会话密码分享命令

```sh
# 创建单会话加密分享（省略 --password 时自动生成 12 位随机密码）
pier share create "$SESSION_ID" --mode read-only --ttl 24 --origin https://pier.example
pier share list "$SESSION_ID"
pier share password "$SESSION_ID" "$SHARE_ID" --password "new-secret-pass"
pier share revoke "$SESSION_ID" "$SHARE_ID"
```

### 模型通道（原生 / 代理网关）与 Fork 切换命令

```sh
# 创建本机或跨设备新会话（支持指定代理通道、模型与 MCP 协作）
pier create --agent codex --cwd "$PWD" --title "发布检查" --provider local-gateway --model gpt-5.4 --text "开始分析"

# 查看、验证与管理代理网关（含插件扩展清单）
pier provider probe --wire-api openai-responses --base-url http://127.0.0.1:4000/v1 --api-key-env LOCAL_GATEWAY_API_KEY
pier provider add local-gateway \
  --label "Local Gateway" \
  --wire-api openai-responses \
  --base-url http://127.0.0.1:4000/v1 \
  --api-key-env LOCAL_GATEWAY_API_KEY \
  --verify [--default]
pier provider default [providerId] [--clear [wireApi]] [--device <deviceId>] [--json]
pier provider list
pier provider test local-gateway
pier provider models local-gateway --refresh
pier provider remove local-gateway
# 一条命令安装、升级或卸载代理网关扩展（支持 npm 包名 / --registry / --upgrade、本地 .tgz 或本地模块路径）
pier provider extension add @acme/provider-gateway --registry https://registry.example.com
pier provider extension add @acme/provider-gateway --upgrade
pier provider extension add ./acme-provider-gateway-1.0.0.tgz
pier provider extension add /abs/path/to/gateway-ext.mjs --options '{"tenant":"team-a"}'
pier provider extension list
pier provider extension remove @acme/provider-gateway   # 也支持按扩展 ID 或模块路径移除

# 可插拔 CLI 扩展命令（cli-extensions.json，便于开发者无 Fork 扩展 pier 子命令）
pier extension add /abs/path/to/my-cli-ext.mjs --options '{"env":"dev"}'
pier extension list
pier extension remove /abs/path/to/my-cli-ext.mjs

# 切换已有会话的模型通道（通过 Fork 保留原会话，生成绑定目标通道的新会话）
pier fork "$SESSION_ID" --provider local-gateway
pier fork "$SESSION_ID" --agent claude --text "核对最新改动"
pier fork "$CLAUDE_SESSION_ID" --provider anthropic-proxy --text "继续在代理通道推进下一步"
```

### 事项主控协作

1. 先用 `matter_context` 或 `pier matter show` 查花名册。大事项可用 `onlyActive`、`query`、`includeDescendants` 缩小范围。跳过无关的 `fresh`、`done`、`archived`，只用 `session_read` 或 `pier read` 深读相关的 `stale`、`unindexed` 或命中会话。读后或阶段收口时用 `matter_session_note` 或 `pier matter note` 回写短摘要、标签和工作状态，供同组主控复用。
2. **开发、排障、多文件改动、长单测以及需可见、介入或验收的独立交付，必须用 `matter_dispatch` 或 `pier matter dispatch` 派发正式事项子会话。** 严禁用运行时私有 subagent（`invoke_subagent`、`Agent`、`spawn_agent`）替代。用户与同组主控在事项中无法看到或接管这些任务。原生 subagent 仅限单回合内无独立交付物的一次性只读检索。
3. 用 `supervisorSessionId` 或 `--supervisor` 指定自身会话以接收回调，子会话默认继承主控的运行时、目录、设备及兼容配置。仅当用户指定或任务确需特长时切换，例如用 Codex/Claude 严谨评审、用支持生图或多模态交互的模型、指定远程 `deviceId`。先用 `workspace_devices` 或 `pier doctor` 探测能力。周知子会话用 `session_send` 或 `pier send --as-agent`，避免暂停回调。
4. 主控默认 `collaborate`，普通成员归类默认 `organize`，零注入。显式模式优先。派发的子会话参与协作。

`GET /api/matters/:matterId` 支持 `query`（标题、摘要、标签、回调预览、目录、会话 ID、事项名）、`onlyActive` 和 `includeDescendants`（1 或 true）。`rosterSummary` 除 `returned` 外均按过滤前范围统计。执行中与待审批优先，其后按活跃 stale、unindexed、fresh、已完成、已归档排序。dirty 包括 stale 和未索引的活跃会话。

`PATCH /api/matters/sessions/:sessionId/index` 可部分更新 `summary`（500 字，null 或空串清除水位）、`tags`（8 个，每个 40 字，[] 清空）、`workState`、`indexedBy` 和 `indexedSessionUpdatedAt`。非空摘要默认快照目录更新时间，返回 `{ binding, indexStatus, dirty }`，无需调用模型。SDK 提供 `getMatter(id, filters)` 和 `updateMatterSessionIndex(id, input)`。

`POST /api/matters/dispatch` 接收 `matterId`、`goal`、`text` 及可选覆盖参数。无主控且预设未指定运行时时，CLI 需传 `--agent`，目录默认当前目录。首条指令默认用目标，MCP 默认 read-write。更换运行时或设备时隔离配置，切换通道时重选模型和深度，切换模型时重选深度。管理员可向 `POST /api/sessions/:id/messages` 传 `actor: "agent"`。

`mode` 选择分工。开发（`work`，默认）、通用（`general`）、快速处理（`fast`）按授权执行。故障排查（`debug`）、分诊（`triage`）、视觉检查（`visual`，自动要求图片能力）、架构设计（`architecture`）、独立方案（`plan`）、审查（`review`）均按只读任务派发。审查可通过 `targetDelegationId` 关联同事项同主控的非审查任务，附上改动或分析报告。

六种分析模式均保留禁写提示，Pier MCP 最多可读，且不自动创建工作副本。仅当运行时支持 `plan` 且没有原生 `read-only` 沙箱时，分析任务才可继承主控已获的全权档位。主控未设置权限时，按事项默认权限判断。只读凭据或显式收紧的 `settings.permissionMode` 会阻止全权继承。

管理员用 `GET /api/matters/settings` 读取工作区设置和内置 `defaultRolePrompts`，用 `PATCH` 部分更新。领航模式（`autoGroupEnabled`）和自动代码副本隔离（`autoWorktreeEnabled`）默认均关闭。开启后者，本机可写托管派发默认使用 `worktree=auto`，单次显式策略优先。管理员工作区快照通过 `settings` 返回配置。提交旧字段 `enabled` 会返回 HTTP 400。未开启领航模式时，归组请求返回 `409 pilot_mode_disabled`。

协作模型搭配由工作区管理员管理。以下路径相对于 `/api/matters/dispatch-presets`。

- `GET` 接受可选的 `deviceId`，返回兼容通道 `channels`、当前角色配置、搭配列表、单步撤销候选和 `version`。设备只用于校验，修改对整个工作区生效。可用 `providers` 同时预览多套官方搭配，每套返回适用的通道选择，`activeId` 仍指向当前生效的搭配。
- `GET /preview?id=…` 预览指定搭配，撤销使用 `id=undo`。官方搭配可传 `providers` 按运行时指定通道，如 `{"codex":"team"}`（GET 查询传 JSON 字符串，POST 和 MCP 传对象）。应用时原样传回。`POST /preview` 也接受 `{profiles, preserveExisting}`，供评测报告按需推荐。预览返回 `changes`、`issues`、`skippedRoles` 和 `token`。缺少运行时、可用通道或必需凭据时无法应用。
- `POST /apply` 沿用预览输入，增加 `token` 与 `confirm: true`。配置或可用性变化后需要重新预览。应用时按角色整体替换，空对象恢复自动选择，未声明的角色保留。应用和撤销只更新模型配置。要恢复全部自动路由，为全部 10 个角色分别提交 `{}`。
- `POST /custom` 需要最新的 `version` 与 `action`。`save` 加 `name` 新建，`update` 加 `id` 原地编辑，`rename` 加 `id` 和 `name`，`delete` 加 `id`。名称在工作区内唯一，最长 64 字。工作区已有 32 套自定义搭配时无法再新建。迁移停用配置时可额外保留一张备份卡。
  - `save` 和 `update` 可传 `profiles` 完整快照。未列出的角色按空配置保存，`{}` 表示所有角色自动选择。省略 `profiles` 时，新建保存当前角色配置，编辑保留原快照。可选备注 `description` 最长 200 字，传空串清除。编辑时省略名称或备注会保留原值。
  - 默认只保存，返回 `{id, action}`。要同时应用，先向 `POST /preview` 传入全部 10 个角色的 `profiles`（自动选择的角色填 `{}`）和可选的 `deviceId`。确认预览后，向 `POST /custom` 传回同一份配置和设备，并附上 `token` 与 `confirm: true`。服务端复验后一次写入搭配和生效设置，返回 `{id, action, settings}`。版本、令牌或可用性校验失败时两者都不变。撤销只恢复生效设置，已保存的搭配保留。

新建事项主控和下级主控优先读取 `dispatchProfiles.coordinator`，未配置时下级主控沿用分工预设。每种分工可单独设置 `dispatchProfiles` 和 `rolePrompts`。主控托管派发时优先使用明确指定的选项，其次使用该分工的预设，留空的选项由智能路由选择。`role`（CLI 的 `--route-role`）仅覆盖路由和上下文选择，默认跟随 `mode`。

### 设置页与插件管理

在 CLI 工作区，Web 端提供独立的「设置」（`?view=settings`）与「插件管理」（`?view=plugins`）页面；管理员可通过 `GET /api/plugin-management` 查看 10 大官方插件与已注册外部插件的安装清单、纯 CLI / Skill 插件即刻生效状态、单插件启动故障隔离详情及待重启状态，并通过空请求体 `POST /api/plugin-management/:id/install` 或 `POST /api/plugin-management/:id/remove` 启停随 CLI 打包的官方插件，或通过 `GET /api/plugins/diagnostics` 获取全量插件诊断。详见 [PierPlugin v1](./plugins.md#发现与权限)。

## MCP 接入

在运行 Pier 的机器上，把以下配置加入 Agent 宿主的 stdio MCP 服务。把文件路径换成源码仓库里的绝对路径。MCP 进程使用同一用户的私有状态目录。自定义端口或状态目录时，向 MCP 进程传入与服务一致的 `PIER_PORT` 和 `PIER_STATE_DIR`。

```json
{
  "command": "node",
  "args": ["/absolute/path/to/ai-pier/apps/daemon/src/cli.ts", "mcp", "--access", "read"]
}
```

已安装 CLI 时，`command` 可设为 `pier`，`args` 使用 `["mcp", "--access", "read"]`。切换为 `read-write` 后可调用发送和核对投递工具。

| 工具                       | 权限                  | 用途                                                                                                                                                                                                                                                    |
| -------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace_devices`        | `read` / `read-write` | 枚举中心和采集节点，返回设备 ID、名称、在线状态、已发布会话数与 `creationAgents`。                                                                                                                                                                      |
| `sessions_find`            | `read` / `read-write` | 按 `query`、`deviceId`、`agent`、`collaboration` 或可选 `scope`（`meta` 默认 / `content` / `all`）检索；`content`/`all` 同步返回 `contentMatches` 高亮片段与 `contentIndex` 索引状态。默认 10 条，最多 50 条，可用 `nextCursor` 续读。                  |
| `session_read`             | `read` / `read-write` | 按 `sessionId` 读取紧凑上下文，默认最近 2 段，最多 10 段，支持 `ifRevision`。                                                                                                                                                                           |
| `session_wait`             | `read` / `read-write` | 事件驱动等待指定会话进入目标状态（默认等待终态 `idle`/`failed`/`interrupted` 或审批等待），避免 Agent 轮询消耗。                                                                                                                                        |
| `providers_list`           | `read` / `read-write` | 列出内置原生、插件扩展与自定义代理网关通道及各 `wireApi` 当前默认网关 `defaults`（绝不暴露明文 API Key）。                                                                                                                                              |
| `provider_models`          | `read` / `read-write` | 从上游代理网关 `/models`（或扩展 `listModels`）实时拉取可用模型列表，支持 `refresh: true`。                                                                                                                                                             |
| `session_shares_list`      | `read` / `read-write` | 列出指定会话当前有效的单会话密码分享记录。                                                                                                                                                                                                              |
| `matters_list`             | `read` / `read-write` | 列出工作区中的多级事项分组树（支持按 `parentId` 筛选，与独立会话平级并存）。                                                                                                                                                                            |
| `matter_context`           | `read` / `read-write` | 按需拉取指定事项（或某会话所属事项）的父子层级、祖先继承记忆、成员角色/状态与托管进度（Pull-first）。                                                                                                                                                   |
| `session_send`             | `read-write`          | 传入 `sessionId`、`text`（及可选本机图片 `imagePaths`、`mentions`、`settings`、`fromSessionId`、`replyMode`）和幂等 `requestId` 向原会话投递。                                                                                                          |
| `session_fork`             | `read-write`          | `sessionId`、UUID `requestId`，可选 `settings.provider` 或 `settings.model`。Claude Code 需要 `text`。仅 HTTP 版可用 `agent` 跨运行时。                                                                                                                 |
| `workspace_session_create` | `read-write`          | 必填 `deviceId`、`agent`、`cwd`、`text`、UUID `requestId`。可选 `title`（最多 160 个字符）、`settings`、`mentions` 和 `pierMcp`。                                                                                                                       |
| `provider_probe`           | `read-write`          | 验证已保存 `providerId` 或草稿代理网关（`wireApi` + `baseUrl`）连通性、鉴权与上游 `/models`。                                                                                                                                                           |
| `provider_upsert`          | `read-write`          | 新增或更新自定义代理网关（支持可选 `capabilities: { remoteCompaction: 'v2' }`；默认 `verify: true` 先验证上游再落盘 `0600` `providers.json`；可选 `setDefault` 为 `true` / `false` 同步更新默认网关）。                                                 |
| `provider_remove`          | `read-write`          | 删除指定自定义代理网关（内置 `native` 与扩展通道受保护）。                                                                                                                                                                                              |
| `session_share_create`     | `read-write`          | 创建单会话密码分享链接（省略 `password` 自动生成 12 位随机密码）。                                                                                                                                                                                      |
| `session_share_revoke`     | `read-write`          | 立即撤销指定会话的单会话分享链接。                                                                                                                                                                                                                      |
| `operation_get`            | `read-write`          | 用相同的 `requestId` 查询投递、创建或 Fork 回执。                                                                                                                                                                                                       |
| `matter_bootstrap`         | `read-write`          | 一步零手工自举事项：创建事项、可选写入初始共享记忆，并原地升格已有会话（`coordinatorSessionId`）或直启全新主控会话（`prompt`）。                                                                                                                        |
| `matter_create`            | `read-write`          | 创建根级或嵌套子事项分组（可选配置 `defaultMaxAutoRounds` 与 `autoWakeSupervisors`）。                                                                                                                                                                  |
| `matter_progress`          | `read`                | 对照上次换班的核实记录，列出活跃事项树中的变化和待核实项。                                                                                                                                                                                              |
| `matter_distill_submit`    | `read-write`          | 提交当前换班的 `matterId`、`reviewId` 和逐项核实结果，服务端复查后仅写入当前事项。                                                                                                                                                                      |
| `matter_memory_upsert`     | `read-write`          | 按 `key` 写入或更新事项共享记忆，供同事项及全部下级子事项按需继承读取。                                                                                                                                                                                 |
| `matter_memory_delete`     | `read-write`          | 删除指定 `key` 的过时事项共享记忆。                                                                                                                                                                                                                     |
| `matter_assign`            | `read-write`          | 将已有会话归入事项或切换角色（可选 `role` 为 `member` / `coordinator` 与 `contextMode` 为 `organize` / `collaborate`）。未归组会话默认 `member` / `organize`（零注入）；跨事项移动已有主控须显式传 `role`（否则返回 `409 coordinator_role_required`）。 |
| `matter_session_note`      | `read-write`          | 按 sessionId 更新会话花名册备注。                                                                                                                                                                                                                       |
| `matter_dispatch`          | `read-write`          | 在指定事项下非阻塞派发子会话（可跨设备、可设 `childRole: "coordinator"` 实现主会话托管主会话），登记自动验收回调并立即返回。                                                                                                                            |
| `matter_delegate`          | `read-write`          | 将已有会话纳入主控托管，或更新已有托管单（如验收通过设 `status: "completed"`、恢复人工接管、转交 `supervisorSessionId`，强校验 DAG 无环）。                                                                                                             |
| `matter_escalate`          | `read-write`          | 将卡点与建议选项升级至工作台「待介入」（`toHuman: true`）或上级主控会话（`toHuman: false`）。                                                                                                                                                           |

### 读取窗口与投递回执

设备目录、搜索和紧凑历史返回 `revision`。已有同一设备清单、查询页或对话窗口的缓存时，可传 `ifRevision`。若结果相同，只回 `{ changed: false, revision }`。紧凑历史仍会向原设备复核权限、状态和内容。

紧凑视图每段最多 12 条、3,200 个 UTF-16 单位。正文单条最多 1,400，过程单条最多 320。`truncated`、`omittedMessages`、`hasEarlier` 分别提示截断、省略记录及更早历史。要读完整消息和工具详情，可使用 CLI 的 `show` 或 SDK 的 `read`。

发送成功回执表示原会话确认收到该次输入。Codex 回执提供 `turnId` 时，可与紧凑历史的 `exchange.turnId` 核对。正在执行的轮次可以收到追加输入，回复与状态仍由原生轮次决定。投递不明确时，先查同一个请求 ID 的回执及原会话，再决定是否再次发送。

## HTTP 接口

服务端客户端使用 `Authorization: Bearer <token>`。Web 工作区使用一次性链接兑换浏览器访问凭据。用 [SDK](../packages/sdk/README.md) 可复用相同协议。

| 接口                                           | 用途                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/sessions`                            | 按更新时间返回目录和来源问题（默认过滤 `visibility: 'hidden'` 会话，支持 `?includeHidden=true` 按租户权限查看）。                                                                                                                                                                                                                                                                                                  |
| `POST /api/sessions/status`                    | 批量查询指定 `sessionIds` 的轻量状态（`activity`、`updatedAt`、`online` 等），适合外部仪表盘高频汇总。                                                                                                                                                                                                                                                                                                             |
| `GET /api/sessions/search`                     | 搜索直连服务目录与历史对话正文。支持 `query`、`deviceId`（支持 `deviceId=center` 服务端下推解析为中心设备）、`agent`、`collaboration`、`scope`（`meta` 默认 / `content` / `all`）、`limit`、`cursor` 与 `If-None-Match`；`content`/`all` 返回 `contentMatches`（纯文本 `snippet` + `matchRanges`）与 `contentIndex`（`indexedSessions`/`totalSessions`/`indexing`）。严格按可见会话 ACL 隔离，分享访客返回 `403`。 |
| `GET/POST /api/sessions/read-cursors`          | 跨端已读游标单一事实源：`GET` 读取当前主体单调已读游标（可选 `?sessionIds=` 逗号分隔，单次最多 500 个）；`POST` 提交 `{ cursors: { [sessionId]: isoTimestamp } }` 或 `{ sessionIds, readAt? }`（单次最多 500 个，多租户普通用户逐会话校验读权限），持久化并经 SSE 广播 `session.read_cursors.updated`。分享访客返回 `403`。                                                                                        |
| `GET /api/capabilities/overview`               | 通用只读能力投影总览（仅已认证用户，分享访客 `403`）：返回 `{ capabilities, extensions }`，报告 `topology` / `schedules` / `channels` / `usage` / `summaries` / `quota?` 的提供方可用性与已启用扩展的脱敏元数据。                                                                                                                                                                                                  |
| `GET /api/capabilities/schedules`              | 通用只读定时任务能力投影：返回 `{ available, hasProvider, providerCount, items }`，按调用方可见会话 ACL 自动剥离不可见的 `targetSessionId`。                                                                                                                                                                                                                                                                       |
| `GET /api/capabilities/channels`               | 通用只读外部通道能力投影：返回 `{ available, hasProvider, providerCount, items }`（通道连接状态、活跃规则数与近期入站计数）。                                                                                                                                                                                                                                                                                      |
| `GET /api/capabilities/usage`                  | 通用只读用量能力投影：返回 `{ available, hasProvider, providerCount, today?, trailing7dTokens?, byAgent? }`。                                                                                                                                                                                                                                                                                                      |
| `GET /api/capabilities/summaries`              | 通用只读扩展摘要卡片投影：返回 `{ available, hasProvider, providerCount, items }`（由宿主权威注入 `pluginId`）。                                                                                                                                                                                                                                                                                                   |
| `GET /api/plugins/usage/observability`         | 启用 `@ai-pier/plugin-usage` 后可用：查询按周缓存命中率趋势、单次输入膨胀与近 7 天跨通道 `channel × runtime × model` 效率对照（支持 `weeks` `2..26` 默认 `8`、`tz`、`device`、`runtime`、`channel`、`model`、`project`、`includeSubagents`、`accuracy`、`scope`、`refresh`，SQLite + PostgreSQL 双端时区对齐；对应按需 MCP 工具 `usage_observability`）。                                                          |
| `GET /api/directories`                         | 探测本机可访问目录（支持 `?path=`），供新建会话目录选择器使用。                                                                                                                                                                                                                                                                                                                                                    |
| `GET /api/attention/dismissals`                | 读取当前用户跨端持久化的失败状态清理水位映射（`sessionId -> stamp`）。                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/attention/dismiss`                  | 持久化清理一条或多条失败/中断提示（`{ items: [{ sessionId, updatedAt }] }`，水位绑定 `activity.since`）。                                                                                                                                                                                                                                                                                                          |
| `POST /api/attention/restore`                  | 恢复指定或全部已清理的历史失败提示（`{ sessionIds? }`）。                                                                                                                                                                                                                                                                                                                                                          |
| `GET /api/devices`                             | 返回本机工作区角色（`hub`/`node`）、已配对设备清单及元数据（`platform`、`nodeVersion`）；Hub 模式且本机开启 Tailscale Serve 时自动返回 `suggestedOrigin`（对应 `PierWorkspace.suggestedOrigin`）。                                                                                                                                                                                                                 |
| `POST /api/devices/pair-code`                  | 中心端生成短配对码，供 `pier connect --pair <CODE>` 一键入网。                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/devices/pair-with-code`             | 节点端使用短配对码向汇总中心换取正式设备凭证。                                                                                                                                                                                                                                                                                                                                                                     |
| `DELETE /api/devices/offline`                  | 批量清理离线超过 `?maxAgeDays=` 天（支持 `0..365`）的过期设备记录。                                                                                                                                                                                                                                                                                                                                                |
| `POST /api/sessions`                           | 在本机创建原生会话（支持 `title`、`mentions`、`settings`、`pierMcp`、`maxPermissionMode`、`visibility`、`ephemeral`、`delegatedOwnerId`）。                                                                                                                                                                                                                                                                        |
| `POST /api/workspace/sessions`                 | 在指定在线工作区设备上创建原生会话（支持 `deviceId`、`title`、`mentions`、`settings`、`pierMcp`）。                                                                                                                                                                                                                                                                                                                |
| `GET /api/plugins`                             | 返回插件清单与已声明的浏览器资源地址（含前端资源时签发 `pier_assets` Cookie）。                                                                                                                                                                                                                                                                                                                                    |
| `GET /api/plugins/diagnostics`                 | 仅管理员可用：返回 `{ loaded, failures }`，查看成功加载的插件 ID 以及 `pier serve` 启动阶段被隔离跳过的单插件故障详情与修复建议。                                                                                                                                                                                                                                                                                  |
| `GET /api/agent/tools?access=read`             | 按 read 或 read-write 返回插件工具描述。                                                                                                                                                                                                                                                                                                                                                                           |
| `POST /api/agent/tools/:toolName`              | 请求体为参数对象。插件工具与路由仅安装后可用，分享访客无权访问。                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/agent-tools`                        | 使用 `{ tool, args }` 调用 16 个核心工具。已配对节点将请求转发到中心。                                                                                                                                                                                                                                                                                                                                             |
| `GET /api/matters/workspace`                   | 读取事项扩展工作区快照（事项树、会话绑定、托管关系与记忆计数；禁用扩展时返回 `404`）。                                                                                                                                                                                                                                                                                                                             |
| `POST /api/matters/bootstrap`                  | 一步自举创建事项、可选写入初始共享记忆，并原地升格已有会话或直启全新主控会话。                                                                                                                                                                                                                                                                                                                                     |
| `GET/POST /api/matters`                        | 列出或创建多级事项分组（防环校验 `409 matter_cycle`）。                                                                                                                                                                                                                                                                                                                                                            |
| `GET/PATCH/DELETE /api/matters/:matterId`      | 读取事项上下文与祖先继承记忆、修改配置/父级，或删除事项（子节点自动上移、成员恢复独立）。                                                                                                                                                                                                                                                                                                                          |
| `GET /api/matters/sessions/:sessionId/context` | 读取单个会话的事项归属与上下级托管视角。                                                                                                                                                                                                                                                                                                                                                                           |
| `PATCH /api/matters/sessions/:sessionId/index` | 更新会话索引。                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/matters/:matterId/sessions`         | 将已有会话归入事项或切换角色（`member`/`coordinator`）与协作模式（`organize`/`collaborate`；跨事项移动已有主控未传 `role` 返回 `409 coordinator_role_required`）；`DELETE /api/matters/sessions/:sessionId` 恢复为独立会话。                                                                                                                                                                                       |
| `GET /api/matters/:matterId/progress`          | 查询上次精馏后发生变化或仍需核实的事项。                                                                                                                                                                                                                                                                                                                                                                           |
| `POST /api/matters/:matterId/distill`          | 提交本次精馏结果，拒绝过期请求和不完整的核实清单。                                                                                                                                                                                                                                                                                                                                                                 |
| `GET/PUT/DELETE /api/matters/:matterId/memory` | 读取有效继承记忆、按 `key` 写入/更新（`PUT`）或删除（`DELETE /:key`）共享记忆。                                                                                                                                                                                                                                                                                                                                    |
| `GET/POST /api/matters/delegations`            | 查询或建立递归托管关系（强校验 `409 delegation_cycle`）；另有 `POST /api/matters/dispatch`、`PATCH/DELETE /api/matters/delegations/:id` 与 `POST .../escalate`。                                                                                                                                                                                                                                                   |
| `GET /api/sessions/:id`                        | 读取元数据、结构化消息、活动和可续聊状态。                                                                                                                                                                                                                                                                                                                                                                         |
| `PATCH /api/sessions/:id`                      | 传入 `{ "title": "Review" }` 设置显示标题，传入 `{ "title": null }` 恢复运行时原标题。分享链接无权改名。                                                                                                                                                                                                                                                                                                           |
| `GET /api/sessions/:id/conversation?turns=2`   | 读取紧凑历史。用 `ETag` 和 `If-None-Match` 条件读取，未变时返回 304。                                                                                                                                                                                                                                                                                                                                              |
| `GET /api/sessions/:id/live`                   | 读取流式片段与来源版本。                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /api/sessions/:id/models`                 | 读取可选模型、思考深度和当前设置。                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /api/sessions/:id/messages`              | 提交 `{ text, requestId, images?, settings?, mentions?, fromSessionId?, replyMode? }`，获取原生会话或轮次回执。原地切换 `provider` 返回 `409 fork_required`；超出已锁定 `maxPermissionMode` 上限返回 `403 permission_locked`（缺省自动填充锁定模式）；单会话访客传 `mentions` 返回 `403`。                                                                                                                         |
| `POST /api/sessions/:id/fork`                  | 传入不同的 `agent` 可跨运行时接续，否则从原会话 Fork 并可切换 `settings.provider`（支持 `mentions`、`maxPermissionMode`、`visibility`、`ephemeral`、`delegatedOwnerId`；多租户下无 `reply` 权限时可通过 `fork-readonly` 鉴权放行只读 Fork 并写入不可突破权限上限锁）。                                                                                                                                             |
| `GET/POST/DELETE /api/sessions/:id/grants`     | 签发、列出或撤销免密单会话能力凭证（用于外部宿主嵌入 `PierSessionEmbed`）。                                                                                                                                                                                                                                                                                                                                        |
| `GET /api/providers`                           | 列出内置原生、插件扩展（`provider-extensions.json`）及自定义代理网关（绝不返回明文 `apiKey`）。支持 `?agent=`、`?wireApi=` 与 `?deviceId=` 过滤。                                                                                                                                                                                                                                                                  |
| `GET /api/providers/defaults`                  | 读取各 `wireApi` 协议当前配置的默认模型网关 `{ defaults }`（支持 `?deviceId=` 查询配对远程设备）。                                                                                                                                                                                                                                                                                                                 |
| `PUT /api/providers/defaults/:wireApi`         | 设置或清除指定协议（`openai-responses` / `anthropic-messages` / `openai-chat`）的默认模型网关（请求体 `providerId` 为 `string` 或 `null`，支持 `?deviceId=`；新建会话自动生效，绝不劫持既有原生会话）。                                                                                                                                                                                                            |
| `POST /api/providers/probe`                    | 保存前验证自定义网关草稿（连通性、鉴权与上游 `/models` 实时模型探测）。                                                                                                                                                                                                                                                                                                                                            |
| `GET /api/providers/:providerId/models`        | 从上游代理网关或扩展的 `listModels()` 实时拉取可用模型目录（支持 `?refresh=1` 强制刷新）。                                                                                                                                                                                                                                                                                                                         |
| `PUT /api/providers/:providerId`               | 新增或更新自定义代理网关配置（`label`、`wireApi`、`baseUrl`、`defaultModel?`、`models?`、`apiKeyEnv?`、`apiKey?`、`publicHeaders?`、`agents?`、`capabilities?`；`capabilities` 当前支持 `{ remoteCompaction?: 'v2' }`，严格 fail-closed 校验并在跨协议翻译时默认剥离）。                                                                                                                                           |
| `DELETE /api/providers/:providerId`            | 删除指定的自定义代理网关（内置 `native` 与扩展通道不可通过接口删除）。                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/providers/:providerId/probe`        | 探测已注册通道的连通性、延迟与上游 `/models` 列表。                                                                                                                                                                                                                                                                                                                                                                |
| `GET /api/sessions/:id/images/:key`            | 鉴权读取图片。可选 `size=thumb` 或 `size=full`。                                                                                                                                                                                                                                                                                                                                                                   |
| `GET /api/sessions/:id/visualizations/:key`    | 鉴权读取当前会话发布的 HTML 片段。                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /api/sessions/:id/interrupt`             | 提交 `{ turnId, requestId }` 以中断可中断的轮次。                                                                                                                                                                                                                                                                                                                                                                  |
| `POST /api/sessions/:id/approvals/inspect`     | 用户明确查看时，从持有会话的原生运行时读取待确认请求。                                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/sessions/:id/approvals/decision`    | 提交 `{ key, decision, requestId }`，按原生请求提供的选项选择 `accept`、`always` 或 `decline`。                                                                                                                                                                                                                                                                                                                    |
| `POST /api/sessions/:id/questions/answer`      | 提交原生问题的回答 `{ key, action: "submit", answers, requestId }`。密码分享访客不可用。                                                                                                                                                                                                                                                                                                                           |
| `GET /api/operations/:requestId`               | 查询投递记录、回执或错误。                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /api/sessions/:id/shares`                 | 列出指定会话当前有效的密码分享链接。                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /api/sessions/:id/shares`                | 创建单会话密码分享（参数 `password`、可选 `mode` 为 `read-only` / `reply`、可选 `ttlHours` 为 `number` / `null`）。                                                                                                                                                                                                                                                                                                |
| `PATCH /api/sessions/:id/shares/:shareId`      | 修改分享密码并立即令旧访客会话失效。                                                                                                                                                                                                                                                                                                                                                                               |
| `DELETE /api/sessions/:id/shares/:shareId`     | 立即撤销单会话分享链接。                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /api/shares/:shareId/status`              | 公开接口：检查分享链接状态（权限模式与过期时间，不暴露会话标识或内容）。                                                                                                                                                                                                                                                                                                                                           |
| `POST /api/shares/:shareId/login`              | 公开接口：校验分享密码并签发严格绑定至单个会话的受限访客令牌。                                                                                                                                                                                                                                                                                                                                                     |
| `GET /api/events`                              | 订阅目录和会话变化（单会话访客仅允许传 `?session=<授权会话ID>`）。                                                                                                                                                                                                                                                                                                                                                 |

运行中发送时，按会话详情里的 `steerableTurnId`、`interruptibleTurnId` 或 `queueableTurnId` 选择投递方式。在 `POST /api/sessions/:id/messages` 中传入 `delivery: { mode: "steer", turnId }` 可引导当前轮，改用 `"queue"` 则交给原生队列（省略 `turnId` 且开启守护进程队列时入队 FIFO 守护队列），两者均沿用当前设置、不传 `settings`。也可传入 `sendNowIfBusy: true` 执行原子直发（空闲直发、可引导时优先无损热插话、仅可中断时原子中断并立即插队投递，不可与 `delivery: { mode: "queue" }` 同时使用，跨设备重放通过 `sendDeliveryIdentity` 能力协商保持幂等与远端鉴权，并将排序去重后的 `disallowedTools` 纳入幂等身份）；投递前瞬态占锁（`send_in_progress` / `session_in_use` / `device_offline`）会自动释放认领而不永久毒化 `requestId`。已入队消息亦可通过 `POST /api/sessions/:id/queue/:queuedId/send-now` 并显式携带 `intent`（`direct` / `steer(turnId)` / `interrupt(turnId)`）精准触发立即发送、热插话或打断（轮次漂移时返回 `409` 而不会静默升级为打断）；重启或远端晚于 Hub 上线时，守护进程会按持久化 `attemptOperationId` 与租约自动核对恢复 `dispatching` 队列项，Broker 累计 ACK 仅推进至连续已落库持久事件且支持 `operationReleased` 与 `cancelCall` 能力协商。排队回执中的 `queuedId` 表示已入队，可从 `queuedMessages` 查看待发内容。轮次变化后刷新详情，重新选择发送方式。密码分享访客不可使用上述操作（`403`）。

会话详情的 `pendingQuestions` 只列出当前可回答的请求。每次提交一个请求，`answers` 按题目 `id` 填写选项 `value` 数组，自填内容用 `customId ?? id` 对应的单元素数组。仅当 `skip` 为 `decline` 时可提交 `{ key, action: "skip", requestId }`。为 `local` 时仅在本地隐藏，为 `none` 时不可跳过。遇到 `question_stale` 时刷新详情，投递结果不明时按 `requestId` 查询回执，避免重复发送。

每次写入都使用完整会话 ID。HTTP 错误里的 `error.code` 用于客户端判断错误类型，响应的 `requestId` 用于定位网络请求。提交消息时由调用方提供的 `requestId` 标识一次业务操作，可跨网络请求核对。Claude 项目目录中出现同一个原生 UUID 对应多个有效记录时，目录会报告 `source_identity_conflict`，冲突会话的读取和发送会被拒绝。

### 多租户权限锁、隐藏会话、云原生存储与同域子路径反代（RFC-1 / 3 / 5 / 6）

- **只读 Fork 与不可突破权限锁（RFC-1）**：`HubSessionAction`（及 `PluginSessionAction`）新增 `'fork-readonly'` 动作。多租户调用方即使没有原会话的 `reply` 权限，只要策略允许 `'fork-readonly'`，即可调用 `POST /api/sessions/:id/fork` 派生只读分叉并由服务端持久化不可突破的 **`maxPermissionMode`** 权限上限锁；在 `POST /api/sessions` / `POST /api/sessions/:id/fork` 显式传入 `maxPermissionMode` 同样写入持久上限锁。后续发送、再 Fork 或原生审批一旦尝试突破该上限（或尝试传入 `maxPermissionMode: null` 解锁），服务端统一拒绝并返回 **`403 permission_locked`**；发送时省略 `permissionMode` 则自动按锁定上限补齐。
- **临时 / 隐藏会话与委托访问（RFC-3）**：`POST /api/sessions` 与 `POST /api/sessions/:id/fork` 支持 `visibility: 'hidden'`、`ephemeral: true` 与 `delegatedOwnerId`（受租户权限约束：普通用户不可伪造他人 ID，仅可在只读 Fork 场景下使用）。`visibility: 'hidden'` 会话默认从 `GET /api/sessions`（与 `POST /api/sessions/refresh`）目录中过滤，仅当传入 `?includeHidden=true` 时按当前租户权限可见（SDK 对应 `client.list({ includeHidden: true })` / `client.refreshCatalog({ includeHidden: true })`）。
- **可插拔异步存储、PostgreSQL 后端与跨实例事件总线（RFC-5 Phase 1 + 2）**：未配置外部数据库时默认零配置使用本地 `node:sqlite` 与进程内 `HubEventBus`。设置 **`PIER_DATABASE_URL`**（可选 **`PIER_DATABASE_SCHEMA`** 默认 `public`，可选 **`PIER_DATABASE_SSL`** 支持 `disable` / `require` / `verify-ca` / `verify-full` / `no-verify`）或在嵌入式 `await createPierHub({ databaseUrl | database | storage })` 中传入 `createPostgresHubStorage(...)`（支持 `password: async () => token` 动态短期凭证回调与外部 `pg.Pool` 复用）后，Hub 在启动阶段执行幂等 `pier_schema_migrations` 迁移并将 **`DevicesStore`**、**`SendJournal`** 与 **`EventStore`** 持久化至 PostgreSQL（配置非法、建连或迁移失败时 Fail-Fast 显式报错，严禁静默降级回 SQLite；`/readyz` 同步探测所配存储连通性），同时向插件透传受控 `PierPluginServerHost.database`（官方插件 `matters` / `cron` / `usage` 自动建表迁移至 PostgreSQL，未配置时保持原本地 SQLite），并启用基于 **`PG LISTEN/NOTIFY`**（支持自动重连与回声去重）的 `HubEventBus` 跨副本事件广播。
- **同域子路径反代与 `hubOrigin` 路径前缀（RFC-6）**：设备入网 `hubOrigin` 支持路径前缀（例如 `https://host.example/pier-hub`），采集节点自动在前缀下连接 `/api/device-link` 与 `/api/device-stream`。当反代剥离路径前缀转发至 `/api/*` 时，通过环境变量 **`PIER_PUBLIC_BASE_PATH`**（或 `createPierHub` / `buildServer` 选项 **`publicBasePath`**）配置外部路径前缀，使 `pier_assets` Cookie 的 `Path` 自动设为 `<basePath>/api/plugins/`；如需动态信任反代注入的 `X-Forwarded-Prefix` 与 `X-Forwarded-Proto`（在 TLS 终止反代后自动附加 `; Secure`），需显式开启 **`PIER_TRUST_FORWARDED_PREFIX=true`**（或 **`trustForwardedPrefix: true`**，默认 `false`），非法或危险前缀值会被自动忽略并安全回退至静态配置。

### 嵌入式 SDK 原语与官方 Vite 插件（`@ai-pier/sdk/vite` / `@ai-pier/react` / `@ai-pier/vue`）

- **`@ai-pier/sdk/vite`**：导出 `pierHtmlRuntime(options?)`（别名 `pierHtmlRuntimePlugin`）、`createPierProxyConfig(proxy)` 与 `resolveHtmlRuntimeAssetsUrl({ base, outDir })`。支持 `outDir`（默认 `'pier-html'`）、`base`、`proxy`（URL 字符串或 `{ target, prefix, stripPrefix, changeOrigin, ws, secure, headers, preview, rewrite }`）、`styles`（`'react' | 'vue' | false`）、`themeTokens` / `darkThemeTokens`、`assetsDir`，并提供虚拟模块 `virtual:ai-pier/runtime` 与 `virtual:ai-pier/styles.css`；dev/preview 自动挂载严格 CSP 的 QuickJS 沙箱资产，build 自动发射产物。
- **`@ai-pier/react` & `@ai-pier/vue` 对称嵌入式原语**：统一支持 `client` / `hubOrigin` / `token` / `fetch` / `theme`（`'light' | 'dark'`）/ `locale`（`'zh' | 'en'`）：
  - `PierAttentionList`（`GET /api/attention` + `SharedEventStream` 含插件事件刷新、点击定位、去处理、忽略与恢复）；
  - `PierDevicesPanel`（Hub/Node 设备列表、在线与能力徽标、一键配对码与复制接入命令、重命名/撤销/清理离线）；
  - `PierNewSessionDialog`（跨设备选机/运行时/目录/通道/模型/权限模式含 `maxPermissionMode` 上限/首条消息）；
  - `PierShareDialog`（密码分享链接创建/改密/撤销 + `SessionGrant` 免密能力令牌签发与撤销）；
  - `PierForkDialog`（普通 Fork 与只读 Fork 模式切换、`readOnlyOnly` 强制只读与不可突破 `maxPermissionMode` 锁定提示、`visibility` / `ephemeral` / `delegatedOwnerId`）。

## 订阅事件

```ts
const stop = client.subscribe(
  (event) => {
    console.log(event.cursor, event.sessionId, event.type, event.activity?.state);
  },
  {
    after: lastProcessedCursor,
    onReady: (_cursor, reset) => {
      if (reset) reloadSnapshot();
    },
  },
);
```

首次订阅可省略 `after`，指定 `session` 可只订阅一段会话。处理事件后保存同一服务的游标，退出时调用 `stop()`。CLI 可从指定游标开始观察同一会话。

```sh
pier events --session "$SESSION_ID" --after 42
```

`GET /api/events` 使用 `Accept: text/event-stream`。首次收到 `ready` 后读目录或详情。事件携带会话 ID、游标、类型及必要状态，正文可从详情或实时接口获取。SDK 重连使用 `Last-Event-ID`。SQLite 保留最近 20,000 条通知，超出窗口后收到 `reset` 并重新读取快照。事件始终按当前项目范围过滤。

`source: native` 标识原生运行时发来的轮次或条目事件，`source: snapshot` 表示通过原生快照对账确认的变化。增量粒度取决于来源。没有发布或保存的中间状态无法重放。
