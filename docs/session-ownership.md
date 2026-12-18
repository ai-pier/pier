# Local session ownership

Session identity belongs to its native protocol and storage profile. An extension managing a
native conversation can declare exact ownership without moving history, credentials, execution
queues, or replies into Pier. This contract applies to local sources on one device; federation
never compares identical profile paths or native IDs across devices.

## Adapter contract

- `nativeSessionRef(nativeId)` constructs `{ family, storage, scope?, nativeId }` from the
  configured canonical native profile. It must not read history, resume a conversation, or
  start a model process. An opaque account partition belongs in `scope` when needed.
- `externalSessionOwnership({ candidates })` returns an authoritative identity inventory:
  `revision`, exact `claims`, `reservations`, explicit scope `coverage`, and optional
  `releases`. Each claimed owner ID must resolve in the declaring adapter.
- The host assigns the registered source prefix. An adapter cannot claim a public source
  belonging to another extension. Claims do not grant workspace visibility or authentication.

The exact digest is `sha256(JSON.stringify([family, storage, scope ?? null, nativeId]))`.
Directories, titles, models, timestamps and origin markers are never identity keys.

## Host dependencies and persistence

```ts
const service = new PierService(bindings, visibilityPolicy, { ownership: ownershipStore });
await service.initializeOwnership();
```

A claimant requires an explicitly constructed durable store with atomic `loadSnapshot()` and
`commit()` support. No implicit in-memory store or fallback source is created. The daemon uses
its EventStore SQLite database for the ledger. Non-SQLite daemon storage with a claimant fails
at startup rather than introducing a second database owner.

A snapshot includes claims, auxiliary identity facts and a generation. A commit compares the
expected generation under the SQLite writer lock, then atomically writes the entire batch and
increments the generation. EventStore verifies that generation in the same SQLite transaction
that publishes native summaries and events; cached directory reads reload the ledger before
filtering. The caller owns closing its explicitly injected store. Competing owners and stale snapshots fail explicitly; they are not
retried or overwritten. The ledger stores identity/evidence only, never conversation text or
credentials. Reservations, conflicts, scope coverage and verified published IDs survive restart.

## Resolution

| Fact                                      | Public behavior                                                                                                                                |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| No claim, complete scope inventory        | Native source remains owner.                                                                                                                   |
| Incomplete shared-scope inventory         | History remains readable; writes fail with `ownership_unavailable`.                                                                            |
| Exactly one claim                         | Only the declaring owner's public session appears. Native aliases reject direct reads, writes and controls with `409 session_owned_elsewhere`. |
| Multiple distinct owners                  | Histories remain readable with write capabilities removed; writes fail with `ownership_conflict` and source issues identify the conflict.      |
| Claimant offline, disabled or uninstalled | Persisted ownership remains. Native aliases cannot become a write bypass.                                                                      |
| Explicit owner release                    | Only that recorded owner's claim is released. Absence from a list is not a release.                                                            |

An alias error never forwards a message, changes the requested public ID, or resends an operation.
Clients must explicitly open the canonical owner. The host checks workspace visibility before
reporting an alias error and does not expose storage or account identities in its public catalog.

## Publication and the first native ref

The publication order is:

1. Enumerate native identity candidates without publishing.
2. Request fresh claimant inventory using those candidates.
3. Validate and durably commit claims and pending identity reservations.
4. Filter native aliases, catalog summaries, transitions and live output.
5. Publish the canonical catalog.

Cold startup completes this inventory before observers or catalog consumers are exposed. Direct
ID operations also request fresh inventory; they do not depend on an earlier list or open.
Writes are checked both when prepared and immediately before native delivery. Cached catalog
rows and queued transitions cannot override the registry's decision.

A `scope + cwd` reservation delays a newly discovered, unpublished native candidate while its
exact native ref is pending. It does not assign ownership by directory and does not hide an
already verified healthy native session. Reservations have no automatic expiration. Incomplete
inventories retain prior pending reservations; authoritative complete inventory or matching ref
capture provides the release boundary. If a claimant cannot establish any scope facts on cold
startup, publication fails explicitly instead of guessing a scope or treating absence as proof.

## Verification

```sh
pnpm build
pnpm build:core
pnpm format:check
pnpm test
```

The repository test runner resolves selectors before launching a single Node runner with
`--test-concurrency=1`. Native write integration uses isolated profiles and a local endpoint.
The built core package in `dist/core` can be linked by an independent runtime worktree for
contract, type, build and ownership-integration checks without touching another checkout.
