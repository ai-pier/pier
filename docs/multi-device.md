# 连接两台设备

[English](./multi-device.en.md) · **简体中文** · [返回项目首页](../README.zh-CN.md) · [SDK 与 MCP](../packages/sdk/README.zh-CN.md)

把一台常开的机器作为**汇总中心**。另一台机器作为**采集节点**主动连接中心。之后可在同一个列表筛选两台机器的会话，读取历史并在原设备续聊。

> **个人用户无服务器推荐**：没有云服务器或公网 IP？可直接用 Tailscale Serve 零配置搭建私有受信任 HTTPS 汇总中心（一条 `pier expose tailscale` 搞定），详见 [零服务器多设备集中方案（Tailscale Serve）](./zero-server-tailscale.md)。

| 你在哪台机器 | 需要做什么                                                                          |
| ------------ | ----------------------------------------------------------------------------------- |
| 汇总中心     | 运行 Pier，准备 HTTPS 入口，并生成一次性设备配对链接。                              |
| 采集节点     | 运行 Pier，粘贴链接加入。在这台机器上安装对应运行时扩展，并登录想共享的原生 Agent。 |

## 1. 启动中心并生成配对链接

1. 从[源码启动](../README.md#快速开始)或使用[安装包](../packages/setup/README.md)。首次提示配对时，直接按回车。
2. 为中心准备一个采集节点可以访问的 HTTPS 地址。Pier 默认监听本机 `127.0.0.1:4477`。HTTPS 代理需要把请求转到这个地址，支持 `/api/device-link` 与 `/api/device-stream` 的 WebSocket 升级，并将 SSE 响应持续传给浏览器。支持根域名（如 `https://pier.example`）或干净的路径前缀反代地址（如 `https://host.example/pier-hub`，反代剥离前缀后转发到上游根路径；拒绝 `..`、双斜杠 `//`、query 与 hash）。
3. 打开中心网页，在「设备」中填写这个 HTTPS 地址，点击「生成设备配对链接」并复制。链接在 10 分钟内有效，包含一次性配对凭证。

若 HTTPS 入口使用自签名证书，在启动中心前把 `PIER_PUBLIC_CERT` 设为入口 PEM 证书的绝对路径。新生成的链接会带公钥指纹，节点据此验证中心。入口公钥更换后需重新配对。使用受信任的 CA 证书时可省略该配置。

## 2. 在节点上加入

在另一台机器启动 Pier。看到首次配对提示时，粘贴中心链接并回车。若服务已经运行，也可以在节点网页的「设备」中把链接粘贴到「加入已有工作区」。

也可以在已运行的两台机器上用 CLI 配对。先在中心运行以下命令并复制输出里的 `link`。

```sh
pnpm pier invite-device --origin https://pier.example
```

在节点运行以下命令。粘贴链接后按回车，再按 `Ctrl+D` 提交。

```sh
pnpm pier join
```

已安装 CLI 的环境可直接使用 `pier`，替代示例中的 `pnpm pier`。

## 3. 确认会话来自正确的设备

1. 回到汇总中心，在「设备」中确认节点显示「在线」。
2. 在会话列表的「来源设备」里选中该节点。确认能找到一段在节点上打开过的会话，并读到里面的历史。
3. 选择一段可续聊的测试会话发送消息。到节点的原生客户端确认它写入了原会话，再回中心看回复和执行状态。

打开「新建」，可选本机或支持协作新建的在线节点。在远程节点上创建时会接入 Pier MCP。也可以在任意会话直接通过 `@` 提及另一台设备上的会话传递上下文。[跨设备上下文直供示例](../examples/cross-device-context/README.zh-CN.md)

## 按设备搜索

从中心或任一已配对的节点执行。先从设备清单取完整的 `DEVICE_ID`，再从匹配结果取完整的 `SESSION_ID`。

```sh
pnpm pier workspace-devices
pnpm pier find --workspace --device "$DEVICE_ID" --agent codex "周报"
pnpm pier read --workspace "$SESSION_ID"
```

同一个工作区也可通过 MCP 的 `workspace_devices`、`sessions_find` 和 `session_read` 查询。搜索覆盖标题、项目路径、Agent、设备、完整会话 ID 和原生会话 ID。省略关键词会列出最近会话。用 `nextCursor` 读下一页时沿用同一检索条件。设备端与中心需支持相应查询。

## 离线、恢复与移除

| 情况                 | 在中心看到什么                                           | 可以怎么做                                                                 |
| -------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------- |
| 节点离线             | 目录仍显示最近一次上报的会话。已打开的会话保留已读内容。 | 恢复节点连接后读取新内容或发送。                                           |
| 某个原生来源采集异常 | 已发布的目录标记为历史快照。                             | 在源设备执行 `pier doctor`，检查已加载的运行时、项目范围和来源错误。       |
| 投递前发现离线       | 请求返回 `device_offline`。                              | 节点在线后，再从会话发起发送。                                             |
| 发送期间连接断开     | 投递结果可能为 `delivery_unknown`。                      | 等待 Web 核对原操作回执。调用方用同一个 `requestId` 查记录，再检查原会话。 |

需要移除时，在中心「设备」中撤销节点的配对。节点显示「配对已被中心移除」后，可点「解除本机配对」，再加入其他工作区。重启会沿用已有配对。中心由用户选定，需与节点及 HTTPS 代理一起保持运行。

## 目录、历史和权限归属

- 设备在私有状态目录保存稳定的设备 ID。中心将它与原生会话 ID 组合寻址，因此两台机器上的同名会话或相同原生 ID 可以区分。
- 中心持久化设备身份、最近一次完整的目录快照及事件游标。链路恢复后从确认过的游标继续。超过保留窗口时，节点发布新基线，中心据此通知客户端重读源详情。
- 读取、续聊、审批和中断到原设备执行。中心保存请求 ID 与转发路由，原设备保存操作结果。原生项目目录、会话占用、模型和权限限制继续适用。[运行时扩展](runtime-extensions.md)
- 每台节点各有配对凭证。中心保存凭证哈希，节点的本机状态目录包含自己的凭证。设备链路使用 WebSocket 和 JSON-RPC。浏览器用 SSE 接收会话事件。

## 生产托管与 SQLite WAL 运维

通过 `Dockerfile.hub` 部署托管汇总中心时，建议遵循以下生产实践（完整配置示例见 [`packages/hub/README.md`](../packages/hub/README.md)）：

- **健康探针**：服务暴露只读无鉴权探针 `GET /healthz`（进程存活与版本号）和 `GET /readyz`（检查核心 SQLite 存储就绪状态，停机排空或存储不可用时返回 `503`）。`Dockerfile.hub` 已内置基于 `/healthz` 的 `HEALTHCHECK`。
- **配置化插件与 Webhook 安全头白名单**：默认加载 0 插件；构建镜像时可通过 `--build-arg PIER_PLUGINS=@ai-pier/plugin-matters` 预装并在运行期通过 `-e PIER_PLUGINS=...` 按需启用。如需将灰度泳道或链路追踪头透传至同步鉴权 Webhook，可通过 `PIER_WEBHOOK_FORWARD_HEADERS` 指定白名单（系统硬编码屏蔽 `authorization`、`cookie`、`host`、`content-length`、`transfer-encoding`、`connection`、`x-forwarded-*` 及 `x-pier-*` 等敏感头）。
- **优雅停机与 SQLite WAL Checkpoint**：将 `PIER_STATE_DIR`（默认 `/data/state`）挂载到单写者本地块存储（避免 NFS/SMB 多写者共享 WAL）。`Dockerfile.hub` 直接以 PID 1 运行 `pier serve`，收到 `SIGTERM` / `SIGINT` 后 `/readyz` 立即切为 `503`，关闭活跃连接并对 `devices.sqlite`、`journal.sqlite`、`events.sqlite` 执行 `PRAGMA wal_checkpoint(TRUNCATE)` 后干净退出（Kubernetes 建议设置 `terminationGracePeriodSeconds >= 30`）。
- **在线热备份**：运行期间切勿直接 `cp` 活跃 `.sqlite` 文件（未 checkpoint 的 `.sqlite-wal` 会导致副本损坏），应使用 SQLite 在线备份命令生成一致性快照：

```sh
for db in devices.sqlite journal.sqlite events.sqlite; do
  [ -f "/data/state/$db" ] && sqlite3 "/data/state/$db" ".timeout 5000" ".backup '/backups/$db'"
done
```
