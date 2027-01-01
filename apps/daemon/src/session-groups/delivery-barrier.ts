import { PierError, type SessionGroup } from '@ai-pier/core';
import type { SessionGroupStorage } from '../storage/session-groups-types.ts';
import type { ResolvedLogicalTarget } from './logical-target.ts';

export interface DeliveryAdmissionInput {
  readonly rawTarget: string;
  readonly candidateSessionId: string;
  readonly knownGroupId?: string;
  readonly isLogicalTarget: boolean;
  readonly skipGroupActiveCheck?: boolean;
}

export type DeliveryAdmissionHandle =
  | {
      readonly status: 'admitted';
      readonly sessionId: string;
      readonly groupId?: string;
      readonly revision?: number;
      release(): void;
    }
  | {
      readonly status: 'reroute';
      readonly nextSessionId: string;
      readonly resolved: ResolvedLogicalTarget;
    };

interface RefCountedGate {
  tail: Promise<void>;
  activeCount: number;
}

export function groupGateKey(groupId: string): string {
  return `group:${groupId.trim()}`;
}

export function sessionGateKey(sessionId: string): string {
  return `session:${sessionId.trim()}`;
}

/**
 * Bounded multi-key total-order serializing barrier shared between ALL group mutations
 * (`createOrJoin` including first-time group creation and standalone member join,
 * `switchActive`, `detachMember`) and final message delivery admission (including
 * standalone sessions outside any group).
 *
 * Acquiring lock keys (`group:<groupId>`, `session:<sessionId>`) in strict lexicographical
 * order eliminates deadlocks by construction and closes TOCTOU races between group membership
 * transitions and native runtime submission while reclaiming map entries once waiters drain.
 */
export class SessionGroupDeliveryBarrier {
  private readonly gates = new Map<string, RefCountedGate>();

  private async acquireGate(gateKey: string): Promise<() => void> {
    let entry = this.gates.get(gateKey);
    if (!entry) {
      entry = { tail: Promise.resolve(), activeCount: 0 };
      this.gates.set(gateKey, entry);
    }
    entry.activeCount += 1;
    const prev = entry.tail;
    let releaseTail!: () => void;
    entry.tail = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    await prev;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseTail();
      const current = this.gates.get(gateKey);
      if (current === entry) {
        current.activeCount -= 1;
        if (current.activeCount <= 0) {
          this.gates.delete(gateKey);
        }
      }
    };
  }

  async acquireSortedGates(rawKeys: readonly string[]): Promise<() => void> {
    const keys = [...new Set(rawKeys.map((k) => k.trim()).filter(Boolean))].sort();
    const releases: Array<() => void> = [];
    try {
      for (const key of keys) {
        releases.push(await this.acquireGate(key));
      }
    } catch (error) {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]!();
      }
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]!();
      }
    };
  }

  async withSortedGates<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireSortedGates(keys);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async withGroupGate<T>(groupId: string, fn: () => Promise<T>): Promise<T> {
    return this.withSortedGates([groupGateKey(groupId)], fn);
  }

  async acquireDeliveryAdmission(
    input: DeliveryAdmissionInput,
    deps: {
      readonly storage: SessionGroupStorage;
      readonly resolveTarget: (rawTarget: string) => Promise<ResolvedLogicalTarget>;
    },
  ): Promise<DeliveryAdmissionHandle> {
    const maxLockRounds = 6;
    const candidateSessionId = input.candidateSessionId.trim();
    let knownGroupId = input.knownGroupId?.trim() || undefined;

    for (let round = 0; round < maxLockRounds; round++) {
      const initialGroup =
        (knownGroupId ? await deps.storage.getByGroupId(knownGroupId) : undefined) ??
        (await deps.storage.getBySessionId(candidateSessionId));
      const targetGroupId = initialGroup?.groupId ?? knownGroupId;
      const keysToLock = targetGroupId
        ? [groupGateKey(targetGroupId), sessionGateKey(candidateSessionId)]
        : [sessionGateKey(candidateSessionId)];

      const release = await this.acquireSortedGates(keysToLock);
      try {
        const groupBySession = await deps.storage.getBySessionId(candidateSessionId);
        // If session joined a group (or changed groups) while waiting for the lock and we
        // do not yet hold that group's gate, release and re-acquire in full sorted order.
        if (groupBySession && groupBySession.groupId !== targetGroupId) {
          release();
          knownGroupId = groupBySession.groupId;
          continue;
        }
        const currentGroup: SessionGroup | undefined =
          groupBySession ??
          (targetGroupId ? await deps.storage.getByGroupId(targetGroupId) : undefined);

        if (input.isLogicalTarget) {
          const reResolved = await deps.resolveTarget(input.rawTarget);
          if (reResolved.resolvedSessionId !== candidateSessionId) {
            release();
            return {
              status: 'reroute',
              nextSessionId: reResolved.resolvedSessionId,
              resolved: reResolved,
            };
          }
          if (reResolved.groupId && reResolved.groupId !== targetGroupId) {
            release();
            knownGroupId = reResolved.groupId;
            continue;
          }
          if (
            currentGroup &&
            currentGroup.memberSessionIds.includes(candidateSessionId) &&
            currentGroup.activeSessionId !== candidateSessionId
          ) {
            release();
            return {
              status: 'reroute',
              nextSessionId: currentGroup.activeSessionId,
              resolved: {
                ...reResolved,
                resolvedSessionId: currentGroup.activeSessionId,
                groupId: currentGroup.groupId,
              },
            };
          }
          return {
            status: 'admitted',
            sessionId: candidateSessionId,
            ...(currentGroup
              ? { groupId: currentGroup.groupId, revision: currentGroup.revision }
              : reResolved.groupId
                ? { groupId: reResolved.groupId }
                : {}),
            release,
          };
        }

        if (
          !input.skipGroupActiveCheck &&
          currentGroup &&
          currentGroup.activeSessionId !== candidateSessionId
        ) {
          throw new PierError(
            'session_group_inactive_member',
            '该会话在逻辑会话组中处于非活跃只读状态，请先无损交接切换后再发送，或改用逻辑组地址投递。',
            409,
            undefined,
            {
              groupId: currentGroup.groupId,
              activeSessionId: currentGroup.activeSessionId,
              sessionId: candidateSessionId,
            },
          );
        }

        return {
          status: 'admitted',
          sessionId: candidateSessionId,
          ...(currentGroup && { groupId: currentGroup.groupId, revision: currentGroup.revision }),
          release,
        };
      } catch (error) {
        release();
        throw error;
      }
    }

    throw new PierError('session_group_conflict', '逻辑会话组并发变更过于频繁，请稍后重试。', 409);
  }
}
