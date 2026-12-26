# Provider & CLI Extensions Guide (Zero-Fork Plugins)

**English** · [简体中文](./extensions.md) · [Runtime Extensions](./runtime-extensions.en.md) · [Plugins](./plugins.en.md) · [Workspace & Gateways](./workspace.en.md) · [API Reference](./api.en.md)

**AI Pier is built for zero-fork extensibility**: use the native experience out of the box, or mount explicit local ESM extensions for custom proxy gateways, runtimes, or team CLI commands without modifying Pier core or native `~/.codex` / `~/.claude` configs.

| Extension Point        | Contract (`@ai-pier/core/runtime`) | Manifest (`0600`)                                       | Common Use Cases                                                                             |
| ---------------------- | ---------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **Runtime Extension**  | `RuntimeExtension` (`v1`)          | `runtimes.json` (`PIER_RUNTIMES`)                       | Add a new or custom Agent CLI / App ([Runtime Extensions Guide](./runtime-extensions.en.md)) |
| **Provider Extension** | `ProviderExtension` (`v1`)         | `provider-extensions.json` (`PIER_PROVIDER_EXTENSIONS`) | Integrate custom proxy gateways, dynamic SSO/vault tokens, custom `/models`, or translators  |
| **CLI Extension**      | `CliExtension` (`v1`)              | `cli-extensions.json` (`PIER_CLI_EXTENSIONS`)           | Register custom `pier <subcommand>` workflows reusing local daemon auth and JSON output      |

> **Security boundary**: Manifests accept only explicitly registered **absolute paths** (npm / `.tgz` installs isolate under `<stateDir>` with `--ignore-scripts --no-audit --no-fund`) and never auto-scan working directories.

---

## 1. Proxy Gateway Plugins (`ProviderExtension` v1)

Keep private routers, dynamic short-lived credentials (Vault / SSO), and custom model discovery outside Pier core without writing static API keys to disk.

### Minimal Runnable ESM Example (`my-gateway-ext.mjs`)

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

          // Called per child-process launch / fork (e.g. fetch short-lived SSO / vault token)
          async resolveCredentials() {
            return {
              apiKey: env.MY_GATEWAY_TOKEN,
              publicHeaders: { 'X-Tenant': String(options.tenant ?? 'default') },
            };
          },

          // Optional custom model catalog discovery (defaults to standard GET /models)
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
      // Optional cross-protocol wire translators
      translators: [],
    };
  },
};
```

### Install, Upgrade & Manage via CLI

```sh
# Option A: Install from npm (supports --registry, pinned versions, --options, and --upgrade)
pier provider extension add @acme/provider-gateway --registry https://registry.example.com
pier provider extension add @acme/provider-gateway@1.2.0 --registry https://registry.example.com --options '{"tenant":"team-a"}'
pier provider extension add @acme/provider-gateway --upgrade

# Option B / C: Install from local .tgz or register a local ESM module (never deletes local files on remove)
pier provider extension add ./acme-provider-gateway-1.0.0.tgz
pier provider extension add /abs/path/to/my-gateway-ext.mjs --options '{"tenant":"team-a"}'

# Reload and verify (--options applies to a single target per command)
pier connect --restart
pier provider extension list && pier provider list
pier provider test my-gateway-codex && pier provider models my-gateway-codex --refresh

# Remove by ID, npm package name, or module path
pier provider extension remove my-gateway
```

### Per-`wireApi` Default Gateways & Dual-Protocol Quick Templates

- **Per-Protocol Default Gateways (Never Hijacks Existing Native Sessions)**: Click the **star** in Web **Gateways**, or manage via CLI / HTTP (`GET/PUT /api/providers/defaults/:wireApi`) / SDK (`providerDefaults`, `setProviderDefault`) / MCP (`providers_list`, `provider_upsert`) so new sessions route automatically while existing native threads remain untouched:

```sh
pier provider default                                 # Inspect default gateway per wireApi
pier provider default litellm-codex                   # Star as default for its wireApi
pier provider add litellm-codex --label "LiteLLM (Codex)" --wire-api openai-responses --base-url http://127.0.0.1:4000/v1 --verify --default
pier provider default --clear openai-responses        # Revert one wireApi (or omit to clear all)
pier provider default --device "$DEVICE_ID" --json    # Manage paired remote device
```

- **Open-Source Dual-Protocol Templates**: Switch to Dual-Protocol mode in Web **Gateways** to create paired `openai-responses` (`/v1` derived) + `anthropic-messages` profiles in one click for **Magpie** (`127.0.0.1:3425`), **CLIProxyAPI** (`127.0.0.1:8317`), **LiteLLM** (`127.0.0.1:4000`), or a **Custom Dual-Protocol Gateway**.

### Cross-Protocol Translator Hook (`ProviderTranslator`)

```ts
export interface ProviderTranslator {
  readonly fromWireApi: ProviderWireApi;
  readonly toWireApi: ProviderWireApi;
  prepare(resolved: ResolvedProvider): Promise<ProviderTranslationTarget>;
}
```

---

## 2. CLI Subcommand Plugins (`CliExtension` v1)

Extend `pier` with custom subcommands without forking `@ai-pier/cli`, reusing local daemon auth and structured JSON output:

```js
/** @type {import('@ai-pier/core/runtime').CliExtension} */
export default {
  protocolVersion: 1,
  id: 'team-ops',
  description: 'Team operations commands',

  register({ program, client, config, output, options }) {
    /** @type {import('commander').Command} */ (program)
      .command('team-summary')
      .description('Print active and waiting session counts across the workspace')
      .option('--device <id>', 'Filter by device ID')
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
