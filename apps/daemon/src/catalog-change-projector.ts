import type { Session } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { DeviceHub } from './device-hub.ts';
import { parseRemote } from './device-hub.ts';
import { decorateRemoteSession } from './federated-catalog-merge.ts';
import { FederatedService } from './federated-service.ts';
import { annotateSession } from './session-annotations.ts';
import type { SessionSummaryProjector } from './server/session-summary-projector.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage } from './storage/types.ts';

export interface BoundCatalogProjectionDeps {
  hub?: DeviceHub;
  journal?: JournalStorage;
  sessionSummaryProjector: SessionSummaryProjector;
}

const projectionDepsByEvents = new WeakMap<EventStorage, BoundCatalogProjectionDeps>();

export function bindCatalogProjectionDeps(
  events: EventStorage,
  deps: BoundCatalogProjectionDeps,
): void {
  projectionDepsByEvents.set(events, deps);
}

export function unbindCatalogProjectionDeps(
  events: EventStorage,
  projector: SessionSummaryProjector,
): void {
  if (projectionDepsByEvents.get(events)?.sessionSummaryProjector === projector) {
    projectionDepsByEvents.delete(events);
  }
}

export function lookupCatalogProjectionDeps(
  events: EventStorage,
): BoundCatalogProjectionDeps | undefined {
  return projectionDepsByEvents.get(events);
}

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

/**
 * Single-source-of-truth per-session projection for incremental catalog deltas (HTTP & SSE).
 *
 * Mirrors the authoritative full catalog pipeline (`visibleRecord`/`visibleRecordAsync` ->
 * `FederatedCatalogMerger.merge` -> `decorateRemoteSession` -> `annotateCatalog` ->
 * `sessionSummaryProjector`) so every incremental `upsert` carries identical visibility,
 * `device`, permission ceiling, custom title, archive state, and summary metadata
 * (`model`/`effort`/`serviceTier`/`lastCompletedAt`/`queuedCount`/`activeTool`).
 *
 * Fails closed and returns `undefined` whenever any required authoritative projection fact
 * is missing or incomplete (missing `sessionSummaryProjector`, missing `journal`, invisible
 * record, or missing paired remote device), signaling the caller to fall back to full sync
 * without advancing client revision.
 */
export async function projectCatalogChangeSession(
  rawSession: Session,
  deps: CatalogChangeProjectorDeps,
): Promise<Session | undefined> {
  if (!deps.sessionSummaryProjector) return undefined;

  const federated = deps.service instanceof FederatedService ? deps.service : undefined;
  const hub = deps.hub ?? federated?.hub;
  const journal = deps.journal ?? federated?.journal;
  if (!journal) return undefined;

  const visible = await isCatalogSessionVisible(deps.service, rawSession.id, rawSession.cwd);
  if (!visible) return undefined;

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

  return deps.sessionSummaryProjector.projectSession(projected.id, projected);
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
