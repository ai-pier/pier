<div align="center">

# AI Pier

**多设备原生 Agent 工作台：并行事项 · 全栈插件 · 可选 2.5D 游戏化视角**

_把 Mac、Linux 开发机与手机上的 Codex、Claude Code、Agy、Gemini、OpenCode 统一收口到一个工作台：围绕「事项」并发派活、装齐 10 大官方插件并两步自研专属视图，还能一句话切换 2.5D 模拟经营视角。全程零入侵原生配置，随时无感切回原终端；自建平台可直接复用 HTTP/SSE、16 核心 MCP、SDK 与 React 19 / Vue 3 组件。_

<p>
  <a href="./README.md">English</a> &nbsp;·&nbsp; <strong>简体中文</strong>
</p>

<p>
  <a href="https://ai-pier.github.io/pier/?lang=zh"><strong>在线文档站</strong></a> &nbsp;·&nbsp;
  <a href="https://ai-pier.github.io/pier/demo/?lang=zh"><strong>60 秒在线交互体验</strong></a> &nbsp;·&nbsp;
  <a href="./CHANGELOG.zh-CN.md"><strong>更新日志</strong></a> &nbsp;·&nbsp;
  <a href="#1-分钟开箱">1 分钟开箱</a> &nbsp;·&nbsp;
  <a href="#三大支柱并行插件与游戏化">三大支柱</a> &nbsp;·&nbsp;
  <a href="#零入侵与百倍性能基线">性能基线</a> &nbsp;·&nbsp;
  <a href="#开放底座与包清单">开放底座</a>
</p>

<p>
  <img src="https://img.shields.io/badge/License-MIT-111827?style=flat-square" alt="MIT 开源协议" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A524.12-111827?style=flat-square" alt="Node.js >= 24.12" />
  <img src="https://img.shields.io/badge/Protocol-HTTP%20%7C%20SSE%20%7C%20MCP%20%7C%20WSS-111827?style=flat-square" alt="开放协议" />
  <img src="https://img.shields.io/badge/UI%20Packages-React%2019%20%7C%20Vue%203-111827?style=flat-square" alt="React 19 与 Vue 3" />
  <img src="https://img.shields.io/badge/Scope-%40ai--pier-111827?style=flat-square" alt="@ai-pier scope" />
</p>

<img src="./docs/images/plugins-matters-vs-world.png" alt="AI Pier — 原生严肃两栏事项工作台 vs Pier World 2.5D 模拟经营视角" width="100%" />

</div>

---

## 三大支柱：并行、插件与游戏化

| 支柱                                 | 怎么玩                                                                                                                                                                                                                                       | 直接收益                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **① 并行 · 显著节省精力 + 手机拍板** | 从普通会话聊起，聊大了 1 步升格为「事项（Matter）」：长期共享记忆按需拉取，主控异步拆解并派发多路 `git worktree` 子会话、合批回执自动验收；手机浏览器直连随时审批拍板                                                                        | **显著节省精力**：不用反复切窗口、手动拷上下文或死盯终端，人只在卡点拍板与手机审批，研发/调研/文档多线并发推进 |
| **② 插件 · 10 大官方 + 两步自研**    | 一行装齐 `matters / terminal / preview / files / git / screen / cron / usage / notify / sync` 10 大官方插件，自然语言托管配置；基于 `ctx.createSdkClient()` 与 HUD 原语**两步零后端**让 Agent 造你的专属 WorkspaceView                       | 终端、文件、Git Diff、定时巡检、桌面观测全在右侧栏零复制协同，无需 Fork 即可扩展                               |
| **③ 游戏化 · 可选 Pier World 2.5D**  | 可选官方插件 `@ai-pier/plugin-world`，默认关闭零后台开销；接入 Core 通用只读能力投影自动解锁主题地标且支持无插件自然降级；对主控说一句「**帮我打开 Pier World**」「**换成海上方舟皮肤**」或「**关掉 Pier World**」即可秒开、换肤或零残留关闭 | 十几路并发任务一眼看清谁在干活、谁等拍板、谁已完成，随时切回原生两栏视图                                       |

### 工作台演示：多事项并发侧栏与跨设备 `@session` 上下文直供

<img src="./docs/images/matters-workspace-sidebar.png" alt="AI Pier 原生两栏事项工作台演示截图：多事项主控、并行子会话与一键验收归档" width="100%" />

- **任意对话敲 `@` 跨机直供上下文**：在 Mac 的 Codex 中 `@` Linux 开发机的 Claude Code / Agy 会话，同机或已开 MCP 传极轻引用，跨机自动附精炼结论摘要，点芯片右侧滑出实时原文。
- **跨会话正文全文搜索与跨端已读同步**：在侧栏、`Cmd+K`、`pier find --scope` 与 MCP `sessions_find` 中按中英文子串检索历史输入/输出正文（本地 SQLite FTS5 trigram / Postgres Hub），点击高亮片段直达目标历史消息；Core 统一已读游标打通侧栏、主工作台与插件全屏视图。
- **统一用量/额度/缓存观测大看板与单会话分享**：`@ai-pier/plugin-usage` 同屏聚合剩余额度、Token 用量、按周缓存命中率与跨通道同模型效率对照；为任意会话生成带口令与有效期的隔离分享链接（`read-only` / `reply`），遇到限流或额度耗尽时一键带上下文 Fork 换通道/换模型继续。

---

## 1 分钟开箱

无需克隆仓库，兼容 **Node.js 18+**（自动准备隔离 Node 24，不改系统默认 Node，不修改原生配置文件、模型凭据与历史会话记录；安装时仅可选同步独立 Skill 文件，传 `--no-skill` 可完全跳过），自动适配 Mac、Linux、Windows 与远程 SSH 开发机。

### 方式 A：直接复制给你的 Agent（最省心，推荐）

发送给 **Claude Code / Codex / Antigravity**：

```text
请在本机运行 `npx -y @ai-pier/setup --json` 安装并启动 AI Pier（自动准备隔离 Node 24、探测本机 Agent 运行时、装齐推荐官方插件与 Skill 并启动后台服务）。
读取输出的 JSON 后回复我：
1. 如果 `isSsh` 为 true，请直接把 `access.sshForwardCommand`、`access.ideAutoForwardHint` 和 `access.loginUrl` 发给我（提醒我：若在 VS Code / Cursor / Antigravity Remote-SSH 中，4477 通常会自动转发，直接点开登录链接即可）；
2. 如果 `isSsh` 为 false，请直接把 `access.loginUrl` 发给我打开工作台；
3. 如果 `warnings` 非空，简短列出需要我关注的项目。
```

### 方式 B：终端 1 行命令

```sh
# macOS / Linux / SSH 开发机（零插件极简底座加 --minimal）
npx -y @ai-pier/setup

# Windows PowerShell 5.1+
irm https://raw.githubusercontent.com/ai-pier/pier/main/packages/setup/install.ps1 | iex
```

### 多机互联与手机直连（1 行入网）

```sh
# 方案 1：局域网 / 自托管一键 HTTPS 配对（中心机运行，自动输出带指纹校验的 1 行接入命令）
pier expose lan

# 方案 2：个人零服务器 Tailscale Serve（中心机运行，电脑与手机浏览器免端口转发直开）
pier expose tailscale && pier open --tailscale --print

# 第二台机器 1 行入网（无需预装 Node 24 或 Pier）
npx -y @ai-pier/setup --hub <HUB_ORIGIN> --pair <CODE>
```

> 装完即刻可访问 `http://127.0.0.1:4477/examples/` 体验零依赖样板间，或查看 [1 分钟开箱与代码示例](./examples/README.zh-CN.md) · [多设备配对指南](./docs/multi-device.md) · [Tailscale 零服务器方案](./docs/zero-server-tailscale.md)。

---

## 零入侵与百倍性能基线

AI Pier 将控制面（状态机、事件监听、共享记忆）留在本地 Daemon 与独立 SQLite 中，把干净上下文与原生目录完全还给底层运行时：

<img src="./docs/images/zero-intrusion-compare.png" alt="架构原理对比图：传统劫持包装壳 vs AI Pier 零入侵控制面" width="100%" />

`v0.16.35+` 长跑多会话真机实测基线：

| 观测指标            | 优化前基线                          | `v0.16.35+` 实测           | 提升幅度 / 说明                                    |
| ------------------- | ----------------------------------- | -------------------------- | -------------------------------------------------- |
| **空载 CPU**        | `121%`                              | **`0.47%`**                | **`-257×`**，事件驱动按需唤醒                      |
| **空载磁盘读 I/O**  | `314 MB/s`                          | **`0.64 MB/s`**            | **`-493×`**，消除轮询扫盘                          |
| **内存占用 VmRSS**  | `1,650+ MB`                         | **`378.6 MB`**             | **`-4.4×`**；`pier mcp` 零插件瘦身至 **`92.1 MB`** |
| **前端输入延迟**    | `localStorage` 同步扫键 `16,225` 次 | **`0` 次 / P95 `15.5 ms`** | 打字 0 丢字、0 卡顿                                |
| **Prompt 缓存命中** | 壳工具注入易击穿缓存                | **`95.1%–96.7%`**          | 日常与 `organize` 严格 0 B 注入                    |

---

## 开放底座与包清单

不满足于内置工作台？AI Pier 每一层都可独立拆解、嵌入现有产品或接入自研平台：

```mermaid
flowchart LR
  Devices["源设备（Codex / Claude / Agy / Gemini / OpenCode / 自定义 RuntimeExtension）"]
  Hub["AI Pier Hub / Daemon（Fastify + SQLite / PostgreSQL + Pinned WSS）"]
  Primitives["开放原语层（HTTP/SSE · 16 核心 MCP · @ai-pier/sdk · CLI）"]
  Consumers["内置工作台 · React 19 / Vue 3 嵌入组件 · PierPlugin v1 · 自建编排平台"]

  Devices <-->|"Pinned WSS / JSON-RPC"| Hub
  Hub --> Primitives --> Consumers
```

- **Agent 跨会话 MCP**：在宿主配置 `{"command": "pier", "args": ["mcp", "--access", "read-write"]}`，立即解锁 16 个核心跨设备工具（安装 `matters` 等插件后自动扩展），并内置 `pier skill install` 标准技能。
- **React 19 / Vue 3 开箱嵌入**：直接导入 `<PierSessionPicker />`、`<PierSessionEmbed />`、`<PierQuestionCard />` 及 5 大嵌入式原语（`PierAttentionList` / `PierDevicesPanel` / `PierNewSessionDialog` / `PierShareDialog` / `PierForkDialog`），配合 `@ai-pier/sdk/vite` 的 `pierHtmlRuntime()` 一行接入。
- **团队/部门中心化部署 + 自动化提效周报**：嵌入式 Node 24 Hub（[`@ai-pier/hub`](./packages/hub/README.md) `createPierHub`）或零代码 Webhook Hub（`Dockerfile.hub`）提供统一 SSO 登录、租户权限边界、`fork-readonly` 不可突破权限锁、隐藏/临时会话、PostgreSQL + `PG LISTEN/NOTIFY` 多副本与同域子路径反代；结合 `matters` 共享记忆、`cron` 定时任务与 `usage` 多通道用量统计，即可自动汇总并沉淀团队提效周报与研发进展。

### 核心包与 10 大官方插件

| 类别                | 包 / 短名                                                                            | 核心职责                                                                                     | 文档                                                                        |
| ------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **底座与服务端**    | `@ai-pier/cli` · `@ai-pier/hub` · `@ai-pier/setup`                                   | 独立守护进程/CLI/MCP/内置 Web、嵌入式多用户 Hub、零依赖 1 行安装器                           | [Hub 指南](./packages/hub/README.md) · [Setup](./packages/setup/README.md)  |
| **契约、SDK 与 UI** | `@ai-pier/core` · `@ai-pier/sdk` · `@ai-pier/react` · `@ai-pier/vue`                 | 协议契约、类型安全客户端与生命周期、React 19 / Vue 3 嵌入式组件与 HUD 原语                   | [架构与嵌入](./docs/integration.md) · [SDK](./packages/sdk/README.zh-CN.md) |
| **运行时扩展**      | `@ai-pier/runtime-codex` / `claude` / `agy` / `agy-app` / `acp`                      | Codex、Claude Code、Agy CLI/App、Gemini CLI、OpenCode 与自定义 `RuntimeExtension v1`         | [运行时扩展](./docs/runtime-extensions.md)                                  |
| **10 大官方插件**   | `matters` `terminal` `preview` `files` `git` `screen` `cron` `usage` `notify` `sync` | 一行 `pier plugin add matters terminal preview files git screen cron usage notify sync` 装齐 | [插件标准与详情](./docs/plugins.md)                                         |

---

## 完整文档导航

完整中英双语文档索引见 [docs/README.md](./docs/README.md)，或直接访问 **[在线文档站](https://ai-pier.github.io/pier/?lang=zh)** 与 **[60 秒在线体验](https://ai-pier.github.io/pier/demo/?lang=zh)**：

| 主题                                | 简体中文                                                                                      | English                                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **1 分钟开箱与可运行 SDK 示例**     | [examples/README.zh-CN.md](./examples/README.zh-CN.md)                                        | [examples/README.md](./examples/README.md)                                                               |
| **零入侵理念与控制面协作原理**      | [docs/zero-intrusion.md](./docs/zero-intrusion.md)                                            | [docs/zero-intrusion.en.md](./docs/zero-intrusion.en.md)                                                 |
| **事项、共享记忆与主控最佳实践**    | [docs/matters.md](./docs/matters.md)                                                          | [docs/matters.en.md](./docs/matters.en.md)                                                               |
| **PierPlugin v1 与 10 大官方插件**  | [docs/plugins.md](./docs/plugins.md)                                                          | [docs/plugins.en.md](./docs/plugins.en.md)                                                               |
| **工作台、`@session` 与单会话分享** | [docs/workspace.md](./docs/workspace.md)                                                      | [docs/workspace.en.md](./docs/workspace.en.md)                                                           |
| **多设备配对与 Tailscale 零服务器** | [docs/multi-device.md](./docs/multi-device.md) · [Tailscale](./docs/zero-server-tailscale.md) | [docs/multi-device.en.md](./docs/multi-device.en.md) · [Tailscale](./docs/zero-server-tailscale.en.md)   |
| **CLI、MCP 与 HTTP/SSE 接口参考**   | [docs/api.md](./docs/api.md)                                                                  | [docs/api.en.md](./docs/api.en.md)                                                                       |
| **架构设计、SDK 与 React/Vue 嵌入** | [docs/integration.md](./docs/integration.md)                                                  | [docs/architecture.md](./docs/architecture.md)                                                           |
| **运行时、代理网关与 CLI 扩展**     | [docs/runtime-extensions.md](./docs/runtime-extensions.md) · [扩展](./docs/extensions.md)     | [docs/runtime-extensions.en.md](./docs/runtime-extensions.en.md) · [Extensions](./docs/extensions.en.md) |
| **源码开发、测试与免密发布**        | [docs/development.md](./docs/development.md)                                                  | [docs/development.en.md](./docs/development.en.md)                                                       |

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
