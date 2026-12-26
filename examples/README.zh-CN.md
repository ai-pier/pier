# 1 分钟开箱与代码示例 — 快速启动 AI Pier

[English](./README.md) · **简体中文** · [零入侵原理](../docs/zero-intrusion.md) · [事项最佳实践](../docs/matters.md) · [插件标准](../docs/plugins.md) · [多设备配对](../docs/multi-device.md)

**无需克隆仓库，最快 1 分钟在 Mac、Linux（含远程 SSH 开发机）与 Windows 上启动真实多设备工作台。** 把 Codex、Claude Code、Agy、Gemini、OpenCode 统一收口到一个入口，按「事项」并行派活、装齐 10 大官方插件，并可一句话切换 2.5D 游戏化模拟经营视角——全程零入侵原生配置，随时无感退回原终端。

## 一眼对比：单会话终端 vs AI Pier 开源工作台

| 维度               | 传统单会话终端 / IDE 侧栏                | AI Pier 开源工作台（`v0.16.35+`）                                                                                                                       |
| ------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **多线并行省精力** | 开七八个终端标签，人肉拷上下文、死盯进度 | **显著节省精力**：主控异步并发派活与合批验收，人不再反复切窗盯屏，只在卡点拍板与手机审批                                                                |
| **手机与多机**     | 离桌断联，SSH 断线进度失踪               | **手机直连 + 多机联邦**：局域网 HTTPS / Tailscale 零服务器直开，随时审批拍板                                                                            |
| **插件与自研**     | 能力写死在客户端里，想扩功能得 Fork      | **10 大官方插件开箱即用** + 两步零后端自研专属 WorkspaceView 插件                                                                                       |
| **游戏化视角**     | 纯列表堆叠，十几路并发难一眼看出瓶颈     | **可选 Pier World 2.5D 模拟经营**：默认关闭零开销，一句话秒开 / 换肤 / 关闭                                                                             |
| **零入侵与缓存**   | 壳工具偷偷塞框架 Prompt 击穿缓存         | **日常与 `organize` 严格 0 B 注入**，不修改原生配置文件、模型凭据与历史会话记录（可选同步独立 Skill，传 `--no-skill` 完全跳过），缓存命中 `95.1%–96.7%` |
| **开放底座**       | 封闭黑盒桌面壳，无法嵌入现有系统         | **HTTP / SSE / 16 核心 MCP / SDK / React 19 & Vue 3 / `@ai-pier/hub`** 全层可拆可嵌                                                                     |

---

## 1. 最快 1 分钟开箱

### 方式 1：直接复制给你的 Agent（最省心，推荐）

把下面这段话直接发给 **Claude Code / Codex / Antigravity**，让它自动装好并把现成链接发给你：

```text
请在本机运行 `npx -y @ai-pier/setup --json` 安装并启动 AI Pier（自动准备隔离 Node 24、绝不改动默认 Node、不修改原生配置文件/模型凭据/历史会话记录，仅可选同步独立 Skill 文件，传 `--no-skill` 可完全跳过；探测本机 Agent 运行时、装齐推荐官方插件并启动后台服务）。
读取输出的 JSON 后回复我：
1. 如果 `isSsh` 为 true，请直接把 `access.sshForwardCommand`、`access.ideAutoForwardHint` 和 `access.loginUrl` 发给我（提醒我：若在 VS Code / Cursor / Antigravity Remote-SSH 中，4477 通常会自动转发，直接点开登录链接即可）；
2. 如果 `isSsh` 为 false，请直接把 `access.loginUrl` 发给我打开工作台；
3. 如果 `warnings` 非空，简短列出需要我关注的项目。
```

### 方式 2：终端 1 行命令（兼容 Node 18+，零 sudo）

```sh
# 自动准备隔离 Node 24、探测并注册本机运行时、装齐推荐官方插件与 Skill 并后台启动
npx -y @ai-pier/setup

# 只需要 0 插件极简底座
npx -y @ai-pier/setup --minimal
```

- **Windows（PowerShell 5.1+）**：运行 `irm https://raw.githubusercontent.com/ai-pier/pier/main/packages/setup/install.ps1 | iex`。
- **SSH 远程开发机**：自动识别 SSH 并打印可直接复制的 `ssh -N -L ...` 命令与 10 分钟一次性登录链接（Remote-SSH IDE 通常自动转发 `4477`）。
- **接入第二台机器或手机直连**：在中心机运行 `pier expose tailscale`（免服务器 HTTPS）或 `pier expose lan`（局域网一键 HTTPS 配对），第二台机器 1 行 `npx -y @ai-pier/setup --hub <ORIGIN> --pair <CODE>` 即可入网。详见 [多设备配对指南](../docs/multi-device.md) 与 [零服务器 Tailscale 方案](../docs/zero-server-tailscale.md)。

---

## 2. 装完 3 分钟怎么玩起来？（并行 + 插件 + 游戏化，看图照抄 1 句话）

一切直接跟主控说，无需背任何 CLI 命令。

### ① 并行 · 显著节省精力：多事项并发派活 + 手机离桌拍板

多线并行最大的收益是**把人从反复切窗口、手动拷上下文和死盯终端里彻底解放出来**——交给主控异步并发推进，你只在关键卡点拍板或用手机审批即可。从任意一条普通会话聊起，聊大了直接对主控说一句：

> `围绕这个项目建一个新事项，把当前会话升格为主控并沉淀共享记忆；后续交给你的独立任务都拆开派发给并行子会话执行，你负责验收核对后再统一向我汇报。`

![AI Pier 多事项并行侧栏、子会话状态与一键验收归档演示截图](../docs/images/matters-workspace-sidebar.png)

离开电脑时用手机浏览器直连工作台，随时看进展、点选审批与拍板决策，无需守在终端前。

> 延伸阅读：[事项、共享记忆与主控最佳实践](../docs/matters.md) · [多设备与手机直连](../docs/multi-device.md)

### ② 插件 · 10 大官方插件 + 两步让 Agent 造你的专属插件

内置 10 大官方插件（`matters`、`terminal`、`preview`、`files`、`git`、`screen`、`cron`、`usage`、`notify`、`sync`）全部支持自然语言托管配置。直接对主控说一句：

> `帮我装齐常用官方插件，并设一个每天早上的轻量定时巡检，有异常回报主控、没异常静默记录。`

![统一会话工作台与跨设备右侧栏工具协同演示截图](../docs/images/showcase-console.png)

想把工作台改造成你的专属看板或 HUD？**两步纯前端零后端**：让 Agent 直接基于 `ctx.createSdkClient()` 与 `@ai-pier/react` / `@ai-pier/vue` HUD 原语生成插件，执行 `pier plugin add <路径>` 即刻生效。

- **团队/部门中心化部署 + 自动化提效周报**：团队使用 [`@ai-pier/hub`](../packages/hub/README.md) 集中部署（统一 SSO 登录、租户设备隔离与权限边界），结合 `matters` 共享记忆、`cron` 定时任务与 `usage` 多通道用量统计，即可按周自动汇总并沉淀团队提效周报与研发进展，告别手工催报与凑周报。例如直接对主控说一句（严格限定当前授权工作区范围）：
  > `帮我设一个每周五 17:30 的 cron 定时任务，仅汇总我当前授权工作区内活跃事项的共享记忆进展与本周 usage 用量统计，输出一份 Markdown 提效周报并推送通知卡片。`

> 延伸阅读：[PierPlugin v1 与 10 大官方插件](../docs/plugins.md) · [团队中心化 Hub](../packages/hub/README.md) · [工作台与 `@session`](../docs/workspace.md)

### ③ 游戏化 · Pier World 2.5D 模拟经营工作台（可选官方插件，默认关闭零开销）

想用更直观的俯视视角掌控十几路并行任务？可选官方插件 **Pier World（`@ai-pier/plugin-world`）** 默认关闭零后台开销，随时一句话切换：

- 秒开：`帮我打开 Pier World`
- 换肤：`帮我把 Pier World 换成海上方舟皮肤`（支持赛博工坊 / 晴日咖啡农场 / 海上方舟等主题）
- 关闭：`帮我关掉 Pier World`（零残留切回原生两栏工作台）

![原生严肃两栏事项工作台 vs Pier World 2.5D 模拟经营像素世界对比](../docs/images/plugins-matters-vs-world.png)

---

## 3. 零入侵架构与 `v0.16.35+` 百倍性能基线

AI Pier 把调度状态机、共享记忆与事件监听全部沉在本地 Daemon 与独立 SQLite 控制面中，原生目录与模型上下文保持纯净：

![架构原理对比图：传统劫持包装壳 vs AI Pier 零入侵控制面](../docs/images/zero-intrusion-compare.png)

`v0.16.35+` 长跑多会话真机实测基线：

| 观测指标            | 优化前基线                          | `v0.16.35+` 实测           | 提升幅度 / 说明                                    |
| ------------------- | ----------------------------------- | -------------------------- | -------------------------------------------------- |
| **空载 CPU**        | `121%`                              | **`0.47%`**                | **`-257×`**，事件驱动按需唤醒                      |
| **空载磁盘读 I/O**  | `314 MB/s`                          | **`0.64 MB/s`**            | **`-493×`**，消除轮询扫盘                          |
| **内存占用 VmRSS**  | `1,650+ MB`                         | **`378.6 MB`**             | **`-4.4×`**；`pier mcp` 零插件瘦身至 **`92.1 MB`** |
| **前端输入延迟**    | `localStorage` 同步扫键 `16,225` 次 | **`0` 次 / P95 `15.5 ms`** | 打字 0 丢字、0 卡顿                                |
| **Prompt 缓存命中** | 壳工具注入易击穿缓存                | **`95.1%–96.7%`**          | 日常与 `organize` 严格 0 B 注入                    |

> 完整原理见 [零入侵理念与控制面协作原理](../docs/zero-intrusion.md)。

---

## 4. 参考区：零依赖样板间（`/examples/`）与可运行 SDK 示例

启动服务后打开 `http://127.0.0.1:4477/examples/`，可在纯内存模拟环境下零配置体验 **高并发会话工作台（Console）** 与 **全会话网状协作（Mesh）**。

以下 TypeScript SDK 脚本可直接用 Node.js `>= 24.12` 运行（并纳入 `pnpm typecheck` 持续校验）：

| 目录                                                              | 协作范式         | 演示原语                                                                              | 运行方式                                                                                                  |
| ----------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [`cross-device-context/`](./cross-device-context/README.zh-CN.md) | 跨设备上下文直供 | `workspaceDevices`、`findWorkspaceSessions`、`send(..., { mentions })`、`subscribe`   | `node examples/cross-device-context/handoff-context.ts --from <源会话> --to <目标会话> --prompt "<指令>"` |
| [`mesh-review/`](./mesh-review/README.md)                         | 全会话网状协作   | `findWorkspaceSessions`、`readWorkspaceConversation`、`callAgentTool('session_send')` | `node examples/mesh-review/cross-review.ts --query "<关键词>" --reviewer <sessionId>`                     |
| [`session-share/`](./session-share/README.md)                     | 单会话密码分享   | `createSessionShare`、`shareStatus`、`loginShare`、隔离 `read`、`revokeSessionShare`  | `node examples/session-share/share-session.ts --session <sessionId>`                                      |

### 进阶参考：手动安装 `@ai-pier/cli`

若本机已有 Node.js `>= 24.12` 且希望分步安装：

```sh
npm install -g @ai-pier/cli
pier runtime add codex claude agy-app
pier plugin add matters terminal preview   # 可选：按需选择官方插件短名
pier skill install --target all            # 可选：同步内置 Agent Skill
pier connect --restart && pier doctor
pier open --print
```

- 后续增删运行时或插件后，执行 `pier connect --restart` 无损重载后台服务（保留既有配对）。
- `agy-app` 需本机桌面端开启 Sidecar 桥接才能读写活跃会话。
- 完整安装参数（`--runtimes`、`--plugins`、`--registry`、`--dry-run --json` 与离线 `install.sh`）见 [`packages/setup/README.md`](../packages/setup/README.md)。

站内下一步：[零入侵原理](../docs/zero-intrusion.md) · [事项最佳实践](../docs/matters.md) · [10 大官方插件](../docs/plugins.md) · [CLI / MCP / HTTP 参考](../docs/api.md)
