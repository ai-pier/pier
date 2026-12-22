import { PierError } from '@ai-pier/core';
import {
  sanitizeDiagnosticErrorCode,
  sanitizeDiagnosticErrorName,
} from './diagnostic-allowlist.ts';

export type QuotaDiagnosticStage = 'passive' | 'refresh' | 'attribution';

export interface QuotaDiagnosticFields {
  source: string;
  operationId: string;
  code: string;
  stage?: QuotaDiagnosticStage;
  errorName?: string;
  errorCode?: string;
}

function safeDiagnosticCodeFromRecord(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.code === 'string') {
    return sanitizeDiagnosticErrorCode(record.code);
  }
  if (typeof record.errcode === 'number' && Number.isInteger(record.errcode)) {
    return `SQLITE_${record.errcode}`;
  }
  if (
    typeof record.status === 'number' &&
    Number.isInteger(record.status) &&
    record.status >= 100 &&
    record.status <= 599
  ) {
    return `HTTP_${record.status}`;
  }
  return undefined;
}

/**
 * Extract only allowlisted machine-readable error metadata for quota diagnostics.
 * Never includes error messages, URLs, tokens, headers, or account identities.
 */
export function extractSafeQuotaError(
  error: unknown,
): Pick<QuotaDiagnosticFields, 'errorName' | 'errorCode'> {
  if (error instanceof PierError) {
    const errorCode = sanitizeDiagnosticErrorCode(error.code);
    return {
      errorName: 'PierError',
      errorCode,
    };
  }
  if (error instanceof Error) {
    const errorName = sanitizeDiagnosticErrorName(error.name);
    const errorCode =
      safeDiagnosticCodeFromRecord(error) ?? safeDiagnosticCodeFromRecord(error.cause);
    return {
      errorName,
      ...(errorCode ? { errorCode } : {}),
    };
  }
  const errorCode = safeDiagnosticCodeFromRecord(error);
  return {
    errorName: 'UnknownError',
    ...(errorCode ? { errorCode } : {}),
  };
}
