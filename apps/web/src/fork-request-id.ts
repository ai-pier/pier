import { PierClientError } from '@ai-pier/sdk';

/** Fresh idempotency key for a Fork attempt. */
export function newForkRequestId(): string {
  return crypto.randomUUID();
}

/**
 * Decide whether a failed Fork attempt must retire its requestId.
 *
 * `delivery_unknown` (and non-Pier errors such as transport/network disconnects)
 * are ambiguous: the request may already have been dispatched, so the same id
 * must be reused for an idempotent retry. Any deterministic PierClientError
 * (4xx or deterministic 5xx such as `cli_not_installed` / `device_offline` /
 * `permissions_unavailable`) is terminal in the daemon journal; rotating gives
 * the user a fresh id instead of replaying the failed receipt or hitting 409
 * `request_conflict` forever.
 */
export function shouldRotateForkRequestId(cause: unknown): boolean {
  if (!(cause instanceof PierClientError)) return false;
  if (cause.code === 'delivery_unknown') return false;
  return cause.status >= 400;
}
