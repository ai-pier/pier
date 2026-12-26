# 多设备集中聚合与配对

[English](./multi-device.en.md) · **简体中文** · [零服务器 Tailscale 方案](./zero-server-tailscale.md) · [工作台与 `@session`](./workspace.md) · [运行时扩展](./runtime-extensions.md) · [插件标准](./plugins.md)

**选一台常开机器作汇总中心（Hub），其他 Mac / Linux 开发机作采集节点（Node）1 行入网。** 配对后在同一界面与 CLI 统一检索、续聊、跨设备 `@session` 提及，同时每段原生会话仍由原设备本地执行。

| 组网模式                           | 适用场景                                    | 中心入口命令                                                                                |
| ---------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Tailscale 零服务器（个人推荐）** | 无云主机/公网 IP，手机与电脑随时直连        | `pier expose tailscale`（详见 [Tailscale 方案](./zero-server-tailscale.md)）                |
| **标准 HTTPS 反向代理**            | 已有域名或内网 HTTPS 入口（支持 WSS + SSE） | `pier pair-code --origin https://pier.example`                                              |
| **同域子路径反代（RFC-6）**        | 挂载在已有平台子路径如 `/pier-hub`          | `PIER_PUBLIC_BASE_PATH=/pier-hub` + `pier pair-code --origin https://host.example/pier-hub` |

![多设备全会话网状协作 Mesh 实景](./images/showcase-mesh.png)

_图 1：Mac 工作站、Linux 开发机与压测节点入网后在 Mesh 画布一屏互联，直接查看任意远端会话上下文或发起交叉 Review。_

![跨设备 @session 上下文直供实景](./images/showcase-context-handoff.png)

_图 2：在 Mac 会话里直接 `@` 远程 Linux 开发机上的会话，零复制粘贴传递排查结论，点击芯片在右侧穿透预览实时输出。_

---

## 1. 最省心：让两台机器的 Agent 自动配对

**第 1 步 · 发给中心机 Agent：**

```text
请运行 `pier expose tailscale`（若已有 HTTPS 入口则运行 `pier pair-code --origin https://你的域名`），把可直接复制的 1 行节点入网命令发给我。
```

**第 2 步 · 发给节点机 Agent：**

```text
请运行 `npx -y @ai-pier/setup --hub <中心地址> --pair <短配对码> --json` 把这台机器接入我的 AI Pier 汇总中心，并用 `pier status` 确认在线状态。
```

### 终端等价命令（2 步完成）

```sh
# 1. 中心机签发 10 分钟一次性短配对码（自签名证书需先设 PIER_PUBLIC_CERT 绝对路径以自动附带 --pin）
pier expose tailscale                         # 方式 A：个人零服务器
pier pair-code --origin https://pier.example  # 方式 B：已有 HTTPS 入口

# 2. 节点机 1 行入网（新机器零前置直接用 @ai-pier/setup；已装 CLI 可直接 pier connect）
npx -y @ai-pier/setup --hub https://pier.example --pair <CODE>
pier connect --hub https://pier.example --pair <CODE>
```

验证多机在线与跨设备检索：

```sh
pier status                 # 确认 role: "node" 且 hub.connection: "connected"
pier workspace-devices
pier find --workspace --device "$DEVICE_ID" --agent codex "周报"
pier read --workspace "$SESSION_ID"
```

- 在中心 Web「新建」可直接选在线远程节点创建协作会话（自动挂载 Pier MCP），或在任意会话敲 `@` 跨设备提及上下文；MCP 的 `session_send` 支持跨设备传图 `imagePaths`。
- 其他配对方式：Web「设备 → 加入已有工作区」、企业 SSO/Token 直连（`--token <TOKEN>` / `--auth-command "<cmd>"`）及 `pier://pair` 邀请链接。

---

## 2. 离线容错、归属边界与大响应分片

| 场景               | 中心行为                                              | 恢复方式                            |
| ------------------ | ----------------------------------------------------- | ----------------------------------- |
| **节点离线**       | 保留最近目录快照与已读内容，写入返回 `device_offline` | 恢复连接后按确认游标自动续传        |
| **发送中途断连**   | 返回 `delivery_unknown`（不盲目重试）                 | 按原 `requestId` 核对原回执后再决定 |
| **某原生来源异常** | 目录标记为历史快照                                    | 在源设备运行 `pier doctor` 排查     |

- **解绑与吊销**：节点执行 `pier disconnect --stop`；中心在「设备」面板移除或运行 `pier revoke-device <deviceId>`。每台节点持有独立凭证，中心只保存哈希；读取、续聊、审批与中断始终在原设备执行。
- **跨设备大响应分片（`chunkedRpc`）**：连接协商支持后，超过 1 MiB 的 JSON-RPC 响应自动分片，单次上限 64 MiB（按 UTF-8 大小计算，单向缓冲额度 128 MiB，60 秒未收齐返回 `504 rpc_chunk_timeout`）；未协商分片时上限 8 MiB（超限返回 `413 payload_too_large`），可用 `?toolBodies=on-demand` 或 `?turns=2`（SDK `recentTurns`）按需读取。

---

## 3. 生产托管、同域子路径反代与 SQLite WAL 运维

通过 `Dockerfile.hub` 或嵌入式 `@ai-pier/hub` 部署托管中心时（完整参数见 [`packages/hub/README.md`](../packages/hub/README.md)）：

- **同域子路径反代（RFC-6）**：`hubOrigin` 原生保留路径前缀（如 `https://host.example/pier-hub`），节点自动连至 `<prefix>/api/device-link` 与 `<prefix>/api/device-stream`。Hub 需配置 `PIER_PUBLIC_BASE_PATH=/pier-hub` 使插件短时 Cookie `pier_assets` 自动输出 `Path=/pier-hub/api/plugins/`；反代注入 `X-Forwarded-Prefix` / `X-Forwarded-Proto` 时可显式开启 `PIER_TRUST_FORWARDED_PREFIX=true`（默认 `false`）。
- **探针与诊断**：无鉴权 `GET /healthz`（存活）与 `GET /readyz`（SQLite 就绪，排空期返回 `503`）；管理员可通过 `GET /api/plugins/diagnostics` 核查插件加载状态。
- **按需插件与 Webhook 安全白名单**：默认加载 0 插件，可通过 `PIER_PLUGINS` 按需启用官方 `@ai-pier/plugin-*` 包；`PIER_WEBHOOK_FORWARD_HEADERS` 透传安全追踪头（硬编码屏蔽 `authorization`、`cookie`、`host`、`x-forwarded-*`、`x-pier-*` 等敏感头）。
- **优雅停机与热备份**：将 `PIER_STATE_DIR` 挂在单写者本地块存储（避免 NFS/SMB 共享 WAL）；`SIGTERM`/`SIGINT` 后 `/readyz` 切为 `503` 并执行 `PRAGMA wal_checkpoint(TRUNCATE)`（建议 K8s `terminationGracePeriodSeconds >= 30`）。运行期热备份切勿直接 `cp`，使用 SQLite 在线备份：

```sh
for db in devices.sqlite journal.sqlite events.sqlite; do
  [ -f "/data/state/$db" ] && sqlite3 "/data/state/$db" ".timeout 5000" ".backup '/backups/$db'"
done
```
