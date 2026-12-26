# Runtime Extensions (Protocol v1)

**English** · [简体中文](./runtime-extensions.md) · [Zero-Intrusion](./zero-intrusion.en.md) · [Provider & CLI Extensions](./extensions.en.md) · [Plugins](./plugins.en.md) · [Architecture](./architecture.md)

**Each machine loads only the native runtimes installed on it — a routing Hub needs zero local adapters.** Every adapter implements `RuntimeExtension` v1 without mutating native config directories.

| Integration Path                      | Best For                                                    | One-Line Command / Entry                                                |
| ------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| **5 Official Runtimes (Recommended)** | Codex / Claude Code / Agy CLI / Agy App / Gemini & OpenCode | `pier runtime add codex claude agy agy-app gemini opencode`             |
| **Generic ACP Agent**                 | Any custom agent speaking stdio ACP                         | `pier runtime add acp --options '{"id":"...","command":"..."}'`         |
| **Private / Custom ESM**              | Organization or custom adapters with zero core fork         | Implement `RuntimeExtension` v1 + `pier runtime add /abs/path/index.js` |

---

## 1. One-Command Install & Official Runtime Matrix

```sh
# Isolated install inside stateDir (no sudo; auto-falls back to npmjs on mirror 404, or pass --registry)
pier runtime add codex claude agy agy-app gemini opencode
pier runtime add acp --options '{"id":"team-agent","label":"Team Agent","command":"/opt/team/bin/agent","args":["--acp"]}'
pier runtime add @ai-pier/runtime-codex --options '{"profile":"/home/me/.codex"}'

# Inspect, upgrade, or remove (reload with `pier connect --restart && pier doctor`)
pier runtime list
pier runtime add codex --upgrade
pier runtime remove codex
```

| Official Package           | Core Capabilities                                                                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ai-pier/runtime-codex`   | Standard `read-only` / `ask` / `auto` / `full-access` modes, zero-turn `thread/fork`, live `turn/steer`; `0.1.28+` adds lossless merged `model_catalog_json`, zero `config.toml` mutation, and remote compaction fidelity |
| `@ai-pier/runtime-claude`  | `plan` / `ask` / `auto` / `full-access` modes, prompt-bearing `--resume --fork-session`, isolated proxy env; `0.1.27+` syncs `CLAUDE_CODE_AUTO_MODE_MODEL` on proxy launches                                              |
| `@ai-pier/runtime-agy`     | Native ACP `session/fork`, streaming deltas, image input, dynamic MCP & live approval-tier switching                                                                                                                      |
| `@ai-pier/runtime-agy-app` | Zero-config read-only discovery; bundled Sidecar `agentapi` bridge for replies, creation, images & MCP                                                                                                                    |
| `@ai-pier/runtime-acp`     | Generic stdio ACP adapter with `gemini` / `opencode` shorthands and multi-instance custom ACP agents                                                                                                                      |

- **Unified Timeline Semantics**: All official adapters render text + images in one bubble and separate `phase: 'commentary'` (folded steps) from `phase: 'final_answer'` (multiple wakeups under one `turnId` split cleanly into top-level replies).
- **Zero-Assumption Partial-CLI & 3-Tier Alerts**: Missing optional CLIs emit `cli_not_installed` (`severity: 'warning'`), keep startup unblocked and `pier doctor` at exit `0`; only genuine crashes or module failures emit `severity: 'error'` (exit `1`); offline paired nodes do not pollute the global sidebar.
- **Offline Installer & Manual `runtimes.json`**: Drop zero-option `.tgz` tarballs (`codex`, `claude`, `agy`, `agy-app`) beside `install.sh` (do **not** drop `ai-pier-runtime-acp-*.tgz` for bare auto-registration because it requires explicit `options` like `{"preset":"gemini"}`). Manual manifest lives at `~/.local/state/ai-pier/runtimes.json` (override via `PIER_RUNTIME_CONFIG`):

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

> **Agy approvals**: Inspect and approve/decline (or switch permission tier) on the native Agy CLI approval card; Agy App manages global policies in **Settings → Permissions / Auto-execution**.

### Provider Capability Passthrough & Runtime Protocol Fidelity

- **`ProviderCapabilities.remoteCompaction` Declaration & Passthrough**: Both custom gateways (`ProviderProfile` / `UpsertProviderInput`) and extension gateways (`ExtensionProviderDefinition`) accept optional `capabilities: { remoteCompaction: 'v2' }`. Core validates it fail-closed via `normalizeProviderCapabilities()` (rejecting unknown keys or values with `400 invalid_provider`, omitting the field when undeclared for zero extra overhead), preserves it across edits and forward-compatible `providers.json` reads, and passes it cleanly through Daemon and Broker launch chains.
- **Fail-Closed Stripping Across Protocol Translation**: When a gateway routes through a cross-protocol `ProviderTranslator`, upstream `profile.capabilities` are stripped fail-closed; downstream runtimes only receive `capabilities` if the `ProviderTranslationTarget` explicitly declares its own validated `capabilities`.
- **Zero-Degradation Runtime Fidelity**: Paired with `@ai-pier/runtime-codex@0.1.28` (lossless merged `model_catalog_json` for proxy channels, zero `~/.codex/config.toml` mutation, and zero-token fidelity guard) and `@ai-pier/runtime-claude@0.1.27` (syncing `CLAUDE_CODE_AUTO_MODE_MODEL` in proxy mode), proxy gateways avoid protocol degradation while native mode stays 100% untouched.

---

## 2. Authoring a Custom `RuntimeExtension` v1 (Contract Reference)

Default-export an object satisfying [`RuntimeExtension`](../packages/core/src/runtime.ts) from `@ai-pier/core/runtime`:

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

- `id` matches `adapter.agent` (starts with lowercase letter, `[a-z0-9-]`, `<= 24` chars); `source` uniquely identifies a persistent profile on disk.
- Required methods: `list`, `lookup`, `read`, `send`. Optional capabilities: `create`, `createModels`, `replyModels`, `permissionModes`, `interrupt`, `readHistory`, `readToolBody`, `readImage`, `readHtml`, `inspectApprovals`, `decideApproval`, `observe`, `close`, `supportsImageInput`, `supportsPierMcp`.
- Call `sessionMcp(source)` for dynamic MCP injection without coupling to daemon internals.

---

## 3. Publishing Official Runtime Extensions (OIDC)

[`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) publishes via `.github/workflows/release.yml` using GitHub Actions OIDC Trusted Publishing (`--provenance`):

- **Tags**: Push `codex-v<semver>`, `claude-v<semver>`, `agy-v<semver>`, `agy-app-v<semver>`, `acp-v<semver>`, or unified `v<semver>` (stable → `latest`, prerelease → `next`, idempotent skip).
- **Manual dispatch**: `gh workflow run release.yml -R ai-pier/runtime-extensions -f target=<all|codex|claude|agy|agy-app|acp> -f version=<semver> -f dry_run=false`.
- **Ordering**: Publish `ai-pier/pier` first when `@ai-pier/core` contracts change; trigger at most 2 tags per batch. See [Development & Automated Releases](./development.en.md#automated-oidc-releases-and-collaborator-publishing).
