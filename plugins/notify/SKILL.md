## Proactive Notifications (`@ai-pier/plugin-notify`)

`@ai-pier/plugin-notify` delivers anti-disturbance notifications and mobile decision loops over PWA Web Push and Feishu `WSClient` interactive cards.

### Common `pier notify` Commands

```sh
# Inspect notification preferences, Web Push count, and Feishu connection/binding status
pier notify status

# Send a test notification across configured channels
pier notify test
pier notify test --channel feishu --session "$SESSION_ID"

# Generate a one-time pair code to bind your Feishu account
pier notify pair

# Remove your Feishu binding
pier notify unpair
```

### Notification behavior

- A visible, focused tab on any Pier page silences all pushes for that user. Delivery resumes for new events after the last active tab loses focus or its heartbeat expires. Suppressed events stay silent.
- `turn_terminal` covers coordinator and standalone sessions regardless of duration. Notify skips managed children, hidden or ephemeral sessions, interrupted turns and failed role checks. Completed turns need a final answer. Failed turns may have only a failure notice.
- Feishu displays the current turn's Markdown answer with common credentials redacted. Expand long answers in the card or open Pier for truncated text. Reply to the card to continue the same session. Web Push never carries the answer.
- Both Matters plugins report escalations that need human input. `matters` offers decision buttons for preset options. `matters-next` lists options as text. A human can reply in the card thread to instruct the child session or handle the escalation in Pier Web.

### Security & MCP Rules

- Only the read-only, sanitized `notify_status` MCP tool is exposed to agents; approval, question-answering, escalation resolution, and account binding remain human-only actions.
- All HTTP routes require an authenticated workspace principal (`host.captureSubject` + `host.authorizeResource`); single-session Share and SessionGrant guests receive `403`.
- Notification event consumption and Feishu long connections run exclusively on `role === 'hub'` hosts and stop cleanly upon switching to a paired `node`.
