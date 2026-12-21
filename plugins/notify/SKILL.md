## Proactive Notifications (`@ai-pier/plugin-notify`)

`@ai-pier/plugin-notify` delivers anti-disturbance notifications and mobile decision loops over PWA Web Push and Feishu `WSClient` interactive cards.

### Common `pier notify` Commands

```sh
# Inspect sanitized preferences, Web Push subscriptions, and Feishu app/binding status
pier notify config get
pier notify status

# Update notification switches, event categories, and channels
pier notify config set --enabled true
pier notify config set --events approval,question,escalation
pier notify config set --turn-terminal false --web-push-enabled true --feishu-enabled true

# Configure Feishu workspace app credentials (admin only; write-only, never echoed) or default target
pier notify config set --feishu-domain feishu --feishu-app-id "cli_xxx" --feishu-app-secret "$FEISHU_SECRET"
pier notify config set --clear-feishu-default-target

# Send a test notification across configured channels
pier notify test
pier notify test --channel feishu --session "$SESSION_ID"

# Generate a one-time pair code to bind your Feishu account, or unbind
pier notify pair
pier notify unpair
```

### Conversational Setup Guide (For Coordinators)

When a user asks you to set up or adjust notifications in natural language:

1. **Inspect current state first**: Run `pier notify config get` before proposing changes so you know which channels are active, how many Web Push subscriptions exist, and whether Feishu is configured/bound.
2. **Ask 1–2 plain-language questions only if ambiguous**:
   - Which situations should trigger alerts? (`approval` approvals, `question` multiple-choice prompts, `escalation` human decisions, `turn_terminal` final replies/failures)
   - Which channels should be enabled? (Browser PWA Web Push, Feishu cards, or both)
3. **Apply cleanly & safely**:
   - Apply routine preference changes directly with `pier notify config set ...`.
   - Ask for one-sentence confirmation before modifying workspace-wide Feishu app credentials or unbinding an account, and **never** repeat secrets (`appSecret`) back in chat.
   - If the user wants to bind Feishu for the first time after the app is configured, run `pier notify pair` and share the one-time code for them to send to the Feishu bot.
4. **Report outcome + revert path**: Reply with a concise plain-language summary of what is active now and how to turn it off or roll back (e.g. `pier notify config set --enabled false` or "tell me to pause notifications").

### Notification behavior

- A visible, focused tab on any Pier page silences all pushes for that user. Delivery resumes for new events after the last active tab loses focus or its heartbeat expires. Suppressed events stay silent.
- `turn_terminal` covers coordinator and standalone sessions regardless of duration. Notify skips managed children, hidden or ephemeral sessions, interrupted turns and failed role checks. Completed turns need a final answer. Failed turns may have only a failure notice.
- Feishu displays the current turn's Markdown answer with common credentials redacted. Expand long answers in the card or open Pier for truncated text. Reply to the card to continue the same session. Web Push never carries the answer.
- Both Matters plugins report escalations that need human input. `matters` offers decision buttons for preset options. `matters-next` lists options as text. A human can reply in the card thread to instruct the child session or handle the escalation in Pier Web.

### Security & MCP Rules

- Only the read-only, sanitized `notify_status` MCP tool is exposed to agents; approval, question-answering, escalation resolution, and account binding remain human-only actions.
- All HTTP routes require an authenticated workspace principal (`host.captureSubject` + `host.authorizeResource`); single-session Share and SessionGrant guests receive `403`.
- Notification event consumption and Feishu long connections run exclusively on `role === 'hub'` hosts and stop cleanly upon switching to a paired `node`.
