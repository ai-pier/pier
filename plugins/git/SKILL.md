# Cross-Device Git Diff Review (`@ai-pier/plugin-git`)

`@ai-pier/plugin-git` adds safe, cross-device Git repository inspection, unified diff review with Composer draft feedback, staging, and local commits for any local or remote AI Pier session.

## CLI Commands (JSON stdout)

> **Read-only boundary**: Both the `pier git` CLI and `git_*` MCP tools are strictly read-only. Staging, unstaging, and local commits are only exposed through the Web UI side pane or authorized HTTP API (`POST /api/plugins/git/stage`, `unstage`, `commit`).

```sh
# Inspect branch, ahead/behind, staged & unstaged changes for a session
pier git status "$SESSION_ID"

# Inspect unified diff (whole working tree, single file, staged, or specific commit)
pier git diff "$SESSION_ID"
pier git diff "$SESSION_ID" src/index.ts
pier git diff "$SESSION_ID" src/index.ts --staged
pier git diff "$SESSION_ID" --commit abc1234 --full

# Inspect recent commit history (default limit 10, max 100)
pier git log "$SESSION_ID" --limit 10
```

## Read-Only MCP Tools

- `git_status`: Inspect branch, ahead/behind counts, staged files, and unstaged changes for a session.
- `git_diff`: Read unified diff (with automatic 256 KiB truncation protection and optional `full: true` expansion).
- `git_log`: Read recent commit log entries for a session's repository.

## Safety & Permission Model

- Read operations (`status`, `diff`, `log`) require session `read` permission; write operations (`stage`, `unstage`, `commit`) require session `reply` permission or workspace admin.
- External Share Tokens are always rejected with `403`.
- All Git invocations use `execFile('git', [...args])` with `--` pathspec delimiters and strict repo-root containment.
- Line-level and file-level review comments in the side pane append draft Markdown (`[file](file:///abs/path#L...)` + diff hunk + comment) to the session Composer and **never auto-send**.
- Commits only commit the staged index and **never auto-push**.
