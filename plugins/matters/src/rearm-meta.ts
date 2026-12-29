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

export const rearmMetaSchema = z.object({
  lastRearmRequestId: z.string().min(1).optional(),
  rearmedBaseRounds: z.int().nonnegative().optional(),
  handledRequestIds: z.array(z.string().min(1)).max(32).optional(),
  restorableAutoIdle: z
    .object({
      completedAt: z.string().min(1),
      previousWorkState: z.enum(['active', 'done', 'archived']).optional(),
    })
    .optional(),
  pendingReplyTurnId: z.string().min(1).optional(),
});
export type DelegationRearmMeta = z.infer<typeof rearmMetaSchema>;

export function appendHandledRequestIds(
  existing: readonly string[] | undefined,
  ids: readonly (string | undefined)[],
): string[] | undefined {
  const next = [...(existing ?? [])];
  for (const id of ids) {
    if (!id) continue;
    const idx = next.indexOf(id);
    if (idx !== -1) next.splice(idx, 1);
    next.push(id);
  }
  if (!next.length) return undefined;
  return next.slice(-32);
}

export function encodeRearmMeta(meta?: DelegationRearmMeta | null): string | null {
  if (!meta) return null;
  const handled = meta.handledRequestIds?.length ? meta.handledRequestIds.slice(-32) : undefined;
  const clean: DelegationRearmMeta = {
    ...(meta.lastRearmRequestId && { lastRearmRequestId: meta.lastRearmRequestId }),
    ...(meta.rearmedBaseRounds !== undefined && { rearmedBaseRounds: meta.rearmedBaseRounds }),
    ...(handled && { handledRequestIds: handled }),
    ...(meta.restorableAutoIdle && { restorableAutoIdle: meta.restorableAutoIdle }),
    ...(meta.pendingReplyTurnId && { pendingReplyTurnId: meta.pendingReplyTurnId }),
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
