import type { DatabaseSync } from 'node:sqlite';
import type { Delegation, Review, ReviewRecord } from './model.ts';
import type { DelegationInput } from './store.ts';
import { queryRows } from './store-schema.ts';

export function saveDelegationRow(db: DatabaseSync, d: Delegation, updatedAt: string) {
  d.updatedAt = updatedAt;
  db.prepare(
    `UPDATE matter_delegations SET status=?,auto_rounds=?,input_rev=?,result_rev=?,result_turn_id=?,
      review_rev=?,reviewed_result_rev=?,reviewed_result_turn_id=?,callback_request_id=?,callback_kind=?,pending_callback=?,last_child_activity=?,
      last_summary=?,escalation_json=?,worktree_managed=?,updated_at=? WHERE id=?`,
  ).run(
    d.status,
    d.autoRounds,
    d.inputRev,
    d.resultRev,
    d.resultTurnId ?? null,
    d.reviewRev,
    d.reviewedResultRev,
    d.reviewedResultTurnId ?? null,
    d.callbackRequestId ?? null,
    d.callbackKind ?? null,
    +d.pendingCallback,
    d.lastChildActivity ?? null,
    d.lastSummary ?? null,
    d.escalation ? JSON.stringify(d.escalation) : null,
    +d.worktreeManaged,
    d.updatedAt,
    d.id,
  );
  return d;
}

export function listDelegationInputs(db: DatabaseSync, id: string) {
  return queryRows<DelegationInput>(
    db,
    'SELECT * FROM matter_delegation_inputs WHERE delegation_id=?',
    id,
  );
}

export function putDelegationInput(db: DatabaseSync, id: string, i: DelegationInput) {
  db.prepare(
    `INSERT OR REPLACE INTO matter_delegation_inputs
      (delegation_id,request_id,state,delivery,turn_id,queued_id,client_message_id,text_preview) VALUES(?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    i.requestId,
    i.state,
    i.delivery,
    i.turnId ?? null,
    i.queuedId ?? null,
    i.clientMessageId ?? null,
    i.textPreview ?? null,
  );
}

export function listDelegationReviews(db: DatabaseSync, id: string) {
  return queryRows<ReviewRecord>(
    db,
    'SELECT * FROM matter_delegation_reviews WHERE delegation_id=? ORDER BY round',
    id,
  );
}

export function insertDelegationReview(db: DatabaseSync, id: string, r: Review, createdAt: string) {
  db.prepare(`INSERT INTO matter_delegation_reviews VALUES(?,?,?,?,?,?,?,?,?)`).run(
    id,
    listDelegationReviews(db, id).length + 1,
    r.reviewRev,
    r.decision,
    r.summary,
    JSON.stringify(r.findings ?? []),
    r.revisionMessage ?? null,
    JSON.stringify(r.options ?? []),
    createdAt,
  );
}
