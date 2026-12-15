# Provider & CLI Extensions Guide (Zero-Fork Plugins)

**English** · [简体中文](./extensions.md) · [Home](../README.md) · [Runtime Extensions (v1)](./runtime-extensions.en.md) · [API Reference](./api.en.md)

AI Pier is designed for **zero-fork extensibility**. Use the built-in experience out of the box when you don't need customization; mount explicit local ESM extensions whenever you want to plug in private proxy gateways, custom agent runtimes, or team-specific CLI commands without modifying Pier core.

| Extension Point        | Contract (`@ai-pier/core/runtime`)         | Manifest (`0600`)                                       | Common Use Cases                                                                                                              |
| ---------------------- | ------------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **Runtime Extension**  | `RuntimeExtension` (`protocolVersion: 1`)  | `runtimes.json` (`PIER_RUNTIMES`)                       | Add a new or proprietary Agent CLI / App ([Runtime Extensions Guide](./runtime-extensions.en.md))                             |
| **Provider Extension** | `ProviderExtension` (`protocolVersion: 1`) | `provider-extensions.json` (`PIER_PROVIDER_EXTENSIONS`) | Integrate internal/third-party proxy gateways, dynamic SSO/vault credentials, custom `/models` discovery, or wire translators |
| **CLI Extension**      | `CliExtension` (`protocolVersion: 1`)      | `cli-extensions.json` (`PIER_CLI_EXTENSIONS`)           | Register custom `pier <subcommand>` workflows reusing local daemon auth and JSON output                                       |

---

## 1. Proxy Gateway Plugins (`ProviderExtension` v1)

Use a `ProviderExtension` to keep corporate routers, SSO token exchangers, or custom model catalogs cleanly outside the open-source daemon — without writing static secrets to disk.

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

### Register & Verify via CLI

```sh
# Register extension (optional JSON options passed to create())
pier provider extension add /abs/path/to/my-gateway-ext.mjs --options '{"tenant":"team-a"}'

# Inspect loaded extensions, probe connectivity, and list upstream models
pier provider extension list
pier provider list
pier provider test my-gateway-codex
pier provider models my-gateway-codex --refresh

# Remove extension
pier provider extension remove /abs/path/to/my-gateway-ext.mjs
```

### Cross-Protocol Translator Hook (`ProviderTranslator`)

When an upstream gateway speaks one wire format (e.g. `openai-chat`) and a runtime expects another (e.g. `anthropic-messages`), contribute a translator in `create()`:

```ts
export interface ProviderTranslator {
  readonly fromWireApi: ProviderWireApi;
  readonly toWireApi: ProviderWireApi;
  prepare(resolved: ResolvedProvider): Promise<ProviderTranslationTarget>;
}
```

---

## 2. CLI Subcommand Plugins (`CliExtension` v1)

Extend `pier` with custom domain commands without forking `@ai-pier/cli`. Extensions receive the root Commander `program`, an authenticated `client()` factory, resolved `config`, and structured `output()` helper for both human and AI-agent callers.

### Minimal Runnable ESM Example (`my-cli-ext.mjs`)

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

### Register & Run

```sh
# Install CLI extension (saved to 0600 cli-extensions.json)
pier extension add /abs/path/to/my-cli-ext.mjs --options '{"env":"prod"}'

# Immediately available as a first-class subcommand and in `pier --help`
pier team-summary
pier extension list
pier extension remove /abs/path/to/my-cli-ext.mjs
```

> Security boundary: `runtimes.json`, `provider-extensions.json`, and `cli-extensions.json` accept only explicitly registered **absolute paths** and never auto-discover modules from project directories.
