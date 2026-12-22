import type { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { clampCallbackBatchWindowMs } from './callback-batching.ts';
import {
  cleanContextPackContent,
  cleanContextPackRole,
  cleanContextPacks,
  mergeContextPacks,
} from './context-pack.ts';
import { normalizeDeliveryReceipt } from './delivery-receipt.ts';
import {
  matterLimits,
  matterSessionWorkStates,
  matterStatuses,
  type CreateMatterInput,
  type Matter,
  type MatterPolicy,
  type MatterSessionBinding,
  type UpdateMatterInput,
  type UpdateMatterSessionIndexInput,
} from './model.ts';
import {
  clampRounds,
  cleanDefaultPermissionMode,
  cleanOptional,
  cleanOptionalId,
  cleanRequired,
  cleanSessionTags,
  mapMatter,
} from './store-logic.ts';
import type { PostgresMattersTables } from './store-postgres-schema.ts';
import type { MatterRow } from './store-types.ts';

export function prepareCreateMatterValues(input: CreateMatterInput) {
  const title = cleanRequired(input.title, '事项标题', matterLimits.titleChars);
  const summary = cleanOptional(input.summary, '事项说明', matterLimits.summaryChars);
  const parentId = input.parentId ?? null;
  const ownerId = cleanOptionalId(input.ownerId, '事项所有者', 256) ?? null;
  const scopeKey = cleanOptionalId(input.scopeKey, '作用域标识', 128) ?? null;
  const defaultMaxAutoRounds = clampRounds(
    input.policy?.defaultMaxAutoRounds,
    matterLimits.defaultMaxAutoRounds,
  );
  const autoWakeSupervisors = input.policy?.autoWakeSupervisors ?? true;
  const defaultPermissionMode = cleanDefaultPermissionMode(
    input.policy?.defaultPermissionMode,
    undefined,
  );
  const callbackBatchWindowMs = clampCallbackBatchWindowMs(input.policy?.callbackBatchWindowMs, 0);
  const contextPacks = cleanContextPacks(input.contextPacks);
  return {
    title,
    summary,
    parentId,
    ownerId,
    scopeKey,
    defaultMaxAutoRounds,
    autoWakeSupervisors,
    defaultPermissionMode: defaultPermissionMode ?? null,
    callbackBatchWindowMs,
    contextPacksJson: contextPacks ? JSON.stringify(contextPacks) : null,
  };
}

export function prepareUpdateMatterValues(current: Matter, input: UpdateMatterInput) {
  const title =
    input.title !== undefined
      ? cleanRequired(input.title, '事项标题', matterLimits.titleChars)
      : current.title;
  const summary =
    input.summary !== undefined
      ? cleanOptional(input.summary, '事项说明', matterLimits.summaryChars)
      : current.summary;
  const parentId = input.parentId !== undefined ? input.parentId : current.parentId;
  const status = input.status ?? current.status;
  if (!matterStatuses.includes(status)) {
    throw new PierError('invalid_request', '事项状态无效。', 400);
  }
  const scopeKey =
    input.scopeKey !== undefined
      ? (cleanOptionalId(input.scopeKey, '作用域标识', 128) ?? null)
      : (current.scopeKey ?? null);
  const defaultPermissionMode = cleanDefaultPermissionMode(
    input.policy?.defaultPermissionMode,
    current.policy.defaultPermissionMode,
  );
  const callbackBatchWindowMs = clampCallbackBatchWindowMs(
    input.policy?.callbackBatchWindowMs,
    current.policy.callbackBatchWindowMs ?? 0,
  );
  const contextPacks = mergeContextPacks(current.contextPacks, input.contextPacks);
  const policy: MatterPolicy = {
    defaultMaxAutoRounds: clampRounds(
      input.policy?.defaultMaxAutoRounds,
      current.policy.defaultMaxAutoRounds,
    ),
    autoWakeSupervisors: input.policy?.autoWakeSupervisors ?? current.policy.autoWakeSupervisors,
    ...(defaultPermissionMode && { defaultPermissionMode }),
    ...(callbackBatchWindowMs > 0 && { callbackBatchWindowMs }),
  };
  return {
    title,
    summary,
    parentId,
    status,
    scopeKey,
    policy,
    callbackBatchWindowMs,
    contextPacksJson: contextPacks ? JSON.stringify(contextPacks) : null,
  };
}

export function prepareSessionIndexUpdateValues(
  binding: MatterSessionBinding,
  input: UpdateMatterSessionIndexInput,
) {
  const workState = input.workState === undefined ? binding.workState : input.workState;
  if (!matterSessionWorkStates.includes(workState)) {
    throw new PierError('invalid_request', '会话工作状态无效。', 400);
  }
  const summary =
    input.summary === undefined
      ? binding.summary
      : cleanOptional(input.summary ?? undefined, '会话摘要', matterLimits.sessionSummaryChars);
  const indexedBy =
    input.indexedBy === undefined
      ? binding.indexedBy
      : cleanRequired(input.indexedBy, '索引更新者', 200);
  const watermark =
    input.indexedSessionUpdatedAt === undefined
      ? binding.indexedSessionUpdatedAt
      : cleanRequired(input.indexedSessionUpdatedAt, '会话更新时间', 100);
  const tags = input.tags !== undefined ? cleanSessionTags(input.tags) : binding.tags;
  const receipt =
    input.receipt === undefined
      ? binding.receipt
      : input.receipt === null
        ? undefined
        : normalizeDeliveryReceipt(input.receipt);
  const delegationId =
    input.delegationId !== undefined
      ? cleanRequired(input.delegationId, '托管单 ID', 128)
      : undefined;
  return {
    workState,
    summary: summary || null,
    tagsJson: tags ? JSON.stringify(tags) : null,
    receiptJson: receipt ? JSON.stringify(receipt) : null,
    watermark: (summary && watermark) || null,
    indexedBy: indexedBy ?? null,
    delegationId,
  };
}

export function mutateContextPackSqlite(
  db: DatabaseSync,
  matterId: string,
  rawRole: string,
  rawContent: string | null,
): { matter: Matter; existed: boolean } {
  const role = cleanContextPackRole(rawRole);
  const content = rawContent === null ? null : cleanContextPackContent(rawContent);
  let existed = false;
  let updatedRow: MatterRow | undefined;
  db.exec('BEGIN IMMEDIATE');
  try {
    const curRow = db.prepare('SELECT * FROM matters WHERE id = ?').get(matterId) as
      | MatterRow
      | undefined;
    if (!curRow) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
    const current = mapMatter(curRow);
    existed = Boolean(current.contextPacks?.[role]);
    const nextPacks = mergeContextPacks(current.contextPacks, { [role]: content });
    updatedRow = db
      .prepare('UPDATE matters SET context_packs_json = ?, updated_at = ? WHERE id = ? RETURNING *')
      .get(
        nextPacks ? JSON.stringify(nextPacks) : null,
        new Date().toISOString(),
        matterId,
      ) as unknown as MatterRow;
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { matter: mapMatter(updatedRow), existed };
}

export async function mutateContextPackPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  matterId: string,
  rawRole: string,
  rawContent: string | null,
): Promise<{ matter: Matter; existed: boolean }> {
  const role = cleanContextPackRole(rawRole);
  const content = rawContent === null ? null : cleanContextPackContent(rawContent);
  return db.transaction(async (tx) => {
    const curRes = await tx.query<MatterRow>(
      `SELECT * FROM ${tables.matters} WHERE id = $1 FOR UPDATE`,
      [matterId],
    );
    if (!curRes.rows[0]) {
      throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
    }
    const current = mapMatter(curRes.rows[0]);
    const existed = Boolean(current.contextPacks?.[role]);
    const nextPacks = mergeContextPacks(current.contextPacks, { [role]: content });
    const res = await tx.query<MatterRow>(
      `UPDATE ${tables.matters} SET context_packs_json = $1, updated_at = $2 WHERE id = $3 RETURNING *`,
      [nextPacks ? JSON.stringify(nextPacks) : null, new Date().toISOString(), matterId],
    );
    return { matter: mapMatter(res.rows[0]), existed };
  });
}
