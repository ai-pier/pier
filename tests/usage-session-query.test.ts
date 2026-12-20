import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { UsageStore } from '../plugins/usage/src/store.ts';
import type { UsageCallRecord } from '../plugins/usage/src/model.ts';

const BASE = 1_800_000_000_000;

function makeCall(
  over: Partial<UsageCallRecord> & Pick<UsageCallRecord, 'callKey' | 'sessionId'>,
): UsageCallRecord {
  return {
    tsMs: BASE,
    runtime: 'codex',
    channelId: 'native',
    channelKind: 'direct',
    rawModel: 'raw-1',
    canonicalModel: 'm1',
    deviceId: 'dev-a',
    parentSessionId: null,
    projectKey: 'repo-a',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: null,
    reasoningTokens: null,
    totalTokens: 0,
    accuracy: 'exact',
    sourceKind: 'test',
    ...over,
  };
}

function withStore(fn: (store: UsageStore, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'pier-usage-session-'));
  const store = new UsageStore(dir);
  try {
    fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('querySummary counts distinct retained sessions across bounds, filters and pruning', () => {
  withStore((store, dir) => {
    const day = 86_400_000;
    const first = BASE - 100 * day;
    const range = { since: String(first), until: String(BASE) };
    const opts = { nowMs: BASE };
    assert.equal(store.querySummary(range, opts).totals.sessionCount, 0);
    store.upsertCalls([
      makeCall({ callKey: 'old', sessionId: 'archived', tsMs: first }),
      makeCall({ callKey: 'a', sessionId: 'main', tsMs: BASE - day }),
      makeCall({ callKey: 'b', sessionId: 'main', tsMs: BASE - 1 }),
      makeCall({
        callKey: 'c',
        sessionId: 'child',
        parentSessionId: 'main',
        deviceId: 'dev-b',
      }),
    ]);
    const count = (filter: Parameters<UsageStore['querySummary']>[0]) =>
      store.querySummary({ ...range, ...filter }, opts).totals.sessionCount;
    assert.equal(count({}), 3);
    assert.equal(count({ since: String(first + 1) }), 2);
    assert.equal(count({ until: String(BASE - 1) }), 2);
    assert.equal(count({ since: String(BASE - day), until: String(BASE - 1) }), 1);
    assert.equal(count({ device: 'dev-b' }), 1);
    assert.equal(count({ includeSubagents: false }), 2);
    assert.equal(
      store.querySummary(range, { ...opts, visibleSessionIds: ['main'] }).totals.sessionCount,
      2,
    );
    assert.equal(store.pruneRetention(BASE).prunedCalls, 1);
    store.close();
    const reopened = new UsageStore(dir);
    try {
      const { totals } = reopened.querySummary(range, opts);
      assert.equal(totals.sessionCount, 2);
      assert.equal(totals.callCount, 4);
    } finally {
      reopened.close();
    }
  });
});

test('querySession SQL pushdown preserves totals, subagents, buckets and page semantics', () => {
  withStore((store) => {
    const calls: UsageCallRecord[] = [
      makeCall({
        callKey: 'c1',
        sessionId: 'main',
        tsMs: BASE + 1000,
        channelId: 'ch-a',
        channelKind: 'direct',
        wireApi: 'anthropic',
        endpointHost: 'a.example.com',
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 10,
        cacheWriteTokens: 20,
        cacheWrite1hTokens: 5,
        reasoningTokens: 7,
        totalTokens: 180,
      }),
      makeCall({
        callKey: 'c2',
        sessionId: 'main',
        tsMs: BASE + 100,
        channelId: 'ch-a',
        rawModel: 'raw-2',
        inputTokens: 200,
        outputTokens: 80,
        totalTokens: 280,
        accuracy: 'estimated',
      }),
      makeCall({
        callKey: 'c3',
        sessionId: 'main',
        tsMs: BASE + 500,
        channelId: 'ch-b',
        channelKind: 'provider_custom',
        canonicalModel: 'm2',
        rawModel: 'raw-3',
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheWrite1hTokens: 11,
        reasoningTokens: 3,
        totalTokens: 60,
      }),
      makeCall({
        callKey: 'c4',
        sessionId: 'sub',
        parentSessionId: 'main',
        tsMs: BASE + 200,
        channelId: 'ch-a',
        inputTokens: 5,
        outputTokens: 5,
        totalTokens: 10,
      }),
      makeCall({
        callKey: 'c5',
        sessionId: 'other',
        tsMs: BASE + 9000,
        inputTokens: 999,
        outputTokens: 999,
        totalTokens: 1998,
      }),
    ];
    store.upsertCalls(calls);

    const full = store.querySession('main');
    assert.equal(full.totals.callCount, 4);
    assert.equal(full.totals.sessionCount, 2);
    assert.equal(full.totals.inputTokens, 315);
    assert.equal(full.totals.outputTokens, 155);
    assert.equal(full.totals.cacheReadTokens, 40);
    assert.equal(full.totals.cacheWriteTokens, 20);
    assert.equal(full.totals.totalTokens, 530);
    assert.equal(full.totals.cacheWrite1hTokens, 16);
    assert.equal(full.totals.reasoningTokens, 10);
    assert.equal(full.totals.exactRatio, 0.4717);
    assert.equal(full.subagentCount, 1);
    assert.equal(full.subagentTotals.callCount, 1);
    assert.equal(full.subagentTotals.totalTokens, 10);
    assert.equal(full.subagentTotals.cacheWrite1hTokens, null);
    assert.equal(full.subagentTotals.reasoningTokens, null);
    assert.equal(full.deviceId, 'dev-a');

    assert.deepEqual(
      full.calls.map((c) => c.callKey),
      ['c1', 'c3', 'c4', 'c2'],
    );

    const channelA = full.byChannel.find((c) => c.channelId === 'ch-a');
    assert.ok(channelA);
    assert.equal(channelA.metrics.callCount, 3);
    assert.equal(channelA.metrics.sessionCount, 2);
    assert.equal(channelA.metrics.totalTokens, 470);
    assert.equal(channelA.metrics.cacheWrite1hTokens, 5);
    assert.equal(channelA.metrics.reasoningTokens, 7);
    assert.equal(channelA.channelKind, 'direct');
    assert.equal(channelA.wireApi, 'anthropic');
    assert.equal(channelA.endpointHost, 'a.example.com');
    const channelB = full.byChannel.find((c) => c.channelId === 'ch-b');
    assert.ok(channelB);
    assert.equal(channelB.metrics.totalTokens, 60);
    assert.deepEqual(
      full.byChannel.map((c) => c.channelId),
      ['ch-a', 'ch-b'],
    );

    const model1 = full.byModel.find((m) => m.canonicalModel === 'm1');
    assert.ok(model1);
    assert.deepEqual(model1.rawModels, ['raw-1', 'raw-2']);
    assert.equal(model1.metrics.totalTokens, 470);
    const model2 = full.byModel.find((m) => m.canonicalModel === 'm2');
    assert.ok(model2);
    assert.deepEqual(model2.rawModels, ['raw-3']);

    const page = store.querySession('main', { limit: 2 });
    assert.deepEqual(
      page.calls.map((c) => c.callKey),
      ['c1', 'c3'],
    );
    assert.equal(page.totals.callCount, 4, 'aggregates stay unbounded by limit');

    const mainOnly = store.querySession('main', { includeSubagents: false });
    assert.equal(mainOnly.totals.callCount, 3);
    assert.equal(mainOnly.totals.sessionCount, 1);
    assert.equal(mainOnly.totals.totalTokens, 520);
    assert.equal(mainOnly.subagentCount, 0);
    assert.equal(mainOnly.subagentTotals.callCount, 0);
  });
});

test('querySession cache separates device filters and invalidates on ingest/delete', () => {
  withStore((store) => {
    store.upsertCalls([
      makeCall({
        callKey: 'd1',
        sessionId: 'main',
        deviceId: 'dev-a',
        inputTokens: 10,
        totalTokens: 10,
        sourceFile: 'test-source',
      }),
      makeCall({
        callKey: 'd2',
        sessionId: 'main',
        deviceId: 'dev-b',
        inputTokens: 20,
        totalTokens: 20,
        sourceFile: 'test-source',
      }),
    ]);

    const a1 = store.querySession('main', { device: 'dev-a' });
    assert.equal(a1.totals.callCount, 1);
    assert.equal(a1.totals.totalTokens, 10);
    const b1 = store.querySession('main', { device: 'dev-b' });
    assert.equal(b1.totals.totalTokens, 20);
    const all = store.querySession('main');
    assert.equal(all.totals.callCount, 2);

    store.upsertCalls([
      makeCall({
        callKey: 'd3',
        sessionId: 'main',
        deviceId: 'dev-a',
        inputTokens: 30,
        totalTokens: 30,
        sourceFile: 'test-source',
      }),
    ]);
    const a2 = store.querySession('main', { device: 'dev-a' });
    assert.equal(a2.totals.callCount, 2, 'ingest must invalidate the cached skeleton');
    assert.equal(a2.totals.totalTokens, 40);

    const forced = store.querySession('main', { device: 'dev-a', skipCache: true });
    assert.equal(forced.totals.totalTokens, 40);

    store.deleteCallsBySourceFile('test-source');
    const afterDelete = store.querySession('main');
    assert.equal(afterDelete.totals.callCount, 0);
    assert.deepEqual(afterDelete.calls, []);
  });
});

test('querySession returns empty metrics for unknown sessions', () => {
  withStore((store) => {
    const empty = store.querySession('does-not-exist');
    assert.equal(empty.totals.callCount, 0);
    assert.equal(empty.totals.totalTokens, 0);
    assert.equal(empty.totals.cacheWrite1hTokens, null);
    assert.equal(empty.totals.reasoningTokens, null);
    assert.equal(empty.subagentCount, 0);
    assert.deepEqual(empty.byChannel, []);
    assert.deepEqual(empty.byModel, []);
    assert.deepEqual(empty.calls, []);
  });
});
