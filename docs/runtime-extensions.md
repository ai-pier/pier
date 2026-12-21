# 安装与编写运行时扩展

[English](./runtime-extensions.en.md) · **简体中文** · [返回项目首页](../README.zh-CN.md) · [架构与扩展](integration.md)

Pier 在每台设备启动时加载该设备启用的运行时。汇总中心使用配对节点发布的来源、目录和能力请求原设备读写，中心可以只运行主程序。

| 仓库                                                                          | 职责                                                                                                                                    |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [`ai-pier/pier`](https://github.com/ai-pier/pier)                             | 工作区、CLI、SDK、运行时契约、设备路由和会话投递登记                                                                                    |
| [`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) | Codex CLI、Claude Code、Agy CLI、Agy App（含 Sidecar 桥接）、通用 ACP（Gemini CLI / OpenCode / 自定义 ACP Agent）与可复用的兼容历史处理 |
| 自定义 / 私有扩展                                                             | 由开发者或企业按需单独发布的运行时扩展及其认证、权限和进程登记                                                                          |

## 安装

### 方式一：一行 CLI 自动安装并注册（推荐，无需手写 JSON）

```sh
# 使用内置简称一键安装并写入 runtimes.json（自动隔离安装在状态目录下，无需 sudo）
pier runtime add codex claude agy agy-app gemini opencode

# 也可接入任意自定义 ACP Agent，或传入完整 npm 包名、本地 .tgz 压缩包、自定义 ESM 入口绝对路径
pier runtime add acp --options '{"id":"team-agent","label":"Team Agent","command":"/opt/team/bin/agent","args":["--acp"]}'
pier runtime add @ai-pier/runtime-codex --options '{"profile":"/home/me/.codex"}'
pier runtime add /abs/path/to/my-runtime/index.js

# 查看、升级或移除已注册运行时
pier runtime list
pier runtime add codex --upgrade
pier runtime remove codex
```

若本机使用自定义镜像源导致官方 `@ai-pier/runtime-*` 包报 404，命令会自动回退到 `https://registry.npmjs.org/`（亦可用 `--registry <url>` 显式指定私有源）。

### 方式二：离线一键安装器 / 手动维护 `runtimes.json`

使用离线一键安装器时，把所需的零配置运行时包（如 `codex`、`claude`、`agy`、`agy-app` 的 `ai-pier-runtime-*.tgz`）放在 `install.sh` 旁边；如需同时自动注册自定义私有 scope 的扩展包（例如 `@my-org/runtime-*`），可设置 `PIER_EXTRA_RUNTIME_SCOPES=@my-org`。注意：`ai-pier-runtime-acp-*.tgz` 必须显式配置 `options`（如 `{"preset":"gemini"}`），请勿直接放到 `install.sh` 同目录自动注册；离线环境请在安装后执行 `pier runtime add /abs/path/ai-pier-runtime-acp-<ver>.tgz --options '{"preset":"gemini"}'` 或在 `runtimes.json` 中显式配置（已安装该包或可联网环境可直接使用 `pier runtime add gemini` / `opencode`）。只处理其他设备会话的中心可只安装 `@ai-pier/cli`。每个采集节点装自己需要的运行时。

手动配置时，可在状态目录中的 `runtimes.json` 填入已安装扩展入口的绝对路径（自定义路径用 `PIER_RUNTIME_CONFIG`）：

```json
[
  {
    "module": "/path/to/ai-pier-extensions/dist/codex/index.js",
    "options": { "profile": "/home/me/.codex" }
  },
  {
    "module": "/path/to/ai-pier-extensions/dist/claude/index.js"
  },
  {
    "module": "/path/to/ai-pier-extensions/dist/acp/index.js",
    "options": { "preset": "gemini" }
  }
]
```

重启后运行 `pier doctor` 或打开网页的「新建」，即可看到安装的来源。打开现有会话时使用原来的路径和配置目录，即可沿用会话链接、投递记录和原生历史。

自建工作台可以用 `PierClient.runtimes()` 读取本机的运行时 ID、显示名和新建能力。`workspaceDevices()` 返回远端设备能新建的协作来源及其显示名。启用 MCP 后，原生运行时会按自己的审批设置处理写入请求。

## 官方运行时能力

5 大官方运行时包（`@ai-pier/runtime-codex`、`@ai-pier/runtime-claude`、`@ai-pier/runtime-agy`、`@ai-pier/runtime-agy-app`、`@ai-pier/runtime-acp`）已完成核心控制与时间线语义对齐：

| 运行时包                   | 关键能力                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `@ai-pier/runtime-codex`   | 新增标准 **`read-only`** 权限模式（与服务端 `maxPermissionMode` 只读权限上限锁和最低只读权限层级对齐），支持零消息 `thread/fork`  |
| `@ai-pier/runtime-claude`  | 支持 `plan` / `ask` / `auto` / `full-access` 权限模式、带首条指令的 `--resume --fork-session` 与代理通道隔离注入                  |
| `@ai-pier/runtime-agy`     | 支持原生 ACP **`session/fork`**（无损分叉会话，兼容只读 Fork 与权限锁）、流式增量、图片输入与动态 MCP                             |
| `@ai-pier/runtime-agy-app` | 开箱只读发现；启用内置 Sidecar `agentapi` 桥接后支持续聊、新建、图片落盘传递与跨会话 MCP                                          |
| `@ai-pier/runtime-acp`     | 通用 stdio ACP 适配器，支持 `gemini` / `opencode` 简称一键接入（`pier runtime add gemini opencode`）及自定义 ACP Agent 多实例挂载 |

- **官方运行时统一时间线语义**：所有官方适配器统一按 `@ai-pier/core` 时间线契约输出消息——支持**图文同气泡**连贯展示，并精准区分 `phase: 'commentary'`（过程思考/旁白，折叠归入「已工作」过程步骤）与 `phase: 'final_answer'`（顶层正式回复；同一 `turnId` 下包含多段 `final_answer` 或后台任务唤醒回复时，自动按段独立顶层直显，不再被折叠吞没）。
- **缺省可选 CLI 与三级异常分级（零预设原则）**：
  - 用户本机即使只安装了某一个 Agent CLI（但按教程注册了多个官方或三方运行时），缺失可选 CLI 统一返回规范码 `cli_not_installed`（`severity: 'warning'`），**绝不阻断守护进程启动、不在主侧边栏弹出红框、`pier doctor` 仍返回退出码 `0`**，仅在「插件 → 运行时」面板展示温和的「未检测到本机 CLI」引导。
  - 仅真实故障（如已安装 CLI 崩溃、目录超时、扩展加载失败）归类为 `severity: 'error'`，在侧边栏展示可折叠紧凑告警胶囊并让 `pier doctor` 返回 `1`。
  - 已配对但当前**离线**的远端设备，其离线前缓存的历史 `device.issues` 不再污染主侧边栏告警（仍保留在设备详情页供排障）。

### Agy 审批与失败提示

Agy CLI 请求审批时，在会话的原生审批卡片上核对操作，再选择单次允许或拒绝。只有原生端提供持续授权选项时才能选择该项。若会话提供实时权限模式，运行中的轮次等待审批时，即使输入框只读，也能切换权限档位。切换后请检查卡片上是否仍有待处理的决定。

Agy App 统一管理全局权限。在原生应用的「设置 → 权限 / 自动执行」中调整策略，对后续请求生效。若轮次失败，请查看会话中的终态和原生错误提示。即使助手没有返回正文，也能看到运行时上报的失败信息。

## 编写扩展

扩展是由设备管理员显式启用的本地 ESM 模块。默认导出实现 `@ai-pier/core/runtime` 的 [RuntimeExtension](../packages/core/src/runtime.ts)。当前协议版本为 `1`。模块应返回一个含适配器和稳定来源实例的绑定。

```ts
import type { RuntimeExtension } from '@ai-pier/core/runtime';
import { createAdapter } from './adapter.js';

export default {
  protocolVersion: 1,
  id: 'my-runtime',
  label: 'My Runtime',
  create({ env, options, sessionMcp }) {
    const source = resolveProfile(env, options);
    return { source, adapter: createAdapter(source, sessionMcp(source)) };
  },
} satisfies RuntimeExtension;
```

- `id` 需要和 `adapter.agent` 一致。使用小写字母起头，包含小写字母、数字或连字符，最多 24 字符。
- `source` 指向持久的原生实例。沿用其他已接入来源的存储身份时，使用 `identityNamespace` 并保持原来源路径。
- 原生 ID 保留 runtime 真实的标识，可包含 ASCII 字母、数字、下划线和连字符，最多 96 字符，首字符须为字母或数字。
- `list`、`lookup`、`read`、`send` 是基本契约。能力由适配器可用的操作决定。`create`、中断、图片、历史分页、审批和事件观察是可选方法。
- 写入必须在原生来源确认目标、权限和会话身份。流式增量和最终回执使用同一原生轮次。实现 `close` 释放监听器和子进程。
- 如果支持给原生会话注入 MCP，用绑定提供的 `sessionMcp(source)` 取得宿主登记和服务器配置。设备中心无需了解具体运行时的启动格式。

核心安装包可通过 `pnpm pack:distribution` 生成。构建独立扩展时使用生成的 `ai-pier-core-*.tgz`，或参考通用仓库里的构建脚本。已有 Pi 或 OpenCode 的宿主也能按同一契约实现自己的原生路由。 [Pi RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md) · [OpenCode API](https://opencode.ai/docs/api/)

## 发布官方运行时扩展包

[`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) 通过 `.github/workflows/release.yml` 基于 npmjs **GitHub Actions OIDC Trusted Publishing**（带 `--provenance`）自动发包，任意拥有该仓库 `write` 权限的协作者合入 `main` 后均可自助触发（无需 `npm login`、Token 或 2FA）：

- **单包 / 全量 Tag**：推送 `codex-v<semver>`、`claude-v<semver>`、`agy-v<semver>`、`agy-app-v<semver>`、`acp-v<semver>` 分别发布对应扩展包，或推送 `v<semver>` 以同一版本号发布全部 5 个包（正式版入 `latest`，含 `-rc.1`/`-beta.1` 的预发布版入 `next`，已发布版本自动幂等跳过）。
- **手动触发与演练**：执行 `gh workflow run release.yml -R ai-pier/runtime-extensions -f target=<all|codex|claude|agy|agy-app|acp> -f version=<semver> -f dry_run=false`（设 `dry_run=true` 可先跑全套校验与 `--dry-run`）。
- **联动顺序与并发限制**：涉及 `@ai-pier/core` 契约变更时，请**先合入并发布主仓 `ai-pier/pier`**，再触发扩展仓发布；多包独立发版时请**逐个或每次最多 2 个**触发，避免触发 GitHub 单次推 > 3 个 tag 抑制或 `concurrency` 队列取消中间任务。

完整双仓发包命令、队列说明与全新包名首次绑定（Bootstrap）步骤见[开发、测试与免密发布](./development.md#免密发布与协作者自助发包)。
