# 代理网关与 CLI 插件扩展指南

[English](./extensions.en.md) · **简体中文** · [运行时扩展](./runtime-extensions.md) · [全栈插件标准](./plugins.md) · [工作台与通道](./workspace.md) · [API 参考](./api.md)

**AI Pier 采用零 Fork 扩展架构**：开箱即用原生体验；需要接入私有代理网关、自研运行时或团队专属 CLI 命令时，通过三类显式本地 ESM 扩展点挂载，核心仓零改动、原生 `~/.codex` / `~/.claude` 零污染。

| 扩展点             | 协议契约（`@ai-pier/core/runtime`） | 清单文件（权限 `0600`）                                  | 典型用途                                                                       |
| ------------------ | ----------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **运行时扩展**     | `RuntimeExtension`（`v1`）          | `runtimes.json`（`PIER_RUNTIMES`）                       | 接入新的或自研 Agent CLI / App（见 [运行时扩展指南](./runtime-extensions.md)） |
| **代理网关扩展**   | `ProviderExtension`（`v1`）         | `provider-extensions.json`（`PIER_PROVIDER_EXTENSIONS`） | 接入自定义/企业代理网关、动态换取 SSO 凭证、自定义 `/models` 与跨协议翻译器    |
| **CLI 子命令扩展** | `CliExtension`（`v1`）              | `cli-extensions.json`（`PIER_CLI_EXTENSIONS`）           | 注册团队专属 `pier <subcommand>`，复用本机鉴权与结构化 JSON 输出               |

> **安全边界**：三类清单均只接受显式注册的**绝对路径**模块（npm / `.tgz` 安装均隔离在 `<stateDir>` 下并强制 `--ignore-scripts --no-audit --no-fund`），绝不自动扫描工作目录。

---

## 1. 代理网关扩展（`ProviderExtension` v1）

将自定义路由、动态短期凭据（Vault / SSO）与上游模型发现隔离在独立包中，无需把静态 API Key 写进明文配置。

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
          wireApi: 'openai-responses', // 'openai-responses' | 'anthropic-messages' | 'openai-chat'
          baseUrl: `${baseUrl}/v1`,
          agents: ['codex'],
          defaultModel: 'gpt-5.4',

          // 每次启动/Fork 子进程前动态解析凭证与路由头
          async resolveCredentials() {
            return {
              apiKey: env.MY_GATEWAY_TOKEN,
              publicHeaders: { 'X-Tenant': String(options.tenant ?? 'default') },
            };
          },

          // 可选：自定义模型发现（省略时默认调用上游 GET /models）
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
      // 可选：跨协议翻译器（如将 openai-chat 适配为 anthropic-messages）
      translators: [],
    };
  },
};
```

### 安装、升级与管理命令

```sh
# 方式 A：安装 npm 包（支持 --registry、固定版本、--options 及 --upgrade 沿用已存源）
pier provider extension add @acme/provider-gateway --registry https://registry.example.com
pier provider extension add @acme/provider-gateway@1.2.0 --registry https://registry.example.com --options '{"tenant":"team-a"}'
pier provider extension add @acme/provider-gateway --upgrade

# 方式 B / C：安装本地 .tgz 归档或直接注册本地 ESM 模块（卸载本地路径绝不删源文件）
pier provider extension add ./acme-provider-gateway-1.0.0.tgz
pier provider extension add /abs/path/to/my-gateway-ext.mjs --options '{"tenant":"team-a"}'

# 重载并核验（--options 仅限单目标）
pier connect --restart
pier provider extension list && pier provider list
pier provider test my-gateway-codex && pier provider models my-gateway-codex --refresh

# 按扩展 ID、包名或路径卸载
pier provider extension remove my-gateway
```

### 按协议默认网关与开源双协议模板

- **按协议默认网关（绝不劫持既有原生会话）**：在 Web 左栏「通道」点星标，或使用 CLI / HTTP（`GET/PUT /api/providers/defaults/:wireApi`）/ SDK（`providerDefaults` / `setProviderDefault`）/ MCP（`providers_list` / `provider_upsert`）为每个 `wireApi` 设默认网关，新建会话自动走默认网关，随时一键切回 Native：

```sh
pier provider default                                 # 查看各协议当前默认网关
pier provider default litellm-codex                   # 设为对应 wireApi 默认网关
pier provider add litellm-codex --label "LiteLLM (Codex)" --wire-api openai-responses --base-url http://127.0.0.1:4000/v1 --verify --default
pier provider default --clear openai-responses        # 清除单个协议默认（不传协议清除全部）
pier provider default --device "$DEVICE_ID" --json    # 操作远程设备
```

- **开源双协议模板**：在 Web「通道」切换双协议模式，可一键配对生成 `openai-responses`（自动拼接 `/v1`）与 `anthropic-messages` 双通道：支持 **Magpie**（`127.0.0.1:3425`）、**CLIProxyAPI**（`127.0.0.1:8317`）、**LiteLLM**（`127.0.0.1:4000`）与**自定义双协议网关**。

### 跨协议翻译器契约（`ProviderTranslator`）

```ts
export interface ProviderTranslator {
  readonly fromWireApi: ProviderWireApi;
  readonly toWireApi: ProviderWireApi;
  prepare(resolved: ResolvedProvider): Promise<ProviderTranslationTarget>;
}
```

---

## 2. CLI 子命令扩展（`CliExtension` v1）

无需 Fork `@ai-pier/cli`，直接挂载 `pier <subcommand>` 并复用本机鉴权客户端与 JSON 输出契约：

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

```sh
pier extension add /abs/path/to/my-cli-ext.mjs --options '{"env":"prod"}'
pier team-summary
pier extension list
pier extension remove /abs/path/to/my-cli-ext.mjs
```
