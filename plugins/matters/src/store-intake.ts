import { PierError } from '@ai-pier/core';
import { basename, dirname } from 'node:path';
import type { MatterIntakeRecord, MatterProjectRoot } from './model.ts';
import type { MatterRootBinding, MatterRow } from './store-types.ts';
import { mapMatter } from './store-logic.ts';

export const sqliteTables = {
  intakes: 'matter_intakes',
  coordinators: 'matter_coordinators',
  projectRoots: 'matter_project_roots',
  intakeRoots: 'matter_intake_roots',
  matters: 'matters',
  sessions: 'matter_sessions',
  memory: 'matter_memory',
  grants: 'matter_grants',
  delegations: 'matter_delegations',
};
// One bounded record per human-facing session. No transcript or prompt text is stored.
export interface CoordinatorState {
  sessionId: string;
  entryId: string;
  cwd: string;
  inputId?: string;
  optedOut?: boolean;
  hasMcp?: boolean;
  version?: string;
  compacted?: number;
  boundary?: string;
  covered?: number;
  reminded?: string;
  claim?: { requestId: string; version?: string; through?: number; reminder?: string };
}
export const coordinatorColumns = `session_id TEXT PRIMARY KEY, entry_id TEXT NOT NULL UNIQUE,
  input_id TEXT UNIQUE, claim_id TEXT, state_json TEXT NOT NULL`;
export function coordinatorValues(state: CoordinatorState) {
  return [
    state.sessionId,
    state.entryId,
    state.inputId ?? null,
    state.claim?.requestId ?? null,
    JSON.stringify(state),
  ];
}
export function readCoordinator(row?: Row): CoordinatorState | undefined {
  return row && JSON.parse(String(row.state_json));
}
export function requireSingle(count: number) {
  if (count > 1)
    throw new PierError('ambiguous_binding', '该会话已关联多个事项，请指定目标事项。', 409);
}
type Tables = typeof sqliteTables;
type Row = Record<string, unknown>;
export function mapRoot(row: Row): MatterProjectRoot {
  return {
    matterId: String(row.matter_id),
    rootKey: String(row.root_key),
    displayPath: String(row.display_path),
    addedAt: String(row.added_at),
    ...(typeof row.added_by_request_id === 'string' && {
      addedByRequestId: row.added_by_request_id,
    }),
  };
}
export function mapRootBinding(row: Row): MatterRootBinding {
  return {
    matter: mapMatter(row as MatterRow),
    createdByIntake: Boolean(row.created_by_intake),
    ...(typeof row.added_by_request_id === 'string' && {
      addedByRequestId: row.added_by_request_id,
    }),
  };
}
export function mapIntake(row: Row): MatterIntakeRecord {
  const record: MatterIntakeRecord = {
    requestId: String(row.request_id),
    cwd: String(row.cwd),
    lockedStandalone: Boolean(row.locked_standalone),
    manualOverride: Boolean(row.manual_override),
    inputRev: Number(row.input_rev),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
  for (const [field, column] of Object.entries({
    sessionId: 'session_id',
    initialRoleVersion: 'initial_role_version',
    rootKey: 'root_key',
    decision: 'decision',
    targetMatterId: 'target_matter_id',
    duplicateSessionId: 'duplicate_session_id',
    createdMatterId: 'created_matter_id',
    createdTitle: 'created_title',
    createdSummary: 'created_summary',
    suggestionShownAt: 'suggestion_shown_at',
    suggestionDismissedAt: 'suggestion_dismissed_at',
    undoneAt: 'undone_at',
    pending: 'pending_json',
    suggestion: 'suggestion_json',
    pendingWakeup: 'pending_wakeup_json',
  })) {
    const value = row[column];
    if (typeof value === 'string')
      Object.assign(record, { [field]: column.endsWith('_json') ? JSON.parse(value) : value });
  }
  if (record.rootKey)
    record.projectName = basename(
      basename(record.rootKey) === '.git' ? dirname(record.rootKey) : record.rootKey,
    );
  if (row.can_undo != null) record.canUndo = Boolean(row.can_undo);
  return record;
}

export function stale(): never {
  throw new PierError('intake_stale', '归组状态已变化，请刷新后重试。', 409);
}

export function manualOverrideSQL(table: string, where = 'session_id=$1') {
  return `UPDATE ${table} SET manual_override=TRUE, pending_json=NULL, pending_wakeup_json=NULL WHERE ${where}`;
}

// The same predicate drives the workspace flag, explicit checks and the locked undo.
function undoable(t: Tables) {
  return `NOT i.manual_override AND NOT i.locked_standalone AND i.undone_at IS NULL
    AND i.decision IN ('create_matter','join_as_coordinator')
    AND EXISTS(SELECT 1 FROM ${t.sessions} s JOIN ${t.matters} m ON m.id=s.matter_id
      WHERE s.session_id=i.session_id AND s.matter_id=i.target_matter_id AND m.status='active'
        AND s.role='coordinator' AND s.context_mode='collaborate' AND s.work_state='active'
        AND s.handed_over_to IS NULL AND s.indexed_by='intake' AND s.indexed_at=s.joined_at)
    AND NOT EXISTS(SELECT 1 FROM ${t.delegations} d WHERE d.matter_id=i.target_matter_id AND (d.supervisor_session_id=i.session_id OR d.child_session_id=i.session_id))
    AND NOT EXISTS(SELECT 1 FROM ${t.memory} e WHERE e.matter_id=i.target_matter_id AND (e.updated_by=i.session_id OR (e.updated_by IS NULL AND e.updated_at>=i.created_at)))
    AND ((i.decision='join_as_coordinator' AND i.created_matter_id IS NULL) OR
      (i.decision='create_matter' AND i.created_matter_id=i.target_matter_id
      AND EXISTS(SELECT 1 FROM ${t.matters} m WHERE m.id=i.created_matter_id AND m.title=i.created_title AND m.summary=COALESCE(i.created_summary,''))
      AND NOT EXISTS(SELECT 1 FROM ${t.sessions} s WHERE s.matter_id=i.created_matter_id AND s.session_id<>i.session_id)
      AND NOT EXISTS(SELECT 1 FROM ${t.matters} m WHERE m.parent_id=i.created_matter_id)
      AND NOT EXISTS(SELECT 1 FROM ${t.grants} g WHERE g.matter_id=i.created_matter_id)
      AND NOT EXISTS(SELECT 1 FROM ${t.memory} e WHERE e.matter_id=i.created_matter_id)
      AND NOT EXISTS(SELECT 1 FROM ${t.delegations} d WHERE d.matter_id=i.created_matter_id)
      AND NOT EXISTS(SELECT 1 FROM ${t.projectRoots} r WHERE r.matter_id=i.created_matter_id
        AND (r.added_by_request_id IS NULL OR r.added_by_request_id<>i.request_id))
      AND NOT EXISTS(SELECT 1 FROM ${t.intakeRoots} r WHERE r.matter_id=i.created_matter_id AND r.request_id<>i.request_id)))`;
}

export function intakeSQL(t: Tables) {
  const eligible = undoable(t);
  return {
    coordinator: `SELECT state_json FROM ${t.coordinators} WHERE session_id=$1 OR entry_id=$1 OR input_id=$1`,
    putCoordinator: `INSERT INTO ${t.coordinators} (session_id,entry_id,input_id,claim_id,state_json)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT(session_id) DO UPDATE SET entry_id=excluded.entry_id,input_id=excluded.input_id,claim_id=excluded.claim_id,state_json=excluded.state_json`,
    unbound: `SELECT c.state_json FROM ${t.coordinators} c
      WHERE NOT EXISTS (SELECT 1 FROM ${t.sessions} s WHERE s.session_id=c.session_id)
      ORDER BY c.session_id`,
    claimed: `SELECT state_json FROM ${t.coordinators} WHERE claim_id IS NOT NULL`,
    sessionIntakes: `SELECT * FROM ${t.intakes} WHERE session_id=$1 ORDER BY created_at DESC, updated_at DESC`,
    activePending: `SELECT * FROM ${t.intakes} WHERE session_id=$1 AND NOT manual_override AND NOT locked_standalone AND undone_at IS NULL AND suggestion_dismissed_at IS NULL AND decision IN ('suggest_only','duplicate_in_progress') ORDER BY created_at DESC`,
    archivedFocus: `UPDATE ${t.sessions} SET focused=FALSE WHERE matter_id=$1 AND focused AND EXISTS(
       SELECT 1 FROM ${t.sessions} s JOIN ${t.matters} m ON m.id=s.matter_id
       WHERE s.session_id=${t.sessions}.session_id AND s.matter_id<>$1 AND s.role='coordinator' AND s.work_state='active' AND m.status='active') RETURNING session_id`,
    refocus: `UPDATE ${t.sessions} SET focused=TRUE WHERE session_id=$1 AND matter_id=(
       SELECT s.matter_id FROM ${t.sessions} s JOIN ${t.matters} m ON m.id=s.matter_id
       WHERE s.session_id=$1 AND s.matter_id<>$2 AND s.role='coordinator' AND s.work_state='active' AND m.status='active'
       ORDER BY s.focused DESC,s.joined_at DESC LIMIT 1)`,
    unfocus: `UPDATE ${t.sessions} SET focused=FALSE WHERE session_id=$1 AND focused`,
    focus: `UPDATE ${t.sessions} SET focused=TRUE WHERE session_id=$1 AND matter_id=$2
      AND role='coordinator' AND work_state='active' AND context_mode='collaborate'
      AND EXISTS(SELECT 1 FROM ${t.matters} WHERE id=$2 AND status='active') RETURNING *`,
    members: `SELECT * FROM ${t.sessions} WHERE matter_id=$1 AND work_state='active' AND context_mode='collaborate'
      ORDER BY role ASC, updated_at DESC LIMIT 50`,
    roots: `SELECT * FROM ${t.projectRoots} WHERE matter_id=$1 ORDER BY added_at,root_key`,
    addRoot: `INSERT INTO ${t.projectRoots} AS r (matter_id,root_key,display_path,added_at,added_by_request_id)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT(matter_id,root_key) DO UPDATE SET
      display_path=CASE WHEN excluded.added_by_request_id IS NULL THEN excluded.display_path ELSE r.display_path END,
      added_by_request_id=CASE WHEN excluded.added_by_request_id IS NULL THEN NULL ELSE r.added_by_request_id END
      RETURNING *`,
    link: `INSERT INTO ${t.intakeRoots} (request_id,matter_id,root_key) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
    removeRoot: `DELETE FROM ${t.projectRoots} WHERE matter_id=$1 AND root_key=$2`,
    bindings: `SELECT m.*,r.added_by_request_id, EXISTS(SELECT 1 FROM ${t.intakes} i WHERE i.created_matter_id=m.id) AS created_by_intake
      FROM ${t.projectRoots} r JOIN ${t.matters} m ON m.id=r.matter_id WHERE r.root_key=$1 AND m.status='active'
      ORDER BY (r.added_by_request_id IS NULL) DESC, created_by_intake ASC, m.updated_at DESC LIMIT 21`,
    start: `INSERT INTO ${t.intakes} (request_id,cwd,created_at,updated_at,initial_role_version) VALUES ($1,$2,$3,$3,$4) ON CONFLICT DO NOTHING`,
    active: `SELECT i.*, (${eligible}) AS can_undo FROM ${t.intakes} i WHERE NOT i.manual_override AND i.undone_at IS NULL AND i.decision IS NOT NULL
      AND (i.pending_wakeup_json IS NOT NULL OR (i.session_id IS NOT NULL
        AND NOT i.locked_standalone AND i.suggestion_dismissed_at IS NULL
        AND (i.decision IN ('suggest_only','duplicate_in_progress') OR EXISTS(
          SELECT 1 FROM ${t.matters} m WHERE m.id=i.target_matter_id AND m.status='active')))) ORDER BY i.updated_at DESC`,
    removeEmpty: `DELETE FROM ${t.intakes} WHERE request_id=$1 AND updated_at=$2 AND session_id IS NULL
      AND pending_json IS NULL AND decision IS NULL AND NOT manual_override AND NOT locked_standalone`,
    pending: `SELECT * FROM ${t.intakes} WHERE (session_id IS NULL OR pending_json IS NOT NULL)
      AND NOT manual_override AND NOT locked_standalone`,
    wakeups: `SELECT * FROM ${t.intakes} WHERE pending_wakeup_json IS NOT NULL AND NOT manual_override`,
    canUndo: `SELECT i.* FROM ${t.intakes} i WHERE i.request_id=$1 AND ${eligible}`,
    save: `UPDATE ${t.intakes} SET session_id=$1,root_key=$2,decision=$3,pending_json=$4,target_matter_id=$5,
      duplicate_session_id=$6,created_matter_id=$7,created_title=$8,created_summary=$9,suggestion_json=$10,suggestion_shown_at=$11,
      suggestion_dismissed_at=$12,undone_at=$13,locked_standalone=$14,input_rev=$15,manual_override=$16,
      pending_wakeup_json=$17,updated_at=$18 WHERE request_id=$19 AND updated_at=$20 AND NOT manual_override
      AND undone_at IS NULL AND (session_id IS NULL OR session_id=$1) RETURNING *`,
    create: `INSERT INTO ${t.matters} (id,title,summary,parent_id,created_at,updated_at)
      SELECT $1,$2,$3,$4,$5,$5 WHERE CAST($4 AS TEXT) IS NULL OR EXISTS(
        SELECT 1 FROM ${t.matters} WHERE id=$4 AND status='active')`,
    bind: `INSERT INTO ${t.sessions} (session_id,matter_id,role,context_mode,summary,indexed_by,indexed_at,indexed_session_updated_at,joined_at,updated_at)
      SELECT $1,id,'coordinator','collaborate',$3,'intake',$4,$4,$4,$4 FROM ${t.matters} WHERE id=$2 AND status='active'
      ON CONFLICT DO NOTHING RETURNING session_id`,
    unlink: `DELETE FROM ${t.intakeRoots} WHERE request_id=$1`,
    // Transfer provenance when another intake still uses this root. A manual root has no owner.
    transfer: `UPDATE ${t.projectRoots} AS r SET added_by_request_id=COALESCE(
      (SELECT MIN(ir.request_id) FROM ${t.intakeRoots} ir WHERE ir.matter_id=r.matter_id AND ir.root_key=r.root_key),$1)
      WHERE r.matter_id=$2 AND r.added_by_request_id=$1`,
    cleanup: `DELETE FROM ${t.projectRoots} WHERE added_by_request_id=$1 AND matter_id=$2`,
  };
}
export function intakeValues(i: MatterIntakeRecord) {
  // Monotonic even when two decisions race within one clock tick.
  const updatedAt = new Date(Math.max(Date.now(), Date.parse(i.updatedAt) + 1)).toISOString();
  return [
    i.sessionId ?? null,
    i.rootKey ?? null,
    i.decision ?? null,
    JSON.stringify(i.pending) ?? null,
    i.targetMatterId ?? null,
    i.duplicateSessionId ?? null,
    i.createdMatterId ?? null,
    i.createdTitle ?? null,
    i.createdSummary ?? null,
    JSON.stringify(i.suggestion) ?? null,
    i.suggestionShownAt ?? null,
    i.suggestionDismissedAt ?? null,
    i.undoneAt ?? null,
    i.lockedStandalone,
    i.inputRev,
    i.manualOverride,
    JSON.stringify(i.pendingWakeup) ?? null,
    updatedAt,
    i.requestId,
    i.updatedAt,
  ];
}

export function undone(i: MatterIntakeRecord): MatterIntakeRecord {
  return {
    ...i,
    decision: 'standalone',
    lockedStandalone: true,
    undoneAt: new Date().toISOString(),
    pending: undefined,
    pendingWakeup: undefined,
  };
}
export function requireUndoable(row: Row | undefined) {
  if (!row)
    throw new PierError('intake_undo_unsafe', '事项或会话已有其他变更，无法安全撤销归组。', 409);
  return mapIntake(row);
}
