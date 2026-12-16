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

### Install, Upgrade & Manage via CLI

Like `pier runtime add` and `pier plugin add`, `pier provider extension add` supports one-command installation from npm packages (including `@scope/pkg` and `pkg@ver`), local `.tgz` tarballs, or local ESM module paths. Managed npm / `.tgz` installs are isolated under `<stateDir>/provider-extensions/` with `--ignore-scripts --no-audit --no-fund`, validated against the `ProviderExtension` v1 contract, and recorded in `0600` `provider-extensions.json`:

```sh
# Option A: Install from npm (supports custom --registry, pinned versions, and --options)
pier provider extension add @acme/provider-gateway --registry https://registry.example.com
pier provider extension add @acme/provider-gateway@1.2.0 --registry https://registry.example.com --options '{"tenant":"team-a"}'

# Upgrade an installed extension (reuses the persisted registry and reclaims the previous managed directory)
pier provider extension add @acme/provider-gateway --upgrade

# Option B: Install from a local .tgz archive
pier provider extension add ./acme-provider-gateway-1.0.0.tgz

# Option C: Register a local ESM module or package directory (user-managed files are never deleted on remove)
pier provider extension add /abs/path/to/my-gateway-ext.mjs --options '{"tenant":"team-a"}'

# Reload a running background daemon so new extensions take effect
pier connect --restart

# Inspect installed extensions, probe connectivity, and list upstream models
pier provider extension list
pier provider list
pier provider test my-gateway-codex
pier provider models my-gateway-codex --refresh

# Remove by extension ID, npm package name, or module path (cleans up managed install dirs safely)
pier provider extension remove my-gateway
pier provider extension remove @acme/provider-gateway
pier provider extension remove /abs/path/to/my-gateway-ext.mjs
```

> Note: `--options` can only be used with a single target per `add` command. `provider-extensions.json` remains 100% compatible with legacy `{ module, options }` entries while optionally persisting `id`, `label`, `package`, `version`, credential-stripped `registry`, and `installDir`.

### Per-`wireApi` Default Model Gateways & Dual-Protocol Quick Templates

Beyond custom and extension-managed gateways, Pier supports setting a **default model gateway per `wireApi`** (`openai-responses` / `anthropic-messages` / `openai-chat`) alongside one-click dual-protocol templates for popular open-source local gateways:

- **Per-Protocol Default Gateways (Never Hijacks Existing Native Sessions)**:
  - **Web UI**: Open **Gateways (`通道`)** in the left rail and click the **star** icon on any proxy gateway to make it the default for its `wireApi` (or click again to revert to Native). Newly created Codex CLI (`openai-responses`) and Claude Code (`anthropic-messages`) sessions automatically route to the starred default gateway, while **existing native sessions are never hijacked**, and you can switch any new session back to **Native** in one click.
  - **HTTP / SDK / MCP**: Read and update defaults via `GET /api/providers/defaults` and `PUT /api/providers/defaults/:wireApi` (`{ "providerId": "<id>" | null }`, both supporting `?deviceId=<id>` for paired remote machines). `@ai-pier/sdk` exposes `client.providerDefaults()` and `client.setProviderDefault(wireApi, providerId)`. MCP's `providers_list` includes `defaults`, and `provider_upsert` accepts optional `setDefault: true | false`.
  - **CLI**:

```sh
# Inspect active default gateway per wireApi
pier provider default

# Star an existing proxy provider as default for its wireApi (or pass --default during add)
pier provider default litellm-codex
pier provider add litellm-codex \
  --label "LiteLLM (Codex)" \
  --wire-api openai-responses \
  --base-url http://127.0.0.1:4000/v1 \
  --verify --default

# Clear one wireApi or all wireApis to revert back to Native
pier provider default --clear openai-responses
pier provider default --clear

# Manage defaults on a paired remote device (supports --json)
pier provider default --device "$DEVICE_ID" --json
```

- **Open-Source Dual-Protocol Quick Templates (One-Click Codex + Claude Setup)**:
  - Switch to Dual-Protocol mode inside the Web **Gateways** dialog to create paired `openai-responses` (`/v1` derived automatically) and `anthropic-messages` profiles from a single base URL:
    - **Magpie**: default `http://127.0.0.1:3425`
    - **CLIProxyAPI**: default `http://127.0.0.1:8317`
    - **LiteLLM**: default `http://127.0.0.1:4000`
    - **Custom Dual-Protocol Gateway**: point to any local or remote gateway supporting both Responses and Messages APIs.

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

> Security boundary: `runtimes.json`, `provider-extensions.json`, and `cli-extensions.json` accept only explicitly registered **absolute paths** (npm / `.tgz` installs are isolated inside the state directory with `--ignore-scripts` enforced and resolved to absolute paths) and never auto-discover modules from project directories.
