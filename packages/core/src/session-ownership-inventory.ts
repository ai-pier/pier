import type { Adapter } from './adapter.ts';
import { PierError } from './error.ts';
import {
  ownerKey,
  refKey,
  scopeKey,
  type ExternalSessionOwnershipSnapshot,
  type NativeSessionRef,
  type SessionOwnershipState,
  type SessionOwnershipStore,
  type StoredOwnershipCoverage,
  type StoredSessionClaim,
  type StoredSessionReservation,
} from './session-ownership.ts';

export function evidence(value: string) {
  if (typeof value !== 'string' || !value || value.length > 512 || value.includes('\0'))
    throw new PierError('invalid_ownership_evidence', 'Invalid ownership evidence.', 502);
}
export function nativeId(value: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value))
    throw new PierError('invalid_ownership_identity', 'Invalid owner session identity.', 502);
}

export async function validateOwnershipInventory(
  adapter: Adapter,
  snapshot: ExternalSessionOwnershipSnapshot,
  durableState: boolean,
) {
  if (
    !snapshot ||
    !Array.isArray(snapshot.claims) ||
    !Array.isArray(snapshot.reservations) ||
    !Array.isArray(snapshot.coverage) ||
    (snapshot.releases !== undefined && !Array.isArray(snapshot.releases))
  )
    throw new PierError('invalid_ownership_inventory', 'Invalid ownership inventory.', 502);
  evidence(snapshot.revision);
  if (snapshot.reservations.length && !durableState)
    throw new PierError(
      'ownership_store_incomplete',
      'Reservations require durable state storage.',
      503,
    );
  const owners = new Set<string>();
  for (const claim of snapshot.claims) {
    refKey(claim.ref);
    nativeId(claim.ownerNativeId);
    evidence(claim.evidenceVersion);
    owners.add(claim.ownerNativeId);
  }
  for (const reservation of snapshot.reservations) {
    scopeKey(reservation.scope);
    nativeId(reservation.ownerNativeId);
    evidence(reservation.evidenceVersion);
    if (
      typeof reservation.cwd !== 'string' ||
      !reservation.cwd ||
      reservation.reason !== 'identity-pending'
    )
      throw new PierError('invalid_ownership_inventory', 'Invalid ownership reservation.', 502);
    owners.add(reservation.ownerNativeId);
  }
  for (const entry of snapshot.coverage) {
    scopeKey(entry.scope);
    if (entry.state !== 'complete' && entry.state !== 'incomplete')
      throw new PierError('invalid_ownership_inventory', 'Invalid ownership coverage.', 502);
  }
  const declaredScopes = new Set(snapshot.coverage.map((entry) => scopeKey(entry.scope)));
  for (const scope of [
    ...snapshot.claims.map((claim) => claim.ref),
    ...snapshot.reservations.map((reservation) => reservation.scope),
  ]) {
    if (!declaredScopes.has(scopeKey(scope)))
      throw new PierError(
        'invalid_ownership_inventory',
        'Ownership inventory is missing explicit storage scope coverage.',
        502,
      );
  }
  for (const release of snapshot.releases ?? []) {
    const key = refKey(release.ref);
    nativeId(release.ownerNativeId);
    evidence(release.evidenceVersion);
    if (
      snapshot.claims.some(
        (claim) => refKey(claim.ref) === key && claim.ownerNativeId === release.ownerNativeId,
      )
    )
      throw new PierError('invalid_ownership_inventory', 'A claim cannot also be released.', 502);
  }
  for (const owner of owners) {
    const identity = adapter.locate ? await adapter.locate(owner) : await adapter.lookup(owner);
    if (identity.nativeId !== owner)
      throw new PierError('source_identity_mismatch', 'Claimant session identity mismatch.', 502);
  }
}

export function uniqueClaims(claims: readonly StoredSessionClaim[]) {
  return [...new Map(claims.map((claim) => [ownerKey(claim.owner), claim])).values()];
}

export function nativeScope(scope: Omit<NativeSessionRef, 'nativeId'>) {
  return {
    family: scope.family,
    storage: scope.storage,
    ...(scope.scope !== undefined && { scope: scope.scope }),
  };
}

export function ownershipRefreshKey(
  claims: ReadonlyMap<string, readonly StoredSessionClaim[]>,
  reservations: readonly StoredSessionReservation[],
  coverage: readonly StoredOwnershipCoverage[],
  conflicts: readonly StoredSessionClaim[],
): string {
  const sortedClaims = [...claims.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([sortedClaims, reservations, coverage, conflicts]);
}

export function validateStoredOwnershipState(
  state: SessionOwnershipState,
  claims: Map<string, StoredSessionClaim[]>,
): void {
  for (const claim of state.conflicts ?? []) {
    if (claim.key !== refKey(claim.ref))
      throw new PierError('ownership_store_corrupt', 'Ownership conflict identity mismatch.', 503);
    nativeId(claim.owner.nativeId);
    evidence(claim.owner.source);
    evidence(claim.evidenceVersion);
    claims.set(claim.key, uniqueClaims([...(claims.get(claim.key) ?? []), claim]));
  }
  for (const item of state.reservations) {
    scopeKey(item.scope);
    nativeId(item.ownerNativeId);
    evidence(item.source);
    evidence(item.evidenceVersion);
    if (!item.cwd || item.reason !== 'identity-pending')
      throw new PierError('ownership_store_corrupt', 'Invalid ownership reservation.', 503);
  }
  for (const item of state.coverage) {
    scopeKey(item.scope);
    evidence(item.source);
    if (item.state !== 'complete' && item.state !== 'incomplete')
      throw new PierError('ownership_store_corrupt', 'Invalid ownership coverage.', 503);
  }
  if (state.known.some((key) => !/^[a-f0-9]{64}$/.test(key)))
    throw new PierError('ownership_store_corrupt', 'Invalid published identity.', 503);
}

/**
 * Verify that no concurrent writer advanced the durable ownership generation
 * while an asynchronous inventory was in flight before accepting a no-op refresh.
 */
export async function assertOwnershipGenerationUnchanged(
  store: SessionOwnershipStore | undefined,
  expectedGeneration: number | undefined,
): Promise<void> {
  if (!store || expectedGeneration === undefined) return;
  const currentGeneration = store.loadGeneration
    ? await store.loadGeneration()
    : (await store.loadSnapshot?.())?.generation;
  if (currentGeneration !== undefined && currentGeneration !== expectedGeneration) {
    throw new PierError(
      'ownership_changed',
      'Session ownership changed during inventory. Refresh explicitly before publishing.',
      409,
    );
  }
}
