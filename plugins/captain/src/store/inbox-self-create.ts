import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { UpsertSelfInboxItemInput, UpsertSelfInboxItemResult } from './contract.ts';
import { mapInboxRow, type RawInboxRow } from './mappers.ts';
import type { CaptainPgTables } from './migrations.ts';

function rollbackSqliteTransaction(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch (rollbackErr) {
    console.warn(
      '[pier.captain] SQLite self-inbox transaction rollback failed:',
      rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
    );
  }
}

/**
 * Atomically inserts a new Captain self-created inbox item (`sourceKind = 'captain'`),
 * or idempotently updates the active (`open` / `snoozed`) item matching `(captainId, dedupeKey)`.
 * Closed items (`dismissed`, `replied`, `archived`, etc.) are never resurrected.
 */
export function upsertSelfInboxItemSqlite(
  db: DatabaseSync,
  bumpRevision: () => number,
  input: UpsertSelfInboxItemInput,
): UpsertSelfInboxItemResult {
  const now = new Date().toISOString();
  const dedupeKey = input.dedupeKey?.trim() || null;
  const anchorTurnId = input.sourceTurnId?.trim() || null;
  const sourceMessageId = input.sourceMessageId?.trim() || null;
  const evidenceJson = JSON.stringify(input.evidence ?? []);
  const optionsJson = JSON.stringify(input.options ?? []);

  db.exec('BEGIN IMMEDIATE');
  let settled = false;
  try {
    if (dedupeKey) {
      const existing = db
        .prepare(
          `SELECT * FROM captain_inbox
           WHERE captain_id = ? AND dedupe_key = ? AND state IN ('open', 'snoozed')
           LIMIT 1`,
        )
        .get(input.captainId, dedupeKey) as RawInboxRow | undefined;

      if (existing) {
        const updated = db
          .prepare(
            `UPDATE captain_inbox
             SET matter_id = ?,
                 matter_title = ?,
                 session_id = ?,
                 session_title = ?,
                 anchor_turn_id = COALESCE(?, anchor_turn_id),
                 source_message_id = COALESCE(?, source_message_id),
                 priority = ?,
                 severity = ?,
                 question = ?,
                 why_needs_user = ?,
                 evidence_json = ?,
                 options_json = ?,
                 summary = ?,
                 version = version + 1,
                 updated_at = ?
             WHERE id = ? AND captain_id = ?
             RETURNING *`,
          )
          .get(
            input.matterId,
            input.matterTitle,
            input.sessionId,
            input.sessionTitle ?? null,
            anchorTurnId,
            sourceMessageId,
            input.priority,
            input.severity,
            input.question,
            input.whyNeedsUser ?? null,
            evidenceJson,
            optionsJson,
            input.summary,
            now,
            existing.id,
            input.captainId,
          ) as unknown as RawInboxRow;
        bumpRevision();
        db.exec('COMMIT');
        settled = true;
        return { item: mapInboxRow(updated), created: false, updated: true };
      }
    }

    const syntheticTurnId = `captain:${input.id}`;
    const inserted = db
      .prepare(
        `INSERT INTO captain_inbox (
           id, captain_id, owner_id, matter_id, matter_title, session_id, session_title,
           source_turn_id, anchor_turn_id, source_message_id, dedupe_key, event_cursor,
           bucket, priority, severity, source_kind, question, why_needs_user,
           evidence_json, options_json, triage_reason, verdict, summary, detail_ref,
           peer_source_session_id, state, snooze_until, reply_request_id, version,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'action_needed', ?, ?, 'captain', ?, ?, ?, ?, 'captain_self_created', 'decision', ?, NULL, NULL, 'open', NULL, NULL, 1, ?, ?)
         RETURNING *`,
      )
      .get(
        input.id,
        input.captainId,
        input.ownerId,
        input.matterId,
        input.matterTitle,
        input.sessionId,
        input.sessionTitle ?? null,
        syntheticTurnId,
        anchorTurnId,
        sourceMessageId,
        dedupeKey,
        input.priority,
        input.severity,
        input.question,
        input.whyNeedsUser ?? null,
        evidenceJson,
        optionsJson,
        input.summary,
        now,
        now,
      ) as unknown as RawInboxRow;

    bumpRevision();
    db.exec('COMMIT');
    settled = true;
    return { item: mapInboxRow(inserted), created: true, updated: false };
  } catch (err) {
    if (!settled) rollbackSqliteTransaction(db);
    throw err;
  }
}

export async function upsertSelfInboxItemPostgres(
  db: PluginPostgresDatabaseContext,
  tables: CaptainPgTables,
  bumpRevision: () => Promise<number>,
  input: UpsertSelfInboxItemInput,
): Promise<UpsertSelfInboxItemResult> {
  const now = new Date().toISOString();
  const dedupeKey = input.dedupeKey?.trim() || null;
  const anchorTurnId = input.sourceTurnId?.trim() || null;
  const sourceMessageId = input.sourceMessageId?.trim() || null;
  const evidenceJson = JSON.stringify(input.evidence ?? []);
  const optionsJson = JSON.stringify(input.options ?? []);
  const syntheticTurnId = `captain:${input.id}`;

  const result = await db.transaction(async (tx) => {
    if (dedupeKey) {
      const existing = await tx.query<RawInboxRow>(
        `SELECT * FROM ${tables.inbox}
         WHERE captain_id = $1 AND dedupe_key = $2 AND state IN ('open', 'snoozed')
         FOR UPDATE`,
        [input.captainId, dedupeKey],
      );
      if (existing.rows[0]) {
        const updated = await tx.query<RawInboxRow>(
          `UPDATE ${tables.inbox}
           SET matter_id = $1,
               matter_title = $2,
               session_id = $3,
               session_title = $4,
               anchor_turn_id = COALESCE($5, anchor_turn_id),
               source_message_id = COALESCE($6, source_message_id),
               priority = $7,
               severity = $8,
               question = $9,
               why_needs_user = $10,
               evidence_json = $11,
               options_json = $12,
               summary = $13,
               version = version + 1,
               updated_at = $14
           WHERE id = $15 AND captain_id = $16
           RETURNING *`,
          [
            input.matterId,
            input.matterTitle,
            input.sessionId,
            input.sessionTitle ?? null,
            anchorTurnId,
            sourceMessageId,
            input.priority,
            input.severity,
            input.question,
            input.whyNeedsUser ?? null,
            evidenceJson,
            optionsJson,
            input.summary,
            now,
            existing.rows[0].id,
            input.captainId,
          ],
        );
        return { item: mapInboxRow(updated.rows[0]!), created: false, updated: true };
      }

      const upserted = await tx.query<RawInboxRow>(
        `INSERT INTO ${tables.inbox} (
           id, captain_id, owner_id, matter_id, matter_title, session_id, session_title,
           source_turn_id, anchor_turn_id, source_message_id, dedupe_key, event_cursor,
           bucket, priority, severity, source_kind, question, why_needs_user,
           evidence_json, options_json, triage_reason, verdict, summary, detail_ref,
           peer_source_session_id, state, snooze_until, reply_request_id, version,
           created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, 'action_needed', $12, $13, 'captain', $14, $15, $16, $17, 'captain_self_created', 'decision', $18, NULL, NULL, 'open', NULL, NULL, 1, $19, $20)
         ON CONFLICT (captain_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND state IN ('open', 'snoozed')
         DO UPDATE SET
           matter_id = EXCLUDED.matter_id,
           matter_title = EXCLUDED.matter_title,
           session_id = EXCLUDED.session_id,
           session_title = EXCLUDED.session_title,
           anchor_turn_id = COALESCE(EXCLUDED.anchor_turn_id, ${tables.inbox}.anchor_turn_id),
           source_message_id = COALESCE(EXCLUDED.source_message_id, ${tables.inbox}.source_message_id),
           priority = EXCLUDED.priority,
           severity = EXCLUDED.severity,
           question = EXCLUDED.question,
           why_needs_user = EXCLUDED.why_needs_user,
           evidence_json = EXCLUDED.evidence_json,
           options_json = EXCLUDED.options_json,
           summary = EXCLUDED.summary,
           version = ${tables.inbox}.version + 1,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          input.id,
          input.captainId,
          input.ownerId,
          input.matterId,
          input.matterTitle,
          input.sessionId,
          input.sessionTitle ?? null,
          syntheticTurnId,
          anchorTurnId,
          sourceMessageId,
          dedupeKey,
          input.priority,
          input.severity,
          input.question,
          input.whyNeedsUser ?? null,
          evidenceJson,
          optionsJson,
          input.summary,
          now,
          now,
        ],
      );
      const row = upserted.rows[0]!;
      const wasCreated = row.id === input.id && Number(row.version) === 1;
      return { item: mapInboxRow(row), created: wasCreated, updated: !wasCreated };
    }

    const inserted = await tx.query<RawInboxRow>(
      `INSERT INTO ${tables.inbox} (
         id, captain_id, owner_id, matter_id, matter_title, session_id, session_title,
         source_turn_id, anchor_turn_id, source_message_id, dedupe_key, event_cursor,
         bucket, priority, severity, source_kind, question, why_needs_user,
         evidence_json, options_json, triage_reason, verdict, summary, detail_ref,
         peer_source_session_id, state, snooze_until, reply_request_id, version,
         created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, NULL, 'action_needed', $11, $12, 'captain', $13, $14, $15, $16, 'captain_self_created', 'decision', $17, NULL, NULL, 'open', NULL, NULL, 1, $18, $19)
       RETURNING *`,
      [
        input.id,
        input.captainId,
        input.ownerId,
        input.matterId,
        input.matterTitle,
        input.sessionId,
        input.sessionTitle ?? null,
        syntheticTurnId,
        anchorTurnId,
        sourceMessageId,
        input.priority,
        input.severity,
        input.question,
        input.whyNeedsUser ?? null,
        evidenceJson,
        optionsJson,
        input.summary,
        now,
        now,
      ],
    );
    return { item: mapInboxRow(inserted.rows[0]!), created: true, updated: false };
  });

  await bumpRevision();
  return result;
}
