# 安装与编写运行时扩展

[English](./runtime-extensions.en.md) · **简体中文** · [零入侵原理](./zero-intrusion.md) · [代理与 CLI 扩展](./extensions.md) · [插件标准](./plugins.md) · [架构与嵌入](./integration.md)

**每台设备按需加载自己已安装的原生运行时，汇总中心可零运行时纯路由。** 所有适配器均遵循 `RuntimeExtension` v1 契约，绝不改写原生配置目录，完整保留原生推理与审批能力。

| 接入方式                   | 适用场景                                                    | 一行命令 / 入口                                                     |
| -------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------- |
| **5 大官方运行时（推荐）** | Codex / Claude Code / Agy CLI / Agy App / Gemini & OpenCode | `pier runtime add codex claude agy agy-app gemini opencode`         |
| **通用 ACP Agent**         | 接入任何支持 stdio ACP 协议的自定义 Agent                   | `pier runtime add acp --options '{"id":"...","command":"..."}'`     |
| **私有 / 自研 ESM 扩展**   | 企业或个人自定义适配器，零 Fork 挂载核心                    | 实现 `RuntimeExtension` v1 并 `pier runtime add /abs/path/index.js` |

---

## 1. 一行安装与官方运行时矩阵

```sh
# 自动隔离安装在状态目录下（无需 sudo；镜像 404 时官方包自动回退 npmjs，也可用 --registry 指定）
pier runtime add codex claude agy agy-app gemini opencode
pier runtime add acp --options '{"id":"team-agent","label":"Team Agent","command":"/opt/team/bin/agent","args":["--acp"]}'
pier runtime add @ai-pier/runtime-codex --options '{"profile":"/home/me/.codex"}'

# 查看、升级或移除（变更后运行 pier connect --restart && pier doctor 生效）
pier runtime list
pier runtime add codex --upgrade
pier runtime remove codex
```

| 官方运行时包               | 关键能力                                                                                                                                                                                  |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ai-pier/runtime-codex`   | 标准 `read-only` / `ask` / `auto` / `full-access` 权限模式，零消息 `thread/fork`，实时 `turn/steer`；`0.1.28+` 支持无损混合 `model_catalog_json`、防 `config.toml` 污染与远程压缩协议保真 |
| `@ai-pier/runtime-claude`  | `plan` / `ask` / `auto` / `full-access` 权限模式，带首条指令 `--resume --fork-session`，隔离代理通道注入；`0.1.27+` 在代理模式下同步 `CLAUDE_CODE_AUTO_MODE_MODEL`                        |
| `@ai-pier/runtime-agy`     | 原生 ACP `session/fork`、流式增量、图片输入、动态 MCP 与运行中权限档位切换                                                                                                                |
| `@ai-pier/runtime-agy-app` | 开箱只读发现；启用内置 Sidecar `agentapi` 桥接后支持续聊、新建、图片落盘与跨会话 MCP                                                                                                      |
| `@ai-pier/runtime-acp`     | 通用 stdio ACP 适配器，内置 `gemini` / `opencode` 简称及自定义 ACP 多实例挂载                                                                                                             |

- **统一时间线语义**：所有官方适配器统一按 `@ai-pier/core` 输出图文同气泡内容，区分 `phase: 'commentary'`（过程步骤折叠）与 `phase: 'final_answer'`（同 `turnId` 多段正式回复各自顶层直显）。
- **零预设与三级告警**：仅安装部分 CLI 时，缺失的可选 CLI 返回 `cli_not_installed`（`severity: 'warning'`），不阻断启动、`pier doctor` 退出码仍为 `0`；真实崩溃或模块错误才报 `severity: 'error'`（退出码 `1`）；已离线远程设备的旧告警不污染主侧边栏。
- **离线安装与手动 `runtimes.json`**：离线安装器可将零配置包（`codex`/`claude`/`agy`/`agy-app` 的 `.tgz`）放在 `install.sh` 同目录（私有 scope 设 `PIER_EXTRA_RUNTIME_SCOPES=@my-org`）；`ai-pier-runtime-acp-*.tgz` 需显式传 `options`（如 `{"preset":"gemini"}`），勿放同目录自动注册。手动清单位于 `<stateDir>/runtimes.json`（可用 `PIER_RUNTIME_CONFIG` 覆盖）：

```json
[
  {
    "module": "/path/to/ai-pier-extensions/dist/codex/index.js",
    "options": { "profile": "/home/me/.codex" }
  },
  { "module": "/path/to/ai-pier-extensions/dist/claude/index.js" },
  { "module": "/path/to/ai-pier-extensions/dist/acp/index.js", "options": { "preset": "gemini" } }
]
```

> **Agy 审批提示**：Agy CLI 等待审批时，可在原生审批卡片选择单次允许/拒绝或直接切换权限档位；Agy App 在原生应用「设置 → 权限 / 自动执行」管理全局策略。

### 代理通道协议能力透传与运行时保真对齐

- **`ProviderCapabilities.remoteCompaction` 声明与透传**：自定义网关（`ProviderProfile` / `UpsertProviderInput`）与扩展网关（`ExtensionProviderDefinition`）均支持声明可选 `capabilities: { remoteCompaction: 'v2' }`。Core 通过 `normalizeProviderCapabilities()` 执行 fail-closed 严格校验（未知字段或非法值返回 `400 invalid_provider`；未声明时保持省略、零额外字段），在 `providers.json` 中前向兼容持久化且编辑其他字段时自动保留，并经 Daemon / Broker 全链路透传至目标运行时。
- **跨协议翻译 Fail-Closed 剥离**：当代理网关经过跨协议转换器（`ProviderTranslator`）路由时，上游 `profile.capabilities` 会被自动剥离，仅当转换器返回的 `ProviderTranslationTarget` 显式声明自身支持且通过校验的 `capabilities` 时才向下游透传，防止上游专有协议能力误传到不兼容的转换层。
- **运行时零劣化保真**：配合 `@ai-pier/runtime-codex@0.1.28`（仅在代理通道按需构建无损混合 `model_catalog_json`、隔离注入绝不污染 `~/.codex/config.toml`，并带零 Token 保真门禁）及 `@ai-pier/runtime-claude@0.1.27`（代理启动时同步注入 `CLAUDE_CODE_AUTO_MODE_MODEL`），既确保代理通道不劣化，也保证原生模式 100% 零改动。

---

## 2. 编写自定义 `RuntimeExtension` v1（契约参考）

扩展为设备管理员显式启用的本地 ESM 模块，默认导出满足 `@ai-pier/core/runtime` 的 [`RuntimeExtension`](../packages/core/src/runtime.ts)（`protocolVersion: 1`）：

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

- `id` 与 `adapter.agent` 一致（小写字母开头，小写字母/数字/连字符，≤ 24 字符）；原生会话 ID 首字符为字母或数字（ASCII 字母/数字/下划线/连字符，≤ 96 字符）。
- `source` 标识磁盘持久化实例（沿用既有身份时使用 `identityNamespace` 并保持原路径）；`PierClient.runtimes()` 与 `workspaceDevices()` 自动聚合读写能力。
- 必需方法：`list`、`lookup`、`read`、`send`；可选能力：`create`、`interrupt`、`readHistory`、`readImage`、`readHtml`、`inspectApprovals`、`decideApproval`、`observe`、`close`；通过 `sessionMcp(source)` 注入动态 MCP 无需耦合守护进程细节。
- 可通过 `pnpm pack:distribution` 生成 `ai-pier-core-*.tgz` 构建独立扩展；参考 [Pi RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md) · [OpenCode API](https://opencode.ai/docs/api/)。

---

## 3. 发布官方运行时扩展包（OIDC 免密发包）

[`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) 通过 `.github/workflows/release.yml`（GitHub Actions OIDC Trusted Publishing + `--provenance`）自动发布：

- **Tag 触发**：单包推送 `codex-v<semver>` / `claude-v<semver>` / `agy-v<semver>` / `agy-app-v<semver>` / `acp-v<semver>`，或全量推送 `v<semver>`（正式版 → `latest`，预发布 → `next`，已发版本幂等跳过）。
- **手动触发**：`gh workflow run release.yml -R ai-pier/runtime-extensions -f target=<all|codex|claude|agy|agy-app|acp> -f version=<semver> -f dry_run=false`。
- **顺序与限流**：涉及 `@ai-pier/core` 契约变更时先发 `ai-pier/pier`；多包独立发版每次最多 2 个 tag。详见 [开发、测试与免密发布](./development.md#免密发布与协作者自助发包)。
