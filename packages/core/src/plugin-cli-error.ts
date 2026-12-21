const pierPluginCliError = Symbol.for('ai-pier.plugin-cli-error.v1');

export interface PierPluginCliErrorOptions {
  exitCode?: number;
  recoverable?: boolean;
  hint?: string;
  details?: unknown;
  cause?: unknown;
}

export interface PierPluginCliErrorLike {
  code: string;
  message: string;
  exitCode?: number;
  recoverable?: boolean;
  hint?: string;
  details?: unknown;
}

/** Structured CLI error allowing plugins to preserve semantic exit codes and machine-readable diagnostics. */
export class PierPluginCliError extends Error implements PierPluginCliErrorLike {
  readonly [pierPluginCliError] = true;
  static [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && (value as PierPluginCliError)[pierPluginCliError] === true;
  }
  readonly code: string;
  readonly exitCode?: number;
  readonly recoverable?: boolean;
  readonly hint?: string;
  readonly details?: unknown;

  constructor(code: string, message: string, options?: PierPluginCliErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PierPluginCliError';
    this.code = code;
    if (options?.exitCode !== undefined) this.exitCode = options.exitCode;
    if (options?.recoverable !== undefined) this.recoverable = options.recoverable;
    if (options?.hint !== undefined) this.hint = options.hint;
    if (options?.details !== undefined) this.details = options.details;
  }
}

export function isPierPluginCliError(value: unknown): value is PierPluginCliErrorLike {
  if (value instanceof PierPluginCliError) return true;
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.code === 'string' &&
    candidate.code.length > 0 &&
    typeof candidate.exitCode === 'number'
  );
}
