# Matters, Shared Memory & Coordinator Playbook

**English** · [简体中文](./matters.md) · [Docs Home](./README.md) · [CLI, MCP & HTTP Reference](./api.en.md)

A **Matter** is a dedicated long-lived workspace for **an entire product or ongoing theme**, built to carry work continuously across days and sessions. Inside any Matter, you only need to understand **two things**:

1. **Long-Lived Shared Memory**: strictly isolated across different products or directions, accumulating decisions, facts, and conventions over time and loaded on demand when needed.
2. **Interconnected Collaborating Sessions**: different Matters have their own coordinators, and **a single Matter can also attach multiple coordinators side-by-side by phase or track**. You can click into any active execution session anytime to chat details directly, and whenever an everyday thread grows bigger, promote it in place into a new Matter or coordinator with one sentence.

Pier loads **zero plugins by default** (7 read or 16 read-write core MCP tools). Installing `@ai-pier/plugin-matters` (`pier plugin add matters`) and restarting the daemon unlocks Matter workspaces, shared memory, a searchable session roster, and multi-coordinator collaboration — while keeping Pier Core minimal and native sessions completely unpolluted. See [PierPlugin v1](./plugins.en.md).

### Start From Any Ordinary Chat, Promote In Place When It Grows

No upfront setup ceremony or template checklist required. Chat naturally in any standalone thread, and when the work grows into something larger, use any of the three one-step paths below to promote it into a Matter and Coordinator:

- **Option 1 (Recommended): Send one sentence to any ongoing Agent session to self-bootstrap in place**

  Whether you are already chatting in Codex, Claude Code, or Agy, simply paste this prompt into that standalone thread:

  ```text
  Spin up a new AI Pier Matter for "<Project or Topic>", promote this current session in-place as its Coordinator, and save the background and goals we just discussed into shared memory ("context"). Then break the work down, dispatch parallel child sessions, and coordinate verification from here.
  ```

  The Agent locates its own `sessionId` and runs a single `matter_bootstrap` (MCP) or `pier matter start "<Title>" --session "$SELF_ID" --memory "..."` (CLI) call — creating the Matter, seeding shared memory, promoting itself to Coordinator, and immediately moving into delegation.

- **Option 2: Web UI "New Matter" one-step Coordinator launch**

  Click **`+`** (**New Matter**) in the Sidebar, enter a title, and type your opening goal inside **"Launch Coordinator Session (Optional)"**, then press **Enter**. It automatically inherits the current session's runtime (Agent) and working directory (`cwd`), creates the Matter, launches the Coordinator, and focuses straight onto it.

- **Option 3: Web Sidebar 1-click promotion from any Standalone session**

  Already deep in a standalone chat that deserves its own Matter? Click **`⋯`** or **right-click** the session row and pick **"Start Matter as Coordinator"**. The dialog pre-fills the session title as the Matter name — press **Enter** to promote it in place in 1 second and jump straight into the new Matter view.

```sh
# One CLI command does the exact same thing (promote in-place OR launch a fresh Coordinator)
pier matter start "Web Platform" --session "$SELF_ID" --memory "Main repo ~/workspace/acme-app; isolated worktrees"
pier matter start "Web Platform" --prompt "Map v1.0 parallel tracks and dispatch children" --cwd ~/workspace/acme-app
```

When you run high-concurrency engineering work across multiple repositories, branches, and devices, stuffing everything into one thread stalls your conversation, while spawning dozens of flat sessions makes context impossible to track. This playbook distills the battle-tested workflow — **"Just tell the Coordinator → Coordinator splits and dispatches parallel children using shared memory and the roster → Children deliver & run real E2E verification in isolated git worktrees and auto-callback → Coordinator verifies, integrates, and ships"** — so you can adopt it in five minutes.

---

## 1. Why "Just Tell the Coordinator" Works

The biggest bottleneck in multi-agent engineering is the human acting as a manual router: re-pasting project rules into every fresh thread, polling statuses, untangling conflicting edits, and hopping between windows to verify results. **Matters + Inherited Shared Memory + Coordinator** collapses that overhead into one non-blocking closed loop:

```mermaid
flowchart TB
  H["Human / Owner<br/>Goals · Priorities · Sign-off"]
  C["Coordinator<br/>Decompose · Deduplicate · Integrate"]
  POOL["Parallel Child Sessions (Isolated git worktrees)<br/>Child A: Backend API · worktree 1<br/>Child B: Frontend UI · worktree 2<br/>Child C: Cross-Model Audit · remote box"]

  subgraph CTX["Matter Context (matters.sqlite · On-Demand)"]
    MEM["Inherited Shared Memory<br/>repos / principles / e2e / release"]
    ROS["Session Roster<br/>active / fresh / stale / done"]
  end

  ESC["Needs Attention<br/>& Thread-Top Action Card"]

  H <-->|"Non-blocking chat"| C
  C <-->|"context / memory / note"| CTX
  C <-->|"matter_dispatch<br/>E2E & coalesced callback"| POOL
  POOL -.->|"Pulls memory on turn 1"| CTX
  POOL -.->|"Approval / breaker / escalate"| ESC
  ESC -->|"1-click decision<br/>or reply auto-clears"| H
```

### Coordinator vs. Child Session Responsibilities

| Dimension                       | Coordinator (`coordinator`)                                                                                                                                       | Execution Child (`member`)                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Primary Role**                | Understands goals, deduplicates active threads, splits work, broadcasts conflicts, reviews results, and integrates                                                | Focuses deeply on one concrete deliverable, runs full self-verification, and leaves a clean local commit                               |
| **Conversation Cadence**        | **Always non-blocking**: answers quick questions directly and dispatches heavy work immediately                                                                   | Runs long multi-step execution and automatically wakes the Coordinator upon completion                                                 |
| **Workspace & Git Scope**       | Orchestrates branches and merges; avoids getting bogged down in large multi-file edits                                                                            | Owns an isolated `git worktree` and explicit file write boundaries; commits locally only, never `git push`                             |
| **Shared Memory & Roster**      | Persists decisions via `matter_memory_upsert` and maintains roster notes via `matter_session_note`                                                                | Pulls inherited memory on demand via `matter_context` / `pier matter show`; surfaces clear blockers and options                        |
| **Multi-Coordinator & Nesting** | **A single Matter can attach multiple coordinators side-by-side by phase or track**; complex tracks can also spawn a sub-coordinator (`childRole: "coordinator"`) | Open any execution child anytime to chat details directly; automatically transitions to `done` when its last open delegation completes |

### Formal Matter Child Sessions vs. Private Runtime Subagents

Keeping this boundary strict is essential for visibility and reliability:

| Criterion                   | Formal Matter Child (`matter_dispatch` / `pier matter dispatch`)                                                                                                           | Private Runtime Subagent (`invoke_subagent` / `Agent` / `spawn_agent`)                                                    |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **When to Use**             | **Every independent deliverable**: feature coding, debugging, multi-file edits, long test runs, docs upgrades, or any task needing visibility, intervention, or acceptance | **Strictly one-off, single-turn read-only lookups** with no independent deliverable (e.g. quickly inspecting a few files) |
| **Matter Visibility**       | Appears natively in the Web Sidebar, session roster, and delegation board with live streaming                                                                              | Completely invisible to the user and peer coordinators inside the Matter                                                  |
| **Takeover & Intervention** | User can inspect live output, reply, explicitly take over, handle native approvals, or click thread-top decision cards                                                     | Cannot be inspected, taken over, accepted, or `@mentioned` across the Matter                                              |
| **Lifecycle & Callbacks**   | Coalesced `<pier-matter-events>` callbacks, state machine, and `maxAutoRounds` circuit breaker                                                                             | No delegation lifecycle or structured escalation                                                                          |

> **Hard Rule**: Never substitute a private runtime subagent for an independent engineering deliverable. Always dispatch a formal Pier child session via `matter_dispatch` or `pier matter dispatch`.

### Zero-Pollution, Minimal-Intrusion & Pluggable Design

> For the complete source-grounded deep dive, read **[Zero-Intrusion Philosophy & Control-Plane Mechanics](./zero-intrusion.en.md)** (covering the four-tier injection boundary, event-driven callback state machine, `callbackBatchWindowMs` batching, `stallTimeoutMs` watchdog, and pull-first shared memory).

- **Zero Interference & Seamless Native Switching**: Standalone and organize-only (`organize`) sessions receive **zero injected context** — prompts pass through verbatim to native runtimes so model quality and context budgets stay completely untouched, letting you move freely between native CLIs/apps and AI Pier without friction.
- **On-Demand Collaboration Without Prompt Bloat**: Collaborative (`collaborate`) sessions receive only a compact, one-time `<pier-matter>` role pointer on initial turn (or first Pier send after binding); promoting an existing session in-place as coordinator via `matter_bootstrap`, `matter_assign(role="coordinator")`, or `pier matter assign --role coordinator` immediately returns the full coordinator `instruction` (including role & delegation rules) alongside the concise `coordinatorHint` (and marks self-promoted MCP sessions as introduced so the next user turn does not duplicate-inject). Full memory and session rosters stay strictly loaded on demand via MCP/CLI with zero runtime-adapter coupling.
- **Strict State Isolation**: All Matter trees, shared memory, session roster notes, and delegations live in an isolated `<stateDir>/matters.sqlite` database. Pier never touches `pier.sqlite` or native agent files; running `pier plugin remove matters` and restarting cleanly disables the entire feature.
- **Matters & Standalone Coexist Side-by-Side**: You never have to force every chat into a Matter. With zero active Matters, the Sidebar adds no extra chrome.
- **Strict Injection Boundary**: Standalone sessions receive **zero injection**. Sessions assigned in `organize` mode (the default for ordinary members) receive **zero injection**. Only sessions in `collaborate` mode (default for coordinators and dispatched children) receive a compact, **one-time** `<pier-matter>` pointer (automatically rendered as a clean pill in the Web UI) on creation or on the next reply after promotion; full memory stays on-demand.
- **Arbitrary Depth & Cycle Guards**: Matters nest to arbitrary depth (`parentId`, guarded by `409 matter_cycle`; deleting an intermediate Matter promotes its children and returns sessions to standalone). Multi-coordinator delegation enforces a strict DAG (`409 delegation_cycle`).

---

## 2. 5-Minute Quickstart

### Step 1: Install & Enable the Official Plugin Suite

Pair `@ai-pier/plugin-matters` with `@ai-pier/plugin-terminal` and `@ai-pier/plugin-preview` so you can coordinate sessions, inspect `file://` artifacts, run commands, and preview local web apps side-by-side:

```sh
# 1. Install the three official plugins
#    (shorthand also works: pier plugin add matters terminal preview)
pier plugin add \
  @ai-pier/plugin-matters \
  @ai-pier/plugin-terminal \
  @ai-pier/plugin-preview
pier plugin list

# 2. Reload a running background daemon without unpairing devices
pier connect --restart

# 3. Refresh combined Agent Skill (core + plugins), reconnect MCP & reload
pier skill install --target all
```

### Step 2: Create a Matter, Designate a Coordinator & Seed Shared Memory

The examples below use a generic open-source project `Web Platform` (`acme/app`). Swap in your own project title and repository path:

```sh
# 1. Create a root Matter (capture the returned JSON id as ROOT_ID)
pier matter create "Web Platform" \
  --summary "Core web platform development and release coordination" \
  --max-auto-rounds 20

# 2. Nest a child Matter (inherits root memory; capture id as RELEASE_ID)
pier matter create "Release v1.0" \
  --parent "$ROOT_ID" \
  --summary "v1.0 parallel tracks, E2E verification, and release prep"

# 3. Designate a Coordinator (or click "+ New" in Web UI Matter header)
pier matter assign "$ROOT_ID" "$LEAD_SESSION_ID" --role coordinator

# 4. Seed optional shared memory as you go (see Section 3 for common examples)
pier matter memory "$ROOT_ID" \
  --set repos \
  --title "Repository Paths & Worktree Isolation" \
  --content "Main repo ~/workspace/acme-app; isolated worktrees only."
```

![Multi-level Matter tree and ⌘J quick switcher popover](./images/matters-quick-switcher.en.png)

_Figure 1: Press `⌘J` (or click the Matter dropdown) to open the searchable Matter tree switcher — jump with zero scrolling across root/child Matters (`Web Platform / v1.0`, `Docs & Benchmarks`, `API Gateway v2`) and Standalone threads while keeping live running and needs-attention badges visible._

### Step 3: Give Your Goal to the Coordinator & Dispatch

Once shared memory is seeded, simply state your intent in the Coordinator thread:

> "Let's ship three parallel tracks for Release v1.0: 1) API response caching; 2) sidebar keyboard polish; 3) bilingual user playbook upgrade. Dispatch isolated worktree children, require real E2E verification before callback, and report back when ready to integrate."

The Coordinator runs the full loop automatically:

1. Calls `matter_context(onlyActive=true)` or `pier matter show --only-active` to read inherited memory and verify no existing thread is already covering those tracks;
2. Dispatches three non-blocking formal child sessions via `matter_dispatch` / `pier matter dispatch --supervisor "$LEAD_ID"` into separate worktrees, reports the dispatched tracks immediately, and stays idle for your next thought;
3. Each child reads shared memory on turn 1, implements its scoped changes, executes real E2E verification, and creates a clean local commit — triggering a single coalesced `<pier-matter-events>` wakeup to the Coordinator;
4. The Coordinator verifies deliverables with `session_read` / `pier read`, updates roster notes via `matter_session_note` / `pier matter note`, integrates cleanly onto `next`, and summarizes the outcome for you.

### Step 4: Daily Web Sidebar Shortcuts & Right Workbench (`PierSidePane`)

High-frequency UI ergonomics keep a workspace with dozens of parallel threads effortless to steer:

- **Fixed `[Standalone]` + `[Leads]` Tab + Adaptive Matter Dropdown (`⌘J` / `Ctrl+J`)**: A sticky bar at the top of the Sidebar pairs a fixed **`Standalone`** button, a cross-Matter **`Leads`** (Coordinators) tab, and an adaptive Matter dropdown (showing alerts/running badges across other Matters). Clicking **`Leads`** aggregates every active Coordinator across all active Matters in one view with live **unread reply indicators**, running dots, and attention badges; switching between Matters, `Leads`, and `Standalone` automatically **remembers and restores the last selected session per scope**, so hopping across parallel tracks never loses your place. Press **`⌘J` / `Ctrl+J`** outside text inputs to open the searchable quick switcher (desktop popover / mobile bottom sheet) and jump via `↑` / `↓` / `Enter` / `Escape` across root Matters, nested sub-Matters, and Standalone.
- **Hover 1-Click Archive / Restore**: Hover any idle, completed, or `reviewing` row for 1-click **`Archive`** (on `reviewing` rows, **`Accept & Archive`** closes the delegation as `completed` at the same time; active blocking delegations hide quick-archive to prevent accidents). Expand **`Completed & History`** at the bottom of the Matter and hover any archived row for 1-click **`Restore to Active`**.
- **`⋯` Button & Right-Click Context Menus**: Every session row supports clicking `⋯` or right-clicking for instant actions: Accept & Archive, Accept & Mark Done, Cancel Delegation & Archive, Set/Demote Lead, Move to Matter, or Remove from Matter — and standalone sessions offer 1-click **"Start Matter as Coordinator"** (press Enter to promote in place) or "Assign to Matter…".
- **Header 1-Click `Clean N` Idle Cleanup (with Undo)**: When a focused Matter accumulates ordinary member sessions idle for `> 24h` (automatically excluding Leads, live running, needs-attention, and open delegations), a **`Clean N`** button appears in the Matter header. Clicking it archives them in bulk to `Completed & History` with a toast offering 1-click **`Undo`**.
- **Same-Matter `@mention` Priority**: Typing `@` inside a Matter automatically ranks same-Matter sessions first, then same-Matter-tree sessions, above unrelated standalone threads.

![Focused Matter sidebar with Clean idle button, parallel children, and right-click Accept & Archive menu](./images/matters-workspace-sidebar.en.png)

_Figure 2: Focused `Web Platform / v1.0` workspace — sticky Standalone pill + Matter switcher at top, 1-click idle cleanup in the header, Lead session with indented parallel delegated children (active / reviewing / needs decision), right-click `Accept & Archive` menu, and collapsible history archive at the bottom._

#### Unified Right Workbench (`PierSidePane`)

- **Instant `file://` Artifact Preview**: Click any `file://` inline chip in chat messages to inspect Markdown, source code (with line-range jump), images, or sandboxed HTML artifacts directly inside `PierSidePane` (across local and federated remote devices, with Preview/Source toggle, Refresh, and Copy Path).
- **Side-by-Side `@session` Peek**: Click any `@session` chip to dock a peer session alongside your Coordinator thread without losing your place.
- **Collapsible "Tools ⌄" Workbench with Multi-Plugin Tabs**: With `@ai-pier/plugin-terminal`, `@ai-pier/plugin-preview`, `@ai-pier/plugin-files`, `@ai-pier/plugin-git`, or `@ai-pier/plugin-screen` enabled, the thread header collapses 2+ available tabs into a single **"Tools ⌄"** dropdown, opens at a balanced **40%** default split (with a one-click **~60%** expanded split), and lets every tool attach terminal output, picked elements, screenshots, file quotes, or Git diff comments straight into the Composer draft without auto-sending.

---

## 3. Long-Lived Shared Memory & Optional Examples

### Ancestor Inheritance, Child Specialization & On-Demand Loading

Each Matter stores concise Markdown entries keyed by lowercase slug (`^[a-z0-9][a-z0-9._-]{0,63}$`, up to 16,000 characters per entry). You never have to fill these out upfront — simply let your coordinator record settled decisions as your work evolves:

- **Automatic Ancestor Inheritance**: Inspecting any child Matter (`MatterDrawer` → Shared Memory tab, `pier matter show`, `pier matter memory`, or MCP `matter_context`) returns read-only ancestor groups (`ancestors`, ordered root → parent) alongside the Matter's own mutable entries (`own`).
- **Child-Level Key Override**: Setting an entry with the same `key` on a child Matter (for example, specializing `repos` or `release-branches` inside `Release v1.0`) narrows or overrides the parent convention for that branch while leaving the root Matter untouched for sibling sub-Matters.
- **On-Demand Token Discipline**: The one-time `<pier-matter>` envelope lists only deduplicated `memory_keys` (up to 12 keys) — never dumping megabytes into every prompt. Agents load full Markdown on demand and update settled decisions via `matter_memory_upsert` / `pier matter memory --set`.
- **Pluggable Storage**: Persistence sits behind the `MatterMemoryStore` interface (defaulting to `SqliteMatterMemoryStore`), so embedded Hubs can swap in a vector store or internal wiki via `createMattersPlugin({ memoryStore })`.

![MatterDrawer Shared Memory tab showing inherited ancestor entries and child-level overrides](./images/matters-drawer-memory.en.png)

_Figure 3: `MatterDrawer` Shared Memory tab on child Matter `Web Platform / v1.0` — read-only inherited root policies (`repos`, `principles`, `real-e2e-verification`) sit cleanly above the child Matter's own specialized entry (`release-branches`), ready for on-demand lookup on turn 1._

### Common Shared Memory Examples (Optional Reference)

Starting with a single `context` entry is plenty. Once a Matter grows into multi-track parallel work, these example keys can serve as optional inspiration:

#### 1. `repos` — Repository Paths, Branches & Isolation Rules

```markdown
## Repository & Worktree Rules

- Main repository: `~/workspace/acme-app` (`acme/app`)
- Integration branch: `next`; stable release branch: `main`
- Parallel worktree root: `~/.pier-worktrees/acme-app/<track>`
- Hard boundaries:
  1. Run every parallel track in its own `git worktree` branched from
     `next` (e.g. `feat/<track>`, `fix/<track>`, `docs/<track>`); never
     share a working tree across concurrent children.
  2. Commit cleanly on your local branch after verification; NEVER run
     `git push` or modify the main checkout.
  3. Boot verification servers on an isolated ephemeral port and clean up
     temporary processes/files before reporting back.
```

#### 2. `principles` — Architectural Invariants & Non-Negotiables

```markdown
## Architecture & Open-Source Invariants

1. **Zero Core Coupling**: Keep optional features behind clean plugin
   contracts; never hardcode plugin or proprietary logic in core packages.
2. **Zero Native Pollution**: Never mutate native CLI configs or native
   session databases; keep plugin state strictly isolated.
3. **Responsive Dual-Theme UI**: All Web UI changes must work cleanly on
   desktop and mobile viewports in both light and dark themes.
4. **Open-Source Purity & Zero Secrets**: Never put plaintext API keys,
   tokens, private URLs, or personal PII in code, docs, tests, or memory.
```

#### 3. `coordination` — Coordinator Workflow, Roster Search & Note Write-Back

```markdown
## Coordinator & Roster Discipline

1. **Check the Roster Before Spawning**: Start with
   `matter_context(onlyActive=true)` or `pier matter show --only-active`.
   Skip unrelated `fresh`, `done`, and `archived` rows; deep-read only
   relevant `stale`, `unindexed`, or matching threads.
2. **Formal Dispatch Rule**: Dispatch every independent deliverable
   (coding, debugging, multi-file edits, long tests, docs) via
   `matter_dispatch` / `pier matter dispatch --supervisor <leadId>`,
   never via private runtime subagents.
3. **Write Back `note` After Review**: After reading or accepting a child,
   record a short summary, tags, and `workState` via `matter_session_note`
   or `pier matter note` so peer coordinators don't re-read from scratch.
4. Identify coordinator updates with MCP
   `session_send` or CLI `pier send <id> --as-agent`.
```

#### 4. `real-e2e-verification` — Pre-Delivery Real E2E, Visual & Performance Standard

```markdown
## Mandatory Pre-Delivery Real E2E Verification

Unit tests alone are not sufficient. Before reporting done on any feature,
UI, plugin, or docs-site change:

1. **Static & Test Gates Green**: Formatting, strict typecheck, build, and
   relevant test suites pass serially.
2. **Real End-to-End Flow**: Boot an isolated temporary instance and drive
   the user journey in Playwright; assert zero `console.error` / `pageerror`.
3. **4-Quadrant Visual Inspection**: Capture and visually inspect desktop
   (1440×900) + mobile (390×844) across light + dark themes — zero overflow,
   zero clipping, clean layout — then clean up temp files and servers.
4. **Performance Sanity Check**: Verify initial load, large-list scrolling,
   and key API latency show no regressions.
```

#### 5. `release-branches` — Dual-Branch Integration & Release Workflow

```markdown
## Dual-Branch Release Workflow (`main` + `next`)

- `main`: Stable release branch for verified promotions or hotfixes only.
- `next`: Next-version integration branch; all feature worktrees branch
  from `next`.
- Integration cadence:
  1. Each child completes verification and commits cleanly on its local
     worktree branch (`feat/<track>`).
  2. The Coordinator checks diff scope and verification evidence, rebases
     or fast-forwards into `next`, and runs the full serial test suite.
  3. At release time, promote `next` to `main` and tag to publish.
```

#### Writing a Template in One Command

```sh
# Load from a file (or edit directly in MatterDrawer -> Shared Memory tab)
pier matter memory "$ROOT_ID" \
  --set real-e2e-verification \
  --title "Mandatory Pre-Delivery Real E2E Verification" \
  --content "$(cat ./templates/real-e2e-verification.md)"

# Inspect effective inherited + own memory for the Matter
pier matter memory "$ROOT_ID"
```

---

## 4. Zero-Conflict Parallel Development Workflow

### Isolated `git worktree` + Explicit File Write Boundaries

Running 3–5 concurrent coding children on the same repository with near-zero merge friction comes down to isolating both the **physical working tree** and the **logical file write boundary** up front:

```sh
# 1. Use `--worktree create --branch <name>` to let Pier create managed worktrees automatically (creates `pier/<name>` with no hash suffix unless a name/ref collision occurs):
pier matter dispatch "$RELEASE_ID" \
  --supervisor "$LEAD_SESSION_ID" \
  --worktree create \
  --branch feat/api-cache \
  --base-branch next \
  --goal "Add server-side list caching and ETag validation" \
  --acceptance "Edit packages/api/** only; tests green; local commit only"

# Or prepare isolated worktrees manually branched from latest `next`
cd ~/workspace/acme-app
WT_BASE=~/.pier-worktrees/acme-app
git worktree add -b feat/api-cache "$WT_BASE/api-cache" next
git worktree add -b feat/sidebar-ux "$WT_BASE/sidebar-ux" next
git worktree add -b docs/playbook "$WT_BASE/docs-playbook" next

# 2. Dispatch 3 parallel formal children with explicit --cwd & write bounds
pier matter dispatch "$RELEASE_ID" \
  --supervisor "$LEAD_SESSION_ID" \
  --cwd "$WT_BASE/api-cache" \
  --goal "Add server-side list caching and ETag validation" \
  --acceptance "Edit packages/api/** only; tests green; local commit only"

pier matter dispatch "$RELEASE_ID" \
  --supervisor "$LEAD_SESSION_ID" \
  --cwd "$WT_BASE/sidebar-ux" \
  --goal "Polish sidebar keyboard navigation and mobile drawer UX" \
  --acceptance "Edit apps/web/src/sidebar/**; Playwright 4-quadrant pass"

pier matter dispatch "$RELEASE_ID" \
  --supervisor "$LEAD_SESSION_ID" \
  --cwd "$WT_BASE/docs-playbook" \
  --goal "Upgrade bilingual playbook docs and verify docs site build" \
  --acceptance "Edit docs/** & README*.md; format:check & build:pages green"
```

Once children report back and pass acceptance, the Coordinator integrates sequentially onto `next` and cleans up merged worktrees:

```sh
cd ~/workspace/acme-app && git checkout next
for br in feat/api-cache feat/sidebar-ux docs/playbook; do
  git rebase next "$br" && git checkout next && git merge --ff-only "$br"
done

# Remove merged temporary worktrees and branches
git worktree remove "$WT_BASE/api-cache"
git branch -d feat/api-cache
```

### Cross-Runtime Config Inheritance & Capability-Based Routing

When `--supervisor` / `supervisorSessionId` is provided, `pier matter dispatch` / `matter_dispatch` applies deterministic inheritance rules:

- **Default Environment Inheritance**: Omitting `--agent`, `--cwd`, or `--device` inherits the Coordinator's runtime, working directory, and device.
- **Same-Device, Same-Runtime Settings Inheritance**: When both device and runtime match the Coordinator, Pier also inherits `provider`, `model`, and `effort` unless explicitly overridden.
- **Cross-Runtime / Cross-Device Symmetric Permission Mapping (Zero Silent Escalation)**: When dispatching to a different runtime or device, Pier avoids copying incompatible `provider`/`model`/`effort` profiles and maps `permissionMode` symmetrically across semantic tiers (`full` / `auto` / `plan` / `ask` / `deny`) — falling back to the Matter's optional `--permission-mode full-access|auto|ask` policy when the supervisor has no explicit mode. **A lower-privilege mode is never silently escalated into a confirmation-gated / full-access mode.**
- **Automatic MCP Negotiation**: Omitting `--mcp` on CLI lets Pier inspect `creationCapabilities.pierMcp` for the target runtime/device — automatically attaching `read-write` MCP where supported while dispatching CLI-capable desktop runtimes seamlessly without failure.

Stay on the inherited default for routine tracks; switch `--agent`, `--device`, or `--model` only when the user asks or a task calls for a specific strength (inspect capabilities first via `pier workspace-devices` / `workspace_devices` and `pier doctor`):

| Workload Type                                                            | Recommended Routing                                            | Example Flags                                        |
| ------------------------------------------------------------------------ | -------------------------------------------------------------- | ---------------------------------------------------- |
| **Standard feature, test, or docs tracks**                               | Inherit Coordinator defaults for consistent style and settings | Omit `--agent`, `--device`, `--model`                |
| **Cross-model security or architecture review**                          | Dispatch to a second model family for independent scrutiny     | `--agent codex` or `--agent claude`                  |
| **Multimodal UI / image generation tasks**                               | Route to a runtime and model with image/multimodal support     | `--agent agy-app --model <multimodal-model>`         |
| **OS-specific builds (e.g. macOS desktop packaging / remote Linux box)** | Target a paired remote machine and its native path             | `--device <mac-device-id> --cwd /Users/dev/acme-app` |

### High-Velocity Iteration: Strong Automated Gates + Real E2E + Fast Fix-Forward

With parallel coding agents shipping multiple tracks simultaneously, halting every branch for slow blocking line-by-line manual review kills velocity while still missing runtime and visual bugs. Replace ceremonial review bottlenecks with high-signal automated verification:

1. **Automated Static & Architectural Gates**: Formatting checks, strict typechecking, zero-coupling boundary checks, and privacy/secret diff audits run before every local commit and again on integration into `next`.
2. **Full Serial Verification**: Execute integration and end-to-end test suites serially on clean state to prevent flaky port or fixture collisions.
3. **Mandatory Real E2E, Visual & Performance Self-Checks**: Every child boots a real temporary instance, drives the actual flow in Playwright, visually inspects desktop + mobile light/dark screenshots, and reports concrete evidence instead of unverified assumptions.
4. **Fast Fix-Forward on `next`**: Keep `main` strictly protected for verified releases. If an edge case appears after merging to `next`, immediately dispatch a tight fix-forward child with a regression test instead of freezing parallel tracks.

---

## 5. Delegation Lifecycle, Attention & Acceptance Governance

### One-Click Coordinator Handover (Matter Handover)

When a Matter's Coordinator hits quota limits, gets rate-throttled, needs a model switch, or steps away temporarily, hand the active Matter over to a fresh Coordinator in one click via the Matter Drawer **Hand over** button, `pier matter handover`, or MCP `matter_handover`:

- **Single-Transaction Atomicity (SQLite & PostgreSQL)**: Demotes the outgoing Coordinator (or consolidates all other active Coordinators when `--from` is omitted) to `member / done` while preserving history, promotes the target session to active `coordinator`, and rebinds every open delegation (`active`, `reviewing`, `waiting-approval`, `needs-human`, `paused-by-human`) to the incoming Coordinator with rounds and summaries intact. Replaying the same `--to` is naturally idempotent.
- **Immediate Callback Rebinding**: Wakes the incoming Coordinator right away for any transferred `reviewing` or pending-callback delegations so in-flight reviews never drop or double-deliver to the demoted lead.
- **Stale-Coordinator Dispatch Guardrail**: Once demoted, any dispatch attempt by a former Coordinator via `POST /api/matters/dispatch`, `matter_dispatch`, or `pier matter dispatch` is rejected with **`409 coordinator_handed_over`** naming the active Coordinator ID.
- **Fail-Open Notifications & Structured Handover Card**: Sends a concise stop notice to outgoing leads (with optional `--ask-brief` reminder to log unsettled notes into shared memory) and delivers a `<pier-matter-handover>` card (goal, shared memory keys, transferred open delegations, and recent completed child summaries) to the incoming lead. Delivery failures are reported in `notifications` without rolling back the committed handover.

### Seamless Provider/Model Switching When Hitting Quota or Rate Limits

When a model hits quota limits or rate throttling, you can either hand the active Matter over to a fresh Coordinator or switch providers/models in one click while carrying your session context forward. From the CLI, use `pier fork <session>` for a native fork or `pier fork <session> --agent <id>` to continue on a different runtime. The HTTP agent tool `session_fork` accepts the same target in `agent`, while the stdio MCP tool exposes the native fork. Switching starts a new session with the source ID, title, and a short excerpt from the latest assistant reply; add extra instructions with `--text`.

Matters uses `onSessionCreated` to carry over the source matter, context mode and open delegations on either side of the handoff. If the source was coordinator, the successor takes over and the original remains a member with its history. A standalone session has no matter to inherit.

### When a child is ready for review

An `idle` child with pending `waiting` items still has background work. Matters defers review until that work clears. Repeated idle events or catalog updates for the same output consume no extra rounds. A new reply can count even in the same turn. Only completion of the coordinator review linked to that callback can automatically settle it.

### Complete State Machine & Automated Transitions

```mermaid
flowchart TB
  ACT["active<br/>Delegated & Running"]
  REV["reviewing<br/>Awaiting Acceptance"]
  DONE["completed<br/>Accepted & Closed"]
  APPR["waiting-approval<br/>Native Approval"]
  HUM["needs-human<br/>Needs Decision"]
  PAUSE["paused-by-human<br/>Callbacks Paused"]
  CAN["cancelled<br/>Cancelled"]

  ACT -->|"Child finishes turn"| REV
  REV -->|"session_send /<br/>--as-agent fixes"| ACT
  REV -->|"Review idle or<br/>Accept & Archive"| DONE

  ACT -->|"Native approval<br/>prompt"| APPR
  APPR -->|"User approves<br/>& resumes"| ACT

  ACT & REV -->|"Round breaker or<br/>matter_escalate"| HUM
  HUM -->|"Click option<br/>or Resume"| ACT

  ACT & REV & HUM & APPR -->|"Explicit takeover"| PAUSE
  PAUSE -->|"Resume delegation"| ACT

  HUM & PAUSE -->|"Cancel or<br/>Unassign"| CAN
```

Key governance mechanics:

- **Coalesced Non-Interrupting Wakeups (Event-Driven Callbacks)**: Delegation state persists in isolated `matters.sqlite` and the engine listens directly to native runtime lifecycle transitions (children need zero callback prompt coaching). While the Coordinator is `running` or `waiting-approval`, child completions queue silently; once the Coordinator turns `idle`, the engine merges sibling receipts (`receipt` / `doneWhen` digests) across the base debounce (`coalesceMs = 800 ms`) and optional parallel batch window (`callbackBatchWindowMs`, `0..60_000 ms`) into a **single** `<pier-matter-events>` wakeup, flushing immediately on urgent events (`waiting-approval` / `needs-human`) or when the final sibling finishes.
- **Control-Plane Stall Watchdog (`stallTimeoutMs`)**: An external daemon timer tracks substantive child progress (`reply`, `turn_completed`, `note`, `checklist`) and alerts the Coordinator or escalates to `needs-human` past `stallTimeoutMs` with zero LLM polling turns.
- **Middle-Layer Bubble-Up Guard**: A recursive middle-layer coordinator (`childRole: "coordinator"`) will not prematurely wake its own parent supervisor while it still has open child delegations.
- **Native Approval Transparency (`waiting-approval`)**: Native child approval prompts mirror onto the delegation as `waiting-approval` and surface for user action; when auto-wake is enabled, the Coordinator is informed without spending a review round, while approval authority stays strictly with the human.
- **`needs-human` Escalation & Thread-Top Action Card (`thread.top`)**: Exceeding `maxAutoRounds` (default `20`, range `0..100`), a wakeup delivery error, or an explicit `matter_escalate` / `pier matter escalate` moves the delegation to `needs-human` and surfaces it in `/api/attention` (`Needs Attention`, deduplicated once on `childSessionId`). Opening either the child or supervisor session displays a **Thread-Top Action Card** with the goal, reason, round counter, clickable **suggested option pills** (which send your decision, reset `autoRounds`, and restore `active`), plus 1-click **`Mark Completed`**, **`Resume Delegation`**, and **`Cancel Delegation`**. A direct reply leaves the decision pending.
- **Human replies and takeover**. Sending a message to a child keeps delegation active. After delivery, review waits for the child to process the new input. For a queued message, the previous turn finishing does not trigger review. To pause automatic callbacks, select **Take over** or run `pier matter takeover <delegationId>`. Select **Resume delegation** or run `pier matter resume <delegationId>` to recheck the child’s progress and resume callbacks.

![Thread-Top Needs-Human Action Card alongside docked PierSidePane HTML artifact preview and Terminal/Browser tabs](./images/matters-action-card-sidepane.en.png)

_Figure 4: Three-pane collaboration workbench — the Coordinator thread pins a structured `needs-human` action card with 1-click decision pills at the top, while clicking a `file://` chip docks the sandboxed HTML readiness dashboard inside `PierSidePane` alongside persistent Terminal and Browser plugin tabs._

#### Three Smooth Ways to Settle `reviewing` → `completed`

1. **Coordinator Review-Turn Auto-Settle**: Once the Coordinator receives a `reviewing` callback and finishes its review turn back to `idle` without sending the child back to work or escalating, the engine smoothly settles the delegation to `completed` (and flips an ordinary member's `workState` to `done` if it was its last open delegation; if the Coordinator fails or is interrupted during review, auto-settle is safely skipped).
2. **Explicit CLI / MCP Closure**: Run `pier matter delegation <id> --status completed --summary "Verified and merged"` or call `matter_delegate(delegationId, status="completed")`.
3. **Sidebar Quick Accept & Archive**: Clicking hover **`Accept & Archive`** on a `reviewing` row — or running `pier matter note <childId> --state done|archived` — automatically closes the `reviewing` delegation as `completed`.

### Troubleshooting & Anti-Patterns Checklist

| Anti-Pattern / Symptom                                                         | Why It Breaks Flow                                                                              | Recommended Fix                                                                                                                          |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Letting the Coordinator write large code or run long test suites directly**  | Keeps the Coordinator `running`, blocking your conversation and delaying child callbacks        | Keep the Coordinator lightweight and responsive; dispatch all independent coding/testing tracks via `matter_dispatch`                    |
| **Pointing multiple parallel children at the same repo directory**             | Causes `.git/index.lock` contention, interleaved diffs, and clobbered edits                     | Create a separate `git worktree add -b feat/<track>` per track and specify explicit file write boundaries                                |
| **Using private runtime subagents for real deliverables**                      | Invisible in the Matter sidebar and roster; no callbacks, acceptance, or takeover               | Always use `matter_dispatch` / `pier matter dispatch` for deliverables; limit private subagents to single-turn read-only lookups         |
| **Storing API keys, tokens, or secrets in shared memory or `plugins.json`**    | Shared memory is readable by every collaborating child; config files may be backed up or logged | Keep secrets in local environment variables or `0600` `providers.json`; store only non-sensitive rules and paths in shared memory        |
| **Sending a message to pause delegation**                                      | Human replies keep callbacks active                                                             | Run `pier matter takeover <id>` to pause callbacks and `pier matter resume <id>` to resume them                                          |
| **50+ sessions clutter the active list and Coordinator reads every thread**    | Noisy sidebar and wasted context window on completed or irrelevant threads                      | Filter with `--only-active` / `--query`, write back `pier matter note` after reviewing, and prune with hover Archive or header `Clean N` |
| **Passing `--mcp read-write` explicitly breaks dispatch on a desktop runtime** | Runtimes without dynamic session MCP reject forced `sessionMcp` injection                       | Omit `--mcp` on CLI so Pier auto-negotiates via `creationCapabilities`; non-MCP children still read memory via `pier matter show`        |
| **Escalating to `needs-human` with a vague "blocked" message**                 | Forces the human to dig through raw transcripts before deciding                                 | Always include a concrete `--reason` and actionable `--option` choices so the user can decide in one click on the thread-top card        |

---

## 6. Complete CLI, MCP, HTTP & Embedding Reference

### CLI Reference

```sh
# 0. One-command zero-friction bootstrap (create Matter + promote/launch Lead + seed memory)
pier matter start "Web Platform" \
  --summary "Core platform coordination" \
  --session "$SELF_ID" \
  --memory "Main repo ~/workspace/acme-app; isolated worktrees"
pier matter start "Release v1.0" \
  --parent "$ROOT_ID" \
  --prompt "Split v1.0 parallel tracks and start dispatching" \
  --cwd ~/workspace/acme-app --memory-key goals --memory "v1.0 deliverables"

# 1. Inspect workspace snapshot, root Matters, or include archived Matters
pier matter list
pier matter list --parent root
pier matter list --all

# 2. Create or update root/child Matters (rounds 0..100 default 20, --no-auto-wake, permission mode)
pier matter create "Web Platform" \
  --summary "Core platform coordination" --max-auto-rounds 20
pier matter create "Release v1.0" \
  --parent "$ROOT_ID" --permission-mode auto
pier matter update "$ROOT_ID" --max-auto-rounds 20

# 3. Inspect Matter context, inherited memory, filtered roster & delegations
pier matter show "$MATTER_ID" --only-active --query sidebar --descendants

# 4. Dispatch a child (inherits supervisor runtime, device & permissions)
pier matter dispatch "$MATTER_ID" \
  --supervisor "$LEAD_ID" \
  --cwd ~/.pier-worktrees/acme-app/sidebar-ux \
  --goal "Polish sidebar quick switcher and keyboard navigation" \
  --acceptance "Desktop & mobile light/dark verified; local commit only"

# 5. Update roster summary, tags & work state (only in matters.sqlite)
pier matter note "$CHILD_ID" \
  --summary "Verified quick switcher across 4 visual quadrants" \
  --tags web,sidebar --state done

# 6. Identify a coordinator follow-up with --as-agent
pier send "$CHILD_ID" --as-agent --text "Also check mobile width 390px"

# 7. Assign/unassign sessions (coordinator->collaborate, member->organize)
pier matter assign "$MATTER_ID" "$SESSION_ID" --role member
pier matter assign "$MATTER_ID" "$LEAD_ID" --role coordinator
pier matter unassign "$SESSION_ID"     # Add --keep-delegations to keep open

# 8. Inspect, upsert, or delete shared memory (ancestors + own entries)
pier matter memory "$MATTER_ID"
pier matter memory "$MATTER_ID" \
  --set principles --title "Core Principles" \
  --content "Zero core coupling and zero native pollution."
pier matter memory "$MATTER_ID" --delete principles

# 9. Delegate existing sessions, list/update/close delegations & escalate
pier matter delegate "$MATTER_ID" "$LEAD_ID" "$CHILD_ID" \
  --goal "Ship tests and docs" --acceptance "All tests green"
pier matter delegations "$MATTER_ID" --open
pier matter delegations --status reviewing,needs-human
pier matter delegation "$DELEGATION_ID" \
  --status completed --summary "Verified and merged to next"
pier matter delegation "$DELEGATION_ID" \
  --status active --reset-auto-rounds --clear-escalation
pier matter escalate "$DELEGATION_ID" \
  --reason "Confirm whether to keep legacy compatibility shim" \
  --option "Keep for one minor release" --option "Remove now"

# 10. Atomically hand over coordinator ownership (--from, --note, --ask-brief, --no-notify)
pier matter handover "$MATTER_ID" \
  --to "$NEW_LEAD_ID" \
  --note "Previous lead hit quota; please finish remaining reviews" \
  --ask-brief
```

### MCP Tools (19) & HTTP Endpoints

With `@ai-pier/plugin-matters` installed, the MCP server registers 19 tools on top of Pier's core toolset (see [CLI, MCP & HTTP Reference](./api.en.md)):

- **Read (`read` / `read-write`)**: `matters_list`, `matter_context`, `matter_intake_candidates`, `matter_context_pack_get`, `matter_native_groups_list`
- **Write / Orchestrate (`read-write`)**: `matter_bootstrap`, `matter_session_note`, `matter_create`, `matter_memory_upsert`, `matter_memory_delete`, `matter_assign`, `matter_dispatch`, `matter_delegate`, `matter_escalate`, `matter_handover`, `matter_route`, `matter_context_pack_set`, `matter_import_groups`, `matter_learn_habits`

For automatic grouping, call `matter_intake_candidates` to find related work and `matter_route` to submit your decision. If you receive `waiting_user_confirmation`, wait for the user before dispatching. Send a title and content to `POST /api/matters/:matterId/memory` to create an entry with a unique server-assigned key. Use `PUT /api/matters/:matterId/memory/:key` for explicit keys.

Automatic `create_matter` stores `goal` (up to 1000 characters) in `matters.summary` (omitted means empty, never a repeated title), while the session summary remains limited to 500 characters. Direct routing, pending receipt replay and card confirmation behave identically. An idempotent SQLite column upgrade and PostgreSQL migration v13 preserve the initial summary for safe undo: editing or clearing it blocks undo, while historical empty summaries remain supported. Direct coordinator promotion and card confirmation guide background memory only when earlier substantive research/discussion yielded confirmed goals, verified facts, scope or constraints; skip first-turn work or unsettled conclusions and do not repeat `title`/`goal`. Read `matter_context` (CLI: `pier matter show <matterId>`) to avoid duplicating parent/existing memory, then use `matter_memory_upsert` (CLI: `pier matter memory <matterId> --set <key> --title ... --content ...`) only as needed. When joining, add only this round's newly confirmed conclusions without overwriting existing memory. Record facts and settled conclusions, not chat logs or the coordinator's personal draft/preferences before a blind `plan` dispatch.

All REST routes mount under authenticated `/api/matters/*` (including unified bootstrap `POST /api/matters/bootstrap` and atomic coordinator handover `POST /api/matters/:matterId/handover`, enforcing admin / multi-tenant resource ACLs; single-session share guests receive `403`), and `needs-human` delegations surface automatically in `GET /api/attention`. `POST /api/sessions` and `POST /api/workspace/sessions` also accept an optional `pluginData.matters` payload to bind new sessions on creation.

### Disabling the Plugin & Custom Memory Store (Embedded Hub)

```sh
# Disable Matters (/api/matters/* -> 404; core unaffected; sqlite kept)
pier plugin remove matters
pier connect --restart
```

When embedding `@ai-pier/hub` (`createPierHub`), pass `plugins: []` to omit it, or inject a custom `MatterMemoryStore` alongside optional official workbench plugins:

```ts
import { createPierHub } from '@ai-pier/hub';
import { createMattersPlugin } from '@ai-pier/plugin-matters';
import { createTerminalPlugin } from '@ai-pier/plugin-terminal';
import { createPreviewPlugin } from '@ai-pier/plugin-preview';

const hub = createPierHub({
  stateDir: './pier-state',
  plugins: [
    createMattersPlugin({ memoryStore: customStore }),
    createTerminalPlugin(),
    createPreviewPlugin(),
  ],
});
```
