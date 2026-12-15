# Single-Session Password Sharing (`createSessionShare → loginShare → revokeSessionShare`)

[All Examples](../README.md) · [中文总览](../README.zh-CN.md)

This example demonstrates **server-enforced single-session sharing** via `@ai-pier/sdk`:

1. The workspace owner creates a password-protected `read-only` (or `reply`) share for one specific session.
2. An anonymous guest checks `shareStatus()` (receives mode & expiry only, never session metadata) and exchanges the password via `loginShare()` for a strictly scoped guest token.
3. The guest reads the shared session (with sanitized `cwd`) and verifies that accessing the workspace catalog (`list()`) is rejected with `403 share_scope_denied`.
4. Unless `--keep` is passed, the owner revokes the share immediately and confirms the guest token stops working (`401`).

本示例演示如何通过 `@ai-pier/sdk` 以编程方式完成单会话密码分享：创建隔离分享 → 访客验密换取受限令牌 → 验证仅可读该会话且越权读取目录返回 `403` → 撤销分享即时失效。

## Usage / 运行方式

```sh
# Full round-trip demo (auto-revokes the temporary share before exit)
node examples/session-share/share-session.ts --session "<SESSION_ID>"

# Create and keep a 24-hour share link for sharing externally
node examples/session-share/share-session.ts \
  --session "<SESSION_ID>" \
  --mode read-only \
  --ttl 24 \
  --password "your-share-pass" \
  --keep
```

See [share-session.ts](./share-session.ts) for the complete source.
