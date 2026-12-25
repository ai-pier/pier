/**
 * Single source of truth for classifying supervisor callback wake failures.
 *
 * Exact-once safety invariant:
 * - `transient_pre_delivery`: Definitely rejected before native delivery due to
 *   temporary supervisor/runtime/device unavailability. Safe to backoff-retry
 *   and safe to auto-recover once the supervisor becomes writable again.
 * - `delivery_unknown`: Delivery outcome is ambiguous (native runtime may have
 *   received the message). NEVER auto-retried and NEVER auto-recovered.
 * - `permanent`: Deterministic business/authorization error. NEVER auto-retried
 *   and NEVER auto-recovered.
 *
 * Fail-closed: any unrecognized error code defaults to `delivery_unknown`.
 */
export type CallbackFailureClass = 'transient_pre_delivery' | 'delivery_unknown' | 'permanent';

const TRANSIENT_PRE_DELIVERY_CODES = new Set<string>([
  'send_in_progress',
  'session_read_only',
  'session_in_use',
  'device_offline',
  'runtime_unavailable',
  'runtime_restarting',
  'daemon_draining',
  'broker_unavailable',
  'broker_detached',
  'broker_busy',
  'service_unavailable',
  'server_shutting_down',
  'runtime_resource_exhausted',
]);

const PERMANENT_FAILURE_CODES = new Set<string>([
  'session_not_found',
  'invalid_request',
  'share_scope_denied',
  'permission_denied',
  'session_access_denied',
  'forbidden',
  'unauthorized',
  'request_conflict',
  'method_not_supported',
  'invalid_image',
]);

export function classifyCallbackFailure(code: string): CallbackFailureClass {
  const normalized = code.trim();
  if (TRANSIENT_PRE_DELIVERY_CODES.has(normalized)) return 'transient_pre_delivery';
  if (PERMANENT_FAILURE_CODES.has(normalized)) return 'permanent';
  return 'delivery_unknown';
}

export function isTransientCallbackFailure(code: string): boolean {
  return classifyCallbackFailure(code) === 'transient_pre_delivery';
}
