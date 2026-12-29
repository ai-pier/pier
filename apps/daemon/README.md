# @ai-pier/cli (CLI & Daemon)

**English** · [简体中文](#中文简介) · [Home](../../README.md) · [Full API Reference](../../docs/api.en.md) · [Extensions Guide](../../docs/extensions.en.md)

The main CLI, Fastify HTTP/SSE/WSS daemon, multi-device hub/node router, optional Matters plugin, stdio MCP server (16 core tools), bundled `ai-pier` Agent Skill, and built-in Web Showcase for **AI Pier** (Node.js `>= 24.12`; on Node 20/22 run `nvm install 24 && nvm use 24` or use [`@ai-pier/setup`](../../packages/setup/README.md)).

```sh
# Out-of-the-box workspace & one-command multi-device onboarding
pier runtime add codex claude agy-app           # Install & register local runtimes (agy-app needs local/desktop Sidecar)
pier runtime list                               # Inspect registered runtimes
pier connect                                    # Start standalone background daemon (SSH-friendly)
pier connect --restart                          # Reload background daemon after adding runtimes/providers (keeps pairing)
pier autostart enable                           # Run pier connect on the next Linux systemd user manager start
pier autostart status                           # Check whether Pier starts at boot or login
pier autostart disable                          # Remove autostart while keeping the current daemon running
pier start                                      # Start foreground local hub or pair interactively
pier start --no-open                            # Headless foreground start
pier expose tailscale                           # Zero-server private HTTPS via Tailscale Serve + pair command
pier expose status                              # Inspect Tailscale HTTPS exposure state
pier expose off                                 # Turn off Pier's Tailscale Serve HTTPS port
pier pair-code [--origin https://pier.example]  # Auto-detects Tailscale origin if --origin omitted
pier connect --hub https://pier.example --pair ABCD-EFGH
pier status                                     # Check background node status & tailscaleOrigin
pier status --fast                              # Sub-100ms status via GET /api/daemon/status (no subprocesses or catalog dump)
pier disconnect --stop                          # Disconnect and stop background daemon
pier open --print                               # Print loopback login URL (over SSH, forward 4477 first: ssh -N -L 4477:127.0.0.1:4477 <host>)
pier open --tailscale --print                   # Print a 10-minute Tailscale HTTPS login link (no port forwarding needed)
pier open --origin https://pier.example --print
pier password                                   # Print the auto-generated workspace password
pier doctor                                     # Inspect runtimes, counts, and source health

# Discovery, messaging, @session mentions & event-driven wait
pier workspace-devices                          # List hub & paired nodes + creationAgents
pier find --workspace --device <id> "topic"     # Search across all paired machines
pier read --workspace <sessionId>               # Read compact recent turns
pier send <sessionId> --text "Check @Peer" --mention <peerId>
pier wait <sessionId> --timeout 300             # Wait for completion without polling

# Proxy gateways, Fork switching & zero-fork plugins
pier provider add gw --wire-api openai-responses --base-url http://127.0.0.1:4000/v1 --verify
pier fork <sessionId> --provider gw             # Switch provider safely via Fork
pier provider extension add /abs/path/to/gateway-ext.mjs
pier extension add /abs/path/to/cli-ext.mjs

# Optional full-stack plugin
pier plugin add matters
pier plugin list
# Restart a running daemon before using the plugin
pier matter list                                # Inspect matters workspace snapshot
pier matter create "AI Pier" --summary "..."    # Create root or nested (--parent) matter
pier matter show <matterId>                     # Read ancestors, inherited memory, members, delegations
pier matter assign <matterId> <sessionId> --role coordinator
pier matter show "$MATTER_ID" --only-active --query layout --descendants
pier matter dispatch "$MATTER_ID" --supervisor "$LEAD_ID" --goal "Review layout" --acceptance "Check narrow screens"
pier matter note "$CHILD_ID" --summary "Reviewed narrow screens" --tags web,layout --state done
pier send "$CHILD_ID" --as-agent --text "Include the compact view"
pier matter memory <matterId> --set repos --title "Repos" --content "..."
pier matter delegate <matterId> <supervisorId> <childId> --goal "..."
pier matter escalate <delegationId> --reason "..." --option "Option A"

# Agent Skill self-discovery, sharing, capability grants & MCP
pier skill print                                # Print bundled ai-pier SKILL.md for agents
pier skill status                               # Check whether installed local Skills match current CLI & plugins
pier skill sync                                 # Refresh already-installed core & detected-host plugin Skills (zero-write when unchanged)
pier skill install --target all                 # Install Skill to ~/.agents, ~/.claude, ~/.codex
pier share create <sessionId> --mode read-only --ttl 24
pier grant create <sessionId> --mode read-only --ttl 3600
pier mcp --access read-write                    # Start stdio MCP server (16 core tools)
```

1. Start with `matter_context` or `pier matter show`. Narrow a large roster with `onlyActive`, `query` and `includeDescendants`. Skip unrelated `fresh`, `done` and `archived` rows. Read only relevant `stale`, `unindexed` or matching sessions via `session_read` or `pier read`. After review or a milestone, share a short summary, tags and work state with other coordinators via `matter_session_note` or `pier matter note`.
2. **Every independent deliverable must use a formal Pier child via `matter_dispatch` or `pier matter dispatch`.** This includes development, investigation, multi-file edits, long tests and work needing visibility, intervention or acceptance. Never substitute a private runtime subagent (`invoke_subagent`, `Agent`, `spawn_agent`). Users and peers cannot see or take over those runs in the Matter. Reserve them for one-off, read-only lookups within one turn with no deliverable.
3. Pass your session ID as `supervisorSessionId` or `--supervisor` for callbacks and inheritance of runtime, directory, device and compatible settings. Switch only at the user's request or for a task-specific capability such as rigorous Codex/Claude review, image generation, multimodal interaction or execution on a remote `deviceId`. Check `workspace_devices` and `pier doctor` first. Use `session_send` or `pier send --as-agent` for coordinator updates so callbacks stay active.
4. Coordinators default to `collaborate`, ordinary member assignments to `organize` with no prompt injection. Explicit mode wins. Dispatched children collaborate.

Run `pier --help` for the full command tree. Programmatic Node.js tools can reuse the same local credentials via `@ai-pier/sdk/local`.

### Linux autostart

`pier autostart enable` installs one `ai-pier.service` per user under `$XDG_CONFIG_HOME/systemd/user` (normally `~/.config/systemd/user`). It runs `pier connect` once when the systemd user manager starts. Pier continues to handle daemon restarts and upgrades. Run `pier connect` separately for an immediate start.

With lingering enabled, the user manager starts at boot. Otherwise it starts at login. Check `pier autostart status` for `startsAt`. To opt in to boot-time startup for all your user services, run `loginctl enable-linger`. Pier leaves this account setting unchanged.

Re-run `enable` after moving Node or the CLI, or changing the state directory, port, host or project roots. The unit records these settings and a minimal PATH. Supply any other required environment through the user manager.

### Lightweight status probes for managed desktop apps

For embedded Electron desktop hosts, menu-bar monitors, or high-frequency local health checks, avoid spawning `pier status` on a tight loop or fetching the full `/api/sessions` catalog just to check daemon/pairing health:

- **Preferred (zero process spawn, ~1–2 ms)**: call `GET /api/daemon/status` with the local Bearer token (or `client.daemonStatus()` via `@ai-pier/sdk/local`). It reads strictly in-memory state (`running`, `version`, `pid`, `deviceId`, `deviceName`, `role`, `paired`, `hub`, `hubOnline`, `deviceCount`, `onlineDeviceCount`, `sessionCount`, `catalogCached`, `issues`, `maintenance`) with zero adapter fan-out, zero subprocesses, and standard Bearer/tenant isolation.
- **CLI alternative**: run `pier status --fast` to query only `GET /api/daemon/status` (skipping Tailscale detection, `/api/doctor`, and full session list transfers). When running `@ai-pier/cli` under `ELECTRON_RUN_AS_NODE=1`, standard Node argv layout is always enforced.

---

## Managed upgrades

Run `pier upgrade` from an npm global installation, optionally with `--target-version 1.2.3`. For an independently staged build, use `pier upgrade --entry /absolute/path/to/cli.js --target-version 1.2.3`. The latter changes the managed daemon entry and leaves the caller's shell installation alone. Use `pier connect --restart` for a reload of the invoking CLI.

The detached executor serializes changes with daemon control. It keeps one private `upgrade-snapshot` in the state directory, including CLI code, extension manifests and managed packages. Allow disk space for these copies. Pairing, conversation databases and live plugin data stay in place. The executor checks IPC readiness, plugin diagnostics and local HTTP health across a two-second observation window. Failed upgrades return a nonzero exit code even when the previous version is back online. If the executor itself was interrupted, the next `pier connect` or guarded upgrade restores the recorded snapshot first.

`pier doctor` and `pier devices` show the local and remote maintenance notices. A node needs a compatible running daemon and Hub to send a live notice. A maintenance lease lasts 180 seconds and is renewed during installation. The independent `online` flag controls reachability. Recovery summaries remain visible for up to 24 hours. Inspect `upgrade-state.json` for the last transition and `daemon.log` for local details.

### Remote messages during upgrades

Hub and Node negotiate `sendPermissionPolicy` on each connection. Plain messages and settings-free steer or queue requests use the original wire format. When the Hub sends a permission choice or inherited mode, upgrade the peer named by `node_upgrade_required` or `hub_upgrade_required` (HTTP 409). A current Hub checks support before registering the request, so the same ID can be submitted after the upgrade. Older Hubs may already have reserved the ID.

Older records can conflate an explicit permission with a default injected by either device. As long as such records remain, a replay whose original settings cannot be verified returns `409 request_conflict`, even for an unchanged explicit choice. Changed payloads also return this error. Inspect the original session and query `GET /api/operations/:requestId` with authorized credentials. A retained receipt remains available. A Hub route alone yields `delivery_unknown` if the Node has no record. Do not resubmit under a different ID to resolve an uncertain outcome.

## 中文简介

**AI Pier** 的主命令行、HTTP/SSE/WSS 服务、多设备汇总/采集节点、按需安装的事项插件、stdio MCP 服务（16 个核心工具）、内置 `ai-pier` Agent Skill 与内置 Web 样板间（需要 Node.js `>= 24.12`，开发机默认 Node 20/22 时可先 `nvm install 24 && nvm use 24` 或使用 [`@ai-pier/setup`](../../packages/setup/README.md)）。

- `pier runtime add codex claude agy-app` / `pier connect --restart`：一键安装并注册本机运行时，若守护进程已运行可用 `--restart` 无损重载（保留既有配对）；`agy-app` 需本机或桌面端开启对应 Sidecar 才能读写活跃会话。
- Linux 上运行 `pier autostart enable` 可安装当前用户的 `ai-pier.service`，在 systemd 用户管理器下次启动时执行一次 `pier connect`。用 `pier autostart status` 查看启动时机。已开启 linger 的机器会在开机时启动，其他机器会在登录后启动。运行 `pier autostart disable` 可移除配置，正在运行的 Pier 会继续运行。
- `pier start` / `pier connect --hub ... --pair <短配对码>` / `pier status [--fast]` / `pier disconnect --stop`：开箱即用启动本机工作台，或一条命令后台接入汇总中心；嵌入式 Electron 桌面宿主或高频本地健康探测推荐直接使用携带本机 Bearer Token 的 `GET /api/daemon/status`（~1–2ms 纯内存零子进程，或 SDK `client.daemonStatus()`），命令行场景可用 `pier status --fast`。
- `pier open --print`：输出 10 分钟一次性本机登录链接；SSH 远程开发机打开前请先将 `4477` 端口转发到本地（`ssh -N -L 4477:127.0.0.1:4477 <user>@<host>` 或开启 IDE 端口转发）。
- `pier expose tailscale` / `pier expose status` / `pier expose off` / `pier open --tailscale`：零服务器个人多机方案，通过 Tailscale Serve 自动暴露受信任私有 HTTPS 入口（免端口转发）并让 `pair-code` / `invite-device` 自动探测地址（详见[零服务器 Tailscale 指南](../../docs/zero-server-tailscale.md)）。
- `pier send` / `pier create` / `pier fork`：支持 `--mention <sessionId[:auto|reference|summary]>` 附加原生 `@session` 提及，配合 `pier wait` 事件驱动等待终态。
- `pier provider ...` / `pier provider extension ...` / `pier extension ...`：管理代理 API 网关、无损 Fork 切换，以及零 Fork 挂载网关插件与自定义 CLI 子命令（详见[扩展开发指南](../../docs/extensions.md)）。
- `pier matter list|create|show|note|dispatch|assign|unassign|memory|delegate|escalate`：管理多级事项分组、祖先继承共享记忆与多主控递归托管（详见[多级事项指南](../../docs/matters.md)，按需安装）。
- `pier skill print|path|status|sync|install`：输出、核查、幂等刷新（`sync` 仅刷新已存在/已检测宿主目录，不创建缺失宿主、不覆写手写 Skill）或一键安装内置 `ai-pier` Agent Skill 到 `~/.agents/skills/`（及可选 `~/.claude/skills/`、`~/.codex/skills/`），让其他 Agent 零摸索掌握 `pier` CLI。
- `pier share ...` / `pier grant ...`：签发单会话密码分享链接或嵌入式组件免密能力凭证。
- `pier mcp --access read | read-write`：以标准 stdio MCP 向 Agent 暴露16 个核心工具与已安装插件工具。
- 更多命令与接口见 [CLI、MCP 与 HTTP 参考](../../docs/api.md)。

1. 先用 `matter_context` 或 `pier matter show` 查花名册。大事项可用 `onlyActive`、`query`、`includeDescendants` 缩小范围。跳过无关的 `fresh`、`done`、`archived`，只用 `session_read` 或 `pier read` 深读相关的 `stale`、`unindexed` 或命中会话。读后或阶段收口时用 `matter_session_note` 或 `pier matter note` 回写短摘要、标签和工作状态，供同组主控复用。
2. **开发、排障、多文件改动、长单测以及需可见、介入或验收的独立交付，必须用 `matter_dispatch` 或 `pier matter dispatch` 派发正式事项子会话。** 严禁用运行时私有 subagent（`invoke_subagent`、`Agent`、`spawn_agent`）替代。用户与同组主控在事项中无法看到或接管这些任务。原生 subagent 仅限单回合内无独立交付物的一次性只读检索。
3. 用 `supervisorSessionId` 或 `--supervisor` 指定自身会话以接收回调，子会话默认继承主控的运行时、目录、设备及兼容配置。仅当用户指定或任务确需特长时切换，例如用 Codex/Claude 严谨评审、用支持生图或多模态交互的模型、指定远程 `deviceId`。先用 `workspace_devices` 或 `pier doctor` 探测能力。周知子会话用 `session_send` 或 `pier send --as-agent`，避免暂停回调。
4. 主控默认 `collaborate`，普通成员归类默认 `organize`，零注入。显式模式优先。派发的子会话参与协作。

### 跨设备发送与升级

普通消息和不带设置的插话、排队沿用原协议。中心需要传递显式或继承权限时，按 `node_upgrade_required` 或 `hub_upgrade_required` 提示升级对应端。新中心会在登记前检查能力，升级后可用原 ID 首次发送。旧中心可能已占用 ID。

保留的旧记录若无法区分显式权限与任一端注入的偏好，原样重放也会返回 `409 request_conflict`。更改载荷也会触发该冲突。请核对原会话，并在授权范围内用 `GET /api/operations/:requestId` 查询原回执。仅有路由、节点无记录时为 `delivery_unknown`，请勿换 ID 补发。

## 全栈插件

Pier 默认加载 0 个能力插件，核心 MCP 只读 7 个工具、读写 16 个。管理员可在左侧导航栏的「插件」或「设置」页安装随 CLI 提供的 8 大官方插件，也可运行 `pier plugin add matters` 安装独立包。后台服务已运行时执行 `pier connect --restart`，再刷新网页并重新连接 MCP。启用 Matters 后只读 9 个、读写 26 个。详见 [PierPlugin v1](../../docs/plugins.md)。

## Full-stack plugins

Pier loads zero plugins by default and exposes 7 read or 16 read-write MCP tools. Administrators can install the 8 bundled official plugins in **Plugins** (or via **Settings**) or run `pier plugin add matters` to install the separate package. Restart a running background daemon with `pier connect --restart`, refresh the page and reconnect MCP for 9 read or 26 read-write tools with Matters. See [PierPlugin v1](../../docs/plugins.en.md).
