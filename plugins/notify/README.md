# `@ai-pier/plugin-notify`

Official **PierPlugin v1** proactive notification & mobile decision loop plugin for [AI Pier](https://github.com/ai-pier/pier).

## Highlights

- **Anti-disturbance 4-category routing**:
  1. **Native Approvals** (`waiting-approval` verified via `POST /api/sessions/:id/approvals/inspect`, deduped by `sessionId + approval.key`)
  2. **Native Pending Questions** (checks live `pendingQuestions` even while running, deduped by `sessionId + question.key`; ordinary `waiting-input` without questions is never pushed)
  3. **Matters Escalations** (`plugin.matters.delegation.escalated` re-verified live as `needs-human`, deduped by `delegationId + escalationRevision`)
  4. **Long-running Turn Terminals** (`turn.completed` / `turn.failed` strictly `> 120000ms` using reliable native duration, deduped by `sessionId + turnId`)
- **In-view presence silencing**: `thread.top` heartbeat reports active viewing every 15s (45s TTL) only while `isActive && visibilityState === 'visible' && hasFocus()`; silences outbound push without affecting Pier's Attention list and never back-pushes once you leave.
- **Hub-only execution**: listens to `host.workspace()` / `host.onWorkspaceChange()` and only runs event watching and Feishu `WSClient` when `role === 'hub'`.
- **Pluggable channels (`NotifyChannel`)**:
  - **PWA Web Push**: standard VAPID (`0600` private key, SSRF-protected trusted push domains, minimal sanitized payload matching root `sw.js`).
  - **Feishu Long Connection (`@larksuiteoapi/node-sdk`)**: outbound `WSClient` (no public callback domain needed), one-time pair code identity binding, 3-second atomic card claim + async `host.requestAs(..., { origin: 'human' })` execution, thread reply continuation, and DM text dispatch.

## CLI Commands

```bash
pier notify status
pier notify test [--channel all|web-push|feishu] [--session <sessionId>]
pier notify pair
pier notify unpair
```

## HTTP Endpoints

| Method                 | Path                            | Description                                                                            |
| ---------------------- | ------------------------------- | -------------------------------------------------------------------------------------- |
| `GET`                  | `/api/notify/status`            | Read-only sanitized notification status                                                |
| `GET / PATCH`          | `/api/notify/preferences`       | Read or update personal preferences and long-turn threshold                            |
| `GET`                  | `/api/notify/push/key`          | Fetch VAPID public key (private key never leaves server)                               |
| `GET / POST`           | `/api/notify/subscriptions`     | List sanitized subscriptions or register a browser subscription                        |
| `DELETE`               | `/api/notify/subscriptions/:id` | Remove a browser subscription                                                          |
| `POST`                 | `/api/notify/feishu/pair-code`  | Generate a single-use Feishu pair code                                                 |
| `GET / PATCH / DELETE` | `/api/notify/feishu/binding`    | Inspect, configure (admin app credentials / personal default target), or unbind Feishu |
| `POST`                 | `/api/notify/presence`          | Report active tab viewing state                                                        |
| `POST`                 | `/api/notify/test`              | Send a test notification                                                               |
