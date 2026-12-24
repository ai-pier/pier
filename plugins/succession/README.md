# @ai-pier/plugin-succession

Official PierPlugin v1 coordinator auto-retirement and clean next-generation succession plugin for AI Pier.

## Highlights

- **4-Dimension Orthogonal Health Thresholds**: Window-tier adaptive active context, compaction count & post-compaction floor, native transcript disk size (JSONL vs SQLite), and lifecycle depth — all persisted in SQLite/PostgreSQL.
- **Two-Stage Non-Blocking Flow**: Reminds via Attention + non-blocking `composer.top` countdown banner (default 30m grace), never locks the composer, and auto-executes only during a safe KV-Cache quiet window (`idle` + `>= 5m` since last human/turn activity).
- **Pre-Retirement Distillation + Clean Gen-N+1**: Runs bounded fail-open memory distillation before creating a clean successor and verifies zero-leak cutover with a structured `VerificationReceipt`.
