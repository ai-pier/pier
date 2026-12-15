# @ai-pier/cli (CLI & Daemon)

**English** · [简体中文](#中文简介) · [Home](../../README.md) · [Full API Reference](../../docs/api.en.md) · [Extensions Guide](../../docs/extensions.en.md)

The main CLI, Fastify HTTP/SSE/WSS daemon, multi-device hub/node router, pluggable recursive Matters extension, stdio MCP server (24 tools), bundled `ai-pier` Agent Skill, and built-in Web Showcase for **AI Pier** (Node.js `>= 24.12`; on Node 20/22 run `nvm install 24 && nvm use 24` or use [`@ai-pier/setup`](../../packages/setup/README.md)).

```sh
# Out-of-the-box workspace & one-command multi-device onboarding
pier runtime add codex claude agy-app           # Install & register local runtimes (agy-app needs local/desktop Sidecar)
pier runtime list                               # Inspect registered runtimes
pier connect                                    # Start standalone background daemon (SSH-friendly)
pier connect --restart                          # Reload background daemon after adding runtimes/providers (keeps pairing)
pier start                                      # Start foreground local hub or pair interactively
pier start --no-open                            # Headless foreground start
pier expose tailscale                           # Zero-server private HTTPS via Tailscale Serve + pair command
pier expose status                              # Inspect Tailscale HTTPS exposure state
pier expose off                                 # Turn off Pier's Tailscale Serve HTTPS port
pier pair-code [--origin https://pier.example]  # Auto-detects Tailscale origin if --origin omitted
pier connect --hub https://pier.example --pair ABCD-EFGH
pier status                                     # Check background node status & tailscaleOrigin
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

# Recursive Matters, inherited memory & multi-coordinator delegation
pier matter list                                # Inspect matters workspace snapshot
pier matter create "AI Pier" --summary "..."    # Create root or nested (--parent) matter
pier matter show <matterId>                     # Read ancestors, inherited memory, members, delegations
pier matter assign <matterId> <sessionId> --role coordinator --mode organize
pier matter memory <matterId> --set repos --title "Repos" --content "..."
pier matter delegate <matterId> <supervisorId> <childId> --goal "..."
pier matter escalate <delegationId> --reason "..." --option "Option A"

# Agent Skill self-discovery, sharing, capability grants & MCP
pier skill print                                # Print bundled ai-pier SKILL.md for agents
pier skill install --target all                 # Install Skill to ~/.agents, ~/.claude, ~/.codex
pier share create <sessionId> --mode read-only --ttl 24
pier grant create <sessionId> --mode read-only --ttl 3600
pier mcp --access read-write                    # Start stdio MCP server (24 tools)
```

Run `pier --help` for the full command tree. Programmatic Node.js tools can reuse the same local credentials via `@ai-pier/sdk/local`.

---

## 中文简介

**AI Pier** 的主命令行、HTTP/SSE/WSS 服务、多设备汇总/采集节点、可插拔多级事项扩展、stdio MCP 服务（24 个工具）、内置 `ai-pier` Agent Skill 与内置 Web 样板间（需要 Node.js `>= 24.12`，开发机默认 Node 20/22 时可先 `nvm install 24 && nvm use 24` 或使用 [`@ai-pier/setup`](../../packages/setup/README.md)）。

- `pier runtime add codex claude agy-app` / `pier connect --restart`：一键安装并注册本机运行时，若守护进程已运行可用 `--restart` 无损重载（保留既有配对）；`agy-app` 需本机或桌面端开启对应 Sidecar 才能读写活跃会话。
- `pier start` / `pier connect --hub ... --pair <短配对码>` / `pier status` / `pier disconnect --stop`：开箱即用启动本机工作台，或一条命令后台接入汇总中心。
- `pier open --print`：输出 10 分钟一次性本机登录链接；SSH 远程开发机打开前请先将 `4477` 端口转发到本地（`ssh -N -L 4477:127.0.0.1:4477 <user>@<host>` 或开启 IDE 端口转发）。
- `pier expose tailscale` / `pier expose status` / `pier expose off` / `pier open --tailscale`：零服务器个人多机方案，通过 Tailscale Serve 自动暴露受信任私有 HTTPS 入口（免端口转发）并让 `pair-code` / `invite-device` 自动探测地址（详见[零服务器 Tailscale 指南](../../docs/zero-server-tailscale.md)）。
- `pier send` / `pier create` / `pier fork`：支持 `--mention <sessionId[:auto|reference|summary]>` 附加原生 `@session` 提及，配合 `pier wait` 事件驱动等待终态。
- `pier provider ...` / `pier provider extension ...` / `pier extension ...`：管理代理 API 网关、无损 Fork 切换，以及零 Fork 挂载网关插件与自定义 CLI 子命令（详见[扩展开发指南](../../docs/extensions.md)）。
- `pier matter list|create|show|assign|unassign|memory|delegate|escalate`：管理多级事项分组、祖先继承共享记忆与多主控递归托管（详见[多级事项指南](../../docs/matters.md)，可设 `PIER_DISABLE_MATTERS=1` 关闭）。
- `pier skill print|path|install`：输出或一键安装内置的 `ai-pier` Agent Skill 到 `~/.agents/skills/`（及可选 `~/.claude/skills/`、`~/.codex/skills/`），让其他 Agent 零摸索掌握 `pier` CLI。
- `pier share ...` / `pier grant ...`：签发单会话密码分享链接或嵌入式组件免密能力凭证。
- `pier mcp --access read | read-write`：以标准 stdio MCP 向 Agent 暴露全部 24 个跨设备协同与事项编排工具。
- 更多命令与接口见 [CLI、MCP 与 HTTP 参考](../../docs/api.md)。
