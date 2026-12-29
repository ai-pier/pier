import type { IncomingMessage, ServerResponse } from 'node:http';
import { PierError, type Operation } from '@ai-pier/core';

export type PreClaimOwner =
  | { ownerKind: 'admin' }
  | { ownerKind: 'user'; principalId: string }
  | { ownerKind: 'share'; shareGrantId: string };

export interface PreClaimInFlightEntry {
  requestId: string;
  sessionId: string;
  cwd: string;
  kind: Operation['kind'];
  recordedAt: string;
  owner: PreClaimOwner;
  aborted: boolean;
}

export interface PreClaimInFlightHandle {
  isAborted(): boolean;
  assertNotAborted(): void;
  release(): void;
}

export function resolvePreClaimOwner(input: {
  principal?: { id: string; role: 'admin' | 'user' };
  shareGrant?: { shareId: string; grantId?: string };
}): PreClaimOwner {
  if (input.shareGrant) {
    return {
      ownerKind: 'share',
      shareGrantId: input.shareGrant.grantId ?? input.shareGrant.shareId,
    };
  }
  if (input.principal?.role === 'user') {
    return { ownerKind: 'user', principalId: input.principal.id };
  }
  return { ownerKind: 'admin' };
}

function ownerMatchesCaller(entryOwner: PreClaimOwner, caller: PreClaimOwner): boolean {
  if (caller.ownerKind === 'admin') return true;
  if (caller.ownerKind === 'user') {
    return entryOwner.ownerKind === 'user' && entryOwner.principalId === caller.principalId;
  }
  return entryOwner.ownerKind === 'share' && entryOwner.shareGrantId === caller.shareGrantId;
}

/**
 * Tracks authorized write requests that have entered the daemon HTTP handler
 * (e.g. during async `prepareSend()`) before claiming a durable row in `sends`.
 *
 * Uses a per-requestId `Set` so overlapping same-requestId attempts never overwrite
 * or prematurely delete each other on abort/exit, and binds every slot to its caller
 * owner so unauthorized callers receive an indistinguishable `404 operation_not_found`.
 */
export class PreClaimInFlightRegistry {
  private readonly entries = new Map<string, Set<PreClaimInFlightEntry>>();

  register(input: {
    requestId: string;
    sessionId: string;
    kind: Operation['kind'];
    owner: PreClaimOwner;
    cwd?: string;
    rawRequest: IncomingMessage;
    rawReply: ServerResponse;
  }): PreClaimInFlightHandle {
    const entry: PreClaimInFlightEntry = {
      requestId: input.requestId,
      sessionId: input.sessionId,
      cwd: input.cwd ?? '',
      kind: input.kind,
      recordedAt: new Date().toISOString(),
      owner: input.owner,
      aborted: Boolean(
        input.rawRequest.aborted ||
        input.rawReply.destroyed ||
        (input.rawReply.closed && !input.rawReply.writableEnded),
      ),
    };
    let bucket = this.entries.get(input.requestId);
    if (!bucket) {
      bucket = new Set();
      this.entries.set(input.requestId, bucket);
    }
    bucket.add(entry);

    const onRequestAborted = () => {
      entry.aborted = true;
    };
    const onReplyClosed = () => {
      if (!input.rawReply.writableEnded) {
        entry.aborted = true;
      }
    };
    input.rawRequest.once('aborted', onRequestAborted);
    input.rawReply.once('close', onReplyClosed);

    return {
      isAborted: () => entry.aborted,
      assertNotAborted: () => {
        if (entry.aborted) throw new PierError('request_cancelled', '请求已取消。', 499);
      },
      release: () => {
        input.rawRequest.off('aborted', onRequestAborted);
        input.rawReply.off('close', onReplyClosed);
        const current = this.entries.get(input.requestId);
        if (!current) return;
        current.delete(entry);
        if (current.size === 0) {
          this.entries.delete(input.requestId);
        }
      },
    };
  }

  getForCaller(
    requestId: string,
    caller: PreClaimOwner,
    allowedSessionId?: string,
  ): Omit<PreClaimInFlightEntry, 'aborted' | 'owner'> | undefined {
    const bucket = this.entries.get(requestId);
    if (!bucket || bucket.size === 0) return undefined;
    for (const entry of bucket) {
      if (!ownerMatchesCaller(entry.owner, caller)) continue;
      if (allowedSessionId !== undefined && entry.sessionId !== allowedSessionId) continue;
      return {
        requestId: entry.requestId,
        sessionId: entry.sessionId,
        cwd: entry.cwd,
        kind: entry.kind,
        recordedAt: entry.recordedAt,
      };
    }
    return undefined;
  }
}
