## Cross-Device Workspace Files (`@ai-pier/plugin-files`)

`@ai-pier/plugin-files` provides sandboxed cross-device file browsing, search, and text editing for AI Pier sessions across the local Hub and paired remote `DeviceNode`s.

### CLI Commands (Pure JSON stdout)

> **Read-only boundary**: Both the `pier files` CLI and `files_*` MCP tools are strictly read-only. File edits and saves are only exposed through the Web UI side pane or authorized HTTP API (`PUT /api/plugins/files/write`).

```sh
# List the directory tree inside a session's working directory
pier files tree <sessionId> [relPath] [--depth 2] [--max-entries 500]

# Read a UTF-8 text file (up to 1 MiB) or inspect binary metadata
pier files read <sessionId> <relPath>

# Inspect metadata for a single file or directory
pier files stat <sessionId> <relPath>

# Search by filename and/or file contents inside the session workspace
pier files search <sessionId> <query> [--mode all|name|content] [--limit 50] [--path sub]
```

### Read-Only MCP Tools

- `files_tree`: List directory entries inside a session's `cwd` across local or remote devices.
- `files_read`: Read a UTF-8 text file (up to 1 MiB) or inspect binary metadata.
- `files_search`: Search filenames and text snippets inside a session's `cwd`.

### Security Guarantees

- Every operation is confined to the target session's `cwd` (or an explicitly authorized root) using `realpath` containment; `../` directory traversal and symlink escapes always fail with `403 path_outside_root`.
- Session read operations require `authorizeSession(req, 'read', sessionId)`; file edits require `authorizeSession(req, 'reply', sessionId)` (or admin). External Share Tokens are always rejected with `403`.
- Binary files are auto-detected and blocked from text editing (`415 binary_file`), single-file reads/writes are capped at 1 MiB (`413 file_too_large`), and saves enforce `expectedMtimeMs` optimistic concurrency locking (`409 conflict`).
