# `@ai-pier/plugin-git`

Official PierPlugin v1 cross-device Git Diff review and local commit plugin for [AI Pier](https://github.com/ai-pier/pier).

## Highlights

- **100% Isomorphic Cross-Device Execution (`server()` + `node()`)**: Runs the exact same `execFile('git', [...args])` runner locally on the Hub and remotely on paired `DeviceNode`s via `host.callDevicePlugin(deviceId, 'git', method, params)`.
- **Zero Shell & Argument-Injection Safe**: Strictly invokes `execFile('git', ...)` without shell interpolation, prepends `--` before all pathspecs, enforces repository-root path confinement (blocking `../` traversal, absolute escapes, symlink escapes, and NUL bytes), and caps oversized diffs (256 KiB default with on-demand expansion).
- **Strict Multi-Tenant Session ACL**: Read endpoints (`status`, `diff`, `log`) require session `read` access; write endpoints (`stage`, `unstage`, `commit`) require session `reply` access or admin; external Share Tokens are always rejected with `403`.
- **Workbench Diff Reviewer (`workbench.sidePane`, `keepMounted: true`)**:
  - Grouped **Staged** and **Changes** file lists with status badges (`M` / `A` / `D` / `R` / `?`), `+N / -M` line counters, and one-click stage (`+`) / unstage (`−`) actions.
  - High-contrast Unified Diff viewer with dual old/new line numbers, soft green/red tints calibrated for Light and Dark themes, and click-any-line / file-level **Review / Ask Agent** composer feedback via `appendComposerContext` (strictly draft-only, never auto-sends).
  - Compact local-only Commit bar (commits staged changes only; never auto-pushes) and Commit History inspector.
  - Responsive mobile (`390px`) single-column toggle between file list and diff detail.
- **Lazy CLI, Read-Only MCP & Standalone Skill**:
  - `pier git status <sessionId>`
  - `pier git diff <sessionId> [file] [--staged] [--commit <hash>] [--full]`
  - `pier git log <sessionId> [--limit 10]`
  - Read-only MCP tools: `git_status`, `git_diff`, `git_log`.
