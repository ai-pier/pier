import type { SourceIssueSeverity } from './issues.ts';

const pierError = Symbol.for('ai-pier.error.v1');
// Recognize RuntimeExtension v1 errors emitted by previously published @ai-pier/runtime-* packages.
const v1RuntimeError = Symbol.for('agent-dialogue.error.v1');
export class PierError extends Error {
  readonly [pierError] = true;
  static [Symbol.hasInstance](value: unknown): boolean {
    return (
      value instanceof Error &&
      ((value as PierError)[pierError] === true ||
        (value as unknown as Record<symbol, unknown>)[v1RuntimeError] === true)
    );
  }
  readonly code: string;
  readonly status: number;
  /** Optional source-issue severity carried into catalog `issues`. */
  readonly severity?: SourceIssueSeverity;
  /** Structured, non-secret facts that explain a stable error code. */
  readonly details?: unknown;
  constructor(
    code: string,
    message: string,
    status = 400,
    severity?: SourceIssueSeverity,
    details?: unknown,
  ) {
    super(message);
    this.name = 'PierError';
    this.code = code;
    this.status = status;
    if (severity) this.severity = severity;
    if (details !== undefined) this.details = details;
  }
}

const DEFINITE_PRE_DELIVERY_5XX_CODES = new Set([
  'cli_not_installed',
  'device_offline',
  'server_shutting_down',
  'runtime_unavailable',
  'runtime_resource_exhausted',
  'permissions_unavailable',
]);

const AMBIGUOUS_4XX_STATUSES = new Set([408, 429, 499]);

const AMBIGUOUS_ERROR_CODES = new Set([
  'delivery_unknown',
  'send_in_progress',
  'timeout',
  'request_timeout',
  'gateway_timeout',
  'bad_gateway',
  'network_error',
]);

const DEFINITE_HTTP_ERROR_4XX_STATUSES = new Set([400, 401, 403, 404, 405, 413, 415, 422]);

/**
 * Single source of truth deciding whether a failed idempotent request (Fork /
 * Create / Handover) was definitely rejected before native side-effect delivery
 * and may safely retire its `requestId`.
 *
 * Fail-closed: network drops, `delivery_unknown`, `408`/`429`/`499`/`504`,
 * `409 send_in_progress`, `502`/`504 http_error`, and generic post-delivery 5xx
 * (`500 plugin_binding_failed`, `500 internal_error`, `502 device_error`,
 * `502 rpc_serialization_failed`, `502 source_identity_mismatch`) MUST return
 * `false` so retries stay idempotent instead of double-creating sessions.
 */
export function isPreDeliveryRejectionError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  const candidate = cause as { status?: unknown; code?: unknown };
  const status =
    typeof candidate.status === 'number' && Number.isInteger(candidate.status)
      ? candidate.status
      : undefined;
  const code = typeof candidate.code === 'string' ? candidate.code.trim() : '';
  if (!status || !code) return false;
  if (AMBIGUOUS_ERROR_CODES.has(code)) return false;
  if (code === 'http_error') {
    return DEFINITE_HTTP_ERROR_4XX_STATUSES.has(status);
  }
  if (status >= 400 && status < 500) {
    return !AMBIGUOUS_4XX_STATUSES.has(status);
  }
  if (status >= 500 && status < 600) {
    return DEFINITE_PRE_DELIVERY_5XX_CODES.has(code);
  }
  return false;
}
