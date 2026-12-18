import type {
  Adapter,
  NativeDetail,
  NativeOwnershipCandidate,
  NativeSession,
  SessionOwnershipStore,
  SessionOwnerTarget,
} from './index.ts';
import { SessionOwnershipRegistry } from './session-ownership-registry.ts';
import { PierError } from './error.ts';
import { validateNativeSessionRef } from './session-ownership.ts';

/** Host orchestration only. Protocol identity interpretation belongs to each adapter. */
export class ServiceOwnership {
  readonly registry: SessionOwnershipRegistry;
  private readonly enabled: boolean;
  private readonly bindings: ReadonlyMap<string, Adapter>;
  constructor(bindings: ReadonlyMap<string, Adapter>, store?: SessionOwnershipStore) {
    this.bindings = bindings;
    this.registry = new SessionOwnershipRegistry(
      [...bindings].map(([source, adapter]) => ({ source, adapter })),
      store,
    );
    this.enabled = !!store;
  }

  get generation() {
    return this.registry.ledgerGeneration;
  }

  refreshLedger() {
    return this.registry.refreshLedger();
  }

  private target(id: string): SessionOwnerTarget {
    const split = id.lastIndexOf('.');
    return { source: id.slice(0, split), nativeId: id.slice(split + 1) };
  }

  async candidate(
    target: SessionOwnerTarget,
    adapter: Adapter,
    session: Pick<NativeSession, 'cwd'>,
  ): Promise<NativeOwnershipCandidate | undefined> {
    if (!adapter.nativeSessionRef) return;
    const ref = await adapter.nativeSessionRef(target.nativeId);
    validateNativeSessionRef(ref);
    if (ref.nativeId !== target.nativeId)
      throw new PierError(
        'source_identity_mismatch',
        'Native reference does not identify the requested session.',
        502,
      );
    const candidate = { ref, cwd: session.cwd, known: this.registry.known(ref) };
    this.registry.remember(target, candidate);
    return candidate;
  }

  async inventory(records: readonly { source: string; sessions: NativeSession[] }[]) {
    await this.registry.initialize();
    const candidates: NativeOwnershipCandidate[] = [];
    for (const { source, sessions } of records) {
      const adapter = this.bindings.get(source)!;
      for (const session of sessions) {
        const candidate = await this.candidate(
          { source, nativeId: session.nativeId },
          adapter,
          session,
        );
        if (candidate) candidates.push(candidate);
      }
    }
    const issues = await this.registry.refresh(candidates);
    if (this.registry.hasUnscopedFailure())
      throw new PierError(
        'ownership_unavailable',
        'Claimant inventory did not establish its storage coverage; publication is unavailable.',
        503,
      );
    return issues;
  }

  async published(ids: readonly string[]) {
    const candidates = ids.flatMap((id) => {
      const candidate = this.registry.candidate(this.target(id));
      return candidate ? [candidate] : [];
    });
    await this.registry.markPublished(candidates);
  }

  visible(id: string) {
    if (!this.enabled) return true;
    const target = this.target(id);
    const candidate = this.registry.candidate(target);
    // Cached directories cannot adopt an unverified native identity after a restart.
    if (!candidate && this.bindings.get(target.source)?.nativeSessionRef) return false;
    return this.registry.visible(target, candidate);
  }

  async authorize(
    id: string,
    adapter: Adapter,
    session: Pick<NativeSession, 'cwd'>,
    write: boolean,
  ) {
    await this.registry.initialize();
    const target = this.target(id);
    const candidate = await this.candidate(target, adapter, session);
    await this.registry.refresh(candidate ? [candidate] : []);
    this.registry.assert(target, candidate, write);
  }

  assertRecord(id: string, write = false) {
    const target = this.target(id);
    this.registry.assert(target, this.registry.candidate(target), write);
  }

  detail(id: string, detail: NativeDetail): NativeDetail {
    const target = this.target(id);
    const resolution = this.registry.resolve(target, this.registry.candidate(target));
    if (resolution.state !== 'conflict' && resolution.state !== 'pending') return detail;
    return {
      ...detail,
      access: {
        mode: 'read-only',
        reason: 'Session ownership cannot currently authorize writes.',
        reasonCode:
          resolution.state === 'conflict'
            ? 'ownership_conflict'
            : resolution.reasonCode === 'identity_pending'
              ? 'identity_pending'
              : 'ownership_unavailable',
      },
      steerableTurnId: undefined,
      queueableTurnId: undefined,
      interruptibleTurnId: undefined,
      canReview: false,
      canConfigureReply: false,
      canFork: false,
      pendingQuestions: [],
    };
  }
}
