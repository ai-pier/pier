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

### Security & MCP Rules

- Only the read-only, sanitized `notify_status` MCP tool is exposed to agents; approval, question-answering, escalation resolution, and account binding remain human-only actions.
- All HTTP routes require an authenticated workspace principal (`host.captureSubject` + `host.authorizeResource`); single-session Share and SessionGrant guests receive `403`.
- Notification event consumption and Feishu long connections run exclusively on `role === 'hub'` hosts and stop cleanly upon switching to a paired `node`.
