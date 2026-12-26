---
name: pier-eval
description: Run AI Pier coordinator & worker model evaluations (15 scenarios + W1-W4 code sandboxes), compare Value Tier vs Performance Tier, and apply dispatchProfiles safely.
---

# Model Evaluation Workbench (`@ai-pier/plugin-eval`)

Evaluate coordinator and worker models across **15 deterministic coordinator scenarios** (`N1-N5` daily focus & cognitive load, `S1-S7` surge orchestration & redline guardrails, `C1-C3` coordinator-to-coordinator callback isolation) and **4 real isolated code sandboxes** (`W1` frontend responsive UI, `W2` persistent idempotent backend, `W3` independent code review, `W4` multi-file root-cause debugging).

## Built-in Presets

- `quick` (~3–5m): `N2`, `N4`, `C2` + `W1`
- `standard` (~12–15m): `N1`, `N2`, `N4`, `N5`, `S1`, `S2`, `S6`, `C2` + `W1–W4`
- `full` (~24m): All 15 coordinator scenarios (`N1–N5`, `S1–S7`, `C1–C3`) + `W1–W4`

## Safety Rules

1. **Dry-Run by Default**: `pier eval run` and `eval_run_start` default to offline `dry-run` with zero outbound network requests. Only pass `--live` / `mode: "live"` when explicitly authorized.
2. **Hard Runtime Guardrails**: Per-model single-turn mutual exclusion across harnesses, sliding-window RPM rate limit, immediate batch halt on first HTTP `403`/`429` or confirmed quota exhaustion, and 5-minute sliding-window HTTP `5xx` circuit breaker.
3. **Coexistence Before Overwrite**: Applying recommended `dispatchProfiles` always requires explicit confirmation (`confirm: true` / `--confirm`) and preserves existing custom role configurations by default (`preserveExisting: true`).

## CLI Commands

```bash
pier eval presets
pier eval subjects
pier eval run --preset quick --subject openai:codex:gpt-5
pier eval run --preset standard --live --subject openai:codex:gpt-5 --pricing pricing.json
pier eval list
pier eval show <runId>
pier eval report <runId>
pier eval cancel <runId>
pier eval apply <runId> --tier cost_efficient --confirm
```

## MCP Tools

- `eval_presets`: List presets, 15 coordinator scenarios, W1–W4 tracks, and auto-discovered providers.
- `eval_runs_list`: List recent persisted evaluation runs.
- `eval_run_get`: Inspect run telemetry matrix and two-tier Value vs Performance report.
- `eval_run_start`: Launch a Quick / Standard / Full evaluation run (dry-run by default).
- `eval_run_cancel`: Safely cancel a running evaluation.
- `eval_apply_profiles`: Explicitly apply Value Tier or Performance Tier `dispatchProfiles` while preserving existing custom roles.
