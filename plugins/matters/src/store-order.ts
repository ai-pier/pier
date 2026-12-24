import type { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { Matter } from './model.ts';
import { mapMatter } from './store-logic.ts';
import type { PostgresMattersTables } from './store-postgres-schema.ts';
import type { MatterRow } from './store-types.ts';

export const MATTER_FIXED_ORDER_SQL =
  'CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC, sort_order ASC, created_at ASC, id ASC';

export const MAX_REORDER_MATTERS = 500;

export function validateReorderMatterIds(rawIds: readonly string[]): string[] {
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new PierError('invalid_request', '请至少提供一个需要排序的事项 ID。', 400);
  }
  if (rawIds.length > MAX_REORDER_MATTERS) {
    throw new PierError(
      'invalid_request',
      `单次批量排序最多支持 ${MAX_REORDER_MATTERS} 个事项。`,
      400,
    );
  }
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of rawIds) {
    if (typeof raw !== 'string') {
      throw new PierError('invalid_request', '事项 ID 格式无效。', 400);
    }
    const id = raw.trim();
    if (!id) {
      throw new PierError('invalid_request', '事项 ID 不能为空。', 400);
    }
    if (seen.has(id)) {
      throw new PierError('invalid_request', '批量排序列表中存在重复的事项 ID。', 400);
    }
    seen.add(id);
    cleaned.push(id);
  }
  return cleaned;
}

export function reorderMattersSqlite(db: DatabaseSync, rawIds: readonly string[]): Matter[] {
  const matterIds = validateReorderMatterIds(rawIds);
  const idSet = new Set(matterIds);
  db.exec('BEGIN IMMEDIATE');
  try {
    const selectStmt = db.prepare('SELECT * FROM matters WHERE id = ?');
    const targetRows: MatterRow[] = [];
    for (const id of matterIds) {
      const row = selectStmt.get(id) as MatterRow | undefined;
      if (!row) {
        throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
      }
      targetRows.push(row);
    }
    const parentId = targetRows[0]!.parent_id;
    for (const row of targetRows) {
      if (row.parent_id !== parentId) {
        throw new PierError('invalid_request', '批量排序仅支持同一层级下的同级事项。', 400);
      }
    }

    const updateStmt = db.prepare('UPDATE matters SET sort_order = ? WHERE id = ?');
    for (let index = 0; index < matterIds.length; index += 1) {
      updateStmt.run(index, matterIds[index]!);
    }

    // Re-index any remaining already-ordered siblings in the same parent + owner scope so
    // explicit sort_order values never collide after a partial reorder.
    const firstOwner = targetRows[0]!.owner_id ?? null;
    const singleOwner = targetRows.every((row) => (row.owner_id ?? null) === firstOwner);
    const parentClause = parentId === null ? 'parent_id IS NULL' : 'parent_id = ?';
    const ownerClause = singleOwner
      ? firstOwner === null
        ? ' AND owner_id IS NULL'
        : ' AND owner_id = ?'
      : '';
    const params: string[] = [];
    if (parentId !== null) params.push(parentId);
    if (singleOwner && firstOwner !== null) params.push(firstOwner);

    const remainingOrdered = db
      .prepare(
        `SELECT id FROM matters WHERE ${parentClause}${ownerClause} AND sort_order IS NOT NULL ORDER BY sort_order ASC, created_at ASC, id ASC`,
      )
      .all(...params) as unknown as Array<{ id: string }>;

    let nextOrder = matterIds.length;
    for (const sibling of remainingOrdered) {
      if (idSet.has(sibling.id)) continue;
      updateStmt.run(nextOrder, sibling.id);
      nextOrder += 1;
    }

    const updated = matterIds.map((id) => mapMatter(selectStmt.get(id) as unknown as MatterRow));
    db.exec('COMMIT');
    return updated;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function reorderMattersPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  rawIds: readonly string[],
): Promise<Matter[]> {
  const matterIds = validateReorderMatterIds(rawIds);
  const idSet = new Set(matterIds);
  return db.transaction(async (tx) => {
    const res = await tx.query<MatterRow>(
      `SELECT * FROM ${tables.matters} WHERE id = ANY($1::text[]) FOR UPDATE`,
      [matterIds],
    );
    const rowById = new Map(res.rows.map((row) => [row.id, row]));
    const targetRows: MatterRow[] = [];
    for (const id of matterIds) {
      const row = rowById.get(id);
      if (!row) {
        throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
      }
      targetRows.push(row);
    }
    const parentId = targetRows[0]!.parent_id;
    for (const row of targetRows) {
      if (row.parent_id !== parentId) {
        throw new PierError('invalid_request', '批量排序仅支持同一层级下的同级事项。', 400);
      }
    }

    for (let index = 0; index < matterIds.length; index += 1) {
      await tx.query(`UPDATE ${tables.matters} SET sort_order = $1 WHERE id = $2`, [
        index,
        matterIds[index]!,
      ]);
    }

    const firstOwner = targetRows[0]!.owner_id ?? null;
    const singleOwner = targetRows.every((row) => (row.owner_id ?? null) === firstOwner);
    const clauses: string[] = [parentId === null ? 'parent_id IS NULL' : 'parent_id = $1'];
    const params: unknown[] = [];
    if (parentId !== null) params.push(parentId);
    if (singleOwner) {
      if (firstOwner === null) {
        clauses.push('owner_id IS NULL');
      } else {
        params.push(firstOwner);
        clauses.push(`owner_id = $${params.length}`);
      }
    }
    clauses.push('sort_order IS NOT NULL');

    const remainingRes = await tx.query<{ id: string }>(
      `SELECT id FROM ${tables.matters} WHERE ${clauses.join(' AND ')} ORDER BY sort_order ASC, created_at ASC, id ASC FOR UPDATE`,
      params,
    );
    let nextOrder = matterIds.length;
    for (const sibling of remainingRes.rows) {
      if (idSet.has(sibling.id)) continue;
      await tx.query(`UPDATE ${tables.matters} SET sort_order = $1 WHERE id = $2`, [
        nextOrder,
        sibling.id,
      ]);
      nextOrder += 1;
    }

    const updatedRes = await tx.query<MatterRow>(
      `SELECT * FROM ${tables.matters} WHERE id = ANY($1::text[])`,
      [matterIds],
    );
    const updatedById = new Map(updatedRes.rows.map((row) => [row.id, mapMatter(row)]));
    return matterIds.map((id) => updatedById.get(id)!);
  });
}
