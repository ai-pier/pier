import { sanitizeActiveToolName, type Session } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { DeviceHub } from './device-hub.ts';
import { parseRemote } from './device-hub.ts';
import { decorateRemoteSession } from './federated-catalog-merge.ts';
import { FederatedService } from './federated-service.ts';
import { annotateSession } from './session-annotations.ts';
import type { SessionSummaryProjector } from './server/session-summary-projector.ts';
import type { JournalStorage } from './storage/types.ts';

export interface CatalogChangeProjectorDeps {
  service: PierService;
  hub?: DeviceHub;
  journal?: JournalStorage;
  sessionSummaryProjector?: SessionSummaryProjector;
  /**
   * Optional archive scope when the caller needs `archived: true` annotated directly
   * (for example SSE `catalog.patch`). HTTP delta callers that run `filterCatalogForPrincipal`
   * immediately afterward can omit this to avoid duplicate lookups.
   */
  archiveScope?: string;
  /**
   * Optional principal ID when the caller knows the authenticated principal ID but not
   * whether a non-default ID has role `admin` or `user` (SSE path). If the session is
   * archived under either `user:<id>` or `admin:<id>`, returns `undefined` so the caller
   * falls back to the authoritative full snapshot rather than guessing.
   */
  ambiguousArchivePrincipalId?: string;
}

export function isRemoteSessionId(sessionId: string): boolean {
  return sessionId.startsWith('device.');
}

async function applyFallbackSummaryProjection(
  session: Session,
  journal: JournalStorage | undefined,
): Promise<Session> {
  let queuedCount: number | undefined;
  if (journal?.sessionQueue) {
    const activeRows = await journal.sessionQueue.listActive(session.id);
    if (activeRows.length > 0) queuedCount = activeRows.length;
  }
  const isRunning = session.activity.state === 'running';
  const sanitizedTool = isRunning ? sanitizeActiveToolName(session.activity.activeTool) : undefined;
  const effectiveQueued = queuedCount && queuedCount > 0 ? queuedCount : undefined;
  if (
    session.activity.queuedCount === effectiveQueued &&
    session.activity.activeTool === sanitizedTool
  ) {
    return session;
  }
  const { queuedCount: _omitQ, activeTool: _omitT, ...rest } = session.activity;
  return {
    ...session,
    activity: {
      ...rest,
      ...(effectiveQueued !== undefined && { queuedCount: effectiveQueued }),
      ...(sanitizedTool !== undefined && { activeTool: sanitizedTool }),
    },
  };
}

/**
 * Single-source-of-truth per-session projection for incremental catalog deltas (HTTP & SSE).
 *
 * Mirrors the authoritative full catalog pipeline (`FederatedCatalogMerger.merge` ->
 * `decorateRemoteSession` -> `annotateCatalog` -> `sessionSummaryProjector`) so every
 * incremental `upsert` carries identical `device`, visibility, permission ceiling, custom
 * title, archive state, and summary metadata.
 *
 * Returns `undefined` whenever authoritative projection cannot be proven complete (for
 * example a `device.*` session whose paired device record is missing or hub is unavailable),
 * signaling the caller to require a full snapshot sync without advancing client revision.
 */
export async function projectCatalogChangeSession(
  rawSession: Session,
  deps: CatalogChangeProjectorDeps,
): Promise<Session | undefined> {
  const federated = deps.service instanceof FederatedService ? deps.service : undefined;
  const hub = deps.hub ?? federated?.hub;
  const journal = deps.journal ?? federated?.journal;

  let projected: Session = rawSession;

  if (isRemoteSessionId(rawSession.id)) {
    const ref = parseRemote(rawSession.id);
    if (!ref || !hub) return undefined;
    const device = await hub.store.get(ref.device);
    if (!device) return undefined;
    const { device: _stripped, ...localFields } = rawSession;
    projected = decorateRemoteSession(hub, device, { ...localFields, id: ref.session });
    if (!projected.device || projected.device.id !== device.id || projected.id !== rawSession.id) {
      return undefined;
    }
  }

  if (journal) {
    let archived: boolean | undefined;
    if (deps.archiveScope) {
      archived = await journal.isSessionArchived(projected.id, deps.archiveScope);
    } else if (deps.ambiguousArchivePrincipalId) {
      const pid = deps.ambiguousArchivePrincipalId;
      if (pid === 'admin') {
        archived = await journal.isSessionArchived(projected.id, 'admin');
      } else {
        const [asUser, asAdmin] = await Promise.all([
          journal.isSessionArchived(projected.id, `user:${pid}`),
          journal.isSessionArchived(projected.id, `admin:${pid}`),
        ]);
        if (asUser || asAdmin) {
          // Cannot disambiguate custom-admin vs user archive scope without principal role;
          // fall back to authoritative full catalog sync.
          return undefined;
        }
        archived = false;
      }
    }

    const [isolation, lock, customTitle] = await Promise.all([
      journal.sessionIsolation(projected.id),
      journal.sessionPermissionLock(projected.id),
      journal.sessionTitle(projected.id),
    ]);
    projected = annotateSession(projected, isolation, lock, customTitle, archived);
  }

  if (deps.sessionSummaryProjector) {
    projected = await deps.sessionSummaryProjector.projectSession(projected.id, projected);
  } else {
    projected = await applyFallbackSummaryProjection(projected, journal);
  }

  return projected;
}

/**
 * Check whether a session record is currently visible according to `PierService` / `FederatedService`.
 */
export async function isCatalogSessionVisible(
  service: PierService,
  sessionId: string,
  cwd: string,
): Promise<boolean> {
  if (
    'visibleRecordAsync' in service &&
    typeof (service as { visibleRecordAsync?: (id: string, cwd: string) => Promise<boolean> })
      .visibleRecordAsync === 'function'
  ) {
    return (
      service as { visibleRecordAsync: (id: string, cwd: string) => Promise<boolean> }
    ).visibleRecordAsync(sessionId, cwd);
  }
  return service.visibleRecord(sessionId, cwd);
}
