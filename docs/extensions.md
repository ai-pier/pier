# 代理网关与 CLI 插件扩展指南

[English](./extensions.en.md) · **简体中文** · [返回项目首页](../README.zh-CN.md) · [运行时扩展（协议 v1）](./runtime-extensions.md) · [CLI、MCP 与 HTTP 参考](./api.md)

Pier 的核心服务和 CLI 采用**零 Fork 插件架构**。不想定制时可直接开箱使用内置能力；需要接入企业内网代理网关、私有 Agent 运行时或团队专属 CLI 工作流时，通过以下三类显式本地 ESM 扩展点挂载，核心仓无需改动：

| 扩展点             | 协议契约（`@ai-pier/core/runtime`）         | 清单文件（权限 `0600`）                                  | 典型用途                                                                          |
| ------------------ | ------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **运行时扩展**     | `RuntimeExtension`（`protocolVersion: 1`）  | `runtimes.json`（`PIER_RUNTIMES`）                       | 接入新的或自研的 Agent CLI / App（详见[运行时扩展指南](./runtime-extensions.md)） |
| **代理网关扩展**   | `ProviderExtension`（`protocolVersion: 1`） | `provider-extensions.json`（`PIER_PROVIDER_EXTENSIONS`） | 接入私有/第三方 API 网关、动态换取 SSO 凭证、自定义 `/models` 发现、跨协议翻译器  |
| **CLI 子命令扩展** | `CliExtension`（`protocolVersion: 1`）      | `cli-extensions.json`（`PIER_CLI_EXTENSIONS`）           | 向 `pier` 注册团队专属子命令（如批量巡检、任务编排、审批流集成）                  |

---

## 1. 代理网关插件（`ProviderExtension` v1）

适合需要把企业内部网关、路由代理或动态凭证体系干净隔离在独立包中的场景——既不污染开源核心，也不用把静态 API Key 写进明文配置。

### 最小可运行 ESM 示例（`my-gateway-ext.mjs`）

```js
/** @type {import('@ai-pier/core/runtime').ProviderExtension} */
export default {
  protocolVersion: 1,
  id: 'my-gateway',
  label: 'My Proxy Gateway',

  async create({ env, options }) {
    const baseUrl = String(options.baseUrl ?? env.MY_GATEWAY_BASE_URL ?? 'http://127.0.0.1:4000');

    return {
      providers: [
        {
          id: 'my-gateway-codex',
          label: 'My Gateway (Codex)',
          wireApi: 'openai-responses', // 可选：'openai-responses' | 'anthropic-messages' | 'openai-chat'
          baseUrl: `${baseUrl}/v1`,
          agents: ['codex'],
          defaultModel: 'gpt-5.4',

          // 每次启动/Fork 子进程前动态解析凭证与路由头（支持读取 Vault / SSO / 环境变量）
          async resolveCredentials() {
            return {
              apiKey: env.MY_GATEWAY_TOKEN,
              publicHeaders: { 'X-Tenant': String(options.tenant ?? 'default') },
            };
          },

          // 可选：自定义模型发现逻辑（省略时默认调用上游 GET /models）
          async listModels({ refresh } = {}) {
            const res = await fetch(`${baseUrl}/v1/models`, {
              headers: { Authorization: `Bearer ${env.MY_GATEWAY_TOKEN ?? ''}` },
              cache: refresh ? 'no-store' : 'default',
            });
            const data = await res.json();
            return (data.data ?? []).map((m) => ({ id: m.id, name: m.name ?? m.id }));
          },
        },
      ],
      // 可选：预留跨协议翻译器（如将 openai-chat 上游适配为 anthropic-messages）
      translators: [],
    };
  },
};
```

### 安装与管理命令

支持像 `pier runtime add` / `pier plugin add` 一样一条命令安装 npm 包（含 `@scope/pkg`、`pkg@ver`）、本地 `.tgz` 归档包或本地 ESM 模块路径。npm 与 `.tgz` 安装均受管隔离在 `<stateDir>/provider-extensions/` 下，强制 `--ignore-scripts --no-audit --no-fund`，并在写入 `0600` 权限的 `provider-extensions.json` 前校验 `ProviderExtension` v1 契约：

```sh
# 方式 A：一条命令安装 npm 包（支持自定义 --registry、版本锁定与 --options）
pier provider extension add @acme/provider-gateway --registry https://registry.example.com
pier provider extension add @acme/provider-gateway@1.2.0 --registry https://registry.example.com --options '{"tenant":"team-a"}'

# 升级已安装扩展（自动沿用清单中记录的 registry，并清理旧版本托管目录）
pier provider extension add @acme/provider-gateway --upgrade

# 方式 B：安装本地打包的 .tgz 归档
pier provider extension add ./acme-provider-gateway-1.0.0.tgz

# 方式 C：直接注册本地 ESM 模块或包目录（兼容传统绝对路径用法，卸载时绝不删除用户本地文件）
pier provider extension add /abs/path/to/my-gateway-ext.mjs --options '{"tenant":"team-a"}'

# 若本机 Pier 服务已在运行，重启使其加载新扩展
pier connect --restart

# 查看已安装扩展元数据与可用通道（扩展提供的通道受保护，不会在 UI/HTTP 里被误删）
pier provider extension list
pier provider list
pier provider test my-gateway-codex
pier provider models my-gateway-codex --refresh

# 按扩展 ID、npm 包名或模块路径卸载（托管安装同步清理包目录，本地路径保留源文件）
pier provider extension remove my-gateway
pier provider extension remove @acme/provider-gateway
pier provider extension remove /abs/path/to/my-gateway-ext.mjs
```

> 说明：同时安装多个扩展目标时不可共用 `--options`，如需传参请单独执行 `add`；`provider-extensions.json` 向后兼容旧版 `{ module, options }` 条目，并可选持久化 `id`、`label`、`package`、`version`、`registry`（已脱敏去除凭据）与 `installDir`。

### 按协议默认模型网关（Default Provider per `wireApi`）与开源双协议快捷模板

除扩展挂载与单个通道配置外，Pier 支持按 `wireApi` 协议（`openai-responses` / `anthropic-messages` / `openai-chat`）设置**默认模型网关**，并提供常见开源双协议网关的一键添加模板：

- **按协议默认网关（绝不劫持既有原生会话）**：
  - **Web 界面**：在左侧「通道」弹窗中，对任意代理网关点击**星标**即可设为对应协议的默认网关（或随时一键取消星标恢复走原生）。新建 Codex（`openai-responses`）或 Claude Code（`anthropic-messages`）会话时，系统自动选用该协议的默认网关；既有原生会话的运行绑定保持绝对不变，用户也可以在新建或切换时随时一键切回 **Native**。
  - **HTTP / SDK / MCP**：通过 `GET /api/providers/defaults` 与 `PUT /api/providers/defaults/:wireApi`（请求体 `{ "providerId": "<id>" | null }`，均支持 `?deviceId=<id>` 操作远端设备）读写默认网关；SDK 提供 `client.providerDefaults()` / `client.setProviderDefault(wireApi, providerId)`；MCP 的 `providers_list` 同步返回 `defaults`，`provider_upsert` 支持传 `setDefault: true | false`。
  - **CLI 命令**：

```sh
# 查看当前各 wireApi 协议的默认网关
pier provider default

# 将已配置的代理通道设为对应 wireApi 的默认网关（或添加时直接带 --default）
pier provider default litellm-codex
pier provider add litellm-codex \
  --label "LiteLLM (Codex)" \
  --wire-api openai-responses \
  --base-url http://127.0.0.1:4000/v1 \
  --verify --default

# 清除单个协议或全部协议的默认网关，一键切回 Native 原生默认
pier provider default --clear openai-responses
pier provider default --clear

# 操作配对远程设备的默认网关（均支持 --json）
pier provider default --device "$DEVICE_ID" --json
```

- **开源双协议网关快捷模板（一键添加 Codex + Claude 双通道）**：
  - 在 Web「通道」弹窗切换至双协议快捷模式，可直接选用内置模板一键生成配对的 `openai-responses`（自动拼接 `/v1`）与 `anthropic-messages` 两条通道：
    - **Magpie**：默认 `http://127.0.0.1:3425`
    - **CLIProxyAPI**：默认 `http://127.0.0.1:8317`
    - **LiteLLM**：默认 `http://127.0.0.1:4000`
    - **自定义双协议网关**：填入任意支持 Responses + Messages 的本地或远程地址，一次保存即可同时服务 Codex CLI 与 Claude Code。

### 跨协议翻译器预留接口（`ProviderTranslator`）

当你的上游网关只暴露一种协议（例如 `openai-chat`），但目标运行时需要另一种协议（例如 `anthropic-messages`）时，可在 `create()` 的 `translators` 数组中注册翻译器：

```ts
export interface ProviderTranslator {
  readonly fromWireApi: ProviderWireApi;
  readonly toWireApi: ProviderWireApi;
  prepare(resolved: ResolvedProvider): Promise<ProviderTranslationTarget>;
}
```

---

## 2. CLI 子命令插件（`CliExtension` v1）

适合团队和开发者在不 Fork `@ai-pier/cli` 的前提下，直接扩展 `pier <subcommand>`，并自动复用本机鉴权客户端与一致的 JSON 输出契约（同时对人与 AI Agent 友好）。

### 最小可运行 ESM 示例（`my-cli-ext.mjs`）

```js
/** @type {import('@ai-pier/core/runtime').CliExtension} */
export default {
  protocolVersion: 1,
  id: 'team-ops',
  description: '团队运维快捷命令集',

  register({ program, client, config, output, options }) {
    /** @type {import('commander').Command} */ (program)
      .command('team-summary')
      .description('输出当前工作区活跃与待介入会话概览')
      .option('--device <id>', '仅看指定设备')
      .action(async (opts) => {
        /** @type {import('@ai-pier/sdk').PierClient} */
        const api = client();
        const { sessions } = await api.list();
        const scoped = opts.device
          ? sessions.filter((s) => (s.device?.id ?? 'center') === opts.device)
          : sessions;
        output({
          baseUrl: config.baseUrl,
          envTag: options.env ?? 'default',
          total: scoped.length,
          running: scoped.filter((s) => s.activity.state === 'running').length,
          waiting: scoped.filter(
            (s) => s.activity.state === 'waiting-approval' || s.activity.state === 'waiting-input',
          ).length,
        });
      });
  },
};
```

### 安装与使用

```sh
# 挂载 CLI 扩展（自动写入 0600 权限的 cli-extensions.json）
pier extension add /abs/path/to/my-cli-ext.mjs --options '{"env":"prod"}'

# 立即生效，可直接通过 pier 调用（--help 中也会自动列出）
pier team-summary
pier extension list
pier extension remove /abs/path/to/my-cli-ext.mjs
```

> 安全约束：`runtimes.json`、`provider-extensions.json` 与 `cli-extensions.json` 仅接受显式注册的**绝对路径**模块（npm / `.tgz` 安装也会隔离至状态目录并解析为受管绝对路径，且强制 `--ignore-scripts` 禁止执行安装脚本），绝不自动扫描工作目录，避免在打开不可信仓库时执行任意代码。
