# Zero-Intrusion Philosophy & Control-Plane Mechanics

**English** · [简体中文](./zero-intrusion.md) · [Workspace & `@session`](./workspace.en.md) · [Matters Playbook](./matters.en.md) · [Plugins](./plugins.en.md) · [Architecture](./architecture.md)

**AI Pier keeps the Control Plane outside in a local daemon + isolated SQLite, and returns a clean context window to your native model.** Zero edits to `~/.codex` or `~/.claude`, zero hidden prompts on everyday turns, and zero trace if you stop using Pier.

![Prompt-Hijacking Wrappers vs AI Pier Zero-Intrusion Control Plane](./images/zero-intrusion-compare.en.png)

## 1. 30-Second Comparison: Wrappers vs AI Pier Control Plane

| Dimension                  | Traditional Prompt-Hijacking Wrappers                       | AI Pier Zero-Intrusion Control Plane                                           |
| -------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **Native Files & Config**  | Mutates `~/.codex` / `~/.claude` or wraps native storage    | **Zero edits** — native runtimes remain SSoT; return to native CLI anytime     |
| **Context & Prompt Cache** | Re-injects framework rules every turn, busting KV-Cache     | Standalone & `organize` = **strictly 0 bytes**, **95.1%–96.7%** cache hit rate |
| **Multi-Agent Callbacks**  | Prompt-coached callbacks that drift or fall back to polling | External `matters.sqlite` state machine + runtime events + pull-first reads    |

### Context Injection Boundaries

| Session Mode                            | Hidden Prompt Overhead / Turn       | Native Files | How Context & Collaboration Work                                                                         |
| --------------------------------------- | ----------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------- |
| **Standalone native session** (default) | **Strictly 0 bytes**                | Untouched    | Verbatim passthrough to Codex, Claude Code, Agy, or ACP                                                  |
| **Matter `organize` mode** (default)    | **Strictly 0 bytes**                | Untouched    | Grouping lives only in isolated `matters.sqlite`; 0 bytes in context                                     |
| **Pilot Mode** (opt-in)                 | **No repetition on ordinary turns** | Untouched    | New Pilot leads receive their role and behavior at creation. Existing standalone chats stay independent. |
| **Matter `collaborate` mode** (opt-in)  | **One-time compact pointer**        | Untouched    | Turn 1 adds a compact `<pier-matter>` pointer (or `coordinatorHint`); turns 2..N = 0                     |
| **Cross-session `@mention`** (explicit) | **Only when you type `@`**          | Untouched    | Controlled by `mode` (`auto` / `reference` / `summary`); lightweight ref on same-device / MCP            |

> **Verified Telemetry**: Across 182,196 measured local calls, standalone and `organize` sessions sustain **95.1%–96.7%** Prompt Cache read hit rates — matching direct native CLI usage.

---

## 2. Event-Driven Automatic Callbacks: State Machine, Zero Prompt Coaching

```mermaid
sequenceDiagram
  autonumber
  participant C as Coordinator Session
  participant E as Control-Plane Engine (matters.sqlite)
  participant R as Native Runtime (Codex / Claude / Agy)
  participant W as Parallel Child Sessions A / B

  C->>E: matter_dispatch creates delegation (status=active)
  E->>R: Starts child in isolated cwd / git worktree
  W-->>R: Native reasoning, coding & tests (zero callback coaching)
  R-->>E: Emits real lifecycle events (idle / waiting-approval / failed)
  Note over E: Persists active -> reviewing<br/>Coalesces siblings within callbackBatchWindowMs<br/>StallWatchdog escalates stalled tasks automatically
  E->>C: When Coordinator is idle, delivers one <pier-matter-events> batch
  C->>E: Reviews via on-demand session_read and settles to completed
```

### Four Source-Grounded Mechanisms

1. **Durable lifecycle state in `matters.sqlite`**: Tracks seven explicit delegation states (`active`, `reviewing`, `waiting-approval`, `needs-human`, `paused-by-human`, `completed`, `cancelled`) outside the core DB; restarts recover cleanly.
2. **Direct native runtime observation**: `RecursiveDelegationEngine` listens to real adapter streams (`running`, `waiting`, `idle`, `waiting-approval`, `failed`). Children never memorize callback scripts, and native approvals map directly to human sign-off.
3. **Non-interrupting coalescing window**: Receipts queue silently while the coordinator is busy, then merge within `callbackBatchWindowMs` (`0..60_000 ms`, base debounce `coalesceMs = 800 ms`) into a **single** `<pier-matter-events>` wakeup. Urgent events and the final sibling (`no_running_siblings`) flush immediately.
4. **Stall watchdog & round circuit breaker**: `StallWatchdog` monitors substantive progress (`reply`, `turn_completed`, `note`, `checklist`) with **zero LLM polling turns**; reaching `maxAutoRounds` (default `20`) trips cleanly to `needs-human`.

---

## 3. Multi-Agent Shared Memory: One-Time Pointer + Pull-First

```mermaid
flowchart LR
  subgraph CP["External State (matters.sqlite · Isolated from Native Dirs)"]
    MEM["Inherited Shared Memory<br/>Decisions · Conventions · Milestones"]
    ROS["Session Roster & Receipts<br/>receipt · summary · workState"]
  end

  subgraph CTX["Session Context (Compact & Clean)"]
    P1["Turn-1 &lt;pier-matter&gt; Pointer<br/>Matter ID · Role · Goal · memory_keys"]
    P2["Turns 2..N Regular Conversation<br/>0 Bytes Repeated Background Dump"]
  end

  P1 -->|"Pulls only what is needed<br/>matter_context / session_read"| CP
  CP -->|"Returns targeted slices"| P2
  P2 -->|"Writes concise outcomes<br/>matter_session_note / matter_memory_upsert"| CP
```

- **One-time `<pier-matter>` pointer**: Only opt-in `collaborate` sessions receive a compact turn-1 pointer (Matter ID, role, goal, `doneWhen`, up to 12 `memory_keys`); the Web UI collapses it into a clean pill and turns 2..N carry zero repeats.
- **Pull-on-demand memory & transcripts**: Agents read only what they need via `matter_context` (`onlyActive`, `query`) and `session_read` (`recentTurns`, `ifRevision`), or CLI equivalents `pier matter show` and `pier read`.
- **Server-authorized `@mention`**: Every target is checked by `authorizeMention`; `auto` passes a lightweight `reference` on the same device or with MCP enabled, attaching a concise digest only across devices without MCP.

---

## 4. Control-Plane Guarantees & Hard Plugin Isolation

| Capability                  | Implementation & Runtime Behavior                                                                      | Why It Stays Outside Prompts                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| **Queued Sending**          | `SessionQueueManager` persists follow-ups in SQLite and drains on turn settle                          | Event-driven draining with zero wasted turns                                    |
| **Idempotent Delivery**     | UUID `requestId` + per-session write locks + `SendJournal`; timeouts return `delivery_unknown`         | Prevents blind retries and duplicate edits                                      |
| **Process Fault Isolation** | Adapters run inside detached `runtime-broker` (`0600` Unix socket) with drain-replace                  | One wedged runtime never downs siblings                                         |
| **Atomic Handover**         | `matter_handover` switches coordinator and open delegations in one transaction (`409` on stale writes) | Transactional DB guardrail prevents dual leads                                  |
| **Hard Plugin Isolation**   | Static guards forbid Core / Daemon / SDK / Web from hardcoding any plugin ID                           | Official plugins mount via `PierPlugin v1`; core stays 100% intact without them |

> Core runs standalone with zero plugins (`npx -y @ai-pier/setup --minimal`). All official plugins (`matters`, `terminal`, `preview`, `files`, `git`, `screen`, `cron`, `usage`, `notify`, `sync`, plus optional `world`) mount through the exact same external control-plane contracts.

---

## 5. Verification Checklist (for Humans & Agents)

```sh
# 1. Inspect installed plugins (core works standalone with 0 plugins)
pier plugin list

# 2. Inspect Matter memory and session context modes (default members stay organize = 0 B)
pier matter show <matterId>

# 3. Explicitly control cross-session @mention scope (reference = lightweight ref, summary = digest)
pier send <sessionId> "Add a regression test based on that trace" --mention <peerSessionId>:reference

# 4. Remove the matters plugin with zero trace; all native threads immediately return to standalone
pier plugin remove matters && pier connect --restart
```

Continue reading: [Using the Workspace & `@session`](./workspace.en.md) · [Matters Playbook](./matters.en.md) · [PierPlugin v1 & Plugins](./plugins.en.md) · [Architecture & Embedding](./architecture.md)
