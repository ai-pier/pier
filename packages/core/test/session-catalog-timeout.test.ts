import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Adapter, NativeSession } from '../src/index.ts';
import { PierService } from '../src/service.ts';

function session(nativeId: string, updatedAt = '2026-12-18T00:00:00.000Z'): NativeSession {
  return { nativeId, title: nativeId, cwd: '/project', updatedAt };
}

function adapter(agent: string, list: Adapter['list']): Adapter {
  return { agent, list } as Adapter;
}

test('a hung runtime list is isolated by a source timeout and reported as an issue', async () => {
  let rejectLate!: (error: unknown) => void;
  const hung = new Promise<NativeSession[]>((_resolve, reject) => {
    rejectLate = reject;
  });
  const service = new PierService(
    [
      { adapter: adapter('slow', () => hung), source: '/slow' },
      {
        adapter: adapter('fast', async () => [session('fast-one')]),
        source: '/fast',
      },
    ],
    () => true,
    { catalogSourceTimeoutMs: 40 },
  );

  const started = Date.now();
  const catalog = await service.localList('reconcile');
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1000, `catalog scan must be bounded, took ${elapsed}ms`);
  assert.deepEqual(
    catalog.sessions.map((s) => s.nativeId),
    ['fast-one'],
    'the healthy source keeps publishing while the slow source is skipped',
  );
  const timeoutIssue = catalog.issues.find((issue) => issue.code === 'source_timeout');
  assert.ok(timeoutIssue, 'a timed-out source must be observable as source_timeout');
  assert.equal(timeoutIssue?.agent, 'slow');

  // The detached adapter call rejects after the timeout; it must not escape as
  // an unhandled rejection once the scan has moved on.
  rejectLate(new Error('native runtime died later'));
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('a slow runtime that settles inside the timeout still contributes its sessions', async () => {
  const service = new PierService(
    [
      {
        adapter: adapter('slow', async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return [session('slow-one')];
        }),
        source: '/slow',
      },
    ],
    () => true,
    { catalogSourceTimeoutMs: 500 },
  );

  const catalog = await service.localList('indexed');
  assert.deepEqual(
    catalog.sessions.map((s) => s.nativeId),
    ['slow-one'],
  );
  assert.equal(catalog.issues.length, 0);
});
