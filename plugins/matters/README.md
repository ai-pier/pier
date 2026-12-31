# `@ai-pier/plugin-matters`

Official **PierPlugin v1** reference capability plugin for [AI Pier](https://github.com/ai-pier/pier): recursive Matters (unlimited parent/child groups), inherited shared memory, session roster indexing with `updatedAt` dirty watermarks, multi-coordinator non-blocking delegation callbacks, CLI subcommands, dynamic MCP tools, bundled Agent Skill, and Web UI slots.

Zero core pollution: all Matters state lives strictly in `<stateDir>/matters.sqlite`, native sessions remain untouched, and standalone / `organize` sessions receive zero prompt injection.

## Collaboration model presets

Administrators can use the [preset workflow](../../docs/matters.en.md#collaboration-models) or the [HTTP API](../../docs/api.en.md). New coordinators and the nine delegation modes share the same workspace settings. A single explicit choice takes precedence.

The four official strategies assign a runtime, model tier and preferred effort to each role. Pass `providers` (e.g. `{"codex":"team"}`) to preview and apply to pin a compatible channel per runtime. Custom snapshots and evaluated profiles keep their exact settings.

A provider extension can declare optional read-only `modelTiers` directly on its `ExtensionProviderDefinition`. For example, a gateway serving Codex could return `modelTiers: { codex: { flagship: 'large', balanced: 'standard', fast: 'small' } }`. Each runtime entry may include an HTTPS `referenceUrl` and ISO `referenceDate`. A declared model must uniquely match a catalog ID, alias or slash-delimited suffix. Missing tiers use the channel or catalog default. If neither is set, review the first catalog entry before applying. The preview pins the resolved provider and model IDs. Unavailable or ambiguous mappings block application.

## Continue work after a fork or runtime switch

Use `pier fork <session>` for a native fork. To change runtimes, run `pier fork <session> --agent <id>` with a different target. The HTTP agent tool `session_fork` accepts the same target in `agent`. The stdio MCP tool only exposes the native fork. A switch starts a session with the source ID, title and a short excerpt from the latest assistant reply. Add essential instructions with `--text`.

Matters uses `onSessionCreated` to carry over the source matter, context mode and open delegations on either side of the handoff. If the source was coordinator, the successor takes over and the original remains a member with its history. A standalone session has no matter to inherit.

## When a child is ready for review

An `idle` child with pending `waiting` items still has background work. Matters defers review until that work clears. Repeated idle events or catalog updates for the same output consume no extra rounds. A new reply can count even in the same turn. Only completion of the coordinator review linked to that callback can automatically settle it.

## Install into Pier CLI / Daemon

```bash
# Shorthand alias (installs @ai-pier/plugin-matters into <stateDir>/plugin-packages)
pier plugin add matters

# Restart background daemon without unpairing devices
pier connect --restart

# Refresh combined Agent Skill (core + installed plugins)
pier skill install --target all
```

Once enabled:

- **CLI**: `pier matter start | list | create | update | show | context-pack | assign | unassign | note | dispatch | memory | delegate | delegations | delegation | escalate | handover`
- **MCP (`pier mcp`)**: dynamically registers Matters tools (`matters_list`, `matter_context`, `matter_context_pack_get`, `matter_context_pack_set`, `matter_create`, `matter_bootstrap`, `matter_session_note`, `matter_memory_upsert`, `matter_memory_delete`, `matter_assign`, `matter_dispatch`, `matter_delegate`, `matter_escalate`, `matter_handover`, `matter_intake_candidates`, `matter_route`, `matter_native_groups_list`, `matter_import_groups`, `matter_learn_habits`, `matter_preset_list`, `matter_preset_preview`, `matter_preset_apply`, `matter_preset_custom`) alongside Pier's core tools
- **Web UI**: dynamically mounts the Matters tree, one-step Create & Launch Lead drawer, 1-click standalone session promotion (`Start Matter as Coordinator`), `MatterDrawer` (overview, inherited memory, searchable session roster with inline note editing, delegations), thread header actions, NewSession selector, `@mention` priority ranker, and `<pier-matter>` bubble cleaner

## Embed in `@ai-pier/hub`

`@ai-pier/hub` defaults to `plugins: []` (zero capability plugins). Opt in explicitly when you want Matters in an embedded Hub:

```ts
import { createPierHub } from '@ai-pier/hub';
import { createMattersPlugin, MattersClient } from '@ai-pier/plugin-matters';
import { PierClient } from '@ai-pier/sdk';

const hub = createPierHub({
  stateDir: './pier-state',
  plugins: [createMattersPlugin()],
});

const baseUrl = await hub.listen({ host: '127.0.0.1', port: 4477 });
const client = new PierClient({ baseUrl, token: hub.masterToken });
const matters = new MattersClient(client);
const workspace = await matters.mattersWorkspace();
```

You can also pass a custom `MatterMemoryStore` to `createMattersPlugin({ memoryStore })` to back shared memory with an external store.

## Documentation

- [Recursive Matters, Memory & Delegation Guide](https://github.com/ai-pier/pier/blob/main/docs/matters.en.md) ([中文](https://github.com/ai-pier/pier/blob/main/docs/matters.md))
- [PierPlugin v1 Authoring Standard](https://github.com/ai-pier/pier/blob/main/docs/plugins.en.md) ([中文](https://github.com/ai-pier/pier/blob/main/docs/plugins.md))
