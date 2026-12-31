import type { DatabaseSync } from 'node:sqlite';
import {
  normalizeActivityTransientNotice,
  transientNoticeSignature,
  waitingSignature,
  type Session,
} from '@ai-pier/core';
import { failureSignature } from './event-logic.ts';

interface CachedLocalCatalogEntry {
  inputKey: string;
  signature: string;
  state: string;
  waitSig: string;
  cwd: string;
  agent: string;
  hasFailure: boolean;
}

function readDataVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined;
  return Number(row?.data_version ?? 0);
}

/**
 * Compact fingerprint of all fields of an incoming `Session` from a local catalog scan
 * that can influence `local_catalog.payload`, `sessionSummaryHash`, or `observed` state.
 */
export function buildIncomingCatalogInputKey(s: Session): string {
  const act = s.activity;
  const waitSig = waitingSignature(act.waiting);
  const noticeSig = transientNoticeSignature(normalizeActivityTransientNotice(act));
  return [
    s.agent,
    s.agentLabel ?? '',
    s.cwd,
    s.title,
    s.updatedAt,
    s.recencyAt ?? '',
    s.nativeId,
    act.state,
    act.since ?? '',
    act.activeTool ?? '',
    act.queuedCount ?? '',
    waitSig,
    noticeSig,
    s.pierMcp ?? '',
    s.provider ?? '',
    s.model ?? '',
    s.effort ?? '',
    s.serviceTier ?? '',
    s.lastCompletedAt ?? '',
    s.archived === undefined ? '' : s.archived ? '1' : '0',
    s.lastFailure ? failureSignature(s.lastFailure) : '',
    s.nativeGroups?.length ? JSON.stringify(s.nativeGroups) : '',
  ].join('\x1f');
}

/**
 * `PRAGMA data_version`-validated per-session fast path for `SqliteEventObservations.catalog()`.
 *
 * When a local catalog scan runs every few seconds across 2,800+ sessions, >99.9% of
 * sessions are completely unchanged. Matching `inputKey` against the last committed row
 * skips `JSON.parse(priorPayload)`, `JSON.stringify(summarySession)`, SHA-256 summary
 * hashing, and SQLite `INSERT ... ON CONFLICT` writes while preserving 100% identical
 * observable behavior and immediately invalidating on any external DB modification.
 */
export class SqliteCatalogFastPath {
  private readonly db: DatabaseSync;
  private dataVersion = -1;
  private readonly entries = new Map<string, CachedLocalCatalogEntry>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  syncVersion(): void {
    const current = readDataVersion(this.db);
    if (this.dataVersion !== current) {
      this.entries.clear();
      this.dataVersion = current;
    }
  }

  recordVersion(): void {
    this.dataVersion = readDataVersion(this.db);
  }

  matchesUnchanged(
    session: Session,
    inputKey: string,
    observed: {
      cwd: string;
      agent: string;
      summary: string;
      state: string;
      wait_signature?: string;
      pending: number;
    },
    isWorking: boolean,
  ): boolean {
    const entry = this.entries.get(session.id);
    if (!entry || entry.inputKey !== inputKey) return false;
    if (
      observed.cwd !== entry.cwd ||
      observed.agent !== entry.agent ||
      observed.summary !== entry.signature ||
      observed.state !== entry.state ||
      (observed.wait_signature ?? '') !== entry.waitSig
    ) {
      return false;
    }
    const needsPending = isWorking || (entry.state === 'failed' && !entry.hasFailure);
    if (needsPending && observed.pending === 0) return false;
    return true;
  }

  remember(
    session: Session,
    inputKey: string,
    summarySession: Session,
    signature: string,
    waitSig: string,
  ): void {
    this.entries.set(session.id, {
      inputKey,
      signature,
      state: summarySession.activity.state,
      waitSig,
      cwd: summarySession.cwd,
      agent: summarySession.agent,
      hasFailure: Boolean(summarySession.lastFailure),
    });
  }

  delete(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  clear(): void {
    this.entries.clear();
  }
}
