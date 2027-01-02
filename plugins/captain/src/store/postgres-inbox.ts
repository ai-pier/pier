import { randomUUID } from 'node:crypto';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type {
  CaptainInboxItem,
  CaptainInboxState,
  CaptainTriageQueueItem,
  CaptainTriageState,
  CaptainTriageVerdict,
} from '../model.ts';
import type {
  CreateInboxItemInput,
  FindRecentParentDecisionInput,
  ListInboxItemsFilter,
  OpenActionableInboxCountRow,
  ResolveInboxExternallyPatch,
  SupersedeOpenL1InboxInput,
  UpdateInboxStatePatch,
  UpsertSelfInboxItemInput,
  UpsertSelfInboxItemResult,
} from './contract.ts';
import { upsertSelfInboxItemPostgres } from './inbox-self-create.ts';
import { mapInboxRow, mapTriageRow, type RawInboxRow, type RawTriageRow } from './mappers.ts';
import type { CaptainPgTables } from './migrations.ts';

function escapeLikeLiteral(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export class PostgresCaptainInboxRepo {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly tables: CaptainPgTables;
  private readonly bumpRevision: () => Promise<number>;

  constructor(
    db: PluginPostgresDatabaseContext,
    tables: CaptainPgTables,
    bumpRevision: () => Promise<number>,
  ) {
    this.db = db;
    this.tables = tables;
    this.bumpRevision = bumpRevision;
  }

  async createInboxItem(
    input: CreateInboxItemInput,
  ): Promise<{ item: CaptainInboxItem; created: boolean }> {
    const existing = await this.db.query<RawInboxRow>(
      `SELECT * FROM ${this.tables.inbox}
       WHERE captain_id = $1 AND session_id = $2 AND source_turn_id = $3`,
      [input.captainId, input.sessionId, input.sourceTurnId],
    );
    if (existing.rows[0]) {
      return { item: mapInboxRow(existing.rows[0]), created: false };
    }

    const now = new Date().toISOString();
    const res = await this.db.query<RawInboxRow>(
      `INSERT INTO ${this.tables.inbox} (
         id, captain_id, owner_id, matter_id, matter_title, session_id, session_title,
         source_turn_id, event_cursor, bucket, priority, severity, source_kind,
         question, why_needs_user, evidence_json, options_json, triage_reason, verdict,
         summary, detail_ref, peer_source_session_id, state, snooze_until, reply_request_id,
         version, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, 'open', NULL, NULL, 1, $23, $24)
       ON CONFLICT (captain_id, session_id, source_turn_id) DO NOTHING
       RETURNING *`,
      [
        input.id,
        input.captainId,
        input.ownerId,
        input.matterId,
        input.matterTitle,
        input.sessionId,
        input.sessionTitle ?? null,
        input.sourceTurnId,
        input.eventCursor ?? null,
        input.bucket,
        input.priority,
        input.severity ?? null,
        input.sourceKind ?? null,
        input.question ?? null,
        input.whyNeedsUser ?? null,
        input.evidence ? JSON.stringify(input.evidence) : null,
        input.options ? JSON.stringify(input.options) : null,
        input.triageReason ?? null,
        input.verdict ?? null,
        input.summary,
        input.detailRef ?? null,
        input.peerSourceSessionId ?? null,
        now,
        now,
      ],
    );
    if (res.rows[0]) {
      await this.bumpRevision();
      return { item: mapInboxRow(res.rows[0]), created: true };
    }
    const raced = await this.db.query<RawInboxRow>(
      `SELECT * FROM ${this.tables.inbox}
       WHERE captain_id = $1 AND session_id = $2 AND source_turn_id = $3`,
      [input.captainId, input.sessionId, input.sourceTurnId],
    );
    return { item: mapInboxRow(raced.rows[0]!), created: false };
  }

  upsertSelfInboxItem(input: UpsertSelfInboxItemInput): Promise<UpsertSelfInboxItemResult> {
    return upsertSelfInboxItemPostgres(this.db, this.tables, this.bumpRevision, input);
  }

  async getInboxItem(id: string): Promise<CaptainInboxItem | undefined> {
    const res = await this.db.query<RawInboxRow>(
      `SELECT * FROM ${this.tables.inbox} WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapInboxRow(res.rows[0]) : undefined;
  }

  async listInboxItems(filter?: ListInboxItemsFilter): Promise<CaptainInboxItem[]> {
    if (filter?.states !== undefined && filter.states.length === 0) return [];
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.captainId) {
      params.push(filter.captainId);
      clauses.push(`captain_id = $${params.length}`);
    }
    if (filter?.ownerId) {
      params.push(filter.ownerId);
      clauses.push(`owner_id = $${params.length}`);
    }
    if (filter?.matterId) {
      params.push(filter.matterId);
      clauses.push(`matter_id = $${params.length}`);
    }
    if (filter?.sessionId) {
      params.push(filter.sessionId);
      clauses.push(`session_id = $${params.length}`);
    }
    if (filter?.peerSourceSessionId) {
      params.push(filter.peerSourceSessionId);
      clauses.push(`peer_source_session_id = $${params.length}`);
    }
    if (filter?.sourceKind) {
      params.push(filter.sourceKind);
      clauses.push(`source_kind = $${params.length}`);
    }
    if (filter?.state) {
      params.push(filter.state);
      clauses.push(`state = $${params.length}`);
    }
    if (filter?.states && filter.states.length > 0) {
      params.push([...filter.states]);
      clauses.push(`state = ANY($${params.length}::text[])`);
    }
    if (filter?.verdict) {
      params.push(filter.verdict);
      clauses.push(`verdict = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(1000, filter?.limit ?? 100));
    params.push(limit);
    const res = await this.db.query<RawInboxRow>(
      `SELECT * FROM ${this.tables.inbox} ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapInboxRow);
  }

  async countOpenActionableInboxBySession(filter: {
    captainId: string;
    ownerId: string;
  }): Promise<OpenActionableInboxCountRow[]> {
    const res = await this.db.query<{
      matter_id: string;
      session_id: string;
      cnt: string | number;
    }>(
      `SELECT matter_id, session_id, COUNT(*)::int AS cnt
       FROM ${this.tables.inbox}
       WHERE captain_id = $1 AND owner_id = $2
         AND state = 'open' AND verdict = 'decision'
         AND bucket NOT IN ('info', 'filtered')
       GROUP BY matter_id, session_id`,
      [filter.captainId, filter.ownerId],
    );
    return res.rows.map((r) => ({
      matterId: r.matter_id,
      sessionId: r.session_id,
      count: Number(r.cnt),
    }));
  }

  async listOpenInboxBySession(sessionId: string): Promise<CaptainInboxItem[]> {
    const res = await this.db.query<RawInboxRow>(
      `SELECT * FROM ${this.tables.inbox}
       WHERE session_id = $1 AND state = 'open'
       ORDER BY created_at DESC LIMIT 200`,
      [sessionId],
    );
    return res.rows.map(mapInboxRow);
  }

  async listOpenInboxByDelegation(delegationId: string): Promise<CaptainInboxItem[]> {
    const prefix = `escalation:${escapeLikeLiteral(delegationId)}:%`;
    const res = await this.db.query<RawInboxRow>(
      `SELECT * FROM ${this.tables.inbox}
       WHERE state = 'open' AND source_turn_id LIKE $1 ESCAPE '\\'
       ORDER BY created_at DESC LIMIT 200`,
      [prefix],
    );
    return res.rows.map(mapInboxRow);
  }

  async findInboxByReplyRequestId(
    captainId: string,
    replyRequestId: string,
    sessionId?: string,
  ): Promise<CaptainInboxItem | undefined> {
    const cid = captainId.trim();
    const reqId = replyRequestId.trim();
    if (!cid || !reqId) return undefined;
    const sid = sessionId?.trim();
    const res = sid
      ? await this.db.query<RawInboxRow>(
          `SELECT * FROM ${this.tables.inbox}
           WHERE captain_id = $1 AND reply_request_id = $2 AND session_id = $3
           ORDER BY updated_at DESC LIMIT 1`,
          [cid, reqId, sid],
        )
      : await this.db.query<RawInboxRow>(
          `SELECT * FROM ${this.tables.inbox}
           WHERE captain_id = $1 AND reply_request_id = $2
           ORDER BY updated_at DESC LIMIT 1`,
          [cid, reqId],
        );
    return res.rows[0] ? mapInboxRow(res.rows[0]) : undefined;
  }

  async findRecentParentDecisionByPeerSource(
    input: FindRecentParentDecisionInput,
  ): Promise<CaptainInboxItem | undefined> {
    const cid = input.captainId.trim();
    const peerSid = input.peerSourceSessionId.trim();
    if (!cid || !peerSid) return undefined;
    if (input.parentMatterIds !== undefined && input.parentMatterIds.length === 0) {
      return undefined;
    }

    const params: unknown[] = [cid, peerSid, input.sinceIso];
    let matterClause = '';
    if (input.parentMatterIds && input.parentMatterIds.length > 0) {
      const uniqueMatters = [
        ...new Set(input.parentMatterIds.map((m) => m.trim()).filter(Boolean)),
      ];
      if (uniqueMatters.length === 0) return undefined;
      params.push(uniqueMatters);
      matterClause = ` AND matter_id = ANY($${params.length}::text[])`;
    }

    const res = await this.db.query<RawInboxRow>(
      `SELECT * FROM ${this.tables.inbox}
       WHERE captain_id = $1
         AND peer_source_session_id = $2
         AND verdict = 'decision'
         AND state IN ('open', 'delegated', 'replied')
         AND created_at >= $3${matterClause}
       ORDER BY created_at DESC
       LIMIT 1`,
      params,
    );
    return res.rows[0] ? mapInboxRow(res.rows[0]) : undefined;
  }

  async supersedeOpenL1InboxBySessions(
    input: SupersedeOpenL1InboxInput,
  ): Promise<CaptainInboxItem[]> {
    const cid = input.captainId.trim();
    const sessions = [...new Set(input.sessionIds.map((s) => s.trim()).filter(Boolean))];
    if (!cid || sessions.length === 0) return [];

    const now = new Date().toISOString();
    const params: unknown[] = [
      input.supersededByItemId,
      input.closeReason,
      now,
      cid,
      sessions,
      input.sinceIso,
      input.supersededByItemId,
    ];
    let excludeClause = '';
    if (input.excludeItemId) {
      params.push(input.excludeItemId);
      excludeClause = ` AND id != $${params.length}`;
    }

    const res = await this.db.query<RawInboxRow>(
      `UPDATE ${this.tables.inbox}
       SET state = 'superseded',
           superseded_by_item_id = $1,
           close_reason = $2,
           version = version + 1,
           updated_at = $3
       WHERE captain_id = $4
         AND session_id = ANY($5::text[])
         AND state = 'open'
         AND reply_request_id IS NULL
         AND created_at >= $6
         AND source_kind = 'triage'
         AND source_turn_id NOT LIKE 'approval:%'
         AND source_turn_id NOT LIKE 'input:%'
         AND source_turn_id NOT LIKE 'escalation:%'
         AND id != $7${excludeClause}
       RETURNING *`,
      params,
    );
    if (res.rows.length > 0) {
      await this.bumpRevision();
    }
    return res.rows.map(mapInboxRow);
  }

  async resolveInboxExternally(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: ResolveInboxExternallyPatch,
  ): Promise<CaptainInboxItem | undefined> {
    const now = new Date().toISOString();
    const closeReason = patch.closeReason ?? patch.triageReason ?? null;
    const supersededBy = patch.supersededByItemId ?? null;
    const res = await this.db.query<RawInboxRow>(
      `UPDATE ${this.tables.inbox}
       SET state = $1,
           close_reason = $2,
           superseded_by_item_id = COALESCE($3, superseded_by_item_id),
           version = version + 1,
           updated_at = $4
       WHERE id = $5 AND captain_id = $6 AND state = 'open'
         AND version = $7 AND reply_request_id IS NULL
       RETURNING *`,
      [patch.state, closeReason, supersededBy, now, id, captainId, expectedVersion],
    );
    if (!res.rows[0]) return undefined;
    await this.bumpRevision();
    return mapInboxRow(res.rows[0]);
  }

  async claimInboxReply(
    id: string,
    captainId: string,
    expectedVersion: number,
    replyRequestId: string,
  ): Promise<CaptainInboxItem | undefined> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawInboxRow>(
      `UPDATE ${this.tables.inbox}
       SET reply_request_id = $1,
           version = version + 1,
           updated_at = $2
       WHERE id = $3 AND captain_id = $4 AND state = 'open' AND version = $5
         AND reply_request_id IS NULL
       RETURNING *`,
      [replyRequestId, now, id, captainId, expectedVersion],
    );
    if (!res.rows[0]) return undefined;
    await this.bumpRevision();
    return mapInboxRow(res.rows[0]);
  }

  async releaseInboxReplyClaim(
    id: string,
    captainId: string,
    expectedVersion: number,
    replyRequestId: string,
  ): Promise<CaptainInboxItem | undefined> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawInboxRow>(
      `UPDATE ${this.tables.inbox}
       SET reply_request_id = NULL,
           version = version + 1,
           updated_at = $1
       WHERE id = $2 AND captain_id = $3 AND state = 'open'
         AND version = $4 AND reply_request_id = $5
       RETURNING *`,
      [now, id, captainId, expectedVersion, replyRequestId],
    );
    if (!res.rows[0]) return undefined;
    await this.bumpRevision();
    return mapInboxRow(res.rows[0]);
  }

  async updateInboxState(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: UpdateInboxStatePatch,
  ): Promise<CaptainInboxItem | undefined> {
    const current = await this.getInboxItem(id);
    if (!current || current.captainId !== captainId || current.version !== expectedVersion) {
      return undefined;
    }
    const now = new Date().toISOString();
    const nextSnooze =
      patch.snoozeUntil === undefined ? (current.snoozeUntil ?? null) : patch.snoozeUntil;
    const nextReplyReq =
      patch.replyRequestId === undefined ? (current.replyRequestId ?? null) : patch.replyRequestId;
    const nextCloseReason =
      patch.closeReason === undefined ? (current.closeReason ?? null) : patch.closeReason;
    const nextSupersededBy =
      patch.supersededByItemId === undefined
        ? (current.supersededByItemId ?? null)
        : patch.supersededByItemId;
    const nextQuestion = patch.question === undefined ? (current.question ?? null) : patch.question;
    const res = await this.db.query<RawInboxRow>(
      `UPDATE ${this.tables.inbox}
       SET state = $1,
           snooze_until = $2,
           reply_request_id = $3,
           close_reason = $4,
           superseded_by_item_id = $5,
           question = $6,
           version = version + 1,
           updated_at = $7
       WHERE id = $8 AND captain_id = $9 AND version = $10
       RETURNING *`,
      [
        patch.state,
        nextSnooze,
        nextReplyReq,
        nextCloseReason,
        nextSupersededBy,
        nextQuestion,
        now,
        id,
        captainId,
        expectedVersion,
      ],
    );
    if (!res.rows[0]) return undefined;
    await this.bumpRevision();
    return mapInboxRow(res.rows[0]);
  }

  async enqueueTriage(
    captainId: string,
    itemId: string,
    availableAt: string,
  ): Promise<CaptainTriageQueueItem> {
    const now = new Date().toISOString();
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO ${this.tables.triageQueue} (
         id, captain_id, item_id, state, available_at, batch_id, claim_version, created_at, updated_at
       ) VALUES ($1, $2, $3, 'queued', $4, NULL, 1, $5, $6)
       ON CONFLICT (captain_id, item_id) DO NOTHING`,
      [id, captainId, itemId, availableAt, now, now],
    );
    const res = await this.db.query<RawTriageRow>(
      `SELECT * FROM ${this.tables.triageQueue} WHERE captain_id = $1 AND item_id = $2`,
      [captainId, itemId],
    );
    return mapTriageRow(res.rows[0]!);
  }

  async claimNextTriageBatch(
    captainId: string,
    nowIso: string,
    batchId: string,
    maxItems: number,
  ): Promise<CaptainTriageQueueItem[]> {
    const inflight = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM ${this.tables.triageQueue}
       WHERE captain_id = $1 AND state = 'claimed'`,
      [captainId],
    );
    if (Number(inflight.rows[0]?.cnt ?? 0) > 0) return [];

    const due = await this.db.query<RawTriageRow>(
      `SELECT * FROM ${this.tables.triageQueue}
       WHERE captain_id = $1 AND state = 'queued' AND available_at <= $2
       ORDER BY created_at ASC
       LIMIT $3`,
      [captainId, nowIso, Math.max(1, maxItems)],
    );
    if (!due.rows.length) return [];

    const claimed: CaptainTriageQueueItem[] = [];
    for (const row of due.rows) {
      const res = await this.db.query<RawTriageRow>(
        `UPDATE ${this.tables.triageQueue}
         SET state = 'claimed', batch_id = $1, claim_version = claim_version + 1, updated_at = $2
         WHERE id = $3 AND state = 'queued' AND claim_version = $4
         RETURNING *`,
        [batchId, nowIso, row.id, Number(row.claim_version)],
      );
      if (res.rows[0]) claimed.push(mapTriageRow(res.rows[0]));
    }
    return claimed;
  }

  async completeTriageBatch(
    batchId: string,
    state: Extract<CaptainTriageState, 'completed' | 'failed'>,
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.db.query(
      `UPDATE ${this.tables.triageQueue}
       SET state = $1, updated_at = $2
       WHERE batch_id = $3 AND state = 'claimed'`,
      [state, now, batchId],
    );
  }

  async listQueuedTriage(captainId?: string): Promise<CaptainTriageQueueItem[]> {
    const res = captainId
      ? await this.db.query<RawTriageRow>(
          `SELECT * FROM ${this.tables.triageQueue}
           WHERE captain_id = $1 AND state IN ('queued', 'claimed')
           ORDER BY created_at ASC`,
          [captainId],
        )
      : await this.db.query<RawTriageRow>(
          `SELECT * FROM ${this.tables.triageQueue}
           WHERE state IN ('queued', 'claimed')
           ORDER BY created_at ASC`,
        );
    return res.rows.map(mapTriageRow);
  }
}
