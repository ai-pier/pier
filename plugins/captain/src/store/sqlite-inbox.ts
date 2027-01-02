import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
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
import { upsertSelfInboxItemSqlite } from './inbox-self-create.ts';
import { mapInboxRow, mapTriageRow, type RawInboxRow, type RawTriageRow } from './mappers.ts';

function escapeLikeLiteral(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export class SqliteCaptainInboxRepo {
  private readonly db: DatabaseSync;
  private readonly bumpRevision: () => number;

  constructor(db: DatabaseSync, bumpRevision: () => number) {
    this.db = db;
    this.bumpRevision = bumpRevision;
  }

  createInboxItem(input: CreateInboxItemInput): { item: CaptainInboxItem; created: boolean } {
    const existing = this.db
      .prepare(
        `SELECT * FROM captain_inbox
         WHERE captain_id = ? AND session_id = ? AND source_turn_id = ?`,
      )
      .get(input.captainId, input.sessionId, input.sourceTurnId) as RawInboxRow | undefined;
    if (existing) {
      return { item: mapInboxRow(existing), created: false };
    }

    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO captain_inbox (
           id, captain_id, owner_id, matter_id, matter_title, session_id, session_title,
           source_turn_id, event_cursor, bucket, priority, severity, source_kind,
           question, why_needs_user, evidence_json, options_json, triage_reason, verdict,
           summary, detail_ref, peer_source_session_id, state, snooze_until, reply_request_id,
           version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, 1, ?, ?)`,
      )
      .run(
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
      );
    if (Number(res.changes) > 0) {
      this.bumpRevision();
      return { item: this.getInboxItem(input.id)!, created: true };
    }
    const raced = this.db
      .prepare(
        `SELECT * FROM captain_inbox
         WHERE captain_id = ? AND session_id = ? AND source_turn_id = ?`,
      )
      .get(input.captainId, input.sessionId, input.sourceTurnId) as unknown as RawInboxRow;
    return { item: mapInboxRow(raced), created: false };
  }

  upsertSelfInboxItem(input: UpsertSelfInboxItemInput): UpsertSelfInboxItemResult {
    return upsertSelfInboxItemSqlite(this.db, this.bumpRevision, input);
  }

  getInboxItem(id: string): CaptainInboxItem | undefined {
    const row = this.db.prepare('SELECT * FROM captain_inbox WHERE id = ?').get(id) as
      | RawInboxRow
      | undefined;
    return row ? mapInboxRow(row) : undefined;
  }

  listInboxItems(filter?: ListInboxItemsFilter): CaptainInboxItem[] {
    if (filter?.states !== undefined && filter.states.length === 0) return [];
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.captainId) {
      clauses.push('captain_id = ?');
      params.push(filter.captainId);
    }
    if (filter?.ownerId) {
      clauses.push('owner_id = ?');
      params.push(filter.ownerId);
    }
    if (filter?.matterId) {
      clauses.push('matter_id = ?');
      params.push(filter.matterId);
    }
    if (filter?.sessionId) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter?.peerSourceSessionId) {
      clauses.push('peer_source_session_id = ?');
      params.push(filter.peerSourceSessionId);
    }
    if (filter?.sourceKind) {
      clauses.push('source_kind = ?');
      params.push(filter.sourceKind);
    }
    if (filter?.state) {
      clauses.push('state = ?');
      params.push(filter.state);
    }
    if (filter?.states && filter.states.length > 0) {
      const placeholders = filter.states.map(() => '?').join(', ');
      clauses.push(`state IN (${placeholders})`);
      params.push(...filter.states);
    }
    if (filter?.verdict) {
      clauses.push('verdict = ?');
      params.push(filter.verdict);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(1000, filter?.limit ?? 100));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM captain_inbox ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as RawInboxRow[];
    return rows.map(mapInboxRow);
  }

  countOpenActionableInboxBySession(filter: {
    captainId: string;
    ownerId: string;
  }): OpenActionableInboxCountRow[] {
    const rows = this.db
      .prepare(
        `SELECT matter_id, session_id, COUNT(*) AS cnt
         FROM captain_inbox
         WHERE captain_id = ? AND owner_id = ?
           AND state = 'open' AND verdict = 'decision'
           AND bucket NOT IN ('info', 'filtered')
         GROUP BY matter_id, session_id`,
      )
      .all(filter.captainId, filter.ownerId) as unknown as Array<{
      matter_id: string;
      session_id: string;
      cnt: number | bigint;
    }>;
    return rows.map((r) => ({
      matterId: r.matter_id,
      sessionId: r.session_id,
      count: Number(r.cnt),
    }));
  }

  listOpenInboxBySession(sessionId: string): CaptainInboxItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM captain_inbox
         WHERE session_id = ? AND state = 'open'
         ORDER BY created_at DESC LIMIT 200`,
      )
      .all(sessionId) as unknown as RawInboxRow[];
    return rows.map(mapInboxRow);
  }

  listOpenInboxByDelegation(delegationId: string): CaptainInboxItem[] {
    const prefix = `escalation:${escapeLikeLiteral(delegationId)}:%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM captain_inbox
         WHERE state = 'open' AND source_turn_id LIKE ? ESCAPE '\\'
         ORDER BY created_at DESC LIMIT 200`,
      )
      .all(prefix) as unknown as RawInboxRow[];
    return rows.map(mapInboxRow);
  }

  findInboxByReplyRequestId(
    captainId: string,
    replyRequestId: string,
    sessionId?: string,
  ): CaptainInboxItem | undefined {
    const cid = captainId.trim();
    const reqId = replyRequestId.trim();
    if (!cid || !reqId) return undefined;
    const sid = sessionId?.trim();
    const row = sid
      ? (this.db
          .prepare(
            `SELECT * FROM captain_inbox
             WHERE captain_id = ? AND reply_request_id = ? AND session_id = ?
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(cid, reqId, sid) as RawInboxRow | undefined)
      : (this.db
          .prepare(
            `SELECT * FROM captain_inbox
             WHERE captain_id = ? AND reply_request_id = ?
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(cid, reqId) as RawInboxRow | undefined);
    return row ? mapInboxRow(row) : undefined;
  }

  findRecentParentDecisionByPeerSource(
    input: FindRecentParentDecisionInput,
  ): CaptainInboxItem | undefined {
    const cid = input.captainId.trim();
    const peerSid = input.peerSourceSessionId.trim();
    if (!cid || !peerSid) return undefined;
    if (input.parentMatterIds !== undefined && input.parentMatterIds.length === 0) {
      return undefined;
    }

    const params: string[] = [cid, peerSid, input.sinceIso];
    let matterClause = '';
    if (input.parentMatterIds && input.parentMatterIds.length > 0) {
      const uniqueMatters = [
        ...new Set(input.parentMatterIds.map((m) => m.trim()).filter(Boolean)),
      ];
      if (uniqueMatters.length === 0) return undefined;
      matterClause = ` AND matter_id IN (${uniqueMatters.map(() => '?').join(', ')})`;
      params.push(...uniqueMatters);
    }

    const row = this.db
      .prepare(
        `SELECT * FROM captain_inbox
         WHERE captain_id = ?
           AND peer_source_session_id = ?
           AND verdict = 'decision'
           AND state IN ('open', 'delegated', 'replied')
           AND created_at >= ?${matterClause}
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(...params) as RawInboxRow | undefined;
    return row ? mapInboxRow(row) : undefined;
  }

  supersedeOpenL1InboxBySessions(input: SupersedeOpenL1InboxInput): CaptainInboxItem[] {
    const cid = input.captainId.trim();
    const sessions = [...new Set(input.sessionIds.map((s) => s.trim()).filter(Boolean))];
    if (!cid || sessions.length === 0) return [];

    const now = new Date().toISOString();
    const placeholders = sessions.map(() => '?').join(', ');
    const params: string[] = [
      input.supersededByItemId,
      input.closeReason,
      now,
      cid,
      ...sessions,
      input.sinceIso,
      input.supersededByItemId,
    ];
    let excludeClause = '';
    if (input.excludeItemId) {
      excludeClause = ' AND id != ?';
      params.push(input.excludeItemId);
    }

    const rows = this.db
      .prepare(
        `UPDATE captain_inbox
         SET state = 'superseded',
             superseded_by_item_id = ?,
             close_reason = ?,
             version = version + 1,
             updated_at = ?
         WHERE captain_id = ?
           AND session_id IN (${placeholders})
           AND state = 'open'
           AND reply_request_id IS NULL
           AND created_at >= ?
           AND source_kind = 'triage'
           AND source_turn_id NOT LIKE 'approval:%'
           AND source_turn_id NOT LIKE 'input:%'
           AND source_turn_id NOT LIKE 'escalation:%'
           AND id != ?${excludeClause}
         RETURNING *`,
      )
      .all(...params) as unknown as RawInboxRow[];
    if (rows.length > 0) {
      this.bumpRevision();
    }
    return rows.map(mapInboxRow);
  }

  resolveInboxExternally(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: ResolveInboxExternallyPatch,
  ): CaptainInboxItem | undefined {
    const now = new Date().toISOString();
    const closeReason = patch.closeReason ?? patch.triageReason ?? null;
    const supersededBy = patch.supersededByItemId ?? null;
    const res = this.db
      .prepare(
        `UPDATE captain_inbox
         SET state = ?,
             close_reason = ?,
             superseded_by_item_id = COALESCE(?, superseded_by_item_id),
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND captain_id = ? AND state = 'open'
           AND version = ? AND reply_request_id IS NULL`,
      )
      .run(patch.state, closeReason, supersededBy, now, id, captainId, expectedVersion);
    if (Number(res.changes) !== 1) return undefined;
    this.bumpRevision();
    return this.getInboxItem(id);
  }

  claimInboxReply(
    id: string,
    captainId: string,
    expectedVersion: number,
    replyRequestId: string,
  ): CaptainInboxItem | undefined {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE captain_inbox
         SET reply_request_id = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND captain_id = ? AND state = 'open' AND version = ?
           AND reply_request_id IS NULL`,
      )
      .run(replyRequestId, now, id, captainId, expectedVersion);
    if (Number(res.changes) !== 1) return undefined;
    this.bumpRevision();
    return this.getInboxItem(id);
  }

  releaseInboxReplyClaim(
    id: string,
    captainId: string,
    expectedVersion: number,
    replyRequestId: string,
  ): CaptainInboxItem | undefined {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE captain_inbox
         SET reply_request_id = NULL,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND captain_id = ? AND state = 'open'
           AND version = ? AND reply_request_id = ?`,
      )
      .run(now, id, captainId, expectedVersion, replyRequestId);
    if (Number(res.changes) !== 1) return undefined;
    this.bumpRevision();
    return this.getInboxItem(id);
  }

  updateInboxState(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: UpdateInboxStatePatch,
  ): CaptainInboxItem | undefined {
    const current = this.getInboxItem(id);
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
    const res = this.db
      .prepare(
        `UPDATE captain_inbox
         SET state = ?,
             snooze_until = ?,
             reply_request_id = ?,
             close_reason = ?,
             superseded_by_item_id = ?,
             question = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND captain_id = ? AND version = ?`,
      )
      .run(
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
      );
    if (Number(res.changes) !== 1) return undefined;
    this.bumpRevision();
    return this.getInboxItem(id);
  }

  enqueueTriage(captainId: string, itemId: string, availableAt: string): CaptainTriageQueueItem {
    const existing = this.db
      .prepare('SELECT * FROM captain_triage_queue WHERE captain_id = ? AND item_id = ?')
      .get(captainId, itemId) as RawTriageRow | undefined;
    if (existing) return mapTriageRow(existing);
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO captain_triage_queue (
           id, captain_id, item_id, state, available_at, batch_id, claim_version, created_at, updated_at
         ) VALUES (?, ?, ?, 'queued', ?, NULL, 1, ?, ?)`,
      )
      .run(id, captainId, itemId, availableAt, now, now);
    const row = this.db
      .prepare('SELECT * FROM captain_triage_queue WHERE captain_id = ? AND item_id = ?')
      .get(captainId, itemId) as unknown as RawTriageRow;
    return mapTriageRow(row);
  }

  claimNextTriageBatch(
    captainId: string,
    nowIso: string,
    batchId: string,
    maxItems: number,
  ): CaptainTriageQueueItem[] {
    // Enforce single in-flight batch per captain.
    const inflight = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM captain_triage_queue
         WHERE captain_id = ? AND state = 'claimed'`,
      )
      .get(captainId) as { cnt: number };
    if (Number(inflight.cnt) > 0) return [];

    const due = this.db
      .prepare(
        `SELECT * FROM captain_triage_queue
         WHERE captain_id = ? AND state = 'queued' AND available_at <= ?
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(captainId, nowIso, Math.max(1, maxItems)) as unknown as RawTriageRow[];
    if (!due.length) return [];

    const claimed: CaptainTriageQueueItem[] = [];
    for (const row of due) {
      const res = this.db
        .prepare(
          `UPDATE captain_triage_queue
           SET state = 'claimed', batch_id = ?, claim_version = claim_version + 1, updated_at = ?
           WHERE id = ? AND state = 'queued' AND claim_version = ?`,
        )
        .run(batchId, nowIso, row.id, Number(row.claim_version));
      if (Number(res.changes) === 1) {
        const updated = this.db
          .prepare('SELECT * FROM captain_triage_queue WHERE id = ?')
          .get(row.id) as unknown as RawTriageRow;
        claimed.push(mapTriageRow(updated));
      }
    }
    return claimed;
  }

  completeTriageBatch(
    batchId: string,
    state: Extract<CaptainTriageState, 'completed' | 'failed'>,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE captain_triage_queue
         SET state = ?, updated_at = ?
         WHERE batch_id = ? AND state = 'claimed'`,
      )
      .run(state, now, batchId);
  }

  listQueuedTriage(captainId?: string): CaptainTriageQueueItem[] {
    const rows = captainId
      ? (this.db
          .prepare(
            `SELECT * FROM captain_triage_queue
             WHERE captain_id = ? AND state IN ('queued', 'claimed')
             ORDER BY created_at ASC`,
          )
          .all(captainId) as unknown as RawTriageRow[])
      : (this.db
          .prepare(
            `SELECT * FROM captain_triage_queue
             WHERE state IN ('queued', 'claimed')
             ORDER BY created_at ASC`,
          )
          .all() as unknown as RawTriageRow[]);
    return rows.map(mapTriageRow);
  }
}
