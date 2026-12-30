import { createSafeReadCursorMap, isForbiddenReadCursorKey } from '@ai-pier/core';

/**
 * Aligns with Core `READ_CURSOR_MAX_BATCH` (500) so large workspaces with >500
 * sessions never trigger `PierError(400)` when reading or updating read cursors.
 */
export const WORLD_READ_CURSOR_BATCH_SIZE = 500;

function dedupeSessionIds(sessionIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of sessionIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export async function readSessionReadCursorsBatched(
  readFn: (options?: {
    principalId?: string;
    sessionIds?: readonly string[];
  }) => Promise<Record<string, string>>,
  options: {
    principalId?: string;
    sessionIds: readonly string[];
    batchSize?: number;
  },
): Promise<Record<string, string>> {
  const ids = dedupeSessionIds(options.sessionIds);
  if (ids.length === 0) return {};
  const batchSize = Math.max(1, options.batchSize ?? WORLD_READ_CURSOR_BATCH_SIZE);
  const principalOpt =
    options.principalId !== undefined ? { principalId: options.principalId } : {};
  if (ids.length <= batchSize) {
    return readFn({ ...principalOpt, sessionIds: ids });
  }
  const merged = createSafeReadCursorMap();
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const chunk = ids.slice(offset, offset + batchSize);
    const partial = await readFn({ ...principalOpt, sessionIds: chunk });
    for (const [sid, ts] of Object.entries(partial)) {
      if (isForbiddenReadCursorKey(sid)) continue;
      merged[sid] = ts;
    }
  }
  return merged;
}

export async function markSessionsReadBatched(
  markFn: (
    sessionIds: readonly string[],
    options?: { principalId?: string; readAt?: string },
  ) => Promise<Record<string, string>>,
  sessionIds: readonly string[],
  options: {
    principalId?: string;
    readAt?: string;
    batchSize?: number;
  },
): Promise<void> {
  const ids = dedupeSessionIds(sessionIds);
  if (ids.length === 0) return;
  const batchSize = Math.max(1, options.batchSize ?? WORLD_READ_CURSOR_BATCH_SIZE);
  const callOpts = {
    ...(options.principalId !== undefined && { principalId: options.principalId }),
    ...(options.readAt !== undefined && { readAt: options.readAt }),
  };
  if (ids.length <= batchSize) {
    await markFn(ids, callOpts);
    return;
  }
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const chunk = ids.slice(offset, offset + batchSize);
    await markFn(chunk, callOpts);
  }
}
