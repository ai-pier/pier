# Runtime Extensions (Protocol v1)

**English** · [简体中文](./runtime-extensions.md) · [Home](../README.md) · [Architecture](./architecture.md)

Pier discovers and drives native agents through explicit local ESM modules implementing **`RuntimeExtension` v1** (`@ai-pier/core/runtime`). A hub routing remote sessions does not even need local runtime extensions installed — each paired node loads only the runtimes present on that machine.

| Repository                                                                    | Responsibility                                                                                                          |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| [`ai-pier/pier`](https://github.com/ai-pier/pier)                             | Core contracts, daemon, multi-device hub/node routing, SQLite journal, CLI, SDK, MCP server, React/Vue UI, and showcase |
| [`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) | Public runtime adapters (Codex CLI, Claude Code, Agy CLI, Agy App + Sidecar bridge)                                     |
| Custom / Private Extensions                                                   | Organization- or user-specific runtime adapters loaded locally without modifying the core daemon                        |

## Installing Extensions

### Option 1: One-Command CLI Install (Recommended — Zero JSON Editing)

```sh
# Install & register official runtimes into your state directory (no sudo needed)
pier runtime add codex claude agy agy-app

# Also accepts full npm package names, local .tgz tarballs, or absolute ESM paths
pier runtime add @ai-pier/runtime-codex --options '{"profile":"/home/me/.codex"}'
pier runtime add /abs/path/to/my-runtime/index.js

# List, upgrade, or remove registered runtimes
pier runtime list
pier runtime add codex --upgrade
pier runtime remove codex
```

Official `@ai-pier/runtime-*` packages automatically fall back to `https://registry.npmjs.org/` if a corporate mirror returns 404 (or pass `--registry <url>` explicitly).

### Option 2: Offline Installer / Manual `runtimes.json`

- **One-Command Installer**: Place the desired `ai-pier-runtime-*.tgz` tarballs next to `install.sh` ([Setup Guide](../packages/setup/README.md)).
- **Source / Custom Config**: Register absolute entry paths in `runtimes.json` inside your state directory (`~/.local/state/ai-pier/runtimes.json`, or override via `PIER_RUNTIME_CONFIG`):

```json
[
  {
    "module": "/path/to/ai-pier-extensions/dist/codex/index.js",
    "options": { "profile": "/home/me/.codex" }
  },
  {
    "module": "/path/to/ai-pier-extensions/dist/claude/index.js"
  }
]
```

Restart the daemon and run `pier doctor` to verify loaded runtimes, session counts, and capabilities.

## Authoring a Custom `RuntimeExtension`

Export a default object satisfying `RuntimeExtension` from `@ai-pier/core/runtime`:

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

### Contract Rules

- `id` matches `adapter.agent`: lowercase ASCII letters, digits, or hyphens, starting with a letter (`<= 24` chars).
- `source` uniquely identifies a persistent profile/instance on disk; Pier hashes `source` into the stable session ID namespace.
- Required adapter methods: `list`, `lookup`, `read`, `send`.
- Optional capabilities declared dynamically per runtime: `create`, `createModels`, `replyModels`, `permissionModes`, `interrupt`, `readHistory`, `readToolBody`, `readImage`, `readHtml`, `inspectApprovals`, `decideApproval`, `observe`, `close`, `supportsImageInput`, and `supportsPierMcp`.
- When supporting dynamic MCP injection for collaborative sessions, call `sessionMcp(source)` to obtain the daemon's stdio MCP server config and per-session access persistence without coupling to daemon internals.
