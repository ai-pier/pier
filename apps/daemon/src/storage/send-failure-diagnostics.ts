/**
 * Sanitized machine-readable facts for bare (non-PierError) send failures.
 *
 * R1: `normalizeSendFailure` used to flatten every bare error into a synthetic
 * `delivery_unknown/502` and discard the original name/code/stack. These facts
 * preserve the earliest observable failure (errno code, syscall-level message,
 * top stack frames) for daemon diagnostics while never carrying conversation
 * text or credentials.
 */

export type SendFailureClassification = 'resource_exhausted' | 'runtime_unavailable' | 'unknown';

export interface SendFailureFacts {
  classification: SendFailureClassification;
  errorName: string;
  errorCode?: string;
  errno?: number;
  /** Sanitized and truncated; never contains request payloads or credentials. */
  message: string;
  /** Top application frames only, each sanitized and truncated. */
  stackFrames: string[];
}

const MAX_MESSAGE_LENGTH = 240;
const MAX_FRAME_LENGTH = 240;
const MAX_STACK_FRAMES = 4;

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function extractStackFrames(stack: unknown): string[] {
  if (typeof stack !== 'string') return [];
  const frames: string[] = [];
  for (const line of stack.split('\n').slice(1)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('at ')) continue;
    frames.push(sanitizeFailureText(trimmed).slice(0, MAX_FRAME_LENGTH));
    if (frames.length >= MAX_STACK_FRAMES) break;
  }
  return frames;
}

export function extractSendFailureFacts(cause: unknown): SendFailureFacts {
  if (cause instanceof Error) {
    const record = cause as Error & NodeJS.ErrnoException;
    const code = typeof record.code === 'string' ? record.code : undefined;
    const errno = typeof record.errno === 'number' ? record.errno : undefined;
    return {
      classification: classifySendFailureCode(code),
      errorName: cause.name || 'Error',
      ...(code ? { errorCode: code } : {}),
      ...(errno !== undefined ? { errno } : {}),
      message: sanitizeFailureText(cause.message || String(cause)),
      stackFrames: extractStackFrames(cause.stack),
    };
  }
  return {
    classification: 'unknown',
    errorName: 'UnknownFailure',
    message: sanitizeFailureText(String(cause)),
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

export function reportSendFailureDiagnostic(cause: unknown): SendFailureFacts {
  const facts = extractSendFailureFacts(cause);
  try {
    diagnosticSink(facts);
  } catch (sinkError) {
    try {
      process.stderr.write(
        `pier.send.failure diagnostic sink failed: ${sanitizeFailureText(String(sinkError))}\n`,
      );
    } catch {
      // stderr unavailable; nothing safe left to do.
    }
  }
  return facts;
}
