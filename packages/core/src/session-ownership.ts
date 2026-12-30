import { createHash } from 'node:crypto';
import { PierError } from './error.ts';

/** An exact identity in one native protocol's canonical storage partition. */
export interface NativeSessionRef {
  readonly family: string;
  readonly storage: string;
  readonly nativeId: string;
  readonly scope?: string;
}
export type NativeSessionScope = Omit<NativeSessionRef, 'nativeId'>;
export interface NativeOwnershipCandidate {
  readonly ref: NativeSessionRef;
  readonly cwd: string;
  /** Previously published after a complete ownership inventory, not just found on disk. */
  readonly known: boolean;
}
export interface ExternalSessionClaim {
  readonly ref: NativeSessionRef;
  readonly ownerNativeId: string;
  readonly evidenceVersion: string;
}
export interface ExternalSessionReservation {
  readonly scope: NativeSessionScope;
  readonly cwd: string;
  readonly ownerNativeId: string;
  readonly evidenceVersion: string;
  readonly reason: 'identity-pending';
}
export interface ExternalSessionRelease {
  readonly ref: NativeSessionRef;
  readonly ownerNativeId: string;
  readonly evidenceVersion: string;
}
export interface ExternalSessionOwnershipSnapshot {
  readonly revision: string;
  readonly claims: readonly ExternalSessionClaim[];
  readonly reservations: readonly ExternalSessionReservation[];
  readonly coverage: readonly {
    readonly scope: NativeSessionScope;
    readonly state: 'complete' | 'incomplete';
    readonly reasonCode?: string;
  }[];
  readonly releases?: readonly ExternalSessionRelease[];
}
export interface SessionOwnerTarget {
  /** The registered host supplies this prefix; a claimant cannot select another source. */
  readonly source: string;
  readonly nativeId: string;
}
export type SessionOwnerResolution =
  | { state: 'local'; owner: SessionOwnerTarget }
  | { state: 'external'; owner: SessionOwnerTarget; ref: NativeSessionRef }
  | { state: 'pending'; reasonCode: string }
  | { state: 'conflict'; owners: readonly SessionOwnerTarget[] };
export interface StoredSessionClaim {
  readonly key: string;
  readonly ref: NativeSessionRef;
  readonly owner: SessionOwnerTarget;
  readonly evidenceVersion: string;
}
export interface StoredSessionReservation extends ExternalSessionReservation {
  readonly source: string;
}
export interface StoredOwnershipCoverage {
  readonly source: string;
  readonly scope: NativeSessionScope;
  readonly state: 'complete' | 'incomplete';
  readonly reasonCode?: string;
}
export interface SessionOwnershipState {
  readonly reservations: readonly StoredSessionReservation[];
  readonly coverage: readonly StoredOwnershipCoverage[];
  /** Digests of native identities actually published behind the ownership barrier. */
  readonly known: readonly string[];
  /** Observed competing owners, separately persisted without replacing the canonical ledger. */
  readonly conflicts?: readonly StoredSessionClaim[];
}
export interface SessionOwnershipSnapshot {
  readonly claims: readonly StoredSessionClaim[];
  readonly state: SessionOwnershipState;
  readonly generation: number;
}
export interface SessionOwnershipCommit {
  readonly upserts: readonly StoredSessionClaim[];
  readonly releases: readonly { readonly key: string; readonly owner: SessionOwnerTarget }[];
  /** Provided state arrays are full replacements; omitted arrays must be preserved. */
  readonly reservations?: readonly StoredSessionReservation[];
  readonly coverage?: readonly StoredOwnershipCoverage[];
  readonly known?: readonly string[];
  readonly conflicts?: readonly StoredSessionClaim[];
  readonly expectedGeneration?: number;
}
export interface SessionOwnershipStore {
  load(): Promise<readonly StoredSessionClaim[]>;
  /** Required when using reservations, so they cannot disappear on process restart. */
  loadState?(): Promise<SessionOwnershipState>;
  /** Read claims, auxiliary facts and generation in one database snapshot. */
  loadSnapshot?(): Promise<SessionOwnershipSnapshot>;
  /** Lightweight generation probe so callers can skip full snapshot deserialization when unchanged. */
  loadGeneration?(): Promise<number>;
  /** One transaction; competing owners must reject the entire commit. */
  commit(input: SessionOwnershipCommit): Promise<void>;
  close(): Promise<void>;
}

function boundedText(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= limit && !value.includes('\0')
  );
}
export function validateNativeSessionScope(scope: NativeSessionScope): void {
  if (
    !scope ||
    !boundedText(scope.family, 64) ||
    !/^[a-z][a-z0-9-]*$/.test(scope.family) ||
    !boundedText(scope.storage, 4096) ||
    (scope.scope !== undefined && !boundedText(scope.scope, 512))
  )
    throw new PierError('invalid_ownership_identity', 'Invalid native storage identity.', 502);
}
export function validateNativeSessionRef(ref: NativeSessionRef): void {
  validateNativeSessionScope(ref);
  if (!boundedText(ref.nativeId, 512))
    throw new PierError('invalid_ownership_identity', 'Invalid native session identity.', 502);
}
export function refKey(ref: NativeSessionRef): string {
  validateNativeSessionRef(ref);
  return createHash('sha256')
    .update(JSON.stringify([ref.family, ref.storage, ref.scope ?? null, ref.nativeId]))
    .digest('hex');
}
export function scopeKey(scope: NativeSessionScope): string {
  validateNativeSessionScope(scope);
  return JSON.stringify([scope.family, scope.storage, scope.scope ?? null]);
}
export function sameOwner(a: SessionOwnerTarget, b: SessionOwnerTarget): boolean {
  return a.source === b.source && a.nativeId === b.nativeId;
}
export function ownerKey(owner: SessionOwnerTarget): string {
  return JSON.stringify([owner.source, owner.nativeId]);
}
