import { randomUUID } from 'node:crypto';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import {
  matterLimits,
  type CreateMatterMemoryInput,
  type MatterMemoryEntry,
  type UpsertMatterMemoryInput,
} from './model.ts';
import { cleanMemoryKey, cleanRequired, mapMemory, memoryKeyCandidate } from './store-logic.ts';
import type { PostgresMattersTables } from './store-postgres-schema.ts';
import type { MatterMemoryStoreLike, MemoryRow } from './store-types.ts';

export class PostgresMatterMemoryStore implements MatterMemoryStoreLike {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly tables: PostgresMattersTables;

  constructor(db: PluginPostgresDatabaseContext, tables: PostgresMattersTables) {
    this.db = db;
    this.tables = tables;
  }

  async list(matterId: string): Promise<MatterMemoryEntry[]> {
    const res = await this.db.query<MemoryRow>(
      `SELECT * FROM ${this.tables.memory} WHERE matter_id = $1 ORDER BY updated_at DESC, key ASC`,
      [matterId],
    );
    return res.rows.map(mapMemory);
  }

  async create(matterId: string, input: CreateMatterMemoryInput): Promise<MatterMemoryEntry> {
    const title = cleanRequired(input.title, '记忆标题', matterLimits.memoryTitleChars);
    const content = cleanRequired(input.content, '记忆内容', matterLimits.memoryContentChars);
    const id = randomUUID();
    const now = new Date().toISOString();

    for (let index = 1; ; index++) {
      const { rows } = await this.db.query<MemoryRow>(
        `INSERT INTO ${this.tables.memory}(id,matter_id,key,title,content,updated_by,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(matter_id,key) DO NOTHING RETURNING *`,
        [
          id,
          matterId,
          memoryKeyCandidate(title, index),
          title,
          content,
          input.updatedBy?.trim() || null,
          now,
        ],
      );
      if (rows[0]) return mapMemory(rows[0]);
    }
  }

  async upsert(matterId: string, input: UpsertMatterMemoryInput): Promise<MatterMemoryEntry> {
    const key = cleanMemoryKey(input.key);
    const title = cleanRequired(input.title, '记忆标题', matterLimits.memoryTitleChars);
    const content = cleanRequired(input.content, '记忆内容', matterLimits.memoryContentChars);
    const now = new Date().toISOString();
    const id = randomUUID();
    const res = await this.db.query<MemoryRow>(
      `INSERT INTO ${this.tables.memory}
         (id, matter_id, key, title, content, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (matter_id, key) DO UPDATE SET
         title = EXCLUDED.title,
         content = EXCLUDED.content,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [id, matterId, key, title, content, input.updatedBy?.trim() || null, now],
    );
    return mapMemory(res.rows[0]);
  }

  async remove(matterId: string, key: string): Promise<boolean> {
    const res = await this.db.query(
      `DELETE FROM ${this.tables.memory} WHERE matter_id = $1 AND key = $2`,
      [matterId, key.trim().toLowerCase()],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async countByMatter(): Promise<Record<string, number>> {
    const res = await this.db.query<{ matter_id: string; cnt: string | number }>(
      `SELECT matter_id, COUNT(*) AS cnt FROM ${this.tables.memory} GROUP BY matter_id`,
    );
    const counts: Record<string, number> = {};
    for (const row of res.rows) counts[row.matter_id] = Number(row.cnt);
    return counts;
  }
}
