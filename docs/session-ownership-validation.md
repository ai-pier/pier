# Session ownership validation

Local validation on the two isolated feature worktrees (Node 24.17.0):

- `pnpm typecheck`, `pnpm build`, `pnpm build:core`, `pnpm format:check`: passed.
- Core/Daemon ownership selectors: **47 passed**, including exact claims, direct-ID
  read/send/control guards, cold HTTP daemon restart, claimant removal/offline, persistent
  conflicts/reservations, stale-generation rejection, publication fences and immutable event
  consumption with raw cursor advancement.
- Complete serial repository selection:
  `pnpm test --test-skip-pattern='optional private Git one-way backup'`:
  **512 passed, 0 failed, 4 pre-existing platform/installation skips**.
  The excluded Git backup test is an explicit validation exception: it executes a Git push,
  forbidden for this task, and the installed Git 2.20.1 cannot execute its `git init -b` setup.
  No production behavior or test expectation was weakened to conceal it.
- Browser regressions include light/dark and desktop/mobile layouts. All-eight-plugin
  integration reported zero console/page errors and zero horizontal overflow in all four
  quadrants.
- Independent runtime worktree linked `dist/core` and passed both complete source typecheck
  and built-contract runtime typecheck, actual built-core bundling, formatting and its
  complete serial suite: **173 passed, 0 failed, 6 pre-existing opt-in skips**.
- Real Codex CLI 0.177.4 with isolated profiles and a local model endpoint: both paginated
  and legacy existing-thread follow-up tests passed. No real-profile native writes were used.

Production-source boundary tests verify no private product/gateway literals and enforce the
new ownership module budgets. No message forwarding, automatic resend, fallback runtime,
permissive ownership check, or automatic expiry/release was introduced.

The worktrees were modified independently. No primary checkout or port 4477 service was used.
Only local feature commits are intended; no push or package publication is part of validation.
