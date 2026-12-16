# 从零安装与代码示例 — 快速启动 AI Pier

[English](./README.md) · **简体中文** · [返回项目首页](../README.zh-CN.md)

AI Pier 将**开放能力底座**与**内置 Web 样板间**彻底解耦。无需克隆本仓库，最快 1 分钟即可在 Mac 或 Linux（含远程 SSH 开发机）启动真实工作区。

## 0. 从零安装与启动（最快 1 分钟开箱）

### 方式 1：复制给你的 Agent（最省心，推荐）

直接把下面这段话发给本机的 **Claude Code / Codex / Antigravity**，让 Agent 全自动完成安装与校验：

```text
请在本机运行 `npx -y @ai-pier/setup --json` 安装并启动 AI Pier（自动准备 Node 24、探测本机 Agent 运行时、装齐推荐官方插件与 Skill 并启动后台服务）。
读取输出的 JSON 后回复我：
1. 如果 `isSsh` 为 true，请直接把 `access.sshForwardCommand`、`access.ideAutoForwardHint` 和 `access.loginUrl` 发给我（提醒我：若在 VS Code / Cursor / Antigravity Remote-SSH 中，4477 通常会自动转发，直接点开登录链接即可）；
2. 如果 `isSsh` 为 false，请直接把 `access.loginUrl` 发给我打开工作台；
3. 如果 `warnings` 非空，简短列出需要我关注的项目。
```

### 方式 2：终端 1 行开箱

兼容 **Node.js 18+**，无需先用 `nvm` 切 Node 24，也无需手敲多条命令：

```sh
# 自动准备 Node 24、探测本机运行时、安装推荐官方插件与 Skill，并启动后台服务
npx -y @ai-pier/setup

# 只需要核心底座（跳过推荐官方插件）
npx -y @ai-pier/setup --minimal
```

> **SSH 远程开发机**：无需记忆或手拼端口转发命令。`@ai-pier/setup` 会自动识别 SSH 环境、切入无头模式并打印可直接复制执行的真实 `ssh -N -L ...` 命令与 10 分钟一次性登录链接；如果你在 VS Code / Cursor / Antigravity Remote-SSH 中，4477 端口通常会自动转发，直接打开链接即可。
>
> **接入第二台机器或手机直连**：在常开中心机运行 `pier expose tailscale`（个人零服务器，免端口转发）或 `pier pair-code --origin https://pier.example`，在第二台机器粘贴输出的 1 行命令即可入网（新机器可直接用 `npx -y @ai-pier/setup --hub <ORIGIN> --pair <CODE>` 零前置一步入网）。详见[多设备配对指南](../docs/multi-device.md)与[零服务器 Tailscale 方案](../docs/zero-server-tailscale.md)。

## 1. 零依赖浏览器交互样板间（`/examples/`）

启动本地服务后访问 `http://127.0.0.1:4477/examples/`，无需配置任何原生运行时，即可在纯内存模拟环境下体验全部三大范式：

- **跨设备 `@session` 上下文直供与多会话工作台（Console）**：演示在 Mac 的 Codex 里直接 `@` Linux 开发机的 Agy App 会话传递排查上下文、点击芯片侧滑穿透预览，以及待介入分流、可展开工作步骤、QuickJS 沙箱 HTML 看板与断线补读。
- **全会话网状协作（Mesh）**：交互式拓扑画布、实时 `session_read` 摘要浮层与一键跨设备交叉 Review 演练。
- **千级会话工作台（Console）**：待介入/运行中注意力分流、可展开工作步骤、互动卡片、QuickJS 沙箱 HTML 看板与断线重连补读。

## 2. 可运行的 TypeScript SDK 代码示例

以下脚本可直接运行在 Node.js `>= 24.12`（原生运行 `.ts`）下，连接你本机或已配对的汇总中心：

| 目录                                                              | 协作范式         | 演示原语                                                                              | 运行方式                                                                                                  |
| ----------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [`cross-device-context/`](./cross-device-context/README.zh-CN.md) | 跨设备上下文直供 | `workspaceDevices`、`findWorkspaceSessions`、`send(..., { mentions })`、`subscribe`   | `node examples/cross-device-context/handoff-context.ts --from <源会话> --to <目标会话> --prompt "<指令>"` |
| [`mesh-review/`](./mesh-review/README.md)                         | 全会话网状协作   | `findWorkspaceSessions`、`readWorkspaceConversation`、`callAgentTool('session_send')` | `node examples/mesh-review/cross-review.ts --query "<关键词>" --reviewer <sessionId>`                     |
| [`session-share/`](./session-share/README.md)                     | 单会话密码分享   | `createSessionShare`、`shareStatus`、`loginShare`、隔离 `read`、`revokeSessionShare`  | `node examples/session-share/share-session.ts --session <sessionId>`                                      |

> `examples/` 中的全部 TypeScript 脚本均纳入 `pnpm typecheck` 持续校验，确保示例代码始终与 `@ai-pier/sdk` 真实类型一致。

## 3. 进阶参考：手动安装 `@ai-pier/cli`

若本机已有 Node.js `>= 24.12` 且希望分步手动安装（而非使用 1 行 `@ai-pier/setup`）：

```sh
npm install -g @ai-pier/cli
pier runtime add codex claude agy-app
pier plugin add matters terminal preview   # 可选：按需安装推荐官方插件
pier skill install --target all            # 可选：同步内置 Agent Skill
pier connect --restart && pier doctor
pier open --print
```

- 之后新增运行时或插件时，执行 `pier connect --restart` 无损重载后台服务（保留既有配对）。
- `agy-app` 需本机或桌面端开启对应 Sidecar 才能读写活跃会话。
- 更多参数（`--runtimes`、`--plugins`、`--registry`、`--dry-run --json` 与离线 `install.sh`）见 [`packages/setup/README.md`](../packages/setup/README.md)。
