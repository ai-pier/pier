# Zero-Intrusion Philosophy & Control-Plane Mechanics

**English** · [简体中文](./zero-intrusion.md) · [Repository Home](../README.md) · [Matters Playbook](./matters.en.md) · [Architecture & Embedding](./architecture.md)

A common frustration with agent wrappers and orchestration frameworks is silent context interference: hijacking native system prompts, injecting bulky workflow boilerplate on every turn, and mutating local CLI configuration files. That overhead shrinks the useful context window, breaks Prompt Cache (KV-Cache) reuse, and disrupts the native runtime's tuned tool-calling cadence.

**Zero-Intrusion is AI Pier's foundational design philosophy.** AI Pier separates the **Control Plane** from the **Context Plane**: delegation lifecycles, automatic callbacks, message queuing, native approvals, stall watchdogs, coordinator handovers, and plugins live in the external daemon and isolated storage, leaving your session context dedicated to your prompt, code, and native model reasoning.

---

## 1. At a Glance: Four-Tier Context Injection Boundaries

AI Pier enforces strict, auditable boundaries for every session mode:

| Session Mode                            | Hidden Prompt Overhead per Turn | Native Files & Config             | How Context & Collaboration Work                                                                         |
| --------------------------------------- | ------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **Standalone native session** (default) | **Strictly 0 bytes**            | Untouched; native runtime is SSoT | Prompts and images pass verbatim to Codex, Claude Code, Agy, or ACP, preserving reasoning & KV-Cache     |
| **Matter `organize` mode** (default)    | **Strictly 0 bytes**            | Untouched; grouping is external   | Membership lives only in isolated `matters.sqlite`; zero bytes are written into session context          |
| **Matter `collaborate` mode** (opt-in)  | **One-time compact pointer**    | Untouched; memory is external     | Turn 1 (or role promotion) adds a compact `<pier-matter>` pointer (or `coordinatorHint`); turns 2..N = 0 |
| **Cross-session `@mention`** (explicit) | **Only when you type `@`**      | Untouched; server-authorized      | Controlled explicitly by `mode` (`auto` / `reference` / `summary`); lightweight ref on same-device / MCP |

> **Verified Telemetry**: Across 182,196 measured local calls, standalone and `organize` sessions sustain **95.1%–96.7%** Prompt Cache (KV-Cache) read hit rates — matching direct native CLI usage. Stop AI Pier at any moment and reopen the exact same thread in `~/.codex`, `~/.claude`, or your native app with zero lost history.

---

## 2. How Automatic Callbacks Work: Event-Driven State Machine

Many multi-agent wrappers rely on prompt coaching — repeating instructions inside the LLM prompt telling child agents to call a webhook or emit a sentinel token when finished. As threads grow long, models drift, callbacks silently drop, and supervisors fall back to wasteful polling loops.

AI Pier implements deterministic callbacks in the control plane using a **durable state machine, native runtime event observation, and a coalescing batch window**:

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

1. **Durable lifecycle state in isolated `matters.sqlite`**: Every dispatched task (`delegation`) is persisted outside the core database with seven explicit lifecycle states (`active`, `reviewing`, `waiting-approval`, `needs-human`, `paused-by-human`, `completed`, `cancelled`). Across daemon restarts, active delegations and batch deadlines recover cleanly from disk without relying on in-memory state or model recall.
2. **Direct observation of native runtime transitions**: `RecursiveDelegationEngine` listens to real activity streams emitted by native runtime adapters, distinguishing active execution (`running`), pending background work (`waiting`), settled turns (`idle`), native approval prompts (`waiting-approval`), and terminal failures (`failed`). Child sessions focus purely on their engineering task without memorizing callback commands, while native approval prompts mirror straight to `waiting-approval` so approval authority stays with the human.
3. **Non-interrupting coalescing & batch window (`coalesceMs` and `callbackBatchWindowMs`)**: While the coordinator is `running` or `waiting-approval`, finished child receipts queue silently in the control plane without interrupting your active conversation. When parallel siblings finish around the same time, `computeCallbackBatchDelay` merges their structured receipts (`receipt`, `doneWhen` checklist items, and concise digests) within the Matter's `callbackBatchWindowMs` window (`0..60_000 ms`, base debounce `coalesceMs = 800 ms`) into a **single** `<pier-matter-events>` wakeup; urgent events (`waiting-approval`, `needs-human`, or explicit escalations) and the final running sibling (`no_running_siblings`) flush immediately.
4. **Control-plane stall watchdog (`stallTimeoutMs`) & round circuit breaker (`maxAutoRounds`)**: `StallWatchdog` tracks substantive child progress (`reply`, `turn_completed`, `note`, `checklist`) on an external daemon timer and alerts or escalates past `stallTimeoutMs` using **zero LLM polling turns**. Reaching `maxAutoRounds` (default `20`, configurable `0..100`) trips cleanly into `needs-human`, surfacing a structured decision card for human sign-off.

---

## 3. How Multi-Agent Collaboration & Shared Memory Work: Pull-First

To keep multi-session coordination crisp without pasting multi-kilobyte project briefs into every prompt, AI Pier combines **externalized storage, one-time compact pointers, and on-demand reads**:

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

1. **One-time compact `<pier-matter>` role pointer**: Only opt-in `collaborate` sessions (coordinators and dispatched children) receive a compact `<pier-matter>` block on turn 1 or the first turn after role promotion, carrying only Matter identity, role, goal, `doneWhen` checklist, and up to 12 `memory_keys` identifiers. Promoting an existing thread in place returns a concise `coordinatorHint` in the tool receipt and marks the session introduced so the next user turn skips duplicate injection; the Web UI collapses the header into a tidy pill, and turns 2..N carry zero repeated background text.
2. **Pull-on-demand shared memory and peer transcripts**: Architecture decisions, repository rules, and milestones live in external `matters.sqlite` shared memory, while concise child summaries and structured `receipt` objects live in the session roster. Agents fetch context only when needed through read-only tools — `matter_context` (with `onlyActive` and `query` filters) and `session_read` (with `recentTurns` windowing and `ifRevision` checks); runtimes without MCP use the equivalent CLI commands `pier matter show` and `pier read`.
3. **Explicit user-controlled cross-session `@mention` scope**: Regular sessions stay silent and Pier never splices sibling transcripts behind the scenes. When you explicitly type `@` or pass `--mention <sessionId[:auto|reference|summary]>`, `resolveMentionSummaryNeed` authorizes every target (`authorizeMention`) and resolves according to the requested mode: `auto` (default) sends a lightweight `reference` on the same device or when the receiver has Pier MCP enabled and attaches a timeout-bounded concise digest only across devices without MCP; `reference` forces a lightweight reference with zero digest text; `summary` explicitly attaches a concise digest of the target session's latest exchange.

---

## 4. Clean Separation Between Control Plane and Plugins

Beyond callbacks and shared memory, AI Pier places every reliability and coordination primitive in the daemon control plane while keeping plugins strictly decoupled from the core substrate:

| Control-Plane Capability        | Implementation & Runtime Behavior                                                                                                                                                   | Why It Stays Outside Prompts                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **Queued Sending**              | `SessionQueueManager` persists queued follow-ups in SQLite and drains them in order once the active turn settles                                                                    | Queueing and draining run on daemon events with zero wasted model turns        |
| **Idempotent Delivery**         | Every write carries a UUID `requestId` guarded by per-session write locks & `SendJournal`; uncertain timeouts return `delivery_unknown`                                             | Eliminates blind retries that risk duplicate edits or repeated shell commands  |
| **Process Fault Isolation**     | Native adapters run inside a detached `runtime-broker` (`0600` Unix socket); daemon reloads reconnect and drain-replace cleanly                                                     | Active turns survive restarts and one wedged runtime never takes down siblings |
| **Atomic Coordinator Handover** | `matter_handover` reassigns the coordinator role and all open delegations in one transaction, rebinding callbacks and rejecting stale dispatches with `409 coordinator_handed_over` | Enforced by transactional DB guardrails preventing dual-coordinator collisions |
| **Hard Plugin Isolation**       | Static test guards forbid Core (`@ai-pier/core`), Daemon, SDK, React/Vue, and Web from hardcoding any concrete plugin ID or term                                                    | All 10 official plugins mount outside native sessions via `PierPlugin v1`      |

> Core and the 10 official plugins (`matters`, `terminal`, `preview`, `files`, `git`, `screen`, `cron`, `usage`, `notify`, `sync`) remain strictly layered. Disabling any plugin — or bootstrapping with zero plugins via `npx -y @ai-pier/setup --minimal` — leaves native chat, cross-device `@session`, and multi-device control 100% intact. Optional extensions (such as `@ai-pier/plugin-succession` or custom third-party plugins) mount through the exact same external control-plane contracts.

---

## 5. Verification Checklist (for Humans & Agents)

Inspect your running instance's zero-intrusion and isolation boundaries at any time:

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

Further reading:

- [Architecture, Lifecycle & Embedding](./architecture.md) (the Interactive Architecture portal also lets you compare Standalone vs. Matters Collaboration payloads live)
- [Matters, Shared Memory & Coordinator Playbook](./matters.en.md)
- [Using the Workspace & `@session` Mentions](./workspace.en.md)
- [PierPlugin v1 & 10 Official Plugins](./plugins.en.md)
