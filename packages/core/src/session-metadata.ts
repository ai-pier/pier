import type { Session } from './index.ts';
export {
  extractSessionTitleFromPrompt,
  sanitizeDefaultSessionTitle,
  stripPierEnvelopes,
} from './session-title.ts';

/**
 * Returns true when the principal-scoped catalog row carries newer directory metadata
 * (title, customTitle, archived state, permission ceiling, or visibility) than the
 * currently loaded detail snapshot.
 */
export function hasCatalogSessionMetadataDrift(
  detailSession: Session | undefined,
  catalogSession: Session | undefined,
): boolean {
  if (!detailSession || !catalogSession || detailSession.id !== catalogSession.id) return false;
  return (
    detailSession.title !== catalogSession.title ||
    detailSession.customTitle !== catalogSession.customTitle ||
    Boolean(detailSession.archived) !== Boolean(catalogSession.archived) ||
    detailSession.maxPermissionMode !== catalogSession.maxPermissionMode ||
    detailSession.visibility !== catalogSession.visibility
  );
}

/**
 * Reconciles directory-authoritative session metadata from the principal-scoped catalog
 * onto an open detail session snapshot so renames, archives, and permission locks appear
 * immediately across main threads and side drawers without waiting for a detail refetch.
 *
 * Preserves the separate ownership boundaries of session-wide title overrides (`title`,
 * `customTitle`) and principal-scoped archive flags (`archived`).
 */
export function mergeCatalogSessionMetadata(
  detailSession: Session,
  catalogSession: Session | undefined,
): Session {
  if (!catalogSession || detailSession.id !== catalogSession.id) return detailSession;
  if (!hasCatalogSessionMetadataDrift(detailSession, catalogSession)) return detailSession;
  const next: Session = {
    ...detailSession,
    title: catalogSession.title,
  };
  if (catalogSession.customTitle !== undefined) next.customTitle = catalogSession.customTitle;
  else delete next.customTitle;
  if (catalogSession.archived !== undefined) next.archived = catalogSession.archived;
  else delete next.archived;
  if (catalogSession.maxPermissionMode !== undefined) {
    next.maxPermissionMode = catalogSession.maxPermissionMode;
  } else {
    delete next.maxPermissionMode;
  }
  if (catalogSession.visibility !== undefined) next.visibility = catalogSession.visibility;
  else delete next.visibility;
  return next;
}
