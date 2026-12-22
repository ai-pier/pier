import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CATALOG_PARTIAL_CODE,
  PierError,
  isIncompleteCatalogIssue,
  normalizeSourceIssueSeverity,
  type Adapter,
  type NativeSession,
  type Session,
} from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { sanitizeDiagnosticErrorCode } from '../src/diagnostic-allowlist.ts';
import { EventStore } from '../src/event-store.ts';
import { NativeObserver } from '../src/observer.ts';
import { mergeDeviceSnapshot } from '../src/storage/devices-logic.ts';

interface LogRecord {
  level: 'debug' | 'info' | 'warn' | 'error';
  fields: Record<string, unknown>;
  msg: string;
}

function captureLog() {
  const entries: LogRecord[] = [];
  const push = (level: LogRecord['level']) => (fields: Record<string, unknown>, msg: string) => {
    entries.push({ level, fields, msg });
  };
  return {
    entries,
    logger: {
      debug: push('debug'),
      info: push('info'),
      warn: push('warn'),
      error: push('error'),
    } as unknown as ConstructorParameters<typeof NativeObserver>[2],
  };
}

function session(nativeId: string): NativeSession {
  return { nativeId, title: nativeId, cwd: '/workspace', updatedAt: '2026-12-22T00:00:00.000Z' };
}

test('NativeObserver logs error-severity source issues at warn once, deduplicates repeats, and logs recovery at info', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-observer-issues-'));
  const store = new EventStore(dir);
  let mode: 'fail' | 'ok' = 'fail';
  const slowAdapter = {
    agent: 'traex',
    async list() {
      if (mode === 'fail') {
        throw new PierError('source_timeout', '目录枚举超时', 504);
      }
      return [session('t1')];
    },
  } as unknown as Adapter;
  const missingCliAdapter = {
    agent: 'optional',
    async list(reportIssue?: (error: PierError) => void) {
      reportIssue?.(new PierError('cli_not_installed', '未安装', 503, 'warning'));
      return [];
    },
  } as unknown as Adapter;

  const service = new PierService(
    [
      { source: '/traex', adapter: slowAdapter },
      { source: '/optional', adapter: missingCliAdapter },
    ],
    () => true,
  );
  const { entries, logger } = captureLog();
  const observer = new NativeObserver(store, service, logger, 60_000);
  t.after(async () => {
    await observer.close();
    await service.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const publish = () =>
    (
      observer as unknown as {
        publishCatalog: (work: {
          requested: number;
          completed: number;
          reconciledAt: number;
        }) => Promise<ReadonlySet<string>>;
      }
    ).publishCatalog({ requested: 1, completed: 0, reconciledAt: 0 });

  // 1. First failure: error-severity issue logs at warn; warning-severity cli_not_installed stays at debug.
  await publish();
  const firstWarns = entries.filter(
    (e) => e.level === 'warn' && e.msg === 'pier.events.source_unavailable',
  );
  assert.equal(firstWarns.length, 1);
  assert.equal(firstWarns[0].fields.agent, 'traex');
  assert.equal(firstWarns[0].fields.code, 'source_timeout');
  assert.equal(firstWarns[0].fields.mode, 'reconcile');
  assert.equal(typeof firstWarns[0].fields.durationMs, 'number');

  const optionalWarns = entries.filter((e) => e.level === 'warn' && e.fields.agent === 'optional');
  assert.equal(optionalWarns.length, 0);
  assert.ok(
    entries.some(
      (e) =>
        e.level === 'debug' &&
        e.msg === 'pier.events.source_unavailable' &&
        e.fields.agent === 'optional' &&
        e.fields.code === 'cli_not_installed',
    ),
  );

  // 2. Consecutive failure: stays quiet at debug, does not emit duplicate warn.
  const beforeRound2 = entries.length;
  await publish();
  const round2Entries = entries.slice(beforeRound2);
  assert.equal(
    round2Entries.filter((e) => e.level === 'warn' && e.msg === 'pier.events.source_unavailable')
      .length,
    0,
  );
  assert.ok(
    round2Entries.some(
      (e) =>
        e.level === 'debug' &&
        e.msg === 'pier.events.source_unavailable' &&
        e.fields.agent === 'traex' &&
        e.fields.code === 'source_timeout',
    ),
  );

  // 3. Recovery: clears active state and logs info once.
  mode = 'ok';
  await publish();
  const recoveries = entries.filter(
    (e) => e.level === 'info' && e.msg === 'pier.events.source_recovered',
  );
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].fields.agent, 'traex');
  assert.equal(recoveries[0].fields.code, 'source_timeout');

  // 4. Re-occurrence after recovery emits warn again.
  mode = 'fail';
  await publish();
  const afterRelapseWarns = entries.filter(
    (e) => e.level === 'warn' && e.msg === 'pier.events.source_unavailable',
  );
  assert.equal(afterRelapseWarns.length, 2);
});

test('catalog_partial warning suppresses reconcile session.removed pruning while updating live sessions and honoring revocations', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-catalog-partial-'));
  const store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const makeSession = (id: string, title: string, cwd = '/workspace'): Session => ({
    id,
    nativeId: id.split('.').at(-1)!,
    agent: 'traex',
    title,
    cwd,
    updatedAt: '2026-12-22T00:00:00.000Z',
    activity: { state: 'idle' },
  });

  const dbSession = makeSession('traex.src.db-1', 'DB v1');
  const diskOnlySession = makeSession('traex.src.disk-only', 'Disk Only');
  const revokedSession = makeSession('traex.src.revoked', 'Revoked', '/outside');

  // 1. Initial complete reconcile discovers all three sessions.
  store.catalog(
    { sessions: [dbSession, diskOnlySession, revokedSession], issues: [] },
    () => true,
    ['traex'],
    { mode: 'reconcile', request: 1 },
  );
  assert.deepEqual(
    store
      .catalogAfter(0)
      ?.list.sessions.map((s) => s.id)
      .sort(),
    ['traex.src.db-1', 'traex.src.disk-only', 'traex.src.revoked'],
  );

  // 2. Partial reconcile omits diskOnlySession & revokedSession with catalog_partial warning:
  //    - diskOnlySession must be preserved (no session.removed)
  //    - dbSession title must update to DB v2
  //    - revokedSession must still be purged immediately via isRevoked
  const cursorBefore = store.bounds().last;
  store.catalog(
    {
      sessions: [makeSession('traex.src.db-1', 'DB v2')],
      issues: [
        {
          agent: 'traex',
          code: CATALOG_PARTIAL_CODE,
          message: 'fallback to state-DB',
          severity: 'warning',
        },
      ],
    },
    (_id, cwd) => cwd === '/workspace',
    ['traex'],
    {
      mode: 'reconcile',
      request: 2,
      isRevoked: (_id, cwd) => cwd !== '/workspace',
    },
  );
  const afterPartial = store.catalogAfter(0)!;
  assert.deepEqual(
    afterPartial.list.sessions.map((s) => [s.id, s.title]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['traex.src.db-1', 'DB v2'],
      ['traex.src.disk-only', 'Disk Only'],
    ],
  );
  const removedAfterPartial = store
    .page(cursorBefore)
    .filter((row) => row.event.type === 'session.removed');
  assert.equal(removedAfterPartial.length, 0);

  // 3. Subsequent complete reconcile (no catalog_partial) removes the genuinely gone session.
  const cursorBeforeFull = store.bounds().last;
  store.catalog(
    { sessions: [makeSession('traex.src.db-1', 'DB v2')], issues: [] },
    (_id, cwd) => cwd === '/workspace',
    ['traex'],
    { mode: 'reconcile', request: 3 },
  );
  assert.deepEqual(
    store.catalogAfter(0)?.list.sessions.map((s) => s.id),
    ['traex.src.db-1'],
  );
  assert.ok(
    store
      .page(cursorBeforeFull)
      .some(
        (row) => row.event.type === 'session.removed' && row.event.sessionId === diskOnlySession.id,
      ),
  );
});

test('mergeDeviceSnapshot respects remote node snapshot on catalog_partial without resurrecting revoked sessions', () => {
  const mk = (id: string, title: string): Session => ({
    id,
    nativeId: id,
    agent: 'traex',
    title,
    cwd: '/workspace',
    updatedAt: '2026-12-22T00:00:00.000Z',
    activity: { state: 'idle' },
  });
  // Remote nodes already publish a post-EventStore catalog (preserving unindexed
  // sessions locally while purging revoked ones). The Hub must not resurrect
  // sessions omitted from incomingSessions on a warning-only catalog_partial issue.
  const merged = mergeDeviceSnapshot(
    [mk('db-1', 'Old DB'), mk('disk-only', 'Disk Only'), mk('revoked', 'Revoked')],
    [mk('db-1', 'New DB'), mk('disk-only', 'Disk Only')],
    [{ agent: 'traex', code: CATALOG_PARTIAL_CODE, message: 'partial', severity: 'warning' }],
  );
  assert.deepEqual(
    merged.map((s) => [s.id, s.title]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['db-1', 'New DB'],
      ['disk-only', 'Disk Only'],
    ],
  );
});

test('catalog_partial taxonomy and diagnostic allowlist preserve expected codes', () => {
  assert.equal(normalizeSourceIssueSeverity(CATALOG_PARTIAL_CODE), 'warning');
  assert.equal(isIncompleteCatalogIssue({ code: CATALOG_PARTIAL_CODE, severity: 'warning' }), true);
  assert.equal(isIncompleteCatalogIssue({ code: 'cli_not_installed', severity: 'warning' }), false);
  assert.equal(isIncompleteCatalogIssue({ code: 'source_timeout' }), true);
  assert.equal(sanitizeDiagnosticErrorCode('source_timeout'), 'source_timeout');
  assert.equal(sanitizeDiagnosticErrorCode('source_unavailable'), 'source_unavailable');
  assert.equal(sanitizeDiagnosticErrorCode('catalog_partial'), 'catalog_partial');
});
