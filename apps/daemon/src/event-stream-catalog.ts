import {
  projectCompactSession,
  type CatalogChangeEntry,
  type CatalogPatchEvent,
} from '@ai-pier/core';
import type { FastifyRequest } from 'fastify';
import type { PierService } from '@ai-pier/core/service';
import type { EventStorage } from './storage/event-types.ts';
import type { MaybePromise } from './storage/types.ts';

/** Maximum serialized UTF-8 byte budget for a single SSE `catalog.patch` frame. */
export const MAX_SSE_CATALOG_PATCH_BYTES = 32 * 1024;
/** Maximum number of per-session entries allowed inside a single SSE `catalog.patch` frame. */
export const MAX_SSE_CATALOG_PATCH_CHANGES = 64;

export interface BuildSseCatalogPatchOptions {
  store: EventStorage;
  service: PierService;
  req: FastifyRequest;
  fromRevision: number;
  toRevision: number;
  canReceiveEvent?: (req: FastifyRequest, sessionId: string, cwd: string) => MaybePromise<boolean>;
}

/**
 * Attempt to construct a lightweight SSE `catalog.patch` frame covering `(fromRevision, toRevision]`.
 *
 * Returns `undefined` when the delta is unavailable, expired, too large (>32 KiB or >64 items),
 * or cannot prove visibility isolation — in which case the caller falls back to sending only
 * the lightweight `event: catalog` `{ revision }` notification (never pushing a full catalog over SSE).
 */
export async function buildSseCatalogPatch(
  opts: BuildSseCatalogPatchOptions,
): Promise<CatalogPatchEvent | undefined> {
  const { store, service, req, fromRevision, toRevision, canReceiveEvent } = opts;
  if (typeof store.catalogChangesSince !== 'function') return undefined;
  if (toRevision <= fromRevision) return undefined;

  const page = await store.catalogChangesSince(fromRevision, MAX_SSE_CATALOG_PATCH_CHANGES);
  if (page.fullSyncRequired || page.changes.length === 0) return undefined;
  if (page.changes.length > MAX_SSE_CATALOG_PATCH_CHANGES) return undefined;

  const filtered: CatalogChangeEntry[] = [];
  let estimatedBytes = 96;
  for (const entry of page.changes) {
    const cwd = entry.op === 'upsert' ? entry.session.cwd : (entry.cwd ?? '');
    if (canReceiveEvent && !(await canReceiveEvent(req, entry.sessionId, cwd))) {
      continue;
    }
    const visible =
      (entry.op === 'remove' && entry.sessionId.startsWith('device.')) ||
      ('visibleRecordAsync' in service &&
      typeof (service as { visibleRecordAsync?: (id: string, cwd: string) => Promise<boolean> })
        .visibleRecordAsync === 'function'
        ? await (
            service as { visibleRecordAsync: (id: string, cwd: string) => Promise<boolean> }
          ).visibleRecordAsync(entry.sessionId, cwd)
        : service.visibleRecord(entry.sessionId, cwd));
    if (!visible) continue;

    const compactEntry: CatalogChangeEntry =
      entry.op === 'upsert' ? { ...entry, session: projectCompactSession(entry.session) } : entry;
    const entryBytes = Buffer.byteLength(JSON.stringify(compactEntry), 'utf8');
    if (estimatedBytes + entryBytes > MAX_SSE_CATALOG_PATCH_BYTES) {
      return undefined;
    }
    estimatedBytes += entryBytes;
    filtered.push(compactEntry);
  }

  return {
    baseRevision: fromRevision,
    revision: page.revision,
    changes: filtered,
  };
}
