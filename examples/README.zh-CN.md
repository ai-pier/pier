# 示例合集 — 搭建你自己的 Agent 指挥作战平台

[English](./README.md) · **简体中文** · [返回项目首页](../README.zh-CN.md)

AI Pier 将**开放能力底座**与**内置 Web 样板间**彻底解耦。以下两类示例帮助你快速理解并二次开发：

## 0. 从零安装到双机启动（1 分钟开箱示例）

无需克隆本仓库即可在任意 Linux 开发机或 macOS 上直接启动真实工作区：

```sh
# 单机启动（Node.js >= 24.12；若默认是 Node 20/22 可先执行 `nvm install 24 && nvm use 24`，或使用 packages/setup/install.sh）
npm install -g @ai-pier/cli
pier runtime add codex claude agy-app
pier connect && pier doctor && pier open --print
# 若后台服务已先启动再注册扩展，执行 `pier connect --restart` 重启生效

# 接入第二台机器：在中心机生成短码并在目标机一键入网
pier pair-code --origin https://pier.example
# 在目标机器执行输出的一行命令：
# pier connect --hub https://pier.example --pair <短配对码> [--pin <证书指纹>]
```

> **远程 SSH 开发机打开提示**：在本地浏览器打开 `pier open --print` 输出的 `127.0.0.1` 链接前，请先转发 `4477` 端口（`ssh -N -L 4477:127.0.0.1:4477 <user>@<host>` 或在 IDE Remote-SSH 面板转发 `4477`）；`agy-app` 需本机或桌面端开启对应 Sidecar 才能读写活跃会话。
>
> **没有云服务器或反向代理？** 在常开中心机直接运行 `pier expose tailscale` 即可自动生成私有受信任 HTTPS 入口与接入命令（无需 `--origin` 或 `--pin`，用 `pier open --tailscale --print` 也无需端口转发），详见[零服务器多设备方案（Tailscale Serve）](../docs/zero-server-tailscale.md)。

## 1. 零依赖浏览器交互样板间（`/examples/`）

启动本地服务（`pier connect` 或 `pier start`）后访问 `http://127.0.0.1:4477/examples/`，无需配置任何原生运行时，即可在纯内存模拟环境下体验全部三大范式：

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
