import { setTimeout as delay } from 'node:timers/promises';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { PierError } from '@ai-pier/core/mcp-contracts';
import { PierClientError } from '@ai-pier/sdk/local';

export const MCP_CONNECT_RETRY_DELAYS_MS = [150, 300, 500, 800, 1000] as const;

export function formatMcpResult(data: object, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: { ...data },
    ...(isError && { isError: true }),
  };
}

/** True only when the local TCP connect was refused before any HTTP bytes could reach pier serve. */
export function isLocalConnectionRefused(error: unknown, depth = 0): boolean {
  if (
    depth > 4 ||
    !error ||
    typeof error !== 'object' ||
    error instanceof PierClientError ||
    error instanceof PierError
  ) {
    return false;
  }
  const record = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (record.code === 'ECONNREFUSED') return true;
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    return record.errors.every((item) => isLocalConnectionRefused(item, depth + 1));
  }
  return record.cause !== undefined && isLocalConnectionRefused(record.cause, depth + 1);
}

export async function callWithRestartBackoff<T>(
  call: () => Promise<T>,
  delaysMs: readonly number[] = MCP_CONNECT_RETRY_DELAYS_MS,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (cause) {
      if (signal?.aborted || attempt >= delaysMs.length || !isLocalConnectionRefused(cause)) {
        throw cause;
      }
      await delay(delaysMs[attempt], undefined, { signal });
    }
  }
}

export async function invokeMcpCall(
  call: () => Promise<object>,
  operationId?: string,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  try {
    return formatMcpResult(await callWithRestartBackoff(call, MCP_CONNECT_RETRY_DELAYS_MS, signal));
  } catch (cause) {
    const error =
      cause instanceof PierClientError
        ? {
            code: cause.code,
            message: cause.message,
            httpStatus: cause.status,
            httpRequestId: cause.requestId,
          }
        : cause instanceof PierError
          ? {
              code: cause.code,
              message: cause.message,
              httpStatus: cause.status,
            }
          : { code: 'transport_error', message: '本机会话服务未返回有效响应。' };
    return formatMcpResult({ error, ...(operationId && { requestId: operationId }) }, true);
  }
}
