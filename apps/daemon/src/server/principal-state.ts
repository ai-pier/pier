import type { FastifyInstance } from 'fastify';
import {
  PierError,
  type AttentionDismissalsSnapshot,
  type PrincipalStateSnapshot,
} from '@ai-pier/core';
import { normalizeReadCursorPrincipal } from '../storage/read-cursors.ts';
import type { JournalStorage } from '../storage/types.ts';
import type { ServerContext } from '../server.ts';

export async function readJournalAttentionState(
  journal: Pick<JournalStorage, 'attentionDismissals' | 'attentionDismissalState'>,
  scope = 'admin',
): Promise<AttentionDismissalsSnapshot> {
  if (typeof journal.attentionDismissalState === 'function') {
    return journal.attentionDismissalState(scope);
  }
  return {
    dismissals: await journal.attentionDismissals(scope),
    revision: 0,
  };
}

export function registerPrincipalStateRoutes(
  api: FastifyInstance,
  { journal, shareGrants, principals }: ServerContext,
) {
  api.get('/principal/state', async (req): Promise<PrincipalStateSnapshot> => {
    if (shareGrants.has(req)) {
      throw new PierError('share_scope_denied', '外部分享凭证无权访问个人状态快照。', 403);
    }
    const principal = principals.get(req);
    const principalId = normalizeReadCursorPrincipal(principal?.id);
    const [readCursors, attentionState] = await Promise.all([
      journal.readCursors ? journal.readCursors.get(principalId) : Promise.resolve({}),
      readJournalAttentionState(journal, principalId),
    ]);
    return {
      principalId,
      readCursors,
      attentionDismissals: attentionState.dismissals,
      attentionRevision: attentionState.revision,
      serverNow: new Date().toISOString(),
    };
  });
}
