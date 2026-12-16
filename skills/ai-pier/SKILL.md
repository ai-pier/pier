---
name: ai-pier
description: >-
  Operate and orchestrate multi-device coding-agent sessions with the AI Pier CLI (`pier`) and MCP tools.
  Use when the user asks to discover, read, follow up on, mention (`@session`), wait for, create, fork, share,
  or group sessions across local and paired remote machines (Codex, Claude Code, Agy CLI/App), or to manage
  optional plugins, proxy providers,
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

## 3. Optional plugins

Use `pier plugin list` to inspect installed plugins, `pier plugin add <package-or-path>` to install trusted code, and `pier plugin remove <id>` to unregister it. Restart a running daemon with `pier connect --restart`. Run `pier skill print` to read installed playbooks.

On CLI workspaces, administrators can also manage bundled plugins in **Plugins**. After changing the installed set, restart the daemon, refresh the browser and reconnect MCP. Plugin-specific settings are available under **Configure** when the active plugin provides them.

## 4. MCP vs. CLI Selection

- Prefer available MCP tools for session operations.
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
pier skill print                                      # Print this SKILL.md (with version/plugin fingerprint) to stdout
pier skill status                                     # Check whether installed local Skill files match current CLI & plugins
pier skill install [--target agents|claude|codex|all] # Install or refresh ~/.agents/skills/ai-pier/SKILL.md
```

## 6. Keeping this Skill up to date

Each generated `SKILL.md` embeds a compact fingerprint (`<!-- pier-skill: cli=<version> plugins=<id@ver,...> -->`). `pier plugin add` and `pier plugin remove` automatically refresh any already-installed local Skill files.

When you upgrade `@ai-pier/cli`, add/remove plugins, or notice command flags differ from this playbook:

1. Run `pier skill status` to compare installed Skill fingerprints against the current CLI version and active plugins.
2. If `upToDate` is `false` (or you want the latest combined playbook immediately), run `pier skill install --target all` (or `pier skill print` to read without writing) to refresh local Skill files.
