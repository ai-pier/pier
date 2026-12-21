# Runtime Extensions (Protocol v1)

**English** · [简体中文](./runtime-extensions.md) · [Home](../README.md) · [Architecture](./architecture.md)

Pier discovers and drives native agents through explicit local ESM modules implementing **`RuntimeExtension` v1** (`@ai-pier/core/runtime`). A hub routing remote sessions does not even need local runtime extensions installed — each paired node loads only the runtimes present on that machine.

| Repository                                                                    | Responsibility                                                                                                                                     |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`ai-pier/pier`](https://github.com/ai-pier/pier)                             | Core contracts, daemon, multi-device hub/node routing, SQLite journal, CLI, SDK, MCP server, React/Vue UI, and showcase                            |
| [`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) | Public runtime adapters (Codex CLI, Claude Code, Agy CLI, Agy App + Sidecar bridge, and generic ACP for Gemini CLI / OpenCode / custom ACP agents) |
| Custom / Private Extensions                                                   | Organization- or user-specific runtime adapters loaded locally without modifying the core daemon                                                   |

## Installing Extensions

### Option 1: One-Command CLI Install (Recommended — Zero JSON Editing)

```sh
# Install & register official runtimes into your state directory (no sudo needed)
pier runtime add codex claude agy agy-app gemini opencode

# Also accepts custom ACP agents, full npm package names, local .tgz tarballs, or absolute ESM paths
pier runtime add acp --options '{"id":"team-agent","label":"Team Agent","command":"/opt/team/bin/agent","args":["--acp"]}'
pier runtime add @ai-pier/runtime-codex --options '{"profile":"/home/me/.codex"}'
pier runtime add /abs/path/to/my-runtime/index.js

# List, upgrade, or remove registered runtimes
pier runtime list
pier runtime add codex --upgrade
pier runtime remove codex
```

Official `@ai-pier/runtime-*` packages automatically fall back to `https://registry.npmjs.org/` if a corporate mirror returns 404 (or pass `--registry <url>` explicitly).

### Option 2: Offline Installer / Manual `runtimes.json`

- **One-Command Installer**: Place the desired zero-option `ai-pier-runtime-*.tgz` tarballs (`codex`, `claude`, `agy`, `agy-app`) next to `install.sh` ([Setup Guide](../packages/setup/README.md)). Do **not** drop `ai-pier-runtime-acp-*.tgz` beside `install.sh` for bare auto-registration because `@ai-pier/runtime-acp` requires explicit `options` (for example `{"preset":"gemini"}`); in offline environments register the tarball after setup via `pier runtime add /abs/path/ai-pier-runtime-acp-<ver>.tgz --options '{"preset":"gemini"}'` or in `runtimes.json` (once installed, or online, you can use the `gemini` / `opencode` shorthands directly).
- **Source / Custom Config**: Register absolute entry paths in `runtimes.json` inside your state directory (`~/.local/state/ai-pier/runtimes.json`, or override via `PIER_RUNTIME_CONFIG`):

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

Restart the daemon and run `pier doctor` to verify loaded runtimes, session counts, and capabilities.

## Official runtime capabilities

All five official runtime packages (`@ai-pier/runtime-codex`, `@ai-pier/runtime-claude`, `@ai-pier/runtime-agy`, `@ai-pier/runtime-agy-app`, and `@ai-pier/runtime-acp`) are aligned on core controls and unified timeline semantics:

| Runtime Package            | Capabilities                                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ai-pier/runtime-codex`   | Adds standard **`read-only`** permission mode (aligning with server-enforced `maxPermissionMode` read-only locks), plus zero-turn `thread/fork` |
| `@ai-pier/runtime-claude`  | Supports `plan` / `ask` / `auto` / `full-access` permission modes, prompt-bearing `--resume --fork-session`, and isolated proxy gateway env     |
| `@ai-pier/runtime-agy`     | Adds native ACP **`session/fork`** (enabling native Fork and read-only fork), streaming deltas, image attachments, and dynamic MCP              |
| `@ai-pier/runtime-agy-app` | Zero-config read-only discovery; enable bundled Sidecar `agentapi` bridge for replies, session creation, image handoff, and MCP                 |
| `@ai-pier/runtime-acp`     | Generic stdio ACP adapter with `gemini` / `opencode` shorthands (`pier runtime add gemini opencode`) and multi-instance custom ACP agents       |

- **Unified Runtime Timeline Semantics**: All official adapters normalize messages to the same `@ai-pier/core` contract — rendering **text + images together inside the same bubble** and distinguishing `phase: 'commentary'` (folded into collapsible work steps) from `phase: 'final_answer'` (surfaced as top-level formal replies; multiple `final_answer` wakeups under the same `turnId` are split into independent top-level exchanges rather than folded under "Worked").
- **Zero-Assumption Partial-CLI & 3-Tier Source Alert Hierarchy**:
  - Registering multiple runtimes when only a subset of CLIs are installed never blocks startup: missing optional CLIs emit the canonical `cli_not_installed` code (`severity: 'warning'`), keep the main sidebar noise-free, leave `pier doctor` exiting `0`, and surface a calm installation hint inside **Plugins → Runtimes**.
  - Genuine failures (crashed installed CLI, scan timeout, broken extension module) remain `severity: 'error'`, render a compact collapsible sidebar notice, and exit `pier doctor` with `1`.
  - Paired devices that are currently **offline** suppress their stale cached `device.issues` from the global sidebar catalog while retaining durable history on the Devices inventory.

### Agy approvals and failures

When Agy CLI requests approval, inspect the action on the native approval card in the conversation. Choose a one-time approval, decline, or use the persistent option only when offered. If the session offers live permission modes, you can change the tier while the turn is waiting for approval, even when the composer is read-only. Check the card for any outstanding decision.

Agy App manages permissions globally. Change **Settings → Permissions / Auto-execution** in the native app for subsequent requests. If a turn fails, check its final status and the native error notice in the conversation. A reported failure can appear even when the assistant returned no final text.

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

## Publishing Official Runtime Extension Packages

[`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) publishes to npmjs via `.github/workflows/release.yml` using **GitHub Actions OIDC Trusted Publishing** (`--provenance`). Any collaborator with repository `write` permission can self-service publish after merging to `main` — no `npm login`, personal npm token, or 2FA required:

- **Per-package or unified tags**: Push `codex-v<semver>`, `claude-v<semver>`, `agy-v<semver>`, `agy-app-v<semver>`, or `acp-v<semver>` to release individual adapters at independent versions, or push `v<semver>` to publish all 5 packages together (stable versions → `latest`, prereleases such as `-rc.1`/`-beta.1` → `next`, already-published versions skipped idempotently).
- **Manual dispatch & dry run**: Run `gh workflow run release.yml -R ai-pier/runtime-extensions -f target=<all|codex|claude|agy|agy-app|acp> -f version=<semver> -f dry_run=false` (set `dry_run=true` to test verification and `npm publish --dry-run` first).
- **Ordering & concurrency limits**: When `@ai-pier/core` contracts change, **merge and publish `ai-pier/pier` first** before releasing `ai-pier/runtime-extensions`. When releasing multiple adapters independently, push or trigger **one at a time or at most 2 per batch** to stay within GitHub's 3-tag push limit and the workflow's `concurrency` queue.

See [Development, Testing & Automated Releases](./development.en.md#automated-oidc-releases-and-collaborator-publishing) for full commands, concurrency details, and new-package bootstrap steps.
