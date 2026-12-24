import type { Adapter } from './adapter.ts';
import type { SourceIssue } from './index.ts';
import { PierError } from './error.ts';
import { evidence, nativeId, validateOwnershipInventory } from './session-ownership-inventory.ts';
import {
  ownerKey,
  refKey,
  sameOwner,
  scopeKey,
  validateNativeSessionRef,
  type NativeOwnershipCandidate,
  type NativeSessionRef,
  type SessionOwnerResolution,
  type SessionOwnerTarget,
  type SessionOwnershipStore,
  type StoredOwnershipCoverage,
  type StoredSessionClaim,
  type StoredSessionReservation,
} from './session-ownership.ts';

export interface OwnershipBinding {
  readonly source: string;
  readonly adapter: Adapter;
}
function uniqueClaims(claims: readonly StoredSessionClaim[]) {
  return [...new Map(claims.map((claim) => [ownerKey(claim.owner), claim])).values()];
}
function nativeScope(scope: Omit<NativeSessionRef, 'nativeId'>) {
  return {
    family: scope.family,
    storage: scope.storage,
    ...(scope.scope !== undefined && { scope: scope.scope }),
  };
}

/**
 * The ledger is the durable ownership fact; inventories only add explicit claims/releases.
 * Inventory and publication are serialized. A failed inventory never means "no owner".
 */
export class SessionOwnershipRegistry {
  private claims = new Map<string, StoredSessionClaim[]>();
  private reservations: StoredSessionReservation[] = [];
  private coverage: StoredOwnershipCoverage[] = [];
  private published = new Set<string>();
  private readonly candidates = new Map<string, NativeOwnershipCandidate>();
  private readonly failedSources = new Set<string>();
  private loaded?: Promise<void>;
  private queue: Promise<void> = Promise.resolve();
  private bindings: readonly OwnershipBinding[];
  private readonly store?: SessionOwnershipStore;
  private generation?: number;

  constructor(bindings: readonly OwnershipBinding[], store?: SessionOwnershipStore) {
    this.bindings = [...bindings];
    this.store = store;
    if (bindings.some(({ adapter }) => adapter.externalSessionOwnership) && !store)
      throw new Error('Claimant adapters require an explicit durable SessionOwnershipStore.');
    if (bindings.some(({ adapter }) => adapter.externalSessionOwnership) && !store?.loadSnapshot)
      throw new Error('Claimant adapters require an atomic ownership snapshot store.');
  }

  /** Synchronize claimant bindings when hosted runtimes are added, updated, or removed. */
  syncBindings(bindings: readonly OwnershipBinding[]): void {
    if (bindings.some(({ adapter }) => adapter.externalSessionOwnership) && !this.store)
      throw new Error('Claimant adapters require an explicit durable SessionOwnershipStore.');
    if (
      bindings.some(({ adapter }) => adapter.externalSessionOwnership) &&
      !this.store?.loadSnapshot
    )
      throw new Error('Claimant adapters require an atomic ownership snapshot store.');
    this.bindings = [...bindings];
    const activeSources = new Set(bindings.map((b) => b.source));
    for (const source of [...this.failedSources]) {
      if (!activeSources.has(source)) this.failedSources.delete(source);
    }
    for (const key of [...this.candidates.keys()]) {
      const source = key.slice(0, key.indexOf('\0'));
      if (!activeSources.has(source)) this.candidates.delete(key);
    }
    this.coverage = this.coverage.map((entry) =>
      this.bindings.some(
        (binding) => binding.source === entry.source && binding.adapter.externalSessionOwnership,
      )
        ? entry
        : { ...entry, state: 'incomplete' as const, reasonCode: 'ownership_unavailable' },
    );
  }

  initialize(): Promise<void> {
    return (this.loaded ??= this.reload());
  }

  get ledgerGeneration(): number | undefined {
    return this.generation;
  }

  /** Refresh a cached publication against durable facts without inventing a new inventory. */
  refreshLedger(): Promise<void> {
    return this.serialized(async () => {
      await this.initialize();
      await this.reload();
    });
  }

  private async reload() {
    if (!this.store) return;
    const snapshot = await this.store.loadSnapshot?.();
    const ledger = snapshot ? snapshot.claims : await this.store.load();
    const state = snapshot ? snapshot.state : await this.store.loadState?.();
    if (snapshot && (!Number.isSafeInteger(snapshot.generation) || snapshot.generation < 0))
      throw new PierError('ownership_store_corrupt', 'Invalid ownership generation.', 503);
    const claims = new Map<string, StoredSessionClaim[]>();
    for (const claim of ledger) {
      if (claim.key !== refKey(claim.ref))
        throw new PierError('ownership_store_corrupt', 'Ownership ledger identity mismatch.', 503);
      nativeId(claim.owner.nativeId);
      evidence(claim.owner.source);
      evidence(claim.evidenceVersion);
      claims.set(claim.key, [...(claims.get(claim.key) ?? []), claim]);
    }
    if (state) {
      for (const claim of state.conflicts ?? []) {
        if (claim.key !== refKey(claim.ref))
          throw new PierError(
            'ownership_store_corrupt',
            'Ownership conflict identity mismatch.',
            503,
          );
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
      this.reservations = state.reservations.map((entry) => ({
        ...entry,
        scope: nativeScope(entry.scope),
      }));
      this.coverage = state.coverage.map((entry) => ({
        ...entry,
        scope: nativeScope(entry.scope),
        ...(!this.bindings.some(
          (binding) => binding.source === entry.source && binding.adapter.externalSessionOwnership,
        ) && { state: 'incomplete' as const, reasonCode: 'ownership_unavailable' }),
      }));
      this.published = new Set(state.known);
    }
    this.claims = claims;
    this.generation = snapshot?.generation;
  }

  private serialized<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run);
    // Keep the queue usable; the caller still receives the original rejection.
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  refresh(candidates: readonly NativeOwnershipCandidate[]): Promise<SourceIssue[]> {
    return this.serialized(async () => {
      await this.initialize();
      await this.reload(); // A different daemon may have committed since our previous request.
      for (const candidate of candidates) {
        validateNativeSessionRef(candidate.ref);
        if (typeof candidate.cwd !== 'string' || !candidate.cwd)
          throw new PierError('invalid_ownership_identity', 'Invalid candidate scope.', 502);
      }
      const issues: SourceIssue[] = [];
      const proposed: StoredSessionClaim[] = [];
      const releases: { key: string; owner: SessionOwnerTarget }[] = [];
      const claims = new Map([...this.claims].map(([key, group]) => [key, [...group]]));
      let reservations = [...this.reservations];
      let coverage = [...this.coverage];
      for (const binding of this.bindings) {
        if (!binding.adapter.externalSessionOwnership) continue;
        try {
          const snapshot = await binding.adapter.externalSessionOwnership({ candidates });
          await validateOwnershipInventory(
            binding.adapter,
            snapshot,
            !!(this.store?.loadSnapshot || this.store?.loadState),
          );
          this.failedSources.delete(binding.source);
          reservations = reservations.filter(
            (entry) =>
              entry.source !== binding.source ||
              (!snapshot.reservations.some(
                (next) =>
                  scopeKey(next.scope) === scopeKey(entry.scope) &&
                  next.cwd === entry.cwd &&
                  next.ownerNativeId === entry.ownerNativeId,
              ) &&
                !snapshot.coverage.some(
                  (scope) =>
                    scopeKey(scope.scope) === scopeKey(entry.scope) && scope.state === 'complete',
                ) &&
                !snapshot.claims.some(
                  (claim) =>
                    claim.ownerNativeId === entry.ownerNativeId &&
                    scopeKey(claim.ref) === scopeKey(entry.scope),
                )),
          );
          reservations.push(
            ...snapshot.reservations.map((entry) => ({
              ...entry,
              scope: nativeScope(entry.scope),
              source: binding.source,
            })),
          );
          coverage = coverage.flatMap((entry) =>
            entry.source !== binding.source
              ? [entry]
              : snapshot.coverage.some((scope) => scopeKey(scope.scope) === scopeKey(entry.scope))
                ? []
                : [{ ...entry, state: 'incomplete' as const, reasonCode: 'ownership_unavailable' }],
          );
          coverage.push(
            ...snapshot.coverage.map((entry) => ({
              ...entry,
              scope: nativeScope(entry.scope),
              source: binding.source,
            })),
          );
          for (const claim of snapshot.claims)
            proposed.push({
              key: refKey(claim.ref),
              ref: claim.ref,
              owner: { source: binding.source, nativeId: claim.ownerNativeId },
              evidenceVersion: claim.evidenceVersion,
            });
          for (const release of snapshot.releases ?? [])
            releases.push({
              key: refKey(release.ref),
              owner: { source: binding.source, nativeId: release.ownerNativeId },
            });
        } catch (error) {
          this.failedSources.add(binding.source);
          const prior = coverage.filter((entry) => entry.source === binding.source);
          const scopes = prior.length
            ? prior.map((entry) => entry.scope)
            : [...this.claims.values()]
                .flat()
                .filter((entry) => entry.owner.source === binding.source)
                .map((entry) => entry.ref);
          for (const scope of scopes) {
            coverage = coverage.filter(
              (entry) =>
                entry.source !== binding.source || scopeKey(entry.scope) !== scopeKey(scope),
            );
            coverage.push({
              source: binding.source,
              scope: nativeScope(scope),
              state: 'incomplete',
              reasonCode: 'ownership_unavailable',
            });
          }
          issues.push({
            agent: binding.adapter.agent,
            code: error instanceof PierError ? error.code : 'ownership_unavailable',
            message:
              error instanceof PierError ? error.message : 'Ownership inventory is unavailable.',
          });
        }
      }
      for (const release of releases) {
        const remaining = (claims.get(release.key) ?? []).filter(
          (claim) => !sameOwner(claim.owner, release.owner),
        );
        if (remaining.length) claims.set(release.key, remaining);
        else claims.delete(release.key);
      }
      const upserts: StoredSessionClaim[] = [];
      for (const claim of proposed) {
        const group = uniqueClaims([...(claims.get(claim.key) ?? []), claim]);
        claims.set(claim.key, group);
      }
      for (const group of claims.values()) {
        if (group.length === 1) {
          upserts.push(group[0]);
          continue;
        }
        for (const claim of group) {
          const binding = this.bindings.find((entry) => entry.source === claim.owner.source);
          if (
            binding &&
            !issues.some(
              (issue) =>
                issue.agent === binding.adapter.agent && issue.code === 'ownership_conflict',
            )
          )
            issues.push({
              agent: binding.adapter.agent,
              code: 'ownership_conflict',
              message: 'Multiple sources claim the same native session.',
            });
        }
      }
      const conflicts = [...claims.values()].filter((group) => group.length > 1).flat();
      if (conflicts.length && !this.store?.loadSnapshot && !this.store?.loadState)
        throw new PierError(
          'ownership_store_incomplete',
          'Conflicts require durable state storage.',
          503,
        );
      await this.store?.commit({
        upserts,
        releases,
        reservations,
        coverage,
        conflicts,
        expectedGeneration: this.generation,
      });
      this.claims = claims;
      this.reservations = reservations;
      this.coverage = coverage;
      if (this.generation !== undefined) this.generation += 1;
      return issues;
    });
  }

  remember(target: SessionOwnerTarget, candidate: NativeOwnershipCandidate): void {
    validateNativeSessionRef(candidate.ref);
    this.candidates.set(ownerKey(target), candidate);
  }
  candidate(target: SessionOwnerTarget): NativeOwnershipCandidate | undefined {
    return this.candidates.get(ownerKey(target));
  }
  known(ref: NativeSessionRef): boolean {
    return this.published.has(refKey(ref));
  }
  hasUnscopedFailure(): boolean {
    return [...this.failedSources].some(
      (source) => !this.coverage.some((entry) => entry.source === source),
    );
  }
  markPublished(candidates: readonly NativeOwnershipCandidate[]): Promise<void> {
    return this.serialized(async () => {
      await this.initialize();
      await this.reload();
      const known = new Set(this.published);
      for (const candidate of candidates) {
        const key = refKey(candidate.ref);
        if (this.claims.has(key)) continue;
        if (
          this.coverage.some(
            (entry) =>
              scopeKey(entry.scope) === scopeKey(candidate.ref) && entry.state === 'incomplete',
          )
        )
          continue;
        if (
          !known.has(key) &&
          this.reservations.some(
            (entry) =>
              scopeKey(entry.scope) === scopeKey(candidate.ref) && entry.cwd === candidate.cwd,
          )
        )
          continue;
        if (this.hasUnscopedFailure()) continue;
        known.add(key);
      }
      await this.store?.commit({
        upserts: [],
        releases: [],
        known: [...known],
        expectedGeneration: this.generation,
      });
      this.published = known;
      if (this.generation !== undefined) this.generation += 1;
    });
  }

  resolve(target: SessionOwnerTarget, candidate = this.candidate(target)): SessionOwnerResolution {
    // A claimant may not implement nativeSessionRef. Reverse claims still protect its writes.
    for (const group of this.claims.values())
      if (group.length > 1 && group.some((claim) => sameOwner(claim.owner, target)))
        return { state: 'conflict', owners: group.map((claim) => claim.owner) };
    if (!candidate) return { state: 'local', owner: target };
    const group = this.claims.get(refKey(candidate.ref)) ?? [];
    if (group.length > 1) return { state: 'conflict', owners: group.map((claim) => claim.owner) };
    if (group.length === 1) {
      const claim = group[0];
      return sameOwner(claim.owner, target)
        ? { state: 'local', owner: target }
        : { state: 'external', owner: claim.owner, ref: claim.ref };
    }
    if (
      !candidate.known &&
      !this.known(candidate.ref) &&
      this.reservations.some(
        (entry) => scopeKey(entry.scope) === scopeKey(candidate.ref) && entry.cwd === candidate.cwd,
      )
    )
      return { state: 'pending', reasonCode: 'identity_pending' };
    const participating = this.coverage.filter(
      (entry) => scopeKey(entry.scope) === scopeKey(candidate.ref),
    );
    if (this.hasUnscopedFailure() || participating.some((entry) => entry.state === 'incomplete'))
      return { state: 'pending', reasonCode: 'ownership_unavailable' };
    return { state: 'local', owner: target };
  }

  assert(target: SessionOwnerTarget, candidate = this.candidate(target), write = false): void {
    const resolution = this.resolve(target, candidate);
    if (resolution.state === 'external')
      throw new PierError(
        'session_owned_elsewhere',
        'This session is owned by another source.',
        409,
      );
    if (write && resolution.state === 'conflict')
      throw new PierError('ownership_conflict', 'Conflicting session owners prohibit writes.', 409);
    if (write && resolution.state === 'pending')
      throw new PierError(
        resolution.reasonCode,
        'Session ownership cannot yet authorize writes.',
        409,
      );
  }

  visible(target: SessionOwnerTarget, candidate = this.candidate(target)): boolean {
    const resolution = this.resolve(target, candidate);
    return (
      resolution.state !== 'external' &&
      !(resolution.state === 'pending' && resolution.reasonCode === 'identity_pending')
    );
  }
}
