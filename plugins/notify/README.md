# `@ai-pier/plugin-notify`

Official **PierPlugin v1** proactive notification & mobile decision loop plugin for [AI Pier](https://github.com/ai-pier/pier).

## Highlights

- **Anti-disturbance 4-category routing**:
  1. **Native Approvals** (`waiting-approval` verified via `POST /api/sessions/:id/approvals/inspect`, deduped by `sessionId + approval.key`)
  2. **Native Pending Questions** (checks live `pendingQuestions` even while running, deduped by `sessionId + question.key`; ordinary `waiting-input` without questions is never pushed)
  3. **Matters escalations** from `matters` and `matters-next`, verified against live `needs-human` items and deduplicated by source, delegation ID and revision.
  4. **Turn results** (`turn_terminal`) for coordinator and standalone sessions, deduplicated by session ID and turn ID. A completed turn needs a persisted final answer. A failed turn can send a failure notice without text. Duration does not affect delivery.
- **Pier-wide presence** silences all outbound notifications for a user while any of their Pier tabs is visible and focused. Tabs report every 15 seconds and clear presence on blur or hide. Stale reports expire after 45 seconds by default. Pier's Attention list is unaffected, and suppressed notifications are never replayed.
- **Hub-only execution**: listens to `host.workspace()` / `host.onWorkspaceChange()` and only runs event watching and Feishu `WSClient` when `role === 'hub'`.
- **Pluggable channels (`NotifyChannel`)**:
  - **PWA Web Push**: standard VAPID (`0600` private key, SSRF-protected trusted push domains, minimal sanitized payload matching root `sw.js`).
  - **Feishu Long Connection (`@larksuiteoapi/node-sdk`)**: outbound `WSClient` (no public callback domain needed), one-time pair code identity binding, 3-second atomic card claim + async `host.requestAs(..., { origin: 'human' })` execution, thread reply continuation, and DM text dispatch.

## Turn results and Feishu replies

`categories.turn_terminal` defaults to `true` and preserves an existing opt-out when upgrading. The active Matters plugin supplies the session role. Without a grouping plugin, sessions are standalone. Notify skips managed children, hidden and ephemeral sessions, unknown roles and failed role lookups. Interrupted turns and historical turns at startup or cursor reset produce no notifications.

Feishu Card JSON 2.0 shows the current turn's final Markdown answer with common credentials redacted and forwarding disabled. Answers over 600 characters or 12 lines get a preview and a collapsed panel. If the serialized card would exceed 22,000 UTF-8 bytes, the card directs readers to Pier for the rest. Reply to the card to continue the original session. Web Push uses a fixed summary and never includes the answer. Notify keeps answer text out of delivery records, deduplication marks and logs.

For escalations, `matters` cards offer decision buttons when options are available. `matters-next` cards list the options as text. Reply in the card thread to instruct the child session, or handle the escalation in Pier Web.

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
| `GET / PATCH`          | `/api/notify/preferences`       | Read or update personal notification categories and channels                           |
| `GET`                  | `/api/notify/push/key`          | Fetch VAPID public key (private key never leaves server)                               |
| `GET / POST`           | `/api/notify/subscriptions`     | List sanitized subscriptions or register a browser subscription                        |
| `DELETE`               | `/api/notify/subscriptions/:id` | Remove a browser subscription                                                          |
| `POST`                 | `/api/notify/feishu/pair-code`  | Generate a single-use Feishu pair code                                                 |
| `GET / PATCH / DELETE` | `/api/notify/feishu/binding`    | Inspect, configure (admin app credentials / personal default target), or unbind Feishu |
| `POST`                 | `/api/notify/presence`          | Report Pier tab presence with `{ tabId, active }`                                      |
| `POST`                 | `/api/notify/test`              | Send a test notification                                                               |
