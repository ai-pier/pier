import { channel } from 'node:diagnostics_channel';
import { extractSafeQuotaError } from './quota-service.ts';
import {
  KNOWN_DIAGNOSTIC_AGENTS,
  KNOWN_DIAGNOSTIC_CLASSIFICATIONS,
  KNOWN_DIAGNOSTIC_EVENTS,
  KNOWN_DIAGNOSTIC_KINDS,
  KNOWN_DIAGNOSTIC_METHODS,
  KNOWN_DIAGNOSTIC_OPERATIONS,
  KNOWN_DIAGNOSTIC_OUTCOMES,
  KNOWN_DIAGNOSTIC_REASONS,
  KNOWN_DIAGNOSTIC_STAGES,
  KNOWN_DIAGNOSTIC_TRANSPORTS,
  sanitizeAllowlistedToken,
  sanitizeDiagnosticCode,
  sanitizeDiagnosticErrorCode,
  sanitizeDiagnosticErrorName,
  sanitizeDiagnosticSource,
} from './diagnostic-allowlist.ts';

/**
 * Native runtime diagnostic channels observed inside the isolated runtime-broker
 * process so quota and transport failures are written (sanitized) to
 * `runtime-broker.log` instead of disappearing silently.
 */
export const RUNTIME_BROKER_DIAGNOSTIC_CHANNELS = [
  'ai-pier.codex.quota',
  'ai-pier.claude.quota',
  'ai-pier.agy.quota',
  'ai-pier.codex.transport',
  'ai-pier.codex.observation',
  'ai-pier.claude.native',
  'ai-pier.claude.stream',
] as const;

export type SanitizedBrokerDiagnostic = Record<string, string | number | boolean>;

const STRING_SANITIZERS: Readonly<Record<string, (value: string) => string>> = {
  code: sanitizeDiagnosticCode,
  errorCode: sanitizeDiagnosticErrorCode,
  errorName: sanitizeDiagnosticErrorName,
  stage: (v) => sanitizeAllowlistedToken(v, KNOWN_DIAGNOSTIC_STAGES),
  phase: (v) => sanitizeAllowlistedToken(v, KNOWN_DIAGNOSTIC_STAGES),
  reason: (v) => sanitizeAllowlistedToken(v, KNOWN_DIAGNOSTIC_REASONS),
  kind: (v) => sanitizeAllowlistedToken(v, KNOWN_DIAGNOSTIC_KINDS),
  agent: (v) => sanitizeAllowlistedToken(v.toLowerCase(), KNOWN_DIAGNOSTIC_AGENTS),
  source: sanitizeDiagnosticSource,
  method: (v) => sanitizeAllowlistedToken(v, KNOWN_DIAGNOSTIC_METHODS),
  event: (v) => sanitizeAllowlistedToken(v, KNOWN_DIAGNOSTIC_EVENTS),
  operation: (v) => sanitizeAllowlistedToken(v, KNOWN_DIAGNOSTIC_OPERATIONS),
  outcome: (v) => sanitizeAllowlistedToken(v, KNOWN_DIAGNOSTIC_OUTCOMES),
  transport: (v) => sanitizeAllowlistedToken(v.toLowerCase(), KNOWN_DIAGNOSTIC_TRANSPORTS),
  classification: (v) =>
    sanitizeAllowlistedToken(v.toLowerCase(), KNOWN_DIAGNOSTIC_CLASSIFICATIONS),
};

const STRING_KEYS = Object.keys(STRING_SANITIZERS);

const NUMBER_KEYS = [
  'status',
  'statusCode',
  'errno',
  'errcode',
  'exitCode',
  'attempt',
  'durationMs',
  'retryAfterSec',
  'retryAfterMs',
] as const;

const BOOLEAN_KEYS = ['retriable', 'retryable', 'aborted', 'timeout'] as const;

/**
 * Strict closed-set allowlist sanitizer for broker diagnostic channel payloads.
 * Preserves only known machine-readable codes/stages/numeric statuses and maps
 * any unrecognized string token to `'unknown'`, guaranteeing prompts, usernames,
 * credentials, URLs, and personal identities never reach disk.
 */
export function sanitizeBrokerDiagnosticEvent(event: unknown): SanitizedBrokerDiagnostic {
  const out: SanitizedBrokerDiagnostic = {};
  if (typeof event === 'string') {
    out.code = sanitizeDiagnosticCode(event);
    return out;
  }
  if (event instanceof Error) {
    const safe = extractSafeQuotaError(event);
    if (safe.errorName) out.errorName = safe.errorName;
    if (safe.errorCode) out.errorCode = safe.errorCode;
    return Object.keys(out).length ? out : { code: 'diagnostic_error' };
  }
  if (event && typeof event === 'object' && !Array.isArray(event)) {
    const record = event as Record<string, unknown>;
    for (const key of STRING_KEYS) {
      const val = record[key];
      if (typeof val === 'string') {
        out[key] = STRING_SANITIZERS[key]!(val);
      }
    }
    for (const key of NUMBER_KEYS) {
      const val = record[key];
      if (typeof val === 'number' && Number.isFinite(val)) {
        out[key] = val;
      }
    }
    for (const key of BOOLEAN_KEYS) {
      const val = record[key];
      if (typeof val === 'boolean') {
        out[key] = val;
      }
    }
    const nestedError = record.error ?? record.cause;
    if (nestedError instanceof Error || (nestedError && typeof nestedError === 'object')) {
      const safe = extractSafeQuotaError(nestedError);
      if (safe.errorName && !out.errorName) out.errorName = safe.errorName;
      if (safe.errorCode && !out.errorCode) out.errorCode = safe.errorCode;
    }
  }
  return Object.keys(out).length ? out : { code: 'diagnostic_event' };
}

/**
 * Subscribe to native runtime diagnostic channels in the broker process.
 * Listener errors are swallowed so observability can never disrupt runtime calls.
 */
export function subscribeRuntimeBrokerDiagnostics(
  onDiagnostic: (channelName: string, fields: SanitizedBrokerDiagnostic) => void,
  channels: readonly string[] = RUNTIME_BROKER_DIAGNOSTIC_CHANNELS,
): () => void {
  const unsubscribers = channels.map((name) => {
    const source = channel(name);
    const listener = (message: unknown) => {
      try {
        onDiagnostic(name, sanitizeBrokerDiagnosticEvent(message));
      } catch {
        // Diagnostics must remain isolated from runtime execution.
      }
    };
    source.subscribe(listener);
    return () => source.unsubscribe(listener);
  });
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}
