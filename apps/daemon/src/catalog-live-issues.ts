import type { SourceIssue } from '@ai-pier/core';
import type { EventStoreInput } from './storage/event-types.ts';

export interface CatalogIssueSource {
  lastCatalogIssues(): readonly SourceIssue[];
  hasCompletedCatalogScan(): boolean;
}

export async function resolveLiveCatalogIssues(
  source: CatalogIssueSource,
  events?: Pick<EventStoreInput, 'catalogAfter'>,
): Promise<readonly SourceIssue[]> {
  if (source.hasCompletedCatalogScan()) return source.lastCatalogIssues();
  const snapshot = await events?.catalogAfter(0);
  return snapshot?.list.issues ?? source.lastCatalogIssues();
}
