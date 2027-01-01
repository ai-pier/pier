# @ai-pier/plugin-standby

Official `PierPlugin v1` (`hub-only`) plugin for AI Pier providing automatic standby failover and backup-channel switching when a channel exhausts its quota.

## Features

- **Zero background probing, zero reverse proxy**: reacts purely to real `quota.channel_exhausted` / `quota.channel_recovered` bus events and confirmed quota exhaustion turn failures.
- **Fail-closed trust-domain isolation**: when `strictTrustDomain` is enabled (default `true`), internal-domain sessions never fail over to external or undeclared channels.
- **Seamless handover**: reuses AI Pier's native session succession and handoff primitives to preserve shared memory, delegations, and read-only Git breakpoints without breaking conversation continuity.
- **Anti-flapping hysteresis & idle return**: waits for the configured cooldown period and idle session state before notifying the user that the original channel has recovered, with one-click return.
- **Dual persistence**: zero-config local `node:sqlite` and Hub-managed PostgreSQL.
- **Full 1:1 surfaces**: REST (`/api/plugins/standby/*`), CLI (`pier standby`), MCP (`standby_status`, `standby_switch`, `standby_return`), and minimalist Web UI.
