import { PierError } from '@ai-pier/core';
import { buildArchivePolicyInput } from './delegate-prompt.ts';
import {
  recordInboxArchiveLedger,
  recordInboxDismissLedger,
  recordInboxSnoozeLedger,
} from './digest-ledger.ts';
import type { CaptainInboxItem, CaptainTriagePolicy } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import type { CaptainStore } from './store/contract.ts';

export type EmitInboxUpdatedFn = (
  ownerId: string,
  item: CaptainInboxItem,
  options?: { sessionId?: string; extra?: Record<string, unknown> },
) => Promise<void>;

export interface ArchiveInboxDigestInput {
  ownerId: string;
  item: CaptainInboxItem;
  expectedVersion: number;
  learnScope: 'none' | 'matter' | 'category';
  actor?: 'user' | 'captain';
  reason?: string;
  closeReason?: string;
  note?: string;
  extraEvent?: Record<string, unknown>;
}

export async function archiveInboxItemToDigest(
  store: CaptainStore,
  emitInboxUpdated: EmitInboxUpdatedFn,
  input: ArchiveInboxDigestInput,
): Promise<{ item: CaptainInboxItem; policy?: CaptainTriagePolicy }> {
  const {
    ownerId,
    item,
    expectedVersion,
    learnScope,
    actor = 'user',
    reason,
    closeReason,
    extraEvent,
  } = input;
  let policy: CaptainTriagePolicy | undefined;
  if (learnScope === 'matter' || learnScope === 'category') {
    const created = await store.createTriagePolicy(
      buildArchivePolicyInput({ ownerId, item, learnScope, note: input.note }),
    );
    policy = created.policy;
  }

  const archived = await store.updateInboxState(item.id, item.captainId, expectedVersion, {
    state: 'archived',
    replyRequestId: null,
    ...(closeReason !== undefined && { closeReason }),
  });
  if (!archived) throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);

  await recordInboxArchiveLedger({
    store,
    ownerId,
    item: archived,
    actor,
    filtered: Boolean(policy),
    reason,
    policyNote: policy?.note,
  });
  await emitInboxUpdated(ownerId, archived, {
    sessionId: item.sessionId,
    extra: { ...extraEvent, ...(policy && { policyId: policy.id }) },
  });
  return { item: archived, ...(policy && { policy }) };
}

export async function snoozeInboxItemForOwner(
  store: CaptainStore,
  emitInboxUpdated: EmitInboxUpdatedFn,
  ownerId: string,
  existing: CaptainInboxItem,
  input: { until?: string; durationMinutes?: number; expectedVersion: number },
): Promise<CaptainInboxItem> {
  const snoozeUntil =
    input.until ?? new Date(Date.now() + (input.durationMinutes ?? 60) * 60_000).toISOString();
  const updated = await store.updateInboxState(
    existing.id,
    existing.captainId,
    input.expectedVersion,
    { state: 'snoozed', snoozeUntil },
  );
  if (!updated) throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);
  await recordInboxSnoozeLedger({ store, ownerId, item: updated, actor: 'user', snoozeUntil });
  await emitInboxUpdated(ownerId, updated);
  return updated;
}

export async function dismissInboxItemForOwner(
  store: CaptainStore,
  emitInboxUpdated: EmitInboxUpdatedFn,
  ownerId: string,
  existing: CaptainInboxItem,
  expectedVersion?: number,
  reason?: string,
): Promise<CaptainInboxItem> {
  const cleanReason = reason?.trim()
    ? `user_dismiss:${sanitizeProjectionText(reason, 200, 'dismissed')}`
    : undefined;
  const updated = await store.updateInboxState(
    existing.id,
    existing.captainId,
    expectedVersion ?? existing.version,
    { state: 'dismissed', ...(cleanReason && { closeReason: cleanReason }) },
  );
  if (!updated) throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);
  await recordInboxDismissLedger({ store, ownerId, item: updated, actor: 'user', reason });
  await emitInboxUpdated(ownerId, updated);
  return updated;
}
