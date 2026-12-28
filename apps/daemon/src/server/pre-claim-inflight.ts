import type { IncomingMessage, ServerResponse } from 'node:http';
import { PierError, type Operation } from '@ai-pier/core';

export interface PreClaimInFlightEntry {
  requestId: string;
  sessionId: string;
  cwd: string;
  kind: Operation['kind'];
  recordedAt: string;
  aborted: boolean;
  token: symbol;
}

export interface PreClaimInFlightHandle {
  isAborted(): boolean;
  assertNotAborted(): void;
  release(): void;
}

/**
 * Tracks authorized write requests that have entered the daemon HTTP handler
 * (e.g. during async `prepareSend()`) before claiming a durable row in `sends`.
 *
 * This closes the cancel-vs-404 race:
 * 1. While the request is still inside `prepareSend()`, `GET /api/operations/:id`
 *    observes `state: 'submitted'` instead of prematurely returning `404`.
 * 2. If the client disconnects/aborts before `journal.dispatch()` or queue enqueue,
 *    `isAborted()` trips so the handler aborts cleanly without ever delivering.
 * 3. Only after the handler exits (`release()`) without claiming a journal/queue row
 *    does `GET /api/operations/:id` return `404`, guaranteeing zero late delivery.
 */
export class PreClaimInFlightRegistry {
  private readonly entries = new Map<string, PreClaimInFlightEntry>();

  register(input: {
    requestId: string;
    sessionId: string;
    kind: Operation['kind'];
    cwd?: string;
    rawRequest: IncomingMessage;
    rawReply: ServerResponse;
  }): PreClaimInFlightHandle {
    const token = Symbol(input.requestId);
    const entry: PreClaimInFlightEntry = {
      requestId: input.requestId,
      sessionId: input.sessionId,
      cwd: input.cwd ?? '',
      kind: input.kind,
      recordedAt: new Date().toISOString(),
      aborted: Boolean(
        input.rawRequest.aborted ||
        input.rawReply.destroyed ||
        (input.rawReply.closed && !input.rawReply.writableEnded),
      ),
      token,
    };
    this.entries.set(input.requestId, entry);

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
        if (this.entries.get(input.requestId)?.token === token) {
          this.entries.delete(input.requestId);
        }
      },
    };
  }

  get(requestId: string): Omit<PreClaimInFlightEntry, 'aborted' | 'token'> | undefined {
    const entry = this.entries.get(requestId);
    if (!entry) return undefined;
    return {
      requestId: entry.requestId,
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      kind: entry.kind,
      recordedAt: entry.recordedAt,
    };
  }
}
