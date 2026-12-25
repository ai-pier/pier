# @ai-pier/plugin-world

Official optional **PierPlugin v1** gamified 2.5D pixel simulation plugin for AI Pier — turning real multi-agent workspaces into an interactive living miniature world.

## Features

- **Three Switchable Skins**
  - **Cyber Foundry (`cyber`)**: 2.5D pixel tech base where every matter/project group is an evolving modular workshop, coordinators command from glowing consoles, worker agents show live research/build/verify micro-actions, quota limits trigger reactor cooldown timers, queued messages line up as courier bots, and approvals flash neon `!` alerts.
  - **Sunny Cafe & Farm (`farm`)**: One-click skin swap turning the exact same live workspace telemetry into a cozy pixel cafe & sunlit farm — buildings become cafes & bakeries, agents brew coffee & harvest crops, queues become waiting guests, approvals become VIP menus, and completions pop golden coins.
  - **Ocean Ark (`raft`)**: Boundless animated ocean scene centered on an evolving seawater purifier tower with radial rope-bridged floating modules, grappling hooks, drifting supply crates, shark alerts, and ocean crew professions.
- **Runtime × Model Crew Identity & Zero-Token Micro-Actions**
  - Differentiates core runtimes and model families/tiers with procedural 2× HiDPI offscreen sprite caching and a built-in Crew Codex.
  - Consumes native `Session.activity.activeTool` and `@ai-pier/sdk`'s `classifyWorkPhase()` to animate `research` / `build` / `verify` micro-actions at zero extra LLM token cost.
- **Zero-Idle Canvas 2D Engine**
  - Pure Canvas 2D renderer with zero heavy 3D/WebGL dependencies.
  - Hard entity & particle pool caps (≤ 24 buildings, ≤ 48 workers, ≤ 96 particles, ≤ 24 floaters) and `devicePixelRatio <= 2`.
  - Pauses `requestAnimationFrame` automatically when the view is inactive, tab is hidden (`document.visibilityState === 'hidden'`), or the scene is idle (0% CPU, 0 background polling).
  - Supports Eco mode (15 FPS throttle) vs Standard mode (30 FPS throttle) and default-muted Web Audio pixel synth SFX.
- **In-World Official HUD & Bounded SQLite Persistence**
  - Integrates `@ai-pier/react` `<PierSessionOverlay>`, collapsible `<PierLeadQuickDock>`, and `<PierQuotaPanel>` with optional-plugin capability detection and graceful degradation.
  - Persists per-principal skin preference, bounded custom building layouts, monotonic building growth, XP/Level progression, achievements, daily stats, recent deliveries, and activity feed in `<stateDir>/plugins/world/world.sqlite`.
- **One-Click Daily Report Poster & Digest**
  - Exports a crisp `1200×750` shareable PNG poster combining the live miniature map, level/XP/credits, daily stats, recent real deliveries, and unlocked achievement badges.

## CLI & MCP Usage

```bash
# Install / enable as an optional PierPlugin v1 package
pier plugin add @ai-pier/plugin-world

# Inspect current Pier World level, stats, and active skin
pier world status [--json]

# Switch between cyber, farm, and raft skins
pier world skin <cyber|farm|raft> [--json]
```

- **Web View**: Open **Pier World** from the workspace navigation rail (`?view=world:world`) or Command Palette (`Pier World / 像素世界`).
- **MCP Tool**: `world_status` (read-only summary of level, XP, selected skin `cyber`/`farm`/`raft`, active buildings, worker counts, unlocked achievements, and today stats).

## Assets & License

The bundled isometric diorama sprite sheet (`src/web/assets/world-atlas.webp`) is original artwork created for `@ai-pier/plugin-world` and distributed under this repository's MIT License.
