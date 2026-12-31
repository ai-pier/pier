import type { Session } from '@ai-pier/core';
import { waitingSignature } from '@ai-pier/core';
import {
  extractStoredTransientNoticeSignature,
  isStaleCatalogUpsert,
  isWorkingActivityState,
  sessionSummaryHash,
  withStoredSessionMetadata,
  type StoredObservedSession,
} from './event-logic.ts';
import type { PendingCatalogChange } from './catalog-change-log.ts';
import type { TxNotificationBatch } from './postgres-events-live.ts';
import type { PostgresEventTableNames } from './postgres-events-schema.ts';
import type { SqlExecutor } from './types.ts';
import { classifyPendingReason, mergePendingReasonSql } from './observation/pending-tiers.ts';
import { assertPostgresSummaryFormatReadyInTx } from './observation/postgres-summary-migration.ts';
import { extractStoredSessionArchived } from './observation/summary-format.ts';

type ObservedRow = {
  id: string;
  cwd: string;
  agent: string;
  summary: string;
  state: string;
  wait_signature: string | null;
  seen: boolean;
  pending: boolean;
  fresh: boolean;
};

export interface PostgresUpsertCatalogDeps {
  tx: SqlExecutor;
  batch: TxNotificationBatch;
  tables: PostgresEventTableNames;
  isSessionVisible: (id: string, cwd: string) => boolean;
  saveSummaryInTx: (tx: SqlExecutor, session: Session) => Promise<number>;
  announceSummaryInTx: (
    tx: SqlExecutor,
    batch: TxNotificationBatch,
    session: Session,
    old: StoredObservedSession | undefined,
    signature: string,
    waitSig: string,
    priorArchived?: boolean,
    priorNoticeSig?: string,
  ) => Promise<void>;
  bumpCatalogInTx: (
    tx: SqlExecutor,
    batch: TxNotificationBatch,
    changes?: readonly PendingCatalogChange[],
  ) => Promise<number>;
}

/**
 * Atomically upsert a single local session into PostgreSQL `local_catalog` + `observed`
 * and advance `catalog_revision` + `directory_revision` only when the stored summary changed.
 */
export async function upsertPostgresCatalogSessionInTx(
  deps: PostgresUpsertCatalogDeps,
  session: Session,
): Promise<void> {
  const { tx, batch, tables, isSessionVisible, announceSummaryInTx, bumpCatalogInTx } = deps;
  await assertPostgresSummaryFormatReadyInTx(tx, tables);
  if (!isSessionVisible(session.id, session.cwd)) return;
  const prevRes = await tx.query<ObservedRow>(
    `SELECT id, cwd, agent, summary, state, wait_signature, seen, pending, fresh
       FROM ${tables.observed}
      WHERE id = $1
      FOR UPDATE`,
    [session.id],
  );
  const oldRow = prevRes.rows[0];
  const old: StoredObservedSession | undefined = oldRow
    ? {
        id: oldRow.id,
        cwd: oldRow.cwd,
        agent: oldRow.agent,
        summary: oldRow.summary,
        state: oldRow.state,
        waitSignature: oldRow.wait_signature ?? '',
        seen: Boolean(oldRow.seen),
        pending: Boolean(oldRow.pending),
        fresh: Boolean(oldRow.fresh),
      }
    : undefined;
  const priorCat = await tx.query<{ payload: unknown }>(
    `SELECT payload FROM ${tables.localCatalog} WHERE id = $1 FOR UPDATE`,
    [session.id],
  );
  const priorPayload = priorCat.rows[0]?.payload;
  if (isStaleCatalogUpsert(session, priorPayload)) return;
  const priorArchived = extractStoredSessionArchived(priorPayload);
  const priorNoticeSig = extractStoredTransientNoticeSignature(priorPayload);
  const summarySession = withStoredSessionMetadata(session, priorPayload, old?.state);
  const upsertRes = await tx.query(
    `INSERT INTO ${tables.localCatalog} (id, payload) VALUES ($1, $2::jsonb)
     ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload
     WHERE ${tables.localCatalog}.payload <> EXCLUDED.payload
       AND (
         CASE
           WHEN (${tables.localCatalog}.payload->>'updatedAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
            AND (EXCLUDED.payload->>'updatedAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
           THEN (${tables.localCatalog}.payload->>'updatedAt')::timestamptz
                <= (EXCLUDED.payload->>'updatedAt')::timestamptz
           ELSE TRUE
         END
       )`,
    [summarySession.id, JSON.stringify(summarySession)],
  );
  const saved = upsertRes.rowCount ?? 0;
  if (saved === 0) {
    const currentCat = await tx.query<{ payload: unknown }>(
      `SELECT payload FROM ${tables.localCatalog} WHERE id = $1`,
      [session.id],
    );
    if (isStaleCatalogUpsert(session, currentCat.rows[0]?.payload)) return;
  }
  const sourceRes = await tx.query<{ agent: string }>(
    `SELECT agent FROM ${tables.sources} WHERE agent = $1`,
    [summarySession.agent],
  );
  const signature = sessionSummaryHash(summarySession);
  const activity = summarySession.activity;
  const waitSig = waitingSignature(activity.waiting);
  const fresh = !old && sourceRes.rows.length > 0;
  await announceSummaryInTx(
    tx,
    batch,
    summarySession,
    old,
    signature,
    waitSig,
    priorArchived,
    priorNoticeSig,
  );
  const changedObserved = Boolean(
    old &&
    (old.summary !== signature ||
      old.state !== activity.state ||
      (old.waitSignature ?? '') !== waitSig),
  );
  const pendingReason = classifyPendingReason({
    fresh,
    working: isWorkingActivityState(activity.state),
    failedWithoutFailureRecord: activity.state === 'failed' && !summarySession.lastFailure,
    changed: changedObserved,
  });
  const pending = pendingReason !== null;
  const nowMs = Date.now();
  const mergedReasonSql = mergePendingReasonSql(
    `${tables.observed}.pending_reason`,
    'EXCLUDED.pending_reason',
  );
  await tx.query(
    `INSERT INTO ${tables.observed}
       (id, cwd, agent, summary, state, wait_signature, pending, fresh,
        pending_reason, pending_generation, pending_content_revision, pending_updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (id) DO UPDATE SET
       cwd = EXCLUDED.cwd,
       summary = EXCLUDED.summary,
       state = EXCLUDED.state,
       wait_signature = EXCLUDED.wait_signature,
       pending = (${tables.observed}.pending OR EXCLUDED.pending),
       pending_reason = CASE WHEN EXCLUDED.pending THEN ${mergedReasonSql} ELSE ${tables.observed}.pending_reason END,
       pending_generation = CASE WHEN EXCLUDED.pending THEN ${tables.observed}.pending_generation + 1 ELSE ${tables.observed}.pending_generation END,
       pending_content_revision = CASE WHEN EXCLUDED.pending THEN EXCLUDED.pending_content_revision ELSE ${tables.observed}.pending_content_revision END,
       pending_updated_at = CASE WHEN EXCLUDED.pending THEN EXCLUDED.pending_updated_at ELSE ${tables.observed}.pending_updated_at END
     WHERE ${tables.observed}.cwd IS DISTINCT FROM EXCLUDED.cwd
        OR ${tables.observed}.summary IS DISTINCT FROM EXCLUDED.summary
        OR ${tables.observed}.state IS DISTINCT FROM EXCLUDED.state
        OR ${tables.observed}.wait_signature IS DISTINCT FROM EXCLUDED.wait_signature
        OR (EXCLUDED.pending AND NOT ${tables.observed}.pending)
        OR (EXCLUDED.pending AND (${mergedReasonSql}) IS DISTINCT FROM ${tables.observed}.pending_reason)`,
    [
      summarySession.id,
      summarySession.cwd,
      summarySession.agent,
      signature,
      activity.state,
      waitSig,
      pending,
      fresh,
      pendingReason,
      pending ? 1 : 0,
      pending ? signature : null,
      pending ? nowMs : 0,
    ],
  );
  if (saved > 0) {
    await tx.query(
      `INSERT INTO ${tables.settings} (key, value) VALUES ('catalog_observed_at', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [new Date(nowMs).toISOString()],
    );
    await bumpCatalogInTx(tx, batch, [
      {
        op: 'upsert',
        sessionId: summarySession.id,
        cwd: summarySession.cwd,
        session: summarySession,
      },
    ]);
  }
}
