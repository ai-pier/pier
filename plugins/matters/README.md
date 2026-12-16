# `@ai-pier/plugin-matters`

Official **PierPlugin v1** reference capability plugin for [AI Pier](https://github.com/ai-pier/pier): recursive Matters (unlimited parent/child groups), inherited shared memory, session roster indexing with `updatedAt` dirty watermarks, multi-coordinator non-blocking delegation callbacks, CLI subcommands, dynamic MCP tools, bundled Agent Skill, and Web UI slots.

Zero core pollution: all Matters state lives strictly in `<stateDir>/matters.sqlite`, native sessions remain untouched, and standalone / `organize` sessions receive zero prompt injection.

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

- **CLI**: `pier matter start | list | create | show | assign | unassign | note | dispatch | memory | delegate | delegations | delegation | escalate`
- **MCP (`pier mcp`)**: dynamically registers 10 `matter_*` tools (`matters_list`, `matter_context`, `matter_create`, `matter_bootstrap`, `matter_session_note`, `matter_memory_upsert`, `matter_memory_delete`, `matter_dispatch`, `matter_delegate`, `matter_escalate`) alongside Pier's 16 core tools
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
