# Provider quota and session channels

Quota is an account observation, not token analytics or context capacity. Windows are
grouped by **device → runtime/provider → profile scope**. Never sum different devices
or infer percentages from a model name, status, token count, missing field or reset.

## Ownership and storage

- Runtime adapters normalize official observations; each provider definition owns
  its own optional quota capability. Core contains no vendor-specific decisions.
- The daemon constructs one `LocalQuotaService` from its runtime bindings, provider
  facade and private `QuotaStore`. Node plugins receive only its read-only facade.
  There is no dependency on a usage collector or an in-memory server bridge.
- Snapshot identity includes the authenticated device, stable source binding,
  runtime/provider owner, opaque scope and account generation. The private store
  persists observations, refresh leases and attribution. Personal account
  identifiers, credentials and absolute profile paths never enter Hub snapshots.
- Explicit native launches are durable facts, just like proxy launches. An old
  missing record remains unknown. Async storage writes must complete before a
  runtime returns a successful launch receipt.
- A new daemon can resolve an existing public session ID directly. Source metadata
  and host assignments are independent evidence; conflicts remain visible.
  Historical observations do not prove the current login. A cold, unverified source
  retains its historical scope only for a stale observation and persistent cooldown,
  never to attach that account to a session.

## Read and refresh

The normal read path does not issue an active vendor quota request. Supported passive
adapters may contribute cached events to the daemon owner. An active failure remains
the current result even if a later passive observation updates `lastSnapshot`.

Defaults are a 60-second observation TTL and 60-second refresh cooldown. Refreshes
share a per-scope single-flight, and the cooldown is an atomic, persistent lease.
Upstream `retryAt` extends the lease. Timeout, failure and cancellation never trigger
a retry, a different account, another endpoint or a native fallback.

Known-account refreshes carry a trusted generation fence. An initial observation
has a separate, explicit device/source authorization path; clients cannot supply
that control flag or choose an account scope. The Hub rechecks read **and** refresh
permission against the resulting real target before exposing or mirroring it.

## Public surfaces

- `GET /api/sessions/:id/quota-attribution`: authenticated lightweight metadata,
  without transcript reads. Account targets require independent quota permission.
  Session-scoped credentials and share links do not acquire account permission.
- `GET /api/plugins/usage/quota`: authorized, device-grouped display mirrors.
- `POST /api/plugins/usage/quota/refresh`: one explicit device/source/owner.
- `GET /api/plugins/usage/sessions/:id/quota`: channel, quota visibility and an
  independently authorized matching observation.
- `POST /api/plugins/usage/sessions/:id/quota/refresh`: resolves the target from the
  session's source, not a client-supplied replacement.
- Node RPC: `usage.quota.list`, `usage.quota.read`, `usage.quota.refresh`.

The `provider-quota` resource uses `read` for account observations and `write` for
refresh. Device ownership and delegated resource policy are applied on every
request, including cache hits. Share/guest access is hidden by default. Device
failure is isolated; an offline device can show its authorized stale mirror.

## UI and embedding

Open **Usage & Quota** to compare channels by device. Read each window’s remaining
percentage on its progress bar and check the reset countdown or date. Quotas
from different devices stay separate. When the timer expires, wait for a fresh
reading before assuming the quota has reset.

Expand **Other channels** to see why a channel has no reading. For example,
`unsupported` means the runtime offers no supported quota read. It says nothing
about the remaining balance. Channels that need attention stay visible.

Use **Refresh** in the header for a regular update. Open **⋯** for **Incremental
rescan**, **Export CSV** or **Export JSON**.

The session header has a separate quota/channel badge. It uses
the same React component in Web and RFC-7 React/Vue hosts. An embedding host must
load the usage entry and mount `session.header.actions` (or enable header actions
in the standard tools menu); a host without that slot cannot display the badge.

Only exact, source-proven model membership selects windows. The headline uses the
lowest real remaining percentage and that same window's reset. Unknown membership
stays unknown. Expired countdowns say **waiting for a new observation**; they do not
change an old percentage to 100%. Details preserve window timestamps, source,
partial/stale state, absolute local/UTC reset times and upstream amounts.

Native Popover behavior provides pointer/keyboard opening, Escape dismissal and
focus restoration. Controls have 44-pixel touch targets. In a narrow conversation pane,
open **⋯ → Session context** to find plugin details that no longer fit inline.

## Validation

Tests use synthetic vendor observations and isolated device/storage fixtures.
`scripts/test.mjs` accepts explicit files and always runs Node with
`--test-concurrency=1`. Quota tests cover schema limits, scope/generation changes,
durable cooldown, cancellation, single-flight, passive/active ordering, independent
ACLs, SQLite/Postgres, fresh public-ID reads, device failure and browser lifecycle.
The browser matrix runs sequentially over Web/React/Vue, light/dark and desktop/390px.
No runtime business configuration or secret is introduced through environment
variables.
