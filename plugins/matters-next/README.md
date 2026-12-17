# `@ai-pier/plugin-matters-next`

Group AI Pier sessions, share memory and delegate work to a child session. The
coordinator reviews each result explicitly. Sending a message to a child keeps
the delegation active. Use takeover and resume to pause and restore supervision.

This optional plugin is mutually exclusive with `matters`. To switch, send
`POST /api/plugin-management/matters-next/install` with
`{"replaceConflicts":true}` as an administrator and restart Pier. Data lives in
`<stateDir>/matters-next.sqlite`. The original `matters.sqlite` stays intact.

Run `pier matter --help` for commands. The HTTP endpoints use
`/api/matters-next`. See [SKILL.md](SKILL.md) for MCP tools, review decisions
and Git worktree cleanup rules. The Web entry is a placeholder.
