import { PierError } from '@ai-pier/core';

/**
 * Sanitized machine-readable facts for send failures.
 *
 * Strict allowlist: preserves only controlled structural metadata (operationId,
 * source, classification, errorName, errorCode, httpStatus, errno, syscall,
 * controlled summary, and top stack frame locations). Arbitrary non-PierError
 * `Error.message` or thrown primitive text is never emitted, preventing
 * accidental leakage of conversation text or credentials into diagnostics.
 */

export type SendFailureClassification = 'resource_exhausted' | 'runtime_unavailable' | 'unknown';

export interface SendFailureDiagnosticContext {
  operationId?: string;
  source?: string;
}

export interface SendFailureFacts {
  classification: SendFailureClassification;
  errorName: string;
  errorCode?: string;
  httpStatus?: number;
  errno?: number;
  syscall?: string;
  operationId?: string;
  source?: string;
  /** Controlled non-raw summary; never contains arbitrary Error.message, conversation text, or credentials. */
  message: string;
  /** Top application frames only, each sanitized and truncated. */
  stackFrames: string[];
}

const MAX_MESSAGE_LENGTH = 240;
const MAX_FRAME_LENGTH = 240;
const MAX_STACK_FRAMES = 4;
const MAX_IDENTIFIER_LENGTH = 64;

/** inotify watches / process fds / kernel file table exhausted. */
export const RESOURCE_EXHAUSTED_CODES = new Set(['ENOSPC', 'EMFILE', 'ENFILE']);

/**
 * Deterministic pre-connection or missing-runtime failures. Post-connect
 * interruptions surface as ECONNRESET/EPIPE/ETIMEDOUT or a code-less socket
 * close and intentionally stay `delivery_unknown` (the operation may have been
 * delivered), so those codes are deliberately absent here.
 */
export const RUNTIME_UNAVAILABLE_CODES = new Set(['ECONNREFUSED', 'ENOENT']);

export function classifySendFailureCode(code: unknown): SendFailureClassification {
  if (typeof code !== 'string' || !code) return 'unknown';
  if (RESOURCE_EXHAUSTED_CODES.has(code)) return 'resource_exhausted';
  if (RUNTIME_UNAVAILABLE_CODES.has(code)) return 'runtime_unavailable';
  return 'unknown';
}

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /(authorization\s*[:=]\s*)(?:bearer\s+)?[A-Za-z0-9._~+/-]+=*/gi,
  /(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi,
  /([?&](?:token|ticket|wsTicket|access_token|api_key|apikey|secret|password|credential)=)[^&\s"']+/gi,
  /((?:api[_-]?key|secret|password|credential)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/-]{8,}/gi,
];

export function sanitizeFailureText(input: string): string {
  let out = input.replace(/[\r\n\t]+/g, ' ');
  for (const pattern of CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, (_match, prefix: string) => `${prefix}[redacted]`);
  }
  if (out.length > MAX_MESSAGE_LENGTH) {
    out = `${out.slice(0, MAX_MESSAGE_LENGTH)}…`;
  }
  return out;
}

function sanitizeIdentifier(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.trim().replace(/[^A-Za-z0-9._:/-]/g, '');
  if (!cleaned) return fallback;
  return cleaned.slice(0, MAX_IDENTIFIER_LENGTH);
}

function sanitizeOptionalIdentifier(value: unknown): string | undefined {
  const cleaned = sanitizeIdentifier(value, '');
  return cleaned || undefined;
}

/**
 * Strict V8/Node stack frame matcher: requires a real file/module location ending
 * with `:<line>:<col>` so multiline `Error.message` payloads containing fake
 * `    at SYNTHETIC_PRIVATE_BODY` lines can never slip into `stackFrames`.
 */
const STRICT_STACK_FRAME_PATTERN =
  /^at\s+(?:async\s+)?(?:[^\s()]+\s+\()?(?:(?:file:\/\/|node:|\/|[A-Za-z]:\\)[^():\s]+|[^():\s]+\.[cm]?[jt]sx?):\d+:\d+\)?$/;

function extractStackFrames(stack: unknown, rawMessage?: string): string[] {
  if (typeof stack !== 'string') return [];
  const messageLineCount =
    typeof rawMessage === 'string' && rawMessage.length > 0 ? rawMessage.split(/\r?\n/).length : 1;
  const frames: string[] = [];
  for (const line of stack.split(/\r?\n/).slice(messageLineCount)) {
    const trimmed = line.trim();
    if (!STRICT_STACK_FRAME_PATTERN.test(trimmed)) continue;
    frames.push(sanitizeFailureText(trimmed).slice(0, MAX_FRAME_LENGTH));
    if (frames.length >= MAX_STACK_FRAMES) break;
  }
  return frames;
}

export function extractSendFailureFacts(
  cause: unknown,
  context?: SendFailureDiagnosticContext,
): SendFailureFacts {
  const operationId = sanitizeOptionalIdentifier(context?.operationId);
  const source = sanitizeOptionalIdentifier(context?.source);
  const ctxFields = {
    ...(operationId ? { operationId } : {}),
    ...(source ? { source } : {}),
  };

  if (cause instanceof PierError) {
    const code = sanitizeOptionalIdentifier(cause.code) ?? 'pier_error';
    const httpStatus =
      typeof cause.status === 'number' && Number.isFinite(cause.status) ? cause.status : undefined;
    const classification = classifySendFailureCode(code);
    return {
      classification,
      errorName: 'PierError',
      errorCode: code,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...ctxFields,
      message: `PierError(${code}${httpStatus !== undefined ? `:${httpStatus}` : ''})`,
      stackFrames: extractStackFrames(cause.stack, cause.message),
    };
  }

  if (cause instanceof Error) {
    const record = cause as Error & NodeJS.ErrnoException;
    const errorName = sanitizeIdentifier(cause.name, 'Error');
    const code = sanitizeOptionalIdentifier(record.code);
    const errno =
      typeof record.errno === 'number' && Number.isFinite(record.errno) ? record.errno : undefined;
    const syscall = sanitizeOptionalIdentifier(record.syscall);
    const classification = classifySendFailureCode(code);
    const parts = [errorName];
    if (code) parts.push(`(${code})`);
    if (syscall) parts.push(`[${syscall}]`);
    return {
      classification,
      errorName,
      ...(code ? { errorCode: code } : {}),
      ...(errno !== undefined ? { errno } : {}),
      ...(syscall ? { syscall } : {}),
      ...ctxFields,
      message: `${parts.join(' ')}: ${classification}`,
      stackFrames: extractStackFrames(cause.stack, cause.message),
    };
  }

  return {
    classification: 'unknown',
    errorName: 'UnknownFailure',
    ...ctxFields,
    message: 'UnknownFailure: unknown',
    stackFrames: [],
  };
}

export type SendFailureDiagnosticSink = (facts: SendFailureFacts) => void;

let diagnosticSink: SendFailureDiagnosticSink = (facts) => {
  try {
    console.warn(`pier.send.failure ${JSON.stringify(facts)}`);
  } catch {
    // The diagnostic path must never mask or replace the delivery failure.
  }
};

/**
 * Replace the process-wide diagnostic sink. `buildServer` installs the pino
 * logger so facts land in the rotating daemon log; tests can install a spy.
 * Returns the previous sink so callers can restore it.
 */
export function setSendFailureDiagnosticSink(
  sink: SendFailureDiagnosticSink,
): SendFailureDiagnosticSink {
  const previous = diagnosticSink;
  diagnosticSink = sink;
  return previous;
}

export function reportSendFailureDiagnostic(
  cause: unknown,
  context?: SendFailureDiagnosticContext,
): SendFailureFacts {
  const facts = extractSendFailureFacts(cause, context);
  try {
    diagnosticSink(facts);
  } catch (sinkError) {
    try {
      const sinkErrorName =
        sinkError instanceof Error ? sanitizeIdentifier(sinkError.name, 'Error') : 'UnknownError';
      process.stderr.write(`pier.send.failure diagnostic sink failed: ${sinkErrorName}\n`);
    } catch {
      // stderr unavailable; nothing safe left to do.
    }
  }
  return facts;
}
