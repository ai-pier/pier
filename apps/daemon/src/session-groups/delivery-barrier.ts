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

/**
 * Bounded per-group serializing gate shared between group mutations (`switchActive`,
 * `detachMember`, existing-group `createOrJoin`) and final message delivery admission.
 *
 * Eliminates TOCTOU races between active-member checks and native runtime submission
 * while automatically reclaiming map entries once all waiters drain.
 */
export class SessionGroupDeliveryBarrier {
  private readonly gates = new Map<string, RefCountedGate>();

  private async acquireGate(groupId: string): Promise<() => void> {
    let entry = this.gates.get(groupId);
    if (!entry) {
      entry = { tail: Promise.resolve(), activeCount: 0 };
      this.gates.set(groupId, entry);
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
      const current = this.gates.get(groupId);
      if (current === entry) {
        current.activeCount -= 1;
        if (current.activeCount <= 0) {
          this.gates.delete(groupId);
        }
      }
    };
  }

  async withGroupGate<T>(groupId: string, fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireGate(groupId);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async acquireDeliveryAdmission(
    input: DeliveryAdmissionInput,
    deps: {
      readonly storage: SessionGroupStorage;
      readonly resolveTarget: (rawTarget: string) => Promise<ResolvedLogicalTarget>;
    },
  ): Promise<DeliveryAdmissionHandle> {
    const initialGroup =
      (input.knownGroupId ? await deps.storage.getByGroupId(input.knownGroupId) : undefined) ??
      (await deps.storage.getBySessionId(input.candidateSessionId));

    if (!initialGroup && !input.isLogicalTarget) {
      return {
        status: 'admitted',
        sessionId: input.candidateSessionId,
        release() {},
      };
    }

    const gateKey = initialGroup?.groupId ?? input.knownGroupId;
    if (!gateKey) {
      // Logical target resolved to a standalone session outside any group; re-verify once.
      const reResolved = await deps.resolveTarget(input.rawTarget);
      if (reResolved.resolvedSessionId !== input.candidateSessionId) {
        return {
          status: 'reroute',
          nextSessionId: reResolved.resolvedSessionId,
          resolved: reResolved,
        };
      }
      if (reResolved.groupId) {
        return this.acquireDeliveryAdmission({ ...input, knownGroupId: reResolved.groupId }, deps);
      }
      return {
        status: 'admitted',
        sessionId: input.candidateSessionId,
        release() {},
      };
    }

    const release = await this.acquireGate(gateKey);
    try {
      let currentGroup: SessionGroup | undefined = await deps.storage.getByGroupId(gateKey);
      if (!currentGroup) {
        currentGroup = await deps.storage.getBySessionId(input.candidateSessionId);
      }

      if (input.isLogicalTarget) {
        const reResolved = await deps.resolveTarget(input.rawTarget);
        if (reResolved.resolvedSessionId !== input.candidateSessionId) {
          release();
          return {
            status: 'reroute',
            nextSessionId: reResolved.resolvedSessionId,
            resolved: reResolved,
          };
        }
        if (
          currentGroup &&
          currentGroup.memberSessionIds.includes(input.candidateSessionId) &&
          currentGroup.activeSessionId !== input.candidateSessionId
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
          sessionId: input.candidateSessionId,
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
        currentGroup.activeSessionId !== input.candidateSessionId
      ) {
        throw new PierError(
          'session_group_inactive_member',
          '该会话在逻辑会话组中处于非活跃只读状态，请先无损交接切换后再发送，或改用逻辑组地址投递。',
          409,
          undefined,
          {
            groupId: currentGroup.groupId,
            activeSessionId: currentGroup.activeSessionId,
            sessionId: input.candidateSessionId,
          },
        );
      }

      return {
        status: 'admitted',
        sessionId: input.candidateSessionId,
        ...(currentGroup && { groupId: currentGroup.groupId, revision: currentGroup.revision }),
        release,
      };
    } catch (error) {
      release();
      throw error;
    }
  }
}
