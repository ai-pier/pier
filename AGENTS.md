# AI Pier

- Keep session identity scoped to its native source and profile. The originating runtime owns the conversation, its availability and its replies. Every consumer uses the same adapter and HTTP contract.
- Trace defects to the first incorrect fact. Fix it at its producer. Do not add fallback launches, automatic message resends, permissive checks or multiple owners to conceal broken state.
- A new daemon must be able to read/send by existing public ID without first opening or listing a session. Construct dependencies explicitly. Persist facts that must survive a process restart.
- Prefer supported vendor SDKs, established libraries and built-in platform abstractions. Keep protocol-specific interpretation in the relevant adapter. Diagnose using source, operation ID and outcome without logging conversation text or credentials.
- Plugin isolation is a hard architectural boundary: Core (`packages/core`), Daemon (`apps/daemon`), SDK (`packages/sdk`), React/Vue (`packages/react`, `packages/vue`) and Web (`apps/web`) must never import, hardcode or branch on any concrete plugin ID or plugin business concept. Every plugin enhancement must enter through a generic, optional read-only contract or lifecycle hook; with no plugin installed or all plugins disabled, the core must remain fully functional on its own.
- Run exactly one local test command at a time. The repository runner invokes Node with explicit test files and --test-concurrency=1. Do not launch independent suites in parallel. Any additional runner must have explicit worker limits (normally 1, maximum 2). Verify selectors reach the runner before testing.
- Use isolated profiles and a local model endpoint for native write tests. Use the real profile only for read-only integration checks.
