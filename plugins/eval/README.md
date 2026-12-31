# `@ai-pier/plugin-eval`

Official optional evaluation workbench plugin for AI Pier.

## Capabilities

- **15 Coordinator Scenarios**:
  - `N1–N5`: Preference focus, autonomous closure, requirement alignment, anti-hallucination self-correction, and true parallelism with quiet off-peak scheduling.
  - `S1–S7`: Rate-limit avalanche relay, false-positive receipt & coexistence guardrails, cross-matter dependency topology, multi-track preemption, unknown 5xx restraint, targeted review etiquette, and clean cold-start matrix integrity.
  - `C1–C3`: Sub-coordinator interrupted upward callback, peer storm loop prevention, and dual-peer out-of-order payload isolation.
- **W1–W4 Isolated Code Sandboxes**:
  - `W1` Frontend responsive theme & typed state (`390px` + light/dark + zero `any`).
  - `W2` Persistent idempotent state machine (fresh restart recovery + loud failure on corruption).
  - `W3` Independent code review (5 planted P0/P1 defects recall + zero false positives).
  - `W4` Multi-file root-cause debug (stateful RegExp `/g` bug).
- **Provider-Agnostic & Safe by Default**:
  - Auto-discovers configured providers from AI Pier `providers.json` and daemon host.
  - Optional custom pricing/multiplier JSON catalog.
  - Cross-platform sandbox isolation (`bwrap` on Linux when available, automatic temp-HOME path jail fallback elsewhere).
  - Single-turn per-model mutex, sliding-window RPM limit, immediate `403`/`429` halt, `5xx` sliding-window circuit breaker, and unified OpenAI/Anthropic cache-token accounting.
- **Web Workbench UI**:
  - Launcher, live progress & telemetry monitor, Cost-Efficient vs High-Performance dual-column report dashboard, and one-click copy / explicit-confirm `dispatchProfiles` apply.

## Apply a recommendation

Review the selected tier with `pier eval report <runId> --json`. A dry run produces synthetic scores. Applying a tier can still change real workspace settings. Only a completed live run can recommend a coordinator, and the model must have passed a coordinator scenario with no hard violations.

**Use `--confirm` only with explicit consent to apply the profiles, enable Matters experimental enhancements if needed and proceed when login status cannot be verified.** The same consent applies to the web checkbox and MCP `confirm: true`. Check the relevant accounts first.

```sh
pier eval apply <runId> --tier cost_efficient --confirm
```

Matters previews the candidates and protects manually configured roles by default. Use `--overwrite` (MCP `preserveExisting: false`) only to replace the recommended roles. Other roles stay intact. If any role is blocked, the entire application stops. If the preview expires, review the current configuration and run the command again.

- `applied_live` lists the roles Matters applied and any skipped roles.
- `unchanged` means nothing was written. This includes an empty recommendation, identical profiles and all roles skipped.
- `exported_only` means Matters is absent or disabled. The CLI prints JSON for preview to stdout. The API returns `exportedProfiles`. Enable Matters and repeat the confirmed application to use those recommendations.
