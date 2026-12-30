import type { FastifyBaseLogger } from 'fastify';
import type { NativeLiveText } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';

const LIVE_TEXT_SCOPE_COOLDOWN_MS = 60_000;
const MAX_LIVE_TEXT_SCOPE_COOLDOWNS = 512;
const MAX_LIVE_TEXT_INVALIDATION_SEQS = 2_048;

export type ObservedScopeResult =
  | { ok: true; source: Awaited<ReturnType<PierService['resolveObservedScope']>> }
  | { ok: false };

interface CooldownEntry {
  code: string;
  until: number;
  ownershipGeneration: number | undefined;
  invalidationSeq: number;
}

interface InFlightEntry {
  startedGen: number | undefined;
  startedSeq: number;
  promise: Promise<ObservedScopeResult>;
}

/**
 * Coalesces concurrent `resolveObservedScope` lookups per session and throttles
 * transient `ownership_changed` / `session_not_found` live-text misses without
 * allowing stale async failures to poison a newer ownership generation or hint.
 */
export class LiveTextScopeGate {
  private readonly cooldowns = new Map<string, CooldownEntry>();
  private readonly invalidationSeqs = new Map<string, number>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly service: PierService;
  private readonly log: FastifyBaseLogger;
  private readonly isClosed: () => boolean;
  private readonly failureCode: (error: unknown) => string;

  constructor(deps: {
    service: PierService;
    log: FastifyBaseLogger;
    isClosed: () => boolean;
    failureCode: (error: unknown) => string;
  }) {
    this.service = deps.service;
    this.log = deps.log;
    this.isClosed = deps.isClosed;
    this.failureCode = deps.failureCode;
  }

  invalidate(sessionId: string): void {
    const nextSeq = (this.invalidationSeqs.get(sessionId) ?? 0) + 1;
    if (
      !this.invalidationSeqs.has(sessionId) &&
      this.invalidationSeqs.size >= MAX_LIVE_TEXT_INVALIDATION_SEQS
    ) {
      const oldest = this.invalidationSeqs.keys().next().value;
      if (oldest !== undefined) this.invalidationSeqs.delete(oldest);
    }
    this.invalidationSeqs.set(sessionId, nextSeq);
    this.cooldowns.delete(sessionId);
    this.inFlight.delete(sessionId);
  }

  async resolve(id: string, sample: NativeLiveText): Promise<ObservedScopeResult> {
    const now = Date.now();
    const startedGen = this.service.ownershipGeneration;
    const startedSeq = this.invalidationSeqs.get(id) ?? 0;
    const cooled = this.cooldowns.get(id);
    if (cooled) {
      if (
        now < cooled.until &&
        cooled.ownershipGeneration === startedGen &&
        cooled.invalidationSeq === startedSeq
      ) {
        return { ok: false };
      }
      this.cooldowns.delete(id);
    }
    const existing = this.inFlight.get(id);
    if (existing && existing.startedGen === startedGen && existing.startedSeq === startedSeq) {
      return existing.promise;
    }
    const entry: InFlightEntry = {
      startedGen,
      startedSeq,
      promise: Promise.resolve({ ok: false }),
    };
    entry.promise = (async (): Promise<ObservedScopeResult> => {
      try {
        const source = await this.service.resolveObservedScope(id);
        return { ok: true, source };
      } catch (error) {
        if (this.isClosed()) return { ok: false };
        const code = this.failureCode(error);
        if (code === 'ownership_changed' || code === 'session_not_found') {
          const stillCurrent =
            this.service.ownershipGeneration === startedGen &&
            (this.invalidationSeqs.get(id) ?? 0) === startedSeq;
          if (stillCurrent) {
            if (this.cooldowns.size >= MAX_LIVE_TEXT_SCOPE_COOLDOWNS) {
              const oldest = this.cooldowns.keys().next().value;
              if (oldest !== undefined) this.cooldowns.delete(oldest);
            }
            this.cooldowns.set(id, {
              code,
              until: Date.now() + LIVE_TEXT_SCOPE_COOLDOWN_MS,
              ownershipGeneration: startedGen,
              invalidationSeq: startedSeq,
            });
            this.log.debug(
              { session: id, turn: sample.turnId, item: sample.itemId, code },
              'pier.events.live_text_unavailable',
            );
          }
          return { ok: false };
        }
        this.log.warn(
          { session: id, turn: sample.turnId, item: sample.itemId, code },
          'pier.events.live_text_failed',
        );
        return { ok: false };
      } finally {
        if (this.inFlight.get(id) === entry) {
          this.inFlight.delete(id);
        }
      }
    })();
    this.inFlight.set(id, entry);
    return entry.promise;
  }

  clear(): void {
    this.cooldowns.clear();
    this.inFlight.clear();
    this.invalidationSeqs.clear();
  }
}
