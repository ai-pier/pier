import { z } from 'zod';

export const delegationCloseReasons = [
  'auto_idle',
  'explicit',
  'session_archived',
  'session_marked_done',
  'session_unassigned',
] as const;
export type DelegationCloseReason = (typeof delegationCloseReasons)[number];
export const closeReasonSchema = z.enum(delegationCloseReasons);

export const MAX_ANCHORED_REPLY_CHARS = 8000;

export const rearmMetaSchema = z.object({
  lastRearmRequestId: z.string().min(1).optional(),
  rearmedBaseRounds: z.int().nonnegative().optional(),
  // Retained read-only for backward compatibility with rows written before the dedicated
  // `matter_delegation_handled_requests` table existed; new writes persist in that table.
  handledRequestIds: z.array(z.string().min(1)).max(32).optional(),
  restorableAutoIdle: z
    .object({
      completedAt: z.string().min(1),
      previousWorkState: z.enum(['active', 'done', 'archived']).optional(),
    })
    .optional(),
  pendingReplyTurnId: z.string().min(1).optional(),
  lastDeliveredReplyId: z.string().min(1).optional(),
  anchoredReply: z
    .object({
      id: z.string().min(1),
      text: z.string().min(1),
      afterReplyId: z.string().min(1).optional(),
    })
    .optional(),
});
export type DelegationRearmMeta = z.infer<typeof rearmMetaSchema>;

export function encodeRearmMeta(meta?: DelegationRearmMeta | null): string | null {
  if (!meta) return null;
  const clean: DelegationRearmMeta = {
    ...(meta.lastRearmRequestId && { lastRearmRequestId: meta.lastRearmRequestId }),
    ...(meta.rearmedBaseRounds !== undefined && { rearmedBaseRounds: meta.rearmedBaseRounds }),
    ...(meta.restorableAutoIdle && { restorableAutoIdle: meta.restorableAutoIdle }),
    ...(meta.pendingReplyTurnId && { pendingReplyTurnId: meta.pendingReplyTurnId }),
    ...(meta.lastDeliveredReplyId && { lastDeliveredReplyId: meta.lastDeliveredReplyId }),
    ...(meta.anchoredReply && {
      anchoredReply: {
        id: meta.anchoredReply.id,
        text: meta.anchoredReply.text.slice(0, MAX_ANCHORED_REPLY_CHARS),
        ...(meta.anchoredReply.afterReplyId && {
          afterReplyId: meta.anchoredReply.afterReplyId,
        }),
      },
    }),
  };
  return Object.keys(clean).length ? JSON.stringify(clean) : null;
}

export function parseRearmMeta(raw: string | null | undefined): DelegationRearmMeta | undefined {
  if (!raw) return undefined;
  try {
    const parsed = rearmMetaSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extracts legacy `handledRequestIds` stored inside `rearm_meta_json` prior to the
 * dedicated `matter_delegation_handled_requests` table so startup migrations can
 * idempotently backfill them without losing replay protection.
 */
export function extractLegacyHandledRequestIds(raw: string | null | undefined): string[] {
  const parsed = parseRearmMeta(raw);
  if (!parsed?.handledRequestIds?.length) return [];
  return [...new Set(parsed.handledRequestIds.filter((id) => id.length > 0))];
}
