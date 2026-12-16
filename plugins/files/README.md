# `@ai-pier/plugin-files`

Official `PierPlugin v1` cross-device workspace file explorer and text editor for **AI Pier**.

## Features

- **Isomorphic Hub + Remote DeviceNode Execution (`server()` + `node()`)**: Runs the exact same `SafeFsExecutor` (`listDir`, `stat`, `readFile`, `writeFile`, `searchFiles`) on both the local Hub and paired remote `DeviceNode`s via `host.callDevicePlugin(deviceId, 'files', method, params)`.
- **Defense-in-Depth Security**:
  - `realpath`-verified root confinement blocking `../` traversal and symlink escapes (`403 path_outside_root`).
  - Per-session ACL enforcement (`authorizeSession(req, 'read' | 'reply', sessionId)`); Share Tokens are unconditionally rejected (`403`).
  - Automatic binary detection (`readFile` returns safe metadata & preview hint; `writeFile` rejects with `415 binary_file`) and 1 MiB read/write ceiling (`413 file_too_large`).
  - Atomic writes with `expectedMtimeMs` optimistic concurrency locking (`409 conflict` on external changes).
- **Right Workbench Side Pane (`workbench.sidePane`, `keepMounted: true`)**:
  - Follows the active session's `deviceId` and `cwd` with device badge, breadcrumbs, lazy-expanding directory tree, and fast filename/content search.
  - Line-numbered code/Markdown viewer, interactive line range selection, preview/edit toggle with dirty indicator and `Cmd/Ctrl+S` save.
  - One-click **Quote to Chat** (`ctx.appendComposerContext`) inserting `[basename](file:///abs/path#L10-L25)` or fenced code snippets directly into the Composer draft without ever auto-sending.
  - Responsive single-column mobile navigation (`<= 640px`) and full `--pier-*` light/dark theme fidelity.
- **CLI, Read-Only MCP, and Progressive Skill**:
  - `pier files tree <sessionId>`, `pier files read <sessionId> <relPath>`, `pier files stat <sessionId> <relPath>`, and `pier files search <sessionId> <query>`.
  - Read-only MCP tools: `files_tree`, `files_read`, `files_search`.
  - Standalone progressive skill bundle (`ai-pier-files`).
