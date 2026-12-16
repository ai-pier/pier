# Recursive Matters, Shared Memory & Multi-Coordinator Delegation

**English** · [简体中文](./matters.md) · [Docs Home](./README.md) · [CLI, MCP & HTTP Reference](./api.en.md)

Pier loads zero plugins by default and exposes 7 read or 16 read-write MCP tools. Run `pier plugin add matters` to install `@ai-pier/plugin-matters`. Restart a running background daemon with `pier connect --restart` and start a new MCP connection for 9 read or 25 read-write tools. Embed with `createPierHub({ stateDir, plugins: [createMattersPlugin()] })`. See [PierPlugin v1](./plugins.en.md).

Running dozens of parallel coding-agent sessions across machines creates a classic trade-off: cramming everything into one long thread blocks your workflow, while spawning flat standalone sessions makes context impossible to track.

**Matters** is a **PierPlugin v1 package** for AI Pier that adds arbitrary-depth recursive session grouping, inherited pluggable memory, same-matter `@mention` priority, and non-blocking multi-coordinator recursive delegation — while keeping Pier Core minimal and native sessions completely unpolluted.

---

## Core Design Principles

1. **Matters & Standalone Sessions Coexist Side-by-Side**
   You are never forced to wrap every chat in a Matter. Root-level Matters and unassigned standalone sessions sit side-by-side in the Sidebar; if you have no active Matters, the UI renders zero extra chrome.
2. **Pluggable Extension Architecture with Zero Native Pollution**
   - Matters, memory, and delegation mount exclusively through the [`PierPlugin`](../packages/core/src/plugin.ts) host hooks and store state in an isolated `<stateDir>/matters.sqlite` database (never touching `pier.sqlite` or native agent files).
   - Disable the entire module cleanly via `pier plugin remove matters` and a daemon restart (or `plugins: []` when embedding the server).
   - **Strict Context Boundary**:
     - Standalone sessions: **zero injection**.
     - Sessions assigned with `contextMode: 'organize'` (member default): **zero injection**.
     - Sessions in `contextMode: 'collaborate'` receive a compact, **one-time** `<pier-matter>` pointer (on initial creation, or on the next reply after promoting an existing session — automatically stripped from chat bubbles in the Web UI). Full memory and peer state remain **pull-based via MCP**.
3. **Arbitrary-Depth Composable Recursion**
   - Matters form an arbitrary-depth tree (`parentId`, cycle-guarded with `409 matter_cycle`). Deleting an intermediate Matter automatically promotes its child Matters and returns its sessions to standalone without losing native history.
   - Any Matter may have **multiple coordinators (`role: 'coordinator'`)**, and any coordinator can supervise lower sessions while itself being supervised by a higher coordinator (strict DAG cycle check `409 delegation_cycle`).

---

## Inherited Shared Memory (Pluggable Backend)

Each Matter maintains concise Markdown memory entries keyed by slug (`repos`, `architecture`, `decisions`, `progress`, etc.):

- **Automatic Ancestor Inheritance**: Inspecting a child Matter (in `MatterDrawer`, `pier matter show`, or MCP `matter_context`) aggregates ancestor memory from root → parent (read-only) alongside the Matter's own entries.
- **Pull-First Token Discipline**: `<pier-matter>` includes only `memory_keys` (never full memory dumps). Agents pull exact context on demand with `matter_context` and record confirmed decisions with `matter_memory_upsert`.
- **Pluggable `MatterMemoryStore`**: Memory persistence is abstracted behind `MatterMemoryStore` (defaulting to `SqliteMatterMemoryStore`). Host platforms can inject external knowledge bases or vector memory stores via `createMattersPlugin({ memoryStore })`.

---

## Multi-Coordinator Non-Blocking Delegation

### Session roster and dispatch

1. Start with `matter_context` or `pier matter show`. Narrow a large roster with `onlyActive`, `query` and `includeDescendants`. Skip unrelated `fresh`, `done` and `archived` rows. Read only relevant `stale`, `unindexed` or matching sessions via `session_read` or `pier read`. After review or a milestone, share a short summary, tags and work state with other coordinators via `matter_session_note` or `pier matter note`.
2. **Every independent deliverable must use a formal Pier child via `matter_dispatch` or `pier matter dispatch`.** This includes development, investigation, multi-file edits, long tests and work needing visibility, intervention or acceptance. Never substitute a private runtime subagent (`invoke_subagent`, `Agent`, `spawn_agent`). Users and peers cannot see or take over those runs in the Matter. Reserve them for one-off, read-only lookups within one turn with no deliverable.
3. Pass your session ID as `supervisorSessionId` or `--supervisor` for callbacks and inheritance of runtime, directory, device and compatible settings. Switch only at the user's request or for a task-specific capability such as rigorous Codex/Claude review, image generation, multimodal interaction or execution on a remote `deviceId`. Check `workspace_devices` and `pier doctor` first. Use `session_send` or `pier send --as-agent` for coordinator updates so callbacks stay active.
4. Coordinators default to `collaborate`, ordinary member assignments to `organize` with no prompt injection. Explicit mode wins. Dispatched children collaborate.

Only `matter_sessions` in `<stateDir>/matters.sqlite` stores the index. No native writes or background LLM calls maintain it. Dispatch seeds a summary from the first 500 characters of the goal. A note snapshots the catalog's `updatedAt`. Later progress makes the entry stale. A callback updates only the digest. Completion closes a member's work after the last open delegation, leaving coordinators active. The Members tab supports search, active-only filtering and inline editing.

### Coordinator Playbook

Collaborating coordinators receive concise guidance covering four core behaviors:

1. **Coordinate Without Blocking — Check Before Spawning**: Call `matter_context` (and `session_read` as needed) to check inherited memory and active peer sessions before acting. If an existing session is already working on a related thread, inform the user first instead of spawning duplicates; if unassigned, dispatch a non-blocking child via `matter_dispatch` (optionally setting `childRole: 'coordinator'` for recursive delegation).
2. **Conflict Awareness & Proactive Broadcast**: When a user's new idea or scope change conflicts with or impacts running child sessions, proactively notify affected sessions via `session_send` and tell the user which sessions were updated.
3. **Active Memory Stewardship**: Persist background context, architectural constraints, and milestone decisions via `matter_memory_upsert` so future turns and child sessions stay aligned.
4. **Review & Escalation Boundary**: On completion callbacks, verify output via `session_read` — send focused follow-ups via `session_send` for clear gaps, close accepted work via `matter_delegate(status="completed")`, and escalate ambiguous decisions or high-risk choices via `matter_escalate`.

### Event-Driven State Machine & Guardrails

```mermaid
flowchart LR
  TOP["Top Coordinator M"] -->|"matter_dispatch (childRole=coordinator)"| MID["Mid Coordinator A"]
  MID -->|"matter_dispatch"| W1["Worker B1"]
  MID -->|"matter_dispatch"| W2["Worker B2"]
  W1 & W2 -->|"Coalesced into 1 wakeup when idle"| MID
  MID -->|"Bubbles up once all children completed"| TOP
  W1 -.->|"waiting-approval / circuit breaker / matter_escalate"| HUMAN["Needs Attention Queue"]
```

- **Coalesced Non-Interrupting Wakeups**: If a supervisor is `running` or `waiting-approval`, child completions queue silently and flush as a **single** coalesced `<pier-matter-events>` wakeup once the supervisor becomes `idle`.
- **Middle-Layer Bubble-Up Guard**: A middle-layer coordinator does not prematurely wake its own parent supervisor while it still has open child delegations.
- **Native Approval Transparency**: Native `waiting-approval` states propagate directly onto the delegation and surface in the workspace `Needs Attention` queue. With automatic wakeups enabled, the supervisor receives a notification without using a review round. Only the user handles approval.
- **Human Takeover Protection (`paused-by-human`)**: Sending a direct human message to a delegated child automatically pauses auto-callbacks for that delegation (whereas coordinator MCP `session_send` does not); auto-callbacks can be resumed anytime from `MatterDrawer`.
- **Circuit Breaker (`maxAutoRounds`)**: Each delegation defaults to `3` automatic review rounds (`0..10`), transitioning to `needs-human` with a structured escalation if exceeded.

---

## Usage Across Web UI, CLI, MCP & HTTP

### 1. Web Workspace

- **Create & Nest Matters**: Click the folder icon next to Refresh in the Sidebar to create a root Matter; click any Matter title to open `MatterDrawer` (create sub-Matters, inspect inherited & own memory, manage delegations, and toggle roles/modes).
- **Zero-Pollution Assignment & One-Time Intro**: Use the folder menu in `ThreadHeader` to assign/unassign existing sessions (`organize` by default). Promoting an existing session to `collaborate` automatically introduces its Matter role once on the next message (the drawer displays `参与协作 · 下次续聊告知` until delivered, then `参与协作 · 已告知`).
- **Scoped `@mention` Priority**: Typing `@` inside a Matter boosts same-Matter sessions first, then same-Matter-tree sessions, above unrelated standalone sessions.

### 2. CLI Commands

```sh
# Inspect workspace snapshot or list root matters
pier matter list
pier matter list --parent root

# Create arbitrary-depth matters
pier matter create "AI Pier" --summary "Multi-device agent substrate"
pier matter create "Runtime Extensions" --parent "$ROOT_ID" --max-auto-rounds 3

# Inspect context, inherited memory, members, and delegations
pier matter show "$MATTER_ID" --only-active --query layout --descendants
pier matter dispatch "$MATTER_ID" --supervisor "$LEAD_ID" --goal "Review layout" --acceptance "Check narrow screens"
pier matter note "$CHILD_ID" --summary "Reviewed narrow screens" --tags web,layout --state done
pier send "$CHILD_ID" --as-agent --text "Include the compact view"

# Assign/unassign sessions (member default --mode organize = zero injection; --mode collaborate = one-time role intro)
pier matter assign "$MATTER_ID" "$SESSION_ID" --role member
pier matter assign "$MATTER_ID" "$SESSION_ID" --role coordinator
pier matter unassign "$SESSION_ID"

# Read, upsert, or delete shared memory
pier matter memory "$MATTER_ID"
pier matter memory "$MATTER_ID" --set architecture --title "Core Principle" --content "Zero pollution for native sessions."
pier matter memory "$MATTER_ID" --delete architecture

# Manage recursive delegations & human escalations
pier matter delegate "$MATTER_ID" "$SUPERVISOR_ID" "$CHILD_ID" --goal "Ship tests and docs" --acceptance "All tests green"
pier matter escalate "$DELEGATION_ID" --reason "Confirm backwards compatibility" --option "Keep shim" --option "Drop legacy"
```

### 3. MCP Tools & HTTP API

The extension adds 9 MCP tools (see [api.en.md](./api.en.md)):

- Read (`read` / `read-write`): `matters_list`, `matter_context`
- Write / Orchestrate (`read-write`): `matter_session_note`, `matter_create`, `matter_memory_upsert`, `matter_memory_delete`, `matter_dispatch`, `matter_delegate`, `matter_escalate`

All REST routes live under admin-authenticated `/api/matters/*` (single-session share guests receive `403`). `POST /api/sessions` and `POST /api/workspace/sessions` accept an optional `pluginData.matters` payload.

### 4. Disabling or Customizing the Extension

```sh
# Disable Matters completely (/api/matters/* returns 404; core Pier is unaffected)
pier plugin remove matters
pier connect --restart
```

When embedding `@ai-pier/hub` / `buildServer`, pass `plugins: []` to omit it or `plugins: [createMattersPlugin({ memoryStore })]` to plug in a custom memory store.
