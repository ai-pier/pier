---
name: pier-world
description: Inspect and switch themes for the AI Pier gamified 2.5D pixel simulation plugin (`pier world status`, `pier world skin <cyber|farm|raft>`, MCP tool `world_status`).
---

# Pier World (`@ai-pier/plugin-world`)

Gamified 2.5D pixel simulation view that maps live AI Pier multi-agent workspaces into an interactive miniature world with zero-idle Canvas 2D rendering, SQLite progression saves, Runtime × Model crew figures, in-world session chat/approvals, and shareable daily report posters.

## Switchable Skins

- **`cyber` (Cyber Foundry / 赛博工坊)**: 2.5D pixel tech base where matters evolve into modular workshops, coordinators lead from command consoles, and quota limits show reactor cooldown timers.
- **`farm` (Sunny Cafe & Farm / 田园咖啡馆)**: Warm pixel cafe & sunlit farm where agents brew coffee and harvest crops, queues appear as waiting guests, and approvals turn into VIP orders.
- **`raft` (Ocean Ark / 海上方舟·滤水逆袭)**: Boundless dynamic ocean raft centered around an evolving seawater purifier tower with radial rope-bridged platforms, grappling hooks, and drifting supply crates.

## Commands

- `pier world status [--json]` — Inspect current world level, XP, currency, selected skin, active buildings, worker states, and today's stats.
- `pier world skin <cyber|farm|raft> [--json]` — Switch the persisted world skin immediately.

## MCP Tools

- `world_status`: Read-only summary of Pier World level, XP, selected skin (`cyber` / `farm` / `raft`), active buildings, worker counts, unlocked achievements, and today's stats.
