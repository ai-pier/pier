import type { Session } from '@ai-pier/core';
import type { SessionIsolationMetadata, SessionPermissionLock } from './journal.ts';

export function annotateSession(
  session: Session,
  meta?: SessionIsolationMetadata,
  lock?: SessionPermissionLock,
  customTitle?: string,
  archived?: boolean,
): Session {
  if (!meta && !lock && customTitle === undefined && !archived) return session;
  // A hub may restrict a node session further, but cannot undo the node's isolation.
  const visibility = session.visibility === 'hidden' ? 'hidden' : meta?.visibility;
  return {
    ...session,
    ...(visibility && { visibility }),
    ...(meta?.ephemeral && { ephemeral: true }),
    ...(archived && { archived: true }),
    ...(customTitle !== undefined && { title: customTitle, customTitle }),
    ...(lock && { maxPermissionMode: lock.maxPermissionMode }),
  };
}
