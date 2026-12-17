# 多设备集中聚合与配对

[English](./multi-device.en.md) · **简体中文** · [返回项目首页](../README.zh-CN.md) · [SDK 与 MCP](../packages/sdk/README.zh-CN.md)

把一台常开的机器作为**汇总中心（Hub）**，其他 Mac / Linux 开发机作为**采集节点（Node）**主动连接中心。配对后可在同一个界面与 CLI 中统一检索、读取、续聊及跨设备 `@session` 提及，同时每段原生会话仍归属原设备。

> **个人用户无服务器推荐**：没有云服务器或公网 IP？直接用 Tailscale Serve 零配置搭建私有受信任 HTTPS 汇总中心（一条 `pier expose tailscale` 搞定，手机也能免端口转发直连），详见[零服务器多设备集中方案（Tailscale Serve）](./zero-server-tailscale.md)。

## 更省心：直接把配对指令交给两台机器的 Agent

**第 1 步 · 发给中心机的 Agent：**

```text
请帮我运行 `pier expose tailscale`（如果已有公网或内网 HTTPS 入口则运行 `pier pair-code --origin https://你的域名`），并把可直接复制的 1 行节点入网命令发给我。
```

**第 2 步 · 发给节点机的 Agent：**

```text
请运行 `npx -y @ai-pier/setup --hub <中心地址> --pair <短配对码> --json` 把这台机器接入我的 AI Pier 汇总中心，并用 `pier status` 确认在线状态。
```

| 角色         | 需要做什么                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| **汇总中心** | 确保 Pier 运行在可访问的 HTTPS 入口后，签发 10 分钟一次性短配对码。                                    |
| **采集节点** | 执行 1 行 `npx -y @ai-pier/setup --hub ... --pair <CODE>`（即使还没装 Node 24 或 Pier 也能一步入网）。 |

## 1. 在中心机签发短配对码

如果你还没有 HTTPS 入口，个人多机直接走 Tailscale；已有自建/企业 HTTPS 入口（把请求转发到本机 `127.0.0.1:4477`，支持 `/api/device-link` 与 `/api/device-stream` 的 WebSocket 升级且不缓冲 `/api/events` SSE；同时支持根域名 `https://pier.example` 或干净的路径前缀反代 `https://host.example/pier-hub`）时，执行 `pier pair-code`：

```sh
# 方式 A：个人零服务器（Tailscale）— 自动暴露私有 HTTPS 并生成短配对码
pier expose tailscale

# 方式 B：已有 HTTPS 入口 — 签发 10 分钟一次性短配对码与接入命令
pier pair-code --origin https://pier.example
```

> 若 HTTPS 入口使用自签名证书，启动中心前将 `PIER_PUBLIC_CERT` 设为入口 PEM 证书绝对路径，签发命令会自动附带 `--pin <证书指纹>`；使用受信任 CA 或 Tailscale 时无需配置。

## 2. 在节点机 1 行入网

在另一台 Mac 或 Linux 开发机直接运行中心机输出的接入信息。**推荐用 `@ai-pier/setup`**，即使节点机还没装 Node 24、Pier CLI 或运行时插件，也能一步装好并在后台常驻入网：

```sh
# 推荐：新机器零前置环境 1 行安装并入网（可选附带 --pin <证书指纹> / --name <设备名>）
npx -y @ai-pier/setup --hub https://pier.example --pair <CODE>

# 若目标机已经安装好 @ai-pier/cli，也可以直接连
pier connect --hub https://pier.example --pair <CODE>
```

完成后可用 `pier status` 确认 `role: "node"` 且 `hub.connection: "connected"`。

## 3. 核验多机在线与跨设备协作

```sh
# 在中心机或任意已配对节点执行（从源码仓库运行时改用 pnpm pier）
pier workspace-devices
pier find --workspace --device "$DEVICE_ID" --agent codex "周报"
pier read --workspace "$SESSION_ID"
```

1. 回到汇总中心 Web 界面，在「设备」面板确认节点显示「在线」，并可在会话列表按「来源设备」筛选。
2. 点击「新建」可直接选择在线远程节点创建协作会话（自动挂载 Pier MCP），或在任意会话敲 `@` 跨设备提及另一台机器的会话传递上下文，详见[跨设备上下文直供示例](../examples/cross-device-context/README.zh-CN.md)。
3. 同一个工作区也可通过 MCP 的 `workspace_devices`、`sessions_find`、`session_read` 与 `session_send`（支持跨设备传图 `imagePaths`）查询与协同。

## 离线、恢复与移除

| 情况                 | 在中心看到什么                                           | 可以怎么做                                                                 |
| -------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------- |
| 节点离线             | 目录仍显示最近一次上报的会话。已打开的会话保留已读内容。 | 恢复节点连接后读取新内容或发送。                                           |
| 某个原生来源采集异常 | 已发布的目录标记为历史快照。                             | 在源设备执行 `pier doctor`，检查已加载的运行时、项目范围和来源错误。       |
| 投递前发现离线       | 请求返回 `device_offline`。                              | 节点在线后，再从会话发起发送。                                             |
| 发送期间连接断开     | 投递结果可能为 `delivery_unknown`。                      | 等待 Web 核对原操作回执。调用方用同一个 `requestId` 查记录，再检查原会话。 |

- **节点侧优雅退出/解绑**：运行 `pier disconnect --stop`。
- **中心侧撤销设备**：在中心「设备」面板移除节点或执行 `pier revoke-device <deviceId>`；节点解绑后可随时加入其他工作区。

## 其他配对方式（高级参考）

- **Web 界面配对**：在中心网页「设备」生成一次性链接或短码；在节点网页「设备 → 加入已有工作区」粘贴。
- **SSO / 服务 Token 免配对码直连**：企业平台托管 Hub 可直接执行 `npx -y @ai-pier/setup --hub https://pier.example --token <TOKEN>`（或 `pier connect --hub ... --auth-command "<cmd>"`）。
- **完整 `pier://pair` 邀请链接**：仍兼容 `pier invite-device --origin https://pier.example` 与 `pier connect --invitation <link>`。

## 目录、历史和权限归属

- 设备在私有状态目录保存稳定的设备 ID。中心将它与原生会话 ID 组合寻址，因此两台机器上的同名会话或相同原生 ID 可以区分。
- 中心持久化设备身份、最近一次完整的目录快照及事件游标。链路恢复后从确认过的游标继续。超过保留窗口时，节点发布新基线，中心据此通知客户端重读源详情。
- 读取、续聊、审批和中断到原设备执行。中心保存请求 ID 与转发路由，原设备保存操作结果。原生项目目录、会话占用、模型和权限限制继续适用。[运行时扩展](./runtime-extensions.md)
- 每台节点各有配对凭证。中心保存凭证哈希，节点的本机状态目录包含自己的凭证。设备链路使用 WebSocket 和 JSON-RPC。浏览器用 SSE 接收会话事件。

## 跨设备读取大型会话

节点和中心在每次连接时协商 `chunkedRpc`。双方支持时，超过 1 MiB 的 JSON-RPC 响应按序分片，单次上限为 64 MiB（按完整响应的 UTF-8 字节数计算）。每条连接的发送和接收各有 128 MiB 的分片缓冲额度。首片到达后 60 秒内未收齐会返回 `504 rpc_chunk_timeout` 并释放该请求的缓冲区。

升级节点后，即使中心尚未升级，节点也会在发送前检查大小。未协商分片时，响应上限为 8 MiB。超过适用上限会返回 `413 payload_too_large`。可用 `GET /api/sessions/:id?toolBodies=on-demand` 按需加载工具正文，或用 `?turns=2`（SDK 的 `recentTurns`）读取最近两轮。旧节点仍需升级，才能保护它发出的响应。

## 生产托管、同域子路径反代与 SQLite WAL 运维

通过 `Dockerfile.hub` 或嵌入式 `@ai-pier/hub` 部署托管汇总中心时，建议遵循以下生产实践（完整配置示例见 [`packages/hub/README.md`](../packages/hub/README.md)）：

- **完整同域子路径反代支持（`hubOrigin` 路径前缀 + Cookie 自动适配，RFC-6）**：
  - 当汇总中心挂载在同域子路径下（例如反代将 `https://host.example/pier-hub/api/*` 剥离前缀转发到 Hub 的 `/api/*`），设备入网的 `hubOrigin` 原生支持携带路径前缀：
    ```sh
    pier pair-code --origin https://host.example/pier-hub
    npx -y @ai-pier/setup --hub https://host.example/pier-hub --pair <CODE>
    # 或已装 CLI 时：pier connect --hub https://host.example/pier-hub --pair <CODE>
    ```
    节点会自动在 `<prefix>/api/device-link` 与 `<prefix>/api/device-stream` 上建立控制与数据流 WSS 隧道。
  - Hub 侧请设置环境变量 **`PIER_PUBLIC_BASE_PATH=/pier-hub`**（嵌入式使用 `createPierHub({ publicBasePath: '/pier-hub' })`），使插件资源短时 Cookie `pier_assets` 自动输出 `Path=/pier-hub/api/plugins/`，避免同域子路径下插件脚本与样式鉴权失败。
  - 若反代动态注入 `X-Forwarded-Prefix` 与 `X-Forwarded-Proto`，可显式开启 **`PIER_TRUST_FORWARDED_PREFIX=true`**（或 `createPierHub({ trustForwardedPrefix: true })`，默认关闭 `false`），Hub 会自动校验前缀合法性（非法值安全回退至静态配置）并在 `X-Forwarded-Proto: https` 时为 `pier_assets` 自动附加 `; Secure`。
- **健康探针与插件诊断**：服务暴露只读无鉴权探针 `GET /healthz`（进程存活与版本号）和 `GET /readyz`（检查核心 SQLite 存储就绪状态，停机排空或存储不可用时返回 `503`）。`Dockerfile.hub` 已内置基于 `/healthz` 的 `HEALTHCHECK`。管理员可通过 `GET /api/plugins/diagnostics` 核查已加载插件与被隔离的单插件启动异常。
- **配置化插件与 Webhook 安全头白名单**：默认加载 0 插件；构建镜像时可通过 `--build-arg PIER_PLUGINS=@ai-pier/plugin-matters`（或任意组合的 8 大官方 `@ai-pier/plugin-*` 包）预装并在运行期通过 `-e PIER_PLUGINS=...` 按需启用。如需将灰度泳道或链路追踪头透传至同步鉴权 Webhook，可通过 `PIER_WEBHOOK_FORWARD_HEADERS` 指定白名单（系统硬编码屏蔽 `authorization`、`cookie`、`host`、`content-length`、`transfer-encoding`、`connection`、`x-forwarded-*` 及 `x-pier-*` 等敏感头）。
- **优雅停机与 SQLite WAL Checkpoint**：将 `PIER_STATE_DIR`（默认 `/data/state`）挂载到单写者本地块存储（避免 NFS/SMB 多写者共享 WAL）。`Dockerfile.hub` 直接以 PID 1 运行 `pier serve`，收到 `SIGTERM` / `SIGINT` 后 `/readyz` 立即切为 `503`，关闭活跃连接并对 `devices.sqlite`、`journal.sqlite`、`events.sqlite` 执行 `PRAGMA wal_checkpoint(TRUNCATE)` 后干净退出（Kubernetes 建议设置 `terminationGracePeriodSeconds >= 30`）。
- **在线热备份**：运行期间切勿直接 `cp` 活跃 `.sqlite` 文件（未 checkpoint 的 `.sqlite-wal` 会导致副本损坏），应使用 SQLite 在线备份命令生成一致性快照：

```sh
for db in devices.sqlite journal.sqlite events.sqlite; do
  [ -f "/data/state/$db" ] && sqlite3 "/data/state/$db" ".timeout 5000" ".backup '/backups/$db'"
done
```
