import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import {
  resolveLiveCatalogIssues,
  type CatalogIssueSource,
} from '../apps/daemon/src/catalog-live-issues.ts';
import type { SourceIssue } from '../packages/core/src/index.ts';

const persistedWarning: SourceIssue = {
  agent: 'agy',
  code: 'cli_not_installed',
  message: 'persisted warning',
  severity: 'warning',
};

const freshError: SourceIssue = {
  agent: 'agy',
  code: 'source_timeout',
  message: 'fresh error',
  severity: 'error',
};

function source(completed: boolean, issues: readonly SourceIssue[]): CatalogIssueSource {
  return {
    hasCompletedCatalogScan: () => completed,
    lastCatalogIssues: () => issues,
  };
}

test('cold start reads persisted catalog issues before the first process scan', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-cold-live-issues-'));
  const events = new EventStore(dir);
  t.after(async () => {
    events.close();
    await rm(dir, { recursive: true, force: true });
  });
  events.catalog({ sessions: [], issues: [persistedWarning] }, () => true, ['agy']);

  const issues = await resolveLiveCatalogIssues(source(false, []), events);
  assert.deepEqual(issues, [persistedWarning]);
});

test('completed in-process scan wins over a stale persisted snapshot', async () => {
  const events = {
    catalogAfter: async () => ({
      revision: 1,
      directoryRevision: 1,
      completed: 1,
      list: { sessions: [], issues: [persistedWarning] },
    }),
  };
  const issues = await resolveLiveCatalogIssues(source(true, [freshError]), events);
  assert.deepEqual(issues, [freshError]);
});

test('missing persisted snapshot falls back to the in-memory cache', async () => {
  const issues = await resolveLiveCatalogIssues(source(false, [freshError]), {
    catalogAfter: async () => undefined,
  });
  assert.deepEqual(issues, [freshError]);
});
