import {
  normalizeSourceIssueSeverity,
  type Agent,
  type CatalogChangeEntry,
  type SourceIssue,
} from '@ai-pier/core';
import {
  collapseCatalogChanges,
  type CatalogChangeLogPage,
  type CatalogSourceStatusChange,
} from './storage/catalog-change-log.ts';
import type { SourceStatusChangePayload } from './storage/observation/source-health.ts';

/**
 * Check whether serialized `catalog_issues` JSON contains an error-severity issue for `agent`.
 * Fails closed (`true`) if persisted JSON is malformed so callers fall back to full sync.
 */
export function hasUnavailableCatalogIssueForAgent(
  rawIssuesJson: string | undefined,
  agent: Agent,
): boolean {
  if (!rawIssuesJson || rawIssuesJson === '[]') return false;
  try {
    const issues = JSON.parse(rawIssuesJson) as SourceIssue[];
    return (
      Array.isArray(issues) &&
      issues.some(
        (issue) =>
          issue.agent === agent &&
          normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error',
      )
    );
  } catch (error) {
    console.warn(
      'pier.catalog_issues.parse_failed',
      error instanceof Error ? error.name : 'unknown',
    );
    return true;
  }
}

export interface RawCatalogLogRow {
  revision: number;
  op: 'upsert' | 'remove' | 'source.status';
  sessionId: string;
  cwd: string;
  session?: import('@ai-pier/core').Session;
  sourceStatus?: SourceStatusChangePayload;
  recordedAt: string;
}

/**
 * Single-source-of-truth validator for persisted catalog change-log slices covering
 * `(sinceRevision, currentRevision]` across both SQLite and PostgreSQL backends.
 *
 * Guarantees that every integer revision in `[sinceRevision + 1, currentRevision]`
 * is contiguously represented with zero gaps before emitting a `fullSyncRequired: false`
 * delta page. Any floor violation, row-limit overflow, missing head/tail revision,
 * unsupported op for v1 clients (`source.status` without `includeSourceStatus`), or
 * interior revision gap forces `fullSyncRequired: true`.
 */
export function buildValidatedCatalogChangeLogPage(params: {
  sinceRevision: number;
  currentRevision: number;
  floor: number;
  limit: number;
  rows: readonly RawCatalogLogRow[];
  includeSourceStatus?: boolean;
}): CatalogChangeLogPage {
  const safeSince = Math.max(0, Math.trunc(params.sinceRevision));
  const currentRevision = Math.max(0, Math.trunc(params.currentRevision));
  const floor = Math.max(0, Math.trunc(params.floor));
  const includeSourceStatus = params.includeSourceStatus === true;

  if (safeSince > currentRevision) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'revision_reset',
    };
  }
  if (safeSince === currentRevision) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: false,
    };
  }
  if (safeSince < floor) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'cursor_expired',
    };
  }
  if (params.rows.length === 0 || params.rows.length > params.limit) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'cursor_expired',
    };
  }

  // Every directory_revision increment either records >= 1 log row or advances floor.
  // Verify exact contiguous revision coverage over (safeSince, currentRevision].
  let expectedRevision = safeSince + 1;
  let lastSeenRevision = safeSince;
  const entries: CatalogChangeEntry[] = [];
  const sourceStatuses: CatalogSourceStatusChange[] = [];

  for (const row of params.rows) {
    const rev = Math.trunc(row.revision);
    if (rev !== lastSeenRevision) {
      if (rev !== expectedRevision) {
        return {
          baseRevision: safeSince,
          revision: currentRevision,
          changes: [],
          fullSyncRequired: true,
          reason: 'cursor_expired',
        };
      }
      lastSeenRevision = rev;
      expectedRevision = rev + 1;
    }

    if (row.op === 'remove') {
      entries.push({
        revision: rev,
        op: 'remove',
        sessionId: row.sessionId,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        recordedAt: row.recordedAt,
      });
    } else if (row.op === 'upsert' && row.session) {
      entries.push({
        revision: rev,
        op: 'upsert',
        sessionId: row.sessionId,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        session: row.session,
        recordedAt: row.recordedAt,
      });
    } else if (row.op === 'source.status') {
      // Never let v1 parsers silently swallow a `source.status` entry and advance their cursor
      // past a source health transition without syncing authoritative issues.
      if (!includeSourceStatus || !row.sourceStatus) {
        return {
          baseRevision: safeSince,
          revision: currentRevision,
          changes: [],
          fullSyncRequired: true,
          reason: 'cursor_expired',
        };
      }
      sourceStatuses.push({
        revision: rev,
        op: 'source.status',
        sourceKey: row.sourceStatus.sourceKey,
        status: row.sourceStatus,
        recordedAt: row.recordedAt,
      });
    } else {
      // Corrupt or incomplete row cannot safely advance client revision.
      return {
        baseRevision: safeSince,
        revision: currentRevision,
        changes: [],
        fullSyncRequired: true,
        reason: 'cursor_expired',
      };
    }
  }

  if (lastSeenRevision !== currentRevision) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'cursor_expired',
    };
  }

  return {
    baseRevision: safeSince,
    revision: currentRevision,
    changes: collapseCatalogChanges(entries),
    ...(sourceStatuses.length > 0 && { sourceStatuses }),
    fullSyncRequired: false,
  };
}
