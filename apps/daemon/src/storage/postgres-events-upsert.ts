import type { Session } from '@ai-pier/core';
import { waitingSignature } from '@ai-pier/core';
import {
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
  ) => Promise<void>;
  bumpCatalogInTx: (
    tx: SqlExecutor,
    batch: TxNotificationBatch,
    changes?: readonly PendingCatalogChange[],
  ) => Promise<number>;
}

/**
 * Atomically upsert a single local session into PostgreSQL `local_catalog` + `observed`
 * and advance `catalog_revision` + `directory_revision` without running a full reconcile.
 */
export async function upsertPostgresCatalogSessionInTx(
  deps: PostgresUpsertCatalogDeps,
  session: Session,
): Promise<void> {
  const { tx, batch, tables, isSessionVisible, announceSummaryInTx, bumpCatalogInTx } = deps;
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
  if (isStaleCatalogUpsert(session, priorCat.rows[0]?.payload)) return;
  const summarySession = withStoredSessionMetadata(session, priorCat.rows[0]?.payload, old?.state);
  // Atomic monotonic conditional upsert eliminates first-insert concurrency races when
  // two transactions simultaneously observe zero prior rows for the same session ID.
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
  if ((upsertRes.rowCount ?? 0) === 0) {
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
  await announceSummaryInTx(tx, batch, summarySession, old, signature, waitSig);
  const pending = Boolean(
    fresh ||
    isWorkingActivityState(activity.state) ||
    (activity.state === 'failed' && !summarySession.lastFailure) ||
    (old &&
      (old.summary !== signature ||
        old.state !== activity.state ||
        (old.waitSignature ?? '') !== waitSig)),
  );
  await tx.query(
    `INSERT INTO ${tables.observed}
       (id, cwd, agent, summary, state, wait_signature, pending, fresh)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (id) DO UPDATE SET
       cwd = EXCLUDED.cwd,
       summary = EXCLUDED.summary,
       state = EXCLUDED.state,
       wait_signature = EXCLUDED.wait_signature,
       pending = (${tables.observed}.pending OR EXCLUDED.pending)`,
    [
      summarySession.id,
      summarySession.cwd,
      summarySession.agent,
      signature,
      activity.state,
      waitSig,
      pending,
      fresh,
    ],
  );
  await tx.query(
    `INSERT INTO ${tables.settings} (key, value) VALUES ('catalog_observed_at', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [new Date().toISOString()],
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
