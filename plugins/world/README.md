# @ai-pier/plugin-world

Official experimental **PierPlugin v1** gamified 2.5D pixel simulation plugin for AI Pier — turning real multi-agent workspaces into an interactive living miniature world.

## Features

- **Dual Switchable Skins**
  - **Cyber Foundry (`cyber`)**: 2.5D pixel tech base where every matter/project group is an evolving modular workshop, coordinators command from glowing consoles, worker agents code & weld sparks, quota limits trigger reactor cooldown timers, queued messages line up as courier bots, and approvals flash neon `!` alerts.
  - **Sunny Cafe & Farm (`farm`)**: One-click skin swap turning the exact same live workspace telemetry into a cozy pixel cafe & sunlit farm — buildings become cafes & wheat fields, agents brew coffee & harvest crops, queues become waiting guests, approvals become VIP menus, and completions pop golden coins.
- **Zero-Idle Canvas 2D Isometric Engine**
  - Pure Canvas 2D pixel renderer with zero heavy 3D/WebGL dependencies.
  - Hard entity & particle pool caps (≤ 24 buildings, ≤ 48 workers, ≤ 96 particles, ≤ 24 floaters) and `devicePixelRatio <= 2`.
  - Pauses `requestAnimationFrame` automatically when the view is inactive, tab is hidden (`document.visibilityState === 'hidden'`), or the scene is idle (0% CPU, 0 background polling).
  - Supports Eco mode (15 FPS throttle) vs Standard mode (30 FPS throttle).
- **Private SQLite Game Save**
  - Persists per-user skin preference, custom dragged building grid layout, XP/Level progression, credits/coins, achievements, daily stats, and recent live activity feed in `<stateDir>/plugins/world/world.sqlite`.
- **One-Click Daily Report Poster**
  - Exports a crisp shareable PNG poster combining the live miniature map, level/XP/credits, daily stats, and unlocked achievement badges.

## Usage

Load as a standard PierPlugin v1 module without touching core:

```bash
PIER_PLUGINS=/path/to/plugins/world pier serve
```

Then open **Pier World** from the workspace navigation menu (`?view=world:world`) or Command Palette (`Pier World / 像素世界`).
