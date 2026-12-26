# 从零安装与代码示例 — 快速启动 AI Pier

[English](./README.md) · **简体中文** · [零入侵原理](../docs/zero-intrusion.md) · [工作台与 `@session`](../docs/workspace.md) · [事项最佳实践](../docs/matters.md) · [插件标准](../docs/plugins.md)

**无需克隆仓库，最快 1 分钟在 Mac 或 Linux（含远程 SSH 开发机）启动真实工作区。** AI Pier 将开放控制面底座与内置 Web 样板间解耦，不改原生配置，随时可退回原生终端。

| 启动方式                        | 适用场景                               | 入口                                              |
| ------------------------------- | -------------------------------------- | ------------------------------------------------- |
| **复制给 Agent 自动装（推荐）** | 零手敲命令，自动适配本机与 SSH 转发    | 粘贴下方提示词给 Claude Code / Codex / Agy        |
| **终端 1 行开箱**               | 兼容 Node 18+，自动准备 Node 24 与插件 | `npx -y @ai-pier/setup`（极简底座加 `--minimal`） |
| **零依赖交互样板间**            | 无原生运行时也能先体验 Console 与 Mesh | 启动后打开 `http://127.0.0.1:4477/examples/`      |

![高并发会话工作台与跨设备上下文直供实景](../docs/images/showcase-console.png)

_图 1：启动后即可在统一工作台管理千级原生会话，跨设备 `@session` 直供上下文、预览 HTML 看板并处理原生审批。_

---

## 1. 最快 1 分钟开箱

### 方式 1：直接发给本机 Agent（最省心）

把下面这段话发给 **Claude Code / Codex / Antigravity**，让它自动安装并把打开链接发给你：

```text
请在本机运行 `npx -y @ai-pier/setup --json` 安装并启动 AI Pier（自动准备 Node 24、探测本机 Agent 运行时、装齐推荐官方插件与 Skill 并启动后台服务）。
读取输出的 JSON 后回复我：
1. 如果 `isSsh` 为 true，请直接把 `access.sshForwardCommand`、`access.ideAutoForwardHint` 和 `access.loginUrl` 发给我（提醒我：若在 VS Code / Cursor / Antigravity Remote-SSH 中，4477 通常会自动转发，直接点开登录链接即可）；
2. 如果 `isSsh` 为 false，请直接把 `access.loginUrl` 发给我打开工作台；
3. 如果 `warnings` 非空，简短列出需要我关注的项目。
```

### 方式 2：终端 1 行命令

```sh
# 自动准备 Node 24、探测本机运行时、安装推荐官方插件与 Skill 并启动服务
npx -y @ai-pier/setup

# 只需要 0 插件核心底座
npx -y @ai-pier/setup --minimal
```

- **SSH 远程开发机**：自动识别 SSH 并输出可直接复制的 `ssh -N -L ...` 命令与 10 分钟一次性登录链接（Remote-SSH IDE 通常自动转发 `4477`）。
- **接入第二台机器或手机直连**：在中心机运行 `pier expose tailscale`（免服务器、免端口转发）或 `pier pair-code --origin https://pier.example`，新机器 1 行 `npx -y @ai-pier/setup --hub <ORIGIN> --pair <CODE>` 即可入网。详见 [多设备配对指南](../docs/multi-device.md) 与 [零服务器 Tailscale 方案](../docs/zero-server-tailscale.md)。

---

## 2. 零依赖浏览器样板间（`/examples/`）与可运行 SDK 示例

访问 `http://127.0.0.1:4477/examples/` 可在纯内存模拟环境下体验 **高并发会话工作台（Console）** 与 **全会话网状协作（Mesh）**。

以下 TypeScript SDK 脚本可直接用 Node.js `>= 24.12` 运行（并纳入 `pnpm typecheck` 持续校验）：

| 目录                                                              | 协作范式         | 演示原语                                                                              | 运行方式                                                                                                  |
| ----------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [`cross-device-context/`](./cross-device-context/README.zh-CN.md) | 跨设备上下文直供 | `workspaceDevices`、`findWorkspaceSessions`、`send(..., { mentions })`、`subscribe`   | `node examples/cross-device-context/handoff-context.ts --from <源会话> --to <目标会话> --prompt "<指令>"` |
| [`mesh-review/`](./mesh-review/README.md)                         | 全会话网状协作   | `findWorkspaceSessions`、`readWorkspaceConversation`、`callAgentTool('session_send')` | `node examples/mesh-review/cross-review.ts --query "<关键词>" --reviewer <sessionId>`                     |
| [`session-share/`](./session-share/README.md)                     | 单会话密码分享   | `createSessionShare`、`shareStatus`、`loginShare`、隔离 `read`、`revokeSessionShare`  | `node examples/session-share/share-session.ts --session <sessionId>`                                      |

---

## 3. 进阶参考：手动安装 `@ai-pier/cli`

若本机已有 Node.js `>= 24.12` 且希望分步安装：

```sh
npm install -g @ai-pier/cli
pier runtime add codex claude agy-app
pier plugin add matters terminal preview   # 可选：推荐官方插件
pier skill install --target all            # 可选：同步内置 Agent Skill
pier connect --restart && pier doctor
pier open --print
```

- 后续增删运行时或插件后，执行 `pier connect --restart` 无损重载后台服务（保留既有配对）。
- `agy-app` 需本机桌面端开启 Sidecar 桥接才能读写活跃会话。
- 完整安装参数（`--runtimes`、`--plugins`、`--registry`、`--dry-run --json` 与离线 `install.sh`）见 [`packages/setup/README.md`](../packages/setup/README.md)。

站内下一步：[零入侵原理](../docs/zero-intrusion.md) · [工作台与 `@session`](../docs/workspace.md) · [事项最佳实践](../docs/matters.md) · [多设备配对](../docs/multi-device.md)
