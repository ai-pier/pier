---
name: ai-pier
description: >-
  Operate and orchestrate multi-device coding-agent sessions with the AI Pier CLI (`pier`) and MCP tools.
  Use when the user asks to discover, read, follow up on, mention (`@session`), wait for, create, fork, share,
  or group sessions across local and paired remote machines (Codex, Claude Code, Agy CLI/App), or to manage
  recursive Matters (`pier matter`), shared inherited memory, multi-coordinator delegations, proxy providers,
  runtimes, or Tailscale zero-server exposure.
---

# AI Pier CLI & Multi-Device Session Orchestration

Use `pier` to discover, inspect, coordinate, and organize native Agent sessions across paired machines without modifying native agent storage or polluting standalone sessions.

All `pier` subcommands print structured JSON to `stdout` (diagnostic hints go to `stderr`).

## 1. Quick Orientation & Environment

Before running commands against a custom port or state directory, check whether the user or environment sets `PIER_PORT` (default `4477`) and `PIER_STATE_DIR` (default `~/.local/state/ai-pier`).

```sh
pier status           # Daemon running state, PID, role (hub/node), paired devices, tailscaleOrigin
pier doctor           # Registered runtimes (canCreate), session counts per runtime, source issues
pier workspace-devices # Online devices across hub + nodes and each device's creationAgents
```

If `pier` is not in `PATH` inside a repo checkout, substitute `pnpm pier` or `node apps/daemon/src/cli.ts`.

## 2. Discover, Read, Message & Wait (Never Poll in a Loop)

- **List or search sessions**:
  ```sh
  pier list                                           # Full catalog: { sessions: [{ id, agent, nativeId, title, cwd, updatedAt, activity, device? }], issues }
  pier find --workspace "keyword"                     # Search across hub + all paired devices
  pier find --workspace --device "$DEVICE_ID" --agent codex "topic"
  ```
- **Read compact recent turns** (preferred over raw transcript dumps):
  ```sh
  pier read "$SESSION_ID" --turns 2
  # JSON shape: { changed, revision, conversation: { session: { id, title, activity, updatedAt }, exchanges: [{ id, turnId, turnStatus, messages: [{ role, text, presentation? }] }], hasEarlier } }
  ```
- **Send a message (with idempotent UUID & optional `@session` mentions)**:
  ```sh
  OP_ID=$(node -e 'console.log(crypto.randomUUID())')
  pier send "$SESSION_ID" --text "Cross-check with @PeerSession" --mention "$PEER_SESSION_ID" --request-id "$OP_ID"
  # --mention accepts <sessionId>[:auto|reference|summary] and may be repeated.
  pier trace "$OP_ID"   # Check delivery receipt if a network call was interrupted
  ```
- **Wait for completion WITHOUT polling**:
  ```sh
  pier wait "$SESSION_ID" --timeout 300               # Event-driven wait until idle / failed / interrupted / waiting-approval
  ```
- **Create or Fork sessions**:
  ```sh
  pier create --agent codex --cwd /path/to/repo --text "Investigate issue" [--provider gw --model gpt-5.4] [--mention "$OTHER_ID"]
  pier fork "$SESSION_ID" --provider gw [--text "Continue on proxy gateway"]
  ```

## 3. Recursive Matters, Shared Memory & Multi-Coordinator Delegation

Matters provide arbitrary-depth recursive grouping (`parentId`), ancestor-inherited shared memory, and non-blocking multi-coordinator delegation in an isolated `matters.sqlite` database.

### Critical Purity Rule (Zero Pollution)

- **Organizing existing sessions**: ALWAYS default to `--mode organize` unless the user explicitly asks to activate coordinator/collaboration prompts on that existing session. `organize` records grouping metadata ONLY — zero prompt injection.
- **Collaborating sessions (`--mode collaborate`)**: receive a compact, **one-time** `<pier-matter>` role pointer (on creation or on the next reply after switching an existing session to `collaborate`). Do NOT dump long context manually when shared memory is available.

### Common `pier matter` Commands

```sh
# 1. Inspect workspace Matters snapshot or list children
pier matter list                                      # { enabled, revision, matters, bindings, delegations, memoryCounts }
pier matter list --parent root                        # Root-level matters only

# 2. Create root or nested sub-Matters (arbitrary depth, cycle-guarded)
pier matter create "Project X" --summary "Scope and goals"
pier matter create "Backend" --parent "$ROOT_MATTER_ID" --max-auto-rounds 3

# 3. Inspect a Matter (ancestors, children, inherited + own memory, members, delegations)
pier matter show "$MATTER_ID"

# 4. Assign or unassign sessions
pier matter assign "$MATTER_ID" "$SESSION_ID" --role member --mode organize
pier matter assign "$MATTER_ID" "$LEAD_ID" --role coordinator --mode collaborate
pier matter unassign "$SESSION_ID"                    # Returns session to standalone

# 5. Read / upsert / delete shared memory (lowercase slug keys: ^[a-z0-9][a-z0-9._-]{0,63}$)
pier matter memory "$MATTER_ID"
pier matter memory "$MATTER_ID" --set architecture --title "Architecture" --content "Key invariants..."
pier matter memory "$MATTER_ID" --delete architecture

# 6. Recursive delegation & human escalation
pier matter delegate "$MATTER_ID" "$SUPERVISOR_ID" "$CHILD_ID" --goal "Ship feature" --acceptance "Tests green"
pier matter escalate "$DELEGATION_ID" --reason "Need architecture sign-off" --option "Option A" --option "Option B"
```

### Standard Playbook: Organize & Summarize Existing Sessions into a Matter

When the user asks you to group existing sessions for a project/topic and summarize progress:

1. Run `pier list` and `pier matter list` to inspect all sessions and existing Matters.
2. Filter carefully by `title`, `cwd`, `agent`, and `updatedAt` — exclude unrelated projects or throwaway test probes unless put in a dedicated child Matter.
3. For key active sessions, call `pier read "$SESSION_ID" --turns 1` and read `conversation.exchanges.at(-1).messages` to verify actual relevance and extract real current progress.
4. Create the root Matter (and optional sub-Matters) with `pier matter create`.
5. Assign sessions with `pier matter assign ... --mode organize` (marking the primary thread(s) `--role coordinator`).
6. Save a concise factual progress/background summary into root memory with `pier matter memory "$ROOT_ID" --set progress --title "..." --content "..."`.

### Standard Playbook: Acting as a Matter Coordinator

When you are a Matter `coordinator` (with MCP tools `matter_*` or via `pier` CLI):

1. **Check before spawning**: Read `matter_context` (or `pier matter show`) and `session_read` first. If an existing session is already handling a related task, report its status to the user before creating a new session.
2. **Dispatch non-blocking**: Handle quick lookups, status summaries, and light coordination directly; for standalone deliverables or longer execution threads (feature dev, multi-file edits, long test suites, cross-device work), spawn a child via `matter_dispatch` (set `childRole: "coordinator"` for recursive sub-coordinators) and keep the main thread responsive.
3. **Broadcast conflicts**: If new user requirements conflict with or affect running child sessions, notify those sessions via `session_send` (`pier send`) and report who was notified.
4. **Steward shared memory**: Record settled constraints, architecture choices, and milestones with `matter_memory_upsert` (`pier matter memory --set`).
5. **Review & escalate**: Review completed child sessions via `session_read`, send focused fixes with `session_send`, close accepted delegations via `matter_delegate(status="completed")`, and call `matter_escalate` when human sign-off is required.

## 4. MCP vs. CLI Selection

- If your current session already has Pier MCP tools mounted (`sessions_find`, `session_read`, `session_wait`, `session_send`, `matter_context`, `matter_dispatch`, `matter_delegate`, `matter_escalate`, `matter_memory_upsert`), **prefer the MCP tools** (especially `matter_dispatch` and `session_send`, which are recognized by the daemon as internal agent actions and do not trigger human-takeover pauses on delegated children).
- If your session does not have Pier MCP mounted, use the `pier` CLI directly in the shell.

## 5. Runtime, Multi-Device, Tailscale & Sharing Reference

```sh
# Runtimes & background daemon
pier runtime add codex claude agy-app                 # Register runtimes
pier connect [--restart]                              # Start or reload background daemon without unpairing
pier open --print                                     # One-time login link (forward port 4477 over SSH)

# Zero-server personal HTTPS (Tailscale Serve) & pairing
pier expose tailscale                                 # Enable private HTTPS + print pair command
pier expose status | pier expose off
pier open --tailscale --print
pier pair-code [--origin https://pier.example]
pier connect --hub https://pier.example --pair ABCD-EFGH

# Model providers & single-session password sharing
pier provider list | pier provider add <id> --wire-api openai-responses --base-url ... --verify
pier share create "$SESSION_ID" --mode read-only --ttl 24
pier share revoke "$SESSION_ID" "$SHARE_ID"

# Self-discovery & installing this Skill for other Agents
pier skill print                                      # Print this SKILL.md to stdout
pier skill install [--target agents|claude|codex|all] # Install into ~/.agents/skills/ai-pier/SKILL.md
```
