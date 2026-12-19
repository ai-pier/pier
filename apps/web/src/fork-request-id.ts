import { PierClientError } from '@ai-pier/sdk';

/** Fresh idempotency key for a Fork attempt. */
export function newForkRequestId(): string {
  return crypto.randomUUID();
}

/**
 * Decide whether a failed Fork attempt must retire its requestId.
 *
 * `delivery_unknown` (and non-Pier errors such as network failures) are
 * ambiguous: the request may already have been dispatched, so the same id
 * must be reused for an idempotent retry. Deterministic 4xx rejections
 * (notably `request_conflict`/409 when the id was consumed by another
 * operation) guarantee this attempt did not create the fork; rotating gives
 * the user a fresh id instead of re-hitting the same conflict forever.
 */
export function shouldRotateForkRequestId(cause: unknown): boolean {
  if (!(cause instanceof PierClientError)) return false;
  if (cause.code === 'delivery_unknown') return false;
  return cause.status >= 400 && cause.status < 500;
}
