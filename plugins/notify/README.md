# `@ai-pier/plugin-notify`

Official **PierPlugin v1** proactive notification & mobile decision loop plugin for [AI Pier](https://github.com/ai-pier/pier).

## Highlights

- **Anti-disturbance 4-category routing**:
  1. **Native Approvals** (`waiting-approval` verified via `POST /api/sessions/:id/approvals/inspect`, deduped by `sessionId + approval.key`)
  2. **Native Pending Questions** (checks live `pendingQuestions` even while running, deduped by `sessionId + question.key`; ordinary `waiting-input` without questions is never pushed)
  3. **Matters escalations** from `matters`, verified against live `needs-human` items and deduplicated by delegation ID and revision.
  4. **Turn results** (`turn_terminal`) for coordinator and standalone sessions, deduplicated by session ID and turn ID. A completed turn needs a persisted final answer. A failed turn can send a failure notice without text. Duration does not affect delivery.
- **Pier-wide presence** silences all outbound notifications for a user while any of their Pier tabs is visible and focused. Tabs report every 15 seconds and clear presence on blur or hide. Stale reports expire after 45 seconds by default. Pier's Attention list is unaffected, and suppressed notifications are never replayed.
- **Hub-only execution**: listens to `host.workspace()` / `host.onWorkspaceChange()` and only runs event watching and Feishu `WSClient` when `role === 'hub'`.
- **Pluggable channels (`NotifyChannel`)**:
  - **PWA Web Push**: standard VAPID (`0600` private key, SSRF-protected trusted push domains, minimal sanitized payload matching root `sw.js`).
  - **Feishu Long Connection (`@larksuiteoapi/node-sdk`)**: outbound `WSClient` (no public callback domain needed), one-time pair code identity binding, 3-second atomic card claim + async `host.requestAs(..., { origin: 'human' })` execution, thread reply continuation, and DM text dispatch.

## Turn results and Feishu replies

`categories.turn_terminal` defaults to `true` and preserves an existing opt-out when upgrading. The active Matters plugin supplies the session role. Without a grouping plugin, sessions are standalone. Notify skips managed children, hidden and ephemeral sessions, unknown roles and failed role lookups. Interrupted turns and historical turns at startup or cursor reset produce no notifications.

Feishu Card JSON 2.0 shows the current turn's final Markdown answer with common credentials redacted and forwarding disabled. Answers over 600 characters or 12 lines get a preview and a collapsed panel. If the serialized card would exceed 22,000 UTF-8 bytes, the card directs readers to Pier for the rest. Reply to the card to continue the original session. Web Push uses a fixed summary and never includes the answer. Notify keeps answer text out of delivery records, deduplication marks and logs.

For escalations, `matters` cards offer decision buttons when options are available. Reply in the card thread to instruct the child session, or handle the escalation in Pier Web.

## Feishu direct messages

Each session keeps one thread per bound Feishu identity (`principalId`, `appId`, `tenantKey`, `openId`). Rebinding or unbinding clears stale thread anchors and numbered snapshots so notifications never go to a previous Feishu account. Coordinator, standalone and escalated child sessions each have their own root message. The first notification starts the thread. When a direct message creates a session, that message becomes its root. Later cards and acknowledgements stay in the active thread root, even after a Hub restart, and replying to an older card never overwrites an active root. Replying in a thread sends the text, including slash commands, to the original session.

After pairing, send commands as new messages in the bot chat.

| Command                           | What it does                                                                                                                                                                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/s` or `/sessions`               | Shows up to 8 recently updated active sessions. Select one and enter a message in the card.                                                                                                                                                                                                                   |
| `/s build`                        | Filters by title, session ID, device name or working directory name.                                                                                                                                                                                                                                          |
| `/to 1 continue` or `/1 continue` | Sends to number 1 in your latest delivered non-empty `/s` list (valid for 30 minutes; a new list replaces old numbers; 0/01 rejected).                                                                                                                                                                        |
| `/to build continue`              | Prefers an exact session ID or exact title match; otherwise combines title substring, ID prefix and directory name matches and shows a confirmation card whenever more than one session matches. Keywords cannot contain spaces; for titles with spaces, run `/s` first and send via the card or `/<number>`. |
| `/help`                           | Shows a short command guide.                                                                                                                                                                                                                                                                                  |

A direct `/to` or numbered message starts a thread if the target has none, or acknowledges inside the target's existing thread root. Selection and confirmation cards never become session threads; historical picker cards remain usable via their own form. Other top-level text uses your configured default dispatch target.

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
