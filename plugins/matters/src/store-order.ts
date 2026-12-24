import { createHash } from 'node:crypto';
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

function advisoryLockKey(namespace: string, scope: string): string {
  const digest = createHash('sha256').update(`${namespace}:${scope}`).digest();
  return digest.readBigInt64BE(0).toString();
}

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

function assertSameSiblingScope(rows: readonly MatterRow[]): {
  parentId: string | null;
  ownerId: string | null;
} {
  const parentId = rows[0]!.parent_id;
  const ownerId = rows[0]!.owner_id ?? null;
  for (const row of rows) {
    if (row.parent_id !== parentId) {
      throw new PierError('invalid_request', '批量排序仅支持同一层级下的同级事项。', 400);
    }
    if ((row.owner_id ?? null) !== ownerId) {
      throw new PierError('invalid_request', '批量排序仅支持同一所属者的同级事项。', 400);
    }
  }
  return { parentId, ownerId };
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
    const { parentId, ownerId } = assertSameSiblingScope(targetRows);

    const updateStmt = db.prepare('UPDATE matters SET sort_order = ? WHERE id = ?');
    for (let index = 0; index < matterIds.length; index += 1) {
      updateStmt.run(index, matterIds[index]!);
    }

    // Re-index any remaining already-ordered siblings strictly within the same (parent_id, owner_id)
    // scope so explicit sort_order values never collide and other tenants are never touched.
    const parentClause = parentId === null ? 'parent_id IS NULL' : 'parent_id = ?';
    const ownerClause = ownerId === null ? 'owner_id IS NULL' : 'owner_id = ?';
    const params: string[] = [];
    if (parentId !== null) params.push(parentId);
    if (ownerId !== null) params.push(ownerId);

    const remainingOrdered = db
      .prepare(
        `SELECT id FROM matters WHERE ${parentClause} AND ${ownerClause} AND sort_order IS NOT NULL ORDER BY sort_order ASC, created_at ASC, id ASC`,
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
    // 1. Inspect target scope without locking so we can serialize per (schema, parent_id, owner_id).
    const probeRes = await tx.query<MatterRow>(
      `SELECT * FROM ${tables.matters} WHERE id = ANY($1::text[])`,
      [matterIds],
    );
    const probeById = new Map(probeRes.rows.map((row) => [row.id, row]));
    const probeRows: MatterRow[] = [];
    for (const id of matterIds) {
      const row = probeById.get(id);
      if (!row) {
        throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
      }
      probeRows.push(row);
    }
    const { parentId, ownerId } = assertSameSiblingScope(probeRows);

    // 2. Serialize concurrent reorders for this sibling scope (symmetric to SQLite BEGIN IMMEDIATE).
    const lockScope = `${tables.schema}:${parentId ?? '__root__'}:${ownerId ?? '__none__'}`;
    const lockKey = advisoryLockKey('ai-pier:plugin:matters:reorder', lockScope);
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);

    // 3. Re-read and lock targets in canonical id ASC order to prevent deadlocks & verify scope.
    const lockedRes = await tx.query<MatterRow>(
      `SELECT * FROM ${tables.matters} WHERE id = ANY($1::text[]) ORDER BY id ASC FOR UPDATE`,
      [matterIds],
    );
    const lockedById = new Map(lockedRes.rows.map((row) => [row.id, row]));
    const lockedRows: MatterRow[] = [];
    for (const id of matterIds) {
      const row = lockedById.get(id);
      if (!row) {
        throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
      }
      lockedRows.push(row);
    }
    const lockedScope = assertSameSiblingScope(lockedRows);
    if (lockedScope.parentId !== parentId || lockedScope.ownerId !== ownerId) {
      throw new PierError('invalid_request', '事项层级或所属关系已变更，请刷新后重试。', 409);
    }

    // 4. Lock remaining already-ordered siblings in canonical id ASC order, then re-index deterministically.
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (parentId === null) {
      clauses.push('parent_id IS NULL');
    } else {
      params.push(parentId);
      clauses.push(`parent_id = $${params.length}`);
    }
    if (ownerId === null) {
      clauses.push('owner_id IS NULL');
    } else {
      params.push(ownerId);
      clauses.push(`owner_id = $${params.length}`);
    }
    clauses.push('sort_order IS NOT NULL');

    const remainingRes = await tx.query<{
      id: string;
      sort_order: number | string;
      created_at: string;
    }>(
      `SELECT id, sort_order, created_at FROM ${tables.matters} WHERE ${clauses.join(' AND ')} ORDER BY id ASC FOR UPDATE`,
      params,
    );

    for (let index = 0; index < matterIds.length; index += 1) {
      await tx.query(`UPDATE ${tables.matters} SET sort_order = $1 WHERE id = $2`, [
        index,
        matterIds[index]!,
      ]);
    }

    const remainingOrdered = remainingRes.rows
      .filter((row) => !idSet.has(row.id))
      .sort((a, b) => {
        const diff = Number(a.sort_order) - Number(b.sort_order);
        if (diff !== 0) return diff;
        if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });

    let nextOrder = matterIds.length;
    for (const sibling of remainingOrdered) {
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
