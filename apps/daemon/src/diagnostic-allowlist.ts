/**
 * Closed machine-code allowlists for daemon & runtime-broker diagnostics.
 * Any unrecognized string (including usernames, key prefixes, paths, or custom
 * free-form tokens) is mapped strictly to `'unknown'` so PII/credentials can
 * never reach structured logs.
 */

const HTTP_STATUS_CODE_PATTERN = /^HTTP_[1-5]\d{2}$/;
const SQLITE_ERRCODE_PATTERN = /^SQLITE_\d{1,5}$/;

export const KNOWN_DIAGNOSTIC_ERROR_NAMES: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'ReferenceError',
  'EvalError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'DOMException',
  'FetchError',
  'SystemError',
  'PierError',
  'PierClientError',
  'ValidationError',
  'ZodError',
  'BrokerDetachedError',
  'BrokerPreDeliveryDetachedError',
  'UnknownError',
]);

export const KNOWN_DIAGNOSTIC_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EACCES',
  'EPERM',
  'ENOENT',
  'EBUSY',
  'EAGAIN',
  'EMFILE',
  'ENFILE',
  'ENOSPC',
  'EISDIR',
  'ENOTDIR',
  'EEXIST',
  'ERR_SOCKET_CLOSED',
  'ERR_HTTP_HEADERS_SENT',
  'ERR_INVALID_URL',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED',
  'UND_ERR_RESPONSE_STATUS_CODE',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_CORRUPT',
  'SQLITE_IOERR',
  'SQLITE_FULL',
  'SQLITE_READONLY',
  'SQLITE_CONSTRAINT',
  'quota_protocol_error',
  'quota_target_not_found',
  'quota_unavailable',
  'quota_refresh_failed',
  'quota_rate_limited',
  'quota_unauthorized',
  'quota_timeout',
  'schema_validation_failed',
  'upstream_error',
  'upstream_timeout',
  'upstream-error',
  'protocol-error',
  'protocol_error',
  'rate-limited',
  'rate_limited',
  'timeout',
  'unauthorized',
  'forbidden',
  'not_found',
  'delivery_unknown',
  'codex_creation_history',
  'codex_creation_input',
  'codex_disconnected',
  'codex_protocol',
  'codex_unavailable',
  'codex_identity',
  'device_offline',
  'runtime_unavailable',
  'source_timeout',
  'source_unavailable',
  'catalog_partial',
  'runtime_resource_exhausted',
  'internal_error',
  'invalid_request',
  'http_error',
  'broker_detached',
  'broker_unavailable',
  'transport_closed',
  'transport_error',
  'stream_error',
  'parse_error',
  'network_error',
  'aborted',
  'attribution-source-unavailable',
  'source-unavailable',
  'scope-unverified',
  'not-observed',
  'unsupported',
  'unknown',
]);

export const KNOWN_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set([
  ...KNOWN_DIAGNOSTIC_ERROR_CODES,
  'diagnostic_event',
  'diagnostic_error',
  'auth_failed',
  'token_expired',
  'scope_mismatch',
  'scope_unverified',
  'missing_provenance',
  'conflict',
  'cooldown',
  'circuit_open',
  'dropped',
  'eof',
  'exit',
  'spawn_failed',
]);

export const KNOWN_DIAGNOSTIC_STAGES: ReadonlySet<string> = new Set([
  'passive',
  'refresh',
  'attribution',
  'probe',
  'scope',
  'fetch',
  'parse',
  'validate',
  'commit',
  'connect',
  'reconnect',
  'handshake',
  'stream',
  'observe',
  'read',
  'write',
  'send',
  'create',
  'creation-history',
  'fork',
  'interrupt',
  'shutdown',
  'startup',
  'recovery',
  'auth',
  'unknown',
]);

export const KNOWN_DIAGNOSTIC_REASONS: ReadonlySet<string> = new Set([
  'not-observed',
  'scope-unverified',
  'unsupported',
  'missing-provenance',
  'conflict',
  'source-unavailable',
  'timeout',
  'aborted',
  'rate-limited',
  'rate_limited',
  'unauthorized',
  'forbidden',
  'offline',
  'disconnected',
  'closed',
  'eof',
  'protocol-error',
  'protocol_error',
  'upstream-error',
  'upstream_error',
  'schema_validation_failed',
  'cooldown',
  'draining',
  'unknown',
]);

export const KNOWN_DIAGNOSTIC_AGENTS: ReadonlySet<string> = new Set([
  'codex',
  'claude',
  'agy',
  'gemini',
  'opencode',
  'cursor',
  'copilot',
  'aider',
  'goose',
  'amp',
  'kiro',
  'provider',
  'runtime',
  'native',
  'proxy',
  'unknown',
]);

export const KNOWN_DIAGNOSTIC_SOURCES: ReadonlySet<string> = new Set([
  ...KNOWN_DIAGNOSTIC_AGENTS,
  'ai-pier.codex.quota',
  'ai-pier.claude.quota',
  'ai-pier.agy.quota',
  'ai-pier.codex.transport',
  'ai-pier.codex.observation',
  'ai-pier.claude.native',
  'ai-pier.claude.stream',
  'ai-pier.claude.history',
  'ai-pier.operation',
  'ai-pier.device.link',
  'ai-pier.device.sync',
  'quota',
  'passive',
  'active',
  'broker',
  'daemon',
  'hub',
  'node',
  'local',
  'remote',
]);

export const KNOWN_DIAGNOSTIC_KINDS: ReadonlySet<string> = new Set([
  'quota',
  'transport',
  'observation',
  'stream',
  'native',
  'rpc',
  'http',
  'process',
  'ipc',
  'error',
  'event',
  'runtime',
  'provider',
  'unknown',
]);

export const KNOWN_DIAGNOSTIC_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'read',
  'write',
  'send',
  'create',
  'creation-history',
  'fork',
  'list',
  'lookup',
  'locate',
  'observe',
  'readQuota',
  'quotaScope',
  'readQuotaAttribution',
  'unknown',
]);

export const KNOWN_DIAGNOSTIC_EVENTS: ReadonlySet<string> = new Set([
  'error',
  'warning',
  'retry',
  'timeout',
  'close',
  'disconnect',
  'reconnect',
  'exit',
  'quota_read',
  'quota_refresh',
  'quota_passive',
  'stream_end',
  'stream_error',
  'handshake_failed',
  'unknown',
]);

export const KNOWN_DIAGNOSTIC_OPERATIONS: ReadonlySet<string> = new Set([
  'quota_read',
  'quota_refresh',
  'quota_passive',
  'quota_scope',
  'quota_attribution',
  'session_list',
  'session_read',
  'session_send',
  'session_create',
  'session_fork',
  'session_interrupt',
  'stream_open',
  'unknown',
]);

export const KNOWN_DIAGNOSTIC_OUTCOMES: ReadonlySet<string> = new Set([
  'ok',
  'failed',
  'timeout',
  'aborted',
  'retried',
  'skipped',
  'unavailable',
  'unverified',
  'unknown',
]);

export const KNOWN_DIAGNOSTIC_TRANSPORTS: ReadonlySet<string> = new Set([
  'stdio',
  'ipc',
  'unix',
  'http',
  'https',
  'ws',
  'wss',
  'sse',
  'fetch',
  'socket',
  'unknown',
]);

export const KNOWN_DIAGNOSTIC_CLASSIFICATIONS: ReadonlySet<string> = new Set([
  'transient',
  'permanent',
  'network',
  'auth',
  'rate_limit',
  'protocol',
  'timeout',
  'resource_exhausted',
  'runtime_unavailable',
  'unknown',
]);

export function sanitizeAllowlistedToken(value: string, allowlist: ReadonlySet<string>): string {
  const trimmed = value.trim();
  return allowlist.has(trimmed) ? trimmed : 'unknown';
}

export function sanitizeDiagnosticErrorName(value: string): string {
  return sanitizeAllowlistedToken(value, KNOWN_DIAGNOSTIC_ERROR_NAMES);
}

export function sanitizeDiagnosticErrorCode(value: string): string {
  const trimmed = value.trim();
  if (
    KNOWN_DIAGNOSTIC_ERROR_CODES.has(trimmed) ||
    HTTP_STATUS_CODE_PATTERN.test(trimmed) ||
    SQLITE_ERRCODE_PATTERN.test(trimmed)
  ) {
    return trimmed;
  }
  return 'unknown';
}

export function sanitizeDiagnosticCode(value: string): string {
  const trimmed = value.trim();
  if (
    KNOWN_DIAGNOSTIC_CODES.has(trimmed) ||
    HTTP_STATUS_CODE_PATTERN.test(trimmed) ||
    SQLITE_ERRCODE_PATTERN.test(trimmed)
  ) {
    return trimmed;
  }
  return 'unknown';
}

export function sanitizeDiagnosticSource(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (KNOWN_DIAGNOSTIC_SOURCES.has(trimmed)) return trimmed;
  const dot = trimmed.indexOf('.');
  if (dot > 0) {
    const agentPrefix = trimmed.slice(0, dot);
    if (KNOWN_DIAGNOSTIC_AGENTS.has(agentPrefix)) return agentPrefix;
  }
  return 'unknown';
}
