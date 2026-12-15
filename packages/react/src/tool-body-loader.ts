import type { ToolBody, ToolBodyRef } from '@ai-pier/core';

/** Resolve a versioned tool body only when its row is expanded. The host owns authorization and caching. */
export interface PierToolBodyLoader {
  readToolBody(
    sessionId: string,
    ref: ToolBodyRef,
    options: { signal: AbortSignal },
  ): Promise<ToolBody>;
}
