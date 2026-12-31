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
3. **Explicit consent.** Before using `--confirm` or `confirm: true`, obtain permission to change workspace settings, enable Matters experimental enhancements if needed and proceed even if login status is unverified. Check the relevant accounts first. A dry-run report is synthetic and applying its profiles can still change real settings. Only completed live evaluations with a passed coordinator scenario and no hard violations qualify a candidate for `coordinator`.
4. **Preserve custom roles.** Review the tier with `pier eval report <runId> --json`. Keep `preserveExisting: true` unless the user explicitly authorizes replacing the recommended roles (`--overwrite`). Matters previews the entire candidate set before applying. Report blocked roles and stale previews to the user. Never bypass preview or automatically retry a stale application.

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
- `eval_apply_profiles` previews and applies the selected tier through Matters. Report only roles in `appliedProfiles` when `applyMode` is `applied_live`. Report `skippedRoles` separately. Both `unchanged` and `exported_only` mean no settings changed. Without Matters, return the exported JSON in `exportedProfiles`.
