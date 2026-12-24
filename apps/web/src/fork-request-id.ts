import { isPreDeliveryRejectionError } from '@ai-pier/core';
import { PierClientError } from '@ai-pier/sdk';

/** Fresh idempotency key for a Fork attempt. */
export function newForkRequestId(): string {
  return crypto.randomUUID();
}

/**
 * Decide whether a failed Fork attempt must retire its requestId.
 *
 * Delegates to `@ai-pier/core`'s fail-closed `isPreDeliveryRejectionError` so
 * only deterministic pre-delivery rejections rotate the key while any ambiguous
 * or post-delivery failure (`delivery_unknown`, `408`/`429`/`499`/`504`,
 * `409 send_in_progress`, `502`/`504 http_error`, `500 plugin_binding_failed`,
 * `500 internal_error`, `502 device_error`, etc.) preserves the original id for
 * idempotent retry without double-creating sessions.
 */
export function shouldRotateForkRequestId(cause: unknown): boolean {
  if (!(cause instanceof PierClientError)) return false;
  return isPreDeliveryRejectionError(cause);
}
