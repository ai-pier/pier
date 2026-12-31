import {
  projectCompactSession,
  type CatalogChangeEntry,
  type CatalogPatchEvent,
} from '@ai-pier/core';
import type { FastifyRequest } from 'fastify';
import type { PierService } from '@ai-pier/core/service';
import {
  isCatalogSessionVisible,
  isRemoteSessionId,
  projectCatalogChangeSession,
} from './catalog-change-projector.ts';
import type { DeviceHub } from './device-hub.ts';
import type { SessionSummaryProjector } from './server/session-summary-projector.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage, MaybePromise } from './storage/types.ts';

/** Maximum serialized UTF-8 byte budget for a single SSE `catalog.patch` frame. */
export const MAX_SSE_CATALOG_PATCH_BYTES = 32 * 1024;
/** Maximum number of per-session entries allowed inside a single SSE `catalog.patch` frame. */
export const MAX_SSE_CATALOG_PATCH_CHANGES = 64;
/** Raw changelog scan budget so bursts updating <= 64 unique sessions collapse cleanly into SSE patches. */
const MAX_SSE_CATALOG_PATCH_SCAN_ROWS = 512;

export interface BuildSseCatalogPatchOptions {
  store: EventStorage;
  service: PierService;
  req: FastifyRequest;
  fromRevision: number;
  toRevision: number;
  canReceiveEvent?: (req: FastifyRequest, sessionId: string, cwd: string) => MaybePromise<boolean>;
  principalId?: string;
  hub?: DeviceHub;
  journal?: JournalStorage;
  sessionSummaryProjector?: SessionSummaryProjector;
}

/**
 * Attempt to construct a lightweight SSE `catalog.patch` frame covering `(fromRevision, toRevision]`.
 *
 * Returns `undefined` when the delta is unavailable, expired, too large (>32 KiB or >64 items),
 * cannot prove visibility/ACL isolation for every entry in the revision window, or cannot project
 * complete remote device ownership — in which case the caller falls back to sending only the
 * lightweight `event: catalog` `{ revision }` notification so clients reconcile against the
 * authoritative full snapshot (never advancing revision with a filtered/empty patch and never
 * leaking unauthorized session details).
 */
export async function buildSseCatalogPatch(
  opts: BuildSseCatalogPatchOptions,
): Promise<CatalogPatchEvent | undefined> {
  const {
    store,
    service,
    req,
    fromRevision,
    toRevision,
    canReceiveEvent,
    principalId,
    hub,
    journal,
    sessionSummaryProjector,
  } = opts;
  if (typeof store.catalogChangesSince !== 'function') return undefined;
  if (!sessionSummaryProjector) return undefined;
  if (toRevision <= fromRevision) return undefined;

  await service.refreshOwnershipLedger();
  const page = await store.catalogChangesSince(fromRevision, MAX_SSE_CATALOG_PATCH_SCAN_ROWS);
  if (page.fullSyncRequired || page.changes.length === 0) return undefined;
  if (page.revision <= fromRevision || page.changes.length > MAX_SSE_CATALOG_PATCH_CHANGES) {
    return undefined;
  }

  const filtered: CatalogChangeEntry[] = [];
  let estimatedBytes = 96;

  for (const entry of page.changes) {
    const cwd = entry.op === 'upsert' ? entry.session.cwd : (entry.cwd ?? '');
    if (canReceiveEvent && !(await canReceiveEvent(req, entry.sessionId, cwd))) {
      // Never advance client revision past an ACL-filtered entry (it may be a revocation
      // for a session currently cached by this client) and never leak the filtered entry.
      return undefined;
    }
    const visible =
      (entry.op === 'remove' && isRemoteSessionId(entry.sessionId)) ||
      (await isCatalogSessionVisible(service, entry.sessionId, cwd));
    if (!visible) {
      // Visibility/ownership revocation or stale record: force full catalog sync instead
      // of emitting a revision-advancing empty/partial patch that leaves revoked rows cached.
      return undefined;
    }

    let compactEntry: CatalogChangeEntry;
    if (entry.op === 'upsert') {
      const projected = await projectCatalogChangeSession(entry.session, {
        service,
        hub,
        journal,
        sessionSummaryProjector,
        ambiguousArchivePrincipalId: principalId,
      });
      if (!projected) return undefined;
      if (isRemoteSessionId(entry.sessionId) && !projected.device) return undefined;
      if (projected.visibility === 'hidden') return undefined;
      compactEntry = { ...entry, session: projectCompactSession(projected) };
    } else {
      compactEntry = entry;
    }

    const entryBytes = Buffer.byteLength(JSON.stringify(compactEntry), 'utf8');
    if (estimatedBytes + entryBytes > MAX_SSE_CATALOG_PATCH_BYTES) {
      // Exceeds SSE frame budget; fall back to `event: catalog` so SDK fetches full delta via `listDelta`.
      return undefined;
    }
    estimatedBytes += entryBytes;
    filtered.push(compactEntry);
  }

  if (filtered.length === 0) return undefined;

  return {
    baseRevision: fromRevision,
    revision: page.revision,
    changes: filtered,
  };
}
