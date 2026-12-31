import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PierEvent } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { stripPoliteClosingQuestions } from '../inbox-rules.ts';
import type {
  CaptainDigestEntryKind,
  CaptainInboxItem,
  CaptainTriagePolicy,
  CaptainTriageVerdict,
} from '../model.ts';
import { sanitizeProjectionText } from '../redaction.ts';
import { runCaptainTriagePipeline, type TriageDecisionOutcome } from '../triage-pipeline.ts';
import { mapInboxRow, type RawInboxRow } from './mappers.ts';
import type { CaptainPgTables } from './migrations.ts';
import { mapTriagePolicyRow, type RawTriagePolicyRow } from './triage-mappers.ts';

export const DEFAULT_LEGACY_BACKFILL_BATCH_SIZE = 200;
export const DEFAULT_LEGACY_BACKFILL_MAX_BATCHES = 25;

export interface LegacyInboxBackfillOptions {
  batchSize?: number;
  maxBatches?: number;
}

export interface LegacyInboxBackfillResult {
  scanned: number;
  promotedToDecision: number;
  archivedToDigest: number;
  archivedSuperseded: number;
  skippedClaimed: number;
  hasMore: boolean;
}

type LegacyBackfillDecision =
  | {
      action: 'promote_decision';
      outcome: TriageDecisionOutcome;
      triageReason: string;
    }
  | {
      action: 'archive_digest' | 'archive_superseded';
      verdict: Extract<CaptainTriageVerdict, 'digest' | 'ignore'>;
      triageReason: string;
      digestTitle: string;
      digestSummary: string;
      digestKind: CaptainDigestEntryKind;
    };

function buildSyntheticBackfillEvent(item: CaptainInboxItem): PierEvent {
  const base = {
    cursor: item.eventCursor ?? 0,
    sessionId: item.sessionId,
    agent: 'captain',
    observedAt: item.createdAt,
  };
  if (item.sourceTurnId.startsWith('approval:')) {
    return { ...base, source: 'snapshot', type: 'approval.requested' };
  }
  if (item.sourceTurnId.startsWith('input:')) {
    return {
      ...base,
      source: 'snapshot',
      type: 'session.activity',
      activity: { state: 'waiting-input' },
    };
  }
  if (item.sourceTurnId.startsWith('escalation:')) {
    return { ...base, source: 'plugin', type: 'plugin.matters.matter.escalated' };
  }
  return { ...base, source: 'snapshot', type: 'turn.completed' };
}

export function evaluateLegacyInboxRow(params: {
  item: CaptainInboxItem;
  isLatestForSession: boolean;
  policies: readonly CaptainTriagePolicy[];
}): LegacyBackfillDecision {
  const { item, isLatestForSession, policies } = params;
  const title = sanitizeProjectionText(item.matterTitle, 80, '事项进展');

  if (!isLatestForSession) {
    const summary = sanitizeProjectionText(
      stripPoliteClosingQuestions(item.summary),
      280,
      `${title} 历史轮次已由后续进展取代。`,
    );
    return {
      action: 'archive_superseded',
      verdict: 'digest',
      triageReason: 'v2_backfill:superseded_turn',
      digestTitle: title,
      digestSummary: summary,
      digestKind: 'filtered',
    };
  }

  const outcome = runCaptainTriagePipeline({
    event: buildSyntheticBackfillEvent(item),
    captainId: item.captainId,
    matterId: item.matterId,
    matterTitle: item.matterTitle,
    sessionId: item.sessionId,
    sessionTitle: item.sessionTitle,
    assistantText: item.summary,
    policies,
  });

  if (outcome.verdict === 'decision') {
    return {
      action: 'promote_decision',
      outcome,
      triageReason: `v2_backfill:${outcome.triageReason}`,
    };
  }

  return {
    action: 'archive_digest',
    verdict: outcome.verdict,
    triageReason: `v2_backfill:${outcome.triageReason}`,
    digestTitle: outcome.title,
    digestSummary: outcome.summary,
    digestKind: outcome.kind,
  };
}

function normalizeBackfillBounds(options?: LegacyInboxBackfillOptions): {
  batchSize: number;
  maxBatches: number;
} {
  return {
    batchSize: Math.max(
      1,
      Math.min(500, Math.trunc(options?.batchSize ?? DEFAULT_LEGACY_BACKFILL_BATCH_SIZE)),
    ),
    maxBatches: Math.max(
      1,
      Math.min(200, Math.trunc(options?.maxBatches ?? DEFAULT_LEGACY_BACKFILL_MAX_BATCHES)),
    ),
  };
}

function emptyResult(skippedClaimed = 0, hasMore = false): LegacyInboxBackfillResult {
  return {
    scanned: 0,
    promotedToDecision: 0,
    archivedToDigest: 0,
    archivedSuperseded: 0,
    skippedClaimed,
    hasMore,
  };
}

function filterPoliciesForItem(
  ownerPolicies: readonly CaptainTriagePolicy[],
  item: CaptainInboxItem,
): CaptainTriagePolicy[] {
  return ownerPolicies.filter(
    (p) =>
      (!p.captainId || p.captainId === item.captainId) &&
      (!p.matterId || p.matterId === item.matterId),
  );
}

/**
 * Idempotent, bounded L0/L1 backfill for legacy v1 `captain_inbox` rows (`state = 'open'`
 * and `verdict IS NULL`) in SQLite. Routine progress/completion updates and superseded
 * earlier turns are losslessly archived to `captain_digest_archive` (`seen = 1`), while
 * genuine latest-turn decisions are promoted in place with structured v2 decision fields.
 */
export function backfillSqliteLegacyUntriagedInbox(
  db: DatabaseSync,
  bumpRevision: () => number,
  options?: LegacyInboxBackfillOptions,
): LegacyInboxBackfillResult {
  const skippedClaimed = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM captain_inbox
           WHERE state = 'open' AND verdict IS NULL AND reply_request_id IS NOT NULL`,
        )
        .get() as { cnt?: number } | undefined
    )?.cnt ?? 0,
  );
  const hasCandidate = db
    .prepare(
      `SELECT 1 FROM captain_inbox
       WHERE state = 'open' AND verdict IS NULL AND reply_request_id IS NULL
       LIMIT 1`,
    )
    .get();
  if (!hasCandidate) {
    return emptyResult(skippedClaimed, false);
  }

  const { batchSize, maxBatches } = normalizeBackfillBounds(options);
  const result = emptyResult(skippedClaimed, false);
  const policyCache = new Map<string, CaptainTriagePolicy[]>();

  const loadOwnerPolicies = (ownerId: string): CaptainTriagePolicy[] => {
    let cached = policyCache.get(ownerId);
    if (!cached) {
      const rows = db
        .prepare(
          `SELECT * FROM captain_triage_policies
           WHERE owner_subject = ?
           ORDER BY created_at DESC, id DESC`,
        )
        .all(ownerId) as unknown as RawTriagePolicyRow[];
      cached = rows.map(mapTriagePolicyRow);
      policyCache.set(ownerId, cached);
    }
    return cached;
  };

  const selectBatchStmt = db.prepare(
    `SELECT * FROM captain_inbox
     WHERE state = 'open' AND verdict IS NULL AND reply_request_id IS NULL
     ORDER BY created_at ASC, id ASC
     LIMIT ?`,
  );
  const latestTurnStmt = db.prepare(
    `SELECT id FROM captain_inbox
     WHERE captain_id = ? AND session_id = ?
     ORDER BY created_at DESC, COALESCE(event_cursor, -1) DESC, id DESC
     LIMIT 1`,
  );
  const promoteStmt = db.prepare(
    `UPDATE captain_inbox
     SET bucket = ?, priority = ?, severity = ?, source_kind = ?,
         question = ?, why_needs_user = ?, evidence_json = ?, options_json = ?,
         triage_reason = ?, verdict = 'decision',
         version = version + 1, updated_at = ?
     WHERE id = ? AND state = 'open' AND verdict IS NULL AND reply_request_id IS NULL`,
  );
  const archiveStmt = db.prepare(
    `UPDATE captain_inbox
     SET state = 'archived', verdict = ?, triage_reason = ?,
         version = version + 1, updated_at = ?
     WHERE id = ? AND state = 'open' AND verdict IS NULL AND reply_request_id IS NULL`,
  );
  const insertDigestStmt = db.prepare(
    `INSERT OR IGNORE INTO captain_digest_archive (
       id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
       title, summary, kind, needs_look, seen, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`,
  );

  let totalMutated = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rows = selectBatchStmt.all(batchSize) as unknown as RawInboxRow[];
    if (rows.length === 0) break;

    const latestBySession = new Map<string, string>();
    const now = new Date().toISOString();
    let batchMutated = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const raw of rows) {
        const item = mapInboxRow(raw);
        const sessionKey = `${item.captainId}\0${item.sessionId}`;
        let latestId = latestBySession.get(sessionKey);
        if (latestId === undefined) {
          const latestRow = latestTurnStmt.get(item.captainId, item.sessionId) as
            | { id?: string }
            | undefined;
          latestId = latestRow?.id ?? item.id;
          latestBySession.set(sessionKey, latestId);
        }

        const decision = evaluateLegacyInboxRow({
          item,
          isLatestForSession: latestId === item.id,
          policies: filterPoliciesForItem(loadOwnerPolicies(item.ownerId), item),
        });
        result.scanned += 1;

        if (decision.action === 'promote_decision') {
          const { outcome } = decision;
          const res = promoteStmt.run(
            outcome.bucket,
            outcome.priority,
            outcome.severity,
            outcome.sourceKind,
            outcome.question,
            outcome.whyNeedsUser,
            JSON.stringify(outcome.evidence),
            JSON.stringify(outcome.options),
            decision.triageReason,
            now,
            item.id,
          );
          if (Number(res.changes) === 1) {
            result.promotedToDecision += 1;
            batchMutated += 1;
          }
          continue;
        }

        const res = archiveStmt.run(decision.verdict, decision.triageReason, now, item.id);
        if (Number(res.changes) === 1) {
          if (decision.action === 'archive_superseded') result.archivedSuperseded += 1;
          else result.archivedToDigest += 1;
          batchMutated += 1;
          insertDigestStmt.run(
            randomUUID(),
            item.captainId,
            item.ownerId,
            item.matterId,
            item.matterTitle,
            item.sessionId,
            item.sourceTurnId,
            decision.digestTitle,
            decision.digestSummary,
            decision.digestKind,
            item.createdAt,
          );
        }
      }
      if (batchMutated > 0) bumpRevision();
      db.exec('COMMIT');
      totalMutated += batchMutated;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    if (rows.length < batchSize) break;
  }

  result.hasMore = Boolean(
    db
      .prepare(
        `SELECT 1 FROM captain_inbox
         WHERE state = 'open' AND verdict IS NULL AND reply_request_id IS NULL
         LIMIT 1`,
      )
      .get(),
  );

  if (result.scanned > 0 || totalMutated > 0) {
    console.info('[pier.captain] Legacy inbox backfill completed:', JSON.stringify(result));
  }
  return result;
}

/**
 * Symmetric PostgreSQL L0/L1 backfill for legacy v1 `pier_captain_inbox` rows.
 * Uses `FOR UPDATE SKIP LOCKED` + conditional `WHERE verdict IS NULL` updates so
 * concurrent multi-instance startups remain strictly idempotent and race-free.
 */
export async function backfillPostgresLegacyUntriagedInbox(
  db: PluginPostgresDatabaseContext,
  tables: CaptainPgTables,
  bumpRevision: () => Promise<number>,
  options?: LegacyInboxBackfillOptions,
): Promise<LegacyInboxBackfillResult> {
  const skippedRes = await db.query<{ cnt: string | number }>(
    `SELECT COUNT(*) AS cnt FROM ${tables.inbox}
     WHERE state = 'open' AND verdict IS NULL AND reply_request_id IS NOT NULL`,
  );
  const skippedClaimed = Number(skippedRes.rows[0]?.cnt ?? 0);

  const probeRes = await db.query<{ ok: number }>(
    `SELECT 1 AS ok FROM ${tables.inbox}
     WHERE state = 'open' AND verdict IS NULL AND reply_request_id IS NULL
     LIMIT 1`,
  );
  if (probeRes.rows.length === 0) {
    return emptyResult(skippedClaimed, false);
  }

  const { batchSize, maxBatches } = normalizeBackfillBounds(options);
  const result = emptyResult(skippedClaimed, false);
  const policyCache = new Map<string, CaptainTriagePolicy[]>();

  let totalMutated = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    let fetchedCount = 0;
    let batchMutated = 0;

    await db.transaction(async (tx) => {
      const batchRes = await tx.query<RawInboxRow>(
        `SELECT * FROM ${tables.inbox}
         WHERE state = 'open' AND verdict IS NULL AND reply_request_id IS NULL
         ORDER BY created_at ASC, id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [batchSize],
      );
      fetchedCount = batchRes.rows.length;
      if (fetchedCount === 0) return;

      const latestBySession = new Map<string, string>();
      const now = new Date().toISOString();

      for (const raw of batchRes.rows) {
        const item = mapInboxRow(raw);
        let ownerPolicies = policyCache.get(item.ownerId);
        if (!ownerPolicies) {
          const polRes = await tx.query<RawTriagePolicyRow>(
            `SELECT * FROM ${tables.triagePolicies}
             WHERE owner_subject = $1
             ORDER BY created_at DESC, id DESC`,
            [item.ownerId],
          );
          ownerPolicies = polRes.rows.map(mapTriagePolicyRow);
          policyCache.set(item.ownerId, ownerPolicies);
        }

        const sessionKey = `${item.captainId}\0${item.sessionId}`;
        let latestId = latestBySession.get(sessionKey);
        if (latestId === undefined) {
          const latestRes = await tx.query<{ id: string }>(
            `SELECT id FROM ${tables.inbox}
             WHERE captain_id = $1 AND session_id = $2
             ORDER BY created_at DESC, COALESCE(event_cursor, -1) DESC, id DESC
             LIMIT 1`,
            [item.captainId, item.sessionId],
          );
          latestId = latestRes.rows[0]?.id ?? item.id;
          latestBySession.set(sessionKey, latestId);
        }

        const decision = evaluateLegacyInboxRow({
          item,
          isLatestForSession: latestId === item.id,
          policies: filterPoliciesForItem(ownerPolicies, item),
        });
        result.scanned += 1;

        if (decision.action === 'promote_decision') {
          const { outcome } = decision;
          const res = await tx.query(
            `UPDATE ${tables.inbox}
             SET bucket = $1, priority = $2, severity = $3, source_kind = $4,
                 question = $5, why_needs_user = $6, evidence_json = $7, options_json = $8,
                 triage_reason = $9, verdict = 'decision',
                 version = version + 1, updated_at = $10
             WHERE id = $11 AND state = 'open' AND verdict IS NULL AND reply_request_id IS NULL`,
            [
              outcome.bucket,
              outcome.priority,
              outcome.severity,
              outcome.sourceKind,
              outcome.question,
              outcome.whyNeedsUser,
              JSON.stringify(outcome.evidence),
              JSON.stringify(outcome.options),
              decision.triageReason,
              now,
              item.id,
            ],
          );
          if ((res.rowCount ?? 0) === 1) {
            result.promotedToDecision += 1;
            batchMutated += 1;
          }
          continue;
        }

        const res = await tx.query(
          `UPDATE ${tables.inbox}
           SET state = 'archived', verdict = $1, triage_reason = $2,
               version = version + 1, updated_at = $3
           WHERE id = $4 AND state = 'open' AND verdict IS NULL AND reply_request_id IS NULL`,
          [decision.verdict, decision.triageReason, now, item.id],
        );
        if ((res.rowCount ?? 0) === 1) {
          if (decision.action === 'archive_superseded') result.archivedSuperseded += 1;
          else result.archivedToDigest += 1;
          batchMutated += 1;
          await tx.query(
            `INSERT INTO ${tables.digestArchive} (
               id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
               title, summary, kind, needs_look, seen, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE, TRUE, $11)
             ON CONFLICT (captain_id, session_id, source_turn_id)
               WHERE session_id IS NOT NULL AND source_turn_id IS NOT NULL
               DO NOTHING`,
            [
              randomUUID(),
              item.captainId,
              item.ownerId,
              item.matterId,
              item.matterTitle,
              item.sessionId,
              item.sourceTurnId,
              decision.digestTitle,
              decision.digestSummary,
              decision.digestKind,
              item.createdAt,
            ],
          );
        }
      }
    });

    if (batchMutated > 0) {
      await bumpRevision();
      totalMutated += batchMutated;
    }
    if (fetchedCount < batchSize) break;
  }

  const remainingRes = await db.query<{ ok: number }>(
    `SELECT 1 AS ok FROM ${tables.inbox}
     WHERE state = 'open' AND verdict IS NULL AND reply_request_id IS NULL
     LIMIT 1`,
  );
  result.hasMore = remainingRes.rows.length > 0;

  if (result.scanned > 0 || totalMutated > 0) {
    console.info('[pier.captain] Legacy inbox backfill completed:', JSON.stringify(result));
  }
  return result;
}
