import type { Adapter } from './adapter.ts';
import { PierError } from './error.ts';
import { refKey, scopeKey, type ExternalSessionOwnershipSnapshot } from './session-ownership.ts';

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
