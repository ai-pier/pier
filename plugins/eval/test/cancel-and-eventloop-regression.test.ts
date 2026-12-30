import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { EvalEngine } from '../src/engine.ts';
import { EvalStore } from '../src/store-sqlite.ts';
import type { EvalSubject } from '../src/model.ts';

function makeSubjects(count: number): EvalSubject[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `subj-${i + 1}`,
    label: `codex / model-${i + 1}`,
    providerId: 'demo-provider',
    harness: 'codex',
    model: `model-${i + 1}`,
    isBaseline: i === 0,
  }));
}

test('QA3-D001: cancelRun converges all pending/running units in a single transaction across queued, inflight, start/cancel race, and fresh reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-eval-qa3-d001-'));
  const store = new EvalStore(dir);
  const engine = new EvalEngine(store, {
    stateDir: dir,
    listProviders: () => [],
    notifyWorkspaceChange: () => {},
    log: () => {},
  });

  try {
    // 1. Queued run (autoStart=false) with 456 units (24 subjects * 19 units in full preset).
    const queued = engine.startRun('admin', {
      name: 'Queued 456 Cancel',
      preset: 'full',
      mode: 'dry-run',
      autoStart: false,
      subjects: makeSubjects(24),
    });
    assert.equal(queued.totalUnits, 456);
    assert.equal(queued.status, 'queued');

    const cancelledQueued = engine.cancelRun(queued.id);
    assert.equal(cancelledQueued?.status, 'cancelled');
    assert.equal(cancelledQueued?.completedUnits, 456);

    const queuedUnits = store.listUnits(queued.id);
    assert.equal(queuedUnits.length, 456);
    assert.equal(
      queuedUnits.filter((u) => u.status === 'pending' || u.status === 'running').length,
      0,
    );
    assert.equal(queuedUnits.filter((u) => u.status === 'cancelled').length, 456);

    // 2. Start/cancel race: autoStart=true, cancel immediately on same tick before worker loop executes.
    const raced = engine.startRun('admin', {
      name: 'Start Cancel Race 456',
      preset: 'full',
      mode: 'dry-run',
      autoStart: true,
      subjects: makeSubjects(24),
    });
    const cancelledRaced = engine.cancelRun(raced.id);
    await engine.waitForRun(raced.id);
    assert.equal(cancelledRaced?.status, 'cancelled');

    const racedUnits = store.listUnits(raced.id);
    assert.equal(
      racedUnits.filter((u) => u.status === 'pending' || u.status === 'running').length,
      0,
    );

    // 3. Inflight cancel: let a few units start, then cancel; completed units stay intact, rest converge to cancelled.
    const inflight = engine.startRun('admin', {
      name: 'Inflight Cancel',
      preset: 'full',
      mode: 'dry-run',
      autoStart: true,
      subjects: makeSubjects(24),
    });
    await delay(15);
    const cancelledInflight = engine.cancelRun(inflight.id);
    await engine.waitForRun(inflight.id);
    assert.equal(cancelledInflight?.status, 'cancelled');

    const inflightUnits = store.listUnits(inflight.id);
    assert.equal(
      inflightUnits.filter((u) => u.status === 'pending' || u.status === 'running').length,
      0,
    );
    const inflightFinalRun = store.getRun(inflight.id)!;
    assert.equal(inflightFinalRun.status, 'cancelled');
    assert.equal(inflightFinalRun.completedUnits, 456);

    // 4. Fresh store reopen reads consistent terminal counts directly from disk.
    await engine.close();
    store.close();
    const reopened = new EvalStore(dir);
    try {
      for (const id of [queued.id, raced.id, inflight.id]) {
        const persistedRun = reopened.getRun(id);
        assert.equal(persistedRun?.status, 'cancelled');
        const persistedUnits = reopened.listUnits(id);
        assert.equal(
          persistedUnits.filter((u) => u.status === 'pending' || u.status === 'running').length,
          0,
        );
      }
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QA3-D002: 456-unit createRun does not block event loop and concurrent /api/health stays responsive under 500ms', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-eval-qa3-d002-'));
  const store = new EvalStore(dir);
  const engine = new EvalEngine(store, {
    stateDir: dir,
    listProviders: () => [],
    notifyWorkspaceChange: () => {},
    log: () => {},
  });

  const app = Fastify();
  app.get('/api/health', async () => ({ ok: true }));
  app.post('/runs', async () => {
    return engine.startRun('admin', {
      name: 'Scale 456 Event Loop Probe',
      preset: 'full',
      mode: 'dry-run',
      autoStart: true,
      subjects: makeSubjects(24),
    });
  });
  app.post<{ Params: { id: string } }>('/runs/:id/cancel', async (req) => {
    return engine.cancelRun(req.params.id);
  });

  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  let sampling = true;
  const sampleTimestamps: number[] = [];
  const healthLatenciesMs: number[] = [];

  const sampler = (async () => {
    while (sampling) {
      const t0 = performance.now();
      const res = await fetch(`${address}/api/health`);
      assert.equal(res.status, 200);
      const t1 = performance.now();
      sampleTimestamps.push(t1);
      healthLatenciesMs.push(t1 - t0);
      await delay(20);
    }
  })();

  try {
    await delay(40);
    const createStart = performance.now();
    const createRes = await fetch(`${address}/runs`, { method: 'POST' });
    const createWallMs = performance.now() - createStart;
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as { id: string; totalUnits: number };
    assert.equal(created.totalUnits, 456);

    // Let workers execute concurrently while health sampling continues.
    await delay(120);

    // Cancel must arrive promptly and converge all 456 units with zero pending/running left.
    const cancelStart = performance.now();
    const cancelRes = await fetch(`${address}/runs/${created.id}/cancel`, { method: 'POST' });
    const cancelWallMs = performance.now() - cancelStart;
    assert.equal(cancelRes.status, 200);
    await engine.waitForRun(created.id);

    sampling = false;
    await sampler;

    let maxGapMs = 0;
    for (let i = 1; i < sampleTimestamps.length; i += 1) {
      maxGapMs = Math.max(maxGapMs, sampleTimestamps[i]! - sampleTimestamps[i - 1]!);
    }
    const maxHealthMs = Math.max(0, ...healthLatenciesMs);

    assert.ok(createWallMs < 500, `Expected createRun < 500ms, got ${createWallMs.toFixed(1)}ms`);
    assert.ok(cancelWallMs < 500, `Expected cancelRun < 500ms, got ${cancelWallMs.toFixed(1)}ms`);
    assert.ok(
      maxGapMs < 500,
      `Expected max health sample gap < 500ms, got ${maxGapMs.toFixed(1)}ms`,
    );
    assert.ok(
      maxHealthMs < 500,
      `Expected max health latency < 500ms, got ${maxHealthMs.toFixed(1)}ms`,
    );

    const finalUnits = store.listUnits(created.id);
    assert.equal(
      finalUnits.filter((u) => u.status === 'pending' || u.status === 'running').length,
      0,
    );
  } finally {
    sampling = false;
    await sampler.catch(() => {});
    await engine.close();
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
