import type { SourceIssue } from '@ai-pier/core';
import type { EventStoreInput } from './storage/event-types.ts';
import { filterDaemonRestartIssues } from './storage/observation/restart-source-issues.ts';

export interface CatalogIssueSource {
  lastCatalogIssues(): readonly SourceIssue[];
  hasCompletedCatalogScan(): boolean;
}

export async function resolveLiveCatalogIssues(
  source: CatalogIssueSource,
  events?: Pick<EventStoreInput, 'catalogAfter'>,
): Promise<readonly SourceIssue[]> {
  if (source.hasCompletedCatalogScan()) {
    return filterDaemonRestartIssues(source.lastCatalogIssues());
  }
  const snapshot = await events?.catalogAfter(0);
  return filterDaemonRestartIssues(snapshot?.list.issues ?? source.lastCatalogIssues());
}
