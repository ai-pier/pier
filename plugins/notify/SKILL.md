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

# Configure Feishu workspace app credentials & default dispatch target (admin only for app credentials;
# enter App Secret in the local Web form where it is stored in a 0600 local file, or pipe via stdin —
# never pass secrets in argv or chat)
pier notify binding get [--json]
pier notify binding set --domain feishu --app-id "cli_xxx" [--json]
printf '%s' "$FEISHU_SECRET" | pier notify binding set --app-secret-stdin [--json]
pier notify binding set --default-target '{"mode":"session","deviceId":"local","agent":"claude","cwd":"/path/to/repo"}' [--json]
pier notify binding set --clear-default-target [--json]
pier notify config set --feishu-domain feishu --feishu-app-id "cli_xxx"
printf '%s' "$FEISHU_SECRET" | pier notify config set --feishu-app-secret-stdin
pier notify config set --clear-feishu-default-target

# Send a test notification across configured channels
pier notify test
pier notify test --channel feishu --session "$SESSION_ID"

# Unbind your Feishu account (human-only pairing code generation belongs in the local Web Notify settings page)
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
   - Ask for one-sentence confirmation before modifying workspace-wide Feishu app settings or unbinding an account. **Never** ask users to paste `appSecret` into chat and never repeat secrets back in chat — instruct the user to fill `App Secret` directly in the local Pier Web Notify settings form (stored only in a local `0600` file, never entering chat context).
   - **Human-only Feishu account pairing (STRICT)**: **NEVER** run `pier notify pair` on behalf of a user and **NEVER** emit a one-time pairing code into chat history or tool logs. Instead, guide the user to open the local authorized Pier Web Notify settings page, click **Generate Feishu Pair Code** themselves, and send it privately to the Feishu bot; then verify binding completion with `pier notify status` or `pier notify config get`.
4. **Report outcome + revert path**: Reply with a concise plain-language summary of what is active now and how to turn it off or roll back (e.g. `pier notify config set --enabled false` or "tell me to pause notifications").

### Notification behavior

- A visible, focused tab on any Pier page silences all pushes for that user. Delivery resumes for new events after the last active tab loses focus or its heartbeat expires. Suppressed events stay silent.
- `turn_terminal` covers coordinator and standalone sessions regardless of duration. Notify skips managed children, hidden or ephemeral sessions, interrupted turns and failed role checks. Completed turns need a final answer. Failed turns may have only a failure notice.
- Feishu displays the current turn's Markdown answer with common credentials redacted. Expand long answers in the card or open Pier for truncated text. Reply to the card to continue the same session. Web Push never carries the answer.
- The `matters` plugin reports escalations that need human input and offers decision buttons for preset options. A human can reply in the card thread to instruct the child session or handle the escalation in Pier Web.

### Feishu direct messages

- After pairing, send `/s` or `/sessions` in the top-level bot chat to list up to 8 active sessions. Add a keyword to filter by title, ID, device or working directory name. Select a session and enter a message on the card to send it.
- Send `/to 1 continue` or `/1 continue` using the latest delivered non-empty `/s` list. Numbers expire after 30 minutes and are replaced by each new delivered list (invalid numbers such as `/0` or `/to 0` are rejected).
- Send `/to build continue` to target an existing session by keyword (exact session ID or exact title wins first; otherwise title substring, ID prefix, and directory name matches are combined). Keywords cannot contain spaces; for titles with spaces, use `/s` first and send via the card or `/<number>`. If multiple sessions match, the human must choose one on the confirmation card. Use `/help` for examples.
- Notifications and replies share one persistent thread per session and bound Feishu identity (`principalId`, `appId`, `tenantKey`, `openId`). Rebinding or unbinding clears previous anchors and snapshots. A coordinator and its escalated child have separate threads. Direct sends acknowledge inside an existing thread root or start one if none exists; replying to an older card never overwrites an active root. Picker and confirmation cards never become session threads. Inside a thread, slash commands go to the original session as ordinary text.

### Security & MCP Rules

- Only the read-only, sanitized `notify_status` MCP tool is exposed to agents; approval, question-answering, escalation resolution, and account binding remain human-only actions.
- All HTTP routes require an authenticated workspace principal (`host.captureSubject` + `host.authorizeResource`); single-session Share and SessionGrant guests receive `403`.
- Notification event consumption and Feishu long connections run exclusively on `role === 'hub'` hosts and stop cleanly upon switching to a paired `node`.
